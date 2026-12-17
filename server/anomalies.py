"""Configurable review flags. Flags request a human check; they never alter marks."""
import hashlib
import json
import time

from fastapi import APIRouter, Depends, HTTPException
from .lifecycle import RESULTS_REVIEW_GUIDE
from .statistics_sheet import uses_candidate_number
from .db import connect, find, get, put
from .dependencies import admin, require

router=APIRouter(prefix='/api/v1')
DEFAULTS={
    'blank_answers':{'enabled':False,'min_count':5},
    'same_answer_run':{'enabled':False,'min_run':5},
    'invalid_single':{'enabled':False},
}


def validate_rules(value):
    if not isinstance(value,dict) or set(value)-set(DEFAULTS):raise HTTPException(422,'异常规则名称无效')
    output={}
    for name,default in DEFAULTS.items():
        if not isinstance(value.get(name,{}),dict):raise HTTPException(422,'异常规则参数无效')
        item={**default,**value.get(name,{})}
        if set(item)-set(default) or not isinstance(item['enabled'],bool):raise HTTPException(422,'异常规则参数无效')
        parameter='min_count' if name=='blank_answers' else 'min_run' if name=='same_answer_run' else None
        if parameter and (type(item[parameter]) is not int or not (1 if parameter=='min_count' else 2)<=item[parameter]<=10000):raise HTTPException(422,'异常数量阈值无效')
        output[name]=item
    return output


def sync(db,scope,issues,actor=None):
    """An unchanged acknowledged finding stays acknowledged on repeated checks."""
    field,identifier=scope
    existing={e['rule']:e for e in find(db,'exceptions',**{field:identifier}) if e.get('source')=='automatic'}
    for rule,issue in issues.items():
        fingerprint=hashlib.sha256(json.dumps(issue,sort_keys=True).encode()).hexdigest()
        old=existing.get(rule)
        if old and old.get('fingerprint')==fingerprint and not old.get('auto_resolved'):continue
        value={**(old or {}),field:identifier,**issue,'rule':rule,'source':'automatic','kind':'automatic','status':'open','fingerprint':fingerprint,'detected_at':time.time()}
        value.pop('resolution',None);value.pop('resolved_at',None);value.pop('auto_resolved',None)
        put(db,'exceptions',value,actor)
    for rule,old in existing.items():
        if rule not in issues and old['status']=='open':
            old.update(status='resolved',auto_resolved=True,resolution='重新检查后该条件已消失或规则已关闭',resolved_at=time.time())
            put(db,'exceptions',old,actor)


def check_candidate(db,page,actor=None,*,identity=True):
    issues={}
    if not page.get('excluded') and page['side']=='front' and (not page.get('candidate_number') or '?' in page['candidate_number']):
        batch=get(db,page['batch_id'],'scan-batches')
        template=get(db,batch.get('template_id'),'templates') or {}
        if not uses_candidate_number(template):return
        issues['candidate_number']={'group_id':batch['group_id'],'batch_id':page['batch_id'],'reason':'准考证号缺填、多填或无法可靠识读','evidence':{'candidate_number':page.get('candidate_number')}}
    sync(db,('page_id',page['id']),issues,actor)
    if identity:
        from .scan_identity import check_page
        check_page(db,page,actor)


def check_submission(db,submission,actor=None):
    # Objective blank/overmark/run patterns are treated as normal answer outcomes rather than system exceptions.
    sync(db,('submission_id',submission['id']),{},actor)
    from .scan_identity import check_submission as check_identity
    check_identity(db,submission,actor)


@router.get('/groups/{identifier}/anomaly-rules')
def rules(identifier:str,current=Depends(admin)):
    with connect() as db:return validate_rules(require(db,identifier,'groups').get('anomaly_rules',{}))


@router.put('/groups/{identifier}/anomaly-rules')
def set_rules(identifier:str,body:dict,current=Depends(admin)):
    value=validate_rules(body)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        group=require(db,identifier,'groups')
        if group.get('frozen'):raise HTTPException(409,RESULTS_REVIEW_GUIDE)
        group['anomaly_rules']=value;put(db,'groups',group,current['id'])
        submissions=find(db,'submissions',group_id=identifier)
        for submission in submissions:check_submission(db,submission,current['id'])
        return {'rules':value,'checked_submissions':len(submissions)}
