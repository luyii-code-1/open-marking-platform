import time
from uuid import uuid4

from fastapi import HTTPException

from ..allocation import ensure, pools
from ..db import find, get, put
from ..dependencies import require, operation_note
from ..review import (_ensure_group_unlocked, close_exception, question_for, result_for, retire_review_task, review_amount,
                      save_review_score, set_subjective_override, store_review_result, tasks_for_answer, validate_review_amount)
from ..review_pools import assignment_for_question, pool_effective_config
from .operations import digest
from .score_management import answer_state


def current_source(item, task, submission):
    return (task['status'] in ('reported', 'skipped', 'completed', 'claimed')
            and task.get('exception_report_id') in (None, item['id'])
            and task['submission_id'] == submission['id']
            and item.get('submission_id') in (None, submission['id'])
            and task.get('answer_slice_id') == submission.get('answer_slice_ids', {}).get(task['question_id']))


def review_state(db, item, submission, question):
    tasks, _, previous, snapshot = answer_state(db, submission, question)
    assignments = find(db, 'assignments', template_id=submission['template_id'], question_id=question['id'])
    return digest([item, snapshot, assignments]), tasks, previous, assignments


def target(db, item):
    if item['kind'] != 'exception' or not item.get('task_id'):
        raise HTTPException(422, '请选择主观题异常报告')
    task = require(db, item['task_id'], 'tasks')
    submission = require(db, task['submission_id'], 'submissions')
    template, raw_question = question_for(db, task['template_id'], task['question_id'])
    assignment = assignment_for_question(db, template['id'], raw_question['id'])
    question = pool_effective_config(template, assignment) or raw_question
    group = require(db, submission['group_id'], 'groups')
    if (question['type'] != 'subjective' or submission['status'] != 'ready'
        or submission['template_id'] != template['id'] or group.get('template_id') != template['id']):
        raise HTTPException(409, '该作答已变更，请刷新核查记录')
    if item['status'] == 'open' and not current_source(item, task, submission):
        raise HTTPException(409, '原阅卷任务或切片已失效，请刷新核查记录')
    return task, submission, template, question, group


def seat(db, task, template, question):
    assignments = find(db, 'assignments', template_id=template['id'], question_id=question['id'])
    if not assignments:
        raise HTTPException(409, '请先分配本题阅卷教师')
    assignment = assignments[-1]
    rows = [dict(row) for row in db.execute(
        'SELECT round,user_id FROM review_allocations WHERE submission_id=? AND question_id=? ORDER BY round',
        (task['submission_id'], question['id']))]
    selected = next((row for row in rows if row['user_id'] == task['user_id']), None)
    if not selected:
        raise HTTPException(409, '原阅卷分工已变更，请刷新核查记录')
    return assignment, selected['round'], rows


def reviewer_allowed(user_id, round_number, rows, tasks, source_id, assignment, question):
    other_seats = [row for row in rows if row['round'] != round_number]
    if any(row['user_id'] == user_id for row in other_seats):
        return False
    if any(t['id'] != source_id and t['user_id'] == user_id and t['status'] in ('completed', 'claimed', 'reported', 'assigned')
           for t in tasks):
        return False
    if question.get('review_mode') == 'double' and round_number != 3:
        ordinary = {row['user_id'] for row in other_seats if row['round'] < 3} | {user_id}
        return bool(set(pools(assignment)[1]) - ordinary)
    return True


def candidates(db, item):
    task, submission, template, question, group = target(db, item)
    _ensure_group_unlocked(group)
    if item['status'] != 'open':
        raise HTTPException(409, '异常已处理')
    assignment, round_number, rows = seat(db, task, template, question)
    tasks = tasks_for_answer(db, submission['id'], question['id'])
    users = db.execute("SELECT id,name,username FROM users WHERE role IN ('teacher','manager') ORDER BY name,username")
    return [dict(user) for user in users if reviewer_allowed(user['id'], round_number, rows, tasks, task['id'], assignment, question)]


def action_payload(body):
    action = body.get('action')
    if action not in ('review', 'assign', 'force'):
        raise HTTPException(422, '请选择处理方式')
    reason = operation_note(body, limit=500)
    if action == 'assign':
        user_id = body.get('user_id')
        if not isinstance(user_id, str) or not 1 <= len(user_id) <= 100:
            raise HTTPException(422, '请选择阅卷教师')
        return {'action': action, 'user_id': user_id, 'reason': reason}
    return {'action': action, 'amount': review_amount(body.get('score')), 'reason': reason}


def apply(db, item, body, current):
    payload = action_payload(body)
    action = payload['action']
    actor = current['id']
    if action == 'force' and current['role'] != 'admin':
        raise HTTPException(403, '需要系统管理员权限')
    if item['status'] != 'open':
        if item.get('review_action', {}).get('request') == payload and item['review_action']['actor'] == actor:
            return item
        raise HTTPException(409, '异常已处理，请刷新')

    source, submission, template, question, group = target(db, item)
    _ensure_group_unlocked(group)
    if question.get('scoring_mode') == 'split' and action in ('force', 'review'):
        raise HTTPException(422, '分项给分池请改派后通过分项评阅提交完整得分')
    sid, qid = submission['id'], question['id']
    version, tasks, previous, assignments = review_state(db, item, submission, question)
    if body.get('review_version') != version:
        raise HTTPException(409, '作答、评分或阅卷分工已更新，请刷新后重新核查')
    reason = payload['reason']
    if action != 'assign':
        amount = payload['amount']
        validate_review_amount(question, amount)

    result = {**item, 'review_action': {'request': payload, 'actor': actor, 'previous_final': previous}}
    if action == 'force':
        set_subjective_override(db, submission, question, tasks, actor, amount, previous, reason, exception_id=item['id'])
        return close_exception(db, result, reason, actor)

    if qid in submission.get('subjective_overrides', {}):
        raise HTTPException(409, '本题已核定采用分')
    if assignments:
        ensure(db, template, question, assignments[-1])
    assignment, round_number, rows = seat(db, source, template, question)
    target_user = payload.get('user_id', actor)
    target_account = db.execute('SELECT id,name,role FROM users WHERE id=?', (target_user,)).fetchone()
    if (not target_account or (action == 'assign' and target_account['role'] not in ('teacher', 'manager'))
        or not reviewer_allowed(target_user, round_number, rows, tasks, source['id'], assignment, question)):
        raise HTTPException(409, '该教师无法接手此评次，请改选教师')

    if any(t['id'] != source['id'] and t['user_id'] == source['user_id'] and t['status'] in ('claimed', 'completed') for t in tasks):
        raise HTTPException(409, '该作答已有新的阅卷记录，请刷新')
    retire_review_task(db, source, actor)
    new_id = str(uuid4())
    replacement = put(db, 'tasks', {
        'id': new_id, 'template_id': template['id'], 'question_id': qid, 'submission_id': sid,
        'student_id': submission['student_id'], 'student_name': '匿名作答', 'user_id': target_user,
        'status': 'assigned', 'created_at': time.time(), 'score': None, 'final_score': None, 'regions': question['regions'],
        'review_round': round_number, 'exception_assignment': item['id'], 'image_url': f'/api/v1/tasks/{new_id}/image',
        'answer_slice_id': submission.get('answer_slice_ids', {}).get(qid),
    }, actor, audit_action='review.assign-exception', audit_details={'previous_task_id': source['id'], 'reason': reason})
    db.execute('UPDATE review_allocations SET user_id=? WHERE submission_id=? AND question_id=? AND round=?',
               (target_user, sid, qid, round_number))
    result['review_action']['task_id'] = new_id
    if action == 'assign':
        store_review_result(db, sid, qid, result_for(db, submission, question))
        return close_exception(db, result, reason or f'已改派给{target_account["name"]}', actor)
    final = result_for(db, submission, question, scored_task={**replacement, 'score_cents': amount})
    save_review_score(db, replacement, submission, question, actor, f'exception-{item["id"]}', amount, final,
                      previous_final=previous, round_number=round_number, action='exception-score', reason=reason)
    return close_exception(db, result, reason or f'重批 {amount / 100:g} 分', actor)
