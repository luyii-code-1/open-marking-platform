import hashlib
import json
import logging
import shutil
import subprocess
import tempfile
import threading
from collections import OrderedDict
from copy import deepcopy
from pathlib import Path
from urllib.parse import quote
from uuid import UUID, uuid4
from fastapi import APIRouter,Depends,HTTPException
from fastapi.responses import Response
from .lifecycle import RESULTS_REVIEW_GUIDE
from . import paper
from .db import connect,get,find,objects,put
from .dependencies import admin,user,require
from .asset_access import authorized_assets
from .template_checks import issues,asset_ids
from .template_errors import TemplateValidationError
from .identifiers import prepare_questions
from .question_numbers import normalize_definition_numbers
from .subject_sections import normalize_subject_sections
from .template_snapshots import create_snapshot, diff_snapshots, get_snapshot, list_snapshots

router=APIRouter()
_LOGGER = logging.getLogger(__name__)
_render_slots=threading.BoundedSemaphore(4)
_preview_cache_lock=threading.Lock()
_preview_cache:OrderedDict[tuple[str,int,str],tuple[bytes,str,tuple[str,...]]]=OrderedDict()
_PREVIEW_CACHE_MAX=128
_inflight_lock=threading.Lock()
_inflight_events:dict[tuple[str,int,str],threading.Event]={}
DEFINITION_FIELDS=('name','subtitle','font_size','leading','typography','paper','sides','candidate_length','layout_version','sheet_columns','notice_template','notice_layout','print_style','column_frame','uniform_subjective','auto_subjective_layout','auto_split_across_pages','auto_forbidden_regions','objective_groups','print_notes','forbidden_regions','redact_regions','background_assets','background_boxes','background_asset_id','external_sheet','candidate_enabled','statistics_layout','answers_deferred','subjective_number_migrated','subject_sections','questions')


@router.get('/templates/versions')
def template_versions(group_id: str, current=Depends(admin)):
    with connect() as db:
        require(db, group_id, 'groups')
        # Trial scans update the audit log while retaining the same draft version.
        rows = db.execute("""
            SELECT template.body
            FROM objects AS template
            WHERE template.kind='templates' AND template.deleted=0
              AND json_extract(template.body,'$.group_id')=?
            ORDER BY (
                SELECT CASE WHEN json_extract(template.body,'$.status')='draft' THEN
                    COALESCE(MIN(entry.rowid) FILTER (WHERE
                        COALESCE(json_extract(entry.body,'$.draft_version'),'0')=
                        COALESCE(json_extract(template.body,'$.draft_version'),'0')
                    ), MAX(entry.rowid))
                    ELSE MAX(entry.rowid) END
                FROM business_audit AS entry
                WHERE entry.object_id=template.id AND entry.action IN ('create', 'update')
            ) DESC NULLS LAST, template.rowid DESC
        """, (group_id,))
        from .richtext import sanitize_template_html
        return [sanitize_template_html(json.loads(row['body'])) for row in rows]


@router.put('/groups/{group_id}/drafts/{identifier}')
def save_draft(group_id:str,identifier:str,body:dict,current=Depends(admin)):
    with connect() as db:
        return save_draft_in_db(db,group_id,identifier,body,current)


def save_draft_in_db(db,group_id,identifier,body,current):
    try:
        if str(UUID(identifier))!=identifier:raise ValueError()
        UUID(body.get('request_id',''))
    except (ValueError,TypeError,AttributeError):raise HTTPException(422,'草稿或保存请求编号无效')
    definition=body.get('value');version=body.get('base_version')
    if not isinstance(definition,dict) or type(version) is not int or version<0:raise HTTPException(422,'草稿内容或版本无效')
    if definition.get('group_id')!=group_id:raise HTTPException(422,'草稿所属题卡不符')
    signature=hashlib.sha256(json.dumps(body,sort_keys=True,ensure_ascii=False).encode()).hexdigest()
    db.execute('BEGIN IMMEDIATE');group=require(db,group_id,'groups')
    statistics = bool(group.get('statistics_group'))
    if statistics:
        if definition.get('statistics_sheet') is not True or not isinstance(definition.get('external_sheet'), dict):
            raise HTTPException(422,'请选择从外部兼容导入')
        from .lifecycle import writable
        writable(db,'groups',group)
        require_replaceable(db,group_id)
        if group.get('statistics_external_draft_id') not in (None, identifier):
            raise HTTPException(409,'已有兼容草稿，请重新载入后继续')
    old=get(db,identifier,'templates')
    if old and old.get('group_id')!=group_id:raise HTTPException(409,'草稿属于另一题卡')
    if group.get('frozen') or old and old.get('status') in ('published','superseded'):raise HTTPException(409,'题卡已发布，不能保存草稿')
    if old and old.get('draft_request_id')==body['request_id']:
        if old.get('draft_signature')!=signature:raise HTTPException(409,'保存请求编号重复')
        return old
    if version!=(old or {}).get('draft_version',0):raise HTTPException(409,'草稿已在其他窗口更新，请重新载入服务器草稿后编辑')
    if definition.get('paper') not in ('A3','A4') or definition.get('sides') not in (1,2) or not isinstance(definition.get('name'),str):raise HTTPException(422,'纸型、面数或标题无效')
    value={k:deepcopy(definition[k]) for k in DEFINITION_FIELDS if k in definition}
    value.update(id=identifier,group_id=group_id,status='draft',revision=(old or {}).get('revision',0),draft_version=version+1,draft_request_id=body['request_id'],draft_signature=signature)
    if 'external_sheet' in value:
        value.update(layout_version=3, notice_template='none', auto_subjective_layout=False,
                     external_trials=(old or {}).get('external_trials', {}))
    value.setdefault('notice_template','standard-v1')
    from .sheet_style import defaults
    from .richtext import sanitize_template_html
    defaults(value);normalize_definition_numbers(value);prepare_questions(value);sanitize_template_html(value)
    if 'subject_sections' in value:
        normalized_sections = normalize_subject_sections(value.get('subject_sections'))
        if normalized_sections:
            value['subject_sections'] = normalized_sections
        else:
            value.pop('subject_sections', None)
    if 'objective_groups' not in value:
        from .objective_groups import ensure_objective_groups
        ensure_objective_groups(value)
    if statistics:
        value['statistics_sheet'] = True
    else:
        from .statistics_projects import set_template_mode
        set_template_mode(db,group,value,previous=old)
    draft = put(db,'templates',value,current['id'])
    if statistics and not group.get('statistics_external_draft_id'):
        put(db,'groups',{**group,'statistics_external_draft_id':identifier},current['id'])
    create_snapshot(
        db,
        scope='template',
        target_id=draft['id'],
        group_id=group_id,
        definition=draft,
        trigger='save',
        actor=current,
        dedupe=True,
    )
    return draft


@router.get('/templates/{identifier}/snapshots')
def list_template_snapshots(identifier: str, current=Depends(admin)):
    with connect() as db:
        require(db, identifier, 'templates')
        return list_snapshots(db, scope='template', target_id=identifier)


@router.post('/templates/{identifier}/snapshots', status_code=201)
def create_template_snapshot(identifier: str, body: dict | None = None, current=Depends(admin)):
    payload = body or {}
    label = str(payload.get('label') or '').strip()
    branch = str(payload.get('branch') or '').strip()[:32] or None
    if len(label) > 80:
        raise HTTPException(422, '提交说明不能超过 80 字')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        template = require(db, identifier, 'templates')
        return create_snapshot(
            db,
            scope='template',
            target_id=identifier,
            group_id=template.get('group_id'),
            definition=template,
            trigger='manual',
            label=label,
            actor=current,
            dedupe=False,
            branch=branch,
        )


@router.get('/templates/{identifier}/snapshots/{snapshot_id}/diff')
def diff_template_snapshot(identifier: str, snapshot_id: str, base_id: str | None = None, current=Depends(admin)):
    with connect() as db:
        require(db, identifier, 'templates')
        target = get_snapshot(db, snapshot_id, scope='template', target_id=identifier)
        resolved_base_id = base_id or target.get('parent_id')
        if not resolved_base_id:
            all_snaps = list_snapshots(db, scope='template', target_id=identifier)
            row_meta = next((s for s in all_snaps if s['id'] == snapshot_id), None)
            resolved_base_id = row_meta.get('parent_id') if row_meta else None
        base_def = None
        if resolved_base_id:
            base = get_snapshot(db, resolved_base_id, scope='template', target_id=identifier)
            base_def = base.get('definition') or {}
        return {
            'base_id': resolved_base_id,
            'target_id': snapshot_id,
            'diff': diff_snapshots(base_def, target.get('definition') or {}),
        }


def _require_template_mutable_for_branch(db, template: dict, group: dict) -> None:
    if group.get('frozen'):
        raise HTTPException(409, RESULTS_REVIEW_GUIDE)
    if template.get('statistics_sheet') or group.get('statistics_group'):
        raise HTTPException(409, '统计项目请在统计设计界面管理题卡')
    if template.get('status') in ('published', 'superseded'):
        require_replaceable(db, group['id'])
        used = db.execute(
            "SELECT 1 FROM objects WHERE deleted=0 AND kind IN ('scan-batches','pages','submissions','tasks','answer-slices') "
            "AND json_extract(body,'$.template_id')=? LIMIT 1",
            (template['id'],),
        ).fetchone()
        if used:
            raise HTTPException(409, '本版本已用于扫描或阅卷，正式题卡已锁定')


@router.post('/templates/{identifier}/branch')
def branch_template(identifier: str, body: dict | None = None, current=Depends(admin)):
    payload = body or {}
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        template = require(db, identifier, 'templates')
        group = require(db, template['group_id'], 'groups')
        _require_template_mutable_for_branch(db, template, group)
        base_version = payload.get('base_version')
        if base_version is not None and base_version != template.get('draft_version', 0):
            raise HTTPException(409, '题卡版本已更新，请重新载入后重试')
        status_note = (
            f"第 {template.get('revision', 0)} 版发布态"
            if template.get('status') == 'published'
            else ('历史版本' if template.get('status') == 'superseded' else '当前草稿')
        )
        base_snap = create_snapshot(
            db,
            scope='template',
            target_id=identifier,
            group_id=group['id'],
            definition=template,
            trigger='restore_backup',
            label=f"新建分支前保留（{status_note}）",
            actor=current,
            dedupe=True,
        )
        if group.get('template_id') == identifier:
            put(db, 'groups', {**group, 'template_id': None}, current['id'])
        updated = deepcopy(template)
        updated.update(
            status='draft',
            draft_version=template.get('draft_version', 0) + 1,
        )
        saved = put(db, 'templates', updated, current['id'])
        branch_name = str(payload.get('branch') or '').strip()[:32] or f"rev-v{base_snap.get('version_number', 1)}"
        label = str(payload.get('label') or '').strip()[:80] or f"从 v{base_snap.get('version_number', '?')} 新建修改分支「{branch_name}」"
        create_snapshot(
            db,
            scope='template',
            target_id=identifier,
            group_id=group['id'],
            definition=saved,
            trigger='branch',
            label=label,
            actor=current,
            dedupe=False,
            parent_id=base_snap['id'],
            branch=branch_name,
        )
        return {'mode': 'in_place', 'template': saved, 'branch': branch_name}


@router.post('/templates/{identifier}/snapshots/{snapshot_id}/restore')
def restore_template_snapshot(identifier: str, snapshot_id: str, body: dict | None = None, current=Depends(admin)):
    payload = body or {}
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        template = require(db, identifier, 'templates')
        group = require(db, template['group_id'], 'groups')
        _require_template_mutable_for_branch(db, template, group)
        mode = payload.get('mode') or 'in_place'
        if mode != 'in_place':
            raise HTTPException(422, '仅支持在当前题卡原地检出或新建分支')
        snap = get_snapshot(db, snapshot_id, scope='template', target_id=identifier)
        snap_def = deepcopy(snap.get('definition') or {})

        restored_def = {k: deepcopy(snap_def[k]) for k in DEFINITION_FIELDS if k in snap_def}
        restored_def.setdefault('name', template.get('name') or '未命名题卡')
        restored_def.setdefault('paper', template.get('paper', 'A4'))
        restored_def.setdefault('sides', template.get('sides', 2))
        restored_def.setdefault('questions', [])
        from .sheet_style import defaults
        from .richtext import sanitize_template_html
        defaults(restored_def)
        normalize_definition_numbers(restored_def)
        prepare_questions(restored_def)
        sanitize_template_html(restored_def)
        from .objective_groups import ensure_objective_groups
        ensure_objective_groups(restored_def, repack=False)
        try:
            authorized_assets(db, asset_ids(restored_def), current, for_template=True)
        except (ValueError, KeyError, TypeError) as err:
            raise HTTPException(422, str(err))

        base_version = payload.get('base_version')
        if base_version is not None and base_version != template.get('draft_version', 0):
            raise HTTPException(409, '草稿已更新，请重新载入后再恢复历史版本')
        was_locked = template.get('status') in ('published', 'superseded')
        create_snapshot(
            db,
            scope='template',
            target_id=identifier,
            group_id=group['id'],
            definition=template,
            trigger='restore_backup',
            label=f"切换到 v{snap.get('version_number', '?')} 前自动备份",
            actor=current,
            dedupe=True,
        )
        if was_locked and group.get('template_id') == identifier:
            put(db, 'groups', {**group, 'template_id': None}, current['id'])
        restored_def.update(
            id=identifier,
            group_id=group['id'],
            status='draft',
            revision=template.get('revision', 0),
            draft_version=template.get('draft_version', 0) + 1,
        )
        if 'external_sheet' in restored_def:
            restored_def.update(layout_version=3, notice_template='none', auto_subjective_layout=False,
                                external_trials=deepcopy(template.get('external_trials') or {}))
        restored_def.setdefault('notice_template', 'standard-v1')
        from .statistics_projects import set_template_mode
        set_template_mode(db, group, restored_def, previous=template)
        saved = put(db, 'templates', restored_def, current['id'])
        explicit_branch = str(payload.get('branch') or '').strip()[:32] or None
        branch_name = explicit_branch or (f"rev-v{snap.get('version_number', 1)}" if was_locked else None)
        create_snapshot(
            db,
            scope='template',
            target_id=identifier,
            group_id=group['id'],
            definition=saved,
            trigger='branch' if branch_name else 'checkout',
            label=(f"从 v{snap.get('version_number', '?')} 建分支「{branch_name}」" if branch_name else f"检出 v{snap.get('version_number', '?')}"),
            actor=current,
            dedupe=False,
            parent_id=snap['id'],
            branch=branch_name or snap.get('branch') or 'main',
        )
        return {'mode': 'in_place', 'template': saved}


def require_replaceable(db,group_id):
    if db.execute('SELECT 1 FROM scanned_groups WHERE group_id=?',(group_id,)).fetchone():
        raise HTTPException(409,'本题卡组已有扫描数据，正式题卡已锁定')


@router.delete('/templates/{identifier}')
def delete_template(identifier:str,draft_version:int|None=None,expected_status:str|None=None,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        value=require(db,identifier,'templates')
        group=require(db,value['group_id'],'groups')
        if group.get('frozen'):raise HTTPException(409,RESULTS_REVIEW_GUIDE)
        if draft_version is not None and draft_version!=value.get('draft_version',0) or expected_status and expected_status!=value['status']:
            raise HTTPException(409,'版本已变化，请重新载入后删除')
        from .lifecycle import writable
        writable(db,'templates',value)
        used=db.execute("SELECT 1 FROM objects WHERE deleted=0 AND kind IN ('scan-batches','pages','submissions','tasks','answer-slices') AND json_extract(body,'$.template_id')=? LIMIT 1",(identifier,)).fetchone()
        if used:raise HTTPException(409,'本版本已用于扫描或阅卷，需保留业务记录')
        if group.get('template_id')==identifier:
            require_replaceable(db,group['id'])
            put(db,'groups',{**group,'template_id':None},current['id'])
        if group.get('statistics_external_draft_id')==identifier:
            put(db,'groups',{**group,'statistics_external_draft_id':None},current['id'])
        assignments=find(db,'assignments',template_id=identifier)
        for object_id in [a['id'] for a in assignments]+[identifier]:
            db.execute("INSERT INTO audit(id,actor,action,object_id,body) SELECT ?,?,'delete',id,body FROM objects WHERE id=?",(str(uuid4()),current['id'],object_id))
            db.execute('UPDATE objects SET deleted=1 WHERE id=?',(object_id,))
        for q in value['questions']:
            db.execute('DELETE FROM allocation_state WHERE question_id=?',(q['id'],))
            db.execute('DELETE FROM review_allocations WHERE question_id=?',(q['id'],))
    return {'status':'deleted'}


def default_group(db,subject_id,actor):
    subject=require(db,subject_id,'subjects')
    existing=get(db,subject.get('default_group_id'),'groups')
    if existing and existing.get('subject_id')==subject_id:return existing
    matches=find(db,'groups',subject_id=subject_id)
    existing=next((g for g in matches if g.get('is_default') or g.get('name')=='Default'),None)
    group=existing or put(db,'groups',{'subject_id':subject_id,'name':'Default','is_default':True,'template_id':None},actor)
    subject['default_group_id']=group['id'];put(db,'subjects',subject,actor)
    return group


@router.post('/subjects/{identifier}/default-group')
def ensure_default_group(identifier:str,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        return default_group(db,identifier,current['id'])


@router.get('/template-library')
def library(current=Depends(admin)):
    from .richtext import sanitize_template_html
    with connect() as db:
        items = objects(db, 'template-library')
        for item in items:
            if isinstance(item.get('definition'), dict):
                sanitize_template_html(item['definition'])
        return items


@router.post('/templates/{identifier}/save-to-library')
def save_to_library(identifier:str,body:dict,current=Depends(admin)):
    with connect() as db:
        source=require(db,identifier,'templates')
        name=body.get('name',source['name']);description=body.get('description','')
        if not isinstance(name,str) or not 1<=len(name.strip())<=100 or not isinstance(description,str) or len(description)>2000:raise HTTPException(422,'请填写100字以内名称与2000字以内说明')
        errors=issues(source)
        if errors:raise HTTPException(422,'；'.join(errors))
        try:assets=asset_ids(source)
        except (ValueError,KeyError,TypeError) as error:raise HTTPException(422,str(error))
        authorized_assets(db, assets, current, for_template=True)
        definition=deepcopy({k:source[k] for k in DEFINITION_FIELDS if k in source})
        if source.get('statistics_mode'):
            definition['statistics_mode']=True
        for question in definition.get('questions',[]):question.pop('id',None)
        from .richtext import sanitize_template_html
        sanitize_template_html(definition)
        return put(db,'template-library',{'name':name.strip(),'description':description,'source_template_id':identifier,'definition':definition},current['id'])


@router.post('/template-library/{identifier}/instantiate')
def instantiate(identifier:str,body:dict,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        entry=require(db,identifier,'template-library')
        group=require(db,body['group_id'],'groups') if body.get('group_id') else default_group(db,body.get('subject_id'),current['id'])
        if group.get('frozen'):raise HTTPException(409,RESULTS_REVIEW_GUIDE + '也可以选择其他题卡。')
        definition=deepcopy(entry['definition'])
        from .statistics_projects import is_statistics_group, set_template_mode
        statistics=is_statistics_group(db,group)
        if group.get('statistics_group') or (definition.get('statistics_mode') and not statistics):
            raise HTTPException(422,'请选择同类项目的题卡版式')
        if statistics and any(q['type']=='subjective' for q in definition['questions']):
            raise HTTPException(422,'请选择只含选择题的版式')
        set_template_mode(db,group,definition)
        name=body.get('name',entry['name'])
        if not isinstance(name,str) or not 1<=len(name.strip())<=100:raise HTTPException(422,'请填写100字以内题卡标题')
        definition.update(name=name.strip(),group_id=group['id'],revision=0,draft_version=1,status='draft',layout_version=3 if 'external_sheet' in definition else 4,library_id=identifier)
        definition.setdefault('notice_template','standard-v1')
        from .sheet_style import defaults
        from .richtext import sanitize_template_html
        defaults(definition)
        prepare_questions(definition)
        sanitize_template_html(definition)
        from .objective_groups import ensure_objective_groups
        ensure_objective_groups(definition, repack=True)
        return put(db,'templates',definition,current['id'])


def _asset_problem(template,current):
    try:
        values = asset_ids(template)
    except TemplateValidationError as error:
        return 422, error.public_message
    except (ValueError, KeyError, TypeError):
        return 422, '题卡图片配置无效'
    with connect() as db:
        try:
            authorized_assets(db,values,current,for_template=True)
        except HTTPException as error:
            return error.status_code,error.detail
    return None


def check_assets(template,current):
    if problem := _asset_problem(template,current):
        raise HTTPException(*problem)


@router.post('/templates/check')
def check_template(body:dict,current=Depends(user)):
    errors=issues(body,complete=True,require_answers=False)
    if not errors and (problem := _asset_problem(body,current)):
        errors.append(problem[1])
    return {'valid':not errors,'issues':errors}


@router.post('/templates/subjective-layout')
def subjective_layout(body:dict,strict:bool=True,current=Depends(user)):
    if body.get('group_id'):
        if current['role']!='admin':raise HTTPException(403,'无权访问考试题卡分组')
        with connect() as db:
            group=require(db,body['group_id'],'groups')
            existing=get(db,body.get('id'),'templates')
            if group.get('frozen') or existing and existing.get('status') in ('published','superseded'):
                raise HTTPException(409,'请先新建分支切换为草稿后再调整题区')
    from .subjective_layout import reflow
    try:value,regions=reflow(body,strict=strict)
    except (ValueError,KeyError,TypeError,OverflowError) as error:raise HTTPException(422,str(error))
    return {'value':value,'regions':regions}


@router.post('/templates/measure-note')
def measure_note(body:dict,current=Depends(user)):
    from .subjective_layout import note_required_height
    if body.get('paper') not in ('A3','A4'):raise HTTPException(422,'纸型无效')
    html=str(body.get('html') or '')
    width=float(body.get('width') or 186)
    try:height=note_required_height({'html':html},width,body)
    except (ValueError,TypeError,TemplateValidationError):height=8.0
    return {'height':height}


@router.post('/templates/objective-preview')
def objective_preview(body:dict,current=Depends(user)):
    from .scoring import objective_score
    if not isinstance(body.get('question'),dict):raise HTTPException(422,'题目配置应为对象')
    question={**body.get('question',{}),'regions':[]}
    errors=issues({'name':'规则试算','paper':'A4','sides':1,'questions':[question]})
    selected=body.get('selected',[])
    if question.get('type') not in ('single','multiple'):errors.append('请选择客观题')
    count=question.get('options',4);count=count if type(count) is int and count in (3,4,5,6,7) else 0
    if not isinstance(selected,list) or any(not isinstance(s,str) or s not in 'ABCDEFG'[:count] for s in selected) or len(set(selected))!=len(selected):errors.append('试算选项无效')
    if question.get('type')=='single' and len(selected)>1:errors.append('单选题只能选择一个选项')
    if not question.get('answer'):errors.append('请先填写标准答案')
    if errors:raise HTTPException(422,'；'.join(errors))
    return {'score':objective_score(selected,question['answer'],question['points'],question.get('rule'))/100,'maximum':question['points']}


@router.post('/templates/preview')
def preview_template(body:dict,page:int=1,format:str='svg',current=Depends(user)):
    if body.get('paper') not in ('A3','A4') or type(body.get('sides')) is not int or body['sides'] not in (1,2):
        raise HTTPException(422,'纸型或面数无效')
    if format not in ('svg','png'):
        raise HTTPException(422,'预览格式无效')
    if not isinstance(body.get('name'),str):
        body={**body,'name':'未命名题卡'}
    if not 1<=page<=body['sides']:raise HTTPException(422,'预览页码超出题卡范围')
    if body.get('external_sheet'):
        errors=issues(body)
        if errors:raise HTTPException(422,'；'.join(errors))
    check_assets(body,current)
    template={**body,'id':body.get('id') or '00000000-0000-4000-8000-000000000000','revision':body.get('revision',0),'layout_version':body.get('layout_version',3 if 'external_sheet' in body else 4)}
    return render_preview(template,page,strict=bool(body.get('external_sheet')),output_format=format)


def _preview_response(content: bytes, media_type: str, warnings: tuple[str, ...] | list[str]) -> Response:
    headers = {'Cache-Control': 'private, no-store'}
    if warnings:
        headers['X-OMP-Preview-Warnings'] = quote('；'.join(warnings[:3]))
    return Response(content, media_type=media_type, headers=headers)


def render_preview(template, page, *, strict=False, output_format='svg'):
    prefer_svg = (output_format != 'png') and not bool(template.get('external_sheet'))
    cairo = shutil.which('pdftocairo') if prefer_svg else None
    ppm = shutil.which('pdftoppm')
    if not cairo and not ppm:
        raise HTTPException(503,'PDF预览需要服务器安装Poppler的pdftocairo或pdftoppm')
    target_format = 'svg' if cairo else 'png'
    cache_payload={k:template.get(k) for k in DEFINITION_FIELDS}
    cache_payload.update({k:template.get(k) for k in ('id','revision','status','statistics_sheet','statistics_mode')})
    cache_payload['__strict'] = strict
    cache_key=(hashlib.sha256(json.dumps(cache_payload,sort_keys=True,ensure_ascii=False,default=str).encode()).hexdigest(),page,target_format)
    with _preview_cache_lock:
        cached=_preview_cache.get(cache_key)
        if cached is not None:
            _preview_cache.move_to_end(cache_key)
            return _preview_response(cached[0], cached[1], cached[2])
    wait_event = None
    own_event = None
    with _inflight_lock:
        existing = _inflight_events.get(cache_key)
        if existing is not None:
            wait_event = existing
        else:
            own_event = threading.Event()
            _inflight_events[cache_key] = own_event
    if wait_event is not None:
        wait_event.wait(timeout=8.0)
        with _preview_cache_lock:
            cached = _preview_cache.get(cache_key)
            if cached is not None:
                _preview_cache.move_to_end(cache_key)
                return _preview_response(cached[0], cached[1], cached[2])
        with _inflight_lock:
            if cache_key not in _inflight_events:
                own_event = threading.Event()
                _inflight_events[cache_key] = own_event
    slot_acquired = False
    try:
        slot_acquired = _render_slots.acquire(timeout=4.0)
        if not slot_acquired:
            raise HTTPException(503,'预览正在生成，请稍后更新',headers={'Retry-After':'1'})
        with tempfile.TemporaryDirectory(prefix='omp-preview-') as directory:
            root=Path(directory);source=root/'sheet.pdf'
            preview_warnings: list[str] = []
            try:
                source.write_bytes(paper.pdf(template,only_page=page,strict=strict,warnings=preview_warnings))
            except TemplateValidationError as error:
                raise HTTPException(422,error.public_message)
            except (ValueError,TypeError,KeyError,OverflowError) as error:
                raise HTTPException(422,str(error))
            except Exception as error:
                _LOGGER.exception('Unexpected PDF preview error on page %s', page)
                raise HTTPException(503,'预览渲染暂时异常，请重试',headers={'Retry-After':'1'}) from error
            flags=subprocess.CREATE_NO_WINDOW if hasattr(subprocess,'CREATE_NO_WINDOW') else 0
            content: bytes | None = None
            media_type = ''
            if cairo:
                svg_file = root / 'preview.svg'
                try:
                    rendered = subprocess.run([cairo,'-svg','-f','1','-l','1',str(source),str(svg_file)],capture_output=True,timeout=15,creationflags=flags)
                except subprocess.TimeoutExpired:
                    raise HTTPException(503,'PDF预览生成超时，请稍后更新')
                if rendered.returncode == 0 and svg_file.exists():
                    content, media_type = svg_file.read_bytes(), 'image/svg+xml'
            if content is None:
                if not ppm:
                    raise HTTPException(503,'PDF预览生成失败，请检查服务器的PDF渲染工具')
                try:
                    rendered=subprocess.run([ppm,'-r','220','-f','1','-l','1','-singlefile','-png',str(source),str(root/'preview')],capture_output=True,timeout=15,creationflags=flags)
                except subprocess.TimeoutExpired:raise HTTPException(503,'PDF预览生成超时，请稍后更新')
                png_file=root/'preview.png'
                if rendered.returncode==0 and png_file.exists():
                    content,media_type=png_file.read_bytes(),'image/png'
                else:
                    try:
                        rendered=subprocess.run([ppm,'-r','220','-f','1','-l','1','-singlefile','-jpeg','-jpegopt','quality=92',str(source),str(root/'preview')],capture_output=True,timeout=15,creationflags=flags)
                    except subprocess.TimeoutExpired:raise HTTPException(503,'PDF预览生成超时，请稍后更新')
                    jpg_file=root/'preview.jpg'
                    if rendered.returncode or not jpg_file.exists():raise HTTPException(503,'PDF预览生成失败，请检查服务器的PDF渲染工具')
                    content,media_type=jpg_file.read_bytes(),'image/jpeg'
            warnings_tuple = tuple(preview_warnings)
            with _preview_cache_lock:
                _preview_cache[cache_key]=(content,media_type,warnings_tuple)
                _preview_cache.move_to_end(cache_key)
                while len(_preview_cache)>_PREVIEW_CACHE_MAX:
                    _preview_cache.popitem(last=False)
            return _preview_response(content, media_type, warnings_tuple)
    finally:
        if slot_acquired:
            _render_slots.release()
        if own_event is not None:
            with _inflight_lock:
                if _inflight_events.get(cache_key) is own_event:
                    _inflight_events.pop(cache_key, None)
            own_event.set()
