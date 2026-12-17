import io
import hashlib
import json
import time
from pathlib import Path
from string import ascii_uppercase
from uuid import uuid4
from fastapi import APIRouter,Depends,HTTPException,File,UploadFile
from fastapi.responses import FileResponse
from PIL import Image
from .lifecycle import RESULTS_REVIEW_GUIDE
from .candidate_numbers import resolve_scanned_students, valid_scan_number
from .school import enroll_students_in_group
from .statistics_sheet import uses_absence_mark, uses_candidate_number
from . import db as database
from .db import connect,objects,put,find,get
from .dependencies import admin,user,require,operation_note,grade_admin,system_admin,scan_admin
from .answer_slices import answer_source, sync as sync_answer_slices

router=APIRouter(prefix='/api/v1')


@router.get('/submissions/{identifier}/objective')
def objective_answers(identifier:str,current=Depends(grade_admin)):
    with connect() as db:
        submission=require(db,identifier,'submissions');template=require(db,submission['template_id'],'templates')
        pages=[require(db,p,'pages') for p in submission['pages']]
        output=[]
        for q in template['questions']:
            if q['type']=='subjective':continue
            original=sorted({a for p in pages for a in p.get('selections',{}).get(q['id'],[])})
            output.append({'id':q['id'],'number':q['number'],'options':q.get('options',4),'original':original,'selected':submission.get('objective_overrides',{}).get(q['id'],original)})
        return output


@router.put('/submissions/{identifier}/objective')
def correct_objective(identifier:str,body:dict,current=Depends(system_admin)):
    note = operation_note(body)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        submission=require(db,identifier,'submissions');group=require(db,submission['group_id'],'groups')
        if group.get('frozen'):raise HTTPException(409,RESULTS_REVIEW_GUIDE)
        if submission['status']=='absent':raise HTTPException(409,'缺考答卷不能修改选项')
        template=require(db,submission['template_id'],'templates')
        questions={q['id']:q for q in template['questions'] if q['type']!='subjective'}
        changes=body.get('selections')
        if not isinstance(changes,dict) or not changes:raise HTTPException(422,'请提供需更正的客观题选项')
        alphabet=ascii_uppercase if template.get('statistics_mode') else 'ABCDEFG'
        for qid,answers in changes.items():
            if qid not in questions or not isinstance(answers,list) or any(not isinstance(a,str) or a not in alphabet[:questions[qid].get('options',4)] or len(a)!=1 for a in answers):raise HTTPException(422,'题目或选项无效')
        submission.setdefault('objective_overrides',{}).update({k:sorted(set(v)) for k,v in changes.items()})
        submission['objective_correction_reason']=note
        from .anomalies import check_submission
        check_submission(db,submission,current['id'])
        return sync_answer_slices(db,put(db,'submissions',submission,current['id']),template,current['id'])


def invalidate(db,submission,question_ids,actor):
    from .review_pools import expand_pool_question_ids
    question_ids = expand_pool_question_ids(db, submission.get('template_id'), question_ids)
    if overrides := submission.get('subjective_overrides'):
        submission['subjective_overrides'] = {qid: amount for qid, amount in overrides.items() if qid not in question_ids}
    for question_id in question_ids:
        db.execute('DELETE FROM review_results WHERE submission_id=? AND question_id=?',(submission['id'],question_id))
        db.execute('DELETE FROM review_allocations WHERE submission_id=? AND question_id=? AND round=3',(submission['id'],question_id))
        db.execute('DELETE FROM allocation_state WHERE question_id=?',(question_id,))
    affected_tasks = set()
    for task in find(db,'tasks',submission_id=submission['id']):
        if task['question_id'] not in question_ids:
            continue
        affected_tasks.add(task['id'])
        if task['status']!='invalidated' and (task['status']!='expired' or task.get('exception_assignment')):
            db.execute('DELETE FROM regrade_queue WHERE task_id=?',(task['id'],))
            task.update(status='invalidated',invalidated_at=time.time())
            put(db,'tasks',task,actor)
    if affected_tasks:
        # Older reports can be linked only by task ID. An open one would also
        # keep the original teacher from claiming the corrected answer.
        reports = db.execute("""SELECT body FROM objects WHERE kind='exceptions' AND deleted=0
            AND json_extract(body,'$.task_id')=ANY(?::text[]) AND json_extract(body,'$.kind')='exception'
            AND json_extract(body,'$.status')='open'""", (list(affected_tasks),)).fetchall()
        for row in reports:
            put(db, 'exceptions', {**json.loads(row[0]), 'status': 'resolved', 'resolved_at': time.time(),
                                   'resolution': '作答已更正，原阅卷任务已失效'}, actor)


@router.get('/submissions')
def submissions(group_id:str,current=Depends(admin)):
    with connect() as db:
        require(db,group_id,'groups')
        rows = find(db,'submissions',group_id=group_id)
        from .scanner_pipeline import submission_mark_stats
        stats = submission_mark_stats(db, rows)
        return [{**row, 'mark_count': stats.get(row['id'], 0), 'has_marks': stats.get(row['id'], 0) > 0} for row in rows]


@router.put('/pages/{identifier}')
def correct_page(identifier:str,body:dict,current=Depends(scan_admin)):
    note = operation_note(body)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        page=require(db,identifier,'pages'); batch=require(db,page['batch_id'],'scan-batches')
        template=require(db,batch['template_id'],'templates')
        anonymous=not uses_candidate_number(template)
        attendance=uses_absence_mark(template)
        if anonymous and 'candidate_number' in body:
            raise HTTPException(422,'请核对统计答卷的选项或页面顺序')
        from .lifecycle import writable
        writable(db,'pages',page)
        group = require(db,batch['group_id'],'groups')
        is_admitted_exam = bool(page.get('linked_submission_id'))
        is_admitted_stat = anonymous and any(identifier in row.get('pages',[]) for row in find(db,'statistics-responses',batch_id=batch['id']))
        if 'review_snapshot' in body and (is_admitted_exam or batch['status'] == 'paired') and not is_admitted_stat:
            if group.get('frozen') or page.get('excluded') or page.get('superseded'):
                raise HTTPException(409, RESULTS_REVIEW_GUIDE if group.get('frozen') else '该页面当前无法在扫描台更正')
            sub_id = page.get('linked_submission_id')
            submission = get(db, sub_id, 'submissions') if sub_id else None
            if not submission:
                raise HTTPException(409, '已入库答卷记录不存在或已删除，请刷新后核对')
            from .scanner_reviews import validated_changes
            effective_selections = {**(page.get('selections') or {}), **(submission.get('objective_overrides') or {})}
            snapshot = {
                'candidate_number': (submission.get('candidate_number') or page.get('candidate_number')) or None,
                'absent_mark': (submission.get('status') == 'absent') if attendance else page.get('absent_mark'),
                'selections': effective_selections,
            }
            page_snapshot = {
                'candidate_number': page.get('candidate_number') or None,
                'absent_mark': page.get('absent_mark'),
                'selections': page.get('selections') or {},
            }
            if body['review_snapshot'] not in (snapshot, page_snapshot):
                raise HTTPException(409, '识读结果已更新，请刷新后重新核对')
            changes = validated_changes(template, page['side'], {'changes': {k: body[k] for k in ('selections', 'candidate_number', 'absent_mark') if k in body}})
            if 'candidate_number' in changes:
                candidate = changes['candidate_number']
                student = resolve_scanned_students(db, group, [candidate], missing_status=422)[candidate]
                subject_id = group.get('subject_id')
                subject_group_ids = {g['id'] for g in find(db, 'groups', subject_id=subject_id)} if subject_id else {group['id']}
                for other_gid in subject_group_ids:
                    for other_sub in find(db, 'submissions', group_id=other_gid):
                        if other_sub['id'] != submission['id'] and (
                            other_sub.get('candidate_number') == candidate
                            or other_sub.get('student_id') == student['id']
                        ):
                            raise HTTPException(409, f'同科目已有考生 {student.get("name") or candidate}（{candidate}）的已入库答卷，请核对后再修改')
                enroll_students_in_group(db, group, [student], current['id'])
                from .school import student_view
                snapshot_student = student_view(db, student)
                page['candidate_number'] = candidate
                submission['candidate_number'] = candidate
                submission['student_id'] = student['id']
                submission['student_name'] = student['name']
                submission['student_snapshot'] = snapshot_student
            if 'selections' in changes:
                merged_sel = {**(page.get('selections') or {}), **{k: sorted(set(v)) for k, v in changes['selections'].items()}}
                page['selections'] = merged_sel
                submission.setdefault('objective_overrides', {}).update({k: sorted(set(v)) for k, v in changes['selections'].items()})
                submission['objective_correction_reason'] = note
            if attendance and 'absent_mark' in changes:
                want_absent = bool(changes['absent_mark'])
                if want_absent and submission.get('status') != 'absent':
                    from .scanner_pipeline import submission_mark_stats
                    if submission_mark_stats(db, [submission]).get(submission['id'], 0) > 0:
                        raise HTTPException(409, '该答卷已有教师主观题评分，请在管理后台处理缺考变更')
                    invalidate(db, submission, [q['id'] for q in template['questions'] if q['type'] == 'subjective'], current['id'])
                    submission['status'] = 'absent'
                elif not want_absent and submission.get('status') == 'absent':
                    submission['status'] = 'pending'
                page['absent_mark'] = want_absent
                page['absent_mark_corrected'] = True
            page['correction_reason'] = note
            from .anomalies import check_submission
            check_submission(db, submission, current['id'])
            sync_answer_slices(db, put(db, 'submissions', submission, current['id']), template, current['id'])
            db.execute(
                'INSERT INTO audit(id,actor,action,object_id,body) VALUES(?,?,?,?,?)',
                (str(uuid4()), current['id'], 'scanner_edit_admitted_page', identifier,
                 json.dumps({'batch_id': batch['id'], 'group_id': group['id'], 'submission_id': submission['id'],
                             'changes': changes, 'reason': note}, ensure_ascii=False)),
            )
            return put(db, 'pages', page, current['id'])
        if (batch['status']=='paired' or is_admitted_exam or is_admitted_stat):
            raise HTTPException(409,'已入库答卷请走成绩复核')
        if 'review_snapshot' in body:
            from .scanner_reviews import validated_changes
            if (body.get('batch_id') != batch['id'] or body.get('group_id') != batch['group_id'] or page.get('excluded')
                    or page.get('status') in ('quarantined','received') or group.get('frozen')):
                raise HTTPException(409,'该页面当前无法在扫描台更正')
            snapshot = {'candidate_number': page.get('candidate_number') or None, 'absent_mark': page.get('absent_mark'),
                        'selections': page.get('selections') or {}}
            if body['review_snapshot'] != snapshot:
                raise HTTPException(409,'识读结果已更新，请刷新后重新核对')
            changes = validated_changes(template, page['side'], {'changes': {k:body[k] for k in ('selections','candidate_number','absent_mark') if k in body}})
            body = changes
        elif current['role'] != 'admin':
            raise HTTPException(403,'需要管理员权限')
        if 'excluded' in body: page['excluded']=bool(body['excluded'])
        if 'sequence' in body:
            number=body['sequence']
            if not isinstance(number,int) or number<1: raise HTTPException(422,'序号无效')
            if any(p['id']!=identifier and p['side']==page['side'] and not p.get('excluded') and p['sequence']==number for p in find(db,'pages',batch_id=page['batch_id'])): raise HTTPException(409,'序号已被占用，请先排除待替换页')
            page['sequence']=number
        if 'candidate_number' in body:
            candidate=body['candidate_number']
            if not valid_scan_number(candidate, template):
                raise HTTPException(422,'请填写符合题卡位数的数字准考证号')
            group = require(db,batch['group_id'],'groups')
            student = resolve_scanned_students(db, group, [candidate], missing_status=422)[candidate]
            if page['side'] == 'front' and not page.get('excluded'):
                enroll_students_in_group(db, group, [student], current['id'])
            page['candidate_number']=candidate
        if 'selections' in body:
            by_id={q['id']:q for q in template['questions'] if q['type']!='subjective'
                   and any(r['page']==(1 if page['side']=='front' else 2) for r in q.get('regions',[]))}
            selections=body['selections']
            if not isinstance(selections,dict): raise HTTPException(422,'选项数据无效')
            for qid,answers in selections.items():
                letters=(ascii_uppercase if anonymous or template.get('statistics_mode') else 'ABCDEFG')[:by_id.get(qid,{}).get('options',4)]
                if qid not in by_id or not isinstance(answers,list) or any(not isinstance(value,str) or len(value)!=1 or value not in letters for value in answers): raise HTTPException(422,'选项超出题目范围')
                selections[qid]=sorted(set(answers))
            page['selections']={**page.get('selections',{}),**selections}
        if not attendance and body.get('absent_mark') is True:
            raise HTTPException(422,'统计题卡按实扫答卷入库')
        if attendance and 'absent_mark' in body:
            if page['side']!='front' or type(body['absent_mark']) is not bool:raise HTTPException(422,'缺考标记只用于正面，值需为布尔值')
            page['absent_mark']=body['absent_mark'];page['absent_mark_corrected']=True
        pending=page.get('external_mark_review')
        if pending and not page.get('excluded'):
            if not set(pending['questions']) <= set(body.get('selections',{})) or attendance and pending['absent'] and 'absent_mark' not in body:
                raise HTTPException(422,'请确认所有待核对的填涂结果')
            page.pop('external_mark_review')
            page['status']='recognized'
            for issue in find(db,'exceptions',page_id=identifier):
                if issue['kind']=='recognition' and issue['status']=='open':
                    issue.update(status='resolved',resolution=note,resolved_at=time.time())
                    put(db,'exceptions',issue,current['id'])
        elif page.get('dual_recognition') == 'mismatch' and not page.get('excluded'):
            page['dual_recognition'] = 'reviewed'
            page.pop('exception_reason', None)
            page['status'] = 'recognized'
            for issue in find(db, 'exceptions', page_id=identifier):
                if issue['kind'] == 'recognition' and issue['status'] == 'open':
                    issue.update(status='resolved', resolution=note or '人工核对确认', resolved_at=time.time())
                    put(db, 'exceptions', issue, current['id'])
        if page.get('excluded'):
            for issue in find(db, 'exceptions', page_id=identifier):
                if issue.get('status') == 'open' and issue.get('kind') != 'excellent':
                    issue.update(status='resolved', resolution=note or '页面已排除', resolved_at=time.time())
                    put(db, 'exceptions', issue, current['id'])
        elif body.get('resolve_exceptions') is True:
            if page.get('status') in ('needs_review', 'quarantined'):
                page['status'] = 'recognized'
            page.pop('exception_reason', None)
            for issue in find(db, 'exceptions', page_id=identifier):
                if issue.get('status') == 'open' and issue.get('kind') in ('scan_quality', 'recognition', 'wrong_paper'):
                    issue.update(status='resolved', resolution=note or '网页端人工核对修正', resolved_at=time.time())
                    put(db, 'exceptions', issue, current['id'])
            # Companion back/front page uploaded together via pending_review without its own defects
            for sibling in find(db, 'pages', batch_id=batch['id']):
                if (
                    sibling['id'] != identifier
                    and not sibling.get('excluded')
                    and not sibling.get('superseded')
                    and sibling.get('sequence') == page.get('sequence')
                    and sibling.get('status') == 'recognized'
                    and not ((sibling.get('scanner_quality') or {}).get('issues'))
                ):
                    for sib_issue in find(db, 'exceptions', page_id=sibling['id']):
                        if (
                            sib_issue.get('status') == 'open'
                            and sib_issue.get('kind') == 'scan_quality'
                            and sib_issue.get('source') == 'scanner'
                        ):
                            sib_issue.update(status='resolved', resolution=note or '同卷正面已核对修正，伴随面同步放行', resolved_at=time.time())
                            put(db, 'exceptions', sib_issue, current['id'])
        page['correction_reason']=note
        from .anomalies import check_candidate
        check_candidate(db,page,current['id'])
        saved = put(db,'pages',page,current['id'])
        if batch.get('status') == 'frozen':
            remaining_open = [
                e for e in find(db, 'exceptions', batch_id=batch['id'], status='open')
                if e.get('kind') != 'excellent'
            ]
            if not remaining_open:
                batch['status'] = 'front'
                put(db, 'scan-batches', batch, current['id'])
        remaining_active = [
            p for p in find(db, 'pages', batch_id=batch['id'])
            if not p.get('excluded') and not p.get('superseded') and not p.get('linked_submission_id')
        ]
        if page.get('excluded') and not remaining_active and batch.get('status') != 'paired':
            batch['status'] = 'paired'
            put(db, 'scan-batches', batch, current['id'])
        should_auto_pair = (
            not saved.get('excluded')
            and not saved.get('linked_submission_id')
            and saved.get('status') == 'recognized'
            and batch.get('status') != 'paired'
        )
        batch_id = batch['id']
        overwrite_flag = bool(body.get('overwrite_existing') is True)
    if should_auto_pair:
        from .main import pair as pair_batch
        try:
            pair_batch(batch_id, {'overwrite_existing': overwrite_flag}, current)
            saved = {**saved, 'auto_paired': True}
        except HTTPException as err:
            saved = {**saved, 'auto_paired': False, 'auto_pair_error': err.detail}
    return saved


@router.post('/groups/{identifier}/submissions/batch-delete')
def batch_delete_submissions(identifier: str, body: dict, current=Depends(admin)):
    """Batch soft-delete admitted submissions before subjective grading so sheets can be re-scanned."""
    note = operation_note(body, limit=500)
    delete_all = bool(body.get('delete_all') is True)
    raw_ids = body.get('submission_ids')
    if not delete_all:
        if not isinstance(raw_ids, list) or not 1 <= len(raw_ids) <= 2000 or any(not isinstance(v, str) or not v.strip() for v in raw_ids):
            raise HTTPException(422, '请选择需要删除的已入库答卷')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        group = require(db, identifier, 'groups')
        if group.get('frozen'):
            raise HTTPException(409, RESULTS_REVIEW_GUIDE)
        all_subs = find(db, 'submissions', group_id=group['id'])
        if delete_all:
            targets = all_subs
        else:
            wanted = set(raw_ids)
            by_id = {s['id']: s for s in all_subs}
            missing = [sid for sid in raw_ids if sid not in by_id]
            if missing:
                raise HTTPException(404, '部分所选答卷不存在或不属于当前题卡')
            targets = [by_id[sid] for sid in dict.fromkeys(raw_ids)]
        if not targets:
            return {'deleted_count': 0, 'deleted_ids': [], 'candidate_numbers': []}
        from .scanner_pipeline import submission_mark_stats
        mark_stats = submission_mark_stats(db, targets)
        scored = [s for s in targets if mark_stats.get(s['id'], 0) > 0]
        if scored:
            sample = '、'.join(str(s.get('candidate_number') or s['id'][:8]) for s in scored[:5])
            raise HTTPException(409, f'以下答卷已发生主观题批阅，不可删除：{sample}')

        now_ts = time.time()
        deleted_ids = []
        deleted_candidates = []
        target_ids = [s['id'] for s in targets]
        page_ids = []
        for sub in targets:
            deleted_ids.append(sub['id'])
            if sub.get('candidate_number'):
                deleted_candidates.append(sub['candidate_number'])
            page_ids.extend(sub.get('pages') or [])
            db.execute('DELETE FROM review_allocations WHERE submission_id=?', (sub['id'],))
            for task in find(db, 'tasks', submission_id=sub['id']):
                db.execute('DELETE FROM regrade_queue WHERE task_id=?', (task['id'],))
                db.execute("UPDATE objects SET deleted=1 WHERE id=? AND kind='tasks'", (task['id'],))
            for sl in find(db, 'answer-slices', submission_id=sub['id']):
                db.execute("UPDATE objects SET deleted=1 WHERE id=? AND kind='answer-slices'", (sl['id'],))
            for exc in find(db, 'exceptions', submission_id=sub['id']):
                if exc.get('status') == 'open':
                    exc.update(status='resolved', resolution=note or '答卷已删除重扫', resolved_at=now_ts)
                    put(db, 'exceptions', exc, current['id'])
            db.execute("UPDATE objects SET deleted=1 WHERE id=? AND kind='submissions'", (sub['id'],))

        for pid in dict.fromkeys(page_ids):
            page = get(db, pid, 'pages')
            if page:
                page.pop('linked_submission_id', None)
                page.update(excluded=True, superseded=True, exclusion_reason=note or '管理端删除已入库答卷重扫', deleted_for_rescan_at=now_ts)
                put(db, 'pages', page, current['id'])
        db.execute(
            'INSERT INTO audit(id,actor,action,object_id,body) VALUES(?,?,?,?,?)',
            (str(uuid4()), current['id'], 'batch_delete_submissions', group['id'],
             json.dumps({'group_id': group['id'], 'deleted_count': len(deleted_ids), 'deleted_ids': deleted_ids,
                         'candidate_numbers': deleted_candidates, 'reason': note}, ensure_ascii=False)),
        )
        return {'deleted_count': len(deleted_ids), 'deleted_ids': deleted_ids, 'candidate_numbers': deleted_candidates}


@router.post('/scanner/groups/{identifier}/submissions/delete')
def scanner_delete_submissions(identifier: str, body: dict, current=Depends(scan_admin)):
    """Allow an authorized scanner station to delete unmarked admitted submissions in an unfrozen group for re-scanning."""
    return batch_delete_submissions(identifier, body, current)


@router.post('/scan-batches/{identifier}/resume')
def resume_batch(identifier:str,body:dict,current=Depends(admin)):
    note = operation_note(body)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        batch=require(db,identifier,'scan-batches')
        if batch['status']=='paired': raise HTTPException(409,'已配对批次不能继续采集')
        if require(db,batch['group_id'],'groups').get('frozen'):raise HTTPException(409,RESULTS_REVIEW_GUIDE)
        if any(e.get('source')=='scanner' and e.get('status')=='open' for e in find(db,'exceptions',batch_id=identifier)):raise HTTPException(409,'请先核查扫描端报告的页面质量异常')
        if any(p['status']=='quarantined' and not p.get('excluded') for p in find(db,'pages',batch_id=identifier)): raise HTTPException(409,'请先排除混入的其他考卷页面')
        batch.update(status='front',resume_reason=note)
        return put(db,'scan-batches',batch,current['id'])


@router.post('/groups/{identifier}/reopen')
def reopen(identifier:str,body:dict,current=Depends(system_admin)):
    note = operation_note(body)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        group=require(db,identifier,'groups')
        if body.get('scan_only') is True and group.get('frozen'):
            raise HTTPException(409,RESULTS_REVIEW_GUIDE)
        if 'expected_published_at' in body and (not group.get('frozen') or body['expected_published_at']!=group.get('published_at')):
            raise HTTPException(409,'成绩发布状态已变化，请关闭复核窗口并刷新后确认。')
        subject=database.get(db,group.get('subject_id'),'subjects')
        project=database.get(db,(subject or {}).get('project_id'),'projects')
        if (project or {}).get('storage_operation',{}).get('until',0)>time.time():raise HTTPException(409,'项目正在处理扫描文件，请完成后再复核')
        group.pop('scan_close',None)
        group.update(frozen=False,reopen_reason=note,reopened_at=time.time())
        return put(db,'groups',group,current['id'])


def enroll_replacement_student(db, group, submission, template, actor):
    if not uses_candidate_number(template):
        return
    number = submission['candidate_number']
    student = resolve_scanned_students(db, group, [number], missing_status=422)[number]
    if student['id'] != submission['student_id']:
        raise HTTPException(409, '考号对应的学生与原答卷不一致，请核对学生资料')
    enroll_students_in_group(db, group, [student], actor)


def _page_matches_submission_number(db, submission, page_number):
    if page_number == submission.get('candidate_number'):
        return True
    if not page_number:
        return False
    student = get(db, submission.get('student_id'), 'students')
    if not student:
        return False
    from .candidate_numbers import all_numbers
    return page_number in all_numbers(student)


@router.post('/submissions/{identifier}/replace-page')
def replace_page(identifier:str,body:dict,current=Depends(admin)):
    note = operation_note(body)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        submission=require(db,identifier,'submissions'); group=require(db,submission['group_id'],'groups')
        if group.get('frozen'): raise HTTPException(409,RESULTS_REVIEW_GUIDE)
        try: index=int(body['page'])-1
        except (KeyError,ValueError,TypeError): raise HTTPException(422,'页码无效')
        if not 0<=index<len(submission['pages']): raise HTTPException(422,'页码超出范围')
        page=require(db,body.get('page_id'),'pages'); batch=require(db,page['batch_id'],'scan-batches')
        if batch['template_id']!=submission['template_id'] or page['status']!='recognized' or page.get('excluded') or page['side']!=('front' if index==0 else 'back'): raise HTTPException(409,'替换页与答卷版式或面不一致')
        if index==0 and not _page_matches_submission_number(db, submission, page.get('candidate_number')): raise HTTPException(409,'替换页考号不符')
        if any(page['id'] in s['pages'] for s in objects(db,'submissions')): raise HTTPException(409,'替换页面已被其他答卷使用')
        template=require(db,submission['template_id'],'templates')
        if index == 0:
            enroll_replacement_student(db, group, submission, template, current['id'])
        affected = {q['id'] for q in template['questions']
                    if any(int(r['page']) == index + 1 for r in answer_source(submission, q)[1])}
        invalidate(db,submission,affected,current['id'])
        old_overrides = dict(submission.get('objective_overrides') or {})
        cleared_overrides = {qid: old_overrides.pop(qid) for qid in list(old_overrides) if qid in affected}
        if cleared_overrides:
            submission['objective_overrides'] = old_overrides
        submission.setdefault('page_history',[]).append({'page':index+1,'old_page_id':submission['pages'][index],'new_page_id':page['id'],'reason':note,'at':time.time(),**({'cleared_overrides':cleared_overrides} if cleared_overrides else {})})
        submission['pages'][index]=page['id']
        if index == 0 or submission.get('status') != 'absent':
            submission['status'] = 'absent' if (index == 0 and uses_absence_mark(template) and page.get('absent_mark')) else 'ready'
            if index == 0:
                submission['attendance_source'] = 'scan_mark' if submission['status'] == 'absent' else 'scan'
        from .room_tags import from_pages
        submission['room_tags']=from_pages(db,submission['pages'])
        page['linked_submission_id']=identifier;put(db,'pages',page,current['id'])
        from .anomalies import check_submission
        check_submission(db,submission,current['id'])
        return sync_answer_slices(db,put(db,'submissions',submission,current['id']),template,current['id'])


@router.post('/groups/{identifier}/absent')
def mark_absent(identifier:str,body:dict,current=Depends(admin)):
    with connect() as db:
        group=require(db,identifier,'groups')
        if group.get('frozen'): raise HTTPException(409,RESULTS_REVIEW_GUIDE)
        template=require(db,group.get('template_id'),'templates')
        if not uses_absence_mark(template):
            raise HTTPException(422,'统计题卡按实扫答卷入库')
        student=require(db,body.get('student_id'),'students')
        if any(s['group_id']==identifier and s['student_id']==student['id'] for s in objects(db,'submissions')): raise HTTPException(409,'该考生已有答卷记录')
        raise HTTPException(409,'未扫描学生保留未扫描状态，请扫描已填涂缺考标记的题卡')


@router.post('/submissions/{identifier}/attach-pages')
def attach_pages(identifier:str,body:dict,current=Depends(admin)):
    note = operation_note(body)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        submission=require(db,identifier,'submissions');group=require(db,submission['group_id'],'groups')
        if group.get('frozen'):raise HTTPException(409,RESULTS_REVIEW_GUIDE)
        if submission['status']!='absent':raise HTTPException(409,'整卷补齐用于更正缺考记录；已有实考请使用补扫替换')
        template=require(db,submission['template_id'],'templates');ids=body.get('page_ids')
        if not isinstance(ids,list) or any(not isinstance(i,str) for i in ids) or len(ids)!=template['sides'] or len(set(ids))!=len(ids):raise HTTPException(422,'请按正面、背面顺序选齐整卷')
        used={p for s in objects(db,'submissions') if s['id']!=identifier for p in s['pages']}
        for index,pid in enumerate(ids):
            page=require(db,pid,'pages');batch=require(db,page['batch_id'],'scan-batches')
            if pid in used or batch['template_id']!=template['id'] or page['status']!='recognized' or page.get('excluded') or page['side']!=('front' if index==0 else 'back'):raise HTTPException(409,'补齐页面的题卡、面、状态或归属不符')
            if index==0 and not _page_matches_submission_number(db, submission, page.get('candidate_number')):raise HTTPException(409,'补齐页面考号不符')
            page['linked_submission_id']=identifier;put(db,'pages',page,current['id'])
        enroll_replacement_student(db, group, submission, template, current['id'])
        invalidate(db,submission,{q['id'] for q in template['questions']},current['id'])
        submission.setdefault('page_history',[]).append({'old_pages':submission['pages'],'new_pages':ids,'reason':note,'at':time.time()})
        from .room_tags import from_pages
        submission.update(room_tags=from_pages(db,ids),pages=ids,status='ready',attendance_source='manual',attendance_reason=note)
        from .anomalies import check_submission
        check_submission(db,submission,current['id'])
        return sync_answer_slices(db,put(db,'submissions',submission,current['id']),template,current['id'])


@router.put('/submissions/{identifier}/candidate-number')
def update_submission_candidate_number(identifier: str, body: dict, current=Depends(admin)):
    note = operation_note(body)
    raw = body.get('candidate_number')
    candidate = raw.strip() if isinstance(raw, str) else ''
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        submission = require(db, identifier, 'submissions')
        group = require(db, submission['group_id'], 'groups')
        if group.get('frozen'):
            raise HTTPException(409, RESULTS_REVIEW_GUIDE)
        template = require(db, submission['template_id'], 'templates')
        if not uses_candidate_number(template):
            raise HTTPException(422, '统计题卡不绑定考生准考证号')
        if not valid_scan_number(candidate, template):
            raise HTTPException(422, f'请填写 {template.get("candidate_length", 8)} 位数字准考证号')
        student = resolve_scanned_students(db, group, [candidate], missing_status=422)[candidate]
        old_candidate = submission.get('candidate_number') or ''
        old_student_id = submission.get('student_id') or ''
        old_student = submission.get('student_snapshot') or get(db, old_student_id, 'students') or {}
        if ('expected_candidate_number' in body and body['expected_candidate_number'] != old_candidate
                or 'expected_student_id' in body and body['expected_student_id'] != old_student_id):
            raise HTTPException(409, '这份题卡的考生归属已被更正，请刷新后重新核对')
        if 'target_student_id' in body and body['target_student_id'] != student['id']:
            raise HTTPException(409, '目标考生资料已变化，请重新选择归属考生')
        if old_candidate == candidate and old_student_id == student['id']:
            return submission
        subject_id = group.get('subject_id')
        subject_group_ids = {g['id'] for g in find(db, 'groups', subject_id=subject_id)} if subject_id else {group['id']}
        for other_gid in subject_group_ids:
            for other_sub in find(db, 'submissions', group_id=other_gid):
                if other_sub['id'] != submission['id'] and (
                    other_sub.get('candidate_number') == candidate
                    or other_sub.get('student_id') == student['id']
                ):
                    raise HTTPException(409, f'考生「{student.get("name") or candidate}（{candidate}）」在本科目已有答卷，请到纠错工作台核对归属')
        enroll_students_in_group(db, group, [student], current['id'])
        from .school import student_view
        snapshot_student = student_view(db, student)
        submission['candidate_number'] = candidate
        submission['student_id'] = student['id']
        submission['student_name'] = student['name']
        submission['student_snapshot'] = snapshot_student
        submission.setdefault('candidate_history', []).append({
            'old_candidate_number': old_candidate,
            'new_candidate_number': candidate,
            'old_student_id': old_student_id,
            'new_student_id': student['id'],
            'reason': note or '在答题卡查询中修改准考证号并重绑考生',
            'actor': current['id'],
            'at': time.time(),
        })
        for pid in submission.get('pages') or []:
            page = get(db, pid, 'pages')
            if page and page.get('side') == 'front':
                page['candidate_number'] = candidate
                if note:
                    page['correction_reason'] = note
                put(db, 'pages', page, current['id'])
        from .anomalies import check_submission
        check_submission(db, submission, current['id'])
        updated = put(db, 'submissions', submission, current['id'])
        for task in find(db, 'tasks', submission_id=identifier):
            if task.get('student_id') != student['id']:
                task['student_id'] = student['id']
                put(db, 'tasks', task, current['id'])
        remaining = [
            other for gid in subject_group_ids for other in find(db, 'submissions', group_id=gid)
            if other['id'] != identifier and other.get('student_id') == old_student_id
        ]
        released_student = None if old_student_id == student['id'] else {
            'id': old_student_id,
            'name': old_student.get('name') or '',
            'candidate_number': old_candidate,
            'status': 'scanned' if remaining else 'unscanned',
        }
        db.execute(
            'INSERT INTO audit(id,actor,action,object_id,body) VALUES(?,?,?,?,?)',
            (
                str(uuid4()),
                current['id'],
                'submission_reassign_candidate',
                identifier,
                json.dumps({
                    'group_id': group['id'],
                    'old_candidate_number': old_candidate,
                    'new_candidate_number': candidate,
                    'old_student_id': old_student_id,
                    'new_student_id': student['id'],
                    'student_name': student.get('name') or '',
                    'reason': note or '在答题卡查询中修改准考证号并重绑考生',
                    'released_student': released_student,
                }, ensure_ascii=False),
            ),
        )
        return {
            **updated,
            'student_name': snapshot_student.get('name') or student.get('name') or '',
            'class_name': snapshot_student.get('class_name') or '',
            'released_student': released_student,
        }


@router.put('/submissions/{identifier}/attendance')
def correct_attendance(identifier:str,body:dict,current=Depends(admin)):
    note = operation_note(body)
    if type(body.get('absent')) is not bool:raise HTTPException(422,'请明确选择缺考或实考')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        submission=require(db,identifier,'submissions');group=require(db,submission['group_id'],'groups')
        if group.get('frozen'):raise HTTPException(409,RESULTS_REVIEW_GUIDE)
        template=require(db,submission['template_id'],'templates')
        if body['absent'] and not uses_absence_mark(template):
            raise HTTPException(422,'统计题卡按实扫答卷入库')
        status='absent' if body['absent'] else 'ready'
        if body['absent'] and not submission.get('pages'):raise HTTPException(409,'请先扫描题卡后核对缺考标记')
        if not body['absent']:
            if len(submission['pages'])!=template['sides'] or any(require(db,p,'pages')['status']!='recognized' for p in submission['pages']):raise HTTPException(409,'恢复实考需先补齐可识读的完整答卷')
        if submission['status']==status:return submission
        invalidate(db,submission,{q['id'] for q in template['questions']},current['id'])
        submission.update(status=status,attendance_source='manual',attendance_reason=note)
        from .anomalies import check_submission
        check_submission(db,submission,current['id'])
        return put(db,'submissions',submission,current['id'])


@router.post('/assets')
def upload_asset(file:UploadFile=File(),current=Depends(user)):
    data=file.file.read(30*1024*1024+1)
    if len(data)>30*1024*1024: raise HTTPException(413,'图片超过30MB')
    try:
        with Image.open(io.BytesIO(data)) as source:
            if source.width*source.height>40_000_000: raise ValueError('图片超过4000万像素')
            normalized=source.convert('RGB'); normalized.load()
    except Exception as error: raise HTTPException(422,'无法读取图片：'+str(error))
    identifier=str(uuid4()); directory=database.ROOT/'assets'; directory.mkdir(parents=True,exist_ok=True)
    normalized.save(directory/(identifier+'.png'))
    with (directory/(identifier+'.png')).open('rb') as stream:digest=hashlib.file_digest(stream,'sha256').hexdigest()
    with connect() as db: result=put(db,'assets',{'id':identifier,'owner_id':current['id'],'purpose':'template_image','width':normalized.width,'height':normalized.height,'sha256':digest,'image_url':f'/api/v1/assets/{identifier}'},current['id'])
    from .jobs import queue
    queue('mirror',{'relative':'assets/'+identifier+'.png'})
    return result


@router.get('/assets/{identifier}')
def asset(identifier:str,current=Depends(user)):
    from .asset_access import authorized_assets
    with connect() as db: asset_record=authorized_assets(db,[identifier],current)[identifier]
    from .storage import materialize
    return FileResponse(materialize('assets/'+asset_record['id']+'.png'),headers={'Cache-Control':'private, no-store'})


@router.put('/submissions/{identifier}/regions/{question_id}')
def override_regions(identifier:str,question_id:str,body:dict,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        submission=require(db,identifier,'submissions'); group=require(db,submission['group_id'],'groups')
        if group.get('frozen'): raise HTTPException(409,RESULTS_REVIEW_GUIDE)
        template=require(db,submission['template_id'],'templates')
        question=next((q for q in template['questions'] if q['id']==question_id),None)
        if not question or question['type']!='subjective': raise HTTPException(422,'请选择主观题')
        if body.get('asset_id'):
            image=require(db,body['asset_id'],'assets')
            if image.get('purpose')!='answer_image':
                put(db,'assets',{**image,'purpose':'answer_image'},current['id'])
            override={'asset_id':body['asset_id']}
        else:
            from .paper import dimensions
            regions=body.get('regions',[])
            if not regions: raise HTTPException(422,'至少框选一个区域')
            try:
                width,height=dimensions(template)
                for r in regions:
                    if not 1<=int(r['page'])<=len(submission['pages']) or min(r['x'],r['y'])<0 or min(r['width'],r['height'])<=0 or r['x']+r['width']>width or r['y']+r['height']>height: raise ValueError('框选区域超出答卷')
            except (ValueError,KeyError,TypeError) as error: raise HTTPException(422,str(error))
            override={'regions':regions}
        submission.setdefault('region_overrides',{})[question_id]=override
        invalidate(db,submission,{question_id},current['id'])
        return sync_answer_slices(db,put(db,'submissions',submission,current['id']),template,current['id'])


@router.get('/submissions/{identifier}/answer-slices')
def answer_slices(identifier:str,history:bool=False,current=Depends(admin)):
    with connect() as db:
        require(db,identifier,'submissions')
        return [r for r in find(db,'answer-slices',submission_id=identifier) if history or r['status']=='current']
