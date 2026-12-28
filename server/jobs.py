import os
import time
import logging
import hashlib
import threading
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4
from celery import Celery
from . import db as database
from .db import connect,get,objects,put,initialize,find

logger=logging.getLogger(__name__)
celery=Celery('omp',broker=os.getenv('OMP_REDIS_URL','redis://127.0.0.1:6379/0'))
celery.conf.update(task_ignore_result=True,task_acks_late=True,task_reject_on_worker_lost=True,worker_prefetch_multiplier=1,broker_connection_retry_on_startup=True,broker_connection_timeout=2,broker_transport_options={'visibility_timeout':900,'socket_connect_timeout':2,'socket_timeout':2},beat_schedule={
    'recover-pending': {'task': 'omp.recover', 'schedule': 15.0},
    'reclaim-scanner-uploads': {'task': 'omp.scanner.cleanup', 'schedule': 15.0},
    'expire-compatible-ai-sessions': {'task': 'omp.compatible_ai.cleanup', 'schedule': 300.0},
})
local_workers=ThreadPoolExecutor(max_workers=max(4,int(os.getenv('OMP_LOCAL_WORKERS',str(min(12,max(4,(os.cpu_count() or 4)*2)))))),thread_name_prefix='omp-job')


class LostLease(RuntimeError):pass


def guard(db,ownership):
    if ownership:
        job=get(db,ownership[0],'jobs')
        if not job or job['status']!='running' or job.get('run_token')!=ownership[1]:raise LostLease('任务执行租约已失效')


def create_job(db,kind,payload,project_id=None,actor=None):
    if kind!='delete-hierarchy':
        from .lifecycle import project_writable
        project_writable(db,job_project(db,{'project_id':project_id,'payload':payload}))
    return put(db,'jobs',{'kind':kind,'payload':payload,'project_id':project_id,'actor':actor,'status':'pending','attempts':0,'created_at':time.time(),'lease_until':0,'available_at':0},actor)


def job_project(db,job):
    payload=job.get('payload',{})
    project=job.get('project_id') or payload.get('project_id')
    if project:return project
    page=get(db,payload.get('page_id'),'pages')
    if not page and payload.get('relative','').startswith('pages/'):
        page=get(db,payload['relative'].split('/')[-1].split('.')[0],'pages')
    return project_for_page(db,page) if page else None


def queue(kind,payload,background=False):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        if kind=='process-page' and not get(db,payload.get('page_id'),'pages'):return None
        if kind=='mirror' and payload.get('project_id') and not get(db,payload['project_id'],'projects'):return None
        job=create_job(db,kind,payload)
    dispatch(job['id'],background)
    return job


def dispatch(identifier,background=False):
    if os.getenv('OMP_TASK_MODE','inline')=='inline':
        if background:local_workers.submit(execute,identifier)
        else:execute(identifier)
        return
    try:run.apply_async(args=[identifier],retry=False)
    except Exception:logger.warning('任务投递失败，已持久保存等待恢复',exc_info=False)


def project_for_page(db,page):
    batch=get(db,page['batch_id'],'scan-batches');group=get(db,batch['group_id'],'groups')
    subject=get(db,group.get('subject_id'),'subjects') if group else None
    return subject.get('project_id') if subject else None


def process_page(identifier,ownership=None):
    import cv2
    from .paper import decode,recognize,absent_mark
    from .compatible_omr import UncertainMarks
    from .storage import materialize,mirror
    with connect() as db:
        guard(db,ownership)
        page=get(db,identifier,'pages')
        if not page or page['status']=='quarantined':return
        batch=get(db,page['batch_id'],'scan-batches');template=get(db,batch['template_id'],'templates');project_id=project_for_page(db,page)
    if page['status']!='received':
        from .scan_files import discard_original_image, normalized_relative
        norm_rel = normalized_relative(page)
        if page.get('upload_format')=='jpeg-sheet-1':
            mirror(norm_rel,project_id)
            discard_original_image(identifier)
            return
        if (database.ROOT/norm_rel).exists():
            mirror(norm_rel,project_id)
            discard_original_image(identifier)
            return
        if (database.ROOT/'pages'/(identifier+'.image')).exists():
            mirror('pages/'+identifier+'.image',project_id)
        return
    image,_=decode(materialize('pages/'+identifier+'.image').read_bytes(),template)
    uncertain = None
    osd = None
    from scan_core.omr import recognize_with_osd
    try:normalized,candidate,selections,osd=recognize_with_osd(image,template,page['side'])
    except UncertainMarks as error:
        uncertain = error
        normalized,candidate,selections = error.image,error.candidate,error.selections
    except ValueError as error:
        with connect() as db:
            db.execute('BEGIN IMMEDIATE')
            guard(db,ownership)
            page=get(db,identifier,'pages')
            if not page:return
            page['status']='needs_review';put(db,'pages',page)
            if not any(e.get('page_id')==identifier and e['kind']=='recognition' and e['status']=='open' for e in objects(db,'exceptions')):put(db,'exceptions',{'batch_id':page['batch_id'],'page_id':identifier,'kind':'recognition','status':'open','reason':str(error)})
        mirror('pages/'+identifier+'.image',project_id)
        return
    path=database.ROOT/'pages'/(identifier+'.png')
    if not cv2.imwrite(str(path),normalized):raise IOError('校正图保存失败')
    with path.open('rb') as stream:normalized_digest=hashlib.file_digest(stream,'sha256').hexdigest()
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        guard(db,ownership)
        page=get(db,identifier,'pages')
        if not page:return
        if page['status']=='received':
            cloud_absent = absent_mark(normalized,page['side'],template)
            page['cloud_recognition'] = {'candidate_number': candidate, 'selections': selections, 'absent_mark': cloud_absent}
            effective_candidate = page.get('candidate_number') if page.get('candidate_number_corrected') else candidate
            page.update(status='needs_review' if uncertain else 'recognized',candidate_number=effective_candidate,
                        selections={**selections, **(page.get('manual_selections') or {})},
                        absent_mark=page.get('absent_mark') if page.get('absent_mark_corrected') else cloud_absent,
                        normalized_sha256=normalized_digest)
            if osd is not None:
                page['recognition_osd'] = osd
            if uncertain:
                page['external_mark_review']={'questions':uncertain.questions,'absent':uncertain.absent_uncertain}
                put(db,'exceptions',{'batch_id':page['batch_id'],'page_id':identifier,'kind':'recognition','status':'open','reason':str(uncertain)})
            from .candidate_numbers import scanner_student_index, valid_scan_number
            from .statistics_sheet import uses_candidate_number
            group = get(db, batch['group_id'], 'groups')
            auto_diag = None
            anomaly_flags = []
            if page['side'] == 'front' and not page.get('excluded') and uses_candidate_number(template):
                raw_cand = str(effective_candidate or '').strip()
                if not raw_cand or set(raw_cand) <= {'?'}:
                    auto_diag = '准考证号未填涂（识读为空）'
                    anomaly_flags.append('candidate_blank')
                elif '?' in raw_cand or not valid_scan_number(raw_cand, template):
                    auto_diag = f'准考证号缺填或位数不符（当前识读：{raw_cand}）'
                    anomaly_flags.append('candidate_invalid')
                elif group:
                    idx = scanner_student_index(db, group)
                    if raw_cand not in idx:
                        auto_diag = f'准考证号 {raw_cand} 未在全校学生库中匹配到'
                        anomaly_flags.append('candidate_not_in_school')
                    elif idx[raw_cand] is None:
                        auto_diag = f'准考证号 {raw_cand} 对应多名学生档案，请核对'
                        anomaly_flags.append('candidate_ambiguous')
                    else:
                        matched_student = idx[raw_cand]
                        from .scan_identity import subject_selection_issue
                        if sel_issue := subject_selection_issue(db, group, matched_student):
                            auto_diag = sel_issue
                            anomaly_flags.append('missing_subject_tag')
                        subject_id = group.get('subject_id')
                        subject_gids = [g['id'] for g in find(db, 'groups', subject_id=subject_id)] if subject_id else [group['id']]
                        occupied = next(
                            (s for gid in subject_gids for s in find(db, 'submissions', group_id=gid)
                             if (s.get('student_id') == matched_student['id'] or s.get('candidate_number') == raw_cand)
                             and (s.get('pages') or s.get('status') == 'absent')),
                            None,
                        )
                        if occupied:
                            occ_name = (occupied.get('student_snapshot') or {}).get('name') or matched_student.get('name') or raw_cand
                            auto_diag = f'准考证号 {raw_cand}（{occ_name}）已有入库答卷（疑似重复扫描或他人误涂考号易名登记）'
                            anomaly_flags.append('duplicate_candidate')
            if auto_diag:
                page['auto_diagnosis'] = auto_diag
                page['status'] = 'needs_review'
            if anomaly_flags:
                page['anomaly_flags'] = list(dict.fromkeys([*(page.get('anomaly_flags') or []), *anomaly_flags]))
            put(db,'pages',page)
            if page.get('review_upload'):
                for exc in find(db, 'exceptions', page_id=identifier, status='open'):
                    if exc.get('kind') == 'scan_quality' and exc.get('source') == 'scanner':
                        ev = dict(exc.get('evidence') or {})
                        if candidate is not None:
                            ev['candidate_number'] = candidate
                        if auto_diag:
                            ev['auto_diagnosis'] = auto_diag
                        cur_reason = str(exc.get('reason') or '').strip()
                        if auto_diag and (not cur_reason or cur_reason == '扫描台已上传异常原图，待人工核查'):
                            exc['reason'] = auto_diag
                        elif page['side'] == 'back' and cur_reason == '扫描台已上传异常原图，待人工核查' and not ev.get('issues'):
                            exc['reason'] = '随正面异常卷整张上传（背面原图，正面核对修正后自动配对入库）'
                        exc['evidence'] = ev
                        put(db, 'exceptions', exc)
            from .anomalies import check_candidate
            check_candidate(db,page)
            if page['side'] == 'front' and not page.get('excluded') and valid_scan_number(effective_candidate, template):
                if group and not group.get('frozen') and group.get('template_id') == template['id']:
                    from .school import enroll_students_in_group
                    student = scanner_student_index(db, group).get(effective_candidate)
                    if student:
                        enroll_students_in_group(db, group, [student], None)
    from .scan_files import discard_original_image
    mirror('pages/'+identifier+'.png',project_id)
    discard_original_image(identifier)


class Execution:
    def __init__(self,identifier,token):
        self.identifier=identifier;self.token=token;self.stop=threading.Event();self.lost=threading.Event();self.updated=0
        self.thread=threading.Thread(target=self.heartbeat,daemon=True)
    def save(self,progress=None):
        with connect() as db:
            db.execute('BEGIN IMMEDIATE');job=get(db,self.identifier,'jobs')
            if not job or job['status']!='running' or job.get('run_token')!=self.token:self.lost.set();raise LostLease('任务执行租约已失效')
            job['lease_until']=time.time()+600
            if progress:job.update(progress)
            put(db,'jobs',job)
    def heartbeat(self):
        while not self.stop.wait(20):
            try:self.save()
            except LostLease:return
            except Exception:logger.warning('任务租约续期暂时失败',exc_info=False)
    def progress(self,done,total,phase):
        if self.lost.is_set():raise LostLease('任务执行租约已失效')
        now=time.monotonic()
        if now-self.updated<1 and done!=total:return
        self.save({'progress_current':done,'progress_total':total,'phase':phase});self.updated=now
    def __enter__(self):self.thread.start();return self
    def __exit__(self,*args):self.stop.set();self.thread.join(timeout=1)


def execute(identifier):
    token=str(uuid4())
    with connect() as db:
        db.execute('BEGIN IMMEDIATE');job=get(db,identifier,'jobs')
        if not job or job['status'] in ('completed','failed') or job.get('available_at',0)>time.time() or (job['status']=='running' and job['lease_until']>time.time()):return
        if job['kind']!='delete-hierarchy' and db.execute('SELECT 1 FROM deletion_locks WHERE project_id=?',(job_project(db,job),)).fetchone():
            job.update(status='pending',lease_until=0,available_at=time.time()+15);put(db,'jobs',job);return
        job.update(status='running',lease_until=time.time()+600,run_token=token,attempts=job['attempts']+1,phase='开始执行');job.pop('error',None);job.pop('error_detail',None);put(db,'jobs',job)
    result=None
    try:
        with Execution(identifier,token) as execution:
            if job['kind']=='process-page':process_page(job['payload']['page_id'],(identifier,token))
            elif job['kind']=='objective-reprocess':
                from .objective_reprocess import perform
                result=perform(job,execution.progress)
            elif job['kind']=='mirror':
                from .storage import mirror
                mirror(job['payload']['relative'],job['payload'].get('project_id'))
            elif job['kind'] in ('archive-project','preview-release','release-project','restore-archive'):
                from .storage_jobs import perform
                result=perform(job,execution.progress)
            elif job['kind']=='delete-hierarchy':
                from .deletion import perform
                result=perform(job,execution.progress)
            elif job['kind']=='scheduled-backup':
                from .backups import create
                create(None, scheduled=job['payload'], ownership=(identifier, token))
            else:raise ValueError('任务类型无效')
    except LostLease:return
    except Exception as error:
        logger.exception('后台任务执行失败：%s %s', job.get('kind'), identifier)
        with connect() as db:
            db.execute('BEGIN IMMEDIATE')
            job=get(db,identifier,'jobs')
            if job and job.get('run_token')==token and job['status']=='running':
                from fastapi import HTTPException
                permanent=isinstance(error,HTTPException) and not getattr(error,'retryable',False)
                retryable=not permanent and job['attempts']<10
                job.update(status='pending' if retryable else 'failed',error=type(error).__name__,error_detail=str(error.detail) if isinstance(error,HTTPException) else '执行失败，等待重试' if retryable else '执行失败，请核查后手动重试',available_at=time.time()+min(300,2**job['attempts']),lease_until=0);put(db,'jobs',job)
        return
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        job=get(db,identifier,'jobs')
        if job and job.get('run_token')==token and job['status']=='running':job.update(status='completed',lease_until=0,phase='已完成',result=result);put(db,'jobs',job)


@celery.task(name='omp.run')
def run(identifier):
    initialize();execute(identifier)


def recover_unqueued_pages():
    # A page accepted by an older server could be committed before its job.
    missing="""SELECT page.id,project.id FROM objects page
        JOIN objects batch ON batch.id=json_extract(page.body,'$.batch_id') AND batch.deleted=0
        JOIN objects grp ON grp.id=json_extract(batch.body,'$.group_id') AND grp.deleted=0
        JOIN objects subject ON subject.id=json_extract(grp.body,'$.subject_id') AND subject.deleted=0
        JOIN objects project ON project.id=json_extract(subject.body,'$.project_id') AND project.deleted=0
        WHERE page.kind='pages' AND page.deleted=0 AND json_extract(page.body,'$.status')='received'
        AND json_extract(project.body,'$.scans_purged') IS NULL
        AND NOT EXISTS (SELECT 1 FROM deletion_locks WHERE project_id=project.id)
        AND NOT EXISTS (SELECT 1 FROM objects job WHERE job.kind='jobs' AND job.deleted=0
            AND json_extract(job.body,'$.cancelled_by_deletion') IS NULL
            AND json_extract(job.body,'$.kind')='process-page' AND json_extract(job.body,'$.payload.page_id')=page.id)
        LIMIT 100"""
    with connect() as db:
        if not db.execute(missing).fetchone():
            return
        db.execute('BEGIN IMMEDIATE')
        for page_id,project_id in db.execute(missing).fetchall():
            create_job(db,'process-page',{'page_id':page_id},project_id=project_id)


@celery.task(name='omp.recover')
def recover():
    initialize()
    recover_unqueued_pages()
    from .backups import enqueue_due
    with connect() as db:
        enqueue_due(db)
        pending=[j['id'] for j in objects(db,'jobs') if j['status']!='completed' and j['status']!='failed' and j.get('available_at',0)<=time.time() and (j['status']!='running' or j['lease_until']<time.time())]
    for identifier in pending:dispatch(identifier,background=True)
    if os.getenv('OMP_TASK_MODE', 'inline') == 'inline':
        from .scanner_pipeline import _due_upload_intents
        from .ros_review_images import due
        with connect() as db:
            if _due_upload_intents(db, 1) or due(db, 1):
                local_workers.submit(cleanup_scanner_uploads)


@celery.task(name='omp.scanner.cleanup')
def cleanup_scanner_uploads():
    from .scanner_pipeline import _sweep_expired_staging_intents
    # A slow provider may outlast the scheduling interval. Only this maintenance
    # task participates in the lock, never the registration or scoring paths.
    with connect() as db, db.service_lock(1330466821) as acquired:
        if acquired:
            _sweep_expired_staging_intents(db, None, limit=200)
            from .ros_review_images import sweep
            sweep()


@celery.task(name='omp.compatible_ai.cleanup')
def cleanup_compatible_ai():
    from .compatible_ai_sessions import cleanup_expired_sessions
    cleanup_expired_sessions()
