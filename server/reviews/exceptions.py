import time
from uuid import uuid4

from fastapi import HTTPException

from ..allocation import ensure, pools
from ..db import find, get, put
from ..dependencies import require
from ..review import (_ensure_group_unlocked, close_exception, question_for, result_for, review_amount,
                      save_review_score, store_review_result, tasks_for_answer, validate_review_amount)


def target(db, item):
    if item['kind'] != 'exception' or not item.get('task_id'):
        raise HTTPException(422, '请选择主观题异常报告')
    task = require(db, item['task_id'], 'tasks')
    submission = require(db, task['submission_id'], 'submissions')
    template, question = question_for(db, task['template_id'], task['question_id'])
    group = require(db, submission['group_id'], 'groups')
    if (question['type'] != 'subjective' or submission['status'] != 'ready'
        or submission['template_id'] != template['id'] or group.get('template_id') != template['id']):
        raise HTTPException(409, '该作答已变更，请刷新核查记录')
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
    reason = body.get('reason', '')
    if not isinstance(reason, str) or len(reason.strip()) > 500:
        raise HTTPException(422, '处理说明最多 500 字')
    reason = reason.strip()
    if action == 'force' and not reason:
        raise HTTPException(422, '请填写给分依据')
    if action == 'assign':
        user_id = body.get('user_id')
        if not isinstance(user_id, str) or not 1 <= len(user_id) <= 100:
            raise HTTPException(422, '请选择阅卷教师')
        return {'action': action, 'user_id': user_id, 'reason': reason}
    return {'action': action, 'amount': review_amount(body.get('score')), 'reason': reason}


def retire_task(db, task, actor):
    db.execute('DELETE FROM regrade_queue WHERE task_id=?', (task['id'],))
    if task['status'] != 'invalidated':
        put(db, 'tasks', {**task, 'status': 'invalidated', 'invalidated_at': time.time()}, actor)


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
    sid, qid = submission['id'], question['id']
    previous = db.execute('SELECT final_cents FROM review_results WHERE submission_id=? AND question_id=?', (sid, qid)).fetchone()
    previous = previous[0] if previous else None
    reason = payload['reason']
    if action != 'assign':
        amount = payload['amount']
        validate_review_amount(question, amount)

    tasks = tasks_for_answer(db, sid, qid)
    result = {**item, 'review_action': {'request': payload, 'actor': actor, 'previous_final': previous}}
    if action == 'force':
        overrides = {**submission.get('subjective_overrides', {}), qid: amount}
        put(db, 'submissions', {**submission, 'subjective_overrides': overrides}, actor,
            audit_action='review.force-final', audit_details={'question_id': qid, 'exception_id': item['id'],
                                                              'previous_final': previous, 'score_cents': amount, 'reason': reason})
        store_review_result(db, sid, qid, amount)
        for task in tasks:
            if task['status'] == 'completed':
                db.execute('DELETE FROM regrade_queue WHERE task_id=?', (task['id'],))
            elif task['status'] != 'invalidated':
                retire_task(db, task, actor)
        return close_exception(db, result, reason, actor)

    if qid in submission.get('subjective_overrides', {}):
        raise HTTPException(409, '本题已核定采用分')
    assignments = find(db, 'assignments', template_id=template['id'], question_id=qid)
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
    retire_task(db, source, actor)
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
