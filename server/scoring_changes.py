"""Preview and audit corrections to the official card's objective scoring."""
from copy import deepcopy
import hashlib
import json
import time
from fastapi import APIRouter, Depends, HTTPException
from .db import connect, find, put
from .dependencies import grade_admin, require, operation_note, system_admin


from .lifecycle import RESULTS_REVIEW_GUIDE
from .review import result_for
from .template_checks import issues

router=APIRouter(prefix='/api/v1')


@router.get('/groups/{identifier}/scoring-template')
def scoring_template(identifier:str,current=Depends(grade_admin)):
    with connect() as db:
        group = require(db, identifier, 'groups')
        return require(db, group.get('template_id'), 'templates')


def preview(db,identifier,body):
    template=require(db,identifier,'templates');group=require(db,template['group_id'],'groups')
    if template.get('status')!='published' or group.get('template_id')!=identifier:raise HTTPException(409,'请选择该题卡的正式版式')
    changes=body.get('questions')
    if not isinstance(changes,list) or not changes:raise HTTPException(422,'请选择需要调整的客观题')
    updated=deepcopy(template);by_id={q['id']:q for q in updated['questions']};seen=set()
    for change in changes:
        if not isinstance(change,dict) or set(change)-{'id','answer','rule'}:raise HTTPException(422,'仅可修改客观题答案和评分规则')
        q=by_id.get(change.get('id'))
        if not q or q['type']=='subjective' or q['id'] in seen:raise HTTPException(422,'题目无效或重复')
        seen.add(q['id']);q.update(change)
    errors=issues(updated,complete=True)
    if errors:raise HTTPException(422,'；'.join(errors))
    changed=[q['id'] for q,old in zip(updated['questions'],template['questions']) if q!=old]
    if not changed:raise HTTPException(422,'答案和评分规则没有变化')
    rows=[]
    for submission in find(db,'submissions',group_id=group['id']):
        if submission['template_id']!=identifier:continue
        prior=[result_for(db,submission,q) for q in template['questions'] if q['id'] in changed]
        before=sum(prior)/100 if None not in prior else None
        after=sum(result_for(db,submission,q) for q in updated['questions'] if q['id'] in changed)
        rows.append({'id':submission['id'],'candidate_number':submission['candidate_number'],'before':before,'after':after/100})
    digest=hashlib.sha256(json.dumps({'template':template,'changes':changes,'rows':rows,'frozen':group.get('frozen',False),'result_snapshot_id':group.get('result_snapshot_id'),'published_at':group.get('published_at')},sort_keys=True).encode()).hexdigest()
    return template,updated,group,{'preview_sha':digest,'questions':changed,'affected_submissions':len(rows),'changed_scores':sum(r['before']!=r['after'] for r in rows),'rows':rows,'published':bool(group.get('frozen'))}


@router.put('/templates/{identifier}/answer-key')
def fill_answer_key(identifier:str,body:dict,current=Depends(system_admin)):
    answers=body.get('answers')
    if not isinstance(answers,dict) or not answers:raise HTTPException(422,'请填写客观题答案')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        template=require(db,identifier,'templates')
        group=require(db,template['group_id'],'groups')
        if group.get('frozen'):raise HTTPException(409,RESULTS_REVIEW_GUIDE)
        if template['status'] not in ('published','superseded'):raise HTTPException(409,'请在题卡设计中编辑草稿的客观题答案。')
        questions={q['id']:q for q in template['questions'] if q['type']!='subjective'}
        added={}
        for qid,answer in answers.items():
            if qid not in questions or not isinstance(answer,list) or not answer:raise HTTPException(422,'题目或标准答案无效')
            question=questions[qid]
            if question.get('answer'):
                if question['answer']!=answer:raise HTTPException(409,'该题已有答案。请刷新题卡并补齐其余答案，再在正式版式中点击「调整答案与评分」。')
            else:
                question['answer']=answer
                added[qid]=answer
        if added:
            errors=issues(template,complete=True,require_answers=False)
            if errors:raise HTTPException(422,'；'.join(errors))
            template['scoring_revision']=template.get('scoring_revision',1)+1
            put(db,'templates',template,current['id'])
            put(db,'regrade-events',{'template_id':identifier,'reason':'补录客观题答案','answers':added,'at':time.time()},current['id'])
        return {'scoring_revision':template.get('scoring_revision',1)}


@router.post('/templates/{identifier}/scoring-preview')
def scoring_preview(identifier:str,body:dict,current=Depends(system_admin)):
    with connect() as db:
        db.execute('BEGIN')
        return preview(db,identifier,body)[3]


@router.put('/templates/{identifier}/scoring')
def apply_scoring(identifier:str,body:dict,current=Depends(system_admin)):
    if body.get('confirm') is not True:raise HTTPException(422,'请确认影响范围')
    note = operation_note(body)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        original,updated,group,report=preview(db,identifier,body)
        if body.get('preview_sha')!=report['preview_sha']:raise HTTPException(409,'题卡或答卷已变化，请重新预览')
        group.update(frozen=False,reopen_reason=note,reopened_at=time.time())
        group.pop('scan_close',None)
        put(db,'groups',group,current['id'])
        updated['scoring_revision']=original.get('scoring_revision',1)+1
        put(db,'templates',updated,current['id'])
        put(db,'regrade-events',{'template_id':identifier,'reason':note,'before':original['questions'],'after':updated['questions'],'impact':report,'at':time.time()},current['id'])
        from .anomalies import check_submission
        for submission in find(db,'submissions',group_id=group['id']):check_submission(db,submission,current['id'])
        return {'changed_scores':report['changed_scores'],'scoring_revision':updated['scoring_revision'],'requires_publication':True}
