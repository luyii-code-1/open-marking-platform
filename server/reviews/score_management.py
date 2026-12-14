from collections import defaultdict
from dataclasses import dataclass

from fastapi import HTTPException

from ..db import get, put
from ..dependencies import require
from ..lifecycle import project_for, writable
from ..review import (_ensure_group_unlocked, adopted_score, retire_review_task, review_amount,
                      set_subjective_override, store_review_result, tasks_for_answer, validate_review_amount)
from ..review_pools import assignment_for_question, clear_pool_results, pool_effective_config
from .records import as_points, review_round


ACTIONS = {'force', 'reset_round', 'reset_answer'}


@dataclass(slots=True)
class Decision:
    submission: dict
    question: dict
    task_id: str
    tasks: list[dict]
    retired: list[dict]
    before: int | None
    after: int | None
    clear_arbitration: bool
    rebuild_allocation: bool
    final_sub: dict | None = None

    def preview(self):
        return {'task_id': self.task_id, 'score_before': None, 'score_after': None,
                'final_before': as_points(self.before), 'final_after': as_points(self.after),
                'invalidated_scores': sum(task['status'] == 'completed' for task in self.retired),
                'invalidated_tasks': len(self.retired)}


def answer_state(db, submission, question):
    """Bind score management and exception decisions to the same answer state."""
    submission_id, question_id = submission['id'], question['id']
    override = submission.get('subjective_overrides', {}).get(question_id)
    slice_id = submission.get('answer_slice_ids', {}).get(question_id)
    tasks = tasks_for_answer(db, submission_id, question_id)
    allocations = [(row[0], row[1]) for row in db.execute(
        'SELECT user_id, round FROM review_allocations WHERE submission_id=? AND question_id=? ORDER BY round',
        (submission_id, question_id),
    )]
    stored = db.execute('SELECT final_cents FROM review_results WHERE submission_id=? AND question_id=?',
                        (submission_id, question_id)).fetchone()
    before = override if override is not None else (stored[0] if stored else None)
    regrades = [tuple(row) for row in db.execute(
        'SELECT task_id, position FROM regrade_queue WHERE task_id=ANY(?::text[]) ORDER BY task_id',
        ([task['id'] for task in tasks],),
    )]
    snapshot = [submission_id, question, slice_id, submission.get('pages'),
                submission.get('region_overrides', {}).get(question_id), before, override, allocations, regrades,
                [(t['id'], t['status'], t.get('score_revision'), t.get('score_cents'), t.get('review_round'),
                  t.get('answer_slice_id'), t.get('exception_assignment'), t.get('user_id'),
                  t.get('exception_report_id')) for t in tasks]]
    return tasks, dict(allocations), before, snapshot


def inspect(db, template_id, body):
    template = require(db, template_id, 'templates')
    writable(db, 'templates', template)
    _ensure_group_unlocked(require(db, template['group_id'], 'groups'))
    project = get(db, project_for(db, 'templates', template), 'projects') or {}
    if project.get('scans_purged'):
        raise HTTPException(409, '扫描文件已清理')
    force = body.action == 'force'
    if force and len(body.items) != 1:
        raise HTTPException(422, '请逐题核定采用分')
    questions = {}
    for q in template['questions']:
        if q['type'] != 'subjective':
            continue
        assignment = assignment_for_question(db, template_id, q['id'])
        cfg = pool_effective_config(template, assignment) if assignment else None
        questions[q['id']] = cfg or q
    selections = {}
    seen = set()
    for item in body.items:
        identifier = str(item.task_id)
        if identifier in seen:
            raise HTTPException(422, '同一任务只能选择一次')
        seen.add(identifier)
        task = get(db, identifier, 'tasks')
        if not task or task['template_id'] != template_id:
            raise HTTPException(404, '评卷记录不存在')
        if task['question_id'] not in questions or (item.score is not None) != force or item.history_id is not None:
            raise HTTPException(422, '题目或评分参数无效')
        if body.action == 'reset_round' and task['status'] != 'completed':
            raise HTTPException(409, '所选评分已失效，请刷新记录')
        selections.setdefault((task['submission_id'], task['question_id']), []).append(item)

    decisions, snapshot = [], []
    for (submission_id, question_id), items in selections.items():
        submission = require(db, submission_id, 'submissions')
        if submission['status'] != 'ready' or submission['template_id'] != template_id or submission['group_id'] != template['group_id']:
            raise HTTPException(409, '答卷已变更或当前不可评阅')
        question = questions[question_id]
        pool_qids = set(question.get('question_ids') or [question_id])
        override = next((submission.get('subjective_overrides', {}).get(pid) for pid in pool_qids if pid in submission.get('subjective_overrides', {})), None)
        if body.action == 'reset_round' and override is not None:
            raise HTTPException(409, '本题已有核定分，请选择整题重置')
        slice_id = submission.get('answer_slice_ids', {}).get(question_id)
        if force and (str(items[0].answer_slice_id) if items[0].answer_slice_id else None) != slice_id:
            raise HTTPException(409, '作答切片已有更新，请刷新后重新核定')

        tasks, allocations, before, state = answer_state(db, submission, question)
        selected = {str(item.task_id) for item in items}
        decision = calculate(submission, question, str(items[0].task_id), tasks, allocations,
                             before, body.action, selected, items[0].score)
        decisions.append(decision)
        snapshot.append(state)
    return decisions, snapshot


def calculate(submission, question, task_id, tasks, allocations, before, action, selected, score):
    active = [task for task in tasks if task['status'] != 'invalidated']
    if action == 'force':
        if question.get('scoring_mode') == 'split':
            raise HTTPException(422, '分项给分池请提交完整分项得分，当前入口不支持核定总分')
        amount = review_amount(score)
        validate_review_amount(question, amount)
        retired = [task for task in active if task['status'] != 'completed']
        return Decision(submission, question, task_id, tasks, retired, before, amount, False, False)

    rounds = {task['id']: review_round(task, question, allocations.get(task['user_id'])) for task in tasks}
    completed = sorted((task for task in active if task['status'] == 'completed'), key=lambda task: (task['created_at'], task['id']))
    for position, task in enumerate(completed, 1):
        if rounds[task['id']] is None:
            rounds[task['id']] = min(position, 3)
    entire_answer = action == 'reset_answer'
    depends_on_ordinary = any(rounds[identifier] != 3 for identifier in selected)
    retired = [task for task in active if entire_answer or task['id'] in selected
               or (depends_on_ordinary and rounds[task['id']] == 3)]
    retired_ids = {task['id'] for task in retired}
    remaining = [{**task, 'review_round': rounds[task['id']]} for task in completed if task['id'] not in retired_ids]
    final_sub = None
    if question.get('scoring_mode') == 'split':
        from ..review_pools import compute_final_pool_scores
        after, final_sub = compute_final_pool_scores(question, remaining)
    else:
        after = adopted_score(question, remaining)
    clear_arbitration = entire_answer or depends_on_ordinary or any(rounds[task['id']] == 3 for task in retired)
    rebuild = any(task.get('exception_assignment') and rounds[task['id']] != 3 for task in (tasks if entire_answer else retired))
    return Decision(submission, question, task_id, tasks, retired, before, after, clear_arbitration, rebuild, final_sub)


def apply(db, decisions, actor, action, reason, operation_id):
    if action == 'reset_answer':
        resets = defaultdict(list)
        for decision in decisions:
            resets[decision.submission['id']].append(decision)
        for answer_resets in resets.values():
            submission = answer_resets[0].submission
            overrides = submission.get('subjective_overrides', {})
            cleared = {
                pid: overrides[pid]
                for d in answer_resets
                for pid in (d.question.get('question_ids') or [d.question['id']])
                if pid in overrides
            }
            if cleared:
                remaining = {qid: amount for qid, amount in overrides.items() if qid not in cleared}
                put(db, 'submissions', {**submission, 'subjective_overrides': remaining}, actor,
                    audit_action='review.reset-answer', audit_details={
                        'operation_id': operation_id, 'reason': reason, 'previous_overrides': cleared,
                    })

    for decision in decisions:
        if action == 'force':
            set_subjective_override(db, decision.submission, decision.question, decision.tasks, actor,
                                    decision.after, decision.before, reason, operation_id=operation_id,
                                    source_task_id=decision.task_id)
            continue
        question_id = decision.question['id']
        submission_id = decision.submission['id']
        audit_action = f"review.{action.replace('_', '-')}"
        audit = {'operation_id': operation_id, 'reason': reason, 'question_id': question_id,
                 'previous_final': decision.before, 'final_cents': decision.after}
        for task in decision.retired:
            retire_review_task(db, task, actor, audit_action=audit_action, audit_details=audit)
        clear_pool_results(db, submission_id, decision.question, decision.after, clear_sub_scores=True)
        if decision.question.get('scoring_mode') == 'split':
            from ..review_pools import persist_pool_results
            persist_pool_results(db, submission_id, None, None, decision.question, decision.after, decision.final_sub)
        if decision.clear_arbitration:
            db.execute('DELETE FROM review_allocations WHERE submission_id=? AND question_id=? AND round=3',
                       (submission_id, question_id))
        if decision.rebuild_allocation:
            db.execute('DELETE FROM allocation_state WHERE question_id=?', (question_id,))
