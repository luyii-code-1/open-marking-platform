import hashlib
import hmac
import json
import secrets
import time
import os
from typing import Annotated
from urllib.parse import quote
from uuid import uuid4

from fastapi import FastAPI, Depends, Header, HTTPException, UploadFile, File, Form, Request, Body
from fastapi.responses import Response, JSONResponse, FileResponse, RedirectResponse
from pathlib import Path
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from .app_runtime import lifespan
from .lifecycle import RESULTS_REVIEW_GUIDE
from .db import connect, find, get, objects, put
from .scoring import cents, final_score
from .user_agent_tracker import fetch_last_user_agents
from . import db as database
from . import paper, statistics_sheet


app = FastAPI(title='Open Marking Platform',version='0.1.0',lifespan=lifespan,
              openapi_url=None, docs_url=None, redoc_url=None, swagger_ui_oauth2_redirect_url=None)
from .api_docs import router as api_docs_router
app.include_router(api_docs_router)
from .web_static import WebStaticFiles, PublicAssetMiddleware
web_distribution=Path(__file__).resolve().parents[1]/'web'/'dist'
web_files=WebStaticFiles(web_distribution) if web_distribution.is_dir() else None
if web_files is not None:
    app.add_middleware(PublicAssetMiddleware, files=web_files)
from .paper_fonts import router as paper_fonts_router
app.include_router(paper_fonts_router)
from .observability.requests import RequestLogMiddleware
from .heavy_reads import HeavyReadMiddleware
from .maintenance import MaintenanceModeMiddleware
app.add_middleware(MaintenanceModeMiddleware)
app.add_middleware(HeavyReadMiddleware)
app.add_middleware(RequestLogMiddleware)
from .observability.access import AccessLogMiddleware
app.add_middleware(AccessLogMiddleware)


from .identifiers import InvalidIdentifier,IdentifierConflict,prepare_questions

@app.exception_handler(InvalidIdentifier)
async def invalid_identifier(request,error):
    return JSONResponse(status_code=422,content={'detail':str(error)})

@app.exception_handler(IdentifierConflict)
async def conflicting_identifier(request,error):
    return JSONResponse(status_code=409,content={'detail':str(error)})


from .dependencies import password_hash,user,admin,scan_user,scan_admin,require,scan_batch,set_request_actor


@app.get('/api/v1/system/build')
def system_build():
    path=web_distribution/'version.json'
    if not path.is_file():return JSONResponse({'detail':'前端尚未构建'},status_code=503,headers={'Cache-Control':'no-store'})
    return JSONResponse(json.loads(path.read_text(encoding='utf-8')),headers={'Cache-Control':'no-store'})


class Login(BaseModel):
    username: str = Field(min_length=1,max_length=100)
    password: str = Field(min_length=1,max_length=200)
    portal: str | None = None


class Account(Login):
    name: str = Field(min_length=1,max_length=100)
    role: str = 'teacher'


@app.get('/api/v1/auth/bootstrap-status')
def bootstrap_status():
    with connect() as db:
        available = db.execute('SELECT 1 FROM users LIMIT 1').fetchone() is None
    return JSONResponse({'available': available}, headers={'Cache-Control': 'no-store'})


@app.post('/api/v1/auth/bootstrap')
def bootstrap(body: Account,request:Request=None,
              initialization_token: Annotated[str | None, Header(alias='X-OMP-Bootstrap-Token')]=None):
    if len(body.password)<10:
        raise HTTPException(422,'管理员密码至少10个字符')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        if db.execute('SELECT 1 FROM users LIMIT 1').fetchone():
            raise HTTPException(409,'管理员已创建')
        configured = os.getenv('OMP_BOOTSTRAP_TOKEN', '').strip()
        if len(configured) < 32 or not hmac.compare_digest(
            configured.encode('utf-8'), (initialization_token or '').encode('utf-8')
        ):
            raise HTTPException(403, '初始化令牌未配置或无效')
        identifier=str(uuid4())
        db.execute('INSERT INTO users VALUES(?,?,?,?,?)',(identifier,body.username,body.name,'admin',password_hash(body.password)))
        put(db,'account-events',{'user_id':identifier,'action':'bootstrap','username':body.username,'name':body.name,'role':'admin'},identifier)
    set_request_actor(request, {'id':identifier,'username':body.username,'role':'admin'})
    return {'status':'created'}


@app.post('/api/v1/auth/login')
def login(body: Login,request:Request=None):
    from .rate_limit import credit_password_success, reserve_password_attempt
    source = (getattr(request.state, 'access_client_ip', None)
              or (request.client.host if request.client else None)) if request else None
    with connect() as db:
        reservations = reserve_password_attempt(db, body.username, source or 'unknown')
    with connect() as db:
        row=db.execute('SELECT * FROM users WHERE username=?',(body.username,)).fetchone()
        stored=row['password'] if row else password_hash('invalid-password')
        if not hmac.compare_digest(stored,password_hash(body.password,stored.split(':')[0])) or row is None:
            raise HTTPException(401,'账号或密码错误')
        if body.portal not in (None,'admin','marking','system_admin'):raise HTTPException(422,'登录入口无效')
        if body.portal=='system_admin' and row['role']!='admin':raise HTTPException(403,'扫描台覆盖识读结果需要系统管理员权限')
        if body.portal=='admin' and row['role']!='admin':raise HTTPException(403,'仅系统管理员可访问管理后台')
        from .accounts import session
        db.execute('BEGIN IMMEDIATE')
        latest=db.execute('SELECT * FROM users WHERE id=?',(row['id'],)).fetchone()
        if not latest or not hmac.compare_digest(latest['password'],stored) or latest['role']!=row['role']:
            raise HTTPException(401,'账号凭据或权限已变更，请重新登录')
        value=session(db,dict(latest),'password',request)
        credit_password_success(db, reservations)
        set_request_actor(request, dict(latest))
        return value


@app.get('/api/v1/auth/me')
def me(current=Depends(user)):
    return current


@app.get('/api/v1/users')
def users(current=Depends(admin)):
    with connect() as db:
        profiles={p['id']:p for p in objects(db,'teacher-profiles')}
        ua_map=fetch_last_user_agents(db)
        return [{**dict(r),'subjects':profiles.get(r['id'],{}).get('subjects',[]),'grade_ids':profiles.get(r['id'],{}).get('grade_ids',[]),'tags':profiles.get(r['id'],{}).get('tags',[]),'school_tags':profiles.get(r['id'],{}).get('school_tags',[]),'permission_scopes':profiles.get(r['id'],{}).get('permission_scopes',{}),'last_user_agent':ua_map.get(r['id'],(None,None))[0],'last_request_at':ua_map.get(r['id'],(None,None))[1]} for r in db.execute('SELECT id,username,name,role FROM users')]


@app.get('/api/v1/users/user-agents')
def user_last_agents(current=Depends(admin)):
    with connect() as db:
        rows=db.execute(
            'SELECT u.id,u.username,u.name,u.role,r.user_agent AS last_user_agent,r.updated_at AS last_request_at '
            'FROM users u LEFT JOIN user_last_request r ON r.user_id=u.id '
            'ORDER BY COALESCE(r.updated_at, 0) DESC, u.username ASC'
        ).fetchall()
        return [dict(r) for r in rows]


@app.post('/api/v1/users')
def create_user(body: Account,current=Depends(admin)):
    if body.role not in ('admin','manager','teacher') or len(body.password)<10:
        raise HTTPException(422,'角色无效或密码不足10位')
    if current['role']=='manager' and body.role!='teacher':raise HTTPException(403,'管理教师只能创建普通教师账号')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        if db.execute('SELECT 1 FROM users WHERE username=?',(body.username,)).fetchone():
            raise HTTPException(409,'账号已存在')
        result={'id':str(uuid4()),'username':body.username,'name':body.name,'role':body.role}
        db.execute('INSERT INTO users VALUES(?,?,?,?,?)',(*result.values(),password_hash(body.password)))
        put(db,'account-events',{'user_id':result['id'],'action':'created',**{k:result[k] for k in ('username','name','role')}},current['id'])
    return result


KINDS={'projects':(), 'subjects':('project_id','projects'), 'groups':('subject_id','subjects'), 'classes':(), 'students':('class_id','classes'), 'templates':('group_id','groups'), 'scan-batches':('group_id','groups'), 'assignments':('template_id','templates'), 'score-conversions':()}
from .exam_status import ExamStatusFilter, STATUS_FIELDS, project_views, filter_projects


_ADMIN_LIST_CACHE_DOMAINS = {
    'projects': ('projects', 'subjects', 'groups', 'deletion_locks'),
    'subjects': ('subjects',),
    'groups': ('groups', 'grades', 'scanned_groups', 'projects', 'subjects'),
    'templates': ('templates',),
    'assignments': ('assignments',),
    'classes': ('classes',),
    'students': ('students',),
    'score-conversions': ('score-conversions',),
}
_VISIBILITY_LIST_DOMAINS = (
    'groups', 'subjects', 'projects', 'grades', 'scanned_groups', 'templates',
    'assignments', 'delegated-tasks', 'classes', 'students', 'rosters',
    'submissions', 'result-snapshots', 'tags', 'tag-meta', 'teacher-profiles',
    'users', 'deletion_locks',
)
_LIST_CACHE_DOMAINS = {
    'projects': _VISIBILITY_LIST_DOMAINS,
    'subjects': _VISIBILITY_LIST_DOMAINS,
    'groups': _VISIBILITY_LIST_DOMAINS,
    'templates': ('templates', 'assignments', 'delegated-tasks'),
    'assignments': ('assignments',),
    'classes': ('classes',),
    'students': ('students',),
    'score-conversions': ('score-conversions',),
}
_DASHBOARD_CACHE_DOMAINS = (
    'projects', 'subjects', 'groups', 'templates', 'students', 'exceptions',
    'submissions', 'tasks', 'assignments', 'review_results', 'review_allocations',
    'regrade_queue', 'deletion_locks',
)


def list_route(kind):
    if kind=='scan-batches':
        def batches_endpoint(response:Response,group_id:str|None=None,include_receipts:bool=False,current=Depends(scan_admin)):
            filters={}
            if group_id:filters['group_id']=group_id
            if current['role']=='scanner':filters['scanner_device_id']=current['id']
            response.headers['Cache-Control']='private, no-store'
            from .room_tags import batch_tag_views
            from .workflow import batches_progress
            with connect() as db:
                db.execute('BEGIN')
                batches=find(db,kind,**filters) if filters else objects(db,kind)
                progress=batches_progress(db,batches,include_receipts=bool(group_id and include_receipts))
                tags=batch_tag_views(db,batches)
                return [{**b,'room_tags':tags[b['id']],**progress[b['id']]} for b in batches]
        return batches_endpoint

    def endpoint(current=Depends(scan_user if kind in ('projects','subjects','groups','templates') else user)):
        role = current['role']
        if role not in ('admin', 'scanner') and kind not in ('assignments', 'templates', 'groups', 'subjects', 'projects'):
            raise HTTPException(403, '需要管理员权限')

        def _compute():
            with connect() as db:
                if kind=='projects':db.execute('BEGIN')
                values=objects(db,kind)
                if kind=='templates':
                    from .richtext import sanitize_template_html
                    values=[sanitize_template_html(v) for v in values]
                if kind=='projects':values=project_views(db,values)
                if kind=='groups':
                    grades={g['id']:g['name'] for g in objects(db,'grades')}
                    scanned={r[0] for r in db.execute('SELECT group_id FROM scanned_groups')}
                    statistics_projects={p['id'] for p in find(db,'projects',category='statistics')}
                    statistics_subjects={s['id'] for s in objects(db,'subjects') if s.get('project_id') in statistics_projects}
                    values=[{**v,'grade_name':grades.get(v.get('grade_id'),''),'template_locked':v['id'] in scanned,
                             'statistics_mode':v.get('subject_id') in statistics_subjects} for v in values]
                if role=='admin':
                    return values
                if role=='scanner':
                    if kind=='templates':return [{k:v[k] for k in ('id','name','group_id','paper','sides','status','revision','layout_version') if k in v} for v in values]
                    fields={'projects':('id','name','status',*STATUS_FIELDS),'subjects':('id','name','project_id'),'groups':('id','name','subject_id','template_id','frozen','grade_id','grade_name')}
                    return [{k:v[k] for k in fields[kind] if k in v} for v in values]
                assigned=[a for a in objects(db,'assignments') if current['id'] in (a.get('user_ids',[])+a.get('arbitrator_ids',[]))]
                templates={a['template_id'] for a in assigned}
                if kind=='assignments': return assigned
                from .review import delegated_questions
                delegated=delegated_questions(db,current['id'])
                if kind=='templates':
                    allowed_ids={tid for tid,_ in delegated}
                    return [t if t['id'] in templates else {**t,'questions':[q for q in t['questions']
                            if (t['id'],q['id']) in delegated]} for t in values if t['id'] in templates or t['id'] in allowed_ids]
                templates.update(tid for tid,_ in delegated)
                groups={t['group_id'] for t in objects(db,'templates') if t['id'] in templates}
                from .visibility import result_groups
                groups.update(result_groups(db,current['id']))
                if kind=='groups': return [g for g in values if g['id'] in groups]
                subjects={g['subject_id'] for g in objects(db,'groups') if g['id'] in groups and 'subject_id' in g}
                if kind=='subjects': return [s for s in values if s['id'] in subjects]
                projects={s['project_id'] for s in objects(db,'subjects') if s['id'] in subjects}
                if kind=='projects': return [p for p in values if p['id'] in projects]
                raise HTTPException(403,'需要管理员权限')

        from .cache import cached_json
        if role in ('admin', 'scanner'):
            domains = _ADMIN_LIST_CACHE_DOMAINS.get(kind, (kind,))
            cache_key = f'role:{role}'
            return cached_json(f'list-{kind}-v1', cache_key, domains, 180, _compute)
        domains = _LIST_CACHE_DOMAINS.get(kind, (kind,))
        cache_key = f'user:{current["id"]}:{role}'
        min_fresh = 5 if kind in ('groups', 'subjects') else 0
        return cached_json(f'list-{kind}-v1', cache_key, domains, 180, _compute, min_fresh_seconds=min_fresh)
    if kind=='projects':
        def projects_endpoint(exam_status:ExamStatusFilter='all',school_tag:str|None=None,current=Depends(scan_user)):
            return filter_projects(endpoint(current),exam_status,school_tag=school_tag)
        return projects_endpoint
    return endpoint


def create_route(kind):
    def endpoint(body:dict,current=Depends(scan_admin if kind=='scan-batches' else admin)):
        if kind=='score-conversions' and current['role']!='admin':raise HTTPException(403,'需要系统管理员权限')
        with connect() as db:
            db.execute('BEGIN IMMEDIATE')
            parent=KINDS[kind]
            if parent:
                if not isinstance(body.get(parent[0]),str):raise HTTPException(422,'所属记录编号无效')
                require(db,body.get(parent[0]),parent[1])
            value=dict(body)
            if kind=='scan-batches':value={k:body[k] for k in ('group_id','room','back_order','room_tag_ids') if k in body}
            value.pop('id',None)
            if kind in ('projects','subjects','groups','classes','students','templates') and not str(value.get('name','')).strip():
                raise HTTPException(422,'请填写名称')
            if kind=='projects':
                category=value.get('category','exam')
                if category not in ('exam','statistics'):raise HTTPException(422,'项目类别无效')
                value['category']=category
                value.pop('statistics_group_id',None)
                value['status']='draft'
                for field in STATUS_FIELDS:value.pop(field,None)
                from .school import clean_school_tags
                value['school_tags']=clean_school_tags(db,body.get('school_tags'),current['id'])
                value['exam_status_mode']='auto'
                value['created_at']=time.time()
            if kind=='subjects' and value.get('group_mode','custom') not in ('custom','default'):raise HTTPException(422,'分组方式无效')
            if kind=='groups':
                from .statistics_projects import is_statistics_group, statistics_group_creation_receipt
                grouping=value.pop('statistics_grouping', None)
                if 'statistics_grouping' in body and (grouping not in ('shared','per_grade') or not is_statistics_group(db,value)):
                    raise HTTPException(422,'请选择统计题卡的年级分组方式')
                receipt = None
                if grouping and 'request_id' in body:
                    value.pop('request_id')
                    receipt, replay = statistics_group_creation_receipt(db, body, current['id'])
                    if replay is not None:
                        return replay
                value['template_id']=None
                value.pop('statistics_group', None)
                value.setdefault('roster_mode','open')
                if value.get('template_creation','native') not in ('native','blank','completed'):
                    raise HTTPException(422,'制卡方式无效')
                if grouping is not None or 'grade_ids' in value or (value.get('grade_id') and is_statistics_group(db, value)):
                    from .school import statistics_grade_assignment
                    value.update(statistics_grade_assignment(db, value, body))
                elif value.get('grade_id'):
                    require(db, value['grade_id'], 'grades')
                enabled=bool(value.pop('conversion_enabled',False))
                cid=value.get('conversion_id') or None
                if enabled or cid:
                    if is_statistics_group(db, value):raise HTTPException(422,'请选择考试项目设置赋分')
                    if not cid:raise HTTPException(422,'启用赋分时请选择赋分方案')
                    config=require(db,cid,'score-conversions')
                    value['conversion_mode']='override'
                    value['conversion_id']=cid
                    value['conversion_revision']=config.get('revision',1)
                else:
                    value['conversion_mode']='none'
                    value['conversion_id']=None
                if grouping:
                    units = [value]
                    if grouping == 'per_grade':
                        units = [{**value, 'grade_id': grade_id, 'grade_ids': [grade_id]}
                                 for grade_id in value['grade_ids']]
                    groups = [put(db, kind, unit, current['id']) for unit in units]
                    if receipt is not None:
                        put(db, 'statistics-group-creation-requests',
                            {**receipt, 'group_ids': [group['id'] for group in groups]}, current['id'])
                    return {'groups': groups}
            if kind=='classes':
                from .school import assign_class
                assign_class(db,value,body,current['id'])
            if kind=='templates':
                group=require(db,value['group_id'],'groups')
                if group.get('statistics_group'):raise HTTPException(422,'请在统计项目中设计题卡')
                if group.get('frozen'):raise HTTPException(409,RESULTS_REVIEW_GUIDE)
                value.pop('statistics_sheet',None)
                if value.get('paper') not in ('A3','A4') or value.get('sides') not in (1,2):
                    raise HTTPException(422,'纸型或单双面无效')
                is_external='external_sheet' in value
                value.update(revision=0,status='draft',layout_version=4)
                if is_external:
                    value['notice_template']='none'
                    value['auto_subjective_layout']=False
                    value['uniform_subjective']=False
                else:
                    value.setdefault('notice_template','standard-v1')
                from .sheet_style import defaults
                from .richtext import sanitize_template_html
                defaults(value)
                prepare_questions(value)
                sanitize_template_html(value)
                from .statistics_projects import set_template_mode
                set_template_mode(db,group,value)
            if kind=='assignments':
                from .review import assignment_template
                from .review_pools import validate_pool_assignment
                from .db import add_audit, mark_db_dirty
                template=assignment_template(db,value['template_id'])
                ids=value.get('user_ids',[])
                if not isinstance(ids,list) or len(set(ids))!=len(ids): raise HTTPException(422,'请选择不重复的阅卷教师')
                anchor_qid=(value.get('question_ids') or [value.get('question_id')])[0]
                previous=[a for a in objects(db,'assignments') if a['template_id']==value['template_id'] and a['question_id']==anchor_qid]
                if not ids:
                    target = next((a for a in objects(db,'assignments') if value.get('id') and a['id']==value['id']), previous[-1] if previous else None)
                    if target:
                        active_tasks = [
                            t for t in find(db, 'tasks', template_id=target['template_id'], question_id=target['question_id'])
                            if t.get('status') in ('claimed', 'completed', 'reported') or t.get('exception_assignment')
                        ]
                        if active_tasks:
                            raise HTTPException(409, '该分配池已有评阅或领卷记录，无法退回未分配')
                        db.execute('UPDATE objects SET deleted=1 WHERE id=?', (target['id'],))
                        db.execute('DELETE FROM review_allocations WHERE question_id=?', (target['question_id'],))
                        db.execute('DELETE FROM allocation_state WHERE question_id=?', (target['question_id'],))
                        db.execute('DELETE FROM regrade_queue WHERE question_id=?', (target['question_id'],))
                        add_audit(db, current['id'], 'unassign', target['id'], {'template_id': target['template_id'], 'question_id': target['question_id']})
                        mark_db_dirty(db, 'assignments')
                        return {'unassigned': True, 'deleted': True, 'id': target['id']}
                    return {'unassigned': True, 'deleted': False, 'id': None}
                for identifier in ids:
                    if not db.execute('SELECT 1 FROM users WHERE id=?',(identifier,)).fetchone(): raise HTTPException(422,'教师不存在')
                weights=value.get('weights',{})
                if not isinstance(weights,dict) or any(k not in ids or not isinstance(w,(int,float)) or not 0<=w<=255 for k,w in weights.items()): raise HTTPException(422,'教师权重应在0至255之间')
                arbitrators=value.get('arbitrator_ids',[])
                if not isinstance(arbitrators,list) or any(not db.execute('SELECT 1 FROM users WHERE id=?',(identifier,)).fetchone() for identifier in arbitrators):raise HTTPException(422,'仲裁教师无效')
                arb_weights=value.get('arbitrator_weights',{})
                if not isinstance(arb_weights,dict) or any(k not in arbitrators or type(w) not in (int,float) or not 0<=w<=255 for k,w in arb_weights.items()):
                    raise HTTPException(422,'仲裁权重应在0至255之间')
                alloc_mode = value.get('allocation_mode', 'equal')
                if alloc_mode not in ('equal', 'free'):
                    raise HTTPException(422, '任务分配模式无效')
                value['allocation_mode'] = alloc_mode
                if previous and not value.get('id'): value['id']=previous[-1]['id']
                pool_cfg, absorbed_ids = validate_pool_assignment(db, template, value)
                from .allocation import validate as validate_assignment
                validate_assignment(value, pool_cfg)
            if kind=='students':
                from .class_memberships import validate_student_classes
                validate_student_classes(db,value,body)
                from .candidate_numbers import validate
                value['extra_candidate_numbers']=validate(db,value.get('candidate_number'),extra_numbers=value.get('extra_candidate_numbers'))
                if 'tags' in value:
                    from .school import clean_class_tags
                    value['tags']=clean_class_tags(value['tags'])
            if kind=='score-conversions':
                if value.get('project_id'):require(db,value['project_id'],'projects')
                from .conversion import validate_conversion
                if not isinstance(value.get('name'),str) or not 1<=len(value['name'].strip())<=100:raise HTTPException(422,'请填写100字以内方案名称')
                try: validate_conversion(value)
                except (ValueError,KeyError,TypeError) as error: raise HTTPException(422,str(error))
                value['revision']=1
            if kind=='scan-batches':
                if value.get('back_order','same') not in ('same','reverse') or not isinstance(value.get('room',''),str) or len(value.get('room',''))>100:raise HTTPException(422,'背面顺序或备注无效')
                value.setdefault('back_order','same')
                value.pop('scanner_device_id',None)
                if current['role']=='scanner':value['scanner_device_id']=current['id']
                group=require(db,value['group_id'],'groups')
                from .room_tags import snapshot,project_for_group
                tag_ids=value.pop('room_tag_ids',[])
                if not isinstance(tag_ids,list):raise HTTPException(422,'考场标签应为编号列表')
                value['room_tags']=snapshot(db,project_for_group(db,group['id']),tag_ids,group=group)
                if group.get('grade_id'):value['grade_id']=group['grade_id']
                if group.get('frozen'):raise HTTPException(409,RESULTS_REVIEW_GUIDE)
                if not group.get('template_id'):
                    raise HTTPException(422,'请先发布题卡')
                template=require(db,group['template_id'],'templates')
                from .scanner_pipeline import statistics_batch_grade
                selected_grade_id=statistics_batch_grade(
                    db,group,template,body.get('statistics_grade_id'),default_to_sole_grade=True)
                if selected_grade_id is not None:value['statistics_grade_id']=selected_grade_id
                if template.get('statistics_mode') or statistics_sheet.enabled(template):
                    value['room']=''
                value.update(status='front',template_id=template['id'],template_revision=template['revision'])
            if kind=='subjects':
                from .electives import subject_tag
                tag=subject_tag(db,value['name'],current['id'])
                value.update(name=tag['name'],subject_tag_id=tag['id'])
            catalog_ids=value.pop('catalog_ids',[]) if kind=='projects' else []
            result=put(db,kind,value,current['id'])
            if kind=='projects' and catalog_ids:
                from .electives import create_exam_subjects
                create_exam_subjects(db,result,catalog_ids,current['id'])
            if kind=='subjects' and value.get('group_mode')=='default':
                from .templates import default_group
                group=default_group(db,result['id'],current['id']);result['default_group_id']=group['id']
            if kind=='assignments':
                from .db import mark_db_dirty
                for aid in absorbed_ids:
                    old_row = get(db, aid, 'assignments')
                    db.execute('UPDATE objects SET deleted=1 WHERE id=?', (aid,))
                    if old_row and old_row['question_id'] != pool_cfg['anchor_id']:
                        db.execute('DELETE FROM review_allocations WHERE question_id=?', (old_row['question_id'],))
                        db.execute('DELETE FROM allocation_state WHERE question_id=?', (old_row['question_id'],))
                if absorbed_ids:
                    mark_db_dirty(db, 'assignments')
                from .allocation import ensure
                from .review_pools import sync_unscored_claimed_tasks
                ensure(db,template,pool_cfg,result)
                sync_unscored_claimed_tasks(db,template['id'],pool_cfg,current['id'])
            if kind=='projects':return project_views(db,[result])[0]
            return result
    return endpoint


from .cards.api import register_card_api, shared_template_routes


for kind in KINDS:
    app.add_api_route('/api/v1/'+kind,list_route(kind),methods=['GET'],name='list_'+kind)
    app.add_api_route('/api/v1/'+kind,create_route(kind),methods=['POST'],name='create_'+kind)

shared_template_routes.add_api_route('/templates', list_route('templates'), methods=['GET'], name='list_card_templates')
shared_template_routes.add_api_route('/templates', create_route('templates'), methods=['POST'], name='create_card_template')
register_card_api(app)


@app.delete('/api/v1/assignments/{identifier}')
def delete_assignment(identifier: str, current=Depends(admin)):
    from .db import add_audit, mark_db_dirty
    from .review import assignment_template
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        row = require(db, identifier, 'assignments')
        assignment_template(db, row['template_id'])
        active_tasks = [
            t for t in find(db, 'tasks', template_id=row['template_id'], question_id=row['question_id'])
            if t.get('status') in ('claimed', 'completed', 'reported') or t.get('exception_assignment')
        ]
        if active_tasks:
            raise HTTPException(409, '该分配池已有评阅或领卷记录，不能直接解散')
        db.execute('UPDATE objects SET deleted=1 WHERE id=?', (identifier,))
        db.execute('DELETE FROM review_allocations WHERE question_id=?', (row['question_id'],))
        db.execute('DELETE FROM allocation_state WHERE question_id=?', (row['question_id'],))
        db.execute('DELETE FROM regrade_queue WHERE question_id=?', (row['question_id'],))
        add_audit(db, current['id'], 'delete', identifier, {'template_id': row['template_id'], 'question_id': row['question_id']})
        mark_db_dirty(db, 'assignments')
        return {'deleted': True, 'id': identifier}


@app.get('/api/v1/dashboard')
def dashboard(current=Depends(user)):
    from .cache import cached_json
    from .workspace_activity import pending_review_cards

    def _compute():
        with connect() as db:
            if current['role'] != 'admin':
                assigned={a['template_id'] for a in objects(db,'assignments') if current['id'] in (a.get('user_ids',[])+a.get('arbitrator_ids',[]))}
                templates=[t for t in objects(db,'templates') if t['id'] in assigned]
                pending=sum(row['pending'] for row in pending_review_cards(db,current['id']))
                return {'groups':len({t['group_id'] for t in templates}),'pending_tasks':pending}
            counts=dict(db.execute("""SELECT kind,COUNT(*) FROM objects WHERE deleted=0 AND
                       (kind IN ('projects','groups','students') OR (kind='exceptions' AND
                       json_extract(body,'$.status')='open' AND COALESCE(json_extract(body,'$.kind'),'')!='excellent'))
                       GROUP BY kind""").fetchall())
            pending_cards=pending_review_cards(db)
            return {
                'projects':counts.get('projects',0),
                'groups':counts.get('groups',0),
                'students':counts.get('students',0),
                'exceptions':counts.get('exceptions',0),
                'pending_tasks':sum(card['pending'] for card in pending_cards),
                'pending_card':pending_cards[0] if pending_cards else None,
            }

    cache_key = 'role:admin' if current['role'] == 'admin' else f"user:{current['id']}:{current['role']}"
    return cached_json('dashboard-v1', cache_key, _DASHBOARD_CACHE_DOMAINS, 30, _compute, min_fresh_seconds=5)


@app.get('/api/v1/scan-batches/{identifier}')
def batch(identifier:str,current=Depends(scan_admin)):
    with connect() as db:
        value=scan_batch(db,identifier,current)
        return {**value,'group_frozen':bool(require(db,value['group_id'],'groups').get('frozen'))}


@app.get('/api/v1/health')
def health():
    with connect() as db: db.execute('SELECT 1')
    return {'status':'ok'}


@app.get('/api/v1/scan-batches/{identifier}/pages')
def pages(identifier:str,response:Response,current=Depends(scan_admin)):
    response.headers['Cache-Control']='private, no-store'
    with connect() as db:
        db.execute('BEGIN')
        batch=scan_batch(db,identifier,current)
        from .workflow import batch_admitted_pages
        admitted=batch_admitted_pages(db,batch)
        open_reasons={}
        pending_reviews=set()
        for exc in find(db,'exceptions',batch_id=identifier,status='open'):
            if exc.get('kind')=='excellent':continue
            pid=exc.get('page_id')
            if pid and exc.get('reason'):open_reasons.setdefault(pid,exc['reason'])
            if pid and exc.get('kind')=='scan_quality' and exc.get('source')=='scanner':pending_reviews.add(pid)
        from .osd import build_osd_geometry
        tpl=get(db,batch.get('template_id'),'templates') if batch.get('template_id') else None
        osd_geometry=build_osd_geometry(tpl)
        rows=find(db,'pages',batch_id=identifier)
        rows.sort(key=lambda p:(p['side'],p['sequence']))
        return [{**p,'admitted':not p.get('excluded') and (p['id'] in admitted or bool(p.get('linked_submission_id'))),
                 **({'osd_geometry':osd_geometry} if osd_geometry else {}),
                 **({'exception_reason':open_reasons[p['id']]} if p['id'] in open_reasons else {}),
                 **({'cloud_review_pending':True} if p['id'] in pending_reviews else {})} for p in rows]


@app.post('/api/v1/scan-batches/{identifier}/pages')
def upload_page(identifier:str,file:UploadFile=File(),capture_id:str=Form(),side:str=Form(),sequence:int=Form(),
                quality_report:str=Form('{}'),pending_review:bool=Form(False),
                scanner_error:str=Form(''),scanner_recognition:str=Form(''),current=Depends(scan_admin)):
    from .scan_quality import parse,ISSUES
    quality=parse(quality_report)
    clean_scanner_error=(scanner_error or '').strip()[:600]
    client_report=None
    if scanner_recognition and len(scanner_recognition)<=65536:
        try:
            parsed_rec=json.loads(scanner_recognition)
            if isinstance(parsed_rec,dict):
                client_report={k:parsed_rec[k] for k in ('candidate_number','absent_mark','selections','error','warnings') if k in parsed_rec}
        except Exception:
            client_report=None
    from uuid import UUID
    try: capture_id=str(UUID(capture_id))
    except ValueError: raise HTTPException(422,'采集编号无效')
    if side not in ('front','back') or sequence<1: raise HTTPException(422,'面或顺序无效')
    data=file.file.read(30*1024*1024+1)
    if len(data)>30*1024*1024: raise HTTPException(413,'图片超过30MB')
    digest=hashlib.sha256(data).hexdigest()
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        batch=scan_batch(db,identifier,current)
        existing=get(db,capture_id,'pages')
        if existing:
            if existing['sha256']!=digest or existing['batch_id']!=identifier or existing['side']!=side or existing['sequence']!=sequence: raise HTTPException(409,'采集编号冲突')
            if existing['status']=='quarantined' and not (pending_review and existing.get('review_upload')):
                return JSONResponse(status_code=409,content={**existing,'detail':'该页已隔离，批次冻结'})
            return existing
        group=require(db,batch['group_id'],'groups')
        subject=require(db,group['subject_id'],'subjects')
        from .scan_image_access import requires_ros
        if requires_ros(db,require(db,subject['project_id'],'projects')):
            return JSONResponse(
                status_code=503,
                content={
                    'detail': '当前考试已启用对象存储直传，请通过扫描台自动上传（异常卷将自动编号入库并进入后台纠错区）',
                    'code': 'use_ros_direct_upload',
                    'ros_required': True,
                    'recommended_endpoint': f'/api/v1/scanner/batches/{identifier}/pages/register',
                },
            )
        if group.get('frozen'):raise HTTPException(409,RESULTS_REVIEW_GUIDE)
        if group.get('template_id')!=batch['template_id']:raise HTTPException(409,'本批次题卡已更换，请使用当前正式题卡新建批次')
        if batch['status']=='paired' or (batch['status']=='frozen' and not pending_review):
            raise HTTPException(409,'批次已冻结或已确认')
        template=require(db,batch['template_id'],'templates')
        try:image,value=paper.decode(data,template)
        except ValueError as error:raise HTTPException(422,str(error))
        if side=='back' and template['sides']==1: raise HTTPException(422,'单面题卡不需要背面')
        duplicate_slot=any(p['side']==side and p['sequence']==sequence and not p.get('excluded')
                           for p in find(db,'pages',batch_id=identifier))
        if duplicate_slot and not pending_review:raise HTTPException(409,'该顺序已采集，请处理补扫')
        from .lifecycle import writable
        writable(db,'scan-batches',batch)
        page={'id':capture_id,'batch_id':identifier,'side':side,'sequence':sequence,'sha256':digest,'status':'received','candidate_number':None,'image_url':f'/api/v1/pages/{capture_id}/image'}
        if quality:page['scanner_quality']=quality
        if clean_scanner_error:page['scanner_error']=clean_scanner_error
        if client_report:page['scanner_report']=client_report
        has_quality_issues=bool(quality and quality['issues'])
        fatal_quality_keys={'wrong_paper','multiple_qr','missing_markers','low_resolution','missing_binding','too_large','inspection_failed'}
        has_fatal_quality=bool(quality and fatal_quality_keys.intersection(quality['issues']))
        if pending_review or has_quality_issues:
            if pending_review:page['review_upload']=True
            if has_fatal_quality or duplicate_slot:
                batch['status']='frozen'
                put(db,'scan-batches',batch,current['id'])
            review_reasons=[ISSUES[i] for i in quality['issues']] if has_quality_issues else []
            if clean_scanner_error and clean_scanner_error not in review_reasons:
                review_reasons.append(clean_scanner_error)
            elif client_report and side=='front' and statistics_sheet.uses_candidate_number(template):
                raw_cand=str(client_report.get('candidate_number') or '').strip()
                if not raw_cand or set(raw_cand)<={'?'}:
                    review_reasons.append('扫描端识别：准考证号未填涂（空白）')
                elif '?' in raw_cand:
                    review_reasons.append(f'扫描端识别：准考证号缺填或存疑（{raw_cand}）')
            if duplicate_slot:review_reasons.append('同一面和序号已采集，请确认需保留的原图')
            default_reason=(
                '随正面异常卷整张上传（背面原图，正面核对修正后自动配对入库）'
                if pending_review and side=='back' and not has_quality_issues and not duplicate_slot
                else '扫描台已上传异常原图，待人工核查'
            )
            evidence_payload={
                **(quality or {}),
                **({'scanner_error':clean_scanner_error} if clean_scanner_error else {}),
                **({'scanner_report':client_report} if client_report else {}),
            }
            put(db,'exceptions',{'batch_id':identifier,'group_id':batch['group_id'],'page_id':capture_id,
                'kind':'scan_quality','source':'scanner','status':'open',
                'reason':'；'.join(review_reasons) or default_reason,
                **({'evidence':evidence_payload} if evidence_payload else {})},current['id'])
        if duplicate_slot or (pending_review and quality and {'wrong_paper','multiple_qr'}.intersection(quality['issues'])):
            page['status']='quarantined'
        status=200
        if not paper.manual_binding(template) and value!=paper.code(template,side):
            page['status']='quarantined'; batch['status']='frozen'
            put(db,'scan-batches',batch,current['id'])
            put(db,'exceptions',{'batch_id':identifier,'page_id':capture_id,'kind':'wrong_paper','status':'open','reason':'二维码与所选考卷或面不符'},current['id'])
            if not pending_review:status=409
        put(db,'pages',page,current['id'])
        if page.get('status') == 'quarantined':
            from .scan_identity import check_page as check_identity_page
            check_identity_page(db, page, current['id'])
        from .jobs import create_job, project_for_page
        job=None
        if page['status']!='quarantined':job=create_job(db,'process-page',{'page_id':capture_id})
        elif pending_review:job=create_job(db,'mirror',{'relative':'pages/'+capture_id+'.image','project_id':project_for_page(db,page)})
        storage=database.ROOT/'pages';storage.mkdir(parents=True,exist_ok=True)
        path=storage/(capture_id+'.image');temporary=path.with_suffix('.tmp')
        try:
            temporary.write_bytes(data)
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)
    if job:
        from .jobs import dispatch
        dispatch(job['id'])
        with connect() as db:page=require(db,capture_id,'pages')
    return JSONResponse(status_code=status,content={**page,'quality_review_required':pending_review or has_quality_issues}
                        if status==200 else {**page,'detail':'扫描中断：二维码不符，批次已冻结'})


@app.get('/api/v1/pages/{identifier}/image')
def page_image(identifier:str, ticket:bool=False,current=Depends(admin)):
    with connect() as db:
        page=require(db,identifier,'pages')
        from .lifecycle import project_for
        project_id=project_for(db,'pages',page)
        if ticket:
            from .scan_image_access import page_grant
            return JSONResponse(page_grant(db,page,project_id),headers={'Cache-Control':'private, no-store'})
        if page.get('ros_scan_only'):
            from .lifecycle import project_writable
            project_writable(db,project_id)
    if page.get('ros_scan_only'):
        from .ros_review_images import read_page
        return Response(read_page(page,project_id),media_type='image/jpeg',headers={'Cache-Control':'private, no-store'})
    from .storage import materialize
    from .scan_files import normalized_relative
    try:path=materialize(normalized_relative(page))
    except FileNotFoundError:path=materialize('pages/'+page['id']+'.image')
    return FileResponse(path)


@app.post('/api/v1/scan-batches/{identifier}/pair')
def pair(identifier:str,body:dict|None=Body(default=None),current=Depends(scan_admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        batch=scan_batch(db,identifier,current)
        def receipt(closed):
            if not body or body.get('include_receipts') is not True:
                return closed
            from .workflow import batch_progress
            return {**closed, **batch_progress(db, closed, include_receipts=True)}

        if batch['status']=='frozen': raise HTTPException(409,'批次已冻结，请处理异常')
        if batch['status']=='paired': return receipt(batch)
        if require(db,batch['group_id'],'groups').get('frozen'):raise HTTPException(409,RESULTS_REVIEW_GUIDE)
        template=require(db,batch['template_id'],'templates')
        all_pages=[p for p in find(db,'pages',batch_id=identifier) if not p.get('excluded') and not p.get('superseded')]
        anonymous = not statistics_sheet.uses_candidate_number(template)
        confirmed_pages = set()
        if anonymous:
            responses = find(db, 'statistics-responses', batch_id=identifier)
            confirmed_pages = {page_id for response in responses for page_id in response.get('pages', [])}
        page_list=[p for p in all_pages if not p.get('linked_submission_id') and p['id'] not in confirmed_pages]
        if all_pages and not page_list:
            batch['status']='paired';return receipt(put(db,'scan-batches',batch,current['id']))
        fronts=sorted([p for p in page_list if p['side']=='front'],key=lambda p:p['sequence'])
        backs=sorted([p for p in page_list if p['side']=='back'],key=lambda p:p['sequence'],reverse=batch.get('back_order')=='reverse')
        if not fronts or (template['sides']==2 and len(fronts)!=len(backs)): raise HTTPException(409,'正反面数量不符')
        if template['sides']==2 and batch.get('back_order')!='reverse':
            front_seqs=[p['sequence'] for p in fronts]
            back_by_seq={p['sequence']:p for p in backs}
            if len(back_by_seq)!=len(backs) or any(seq not in back_by_seq for seq in front_seqs):
                raise HTTPException(409,'正反面纸张序号不匹配，请核查漏扫或缺面后再确认配页')
            backs=[back_by_seq[seq] for seq in front_seqs]
        if any(p['status']=='received' for p in page_list):raise HTTPException(425,'页面正在后台识别，请稍后重试')
        if any(p['status']=='quarantined' for p in page_list): raise HTTPException(409,'存在定位或串卷隔离异常页，请先排除后配对')
        if any(p['status'] not in ('recognized','needs_review') for p in page_list): raise HTTPException(409,'存在未完成识读的异常页面')
        if anonymous:
            if any(p['status']!='recognized' for p in page_list): raise HTTPException(409,'存在待处理识别异常')
            from .statistics_projects import confirm
            page_sets=[[front]+([backs[i]] if template['sides']==2 else []) for i,front in enumerate(fronts)]
            local=[{'candidate_number':None,'pages':[p['id'] for p in pages]} for pages in page_sets]
            if body and 'local_pairs' in body and body['local_pairs']!=local:
                raise HTTPException(409,'本地配页清单与服务器页面记录不一致，请核查后重新确认')
            confirm(db,batch,template,page_sets,current['id'])
            return receipt(put(db,'scan-batches',{**batch,'status':'paired'},current['id']))
        if body and 'local_pairs' in body:
            expected_local=[{'candidate_number':(front.get('candidate_number') or ''),'pages':[front['id']]+([backs[i]['id']] if template['sides']==2 else [])} for i,front in enumerate(fronts)]
            req_local=[{'candidate_number':(item.get('candidate_number') or ''),'pages':item.get('pages')} for item in (body['local_pairs'] or [])] if isinstance(body['local_pairs'],list) else None
            if req_local!=expected_local:
                # Allow match against local_candidate_number when cloud OCR auto-filled a blank/partial candidate.
                expected_alt=[{'candidate_number':(front.get('local_candidate_number') if front.get('local_candidate_number') is not None else (front.get('candidate_number') or '')),'pages':[front['id']]+([backs[i]['id']] if template['sides']==2 else [])} for i,front in enumerate(fronts)]
                if req_local!=expected_alt:
                    raise HTTPException(409,'本地配页清单与服务器页面记录不一致，请核查后重新确认')
        group=require(db,batch['group_id'],'groups')
        from .candidate_numbers import valid_scan_number, scanner_student_index
        from .school import enroll_students_in_group
        from .subject_submissions import submitted_students
        from .scanner_pipeline import submission_mark_stats
        from .scan_identity import HOLD_STATUS, SOURCE as IDENTITY_SOURCE, subject_selection_issue
        from .student_history import snapshot as history_snapshot
        from .answer_slices import sync as sync_answer_slices
        from .anomalies import check_submission as check_submission_anomalies
        from uuid import NAMESPACE_URL, uuid5

        student_idx = scanner_student_index(db, group)
        resolved_by_front = {}
        batch_student_counts = {}
        matched_students = {}
        for front in fronts:
            raw_cand = '' if front.get('candidate_number') is None else str(front.get('candidate_number')).strip()
            if valid_scan_number(raw_cand, template) and raw_cand in student_idx and student_idx[raw_cand] is not None:
                stu = student_idx[raw_cand]
                resolved_by_front[front['id']] = stu
                matched_students[stu['id']] = stu
                batch_student_counts[stu['id']] = batch_student_counts.get(stu['id'], 0) + 1
            else:
                resolved_by_front[front['id']] = None

        matched_sids = set(matched_students)
        other_group_dups = submitted_students(db, group, matched_sids, include_current=False) if matched_sids else set()
        existing_in_group = {
            s['student_id']: s for s in find(db, 'submissions', group_id=group['id'])
            if s.get('student_id') and s.get('student_id') in matched_sids and (s.get('pages') or s.get('status') == 'absent')
        } if matched_sids else {}
        overwrite_existing = bool(body and body.get('overwrite_existing') is True)
        confirm_invalidate_marks = bool(body and body.get('confirm_invalidate_marks') is True)
        overwrite_reason = str((body or {}).get('overwrite_reason') or '').strip()[:500] or '扫描端重复扫描确认覆盖'
        overwrite_candidates = None
        if body and 'overwrite_candidates' in body and body['overwrite_candidates'] is not None:
            raw_ov = body['overwrite_candidates']
            if not isinstance(raw_ov, list) or any(not isinstance(v, str) for v in raw_ov):
                raise HTTPException(422, '待覆盖准考证号列表无效')
            overwrite_candidates = {v.strip() for v in raw_ov if v.strip()}

        existing_mark_stats = {}
        if overwrite_existing and existing_in_group:
            overwrite_targets = {
                sid: sub for sid, sub in existing_in_group.items()
                if batch_student_counts.get(sid, 0) == 1
                and sid not in other_group_dups
                and (overwrite_candidates is None or any(
                    resolved_by_front.get(f['id']) and resolved_by_front[f['id']]['id'] == sid
                    and (f.get('candidate_number') or '').strip() in overwrite_candidates
                    for f in fronts
                ))
            }
            existing_mark_stats = submission_mark_stats(db, list(overwrite_targets.values()))
            scored_subs = [s for s in overwrite_targets.values() if existing_mark_stats.get(s['id'], 0) > 0]
            if scored_subs and not confirm_invalidate_marks:
                raise HTTPException(409, '所覆盖答卷已有教师主观题评分，须二次确认作废旧评分后再执行覆盖')

        # Auto-enroll every student found in the school directory into this card's roster
        # (even if missing the elective subject tag; missing tags are marked as anomaly sheets).
        if matched_students:
            enroll_students_in_group(db, group, matched_students.values(), current['id'])

        # Pre-fetch open identity exceptions for all candidate old pages in one batched query
        # so bulk overwrite does not rescan the entire exceptions table per submission.
        open_identity_exc_by_page = {}
        if overwrite_existing and existing_in_group:
            cand_old_pids = list({
                pid for sub in existing_in_group.values() for pid in (sub.get('pages') or []) if pid
            })
            if cand_old_pids:
                for (raw_exc,) in db.execute(
                    "SELECT body FROM objects WHERE kind='exceptions' AND deleted=0 "
                    "AND body::jsonb->>'status'='open' AND body::jsonb->>'kind'='identity' "
                    "AND body::jsonb->>'page_id'=ANY(?)",
                    (cand_old_pids,),
                ).fetchall():
                    exc_obj = json.loads(raw_exc)
                    open_identity_exc_by_page.setdefault(exc_obj['page_id'], []).append(exc_obj)

        overwritten_candidates = []
        anomaly_count = 0
        now_ts = time.time()
        for index,front in enumerate(fronts):
            back = backs[index] if template['sides'] == 2 else None
            new_pages = [front['id']] + ([back['id']] if back else [])
            sheet_pages = [front] + ([back] if back else [])
            raw_cand = '' if front.get('candidate_number') is None else str(front.get('candidate_number')).strip()
            student = resolved_by_front.get(front['id'])
            absent = statistics_sheet.uses_absence_mark(template) and bool(front.get('absent_mark'))

            issues = []
            issue_codes = []
            def add_issue(code, text):
                if code and code not in issue_codes:
                    issue_codes.append(code)
                if text and text not in issues:
                    issues.append(text)

            unmatched = False
            if not raw_cand or set(raw_cand) <= {'?'}:
                unmatched = True
                add_issue('candidate_blank', '准考证号未填涂（空白），请核对原图后绑定考生')
            elif '?' in raw_cand or not valid_scan_number(raw_cand, template):
                unmatched = True
                add_issue('candidate_invalid', f'准考证号缺填、多涂或位数不符（当前识读：{raw_cand}），请核对原图后修正')
            elif raw_cand not in student_idx:
                unmatched = True
                add_issue('candidate_not_in_school', f'准考证号「{raw_cand}」未在全校学生库中匹配到，请核对原图后绑定考生')
            elif student_idx[raw_cand] is None:
                unmatched = True
                add_issue('candidate_ambiguous', f'准考证号「{raw_cand}」在学生库中对应多名学生，请先核查学生档案')
            else:
                if sel_issue := subject_selection_issue(db, group, student):
                    add_issue('missing_subject_tag', sel_issue)

            def _page_clean_for_overwrite(p):
                if p.get('external_mark_review') or p.get('dual_recognition') == 'mismatch':
                    return False
                if not p.get('scanner_anomalies_resolved'):
                    for raw_msg in (p.get('scanner_anomalies') or []):
                        msg = str(raw_msg or '').strip()
                        if msg and not any(k in msg for k in ('准考证号', '全校学生库', '科目标签', '多份题卡', '重复扫描')):
                            return False
                if p.get('status') == 'recognized':
                    return True
                # Allow pages temporarily downgraded to needs_review solely due to duplicate-card detection
                # prior to explicit rescan overwrite confirmation; keep blocking all other recognition errors.
                if p.get('status') == 'needs_review' and p.get('identity_previous_status') == 'recognized':
                    reasons = list((p.get('identity_review') or {}).get('reasons') or [])
                    if reasons and all(('多份题卡' in r or '重复' in r) for r in reasons):
                        return True
                return False

            can_overwrite_this = bool(
                overwrite_existing
                and student is not None
                and student['id'] in existing_in_group
                and batch_student_counts.get(student['id'], 0) == 1
                and student['id'] not in other_group_dups
                and (overwrite_candidates is None or raw_cand in overwrite_candidates)
                and not issues
                and all(_page_clean_for_overwrite(p) for p in sheet_pages)
            )

            is_dup_conflict = False
            if student is not None:
                if batch_student_counts.get(student['id'], 0) > 1 or student['id'] in other_group_dups:
                    is_dup_conflict = True
                    add_issue('duplicate_subject', '同一学生同科出现多份题卡，所有重复答卷均暂停批阅与成绩统计，请核对实际作答人')
                elif student['id'] in existing_in_group and not can_overwrite_this:
                    is_dup_conflict = True
                    add_issue('duplicate_subject', '同一学生同科出现多份题卡，所有重复答卷均暂停批阅与成绩统计，请核对实际作答人')

            for p in sheet_pages:
                if p.get('external_mark_review'):
                    add_issue('uncertain_marks', '客观题或填涂结果存在不确定项，请核对原图')
                if p.get('dual_recognition') == 'mismatch':
                    add_issue('dual_mismatch', p.get('exception_reason') or '云端二次识读与扫描端结果不一致，请核对原图')
                if not p.get('scanner_anomalies_resolved'):
                    for raw_msg in (p.get('scanner_anomalies') or []):
                        msg = str(raw_msg or '').strip()
                        if not msg or any(k in msg for k in ('准考证号', '全校学生库', '科目标签', '多份题卡', '重复扫描')):
                            continue
                        add_issue('scanner_anomaly', msg)
                if not can_overwrite_this and p.get('status') == 'needs_review' and not issues:
                    add_issue('recognition_review', p.get('exception_reason') or '扫描识读存在待核查异常，请核对原图')

            if can_overwrite_this:
                snap = history_snapshot(db, student)
                old_sub = dict(existing_in_group[student['id']])
                old_template = get(db, old_sub.get('template_id'), 'templates') or template
                all_qids = {q['id'] for q in old_template.get('questions', [])} | {q['id'] for q in template.get('questions', [])}
                from .corrections import invalidate
                invalidate(db, old_sub, all_qids, current['id'])
                if old_sub.get('template_id') != template['id']:
                    db.execute('DELETE FROM review_allocations WHERE submission_id=?', (old_sub['id'],))
                old_pages = list(old_sub.get('pages') or [])
                superseded_old_pids = set()
                for old_pid in old_pages:
                    if old_pid in new_pages:
                        continue
                    superseded_old_pids.add(old_pid)
                    old_page = get(db, old_pid, 'pages')
                    if old_page:
                        old_page.pop('linked_submission_id', None)
                        old_page.pop('identity_review', None)
                        old_page.pop('identity_previous_status', None)
                        old_page.update(superseded=True, superseded_at=now_ts, superseded_by_batch_id=batch['id'])
                        put(db, 'pages', old_page, current['id'])
                if superseded_old_pids:
                    # Resolve open identity exceptions tied to the superseded old pages in O(1) from the pre-fetched map,
                    # while preserving any non-identity exceptions (e.g. teacher-reported review anomalies).
                    seen_exc_ids = set()
                    for old_pid in superseded_old_pids:
                        for exc in open_identity_exc_by_page.get(old_pid, ()):
                            if exc['id'] in seen_exc_ids:
                                continue
                            seen_exc_ids.add(exc['id'])
                            put(db, 'exceptions', {
                                **exc,
                                'status': 'resolved',
                                'resolved_at': now_ts,
                                'resolution': '重扫覆盖旧答卷后，原扫描页对应的身份异常已自动解除',
                            }, current['id'])
                cleared_overrides = dict(old_sub.pop('objective_overrides', None) or {})
                cleared_region_overrides = dict(old_sub.pop('region_overrides', None) or {})
                old_sub.pop('attendance_reason', None)
                history_entry = {
                    'action': 'scanner_overwrite',
                    'old_template_id': old_sub.get('template_id'),
                    'new_template_id': template['id'],
                    'old_pages': old_pages,
                    'new_pages': new_pages,
                    'invalidated_marks': existing_mark_stats.get(old_sub['id'], 0),
                    'reason': overwrite_reason,
                    'actor': current['id'],
                    'device_id': current.get('device_id') or (current['id'] if current.get('role') == 'scanner' else None),
                    'at': now_ts,
                    **({'cleared_overrides': cleared_overrides} if cleared_overrides else {}),
                    **({'cleared_region_overrides': cleared_region_overrides} if cleared_region_overrides else {}),
                }
                old_sub.setdefault('page_history', []).append(history_entry)
                from .room_tags import from_pages
                room_tags = from_pages(db, new_pages) or batch.get('room_tags', [])
                old_sub.update({
                    'template_id': template['id'],
                    'student_snapshot': snap,
                    'room_tags': room_tags,
                    'grade_id': batch.get('grade_id'),
                    'candidate_number': raw_cand,
                    'pages': new_pages,
                    'status': 'absent' if absent else 'ready',
                    'attendance_source': 'scan_mark' if absent else 'scan',
                    'overwritten_at': now_ts,
                    'overwritten_by': current['id'],
                })
                old_sub.pop('identity_review', None)
                old_sub.pop('anomaly_reasons', None)
                old_sub.pop('identity_issues', None)
                old_sub.pop('unmatched_student', None)
                submission = put(db, 'submissions', old_sub, current['id'])
                for new_p in sheet_pages:
                    changed_p = False
                    if new_p.get('status') == 'needs_review' and new_p.get('identity_previous_status') == 'recognized':
                        new_p['status'] = 'recognized'
                        changed_p = True
                    if new_p.pop('identity_previous_status', None) is not None:
                        changed_p = True
                    if new_p.pop('identity_review', None) is not None:
                        changed_p = True
                    if changed_p:
                        put(db, 'pages', new_p, current['id'])
                    eid = str(uuid5(NAMESPACE_URL, 'omp/scan-identity/' + new_p['id']))
                    old_exc = get(db, eid, 'exceptions')
                    if old_exc and old_exc.get('status') == 'open':
                        put(db, 'exceptions', {**old_exc, 'status': 'resolved', 'resolved_at': now_ts,
                                               'resolution': '重扫覆盖旧答卷后冲突已自动解除'}, current['id'])
                overwritten_candidates.append(raw_cand)
            else:
                if student is not None:
                    snap = history_snapshot(db, student)
                    sub_student_id = student['id']
                else:
                    snap = {
                        'id': '',
                        'name': '',
                        'candidate_number': raw_cand,
                        'class_id': '',
                        'class_name': '',
                        'grade': '',
                        'unmatched': True,
                    }
                    sub_student_id = ''
                base_status = 'absent' if absent else 'ready'
                sub_doc = {
                    'group_id': batch['group_id'],
                    'template_id': template['id'],
                    'student_id': sub_student_id,
                    'student_snapshot': snap,
                    'room_tags': batch.get('room_tags', []),
                    'grade_id': batch.get('grade_id'),
                    'candidate_number': raw_cand,
                    'batch_sequence': front.get('sequence'),
                    'pages': new_pages,
                    'status': HOLD_STATUS if issues else base_status,
                    'attendance_source': 'scan_mark' if absent else 'scan',
                }
                if issues:
                    anomaly_count += 1
                    hold = {'reasons': issues, 'conflicting_page_ids': []}
                    sub_doc.update(
                        identity_previous_status=base_status,
                        identity_review=hold,
                        anomaly_reasons=issues,
                        identity_issues=issue_codes,
                    )
                if unmatched:
                    sub_doc['unmatched_student'] = True
                submission = put(db, 'submissions', sub_doc, current['id'])

            for p in sheet_pages:
                if p.get('linked_submission_id') != submission['id']:
                    p['linked_submission_id'] = submission['id']
                    put(db, 'pages', p, current['id'])

            submission = sync_answer_slices(db, submission, template, current['id'])
            check_submission_anomalies(db, submission, current['id'])
            if issues and not is_dup_conflict:
                # Ensure an explicit open identity exception exists with submission_id linked.
                eid = str(uuid5(NAMESPACE_URL, 'omp/scan-identity/' + front['id']))
                if not get(db, eid, 'exceptions'):
                    put(db, 'exceptions', {
                        'id': eid, 'kind': 'identity', 'source': IDENTITY_SOURCE, 'status': 'open',
                        'page_id': front['id'], 'batch_id': batch['id'], 'group_id': group['id'],
                        'submission_id': submission['id'], 'reason': '；'.join(issues),
                        'evidence': {'reasons': issues, 'conflicting_page_ids': []},
                        'detected_at': now_ts,
                    }, current['id'])
        batch['status']='paired'
        result_payload = receipt(put(db,'scan-batches',batch,current['id']))
        if overwritten_candidates:
            result_payload = {**result_payload, 'overwritten_count': len(overwritten_candidates), 'overwritten_candidates': overwritten_candidates}
        if anomaly_count:
            result_payload = {**result_payload, 'anomaly_count': anomaly_count, 'identity_review_count': anomaly_count}
        return result_payload


from .api_registry import register_domain_routes
register_domain_routes(app)


@app.get('/marking', include_in_schema=False)
@app.get('/marking/{rest:path}', include_in_schema=False)
def redirect_marking(rest: str = ''):
    target = '/#/marking/' + quote(rest, safe='/') if rest else '/#/marking'
    return RedirectResponse(url=target, status_code=302)


@app.get('/teacher', include_in_schema=False)
def redirect_teacher():
    return RedirectResponse(url='/#/marking', status_code=302)


if web_files is not None:
    app.mount('/',web_files,name='web')

from .nonblocking_json import install as install_nonblocking_json
install_nonblocking_json(app)
