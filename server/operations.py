import hashlib
import json
import time
import zipfile
import secrets
from uuid import uuid4
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse
from .lifecycle import RESULTS_REVIEW_GUIDE
from .db import connect,get,objects,put,find
from .dependencies import system_admin,admin,user,require,password_hash
from .oauth_access import revoke_owner_authorizations

router=APIRouter(prefix='/api/v1')


_SYSTEM_ONLY_JOB_KINDS = {'scheduled-backup', 'database-backup'}
_EXCLUSIVE_FILE_JOB_KINDS = {'archive-project', 'preview-release', 'release-project', 'restore-archive', 'delete-hierarchy'}


@router.get('/jobs')
def jobs(project_id:str|None=None,current=Depends(admin)):
    with connect() as db:
        rows = find(db,'jobs',project_id=project_id) if project_id else objects(db,'jobs')
        if current['role'] != 'admin':
            rows = [r for r in rows if r.get('kind') not in _SYSTEM_ONLY_JOB_KINDS]
        return rows


@router.get('/jobs/{identifier}')
def job_details(identifier:str,current=Depends(admin)):
    with connect() as db:
        job = require(db,identifier,'jobs')
        if job.get('kind') in _SYSTEM_ONLY_JOB_KINDS and current['role'] != 'admin':
            raise HTTPException(403, '仅系统管理员可查看系统备份任务')
        return job


@router.post('/jobs/{identifier}/retry')
def retry_job(identifier:str,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        job=require(db,identifier,'jobs')
        if job.get('kind') in _SYSTEM_ONLY_JOB_KINDS and current['role'] != 'admin':
            raise HTTPException(403, '仅系统管理员可重试系统备份任务')
        if job.get('cancelled_by_deletion'):raise HTTPException(409,'原考试层级已删除或变更，请重新提交任务')
        if job['status']=='completed' or job['status']=='running' and job['lease_until']>time.time():raise HTTPException(409,'任务已完成或正在执行')
        if job.get('kind') in _EXCLUSIVE_FILE_JOB_KINDS and job.get('project_id'):
            now = time.time()
            conflict = next((
                other for other in find(db, 'jobs', project_id=job['project_id'])
                if other['id'] != job['id']
                and other.get('kind') in _EXCLUSIVE_FILE_JOB_KINDS
                and (other.get('status') == 'pending' or (other.get('status') == 'running' and other.get('lease_until', 0) > now))
            ), None)
            if conflict:
                raise HTTPException(409, '该项目已有正在执行的文件任务，请等待完成后再重试')
        job.update(status='pending',available_at=0,lease_until=0,attempts=0);put(db,'jobs',job,current['id'])
    from .jobs import dispatch
    dispatch(identifier,background=True)
    with connect() as db:return require(db,identifier,'jobs')


@router.put('/groups/{identifier}/conversion')
def bind_conversion(identifier:str,body:dict,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        group=require(db,identifier,'groups')
        if group.get('frozen'): raise HTTPException(409,RESULTS_REVIEW_GUIDE)
        conversion_id=body.get('conversion_id')
        if conversion_id:
            config=require(db,conversion_id,'score-conversions')
            from .conversion_routes import validate_existing
            validate_existing(db,group,config,current)
            group['conversion_revision']=config.get('revision',1)
        else:group.pop('conversion_revision',None)
        group.pop('conversion_snapshot',None)
        group['conversion_mode']='override' if conversion_id else 'none'
        group['conversion_id']=conversion_id
        return put(db,'groups',group,current['id'])


@router.put('/classes/{identifier}')
def edit_class(identifier:str,body:dict,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        item=require(db,identifier,'classes')
        if 'teaching' in body:
            if body.get('previous_teaching')!=item.get('teaching',{}) or body.get('previous_teacher_ids')!=item.get('teacher_ids',[]):
                raise HTTPException(409,'任教关系已被更新，请重新打开班级')
            roles=body['teaching']
            ids=body.get('teacher_ids')
            if not isinstance(ids,list) or not all(isinstance(uid,str) for uid in ids) or not isinstance(roles,dict) or set(roles)-set(ids):
                raise HTTPException(422,'教师列表无效')
            for uid in ids:
                if not db.execute("SELECT 1 FROM users WHERE id=? AND role IN ('teacher','manager')",(uid,)).fetchone():raise HTTPException(422,'请选择有效的教师账号')
            from .teaching import Relation
            from pydantic import ValidationError
            try:
                clean={}
                for uid,role in roles.items():
                    rel=Relation(teacher_id=uid,class_id=identifier,**role)
                    clean[uid]={'subjects':sorted({v.strip() for v in rel.subjects if v.strip()}),'homeroom':rel.homeroom}
                item['teaching']=clean
            except (ValidationError,TypeError):raise HTTPException(422,'任教学科或班主任设置无效')
        for key in ('name','teacher_ids'):
            if key in body: item[key]=body[key]
        if 'teacher_ids' in body and 'teaching' in item:
            item['teaching']={uid:r for uid,r in item['teaching'].items() if uid in item['teacher_ids']}
        from .school import assign_class
        assign_class(db,item,body,current['id'])
        if not str(item.get('name','')).strip(): raise HTTPException(422,'班级名称不能为空')
        for teacher in item.get('teacher_ids',[]):
            if not db.execute('SELECT 1 FROM users WHERE id=?',(teacher,)).fetchone(): raise HTTPException(422,'教师不存在')
        if 'student_ids' in body:
            from .class_memberships import set_teaching_members
            set_teaching_members(db,item,body,current['id'])
        return put(db,'classes',item,current['id'])


@router.post('/classes/batch-tags')
def batch_class_tags(body:dict,current=Depends(admin)):
    class_ids=body.get('class_ids')
    mode=body.get('mode','replace')
    if not isinstance(class_ids,list) or not class_ids or any(not isinstance(i,str) for i in class_ids):
        raise HTTPException(422,'请选择至少一个班级')
    if mode not in ('replace','add','clear'):
        raise HTTPException(422,'标签更新方式无效')
    from .school import clean_class_tags
    tags=[] if mode=='clear' else clean_class_tags(body.get('tags',[]))
    if mode=='add' and not tags:
        raise HTTPException(422,'请填写要追加的标签')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        updated=0
        for cid in dict.fromkeys(class_ids):
            cls=require(db,cid,'classes')
            if mode=='replace' or mode=='clear':
                cls['tags']=list(tags)
            else:
                cls['tags']=clean_class_tags([*(cls.get('tags') or []),*tags])
            put(db,'classes',cls,current['id'])
            updated+=1
        return {'updated':updated,'tags':tags}


@router.put('/students/{identifier}')
def edit_student(identifier:str,body:dict,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        item=require(db,identifier,'students')
        old_cls=get(db,item.get('class_id'),'classes') if item.get('class_id') else None
        old_grade_id=old_cls.get('grade_id') if old_cls else None
        for key in ('name','candidate_number','class_id'):
            if key in body: item[key]=body[key]
        if 'extra_candidate_numbers' in body:
            item['extra_candidate_numbers']=body['extra_candidate_numbers']
        if 'tags' in body:
            from .school import clean_class_tags
            item['tags']=clean_class_tags(body['tags'])
        new_cls=require(db,item['class_id'],'classes')
        from .class_memberships import validate_student_classes
        validate_student_classes(db,item,body)
        new_grade_id=new_cls.get('grade_id')
        if not item.get('name') or not item.get('candidate_number'): raise HTTPException(422,'姓名及考号不能为空')
        from .candidate_numbers import validate
        item['extra_candidate_numbers']=validate(db,item['candidate_number'],identifier,item.get('extra_candidate_numbers'))
        saved=put(db,'students',item,current['id'])
        if 'elective_subjects' in body or (old_grade_id and old_grade_id != new_grade_id):
            from .electives import sync_student_electives
            sync_student_electives(
                db,
                identifier,
                new_grade_id,
                body['elective_subjects'] if 'elective_subjects' in body else None,
                current['id'],
                previous_grade_id=old_grade_id,
            )
        return saved


@router.post('/classes/promote')
def promote(body:dict,current=Depends(admin)):
    with connect() as db:
        selected=body.get('class_ids',[])
        classes=[require(db,key,'classes') for key in selected]
        if not classes: raise HTTPException(422,'请选择班级')
        try: grades=[int(c['grade'])+1 for c in classes]
        except (ValueError,TypeError,KeyError): raise HTTPException(422,'年级应为数字；文字年级请单独修改')
        from .school import assign_class
        for item,grade in zip(classes,grades):assign_class(db,item,{'grade':grade},current['id']);put(db,'classes',item,current['id'])
        return {'updated':len(classes)}


@router.post('/users/batch-reset-password')
def batch_reset_password(body:dict,current=Depends(admin)):
    user_ids=body.get('user_ids')
    password=body.get('password','')
    if not isinstance(user_ids,list) or not user_ids or any(not isinstance(i,str) for i in user_ids):
        raise HTTPException(422,'请选择至少一个账号')
    if not isinstance(password,str) or not 10<=len(password)<=200:
        raise HTTPException(422,'密码需10至200个字符')
    hashed=password_hash(password)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        updated=0
        for uid in dict.fromkeys(user_ids):
            person=db.execute('SELECT role FROM users WHERE id=?',(uid,)).fetchone()
            if not person:
                raise HTTPException(404,'账号不存在')
            if current['role']=='manager' and person['role']!='teacher':
                raise HTTPException(403,'管理教师只能重置普通教师密码')
            db.execute('UPDATE users SET password=? WHERE id=?',(hashed,uid))
            db.execute('DELETE FROM sessions WHERE user_id=?',(uid,))
            put(db,'account-events',{'user_id':uid,'action':'password_reset','batch':True},current['id'])
            updated+=1
    return {'updated':updated}


@router.post('/users/batch-force-logout')
def batch_force_logout(body:dict,current=Depends(admin)):
    user_ids=body.get('user_ids')
    if not isinstance(user_ids,list) or not user_ids or any(not isinstance(i,str) for i in user_ids):
        raise HTTPException(422,'请选择至少一个账号')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        updated=0
        for uid in dict.fromkeys(user_ids):
            person=db.execute('SELECT role FROM users WHERE id=?',(uid,)).fetchone()
            if not person:
                raise HTTPException(404,'账号不存在')
            if current['role']=='manager' and person['role']!='teacher':
                raise HTTPException(403,'管理教师只能操作普通教师账号')
            from .browser_sessions import revoke_user_sessions
            revoke_user_sessions(db,uid,'force_logout')
            put(db,'account-events',{'user_id':uid,'action':'force_logout','batch':True},current['id'])
            updated+=1
    return {'updated':updated}


@router.post('/users/batch-role')
def batch_user_role(body:dict,current=Depends(system_admin)):
    user_ids=body.get('user_ids')
    role=body.get('role')
    if not isinstance(user_ids,list) or not user_ids or any(not isinstance(i,str) for i in user_ids):
        raise HTTPException(422,'请选择至少一个账号')
    if role not in ('teacher','manager','admin'):
        raise HTTPException(422,'角色无效')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        ids=list(dict.fromkeys(user_ids))
        rows=[]
        for uid in ids:
            row=db.execute('SELECT id,name,role FROM users WHERE id=?',(uid,)).fetchone()
            if not row:
                raise HTTPException(404,'账号不存在')
            rows.append(dict(row))
        if role!='admin':
            demoting_admins=sum(1 for r in rows if r['role']=='admin')
            total_admins=db.execute("SELECT COUNT(*) FROM users WHERE role='admin'").fetchone()[0]
            if demoting_admins and total_admins-demoting_admins<1:
                raise HTTPException(409,'至少保留一名管理员')
        from .browser_sessions import enforce_single_session_role
        for r in rows:
            db.execute('UPDATE users SET role=? WHERE id=?',(role,r['id']))
            enforce_single_session_role(db,r['id'],role)
            if r['role'] != role:
                revoke_owner_authorizations(db, r['id'], time.time())
            put(db,'account-events',{'user_id':r['id'],'action':'profile_update','name':r['name'],'role':role,'batch':True},current['id'])
    return {'updated':len(rows),'role':role}


@router.post('/users/{identifier}/reset-password')
def reset_password(identifier:str,body:dict,current=Depends(admin)):
    password=body.get('password','')
    if not isinstance(password,str) or not 10<=len(password)<=200: raise HTTPException(422,'密码需10至200个字符')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        person=db.execute('SELECT role FROM users WHERE id=?',(identifier,)).fetchone()
        if not person: raise HTTPException(404,'账号不存在')
        if current['role']=='manager' and person['role']!='teacher':raise HTTPException(403,'管理教师只能重置普通教师密码')
        db.execute('UPDATE users SET password=? WHERE id=?',(password_hash(password),identifier))
        db.execute('DELETE FROM sessions WHERE user_id=?',(identifier,))
        put(db,'account-events',{'user_id':identifier,'action':'password_reset'},current['id'])
    return {'status':'reset'}


@router.put('/users/{identifier}')
def edit_user(identifier:str,body:dict,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        row=db.execute('SELECT id,username,name,role FROM users WHERE id=?',(identifier,)).fetchone()
        if not row: raise HTTPException(404,'账号不存在')
        if any('previous_'+key in body and body['previous_'+key] != row[key] for key in ('role', 'name')):
            raise HTTPException(409, '账号已更新，请刷新后重新编辑')
        value=dict(row)
        for key in ('name','role'):
            if key in body: value[key]=body[key]
        if value['role'] not in ('admin','manager','teacher') or not value['name']: raise HTTPException(422,'姓名或角色无效')
        if current['role']=='manager' and (row['role']!='teacher' or value['role']!='teacher'):raise HTTPException(403,'管理教师只能维护普通教师账号')
        if row['role']=='admin' and value['role']!='admin' and db.execute("SELECT COUNT(*) FROM users WHERE role='admin'").fetchone()[0]<=1: raise HTTPException(409,'至少保留一名管理员')
        db.execute('UPDATE users SET name=?,role=? WHERE id=?',(value['name'],value['role'],identifier))
        if 'teaching' in body:
            from pydantic import ValidationError
            from .teaching import TeacherProfileConfig, save_teacher_profile
            if value['role'] not in ('teacher','manager'):
                raise HTTPException(422, '请选择教师账号')
            try:
                profile = TeacherProfileConfig.model_validate(body['teaching'])
            except ValidationError as exc:
                raise HTTPException(422, '教师档案或任教设置格式无效') from exc
            save_teacher_profile(db, identifier, profile, current['id'], current['role'])
        from .browser_sessions import enforce_single_session_role
        enforce_single_session_role(db,identifier,value['role'])
        if row['role'] != value['role']:
            revoke_owner_authorizations(db, identifier, time.time())
        put(db,'account-events',{'user_id':identifier,'action':'profile_update','name':value['name'],'role':value['role']},current['id'])
        return value


def csv_cell(value):
    text=str(value if value is not None else '')
    return "'"+text if text.lstrip().startswith(('=','+','-','@')) else text


@router.post('/projects/{identifier}/archive')
def archive(identifier:str,current=Depends(admin)):
    from .archive import create
    return create(identifier,current['id'])


@router.post('/archives/{identifier}/restore')
def restore_archive_files(identifier:str,current=Depends(admin)):
    from .archive import restore
    try:return restore(identifier,current['id'])
    except (ValueError,FileNotFoundError,zipfile.BadZipFile) as error:raise HTTPException(409,str(error))


@router.get('/archives')
def archive_list(current=Depends(admin)):
    with connect() as db: return objects(db,'archives')


@router.get('/archives/{identifier}/download')
def download_archive(identifier:str,current=Depends(admin)):
    from .archive import package_path
    with connect() as db: record=require(db,identifier,'archives')
    path=package_path(record['id'])
    if not path.is_file():raise HTTPException(404,'归档文件不存在')
    return FileResponse(path,media_type='application/zip',filename='omp-project-'+record['id']+'.zip')


@router.post('/archives/{identifier}/download-link')
def archive_download_link(identifier:str,current=Depends(admin)):
    with connect() as db:
        require(db,identifier,'archives')
        token=secrets.token_urlsafe(32)
        put(db,'download-tickets',{'token_hash':hashlib.sha256(token.encode()).hexdigest(),'archive_id':identifier,'user_id':current['id'],'expires_at':time.time()+300},current['id'])
    return {'url':'/api/v1/archive-download/'+token,'expires_in':300}


@router.get('/archive-download/{token}')
def stream_archive(token:str):
    from .archive import package_path
    with connect() as db:
        ticket=next((t for t in objects(db,'download-tickets') if t['token_hash']==hashlib.sha256(token.encode()).hexdigest() and t['expires_at']>time.time()),None)
        if not ticket:raise HTTPException(403,'下载链接已失效，请重新获取')
        record=require(db,ticket['archive_id'],'archives')
    path=package_path(record['id'])
    if not path.is_file():raise HTTPException(404,'归档文件不存在')
    return FileResponse(path,media_type='application/zip',filename='omp-project-'+record['id']+'.zip',headers={'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer'})


@router.post('/system/backup')
def backup(current=Depends(system_admin)):
    from .backups import create
    return create(current['id'])


@router.get('/system/backups')
def backup_list(current=Depends(system_admin)):
    from .backups import inventory
    with connect() as db:
        return inventory(db)


@router.get('/system/backup-settings')
def backup_settings(current=Depends(system_admin)):
    from .backups import policy
    with connect() as db:
        return policy(db)


@router.put('/system/backup-settings')
def update_backup_settings(body:dict,current=Depends(system_admin)):
    from .backups import set_enabled
    if type(body.get('enabled')) is not bool:
        raise HTTPException(422, '请选择自动备份状态')
    return set_enabled(body['enabled'], current['id'])


@router.get('/system/backups/{identifier}/download')
def download_backup(identifier:str,current=Depends(system_admin)):
    from fastapi.responses import StreamingResponse
    from starlette.background import BackgroundTask
    from urllib.parse import quote
    from .backups import open_download
    stream, filename, size = open_download(identifier)
    name = filename if identifier.startswith('file-') else 'omp-' + filename
    headers = {'Cache-Control': 'private, no-store', 'Content-Length': str(size),
               'Content-Disposition': "attachment; filename*=UTF-8''" + quote(name, safe='')}
    return StreamingResponse(iter(lambda: stream.read(256 * 1024), b''), media_type='application/vnd.sqlite3' if name.endswith('.sqlite3') else 'application/zip',
                             headers=headers, background=BackgroundTask(stream.close))


@router.delete('/system/backups/{identifier}')
def delete_backup(identifier:str,current=Depends(system_admin)):
    from .backups import delete
    return delete(identifier, current['id'])
