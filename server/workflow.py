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
                      json_extract(body,'$.excluded'), json_extract(body,'$.linked_submission_id'), json_extract(body,'$.superseded'),
                      json_extract(body,'$.ros_scan_only'), json_extract(body,'$.normalized_sha256')
               FROM objects WHERE kind='pages' AND deleted=0 AND json_extract(body,'$.batch_id')=ANY(?) ORDER BY rowid"""
    for pid, batch_id, side, status, excluded, submission, superseded, ros_only, digest in db.execute(query, (ids,)):
        by_batch[batch_id].append({'id':pid, 'side':side, 'status':status, 'excluded':excluded=='true', 'linked_submission_id':submission, 'superseded':superseded=='true','ros_scan_only':ros_only=='true','normalized_sha256':digest})
    records = db.execute("""SELECT json_extract(body,'$.pages') FROM objects WHERE deleted=0 AND
                            ((kind='statistics-responses' AND json_extract(body,'$.batch_id')=ANY(?))
                             OR (kind='submissions' AND json_extract(body,'$.group_id')=ANY(?)))""",
                         (ids, list({batch['group_id'] for batch in batches})))
    linked = {pid for (raw,) in records if raw for pid in json.loads(raw)}
    return {bid:_page_progress(rows,linked,include_receipts) for bid,rows in by_batch.items()}


def _page_progress(rows, linked, include_receipts):
    pages=[p for p in rows if not p.get('excluded') and not p.get('superseded')]
    admitted=[p['id'] for p in pages if p['id'] in linked or p.get('linked_submission_id')]
    receipts={'admitted_page_ids':admitted,'excluded_page_ids':[p['id'] for p in rows if p.get('excluded') or p.get('superseded')]} if include_receipts else {}
    if include_receipts:
        admitted_ids = set(admitted)
        hashes = {p['id']: p['normalized_sha256'] for p in pages
                  if p['id'] in admitted_ids and p.get('status') == 'recognized'
                  and p.get('ros_scan_only') and p.get('normalized_sha256')}
        if hashes:
            receipts['ros_admitted_sha256'] = hashes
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


WORKFLOW_CACHE_DOMAINS = (
    'groups', 'subjects', 'projects', 'grades', 'templates', 'rosters', 'students',
    'classes', 'scan-batches', 'pages', 'submissions', 'exceptions', 'room-tags',
    'tasks', 'review_results', 'review_allocations', 'regrade_queue',
    'statistics-responses', 'assignments', 'result-snapshots', 'deletion_locks',
    'scanned_groups',
)


_BATCH_JSON_FIELDS = frozenset({
    'group_id',
    'template_id',
    'id',
    'batch_id',
    'project_id',
    'submission_id',
})


def _batched_objects_by_field(db, kind: str, json_path: str, values: list[str]) -> list[dict]:
    if not values:
        return []
    field = json_path[2:] if json_path.startswith('$.') else json_path
    if field not in _BATCH_JSON_FIELDS:
        raise ValueError(f'Unsupported JSON filter path: {json_path}')
    out: list[dict] = []
    uniq = list(dict.fromkeys(values))
    for offset in range(0, len(uniq), 400):
        chunk = uniq[offset:offset + 400]
        placeholders = ','.join('?' for _ in chunk)
        rows = db.execute(
            f"SELECT body FROM objects WHERE kind=? AND deleted=0 AND json_extract(body,'$.{field}') IN ({placeholders})",
            (kind, *chunk),
        ).fetchall()
        for (raw,) in rows:
            out.append(json.loads(raw))
    return out


def compute_project_status_overview(db, identifier: str) -> dict:
    from .room_tags import exception_source
    from .review_pools import result_columns_for_template

    project = require(db, identifier, 'projects')
    is_statistics = project.get('category') == 'statistics'
    subjects = find(db, 'subjects', project_id=identifier)
    subject_map = {s['id']: s for s in subjects}
    grades = {g['id']: g for g in objects(db, 'grades')}
    groups = [g for g in objects(db, 'groups') if g.get('subject_id') in subject_map]

    empty_summary = {
        'total_cards': 0,
        'published_cards': 0,
        'draft_only_cards': 0,
        'missing_template_cards': 0,
        'incomplete_answer_cards': 0,
        'total_scanned': 0,
        'total_open_exceptions': 0,
        'marking_completed_cards': 0,
        'marking_in_progress_cards': 0,
        'published_result_cards': 0,
    }
    if not groups:
        return {'project_id': identifier, 'summary': empty_summary, 'cards': {}, 'todos': []}

    group_ids = [g['id'] for g in groups]
    group_id_set = set(group_ids)

    # Batch templates
    all_templates = _batched_objects_by_field(db, 'templates', '$.group_id', group_ids)
    tpl_by_id: dict[str, dict] = {t['id']: t for t in all_templates if t.get('id')}
    published_by_group: dict[str, dict] = {}
    draft_by_group: dict[str, dict] = {}
    for t in all_templates:
        gid = t.get('group_id')
        if gid not in group_id_set:
            continue
        status = t.get('status')
        if status == 'published':
            prev = published_by_group.get(gid)
            if not prev or (t.get('revision', 0) >= prev.get('revision', 0)):
                published_by_group[gid] = t
        elif status == 'draft':
            prev = draft_by_group.get(gid)
            if not prev or (t.get('draft_version', 0) >= prev.get('draft_version', 0)):
                draft_by_group[gid] = t

    # Batch submissions or statistics responses
    submissions_by_group: dict[str, list[dict]] = {gid: [] for gid in group_ids}
    all_submissions = _batched_objects_by_field(db, 'submissions', '$.group_id', group_ids)
    used_template_ids: set[str] = {t['id'] for t in all_templates if t.get('id')}
    active_sub_ids: list[str] = []
    for sub in all_submissions:
        gid = sub.get('group_id')
        if gid in submissions_by_group:
            submissions_by_group[gid].append(sub)
            if sub.get('template_id'):
                used_template_ids.add(sub['template_id'])
            if sub.get('status') != 'absent' and sub.get('id'):
                active_sub_ids.append(sub['id'])

    # Load any legacy templates referenced by submissions if outside above list
    missing_tids = [tid for tid in used_template_ids if tid not in tpl_by_id]
    if missing_tids:
        for t in _batched_objects_by_field(db, 'templates', '$.id', missing_tids):
            if t.get('id'):
                tpl_by_id[t['id']] = t

    stats_resp_by_group: dict[str, int] = {}
    if is_statistics:
        for resp in _batched_objects_by_field(db, 'statistics-responses', '$.group_id', group_ids):
            gid = resp.get('group_id')
            if gid in group_id_set:
                stats_resp_by_group[gid] = stats_resp_by_group.get(gid, 0) + 1

    # Batch assignments & review_results for subjective marking progress
    assignments_by_tid: dict[str, list[dict]] = {}
    if not is_statistics and used_template_ids:
        for a in _batched_objects_by_field(db, 'assignments', '$.template_id', list(used_template_ids)):
            tid = a.get('template_id')
            if tid:
                assignments_by_tid.setdefault(tid, []).append(a)

    resolved_pairs: set[tuple[str, str]] = set()
    if not is_statistics and active_sub_ids:
        for offset in range(0, len(active_sub_ids), 400):
            chunk = active_sub_ids[offset:offset + 400]
            placeholders = ','.join('?' for _ in chunk)
            for sid, qid in db.execute(
                f"SELECT submission_id, question_id FROM review_results WHERE final_cents IS NOT NULL AND submission_id IN ({placeholders})",
                chunk,
            ):
                resolved_pairs.add((sid, qid))

    # Batch open exceptions
    exc_by_group: dict[str, int] = {gid: 0 for gid in group_ids}
    page_cache: dict[str, dict] = {}
    open_exc_rows = db.execute(
        "SELECT body FROM objects WHERE kind='exceptions' AND deleted=0 AND json_extract(body,'$.status')='open'"
    ).fetchall()
    for (raw,) in open_exc_rows:
        exc = json.loads(raw)
        if exc.get('kind') == 'excellent':
            continue
        gid = exc.get('group_id')
        if not gid:
            pid = exc.get('page_id')
            if pid and pid not in page_cache:
                page_cache[pid] = exception_source(db, exc) or {}
            gid = (page_cache.get(pid) or {}).get('group_id') if pid else exception_source(db, exc).get('group_id')
        if gid in exc_by_group:
            exc_by_group[gid] += 1

    # Batch regrade queue, active objective-reprocess jobs, and scan batches so
    # readiness matches real publication blockers.
    regrades_by_group: dict[str, int] = {gid: 0 for gid in group_ids}
    if not is_statistics:
        for offset in range(0, len(group_ids), 400):
            chunk = group_ids[offset:offset + 400]
            placeholders = ','.join('?' for _ in chunk)
            for gid, cnt in db.execute(
                "SELECT json_extract(s.body,'$.group_id'), COUNT(*) "
                "FROM regrade_queue r "
                "JOIN objects t ON t.id=r.task_id "
                "JOIN objects s ON s.id=json_extract(t.body,'$.submission_id') "
                f"WHERE s.deleted=0 AND json_extract(s.body,'$.group_id') IN ({placeholders}) "
                "GROUP BY json_extract(s.body,'$.group_id')",
                chunk,
            ):
                if gid in regrades_by_group:
                    regrades_by_group[gid] = int(cnt or 0)

    active_reprocess_groups: set[str] = {
        (j.get('payload') or {}).get('group_id')
        for j in find(db, 'jobs', project_id=identifier)
        if j.get('kind') == 'objective-reprocess'
        and j.get('status') in ('pending', 'running')
        and (j.get('payload') or {}).get('group_id') in group_id_set
    }

    open_batches_by_group: dict[str, int] = {gid: 0 for gid in group_ids}
    unpaired_pages_by_group: dict[str, int] = {gid: 0 for gid in group_ids}
    all_batches = _batched_objects_by_field(db, 'scan-batches', '$.group_id', group_ids)
    if all_batches:
        batch_ids = [b['id'] for b in all_batches if b.get('id')]
        pages_by_batch: dict[str, list[dict]] = {bid: [] for bid in batch_ids}
        linked_pages: set[str] = {
            pid
            for sub in all_submissions
            for pid in (sub.get('pages') or ())
        }
        if is_statistics:
            for resp in _batched_objects_by_field(db, 'statistics-responses', '$.group_id', group_ids):
                for pid in (resp.get('pages') or ()):
                    linked_pages.add(pid)
        for offset in range(0, len(batch_ids), 400):
            chunk = batch_ids[offset:offset + 400]
            placeholders = ','.join('?' for _ in chunk)
            for pid, batch_id, status, excluded, superseded, linked_sub in db.execute(
                "SELECT id, json_extract(body,'$.batch_id'), json_extract(body,'$.status'), "
                "json_extract(body,'$.excluded'), json_extract(body,'$.superseded'), json_extract(body,'$.linked_submission_id') "
                f"FROM objects WHERE kind='pages' AND deleted=0 AND json_extract(body,'$.batch_id') IN ({placeholders})",
                chunk,
            ):
                if batch_id in pages_by_batch:
                    is_excl = excluded in (True, 1, 'true', 'True', '1')
                    is_sup = superseded in (True, 1, 'true', 'True', '1')
                    pages_by_batch[batch_id].append({
                        'id': pid,
                        'status': status,
                        'excluded': is_excl,
                        'superseded': is_sup,
                        'linked_submission_id': linked_sub,
                    })
        for batch in all_batches:
            gid = batch.get('group_id')
            if gid not in group_id_set:
                continue
            valid_pages = [p for p in pages_by_batch.get(batch['id'], []) if not p['excluded'] and not p['superseded']]
            received = len(valid_pages)
            admitted = sum(1 for p in valid_pages if p['id'] in linked_pages or p.get('linked_submission_id'))
            if batch.get('status') != 'paired' and received > 0:
                open_batches_by_group[gid] += 1
            unpaired_pages_by_group[gid] += max(0, received - admitted)

    subj_anchors_cache: dict[str, list[str]] = {}

    def _subjective_anchors(tid: str) -> list[str]:
        if tid not in subj_anchors_cache:
            tpl = tpl_by_id.get(tid) or {}
            cols = result_columns_for_template(tpl, assignments_by_tid.get(tid, []))
            anchors: list[str] = []
            seen_a: set[str] = set()
            for col in cols:
                if col['kind'] == 'pool' or col['question']['type'] == 'subjective':
                    anchor = col.get('anchor_id')
                    if anchor and anchor not in seen_a:
                        seen_a.add(anchor)
                        anchors.append(anchor)
            subj_anchors_cache[tid] = anchors
        return subj_anchors_cache[tid]

    cards: dict[str, dict] = {}
    todos: list[dict] = []
    summary = dict(empty_summary)
    summary['total_cards'] = len(groups)

    for g in groups:
        gid = g['id']
        subj = subject_map.get(g.get('subject_id')) or {}
        grade_obj = grades.get(g.get('grade_id')) or {}
        subject_name = subj.get('name', '')
        grade_name = grade_obj.get('name') or g.get('grade_name') or ''
        c_name = f"{subject_name}题卡" if (g.get('is_default') or g.get('name') == 'Default') else (g.get('name') or '未命名题卡')

        pub_tpl = (tpl_by_id.get(g['template_id']) if g.get('template_id') else None) or published_by_group.get(gid)
        draft_tpl = draft_by_group.get(gid)
        active_tpl = pub_tpl or draft_tpl or {}

        if g.get('template_id') or pub_tpl:
            template_status = 'published'
            summary['published_cards'] += 1
        elif draft_tpl:
            template_status = 'draft'
            summary['draft_only_cards'] += 1
        else:
            template_status = 'missing'
            summary['missing_template_cards'] += 1

        questions = active_tpl.get('questions') or []
        objective_qs = [q for q in questions if q.get('type') != 'subjective']
        objective_total = len(objective_qs)
        missing_answers = sum(1 for q in objective_qs if not q.get('answer'))
        answers_deferred = bool(active_tpl.get('answers_deferred') and missing_answers > 0)
        if is_statistics or active_tpl.get('statistics_mode') or objective_total == 0:
            answers_status = 'none'
        elif missing_answers == 0:
            answers_status = 'complete'
        elif answers_deferred:
            answers_status = 'deferred'
            summary['incomplete_answer_cards'] += 1
        else:
            answers_status = 'incomplete'
            summary['incomplete_answer_cards'] += 1

        subs = submissions_by_group.get(gid, [])
        non_absent_subs = [s for s in subs if s.get('status') != 'absent']
        if is_statistics:
            anonymous = active_tpl and not uses_candidate_number(active_tpl)
            scanned_count = stats_resp_by_group.get(gid, 0) if anonymous else len(non_absent_subs)
        else:
            scanned_count = len(non_absent_subs)
        open_exceptions = exc_by_group.get(gid, 0)
        summary['total_scanned'] += scanned_count
        summary['total_open_exceptions'] += open_exceptions

        has_subjective = any(q.get('type') == 'subjective' for q in questions)
        marking_done = 0
        marking_total = 0
        if not is_statistics:
            for sub in non_absent_subs:
                tid = sub.get('template_id') or g.get('template_id')
                if not tid:
                    continue
                anchors = _subjective_anchors(tid)
                marking_total += len(anchors)
                sid = sub.get('id')
                if sid:
                    marking_done += sum(1 for aid in anchors if (sid, aid) in resolved_pairs)
        marking_percent = int(round(marking_done * 100 / marking_total)) if marking_total > 0 else 0
        if is_statistics or (template_status != 'missing' and not has_subjective and marking_total == 0):
            marking_status = 'no_subjective'
        elif scanned_count == 0 or marking_total == 0:
            marking_status = 'not_started'
        elif marking_done >= marking_total:
            marking_status = 'completed'
            summary['marking_completed_cards'] += 1
        elif marking_done > 0:
            marking_status = 'in_progress'
            summary['marking_in_progress_cards'] += 1
        else:
            marking_status = 'not_started'

        if g.get('frozen'):
            result_status = 'published'
            summary['published_result_cards'] += 1
        elif g.get('reopened_at') and g.get('published_at'):
            result_status = 'in_review'
        else:
            result_status = 'unpublished'

        regrades = regrades_by_group.get(gid, 0)
        open_batches = open_batches_by_group.get(gid, 0)
        unpaired_pages = unpaired_pages_by_group.get(gid, 0)
        active_objective_reprocess = gid in active_reprocess_groups
        ready_to_publish = bool(
            not is_statistics
            and scanned_count > 0
            and open_exceptions == 0
            and missing_answers == 0
            and marking_status in ('completed', 'no_subjective')
            and result_status == 'unpublished'
            and regrades == 0
            and open_batches == 0
            and unpaired_pages == 0
            and not active_objective_reprocess
        )

        cards[gid] = {
            'group_id': gid,
            'subject_id': subj.get('id', ''),
            'subject_name': subject_name,
            'grade_id': g.get('grade_id') or '',
            'grade_name': grade_name,
            'card_name': c_name,
            'template_status': template_status,
            'objective_total': objective_total,
            'missing_answers': missing_answers,
            'answers_deferred': answers_deferred,
            'answers_status': answers_status,
            'scanned_count': scanned_count,
            'open_exceptions': open_exceptions,
            'regrades': regrades,
            'open_batches': open_batches,
            'unpaired_pages': unpaired_pages,
            'active_objective_reprocess': active_objective_reprocess,
            'ready_to_publish': ready_to_publish,
            'marking_status': marking_status,
            'marking_done': marking_done,
            'marking_total': marking_total,
            'marking_percent': marking_percent,
            'result_status': result_status,
        }

        scope_label = ' · '.join(v for v in (subject_name, grade_name, c_name) if v)
        base_todo = {
            'subject_id': subj.get('id', ''),
            'subject_name': subject_name,
            'grade_id': g.get('grade_id') or '',
            'grade_name': grade_name,
            'group_id': gid,
            'card_name': c_name,
        }
        if template_status != 'published':
            todos.append({
                **base_todo,
                'key': f'{gid}:template',
                'severity': 'high',
                'category': 'template',
                'title': f"{scope_label} {'草稿待发布' if template_status == 'draft' else '未发布题卡'}",
                'detail': '已有草稿，审查后即可发布' if template_status == 'draft' else '尚未创建或发布题卡版式',
                'section': 'template',
                'action_label': '去制版',
            })
        if open_exceptions > 0:
            todos.append({
                **base_todo,
                'key': f'{gid}:exceptions',
                'severity': 'high',
                'category': 'exceptions',
                'title': f"{scope_label} 有 {open_exceptions} 份异常卷待处理",
                'detail': '需先处理扫描或识读异常，避免影响成绩发布',
                'section': 'exceptions',
                'action_label': '处理异常',
            })
        if not is_statistics and missing_answers > 0:
            todos.append({
                **base_todo,
                'key': f'{gid}:answers',
                'severity': 'medium',
                'category': 'answers',
                'title': f"{scope_label} 待设 {missing_answers} 题答案",
                'detail': '已设暂不设置，可随时补设答案' if answers_deferred else f'共 {objective_total} 道客观题，尚有 {missing_answers} 题未设答案',
                'section': 'answers',
                'action_label': '设答案',
            })
        if not is_statistics and marking_status == 'in_progress':
            todos.append({
                **base_todo,
                'key': f'{gid}:marking',
                'severity': 'medium',
                'category': 'marking',
                'title': f"{scope_label} 阅卷中（{marking_percent}%）",
                'detail': f'已完成 {marking_done}/{marking_total} 题次主观题评分',
                'section': 'marking',
                'action_label': '查看阅卷',
            })
        if not is_statistics and regrades > 0:
            todos.append({
                **base_todo,
                'key': f'{gid}:regrades',
                'severity': 'high',
                'category': 'marking',
                'title': f"{scope_label} 有 {regrades} 项重阅任务未完成",
                'detail': '重阅任务完成后方可发布正式成绩',
                'section': 'marking',
                'action_label': '查看阅卷',
            })
        if unpaired_pages > 0:
            todos.append({
                **base_todo,
                'key': f'{gid}:batches',
                'severity': 'high',
                'category': 'exceptions',
                'title': f"{scope_label} 存在 {unpaired_pages} 页未入库扫描页",
                'detail': '尚有已上传但未入库的扫描页，请在异常审查中核对准考证号并入库，或清理无效页',
                'section': 'exceptions',
                'action_label': '核对入库',
            })
        if active_objective_reprocess:
            todos.append({
                **base_todo,
                'key': f'{gid}:reprocess',
                'severity': 'medium',
                'category': 'answers',
                'title': f"{scope_label} 正在重识别客观题",
                'detail': '请等待客观题重识别任务完成后再发布成绩',
                'section': 'results',
                'action_label': '查看进度',
            })
        if ready_to_publish:
            todos.append({
                **base_todo,
                'key': f'{gid}:scores',
                'severity': 'low',
                'category': 'scores',
                'title': f"{scope_label} 已完成阅卷，可发布成绩",
                'detail': f'已扫 {scanned_count} 份，全部无异常且答案完整',
                'section': 'results',
                'action_label': '发布成绩',
            })

    severity_rank = {'high': 0, 'medium': 1, 'low': 2}
    todos.sort(key=lambda t: (severity_rank.get(t['severity'], 9), t['subject_name'], t['grade_name'], t['card_name']))
    return {'project_id': identifier, 'summary': summary, 'cards': cards, 'todos': todos}


@router.get('/projects/{identifier}/status-overview')
def project_status_overview(identifier: str, current=Depends(grade_admin)):
    def _compute():
        with connect() as db:
            db.execute('BEGIN')
            return compute_project_status_overview(db, identifier)

    role_scope = 'admin' if current['role'] == 'admin' else f"{current['id']}:{current['role']}"
    return cached_json(
        'project-status-overview',
        f"{identifier}:{role_scope}",
        WORKFLOW_CACHE_DOMAINS,
        60,
        _compute,
        min_fresh_seconds=5,
    )


@router.get('/groups/{identifier}/workflow')
def workflow(identifier:str,current=Depends(grade_admin)):
    domains=WORKFLOW_CACHE_DOMAINS

    def _compute():
        with connect() as db:
            db.execute('BEGIN')
            group=require(db,identifier,'groups')
            if group.get('statistics_group'):
                batches=find(db,'scan-batches',group_id=identifier)
                progress=batches_progress(db,batches)
                return {'group_id':identifier,'batches':[{**batch,**progress[batch['id']]} for batch in batches]}
            return overview(db,group,current)

    role_scope = 'admin' if current['role'] == 'admin' else f"{current['id']}:{current['role']}"
    return cached_json('group-workflow', f"{identifier}:{role_scope}", domains, 120, _compute)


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
        if any(not p.get('excluded') and not p.get('superseded') for p in find(db,'pages',batch_id=identifier)):raise HTTPException(409,'有采集页面的批次请确认配对并入库')
        if body.get('confirm') is not True:raise HTTPException(422,'请确认该批次无需接收页面')
        batch.update(status='paired',completed_empty=True,completed_at=time.time())
        return put(db,'scan-batches',batch,current['id'])


@router.post('/scan-batches/{identifier}/discard-unadmitted')
def discard_unadmitted_batch(identifier:str,body:dict,current=Depends(admin)):
    """Safely exclude all unadmitted pages of an unfinished scan batch and close it for rescanning."""
    if body.get('confirm') is not True:
        raise HTTPException(422,'请确认放弃该未入库批次并重扫')
    reason = str(body.get('reason') or '').strip()[:300] or '管理员放弃未入库批次，原图保留以便重扫'
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        batch = require(db, identifier, 'scan-batches')
        if require(db, batch['group_id'], 'groups').get('frozen'):
            raise HTTPException(409, RESULTS_REVIEW_GUIDE)
        if batch.get('status') == 'paired':
            raise HTTPException(409, '该批次已完成入库，无法放弃')
        pages = find(db, 'pages', batch_id=identifier)
        admitted_ids = batch_admitted_pages(db, batch)
        if any(not p.get('excluded') and not p.get('superseded') and (p['id'] in admitted_ids or p.get('linked_submission_id')) for p in pages):
            raise HTTPException(409, '该批次包含已入库答卷，请到「纠正与补扫」单独处理未入库页面')
        excluded_count = 0
        for p in pages:
            if p.get('excluded') or p.get('superseded'):
                continue
            p['excluded'] = True
            p['exclusion_reason'] = reason
            put(db, 'pages', p, current['id'])
            excluded_count += 1
        for exc in find(db, 'exceptions', batch_id=identifier, status='open'):
            if exc.get('kind') == 'excellent':
                continue
            exc['status'] = 'resolved'
            exc['resolution'] = reason
            exc['resolved_at'] = time.time()
            put(db, 'exceptions', exc, current['id'])
        batch.update(status='paired', completed_empty=True, discarded_unadmitted=True, completed_at=time.time())
        saved = put(db, 'scan-batches', batch, current['id'], audit_action='scan-batch.discard-unadmitted',
                    audit_details={'excluded_pages': excluded_count, 'reason': reason})
        return {**saved, 'excluded_pages': excluded_count}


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
        from .osd import build_osd_geometry
        items=[];template_cache={}
        for row in matches:
            sub=json.loads(row['body']);pages=[]
            if not purged:
                for pid in sub['pages']:
                    image=get(db,pid,'pages')
                    if image:
                        pages.append({
                            'id':pid,'side':image.get('side'),'image_url':f'/api/v1/pages/{pid}/image',
                            'recognition_osd':image.get('recognition_osd'),
                            'selections':image.get('selections') or {},
                        })
            template_id=sub.get('template_id')
            if template_id and template_id not in template_cache:
                template_cache[template_id]=get(db,template_id,'templates')
            tpl=template_cache.get(template_id)
            sides=max((tpl or {}).get('sides',1) or 1,2 if any(p['side']=='back' for p in pages) else 1)
            items.append({'id':row['id'],'name':row['name'],'student_id':sub.get('student_id'),'sides':sides,
                          'candidate_number':sub['candidate_number'],**{key:row[key] for key in ('subject','subject_id','card','group_id','grade','grade_id','class_id','class_name')},'pages':pages,
                          'osd_geometry':build_osd_geometry(tpl),
                          'image_status':row['image_status']})
        return {'items':items,'total':total,'page':page,'options':{name:sorted(values.values(),key=lambda row:(row['name'] or '',row['id'])) for name,values in options.items()},
                'sort_by':sort_by,'sort_order':sort_order,'scope':{'project_id':identifier,'group_id':group_id,'scans_purged':purged}}
