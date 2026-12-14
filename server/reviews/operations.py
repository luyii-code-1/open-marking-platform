from collections import defaultdict
from dataclasses import dataclass
import hashlib
import json
import time
from uuid import uuid4

from fastapi import HTTPException

from ..db import add_audit, get, put
from ..dependencies import require
from ..lifecycle import writable
from ..review import _ensure_group_unlocked, adopted_score, completed, save_review_score, validate_review_amount
from ..review_pools import assignment_for_question, clear_pool_results, pool_effective_config
from ..scoring import cents
from . import score_management
from .records import as_points, assignments_for, review_round, reviewer_available, score_history


def digest(payload):
    canonical = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(',', ':'))
    return hashlib.sha256(canonical.encode()).hexdigest()


@dataclass(slots=True)
class Change:
    task: dict
    amount: int
    round_number: int | None
    source_id: str | None


@dataclass(slots=True)
class Answer:
    submission: dict
    question: dict
    before: int | None
    after: int | None
    changes: list[Change]


def inspect(db, template_id, body):
    template = require(db, template_id, 'templates')
    writable(db, 'templates', template)
    _ensure_group_unlocked(require(db, template['group_id'], 'groups'))
    questions = {}
    for q in template['questions']:
        if q['type'] != 'subjective':
            continue
        assignment = assignment_for_question(db, template_id, q['id'])
        cfg = pool_effective_config(template, assignment) if assignment else None
        questions[q['id']] = cfg or q
    assignments = assignments_for(db, template_id) if body.action == 'regrade' else {}
    pending = defaultdict(list)
    seen = set()
    for item in body.items:
        task_id = str(item.task_id)
        if task_id in seen:
            raise HTTPException(422, '同一任务只能选择一次')
        seen.add(task_id)
        task = get(db, task_id, 'tasks')
        if task is None or task['template_id'] != template_id:
            raise HTTPException(404, '评卷记录不存在')
        if not item_matches_action(body.action, item):
            raise HTTPException(422, '修改需要目标分值，恢复需要历史记录编号')
        if task['status'] != 'completed' or task['question_id'] not in questions or task.get('score_cents') is None:
            raise HTTPException(409, '所选评分已经失效或题目不可评阅')
        queue = db.execute('SELECT position FROM regrade_queue WHERE task_id=?', (task_id,)).fetchone()
        if body.action == 'regrade' and (queue or not reviewer_available(task, assignments.get(task['question_id'])) or not get_reviewer(db, task['user_id'])):
            raise HTTPException(409, '所选评分已在回评队列，或原评阅人已不在阅卷池')
        question = questions[task['question_id']]
        if question.get('scoring_mode') == 'split' and body.action != 'regrade':
            raise HTTPException(422, '分项给分池请使用分项评阅修改得分')
        allocation = db.execute("""SELECT round FROM review_allocations
            WHERE template_id=? AND submission_id=? AND question_id=? AND user_id=? ORDER BY round LIMIT 1""",
            (template_id, task['submission_id'], task['question_id'], task['user_id'])).fetchone()
        round_number = review_round(task, question, allocation[0] if allocation else None)
        source_id = str(item.history_id) if item.history_id else None
        amount = requested_amount(db, body.action, task, item.score, source_id)
        if body.action != 'regrade':
            validate_review_amount(question, amount)
        pending[task['submission_id'], task['question_id']].append((Change(task, amount, round_number, source_id), queue[0] if queue else None))

    answers = []
    state = []
    for (submission_id, question_id), batch in pending.items():
        submission = require(db, submission_id, 'submissions')
        if submission['status'] != 'ready' or submission['group_id'] != template['group_id'] or submission['template_id'] != template_id:
            raise HTTPException(409, '答卷已更正或当前不可评阅')
        question = questions[question_id]
        tasks = completed(db, submission_id, question_id)
        stored = db.execute('SELECT final_cents FROM review_results WHERE submission_id=? AND question_id=?',
                            (submission_id, question_id)).fetchone()
        before = stored[0] if stored else None
        changes = [change for change, _ in batch]
        amounts = {change.task['id']: change.amount for change in changes}
        if body.action == 'regrade':
            if question_id in submission.get('subjective_overrides', {}):
                raise HTTPException(409, '本题已核定采用分')
            after = before
        else:
            after = submission.get('subjective_overrides', {}).get(question_id)
            if after is None:
                after = adopted_score(question, [{**task, 'score_cents': amounts.get(task['id'], task['score_cents'])} for task in tasks])
        answers.append(Answer(submission, question, before, after, changes))
        overrides = submission.get('subjective_overrides', {})
        state.append({'submission_id': submission_id, 'question': question, 'final': before,
                      'manual_final': question_id in overrides, 'override': overrides.get(question_id),
                      'final_after': after,
                      'scores': [(t['id'], t.get('score_revision', 0), t['score_cents']) for t in tasks],
                      'items': [(c.task['id'], c.amount, c.round_number, c.task.get('answer_slice_id'), position) for c, position in batch]})
    return answers, state


def item_matches_action(action, item):
    return (item.score is not None) == (action == 'change') and (item.history_id is not None) == (action == 'restore')


def get_reviewer(db, user_id):
    return db.execute('SELECT 1 FROM users WHERE id=?', (user_id,)).fetchone() is not None


def requested_amount(db, action, task, score, history_id):
    if action == 'regrade':
        return task['score_cents']
    if action == 'restore':
        source = next((row for row in score_history(db, task['id']) if row['id'] == history_id and row['can_restore']), None)
        if source is None:
            raise HTTPException(404, '历史评分不存在')
        return cents(source['score'])
    try:
        amount = cents(score)
        if score * 100 == amount:
            return amount
    except (ValueError, ArithmeticError):
        pass
    raise HTTPException(422, '分值无效，最多保留两位小数')


def operation_token(operation_id, actor, request, state):
    return digest([operation_id, actor, request, state])


def batch_request(template_id, body):
    exclude = {'operation_id': True, 'preview_token': True}
    if body.action != 'force':
        exclude['items'] = {'__all__': {'answer_slice_id'}}
    return [template_id, body.model_dump(mode='json', exclude=exclude)]


def preview(db, template_id, actor, body):
    if body.action in score_management.ACTIONS:
        decisions, state = score_management.inspect(db, template_id, body)
        items = [decision.preview() for decision in decisions]
    else:
        answers, state = inspect(db, template_id, body)
        items = [{'task_id': change.task['id'], 'score_before': as_points(change.task['score_cents']),
                  'score_after': as_points(change.amount), 'final_before': as_points(answer.before),
                  'final_after': as_points(answer.after)} for answer in answers for change in answer.changes]
    operation_id = str(uuid4())
    request = batch_request(template_id, body)
    return {'operation_id': operation_id, 'preview_token': operation_token(operation_id, actor, request, state),
            'items': items}


def apply(db, template_id, actor, body):
    role = db.execute('SELECT role FROM users WHERE id=?', (actor,)).fetchone()
    if role is None or role['role'] != 'admin':
        raise HTTPException(403, '需要系统管理员权限')
    operation_id = str(body.operation_id)
    request = batch_request(template_id, body)
    request_hash = digest([actor, request, body.preview_token])
    previous = get(db, operation_id, 'review-batches')
    if previous is not None:
        if previous['request_hash'] != request_hash:
            raise HTTPException(409, '批次编号已用于其他操作')
        return previous['result']
    managed = body.action in score_management.ACTIONS
    answers, state = score_management.inspect(db, template_id, body) if managed else inspect(db, template_id, body)
    if not compare_preview(operation_id, actor, request, state, body.preview_token):
        raise HTTPException(409, '评分、队列或题目配置已变化，请刷新后重新预览')
    if managed:
        score_management.apply(db, answers, actor, body.action, body.reason, operation_id)
    else:
        apply_review_changes(db, answers, actor, body.action, body.reason, operation_id)
    result = {'operation_id': operation_id, 'action': body.action, 'affected': len(answers) if managed else len(body.items)}
    put(db, 'review-batches', {'id': operation_id, 'template_id': template_id, 'reason': body.reason,
                              'task_ids': [str(item.task_id) for item in body.items], 'request_hash': request_hash,
                              'created_at': time.time(), 'result': result}, actor, audit_action=f'review.batch.{body.action}')
    return result


def apply_review_changes(db, answers, actor, action, reason, operation_id):
    position = time.time_ns()
    for answer in answers:
        for change in answer.changes:
            if action == 'regrade':
                enqueue(db, change.task, actor, reason, position, final=answer.before,
                        operation_id=operation_id)
                position += 1
            else:
                save_review_score(db, change.task, answer.submission, answer.question, actor,
                                  f'review-batch:{operation_id}:{change.task["id"]}', change.amount, answer.after,
                                  previous_final=answer.before, round_number=change.round_number,
                                  action=action, reason=reason, operation_id=operation_id,
                                  history_id=change.source_id)
                if len(answer.question.get('question_ids') or ()) > 1:
                    clear_pool_results(db, answer.submission['id'], answer.question, answer.after, clear_sub_scores=True)


def compare_preview(operation_id, actor, request, state, token):
    # This token binds the preview to the operation and its inputs. Authorization is checked independently.
    return operation_token(operation_id, actor, request, state) == token


def enqueue(db, task, actor, reason, position, *, final, operation_id=None):
    db.execute("""INSERT INTO regrade_queue VALUES(?,?,?,?,?)
        ON CONFLICT(task_id) DO UPDATE SET position=excluded.position""",
        (task['id'], task['user_id'], task['template_id'], task['question_id'], position))
    add_audit(db, actor, 'review.regrade', task['id'], {**task, 'final_score': as_points(final),
              'review_event': {'previous_score': task.get('score'), 'reason': reason, 'operation_id': operation_id}})
