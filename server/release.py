import time
import zipfile
from uuid import NAMESPACE_URL, uuid4, uuid5
from fastapi import APIRouter, Depends, HTTPException
from .db import connect, find, get, objects, put
from .dependencies import admin,require
from .archive import checksum,verify,file_operation,FileOperationBusy as Busy,package_path
from .storage import local_path,for_reference

router=APIRouter(prefix='/api/v1')


def summary(plan,current):
    files=plan['files']
    return {'id':plan['id'],'archive_id':plan.get('archive_id'),'action':plan.get('action','archive-release'),'mode':plan['mode'],'expires_at':plan['expires_at'],'status':plan['status'],'can_confirm':plan['actor']==current['id'] and not plan.get('invalidated_by_deletion'),'file_count':len(files),'local_bytes':sum(f['size'] for f in files if f['local']),'remote_files':sum(bool(f['remote_id']) for f in files),'files':files[:100],'last_result':{'status':plan['status'],'released_files':plan.get('released_files',0),'failed':plan.get('failed',[])}}


@router.get('/release-plans/{identifier}')
def plan_details(identifier:str,current=Depends(admin)):
    with connect() as db:return summary(require(db,identifier,'release-plans'),current)


def scope(db,identifier):
    require(db,identifier,'projects')
    from .lifecycle import project_writable
    project_writable(db,identifier)
    subjects={s['id'] for s in find(db,'subjects',project_id=identifier)}
    groups=[g for g in objects(db,'groups') if g.get('subject_id') in subjects]
    if any(not g.get('frozen') for g in groups):raise HTTPException(409,'请先完成并发布本项目各题卡组，再释放扫描卷')
    gids={g['id'] for g in groups}
    batches={b['id'] for b in objects(db,'scan-batches') if b['group_id'] in gids}
    pages=[p for p in objects(db,'pages') if p['batch_id'] in batches]
    pids={p['id'] for p in pages}
    if any(j['status'] in ('pending','running') and j.get('payload',{}).get('page_id') in pids for j in objects(db,'jobs')):raise HTTPException(409,'本项目仍有页面处理任务，请完成后再释放')
    return pages


def _check_archive(db, project_id, verified):
    current = get(db, verified['id'], 'archives')
    if (not current or current.get('project_id') != project_id or current.get('status') != 'verified'
            or not current.get('sha256') or current['sha256'] != verified.get('sha256')
            or not package_path(verified['id']).is_file()):
        raise HTTPException(409,'归档已变化或不可用，请重新归档')


def _check_pages(current, previous):
    if {p['id']:p for p in current} != {p['id']:p for p in previous}:
        raise HTTPException(409,'扫描记录已变化，请重新预览')


@router.post('/projects/{identifier}/release-preview')
def preview(identifier:str,body:dict,current=Depends(admin)):
    return prepare(identifier,body,current)


def prepare(identifier,body,current,progress=None,plan_id=None,ownership=None):
    if plan_id:
        with connect() as db:
            existing=get(db,plan_id,'release-plans')
            if existing:return summary(existing,current)
    if body.get('action')=='purge' or body.get('mode')=='all':
        raise HTTPException(422,'请通过浏览器对象归档释放远端文件')
    archive_id=body.get('archive_id');mode=body.get('mode','local')
    if mode not in ('local','all'):raise HTTPException(422,'释放范围无效')
    try:archive,manifest,_=verify(archive_id,progress)
    except (ValueError,FileNotFoundError,zipfile.BadZipFile) as error:raise HTTPException(409,str(error))
    if archive['project_id']!=identifier:raise HTTPException(422,'归档不属于该考试')
    with connect() as db:
        db.execute('BEGIN')
        pages=scope(db,identifier)
        references={}
        for r in objects(db,'storage-assets'):
            if r['status']=='stored':references.setdefault(r['relative'],[]).append(r)
    entries={e['path']:e for e in manifest};files=[]
    for index,page in enumerate(pages):
        if progress:progress(index,len(pages),'核对扫描文件')
        from .scan_files import page_suffixes, required_page_suffixes, hash_field
        required_suffixes = set(required_page_suffixes(page))
        for suffix in page_suffixes(page):
            relative='pages/'+page['id']+suffix;path=local_path(relative);refs=references.get(relative,[]);reference=refs[0] if refs else None
            if not path.exists() and not reference and suffix not in required_suffixes:continue
            entry=entries.get(relative)
            if not entry:raise HTTPException(409,'有扫描文件未被该归档覆盖，请重新归档：'+relative)
            expected_page_hash=page.get(hash_field(suffix))
            if expected_page_hash and expected_page_hash!=entry['sha256']:
                raise HTTPException(409,'扫描文件版本已变化，与所选归档不一致，请重新归档：'+relative)
            if path.exists() and checksum(path)!=entry['sha256']:raise HTTPException(409,'扫描文件已变化，请重新归档：'+relative)
            remote=mode=='all' and reference is not None
            if remote:
                for r in refs:
                    if r.get('sha256') and r['sha256']!=entry['sha256']:
                        raise HTTPException(409,'远端扫描文件版本与所选归档不一致，请重新归档后再释放：'+relative)
                try:
                    for r in refs:for_reference(r)
                except Exception:raise HTTPException(409,'远端位置与文件目录不一致，不能删除；请核对原连接')
            if path.exists() or remote:files.append({**entry,'relative':relative,'local':path.exists(),'remote_id':reference['id'] if remote else None,'remote_ids':[r['id'] for r in refs] if remote else [],'candidate_number':page.get('candidate_number'),'side':page.get('side'),'sequence':page.get('sequence')})
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        from .jobs import guard
        guard(db,ownership)
        _check_pages(scope(db,identifier),pages)
        _check_archive(db,identifier,archive)
        value={'project_id':identifier,'archive_id':archive_id,'mode':mode,'files':files,'actor':current['id'],'expires_at':time.time()+600,'status':'preview'}
        if plan_id:value['id']=plan_id
        plan=put(db,'release-plans',value,current['id'])
    if progress:progress(len(pages),len(pages),'核对扫描文件')
    return summary(plan,current)


def purge_scope(db,identifier,ownership=None):
    pages=scope(db,identifier)
    from .jobs import job_project
    if any(j['status'] in ('pending','running') and j['id']!=(ownership or (None,))[0]
           and job_project(db,j)==identifier for j in objects(db,'jobs')):
        raise HTTPException(409,'本考试仍有后台任务，请完成后再清理扫描文件')
    return pages


def prepare_purge(identifier,current,progress=None,plan_id=None,ownership=None):
    """Snapshot the active scan files without requiring or creating an archive."""
    with connect() as db:
        db.execute('BEGIN')
        pages=purge_scope(db,identifier,ownership)
        references={}
        for reference in objects(db,'storage-assets'):
            if reference['status']=='stored':references.setdefault(reference['relative'],[]).append(reference)
    files=[]
    from .scan_files import page_suffixes
    for index,page in enumerate(pages):
        if progress:progress(index,len(pages),'核对直接清理内容')
        for suffix in page_suffixes(page):
            relative='pages/'+page['id']+suffix;path=local_path(relative);refs=references.get(relative,[])
            for reference in refs:
                try:for_reference(reference)
                except Exception:raise HTTPException(409,'远端扫描文件位置不可核对，请恢复原连接后重试')
            if not path.exists() and not refs:continue
            files.append({'path':relative,'relative':relative,'size':path.stat().st_size if path.exists() else 0,
                          'sha256':checksum(path) if path.exists() else (refs[0].get('sha256') if refs else None),
                          'local':path.exists(),'remote_id':refs[0]['id'] if refs else None,'remote_ids':[r['id'] for r in refs],
                          'candidate_number':page.get('candidate_number'),'side':page.get('side'),'sequence':page.get('sequence')})
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        from .jobs import guard
        guard(db,ownership)
        current_pages=purge_scope(db,identifier,ownership)
        _check_pages(current_pages,pages)
        value={'project_id':identifier,'action':'purge','archive_id':None,'mode':'all','files':files,
               'page_ids':sorted(p['id'] for p in pages),'actor':current['id'],'expires_at':time.time()+600,'status':'preview'}
        if plan_id:value['id']=plan_id
        plan=put(db,'release-plans',value,current['id'])
    return summary(plan,current)


@router.post('/projects/{identifier}/release')
def release(identifier:str,body:dict,current=Depends(admin)):
    return execute_release(identifier,body,current)


def execute_release(identifier,body,current,progress=None,ownership=None):
    with connect() as db:plan=require(db,body.get('plan_id'),'release-plans')
    if plan['project_id']!=identifier or plan['actor']!=current['id']:raise HTTPException(403,'释放清单不属于当前操作')
    with file_operation(identifier):
        if plan.get('action')=='purge':
            from .lifecycle import operation
            with operation(plan['id'],ownership):return _execute_release(identifier,body,current,progress,ownership)
        return _execute_release(identifier,body,current,progress,ownership)


def _record_purge_progress(plan, entry, status, ownership):
    """Commit a per-file intent before I/O and its completion after all copies are gone."""
    from .jobs import guard
    relative = entry['relative']
    key = str(uuid5(NAMESPACE_URL, f"omp:purge:{plan['id']}:{relative}"))
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        guard(db,ownership)
        project = require(db,plan['project_id'],'projects')
        if project.get('storage_operation',{}).get('token') != plan['operation_token']:
            raise Busy('文件操作租约已变化')
        previous = get(db,key,'purge-file-progress')
        if previous and previous['status'] == 'deleted':
            return
        put(db,'purge-file-progress',{
            'id':key, 'plan_id':plan['id'], 'project_id':plan['project_id'],
            'relative':relative, 'sha256':entry.get('sha256'), 'status':status,
        },plan['actor'])


def _execute_release(identifier,body,current,progress=None,ownership=None):
    if body.get('confirm') is not True:raise HTTPException(422,'请再次确认释放操作')
    with connect() as db:
        plan=require(db,body.get('plan_id'),'release-plans')
        if plan.get('invalidated_by_deletion'):raise HTTPException(409,'考试层级已变化，请重新预览释放清单')
        project=require(db,identifier,'projects')
        if plan['project_id']!=identifier or plan['actor']!=current['id']:raise HTTPException(403,'释放清单不属于当前操作')
        if plan['status']=='completed':return {'status':'completed','released_files':plan['released_files'],'failed':[]}
        if plan['status']=='preview' and plan['expires_at']<time.time():raise HTTPException(409,'释放清单已过期，请重新预览')
        if plan['status']=='running' and plan.get('lease_until',0)>time.time():raise Busy('该释放操作仍在运行')
    purge=plan.get('action')=='purge'
    browser_archive = plan.get('action') == 'browser-archive'
    if not purge and not browser_archive:
        try:archive,_,_=verify(plan['archive_id'],progress)
        except (ValueError,FileNotFoundError,zipfile.BadZipFile) as error:raise HTTPException(409,str(error))
    # Validate every local byte before removing the first file.
    for index,entry in enumerate(plan['files']):
        if progress:progress(index,len(plan['files']),'核对释放内容')
        path=local_path(entry['relative'])
        if not browser_archive and path.exists() and checksum(path)!=entry['sha256']:raise HTTPException(409,'文件变化，释放清单已失效')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        from .jobs import guard
        guard(db,ownership)
        pages=purge_scope(db,identifier,ownership) if purge else scope(db,identifier)
        if purge:
            if sorted(p['id'] for p in pages)!=plan['page_ids']:raise HTTPException(409,'扫描记录已变化，请重新预览')
            planned_relatives={e['relative'] for e in plan['files']}
            from .scan_files import page_suffixes
            stored_rels={r['relative'] for r in objects(db,'storage-assets') if r.get('status')=='stored'}
            for p in pages:
                for suffix in page_suffixes(p):
                    rel='pages/'+p['id']+suffix
                    if (local_path(rel).exists() or rel in stored_rels) and rel not in planned_relatives:
                        raise HTTPException(409,'扫描文件状态已变化（可能已从归档回填），请重新预览直接清理清单')
        elif browser_archive:
            from .browser_archive import check_browser_plan
            check_browser_plan(db, plan)
        else:
            _check_archive(db,identifier,archive)
            from .scan_files import hash_field
            pages_by_id={p['id']:p for p in pages}
            for entry in plan['files']:
                rel=entry['relative']
                if rel.startswith('pages/'):
                    pid_part=rel[len('pages/'):]
                    pid,suffix=pid_part.split('.',1) if '.' in pid_part else (pid_part,'')
                    pobj=pages_by_id.get(pid)
                    p_hash=pobj.get(hash_field('.'+suffix)) if pobj and suffix else None
                    if p_hash and p_hash!=entry.get('sha256'):
                        raise HTTPException(409,'扫描文件版本已变化，与所选归档不一致，释放清单已失效：'+rel)
                for remote_id in entry.get('remote_ids',[entry['remote_id']] if entry.get('remote_id') else []):
                    ref_obj=require(db,remote_id,'storage-assets')
                    if ref_obj.get('status')=='stored' and ref_obj.get('sha256') and ref_obj['sha256']!=entry.get('sha256'):
                        raise HTTPException(409,'远端扫描文件版本与所选归档不一致，释放清单已失效：'+rel)
        project=require(db,identifier,'projects');plan=require(db,plan['id'],'release-plans')
        if plan.get('invalidated_by_deletion'):raise HTTPException(409,'考试层级已变化，请重新预览释放清单')
        if plan['status']=='running' and plan.get('lease_until',0)>time.time():raise Busy('该释放操作仍在运行')
        if project.get('storage_operation',{}).get('until',0)>time.time():raise Busy('项目已有文件操作正在运行')
        operation_token=str(uuid4())
        if purge and not project.get('scans_purged'):
            plan['progress_version']=1
        plan.update(status='running',lease_until=time.time()+600,operation_token=operation_token);put(db,'release-plans',plan,current['id'])
        project['storage_operation']={'id':plan['id'],'token':operation_token,'until':plan['lease_until']};put(db,'projects',project,current['id'])
        if purge:
            project['scans_purged']={'plan_id':plan['id'],'at':time.time(),'actor':current['id']}
            put(db,'projects',project,current['id'])
    released=0;failed=[];last_heartbeat=time.time();interrupted=True
    try:
        for index,entry in enumerate(plan['files']):
            if progress:progress(index,len(plan['files']),'释放扫描文件')
            try:
                path=local_path(entry['relative'])
                if purge:_record_purge_progress(plan,entry,'deleting',ownership)
                for remote_id in entry.get('remote_ids',[entry['remote_id']] if entry['remote_id'] else []):
                    with connect() as db:reference=require(db,remote_id,'storage-assets')
                    if reference['status']=='stored':
                        if not purge and reference.get('sha256') and entry.get('sha256') and reference['sha256']!=entry['sha256']:
                            raise HTTPException(409,'远端扫描文件版本与所选归档不一致，已停止删除：'+entry['relative'])
                        if browser_archive and (reference.get('project_id') != identifier or any(
                                reference.get(field) != entry[field] for field in
                                ('key', 'location', 'backend', 'connection_id', 'sha256'))):
                            raise HTTPException(409,'远端对象与浏览器归档清单不一致')
                        for_reference(reference).delete(reference['key'])
                        with connect() as db:
                            reference.update(status='purged' if purge else 'archived', archive_id=plan.get('archive_id'))
                            if browser_archive:
                                reference['browser_archive_plan_id'] = plan['id']
                            put(db,'storage-assets',reference,current['id'])
                if not browser_archive:
                    path.unlink(missing_ok=True)
                if purge:_record_purge_progress(plan,entry,'deleted',ownership)
                released+=1
            except Exception as error:failed.append({'relative':entry['relative'],'error':type(error).__name__})
            if time.time()-last_heartbeat>60:
                with connect() as db:
                    db.execute('BEGIN IMMEDIATE')
                    if require(db,plan['id'],'release-plans').get('operation_token')!=operation_token:raise Busy('文件操作租约已变化')
                    plan['lease_until']=time.time()+600;put(db,'release-plans',plan,current['id'])
                    project=require(db,identifier,'projects');project['storage_operation']={'id':plan['id'],'token':operation_token,'until':plan['lease_until']};put(db,'projects',project,current['id'])
                last_heartbeat=time.time()
        interrupted=False
    finally:
        with connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if require(db,plan['id'],'release-plans').get('operation_token')==operation_token:
                if interrupted:failed.append({'relative':'','error':'operation_interrupted'})
                plan.update(status='partial' if failed else 'completed',released_files=released,failed=failed,lease_until=0);put(db,'release-plans',plan,current['id'])
                project=require(db,identifier,'projects')
                if project.get('storage_operation',{}).get('token')==operation_token:project.pop('storage_operation',None);put(db,'projects',project,current['id'])
    if progress:progress(len(plan['files']),len(plan['files']),'释放扫描文件')
    return {'status':plan['status'],'released_files':released,'failed':failed}
