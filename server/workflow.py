"""Read models for a card's roster, capture and publication workflow."""
import time
import hashlib
import json
from fastapi import APIRouter, Body, Depends, HTTPException, Query
from .cache import cached_json, db_audit_epoch
from .lifecycle import RESULTS_REVIEW_GUIDE
from .statistics_sheet import uses_candidate_number
from .db import connect, find, get, objects, put
from .dependencies import admin, grade_admin, require, system_admin
from .school import group_students, student_view

router=APIRouter(prefix='/api/v1')


def membership(db,group):
    students=group_students(db,group)
    saved=get(db,group.get('roster_review_id'),'rosters')
    current={s['id']:s for s in students or []}
    previous={s['id']:s for s in (saved or {}).get('students',[])}
    removed=[student_view(db,s) for sid,s in previous.items() if sid not in current]
    submissions=find(db,'submissions',group_id=group['id'])
    retained=[student_view(db,s.get('student_snapshot') or require(db,s['student_id'],'students')) for s in submissions if s['student_id'] not in current]
    return {'configured':students is not None,'students':students or [],'reviewed_at':(saved or {}).get('at'),
            'added':[s for sid,s in current.items() if saved and sid not in previous],
            'removed':removed,'retained':retained,'needs_review':False}


def batch_admitted_pages(db, batch, anonymous=None):
    if anonymous is None:
        anonymous = not uses_candidate_number(get(db, batch.get('template_id'), 'templates') or {})
    records = (find(db, 'statistics-responses', batch_id=batch['id']) if anonymous
               else find(db, 'submissions', group_id=batch['group_id']))
    return {pid for record in records for pid in record.get('pages', [])}


def batch_progress(db,batch,*,anonymous=None,include_receipts=False):
    rows=find(db,'pages',batch_id=batch['id'])
    return _page_progress(rows, batch_admitted_pages(db,batch,anonymous), include_receipts)


def batches_progress(db, batches, *, include_receipts=False):
    """Read pages and legacy admission links once for all visible batches."""
    by_batch = {b['id']: [] for b in batches}
    if not by_batch:
        return {}
    ids = list(by_batch)
    query = """SELECT id, json_extract(body,'$.batch_id'), json_extract(body,'$.side'), json_extract(body,'$.status'),
                      json_extract(body,'$.excluded'), json_extract(body,'$.linked_submission_id')
               FROM objects WHERE kind='pages' AND deleted=0 AND json_extract(body,'$.batch_id')=ANY(?) ORDER BY rowid"""
    for pid, batch_id, side, status, excluded, submission in db.execute(query, (ids,)):
        by_batch[batch_id].append({'id':pid, 'side':side, 'status':status, 'excluded':excluded=='true', 'linked_submission_id':submission})
    records = db.execute("""SELECT json_extract(body,'$.pages') FROM objects WHERE deleted=0 AND
                            ((kind='statistics-responses' AND json_extract(body,'$.batch_id')=ANY(?))
                             OR (kind='submissions' AND json_extract(body,'$.group_id')=ANY(?)))""",
                         (ids, list({batch['group_id'] for batch in batches})))
    linked = {pid for (raw,) in records if raw for pid in json.loads(raw)}
    return {bid:_page_progress(rows,linked,include_receipts) for bid,rows in by_batch.items()}


def _page_progress(rows, linked, include_receipts):
    pages=[p for p in rows if not p.get('excluded')]
    admitted=[p['id'] for p in pages if p['id'] in linked or p.get('linked_submission_id')]
    receipts={'admitted_page_ids':admitted,'excluded_page_ids':[p['id'] for p in rows if p.get('excluded')]} if include_receipts else {}
    return {**receipts,'received_pages':len(pages),'processing_pages':sum(p.get('status')=='received' for p in pages),
            'recognized_pages':sum(p.get('status')=='recognized' for p in pages),
            'exception_pages':sum(p.get('status') not in ('received','recognized') for p in pages),
            'linked_pages':len(admitted),
            'front_pages':sum(p.get('side')=='front' for p in pages),'back_pages':sum(p.get('side')=='back' for p in pages)}


def overview(db,group,current):
    roster=membership(db,group)
    submissions=find(db,'submissions',group_id=group['id'])
    batches=find(db,'scan-batches',group_id=group['id'])
    from .room_tags import exception_source,progress
    open_exceptions = [
        json.loads(r[0]) for r in db.execute(
            "SELECT body FROM objects WHERE kind='exceptions' AND deleted=0 AND json_extract(body,'$.status')='open'"
        )
    ]
    exceptions=[e for e in open_exceptions if e.get('kind')!='excellent' and (e.get('group_id')==group['id'] or exception_source(db,e).get('group_id')==group['id'])]
    from .statistics_projects import has_recorded_answers, is_statistics_group
    statistics=is_statistics_group(db,group)
    rooms=[] if statistics else [{**r,**progress(db,r)} for r in find(db,'room-tags',group_id=group['id']) if not r.get('archived')]
    from .review import results_for
    rows=results_for(db,group['id'],current) if group.get('template_id') and not statistics else []
    counts={status:sum(r['status']==status for r in rows) for status in ('unscanned','absent','pending','completed')}
    progress_by_batch=batches_progress(db,batches)
    details=[{**b,**progress_by_batch[b['id']]} for b in batches]
    signature=hashlib.sha256(json.dumps({'members':sorted(s['id'] for s in roster['students']),'batches':sorted((b['id'],b.get('status'),b['received_pages'],b['linked_pages']) for b in details),'rooms':sorted((r['id'],r.get('expected_students')) for r in rooms),'submissions':sorted((s['id'],s.get('status'),s.get('pages',[])) for s in submissions)},sort_keys=True).encode()).hexdigest()
    closed=group.get('scan_close',{}).get('signature')==signature
    regrades=db.execute("SELECT COUNT(*) FROM regrade_queue r JOIN objects t ON t.id=r.task_id JOIN objects s ON s.id=json_extract(t.body,'$.submission_id') WHERE s.deleted=0 AND json_extract(s.body,'$.group_id')=?",(group['id'],)).fetchone()[0]
    state = {'scan_signature':signature,'scan_closed':closed,'scan_closed_at':group.get('scan_close',{}).get('at') if closed else None,'roster_configured':roster['configured'],'regrades':regrades,'group_id':group['id'],'roster_count':len(roster['students']),'roster_needs_review':roster['needs_review'],
            'roster_added':len(roster['added']),'roster_removed':len(roster['removed']),
            'room_expected':sum(r.get('expected_students') or 0 for r in rooms),'rooms':rooms,
            'batches':details,
            'open_batches':sum(b.get('status')!='paired' and b['received_pages']>0 for b in details),'open_exceptions':len(exceptions),
            'scanned':sum(s.get('status')!='absent' for s in submissions),'results':counts,
            'published':bool(group.get('frozen')), 'published_at':group.get('published_at'),
            'in_review':bool(not group.get('frozen') and group.get('reopened_at') and group.get('published_at')),
            'reopen_reason':group.get('reopen_reason'), 'reopened_at':group.get('reopened_at'),
            'template_id':group.get('template_id')}
    roster_ids={student['id'] for student in roster['students']}
    scanned_ids={submission['student_id'] for submission in submissions if submission.get('pages')}
    state['roster_scanned']=len(roster_ids & scanned_ids)
    state['scanned_students']=len(scanned_ids)
    state['unpaired_pages']=sum(max(0,b['received_pages']-b['linked_pages']) for b in details)
    if statistics:
        subject=require(db,group['subject_id'],'subjects')
        project=require(db,subject['project_id'],'projects')
        template=get(db,group.get('template_id'),'templates') or {}
        anonymous=not uses_candidate_number(template)
        response_count=len(find(db,'statistics-responses',group_id=group['id'],template_id=template['id'])) if anonymous else 0
        expected=response_count if anonymous else len(roster['students']) if roster['configured'] else len(submissions)
        present_ids={s['student_id'] for s in submissions if s['status']!='absent' and has_recorded_answers(s)}
        absent_ids={s['student_id'] for s in submissions if s['status']=='absent'}
        pending=max(0,expected-(response_count if anonymous else len(present_ids | absent_ids)))
        state['scanned']=response_count if anonymous else len(present_ids)
        state['scan']={'received':state['scanned'],'expected':expected,'pending':pending,'exceptions':len(exceptions),'absent':len(absent_ids)}
        state['results']={'unscanned':pending,'absent':len(absent_ids)}
        state['scans_purged']=bool(project.get('scans_purged'))
        state['project_id']=project['id']
        state['objective_reprocess_allowed']=bool(not group.get('frozen') and not state['scans_purged'] and template.get('questions') and any(b['recognized_pages'] for b in details))
        return state
    # Count scores against the version actually used by each submitted sheet.
    from .merged_questions import label
    from .review_pools import result_columns_for_template
    templates={}
    cols_by_tid={}
    by_student={r['student_id']:r for r in rows}
    progress={kind:{'done':0,'total':0} for kind in ('objective','subjective')}
    for submission in submissions:
        if submission['status']=='absent':continue
        tid=submission['template_id']
        if tid not in templates:
            templates[tid]=require(db,tid,'templates')
            cols_by_tid[tid]=result_columns_for_template(templates[tid],find(db,'assignments',template_id=tid))
        scores=by_student.get(submission['student_id'],{}).get('scores',{})
        for col in cols_by_tid[tid]:
            is_subj = col['kind'] == 'pool' or col['question']['type'] == 'subjective'
            counter=progress['subjective' if is_subj else 'objective']
            counter['total']+=1
            counter['done']+=int(scores.get(col['label']) is not None)
    active=templates.get(group.get('template_id')) or get(db,group.get('template_id'),'templates') or {}
    objective_questions=[q for q in active.get('questions',[]) if q['type']!='subjective']
    state['has_objective']=bool(objective_questions)
    state['missing_answers']=[q['number'] for q in objective_questions if not q.get('answer')]
    state['answers_deferred']=bool(active.get('answers_deferred') and state['missing_answers'])
    state['grading_progress']=progress
    expected=len(roster['students']) if roster['configured'] else state['room_expected'] or len(submissions)
    absent_ids={s['student_id'] for s in submissions if s.get('status')=='absent'}
    absent=len(absent_ids)
    unscanned=max(0,expected-len(scanned_ids|absent_ids))
    state['scan']={'received':len(scanned_ids),'expected':expected,'pending':unscanned,'exceptions':len(exceptions),'absent':absent}
    task_counts={}
    sub_ids=[s['id'] for s in submissions]
    for offset in range(0,len(sub_ids),400):
        chunk=sub_ids[offset:offset+400]
        placeholders=','.join('?' for _ in chunk)
        for sid,qid in db.execute(
            f"SELECT json_extract(body,'$.submission_id'), json_extract(body,'$.question_id') "
            f"FROM objects WHERE kind='tasks' AND deleted=0 AND json_extract(body,'$.status')='completed' "
            f"AND json_extract(body,'$.submission_id') IN ({placeholders})",
            chunk,
        ):
            key=(sid,qid)
            task_counts[key]=task_counts.get(key,0)+1
    arbitration=0
    seen_arb=set()
    for submission in submissions:
        if submission.get('status')!='ready':continue
        tid=submission['template_id']
        cols=cols_by_tid.get(tid) or []
        scores=by_student.get(submission['student_id'],{}).get('scores',{})
        for col in cols:
            arb_key=(submission['id'], col['anchor_id'])
            if arb_key in seen_arb:
                continue
            if col['kind'] == 'pool':
                a = col.get('assignment') or {}
                if a.get('review_mode') == 'double' and task_counts.get((submission['id'], col['anchor_id']), 0) == 2 and scores.get(col['label']) is None:
                    seen_arb.add(arb_key)
                    arbitration += 1
            elif col['kind'] == 'split_question':
                a = col.get('assignment') or {}
                if a.get('review_mode') == 'double' and task_counts.get((submission['id'], col['anchor_id']), 0) == 2 and scores.get(col['label']) is None:
                    seen_arb.add(arb_key)
                    arbitration += 1
            elif col['question']['type'] == 'subjective' and col['question'].get('review_mode') == 'double' and task_counts.get((submission['id'], col['anchor_id']), 0) == 2 and scores.get(col['label']) is None:
                seen_arb.add(arb_key)
                arbitration += 1
    exception_submissions={exception_source(db,e).get('id') for e in exceptions if exception_source(db,e).get('id') in {s['id'] for s in submissions}}
    for kind in ('objective','subjective'):
        question_count=sum((q['type']=='subjective')==(kind=='subjective') for q in active.get('questions',[]))
        done=progress[kind]['done'];total=progress[kind]['total']
        blocked=len(exception_submissions)*question_count
        pending=max(0,total-done-(arbitration if kind=='subjective' else 0))
        state[kind]={'total':total,'completed':done,'pending':max(0,pending-blocked),'exceptions':min(pending,blocked),'unscanned':unscanned*question_count}
        if kind=='subjective':state[kind]['arbitration']=arbitration
    from .lifecycle import project_for
    project=get(db,project_for(db,'groups',group),'projects') or {}
    subject=get(db,group.get('subject_id'),'subjects') or {}
    grade=get(db,group.get('grade_id'),'grades') or {}
    state.update(project_id=project.get('id'), project_name=project.get('name'),
                 subject_id=group.get('subject_id'), subject_name=subject.get('name'),
                 grade_id=group.get('grade_id'), grade_name=grade.get('name') or group.get('grade_name'),
                 group_name=group.get('name'))
    state['scans_purged']=bool(project.get('scans_purged'))
    state['active_objective_reprocess']=any(
        j.get('kind')=='objective-reprocess' and (j.get('payload') or {}).get('group_id')==group['id'] and j.get('status') in ('pending','running')
        for j in (find(db,'jobs',project_id=project.get('id')) if project.get('id') else [])
    )
    state['objective_reprocess_allowed']=bool(not group.get('frozen') and not state['scans_purged'] and any(q['type']!='subjective' for q in active.get('questions',[])) and any(b['recognized_pages'] for b in details))
    state['publication_actions']=publication_actions(state)
    state['publication_blockers']=[action['issue'] for action in state['publication_actions']]
    return state


@router.get('/groups/{identifier}/workflow')
def workflow(identifier:str,current=Depends(grade_admin)):
    domains=('groups','subjects','projects','grades','templates','rosters','students','classes','scan-batches','pages','submissions','exceptions','room-tags','tasks','review_results','regrade_queue','statistics-responses')

    def _compute():
        with connect() as db:
            db.execute('BEGIN')
            group=require(db,identifier,'groups')
            if group.get('statistics_group'):
                batches=find(db,'scan-batches',group_id=identifier)
                progress=batches_progress(db,batches)
                return {'group_id':identifier,'batches':[{**batch,**progress[batch['id']]} for batch in batches]}
            return overview(db,group,current)

    return cached_json('group-workflow', f"{identifier}:{current['id']}:{current['role']}", domains, 60, _compute, epoch_fn=db_audit_epoch)


@router.get('/groups/{identifier}/roster/changes')
def roster_changes(identifier:str,current=Depends(admin)):
    with connect() as db:
        return membership(db,require(db,identifier,'groups'))


@router.post('/groups/{identifier}/objective/reprocess',status_code=202)
def reprocess_objective(identifier:str,body:dict|None=Body(default=None),current=Depends(system_admin)):
    from .jobs import create_job,dispatch
    from .lifecycle import writable,project_for
    body = body or {}
    submission_ids = body.get('submission_ids')
    if submission_ids is not None:
        if not isinstance(submission_ids, list) or not all(isinstance(s, str) and s.strip() for s in submission_ids):
            raise HTTPException(422, '指定的答卷列表无效')
        submission_ids = sorted(dict.fromkeys(submission_ids))
        if not submission_ids:
            raise HTTPException(422, '请至少选择一份答卷')
    question_ids = body.get('question_ids')
    if question_ids is not None:
        if not isinstance(question_ids, list) or not all(isinstance(q, str) and q.strip() for q in question_ids):
            raise HTTPException(422, '指定的题目列表无效')
        question_ids = list(dict.fromkeys(question_ids))
    clear_overrides = bool(body.get('clear_overrides'))

    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        group=require(db,identifier,'groups');writable(db,'groups',group)
        if group.get('frozen'):raise HTTPException(409,RESULTS_REVIEW_GUIDE)
        project_id=project_for(db,'groups',group)
        project = get(db, project_id, 'projects') or {}
        if project.get('scans_purged'):
            raise HTTPException(409, '扫描文件已清理，无法重新识别')
        template=require(db,group.get('template_id'),'templates')
        if not any(q['type']!='subjective' for q in template['questions']):raise HTTPException(422,'当前题卡没有客观题')
        payload = {'group_id': identifier}
        if submission_ids is not None:
            payload['submission_ids'] = submission_ids
        if question_ids:
            payload['question_ids'] = question_ids
        if clear_overrides:
            payload['clear_overrides'] = True
        req_qids = sorted(question_ids) if question_ids else None
        for job in find(db,'jobs',project_id=project_id):
            if job['kind']!='objective-reprocess' or job.get('status') not in ('pending','running'):
                continue
            jp = job.get('payload') or {}
            if jp.get('group_id') != identifier:
                continue
            existing_subs = sorted(jp.get('submission_ids') or []) if jp.get('submission_ids') is not None else None
            existing_qids = sorted(jp.get('question_ids') or []) if jp.get('question_ids') is not None else None
            if (
                bool(jp.get('clear_overrides')) == clear_overrides
                and (existing_subs is None or existing_subs == submission_ids)
                and (existing_qids is None or existing_qids == req_qids)
            ):
                return job
        job=create_job(db,'objective-reprocess',payload,project_id,current['id'])
    dispatch(job['id'],background=True)
    return job


@router.post('/groups/{identifier}/roster/review')
def review_roster(identifier:str,body:dict,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        group=require(db,identifier,'groups')
        if group.get('frozen'):raise HTTPException(409,RESULTS_REVIEW_GUIDE)
        students=group_students(db,group)
        if students is None:raise HTTPException(409,'请先设置应考名单')
        if not isinstance(body.get('student_ids'),list) or any(not isinstance(s,str) for s in body['student_ids']):raise HTTPException(422,'学生编号列表无效')
        if sorted(body.get('student_ids',[]))!=sorted(s['id'] for s in students):raise HTTPException(409,'应考名单已变化，请刷新后重新核对')
        checkpoint={'group_id':identifier,'source':'membership-review','at':time.time(),'actor':current['id'],'students':students}
        if group.get('roster_review_id'):checkpoint['id']=group['roster_review_id']
        group['roster_review_id']=put(db,'rosters',checkpoint,current['id'])['id']
        put(db,'groups',group,current['id'])
        return {'reviewed':len(students)}


@router.post('/groups/{identifier}/scan-close')
def close_scanning(identifier:str,body:dict,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        group=require(db,identifier,'groups')
        if group.get('frozen'):raise HTTPException(409,RESULTS_REVIEW_GUIDE)
        state=overview(db,group,current)
        if not state['template_id']:raise HTTPException(409,'请先发布版式')
        if not state['roster_configured']:raise HTTPException(409,'请先设置应考名单')
        if state['open_batches'] or state['open_exceptions']:raise HTTPException(409,'请先完成全部批次并处理异常')
        if body.get('confirm') is not True:raise HTTPException(422,'请确认全部考场、上传与入库情况已核对')
        if body.get('signature')!=state['scan_signature']:raise HTTPException(409,'扫描或名单数据已变化，请刷新后重新核对')
        group['scan_close']={'signature':state['scan_signature'],'at':time.time(),'actor':current['id'],'unscanned':state['results']['unscanned']}
        put(db,'groups',group,current['id'])
        return {'closed':True,'unscanned':state['results']['unscanned']}


def publication_actions(state):
    issues=[]
    def add(issue, section, label):
        issues.append({'issue':issue,'section':section,'label':label})
    if not state['template_id']:add('尚未发布版式','template','打开题卡设计')
    if state.get('missing_answers'):
        prefix='已暂不设置客观题答案，发布成绩前请补全：' if state.get('answers_deferred') else '请设置客观题答案：'
        add(prefix + '、'.join(map(str,state['missing_answers'])),'answers','前往答案设置')
    if state['open_batches']:add('仍有未完成的扫描批次','scans','核对扫描记录并确认入库')
    if state.get('active_objective_reprocess'):add('客观题重新识别正在进行，请等待完成后发布','exceptions','查看重批进度')
    if state['open_exceptions']:add('仍有影响成绩的异常','exceptions','打开异常核查')
    pending = state['results']['pending']
    regrades = state['regrades']
    arbitration = state.get('subjective', {}).get('arbitration', 0)
    marking = []
    if pending:
        issue = f'{pending} 份答卷待结分'
        if arbitration:
            issue += f'，其中 {arbitration} 题次待仲裁'
        marking.append(issue)
    if regrades:
        marking.append(f'{regrades} 题次待重阅')
    if marking:
        add(' · '.join(marking), 'marking', '查看阅卷分配与教师进度')
    if not sum(state['results'].values()):add('没有可发布的学生记录','roster','检查应考名单')
    return issues


def publication_blockers(state):
    return [action['issue'] for action in publication_actions(state)]


@router.put('/{kind}/{identifier}/name')
def rename(kind:str,identifier:str,body:dict,current=Depends(admin)):
    if kind not in ('projects','subjects','groups'):raise HTTPException(404,'记录类型不存在')
    name=body.get('name')
    if not isinstance(name,str) or not 1<=len(name.strip())<=100:raise HTTPException(422,'名称需1至100字')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE');value=require(db,identifier,kind)
        value['name']=name.strip()
        return put(db,kind,value,current['id'])


@router.post('/scan-batches/{identifier}/finish-empty')
def finish_empty(identifier:str,body:dict,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE');batch=require(db,identifier,'scan-batches')
        if require(db,batch['group_id'],'groups').get('frozen'):raise HTTPException(409,RESULTS_REVIEW_GUIDE)
        if batch['status']=='frozen':raise HTTPException(409,'请先处理批次异常')
        if any(not p.get('excluded') for p in find(db,'pages',batch_id=identifier)):raise HTTPException(409,'有采集页面的批次请确认配对并入库')
        if body.get('confirm') is not True:raise HTTPException(422,'请确认该批次无需接收页面')
        batch.update(status='paired',completed_empty=True,completed_at=time.time())
        return put(db,'scan-batches',batch,current['id'])


@router.get('/projects/{identifier}/scanned-sheets')
def scanned_sheets(identifier:str,q:str='',group_id:str|None=None,page:int=1,
                   grade_ids:list[str]=Query(default=[]),class_ids:list[str]=Query(default=[]),
                   subject_ids:list[str]=Query(default=[]),group_ids:list[str]=Query(default=[]),
                   sort_by:str='candidate_number',sort_order:str='asc',current=Depends(admin)):
    term=q.strip()
    selected=[grade_ids,class_ids,subject_ids,group_ids]
    if len(term)>100 or not 1<=page<=1000000 or any(len(values)>200 or any(not value or len(value)>100 for value in values) for values in selected):
        raise HTTPException(422,'查询条件或页码无效')
    if sort_by not in ('name','candidate_number','grade','class_name','subject','card','image_status') or sort_order not in ('asc','desc'):
        raise HTTPException(422,'排序字段或方向无效')
    with connect() as db:
        db.execute('BEGIN')
        project=require(db,identifier,'projects')
        if group_id:
            from .room_tags import project_for_group
            if project_for_group(db,group_id)!=identifier:raise HTTPException(404,'题卡不属于本考试')
        class_id="COALESCE(json_extract(s.body,'$.student_snapshot.class_id'),json_extract(st.body,'$.class_id'))"
        grade_id="COALESCE(json_extract(g.body,'$.grade_id'),json_extract(cl.body,'$.grade_id'))"
        class_name="COALESCE(json_extract(s.body,'$.student_snapshot.class_name'),json_extract(cl.body,'$.name'),'')"
        grade_name="COALESCE(json_extract(gr.body,'$.name'),json_extract(s.body,'$.student_snapshot.grade'),json_extract(cl.body,'$.grade'),'')"
        source=f"""FROM objects s JOIN objects g ON g.id=json_extract(s.body,'$.group_id') AND g.kind='groups' AND g.deleted=0
            JOIN objects subj ON subj.id=json_extract(g.body,'$.subject_id') AND subj.kind='subjects' AND subj.deleted=0
            LEFT JOIN objects st ON st.id=json_extract(s.body,'$.student_id') AND st.kind='students' AND st.deleted=0
            LEFT JOIN objects cl ON cl.id={class_id} AND cl.kind='classes'
            LEFT JOIN objects gr ON gr.id={grade_id} AND gr.kind='grades'
            WHERE s.kind='submissions' AND s.deleted=0 AND json_array_length(s.body,'$.pages')>0
            AND json_extract(subj.body,'$.project_id')=? AND (? IS NULL OR g.id=?)"""
        base_params=(identifier,group_id,group_id)
        projection=f"""SELECT g.id AS group_id,json_extract(g.body,'$.name') AS card,
            subj.id AS subject_id,json_extract(subj.body,'$.name') AS subject,
            {grade_id} AS grade_id,{grade_name} AS grade,{class_id} AS class_id,{class_name} AS class_name """
        options={name:{} for name in ('grades','classes','subjects','groups')}
        for row in db.execute('SELECT DISTINCT '+projection.removeprefix('SELECT ')+source,base_params):
            if row['grade_id']:options['grades'][row['grade_id']]={'id':row['grade_id'],'name':row['grade']}
            if row['class_id']:options['classes'][row['class_id']]={'id':row['class_id'],'name':row['class_name'],'grade_id':row['grade_id'],'grade':row['grade']}
            options['subjects'][row['subject_id']]={'id':row['subject_id'],'name':row['subject']}
            options['groups'][row['group_id']]={'id':row['group_id'],'name':row['card'],'subject_id':row['subject_id'],'subject':row['subject'],'grade_id':row['grade_id'],'grade':row['grade']}
        conditions=[];params=list(base_params)
        for expression,values in zip((grade_id,class_id,'subj.id','g.id'),selected):
            if values:
                ids=list(dict.fromkeys(values));conditions.append(expression+' IN ('+','.join('?' for _ in ids)+')');params.extend(ids)
        if term:
            conditions.append("""(instr(lower(json_extract(s.body,'$.student_snapshot.name')),lower(?))>0
                OR instr(lower(json_extract(st.body,'$.name')),lower(?))>0
                OR instr(json_extract(s.body,'$.candidate_number'),?)>0
                OR instr(json_extract(st.body,'$.candidate_number'),?)>0)""")
            params.extend([term]*4)
        filtered=source+(' AND '+' AND '.join(conditions) if conditions else '')
        total=db.execute('SELECT count(*) '+filtered,params).fetchone()[0]
        purged=bool(project.get('scans_purged'))
        name="COALESCE(NULLIF(json_extract(s.body,'$.student_snapshot.name'),''),json_extract(st.body,'$.name'),'')"
        image_status="'purged'" if purged else "CASE WHEN EXISTS(SELECT 1 FROM json_each(s.body,'$.pages') pid JOIN objects image ON image.id=pid.value AND image.kind='pages' AND image.deleted=0) THEN 'available' ELSE 'missing' END"
        sort_fields={'name':name,'candidate_number':"json_extract(s.body,'$.candidate_number')",'grade':grade_name,
                     'class_name':class_name,'subject':"json_extract(subj.body,'$.name')",'card':"json_extract(g.body,'$.name')",'image_status':image_status}
        direction='DESC' if sort_order=='desc' else 'ASC'
        matches=db.execute(f"SELECT s.id,s.body,{name} AS name,{image_status} AS image_status,"+projection.removeprefix('SELECT ')+filtered+
                           f" ORDER BY lower({sort_fields[sort_by]}) {direction},s.id ASC LIMIT 20 OFFSET ?",(*params,(page-1)*20))
        items=[];template_sides={}
        for row in matches:
            sub=json.loads(row['body']);pages=[]
            if not purged:
                for pid in sub['pages']:
                    image=get(db,pid,'pages')
                    if image:pages.append({'id':pid,'side':image.get('side'),'image_url':f'/api/v1/pages/{pid}/image'})
            template_id=sub.get('template_id')
            if template_id and template_id not in template_sides:
                template_sides[template_id]=(get(db,template_id,'templates') or {}).get('sides',1)
            sides=max(template_sides.get(template_id) or 1,2 if any(p['side']=='back' for p in pages) else 1)
            items.append({'id':row['id'],'name':row['name'],'sides':sides,
                          'candidate_number':sub['candidate_number'],**{key:row[key] for key in ('subject','subject_id','card','group_id','grade','grade_id','class_id','class_name')},'pages':pages,
                          'image_status':row['image_status']})
        return {'items':items,'total':total,'page':page,'options':{name:sorted(values.values(),key=lambda row:(row['name'] or '',row['id'])) for name,values in options.items()},
                'sort_by':sort_by,'sort_order':sort_order,'scope':{'project_id':identifier,'group_id':group_id,'scans_purged':purged}}
