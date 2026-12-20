from ..beijing_time import bjt_iso
import json

from ..allocation import participants
from ..db import find, get
from ..lifecycle import project_for
from ..merged_questions import label as question_label


RECORD_SOURCE = """
    FROM objects t
    JOIN objects s ON s.id=json_extract(t.body,'$.submission_id') AND s.kind='submissions'
    LEFT JOIN users u ON u.id=json_extract(t.body,'$.user_id')
    LEFT JOIN review_allocations a ON a.submission_id=s.id AND a.template_id=json_extract(t.body,'$.template_id')
        AND a.question_id=json_extract(t.body,'$.question_id') AND a.user_id=json_extract(t.body,'$.user_id')
    LEFT JOIN review_results r ON r.submission_id=s.id AND r.question_id=json_extract(t.body,'$.question_id')
    LEFT JOIN regrade_queue q ON q.task_id=t.id
"""
RECORD_FILTER = """t.kind='tasks' AND t.deleted=0 AND s.deleted=0
    AND json_extract(t.body,'$.template_id')=?
    AND json_extract(t.body,'$.status') IN ('completed','invalidated')
    AND json_extract(t.body,'$.score_cents') IS NOT NULL"""
AUDIT_ACTIONS = {'review.score': 'score', 'review.exception-score': 'score', 'review.change': 'change',
                 'review.restore': 'restore', 'review.regrade': 'regrade'}


def as_points(value):
    return None if value is None else value / 100


def assignments_for(db, template_id):
    return {row['question_id']: row for row in find(db, 'assignments', template_id=template_id)}


def reviewer_available(task, assignment):
    return bool(assignment and task['user_id'] in participants(assignment))


def review_round(task, question, allocation_round):
    return task.get('review_round') or allocation_round or (1 if question.get('review_mode', 'single') == 'single' else None)


def pending_review_round(question, completed_rounds, has_result):
    ordinary = [round_number for round_number in completed_rounds if round_number != 3]
    if not ordinary:
        return 1
    if question.get('review_mode') != 'double':
        return None
    if len(ordinary) == 1:
        return 1 if ordinary[0] == 2 else 2
    return 3 if has_result and 3 not in completed_rounds else None


def query(db, template, group, *, page, limit, question_id, reviewer_id, round_number, text):
    questions = {q['id']: q for q in template['questions'] if q['type'] == 'subjective'}
    from ..review_pools import assignment_for_question, pool_effective_config
    questions={qid: pool_effective_config(template, assignment_for_question(db, template['id'], qid)) or q for qid,q in questions.items()}
    base = f' WHERE {RECORD_FILTER}'
    values = [template['id']]
    if question_id:
        base += " AND json_extract(t.body,'$.question_id')=?"
        values.append(question_id)
    if reviewer_id:
        base += " AND json_extract(t.body,'$.user_id')=?"
        values.append(reviewer_id)
    if round_number:
        # Single-reviewed legacy tasks have one possible round even if their allocation was removed.
        single_ids = [qid for qid, q in questions.items() if q.get('review_mode', 'single') == 'single']
        fallback = 'NULL'
        if single_ids:
            fallback = "CASE WHEN json_extract(t.body,'$.question_id') IN (" + ','.join('?' for _ in single_ids) + ') THEN 1 END'
            values.extend(single_ids)
        base += f" AND COALESCE(CAST(json_extract(t.body,'$.review_round') AS INTEGER),a.round,{fallback})=?"
        values.append(round_number)
    if text:
        base += " AND (instr(lower(t.id),?)>0 OR instr(lower(COALESCE(json_extract(s.body,'$.candidate_number'),'')),?)>0)"
        values.extend((text.lower(), text.lower()))

    total = db.execute('SELECT count(*) ' + RECORD_SOURCE + base, values).fetchone()[0]
    rows = db.execute("""SELECT t.body,COALESCE(u.name,json_extract(t.body,'$.reviewer_name')) AS reviewer_name,
        a.round,r.final_cents,r.submission_id IS NOT NULL AS has_result,
        json_extract(s.body,'$.candidate_number') AS candidate_number,
        json_extract(s.body,'$.template_id') AS current_template_id,
        (s.body::jsonb->'answer_slice_ids') #>> ARRAY[json_extract(t.body,'$.question_id')] AS answer_slice_id,
        COALESCE(jsonb_exists(s.body::jsonb->'subjective_overrides',json_extract(t.body,'$.question_id')),false) AS manual_final,
        json_extract(s.body,'$.status') AS submission_status, q.task_id AS queued,
        CASE WHEN r.final_cents IS NULL AND json_extract(s.body,'$.status')='ready' THEN (
            SELECT array_agg(CAST(v.body::jsonb #>> '{review_round}' AS INTEGER))
            FROM objects v WHERE v.kind='tasks' AND v.deleted=0
              AND v.body::jsonb #>> '{submission_id}'=s.id
              AND v.body::jsonb #>> '{question_id}'=json_extract(t.body,'$.question_id')
              AND v.body::jsonb #>> '{status}'='completed' AND v.body::jsonb #>> '{score_cents}' IS NOT NULL
        ) END AS completed_rounds
        """ + RECORD_SOURCE + base + ' ORDER BY t.rowid DESC LIMIT ? OFFSET ?',
        [*values, limit, (page - 1) * limit]).fetchall()
    reviewers = db.execute("""SELECT DISTINCT json_extract(t.body,'$.user_id') AS id,
        COALESCE(u.name,json_extract(t.body,'$.reviewer_name')) AS name
        FROM objects t LEFT JOIN users u ON u.id=json_extract(t.body,'$.user_id')
        WHERE t.kind='tasks' AND t.deleted=0 AND json_extract(t.body,'$.template_id')=?
          AND json_extract(t.body,'$.score_cents') IS NOT NULL ORDER BY name,id""", (template['id'],))
    assignments = assignments_for(db, template['id'])
    project_id = project_for(db, 'templates', template)
    project = get(db, project_id, 'projects') or {}
    locked = bool(group.get('frozen') or project.get('scans_purged') or (
        project_id and db.execute('SELECT 1 FROM deletion_locks WHERE project_id=?', (project_id,)).fetchone()))
    items = []
    for row in rows:
        task = json.loads(row['body'])
        question = questions.get(task['question_id'])
        pending_round = None
        if question and row['submission_status'] == 'ready' and row['final_cents'] is None:
            pending_round = pending_review_round(question, row['completed_rounds'] or (), row['has_result'])
        # A removed question can still have a score with useful historical context.
        actionable = not locked and row['submission_status'] == 'ready' and row['current_template_id'] == template['id'] and question is not None
        eligible = actionable and task['status'] == 'completed'
        items.append({
            'id': task['id'], 'submission_id': task['submission_id'], 'candidate_number': row['candidate_number'],
            'question_id': task['question_id'], 'question_label': question_label(question) if question else task['question_id'],
            'reviewer_id': task['user_id'], 'reviewer_name': row['reviewer_name'] or task['user_id'],
            'round': review_round(task, question or {'review_mode': 'unknown'}, row['round']),
            'status': task['status'], 'score': as_points(task['score_cents']), 'final_score': as_points(row['final_cents']),
            'pending_round': pending_round, 'manual_final': row['manual_final'],
            'scoring_mode': question.get('scoring_mode') if question else None, 'can_manage_answer': actionable, 'answer_slice_id': row['answer_slice_id'],
            'answer_image_url': f"/api/v1/analysis/groups/{group['id']}/answers/{task['submission_id']}/{task['question_id']}/image" if actionable else None,
            'score_revision': task.get('score_revision', 0), 'points': question['points'] if question else None,
            'step': question.get('step', .5) if question else None, 'queued': row['queued'] is not None,
            'can_edit': eligible and question.get('scoring_mode') != 'split', 'can_regrade': eligible and not row['manual_final'] and row['queued'] is None and reviewer_available(task, assignments.get(task['question_id'])),
        })
    return {'items': items, 'total': total, 'frozen': bool(group.get('frozen')),
            'questions': [{'id': qid, 'label': question_label(q)} for qid, q in questions.items()],
            'reviewers': [{'id': r['id'], 'label': r['name'] or r['id']} for r in reviewers if r['id']]}


def score_history(db, task_id):
    task = get(db, task_id, 'tasks') or {}
    rows = db.execute("""SELECT a.id,a.created,a.action,a.actor,a.body,u.name AS actor_name
        FROM business_audit a LEFT JOIN users u ON u.id=a.actor WHERE a.object_id=? ORDER BY a.rowid""", (task_id,))
    history = []
    previous = None
    previous_version = None
    for row in rows:
        snapshot = json.loads(row['body'])
        action = AUDIT_ACTIONS.get(row['action'])
        score = as_points(snapshot.get('score_cents'))
        if action is None:
            if row['action'] not in ('create', 'update') or snapshot.get('status') != 'completed' or score is None:
                continue
            version = (snapshot.get('score_revision'), score)
            if version == previous_version:
                continue
            action = 'score'
        details = snapshot.get('review_event') or {}
        history.append({
            'id': row['id'], 'action': action, 'score': score,
            'previous_score': details.get('previous_score', previous), 'final_score': snapshot.get('final_score'),
            'actor_id': row['actor'], 'actor_name': row['actor_name'] or (
                task.get('reviewer_name') if row['actor'] == task.get('user_id') else None),
            'reason': details.get('reason'),
            'created': bjt_iso(row['created']), 'can_restore': action != 'regrade' and score is not None,
        })
        if action != 'regrade':
            previous = score
            previous_version = (snapshot.get('score_revision'), score)
    return list(reversed(history))
