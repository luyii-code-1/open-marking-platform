from .lifecycle import RESULTS_REVIEW_GUIDE
from .merged_questions import label as question_label
import io
import json
import random
import secrets
import threading
import time
from decimal import Decimal
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from math import ceil
from PIL import Image
from pydantic import BaseModel, Field
from .db import connect, get, objects, put,find
from . import db as database
from .dependencies import user,admin,require,operation_note,grade_admin,system_admin
from .scoring import cents,final_score,objective_score
from .allocation import participants,ensure,allocate_arbitration,progress as allocation_progress,pools,allocation_mode,is_free_mode
from .exam_status import project_views

from .review_pools import (
    assignment_for_question,
    compute_final_pool_scores,
    persist_pool_results,
    pool_effective_config,
    pool_question_ids,
    pool_questions,
    result_columns_for_template,
    validate_sub_scores,
)

router=APIRouter(prefix='/api/v1')
REPORT_CATEGORIES={'scan':'卷面扫描问题','answer':'作答问题','other':'其他问题'}


def question_for(db,template_id,question_id):
    template=require(db,template_id,'templates')
    from .lifecycle import writable
    writable(db,'templates',template)
    question=next((q for q in template['questions'] if q['id']==question_id),None)
    if question is None: raise HTTPException(404,'题目不存在')
    return template,question


def own_task(db,identifier,current):
    task=require(db,identifier,'tasks')
    authorize_task(db,task,current)
    return task


def authorize_task(db,task,current):
    from .lifecycle import writable
    writable(db,'tasks',task)
    if current['role']!='admin' and task['user_id']!=current['id']: raise HTTPException(403,'无权访问该任务')


from .review_writes import submit as submit_write


def _attach_pool_meta(value, db, template=None, assignment=None):
    tid = value.get('template_id')
    qid = value.get('question_id')
    if assignment is None and tid and qid:
        assignment = assignment_for_question(db, tid, qid)
    if template is None and tid and assignment:
        template = get(db, tid, 'templates')
    cfg = pool_effective_config(template, assignment, db=db) if template and assignment else None
    if cfg:
        live_sync = value.get('status') != 'completed'
        value['question_ids'] = cfg['question_ids'] if live_sync else value.get('question_ids', cfg['question_ids'])
        if live_sync:
            value['scoring_mode'] = cfg['scoring_mode']
            if cfg['scoring_mode'] == 'split':
                value['split_items'] = cfg['split_items']
            else:
                value.pop('split_items', None)
            value['pool_points'] = cfg['points']
            value['pool_step'] = cfg['step']
            value['allocation_mode'] = allocation_mode(assignment)
        else:
            value.setdefault('scoring_mode', cfg['scoring_mode'])
            if cfg['scoring_mode'] == 'split':
                value.setdefault('split_items', cfg['split_items'])
            value.setdefault('pool_points', cfg['points'])
            value.setdefault('pool_step', cfg['step'])
            value.setdefault('allocation_mode', allocation_mode(assignment))
        value.setdefault('pool_label', cfg['label'])
        value.setdefault('review_mode', cfg['review_mode'])
    return value


def public_task(task,db=None,submission=None,group=None,review_role=None,template=None,assignment=None):
    value={k:v for k,v in task.items() if k not in ('student_id','candidate_number','regrade_position')}
    if db is not None:
        if review_role is None:
            if task.get('review_round') is not None:
                review_role='arbitration' if task['review_round']==3 else 'ordinary'
            else:
                allocated=db.execute('SELECT round FROM review_allocations WHERE submission_id=? AND question_id=? AND user_id=?',(task['submission_id'],task['question_id'],task['user_id'])).fetchone()
                review_role='arbitration' if allocated and allocated['round']==3 else 'ordinary'
        value['review_role']=review_role
        if submission is None:submission=get(db,task.get('submission_id'),'submissions') or {}
        if group is None:group=get(db,submission.get('group_id'),'groups') or {}
        if group.get('grade_id'):
            from .room_tags import view
            value.update(grade_id=group['grade_id'],grade_name=(get(db,group['grade_id'],'grades') or {}).get('name',''),room_tags=view(db,submission.get('room_tags',[])))
        _attach_pool_meta(value, db, template=template, assignment=assignment)
    return value


def tasks_for_answer(db, submission_id, question_id, completed_only=False):
    rows = db.execute("""SELECT body FROM (
        SELECT body,kind,deleted,rowid FROM objects WHERE body::jsonb #>> '{submission_id}'=?
          AND body::jsonb #>> '{question_id}'=? OFFSET 0
        ) answer WHERE kind='tasks' AND deleted=0 AND (NOT ? OR body::jsonb #>> '{status}'='completed')
        ORDER BY rowid""", (submission_id, question_id, completed_only))
    return [json.loads(row[0]) for row in rows]


def completed(db,submission_id,question_id):
    return sorted(tasks_for_answer(db,submission_id,question_id,completed_only=True),key=lambda t:t['created_at'])


def objective_selections(db,submission):
    answers={}
    for pid in submission.get('pages',[]):
        for qid,selected in require(db,pid,'pages').get('selections',{}).items():
            answers.setdefault(qid,set()).update(selected)
    answers.update({qid:set(selected) for qid,selected in submission.get('objective_overrides',{}).items()})
    return answers


def result_for(db,submission,question,scored_task=None,*,selections=None,completed_tasks=None):
    if submission['status']=='absent': return 0
    q_type = question.get('type', 'subjective')
    qid = question.get('anchor_id', question['id'])
    if q_type!='subjective':
        if not question.get('answer'):return None
        if qid in submission.get('objective_overrides',{}):return objective_score(submission['objective_overrides'][qid],question.get('answer',[]),question['points'],question.get('rule'))
        answers=selections if selections is not None else objective_selections(db,submission)
        return objective_score(answers.get(qid,()),question['answer'],question['points'],question.get('rule'))
    if (forced := submission.get('subjective_overrides', {}).get(qid)) is not None:
        return forced
    tasks=completed(db,submission['id'],qid) if completed_tasks is None else completed_tasks
    if scored_task is not None:
        for index, previous in enumerate(tasks):
            if previous['id'] == scored_task['id']:
                tasks[index] = scored_task
                break
        else:
            tasks.append(scored_task)
            tasks.sort(key=lambda task: task['created_at'])
    return adopted_score(question, tasks)


def adopted_score(question, tasks):
    ordinary = [t['score_cents'] for t in tasks if t.get('review_round') != 3]
    arbitration = [t['score_cents'] for t in tasks if t.get('review_round') == 3]
    scores = ordinary + arbitration if len(ordinary) >= 2 else ordinary
    return final_score(scores, question.get('review_mode', 'single'),
                       question.get('threshold', 0), question.get('threshold_inclusive', True))


@router.get('/tasks')
def tasks(current=Depends(user)):
    with connect() as db:
        return [public_task(t,db) for t in find(db,'tasks',user_id=current['id'],status='claimed')]


@router.get('/tasks/history')
def history(template_id:str|None=None,question_id:str|None=None,current=Depends(user)):
    with connect() as db:
        filters={'user_id':current['id'],'status':'completed'}
        if template_id:filters['template_id']=template_id
        if question_id:filters['question_id']=question_id
        output=[]
        for task in find(db,'tasks',**filters):
            final=db.execute('SELECT final_cents FROM review_results WHERE submission_id=? AND question_id=?',(task['submission_id'],task['question_id'])).fetchone()
            if final:task['final_score']=final[0]/100 if final[0] is not None else None
            output.append(public_task(task,db))
        return sorted(output,key=lambda t:(t['created_at'],t['id']))


def _group_lock_flags(group: dict) -> tuple[bool, bool]:
    published = bool(group.get('frozen'))
    reopened = bool(not published and group.get('reopened_at') and group.get('published_at'))
    return published, reopened

def _group_lock_dict(group: dict) -> dict[str, bool]:
    published, reopened = _group_lock_flags(group)
    return {'published': published, 'reopened': reopened}

def _ensure_group_unlocked(group: dict) -> None:
    if group.get('frozen'):
        raise HTTPException(409, f'成绩已锁定，{RESULTS_REVIEW_GUIDE}')

def _ensure_task_group_unlocked(db, task: dict) -> None:
    template, _ = question_for(db, task['template_id'], task['question_id'])
    _ensure_group_unlocked(require(db, template['group_id'], 'groups'))

def _notify_review_progress(request: Request | None, template_id: str | None, question_id: str | None) -> None:
    if request is None or not template_id or not question_id:
        return
    hub = getattr(request.app.state, 'event_hub', None) if request is not None else None
    if hub is not None and hasattr(hub, 'schedule_review_progress'):
        hub.schedule_review_progress(template_id, question_id, delay=0.05)


def _online_review_users(request: Request | None, template_id: str, question_id: str, target_qid: str | None = None) -> set[str] | None:
    if request is None:
        return None
    hub = getattr(request.app.state, 'event_hub', None) if request is not None else None
    if hub is None or not hasattr(hub, 'online_review_users'):
        return None
    users = set(hub.online_review_users(template_id, question_id))
    if target_qid and target_qid != question_id:
        users.update(hub.online_review_users(template_id, target_qid))
    return users


@router.get('/review-progress')
def progress(template_id:str,question_id:str,request:Request,current=Depends(user)):
    from .allocation import read_progress
    from .progress_cache import SharedProgress
    shared = None
    def read(db, prepare):
        nonlocal shared
        template,question=question_for(db,template_id,question_id)
        group=require(db,template['group_id'],'groups')
        assignment=assignment_for_question(db,template_id,question_id)
        assignments=[assignment] if assignment else []
        pool_cfg=pool_effective_config(template,assignment,db=db) if assignment else None
        effective_q = {**question, **pool_cfg} if pool_cfg else question
        target_qid = effective_q['id']
        if current['role']!='admin' and not any(current['id'] in participants(a) for a in assignments):
            if (template_id,target_qid) not in delegated_questions(db,current['id'],template_id=template_id,question_id=target_qid):
                raise HTTPException(403,'未分配此题')
        if shared is None:
            shared = SharedProgress(db, template_id, target_qid)
        if assignment:
            prepare(db, template, effective_q, assignment)
        count, finalized, all_final = shared.counts(db)
        active_submissions = 0
        if assignment and allocation_mode(assignment) != 'free':
            active_submissions = db.execute("""
                SELECT count(DISTINCT s.id)
                FROM objects task
                JOIN objects s ON s.id=json_extract(task.body,'$.submission_id')
                  AND s.deleted=0 AND json_extract(s.body,'$.status')='ready'
                LEFT JOIN review_results r ON r.submission_id=s.id AND r.question_id=?
                WHERE task.kind='tasks' AND task.deleted=0
                  AND json_extract(task.body,'$.template_id')=?
                  AND json_extract(task.body,'$.question_id')=?
                  AND json_extract(task.body,'$.status')='claimed'
                  AND COALESCE(json_extract(task.body,'$.expires_at')::double precision,0)>?
                  AND r.final_cents IS NULL
            """, (target_qid, template_id, target_qid, time.time())).fetchone()[0]
        mine=find(db,'tasks',user_id=current['id'],template_id=template_id,question_id=target_qid)
        regrade_ids = {row[0] for row in db.execute(
            'SELECT task_id FROM regrade_queue WHERE user_id=? AND template_id=? AND question_id=?',
            (current['id'], template_id, target_qid),
        )}
        objective=sum(1 for q in template['questions'] if q['type']!='subjective' and q.get('answer'))
        personal=next(iter(allocation_progress(db,template_id,target_qid,assignment,user_id=current['id'],review_mode=effective_q.get('review_mode','single'))),{}) if assignment else {}
        alloc_mode = allocation_mode(assignment) if assignment else 'equal'
        my_total=personal.get('ordinary_total',0)+personal.get('arbitration_total',0)
        completed_tasks = [task for task in mine if task['status'] == 'completed']
        my_completed = sum(task['id'] not in regrade_ids for task in completed_tasks)
        if alloc_mode == 'free':
            pool_total = personal.get('pool_total', 0)
            pool_completed = personal.get('pool_completed', 0)
            pool_limit = 100 if pool_completed >= pool_total else 99.9
            my_progress = min(pool_limit, round(100 * pool_completed / pool_total, 1)) if pool_total else 0
        else:
            progress_limit = 100 if my_completed >= my_total else 99.9
            my_progress = min(progress_limit, round(100 * my_completed / my_total, 1)) if my_total else 0
        my_completed_scores = [task['score_cents'] for task in completed_tasks if task.get('score_cents') is not None]
        my_average=round(sum(my_completed_scores)/len(my_completed_scores)/100,2) if my_completed_scores else None
        from .cache import cached_json

        def _compute_overall():
            all_tasks_rows=db.execute("""SELECT json_extract(body,'$.submission_id') AS sid, CAST(json_extract(body,'$.score_cents') AS INTEGER) AS cents
                FROM objects WHERE kind='tasks' AND deleted=0 AND json_extract(body,'$.template_id')=?
                AND json_extract(body,'$.question_id')=? AND json_extract(body,'$.status')='completed'""",(template_id,target_qid)).fetchall()
            sub_task_scores={}
            for sid_val,cents_val in all_tasks_rows:
                if sid_val and cents_val is not None:sub_task_scores.setdefault(sid_val,[]).append(cents_val)
            final_rows=db.execute("""SELECT r.submission_id, r.final_cents
                FROM review_results r JOIN objects s ON s.id=r.submission_id AND s.kind='submissions' AND s.deleted=0
                WHERE json_extract(s.body,'$.template_id')=? AND r.question_id=? AND r.final_cents IS NOT NULL""",(template_id,target_qid)).fetchall()
            sub_final={sid_val:cents_val for sid_val,cents_val in final_rows if sid_val}
            overall_values=[]
            for sid_val in set(sub_task_scores)|set(sub_final):
                if sid_val in sub_final:overall_values.append(sub_final[sid_val])
                else:
                    vals=sub_task_scores[sid_val]
                    if vals:overall_values.append(sum(vals)/len(vals))
            avg=round(sum(overall_values)/len(overall_values)/100,2) if overall_values else None
            return {'count': len(overall_values), 'avg': avg}

        overall_stats = cached_json(
            'review-progress-overall-v1',
            f'{template_id}:{target_qid}',
            ('tasks', 'review_results', 'submissions'),
            15,
            _compute_overall,
            skip=bool(getattr(db, '_touched_domains', None)),
        )
        overall_scored_count = overall_stats['count']
        overall_average = overall_stats['avg']
        can_arbitrate=bool(assignments and current['id'] in pools(assignments[-1])[1]) or personal.get('arbitration_total',0)>0
        online_users = _online_review_users(request, template_id, question_id, target_qid)
        online_count = len(online_users) if online_users is not None else None
        remaining_units = (
            personal.get('pool_pending', 0)
            if alloc_mode == 'free'
            else max(0, count - finalized)
        )
        if online_users is not None:
            from .realtime import _active_claiming_users
            active_online = len(online_users & _active_claiming_users(db, template_id, target_qid))
            online_in_progress = min(remaining_units, active_online)
        else:
            online_in_progress = None
        return {
            'ts': time.time(),
            **{'my_' + key: value for key, value in personal.items() if key not in ('user_id', 'allocation_mode', 'pool_total', 'pool_completed', 'pool_pending', 'pool_in_progress', 'pool_arbitration_pending')},
            'allocation_mode': alloc_mode,
            'scoring_mode': effective_q.get('scoring_mode', 'unified'),
            'split_items': effective_q.get('split_items', []),
            **({
                'pool_total': personal.get('pool_total', 0),
                'pool_completed': personal.get('pool_completed', 0),
                'pool_pending': personal.get('pool_pending', 0),
                'pool_in_progress': personal.get('pool_in_progress', 0),
                'pool_arbitration_pending': personal.get('pool_arbitration_pending', 0),
            } if alloc_mode == 'free' else {}),
            **({
                'online_reviewers': online_count,
                'online_in_progress': online_in_progress,
            } if online_count is not None else {}),
            'can_arbitrate': can_arbitrate,
            'my_regrade_pending': len(regrade_ids),
            'my_total': my_total,
            'my_completed': my_completed,
            'my_progress': my_progress,
            'my_in_progress': sum(t['status'] == 'claimed' and t['expires_at'] > time.time() for t in mine),
            'my_scored_count': len(my_completed_scores),
            'my_average': my_average,
            'overall_scored_count': overall_scored_count,
            'overall_average': overall_average,
            'total_submissions': count,
            'question_completed': finalized,
            'question_in_progress': active_submissions,
            'question_progress': round(100 * finalized / count, 1) if count else 0,
            'paper_progress': round(100 * (all_final + objective * count) / (len(template['questions']) * count), 1)
            if count and template['questions'] else 0,
            **_group_lock_dict(group),
        }
    result = read_progress(read)
    shared.publish()
    return result


@router.get('/review-allocation-progress')
def allocation_summary(template_id:str,current=Depends(grade_admin)):
    from .allocation import read_progress
    def read(db, prepare):
        template=require(db,template_id,'templates')
        regrades = {(row[0], row[1]): (row[2], row[3]) for row in db.execute("""
            SELECT q.question_id, q.user_id,
                   COUNT(*) FILTER (WHERE COALESCE(json_extract(t.body,'$.review_round')::int,a.round,1)<>3),
                   COUNT(*) FILTER (WHERE COALESCE(json_extract(t.body,'$.review_round')::int,a.round,1)=3)
            FROM regrade_queue q JOIN objects t ON t.id=q.task_id AND t.deleted=0 AND t.kind='tasks'
            LEFT JOIN review_allocations a ON a.template_id=q.template_id AND a.question_id=q.question_id
                AND a.submission_id=json_extract(t.body,'$.submission_id') AND a.user_id=q.user_id
            WHERE q.template_id=? AND json_extract(t.body,'$.status')='completed'
            GROUP BY q.question_id, q.user_id
            """, (template_id,))}
        rows=[]
        for assignment in find(db,'assignments',template_id=template_id):
            cfg=pool_effective_config(template,assignment,db=db)
            if not cfg:continue
            prepare(db,template,cfg,assignment)
            teachers=allocation_progress(db,template_id,cfg['anchor_id'],assignment,review_mode=cfg.get('review_mode','single'))
            for teacher in teachers:
                ordinary, arbitration = regrades.get((cfg['anchor_id'], teacher['user_id']), (0, 0))
                teacher.update(ordinary_regrade_pending=ordinary, arbitration_regrade_pending=arbitration)
            alloc_mode = allocation_mode(assignment)
            pool_meta = {}
            if alloc_mode == 'free' and teachers:
                pool_meta = {
                    'pool_total': teachers[0].get('pool_total', 0),
                    'pool_completed': teachers[0].get('pool_completed', 0),
                    'pool_pending': teachers[0].get('pool_pending', 0),
                    'pool_in_progress': teachers[0].get('pool_in_progress', 0),
                    'pool_arbitration_pending': teachers[0].get('pool_arbitration_pending', 0),
                }
            from .review_pools import pool_has_scores
            rows.append({
                'assignment_id': assignment['id'],
                'question_id': cfg['anchor_id'],
                'question_ids': cfg['question_ids'],
                'pool_label': cfg['label'],
                'scoring_mode': cfg['scoring_mode'],
                'scoring_mode_locked': pool_has_scores(db, template_id, cfg['question_ids']),
                'split_items': cfg['split_items'],
                'allocation_mode': alloc_mode,
                **pool_meta,
                'teachers': teachers,
            })
        return rows
    return read_progress(read)


class PlannedAssignment(BaseModel):
    question_id: str
    user_ids: list[str] = Field(default_factory=list)
    arbitrator_ids: list[str] = Field(default_factory=list)


class AssignmentPlan(BaseModel):
    template_id: str
    allocation_mode: str = 'equal'
    allow_overwrite: bool = True
    assignments: list[PlannedAssignment] = Field(min_length=1)


class AllocationModeBatchUpdate(BaseModel):
    template_id: str
    allocation_mode: str
    assignment_ids: list[str] | None = None


def assignment_template(db, template_id):
    template = require(db, template_id, 'templates')
    group = require(db, template['group_id'], 'groups')
    _ensure_group_unlocked(group)
    if group.get('template_id') != template['id']:
        raise HTTPException(409, '题卡版本已变更，请刷新后重新分配')
    if template.get('statistics_mode') or template.get('statistics_sheet'):
        raise HTTPException(422, '请选择考试题卡分配评阅')
    return template


@router.post('/assignments/auto')
def apply_assignment_plan(plan: AssignmentPlan, current=Depends(admin)):
    from .allocation import validate

    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        template = assignment_template(db, plan.template_id)

        questions = {q['id']: q for q in template['questions'] if q['type'] == 'subjective'}
        question_ids = {item.question_id for item in plan.assignments}
        if len(question_ids) != len(plan.assignments) or not question_ids <= questions.keys():
            raise HTTPException(422, '请选择当前题卡中不重复的主观题')
        existing = find(db, 'assignments', template_id=template['id'])
        if not plan.allow_overwrite and any(a['question_id'] in question_ids and a.get('user_ids') for a in existing):
            raise HTTPException(409, '预览中的题目已有分配，请重新生成预览')
        previous_by_qid = {a['question_id']: a for a in existing}

        teacher_ids = set().union(*(item.user_ids + item.arbitrator_ids for item in plan.assignments))
        if teacher_ids:
            active_ids = {row[0] for row in db.execute('SELECT id FROM users WHERE id=ANY(?::text[])', (list(teacher_ids),))}
            if teacher_ids != active_ids:
                raise HTTPException(422, '预览中的教师账号已变更，请重新选择')

        if plan.allocation_mode not in ('equal', 'free'):
            raise HTTPException(422, '任务分配模式无效')
        from .db import add_audit, mark_db_dirty
        applied_count = 0
        unassigned_count = 0
        for item in plan.assignments:
            question = questions[item.question_id]
            prev = previous_by_qid.get(item.question_id)
            if not item.user_ids:
                if prev:
                    active_tasks = [
                        t for t in find(db, 'tasks', template_id=template['id'], question_id=prev['question_id'])
                        if t.get('status') in ('claimed', 'completed', 'reported') or t.get('exception_assignment')
                    ]
                    if active_tasks:
                        raise HTTPException(409, f'第 {question.get("number")} 题已有评阅或领卷记录，无法退回未分配')
                    db.execute('UPDATE objects SET deleted=1 WHERE id=?', (prev['id'],))
                    db.execute('DELETE FROM review_allocations WHERE question_id=?', (prev['question_id'],))
                    db.execute('DELETE FROM allocation_state WHERE question_id=?', (prev['question_id'],))
                    db.execute('DELETE FROM regrade_queue WHERE question_id=?', (prev['question_id'],))
                    add_audit(db, current['id'], 'unassign', prev['id'], {'template_id': template['id'], 'question_id': prev['question_id']})
                    mark_db_dirty(db, 'assignments')
                    unassigned_count += 1
                continue
            members = item.user_ids + item.arbitrator_ids
            if len(set(members)) != len(members):
                raise HTTPException(422, '同一题的阅卷与仲裁教师须各自独立')
            if item.arbitrator_ids and question.get('review_mode') != 'double':
                raise HTTPException(422, '请为双评题指定仲裁教师')
            preserved = {}
            if prev:
                for key in ('question_ids', 'pool_name', 'scoring_mode', 'scoring_point_source', 'split_items', 'review_mode', 'threshold', 'threshold_inclusive'):
                    if key in prev:
                        preserved[key] = prev[key]
            value = {
                **preserved,
                **item.model_dump(),
                'template_id': template['id'],
                'arbitration_mode': 'weighted' if item.arbitrator_ids else ('random' if question.get('review_mode') == 'double' else 'weighted'),
                'allocation_mode': plan.allocation_mode,
            }
            if prev:
                value['id'] = prev['id']
            cfg = pool_effective_config(template, value, db=db) or question
            validate(value, cfg)
            assignment = put(db, 'assignments', value, current['id'], audit_details={'source': 'automatic', 'allocation_mode': plan.allocation_mode})
            ensure(db, template, cfg, assignment)
            applied_count += 1

    return {'count': applied_count, 'unassigned': unassigned_count}


@router.post('/assignments/allocation-mode')
def update_allocation_mode(body: AllocationModeBatchUpdate, current=Depends(admin)):
    if body.allocation_mode not in ('equal', 'free'):
        raise HTTPException(422, '任务分配模式无效')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        template = assignment_template(db, body.template_id)
        rows = find(db, 'assignments', template_id=template['id'])
        target_ids = set(body.assignment_ids) if body.assignment_ids else None
        updated = 0
        for item in rows:
            if target_ids is not None and item['id'] not in target_ids:
                continue
            cfg = pool_effective_config(template, item, db=db)
            if not cfg:
                continue
            if allocation_mode(item) == body.allocation_mode:
                continue
            next_item = {**item, 'allocation_mode': body.allocation_mode}
            saved = put(db, 'assignments', next_item, current['id'], audit_action='assignments.allocation-mode',
                        audit_details={'allocation_mode': body.allocation_mode})
            ensure(db, template, cfg, saved)
            updated += 1
        return {'updated': updated, 'allocation_mode': body.allocation_mode}


def delegated_questions(db, user_id, **filters):
    import re
    clauses = [
        "kind='tasks'",
        "deleted=0",
        "json_extract(body,'$.user_id')=?",
        "json_extract(body,'$.exception_assignment') IS NOT NULL",
        "json_extract(body,'$.status')!='invalidated'",
    ]
    params = [user_id]
    for key, value in filters.items():
        if not re.fullmatch('[a-z_]+', key):
            raise ValueError('查询字段无效')
        clauses.append(f"json_extract(body,'$.{key}')=?")
        params.append(value)
    rows = db.execute('SELECT body FROM objects WHERE ' + ' AND '.join(clauses), params)
    result = set()
    for row in rows:
        task = json.loads(row[0])
        if task.get('exception_assignment'):
            result.add((task['template_id'], task['question_id']))
    return result


def current_review_pool(db, template_id, question_id):
    assignment = assignment_for_question(db, template_id, question_id)
    return participants(assignment) if assignment else set()


_PERSONAL_PROJECT_ASSIGNMENTS = """
    FROM objects a
    JOIN objects t ON t.id=json_extract(a.body,'$.template_id') AND t.kind='templates' AND t.deleted=0
    JOIN objects g ON g.id=json_extract(t.body,'$.group_id') AND g.kind='groups' AND g.deleted=0
    JOIN objects s ON s.id=json_extract(g.body,'$.subject_id') AND s.kind='subjects' AND s.deleted=0
    JOIN objects p ON p.id=json_extract(s.body,'$.project_id') AND p.kind='projects' AND p.deleted=0
    WHERE a.kind='assignments' AND a.deleted=0
      AND (jsonb_exists(a.body::jsonb->'user_ids', ?) OR jsonb_exists(a.body::jsonb->'arbitrator_ids', ?)
           OR EXISTS (SELECT 1 FROM objects delegated WHERE delegated.kind='tasks' AND delegated.deleted=0
              AND json_extract(delegated.body,'$.user_id')=? AND json_extract(delegated.body,'$.template_id')=t.id
              AND json_extract(delegated.body,'$.question_id')=json_extract(a.body,'$.question_id')
              AND json_extract(delegated.body,'$.exception_assignment') IS NOT NULL
              AND json_extract(delegated.body,'$.status')!='invalidated'))
"""


@router.get('/review-projects')
def review_projects(current=Depends(user)):
    with connect() as db:
        db.execute('BEGIN')
        rows = db.execute("""SELECT p.id, json_extract(p.body,'$.name'), json_extract(p.body,'$.exam_status_mode'),
                   p.body::jsonb->'created_at', p.body::jsonb->'completed_at',
                   p.body::jsonb->'school_tags',
                   json_extract(s.body,'$.name'), t.id, count(*)
        """ + _PERSONAL_PROJECT_ASSIGNMENTS + ' GROUP BY p.id,p.body,s.id,s.body,t.id ORDER BY max(p.rowid) DESC,s.id,t.id',
            (current['id'], current['id'], current['id']))
        projects = {}
        for project_id, name, mode, created_at, completed_at, school_tags_raw, subject, template_id, count in rows:
            school_tags = json.loads(school_tags_raw) if isinstance(school_tags_raw, str) else (school_tags_raw or [])
            project = projects.setdefault(project_id, {
                'id': project_id, 'name': name, 'exam_status_mode': mode or 'auto',
                'created_at': created_at, 'completed_at': completed_at,
                'school_tags': school_tags,
                'subjects': [], 'template_ids': [], 'question_count': 0,
            })
            if subject not in project['subjects']:
                project['subjects'].append(subject)
            project['template_ids'].append(template_id)
            project['question_count'] += count
        if not projects:
            return []
        subjects = [dict(row) for row in db.execute("""
            SELECT id, json_extract(body,'$.project_id') AS project_id
            FROM objects WHERE kind='subjects' AND deleted=0 AND json_extract(body,'$.project_id')=ANY(?::text[])
        """, (list(projects),))]
        cards = [dict(row) for row in db.execute("""
            SELECT json_extract(body,'$.subject_id') AS subject_id, json_extract(body,'$.frozen') AS frozen
            FROM objects WHERE kind='groups' AND deleted=0 AND json_extract(body,'$.subject_id')=ANY(?::text[])
        """, ([s['id'] for s in subjects],))]
        return project_views(db, projects.values(), subjects, cards)


def personal_task_summary(db, current, project_id, prepare):
    rows=[]
    if project_id is None:
        delegated=delegated_questions(db,current['id'])
        scoped = ((a, {}) for a in objects(db, 'assignments') if current['id'] in participants(a)
                  or (a['template_id'],a['question_id']) in delegated)
    else:
        matches = db.execute("""
            SELECT a.body, json_extract(s.body,'$.name'),
                   (SELECT json_extract(gr.body,'$.name') FROM objects gr
                    WHERE gr.id=json_extract(g.body,'$.grade_id') AND gr.kind='grades' AND gr.deleted=0),
                   json_extract(g.body,'$.name'), g.body
        """ + _PERSONAL_PROJECT_ASSIGNMENTS + ' AND p.id=? ORDER BY s.rowid,g.rowid,a.rowid',
            (current['id'], current['id'], current['id'], project_id))
        scoped = ((json.loads(body), {'project_id': project_id, 'subject_name': subject, 'grade_name': grade,
                   'card_name': card, **_group_lock_dict(json.loads(group_body or '{}'))})
                  for body, subject, grade, card, group_body in matches)
    templates = {}
    for assignment, context in scoped:
        tid = assignment['template_id']
        if tid not in templates:
            templates[tid] = get(db, tid, 'templates')
        template = templates[tid]
        cfg = pool_effective_config(template, assignment, db=db) if template else None
        if not cfg:continue
        prepare(db,template,cfg,assignment)
        personal=allocation_progress(db,template['id'],cfg['anchor_id'],assignment,user_id=current['id'],review_mode=cfg.get('review_mode','single'))
        if not personal:continue
        if context:
            from .subject_sections import question_sections, section_summary
            matched_sections = []
            seen_sec = set()
            for q_member in cfg['members']:
                for sec in question_sections(template, q_member):
                    if sec['key'] not in seen_sec:
                        seen_sec.add(sec['key'])
                        matched_sections.append(sec)
            context.update(template_name=template.get('name') or context['card_name'] or '题卡', question_label=cfg['label'],
                           points=cfg['points'], review_mode=cfg['review_mode'],
                           question_ids=cfg['question_ids'], scoring_mode=cfg['scoring_mode'], split_items=cfg['split_items'],
                           subject_sections=matched_sections, template_subject_sections=section_summary(template))
        rows.append({**context,**personal[0],'template_id':template['id'],'question_id':cfg['anchor_id'],
                     'can_arbitrate':current['id'] in pools(assignment)[1] or personal[0]['arbitration_total']>0})
    return rows


@router.get('/review-task-progress')
def task_summary(project_id: str | None = None, current=Depends(user)):
    from .allocation import read_progress
    return read_progress(lambda db, prepare: personal_task_summary(db, current, project_id, prepare))


_PREFETCH_TTL_SECONDS = 300.0
_PREFETCH_MAX_RECORDS = 20000
_PREFETCH_LOCK = threading.Lock()
_PREFETCH_RECORDS: dict[str, dict] = {}
_PREFETCH_BY_SCOPE: dict[tuple[str, str, str, str], str] = {}


def _prune_prefetch_locked(now: float) -> None:
    expired = [tok for tok, rec in _PREFETCH_RECORDS.items() if rec['expires_at'] <= now]
    for tok in expired:
        rec = _PREFETCH_RECORDS.pop(tok, None)
        if rec:
            scope = (rec['user_id'], rec['claim_session'], rec['template_id'], rec['question_id'])
            if _PREFETCH_BY_SCOPE.get(scope) == tok:
                _PREFETCH_BY_SCOPE.pop(scope, None)
    if len(_PREFETCH_RECORDS) > _PREFETCH_MAX_RECORDS:
        overflow = sorted(_PREFETCH_RECORDS.items(), key=lambda pair: pair[1]['expires_at'])
        for tok, rec in overflow[:len(_PREFETCH_RECORDS) - _PREFETCH_MAX_RECORDS]:
            _PREFETCH_RECORDS.pop(tok, None)
            scope = (rec['user_id'], rec['claim_session'], rec['template_id'], rec['question_id'])
            if _PREFETCH_BY_SCOPE.get(scope) == tok:
                _PREFETCH_BY_SCOPE.pop(scope, None)


def _store_prefetch_record(user_id: str, claim_session: str, template_id: str, question_id: str,
                           submission_id: str, review_round: int, *, task_id: str | None = None,
                           regrading: bool = False, answer_slice_id: str | None = None) -> dict:
    now = time.time()
    token = secrets.token_urlsafe(24)
    scope = (user_id, claim_session, template_id, question_id)
    record = {
        'token': token,
        'user_id': user_id,
        'claim_session': claim_session,
        'template_id': template_id,
        'question_id': question_id,
        'submission_id': submission_id,
        'review_round': review_round,
        'task_id': task_id,
        'regrading': bool(regrading),
        'answer_slice_id': answer_slice_id,
        'expires_at': now + _PREFETCH_TTL_SECONDS,
    }
    with _PREFETCH_LOCK:
        _prune_prefetch_locked(now)
        previous = _PREFETCH_BY_SCOPE.get(scope)
        if previous:
            _PREFETCH_RECORDS.pop(previous, None)
        _PREFETCH_BY_SCOPE[scope] = token
        _PREFETCH_RECORDS[token] = record
    return record


def _get_prefetch_record(token: str, user_id: str) -> dict:
    now = time.time()
    with _PREFETCH_LOCK:
        _prune_prefetch_locked(now)
        rec = _PREFETCH_RECORDS.get(token)
    if not rec or rec['expires_at'] <= now:
        raise HTTPException(404, '预加载记录已失效')
    if rec['user_id'] != user_id:
        raise HTTPException(403, '无权访问该预加载记录')
    return rec


def _peek_prefetch_submission(token: str, user_id: str, template_id: str, question_id: str) -> str | None:
    now = time.time()
    with _PREFETCH_LOCK:
        _prune_prefetch_locked(now)
        rec = _PREFETCH_RECORDS.get(token)
    if not rec or rec['expires_at'] <= now or rec['user_id'] != user_id:
        return None
    if rec['template_id'] != template_id or rec['question_id'] != question_id:
        return None
    return rec['submission_id']


def _consume_prefetch_record(token: str | None, user_id: str, claim_session: str | None,
                             template_id: str, question_id: str, submission_id: str | None = None) -> None:
    now = time.time()
    with _PREFETCH_LOCK:
        _prune_prefetch_locked(now)
        if token:
            rec = _PREFETCH_RECORDS.get(token)
            if rec and rec['user_id'] == user_id:
                _PREFETCH_RECORDS.pop(token, None)
                scope = (rec['user_id'], rec['claim_session'], rec['template_id'], rec['question_id'])
                if _PREFETCH_BY_SCOPE.get(scope) == token:
                    _PREFETCH_BY_SCOPE.pop(scope, None)
        if claim_session and submission_id:
            scope = (user_id, claim_session, template_id, question_id)
            scoped_token = _PREFETCH_BY_SCOPE.get(scope)
            scoped_rec = _PREFETCH_RECORDS.get(scoped_token) if scoped_token else None
            if scoped_rec and scoped_rec['submission_id'] == submission_id:
                _PREFETCH_RECORDS.pop(scoped_token, None)
                _PREFETCH_BY_SCOPE.pop(scope, None)


def authorize_prefetch_record(db, rec: dict, current: dict):
    if rec['user_id'] != current['id']:
        raise HTTPException(403, '无权访问该预加载记录')
    template, raw_question = question_for(db, rec['template_id'], rec['question_id'])
    _ensure_group_unlocked(require(db, template['group_id'], 'groups'))
    assignment = assignment_for_question(db, rec['template_id'], rec['question_id'])
    if not assignment or not is_free_mode(assignment):
        raise HTTPException(404, '预加载记录已失效')
    question = pool_effective_config(template, assignment, db=db) or raw_question
    qid = question['id']
    if current['id'] not in participants(assignment):
        if (template['id'], qid) not in delegated_questions(db, current['id'], template_id=template['id'], question_id=qid):
            raise HTTPException(403, '尚未分配该题')
    ordinary, arbiters = pools(assignment)
    if rec.get('review_round') == 3:
        if current['id'] not in set(arbiters) and not rec.get('task_id'):
            raise HTTPException(403, '无权访问该仲裁作答')
    elif current['id'] not in set(ordinary) and not rec.get('task_id'):
        raise HTTPException(403, '尚未分配该题')
    submission = get(db, rec['submission_id'], 'submissions')
    if not submission or submission.get('template_id') != template['id'] or submission.get('status') != 'ready' or submission.get('identity_review'):
        raise HTTPException(404, '预加载答卷已不可用')
    return submission, template, question, assignment


def _free_mode_arb_candidates(db, tid, qid, uid, held_list, now, *, exclude_ids=(), limit=50):
    salt = uuid4().hex
    excl_list = list(exclude_ids)
    return db.execute('''
        SELECT s.body, COALESCE(tc.my_skipped, 0) AS my_skipped FROM objects s
        CROSS JOIN LATERAL (
            SELECT count(*) FILTER (WHERE t.body::jsonb #>> '{status}'='completed'
                       AND COALESCE((t.body::jsonb #>> '{review_round}')::int, 1) <> 3) AS ord_completed,
                   count(*) FILTER (WHERE t.body::jsonb #>> '{status}'='completed'
                       AND COALESCE((t.body::jsonb #>> '{review_round}')::int, 1) = 3) AS arb_completed,
                   count(*) FILTER (WHERE t.body::jsonb #>> '{status}'='claimed'
                       AND (t.body::jsonb #>> '{expires_at}')::double precision > ?
                       AND COALESCE((t.body::jsonb #>> '{review_round}')::int, 1) = 3
                       AND t.body::jsonb #>> '{user_id}' <> ?) AS arb_other_live,
                   bool_or(t.body::jsonb #>> '{user_id}'=? AND (
                       t.body::jsonb #>> '{status}' IN ('completed','reported')
                       OR t.id=ANY(?::text[])
                       OR (t.body::jsonb #>> '{status}' IN ('skipped','invalidated') AND EXISTS (
                           SELECT 1 FROM objects e WHERE e.kind='exceptions' AND e.deleted=0
                             AND e.body::jsonb #>> '{task_id}'=t.id AND e.body::jsonb #>> '{kind}'='exception'
                             AND e.body::jsonb #>> '{status}'='open'))
                   )) AS my_blocked,
                   max((t.body::jsonb #>> '{skipped_at}')::double precision) FILTER (
                       WHERE t.body::jsonb #>> '{user_id}'=? AND t.body::jsonb #>> '{status}'='skipped'
                         AND COALESCE((t.body::jsonb #>> '{review_round}')::int, 1) = 3) AS my_skipped
            FROM (SELECT id,body,kind,deleted FROM objects
                  WHERE body::jsonb #>> '{submission_id}'=s.id
                    AND body::jsonb #>> '{question_id}'=? OFFSET 0) t
            WHERE t.kind='tasks' AND t.deleted=0
        ) tc
        WHERE s.kind='submissions' AND s.deleted=0
          AND s.body::jsonb #>> '{template_id}'=?
          AND s.body::jsonb #>> '{status}'='ready'
          AND (s.body::jsonb->'identity_review' IS NULL OR s.body::jsonb->'identity_review' IN ('null'::jsonb, 'false'::jsonb))
          AND NOT (s.id = ANY(?::text[]))
          AND NOT COALESCE(jsonb_exists(s.body::jsonb->'subjective_overrides', ?), false)
          AND NOT EXISTS (SELECT 1 FROM review_results r WHERE r.submission_id=s.id AND r.question_id=? AND r.final_cents IS NOT NULL)
          AND tc.ord_completed = 2 AND tc.arb_completed = 0 AND tc.arb_other_live = 0
          AND tc.my_blocked IS NOT TRUE
        ORDER BY COALESCE(tc.my_skipped, 0), md5(? || s.id)
        LIMIT ?
    ''', (now, uid, uid, held_list, uid, qid, tid, excl_list, qid, qid, salt, limit)).fetchall()


def _free_mode_ord_candidates(db, tid, qid, uid, held_list, slots, now, *, exclude_ids=(), limit=50):
    salt = uuid4().hex
    excl_list = list(exclude_ids)
    return db.execute('''
        SELECT s.body, COALESCE(tc.my_skipped, 0) AS my_skipped FROM objects s
        CROSS JOIN LATERAL (
            SELECT count(*) FILTER (WHERE t.body::jsonb #>> '{status}'='completed'
                       AND COALESCE((t.body::jsonb #>> '{review_round}')::int, 1) <> 3) AS ord_completed,
                   count(*) FILTER (WHERE t.body::jsonb #>> '{status}'='claimed'
                       AND (t.body::jsonb #>> '{expires_at}')::double precision > ?
                       AND COALESCE((t.body::jsonb #>> '{review_round}')::int, 1) <> 3) AS ord_live,
                   bool_or(t.body::jsonb #>> '{user_id}'=? AND (
                       t.body::jsonb #>> '{status}' IN ('completed','reported')
                       OR t.id=ANY(?::text[])
                       OR (t.body::jsonb #>> '{status}' IN ('skipped','invalidated') AND EXISTS (
                           SELECT 1 FROM objects e WHERE e.kind='exceptions' AND e.deleted=0
                             AND e.body::jsonb #>> '{task_id}'=t.id AND e.body::jsonb #>> '{kind}'='exception'
                             AND e.body::jsonb #>> '{status}'='open'))
                   )) AS my_blocked,
                   bool_or(t.body::jsonb #>> '{user_id}' <> ?
                       AND t.body::jsonb #>> '{exception_assignment}' IS NOT NULL
                       AND t.body::jsonb #>> '{status}' IN ('assigned','skipped','expired','claimed')) AS other_delegated,
                   max((t.body::jsonb #>> '{skipped_at}')::double precision) FILTER (
                       WHERE t.body::jsonb #>> '{user_id}'=? AND t.body::jsonb #>> '{status}'='skipped') AS my_skipped
            FROM (SELECT id,body,kind,deleted FROM objects
                  WHERE body::jsonb #>> '{submission_id}'=s.id
                    AND body::jsonb #>> '{question_id}'=? OFFSET 0) t
            WHERE t.kind='tasks' AND t.deleted=0
        ) tc
        WHERE s.kind='submissions' AND s.deleted=0
          AND s.body::jsonb #>> '{template_id}'=?
          AND s.body::jsonb #>> '{status}'='ready'
          AND (s.body::jsonb->'identity_review' IS NULL OR s.body::jsonb->'identity_review' IN ('null'::jsonb, 'false'::jsonb))
          AND NOT (s.id = ANY(?::text[]))
          AND NOT COALESCE(jsonb_exists(s.body::jsonb->'subjective_overrides', ?), false)
          AND NOT EXISTS (SELECT 1 FROM review_results r WHERE r.submission_id=s.id AND r.question_id=? AND r.final_cents IS NOT NULL)
          AND tc.my_blocked IS NOT TRUE
          AND tc.other_delegated IS NOT TRUE
          AND tc.ord_completed + tc.ord_live < ?
        ORDER BY COALESCE(tc.my_skipped, 0), md5(? || s.id)
        LIMIT ?
    ''', (now, uid, held_list, uid, uid, qid, tid, excl_list, qid, qid, slots, salt, limit)).fetchall()


def _check_free_arb_submission(db, submission, question, uid, held, now):
    qid = question['id']
    if not submission or submission.get('status') != 'ready' or submission.get('identity_review'):
        return None
    if result_for(db, submission, question) is not None:
        return None
    relevant = tasks_for_answer(db, submission['id'], qid)
    ord_done = [t for t in relevant if t['status'] == 'completed' and t.get('review_round') != 3]
    arb_done = [t for t in relevant if t['status'] == 'completed' and t.get('review_round') == 3]
    arb_live = [t for t in relevant if t['status'] == 'claimed' and t['expires_at'] > now and t.get('review_round') == 3 and t['user_id'] != uid]
    if len(ord_done) != 2 or arb_done or arb_live:
        return None
    if any(t['user_id'] == uid and (t['status'] in ('completed', 'reported') or t['id'] in held or (t['status'] in ('skipped', 'invalidated') and open_exception_report(db, t['id']))) for t in relevant):
        return None
    return relevant


def _check_free_ord_submission(db, submission, question, uid, held, slots, arbiter_set, now):
    qid = question['id']
    if not submission or submission.get('status') != 'ready' or submission.get('identity_review'):
        return None
    if result_for(db, submission, question) is not None:
        return None
    relevant = tasks_for_answer(db, submission['id'], qid)
    if any(t['user_id'] != uid and t.get('exception_assignment') and t['status'] in ('assigned', 'skipped', 'expired', 'claimed') for t in relevant):
        return None
    if any(t['user_id'] == uid and (t['status'] in ('completed', 'reported') or t['id'] in held or (t['status'] in ('skipped', 'invalidated') and open_exception_report(db, t['id']))) for t in relevant):
        return None
    done_ord = [t for t in relevant if t['status'] == 'completed' and t.get('review_round') != 3]
    live_ord = [t for t in relevant if t['status'] == 'claimed' and t['expires_at'] > now and t.get('review_round') != 3]
    if len(done_ord) + len(live_ord) >= slots:
        return None
    used_reviewers = {t['user_id'] for t in done_ord} | {t['user_id'] for t in live_ord}
    if uid in used_reviewers:
        return None
    if slots == 2 and not (arbiter_set - used_reviewers - {uid}):
        return None
    taken_rounds = {t.get('review_round') for t in done_ord + live_ord if t.get('review_round') in (1, 2)}
    round_num = next((r for r in range(1, slots + 1) if r not in taken_rounds), 1)
    return relevant, round_num


def _pick_random_by_skip_order(rows):
    """Pick randomly from the lowest skip-timestamp group returned by SQL."""
    if not rows:
        return None
    first_skip = rows[0]['my_skipped']
    bucket = [r for r in rows if r['my_skipped'] == first_skip]
    return random.choice(bucket)


def _format_prefetch_payload(record: dict, question: dict) -> dict:
    return {
        'prefetch_token': record['token'],
        'template_id': record['template_id'],
        'question_id': record['question_id'],
        'question_ids': question.get('question_ids', [record['question_id']]),
        'submission_id': record['submission_id'],
        'review_round': record['review_round'],
        'review_role': 'arbitration' if record['review_round'] == 3 else 'ordinary',
        'task_id': record.get('task_id'),
        'regrading': record.get('regrading', False),
        'scoring_mode': question.get('scoring_mode', 'unified'),
        'split_items': question.get('split_items', []) if question.get('scoring_mode') == 'split' else [],
        'pool_points': question.get('points'),
        'pool_step': question.get('step'),
        'pool_label': question.get('label'),
        'review_mode': question.get('review_mode', 'single'),
        'allocation_mode': 'free',
        'expires_at': record['expires_at'],
        'image_manifest_url': f"/api/v1/tasks/prefetch/{record['token']}/image-manifest",
        'image_url': f"/api/v1/tasks/prefetch/{record['token']}/image",
    }


@router.post('/tasks/prefetch')
def prefetch_task(body: dict, current=Depends(user)):
    tid, qid = body.get('template_id'), body.get('question_id')
    if not isinstance(tid, str) or not isinstance(qid, str):
        raise HTTPException(422, '需要有效的题卡与题目编号')
    lease = body.get('claim_session')
    if lease is not None and (not isinstance(lease, str) or not 16 <= len(lease) <= 80):
        raise HTTPException(422, '阅卷窗口标识无效')
    claim_session = lease or ''
    held_raw = body.get('pending_task_ids', [])
    if not isinstance(held_raw, list) or any(not isinstance(v, str) for v in held_raw):
        raise HTTPException(422, '本地作答编号列表无效')
    held = set(held_raw)
    held_list = list(held)
    excl_raw = body.get('exclude_submission_ids', [])
    if not isinstance(excl_raw, list) or any(not isinstance(v, str) for v in excl_raw):
        raise HTTPException(422, '排除答卷编号列表无效')
    exclude_ids = set(excl_raw)
    with connect() as db:
        db.execute('BEGIN')
        template, raw_question = question_for(db, tid, qid)
        if raw_question['type'] != 'subjective':
            return JSONResponse(None)
        if require(db, template['group_id'], 'groups').get('frozen'):
            raise HTTPException(409, RESULTS_REVIEW_GUIDE)
        assignment = assignment_for_question(db, tid, qid)
        if not assignment or not is_free_mode(assignment):
            return JSONResponse(None)
        question = pool_effective_config(template, assignment, db=db) or raw_question
        pool_qid = question['id']
        uid = current['id']
        if uid not in participants(assignment):
            if (tid, pool_qid) not in delegated_questions(db, uid, template_id=tid, question_id=pool_qid):
                raise HTTPException(403, '尚未分配该题')
        now = time.time()
        review_mode = question.get('review_mode', 'single')
        slots = 2 if review_mode == 'double' else 1
        ordinary, arbiters = pools(assignment)
        ordinary_set, arbiter_set = set(ordinary), set(arbiters)
        single_pool = len(question.get('question_ids', [pool_qid])) == 1

        def _make_result(submission, round_num, *, task_id=None, regrading=False):
            slice_id = submission.get('answer_slice_ids', {}).get(pool_qid) if single_pool else None
            rec = _store_prefetch_record(
                uid, claim_session, tid, pool_qid, submission['id'], round_num,
                task_id=task_id, regrading=regrading, answer_slice_id=slice_id,
            )
            return JSONResponse(_format_prefetch_payload(rec, question), headers={'Cache-Control': 'private, no-store'})

        # 1. Pending arbitration papers take top priority.
        arb_candidates = _free_mode_arb_candidates(db, tid, pool_qid, uid, held_list, now, exclude_ids=exclude_ids, limit=50) if (review_mode == 'double' and uid in arbiter_set) else []
        valid_arb = []
        for row in arb_candidates:
            sub = json.loads(row['body'])
            if _check_free_arb_submission(db, sub, question, uid, held, now) is not None:
                valid_arb.append((row['my_skipped'], sub))
        if valid_arb:
            min_skip = valid_arb[0][0]
            chosen_sub = random.choice([s for sk, s in valid_arb if sk == min_skip])
            return _make_result(chosen_sub, 3)

        # 2. Regrade queue (when no pending arbitration blocks it).
        queued = db.execute('SELECT task_id,position FROM regrade_queue WHERE user_id=? AND template_id=? AND question_id=? ORDER BY position,task_id', (uid, tid, pool_qid)).fetchall()
        for row in queued:
            if row[0] in held:
                continue
            task = get(db, row[0], 'tasks')
            if not task or task['status'] != 'completed':
                continue
            if task['submission_id'] in exclude_ids:
                continue
            if open_exception_report(db, task['id']):
                continue
            sub = get(db, task['submission_id'], 'submissions')
            if not sub or sub.get('status') != 'ready' or sub.get('identity_review'):
                continue
            return _make_result(sub, task.get('review_round') or 1, task_id=task['id'], regrading=True)

        # 3. Existing unexpired claimed task not excluded by caller.
        existing = find(db, 'tasks', user_id=uid, template_id=tid, question_id=pool_qid, status='claimed')
        for task in existing:
            if task['expires_at'] <= now or task['id'] in held or task['submission_id'] in exclude_ids:
                continue
            sub = get(db, task['submission_id'], 'submissions')
            if not sub or sub.get('status') != 'ready' or sub.get('identity_review') or result_for(db, sub, question) is not None:
                continue
            rnd = task.get('review_round') or 1
            allowed_pool = (rnd == 3 and uid in arbiter_set) or (rnd != 3 and uid in ordinary_set) or bool(task.get('exception_assignment'))
            if allowed_pool:
                return _make_result(sub, rnd, task_id=task['id'])

        # 4. Delegated exception task targeting this teacher.
        delegated = [
            t for t in find(db, 'tasks', user_id=uid, template_id=tid, question_id=pool_qid)
            if t.get('exception_assignment') and t['status'] in ('assigned', 'skipped', 'expired')
            and t['id'] not in held and t['submission_id'] not in exclude_ids
        ]
        for dtask in sorted(delegated, key=lambda t: (t.get('skipped_at') or 0, t['created_at'])):
            sub = get(db, dtask['submission_id'], 'submissions')
            if not sub or sub.get('status') != 'ready' or sub.get('identity_review') or result_for(db, sub, question) is not None:
                continue
            if open_exception_report(db, dtask['id']):
                continue
            relevant = tasks_for_answer(db, sub['id'], pool_qid)
            done_ord = [t for t in relevant if t['status'] == 'completed' and t.get('review_round') != 3]
            rnd = dtask.get('review_round') or (3 if review_mode == 'double' and len(done_ord) >= 2 else (1 if not done_ord else 2))
            return _make_result(sub, rnd, task_id=dtask['id'])

        # 5. Ordinary shared free pool: genuine random draw (parallel prefetch allowed).
        if uid not in ordinary_set:
            return JSONResponse(None)
        ord_rows = _free_mode_ord_candidates(db, tid, pool_qid, uid, held_list, slots, now, exclude_ids=exclude_ids, limit=50)
        valid_ord = []
        for row in ord_rows:
            sub = json.loads(row['body'])
            checked = _check_free_ord_submission(db, sub, question, uid, held, slots, arbiter_set, now)
            if checked is not None:
                _, round_num = checked
                valid_ord.append((row['my_skipped'], sub, round_num))
        if not valid_ord:
            return JSONResponse(None)
        min_skip = valid_ord[0][0]
        chosen_sub, chosen_round = random.choice([(s, r) for sk, s, r in valid_ord if sk == min_skip])
        return _make_result(chosen_sub, chosen_round)


@router.get('/tasks/prefetch/{token}/image-manifest')
def prefetch_image_manifest(token: str, current=Depends(user)):
    from .review_images import prefetch_manifest
    rec = _get_prefetch_record(token, current['id'])
    return JSONResponse(prefetch_manifest(rec, current), headers={'Cache-Control': 'private, no-store'})


@router.get('/tasks/prefetch/{token}/image-source/{index}')
def prefetch_image_source(token: str, index: int, version: str = '', current=Depends(user)):
    from .review_images import prefetch_proxy
    rec = _get_prefetch_record(token, current['id'])
    return prefetch_proxy(rec, index, version, current)


@router.get('/tasks/prefetch/{token}/image')
def prefetch_image(token: str, request: Request, current=Depends(user)):
    rec = _get_prefetch_record(token, current['id'])
    with connect() as db:
        submission, template, question, assignment = authorize_prefetch_record(db, rec, current)
        members = pool_questions(template, assignment) if assignment else [question]
        answer = get(db, rec.get('answer_slice_id'), 'answer-slices')
        if len(members) > 1:
            answer = None
    return render_answer_image(submission, template, question, answer, member_questions=members, accept=request.headers.get('accept', ''))


@router.get('/tasks/{identifier}')
def details(identifier:str,current=Depends(user)):
    with connect() as db: return public_task(own_task(db,identifier,current),db)


@router.post('/tasks/claim')
async def claim(body: dict, request: Request):
    result = await submit_write(request, claim_in_transaction, body)
    if isinstance(result, dict):
        _notify_review_progress(request, result.get('template_id') or body.get('template_id'), result.get('question_id') or body.get('question_id'))
    return JSONResponse(result)


def _claim_free_mode_in_transaction(db, template, question, assignment, current, held, *, preferred_submission_id=None):
    """Dynamic shared-pool claim for allocation_mode='free' (single & double review + arbitration)."""
    tid, qid, uid = template['id'], question['id'], current['id']
    now = time.time()
    review_mode = question.get('review_mode', 'single')
    slots = 2 if review_mode == 'double' else 1
    ordinary, arbiters = pools(assignment)
    ordinary_set, arbiter_set = set(ordinary), set(arbiters)
    held_list = list(held)
    had_preferred = bool(preferred_submission_id)

    def _finish(result, matched=False):
        if result is None or not had_preferred:
            return result
        return {**result, 'preferred_matched': bool(matched)}

    def _issue_claim(submission, round_num, assigned=None, relevant=None):
        relevant = relevant if relevant is not None else tasks_for_answer(db, submission['id'], qid)
        for stale in relevant:
            if stale['status'] == 'claimed' and stale['expires_at'] <= now:
                stale['status'] = 'expired'
                put(db, 'tasks', stale, uid)
        from .answer_slices import sync
        submission = sync(db, submission, template, uid)
        clean_regions = [{k: v for k, v in r.items() if k != '_source_question_id'} for r in question['regions']]
        task = assigned or {
            'id': str(uuid4()),
            'template_id': tid,
            'question_id': qid,
            'question_ids': question.get('question_ids', [qid]),
            'submission_id': submission['id'],
            'student_id': submission['student_id'],
            'student_name': '匿名作答',
            'user_id': uid,
            'created_at': now,
            'score': None,
            'final_score': None,
            'regions': clean_regions,
        }
        if assigned and task['status'] != 'assigned':
            task['score_revision'] = task.get('score_revision', 0) + 1
        task.update(status='claimed', expires_at=now + 900, review_round=round_num)
        task['answer_slice_id'] = submission.get('answer_slice_ids', {}).get(qid) if len(question.get('question_ids', [qid])) == 1 else None
        task['image_url'] = f"/api/v1/tasks/{task['id']}/image"
        return public_task(put(db, 'tasks', task, uid), db, submission=submission, template=template, assignment=assignment)

    # 1. Check whether any arbitration paper is currently claimable by this teacher.
    arb_candidates = _free_mode_arb_candidates(db, tid, qid, uid, held_list, now, limit=50) if (review_mode == 'double' and uid in arbiter_set) else []
    arbitration_pending = len(arb_candidates) > 0

    # 2. Regrade queue (when no pending arbitration takes priority).
    queued = db.execute('SELECT task_id,position FROM regrade_queue WHERE user_id=? AND template_id=? AND question_id=? ORDER BY position,task_id', (uid, tid, qid)).fetchall()
    if not arbitration_pending:
        regrade_rows = []
        for row in queued:
            if row[0] in held:
                continue
            task = require(db, row[0], 'tasks')
            if task['status'] == 'completed':
                if open_exception_report(db, task['id']):
                    continue
                regrade_rows.append((row, task))
            else:
                db.execute('DELETE FROM regrade_queue WHERE task_id=?', (row[0],))
        if regrade_rows:
            chosen_row, chosen_task = next(
                ((r, t) for r, t in regrade_rows if preferred_submission_id and t['submission_id'] == preferred_submission_id),
                regrade_rows[0],
            )
            matched = bool(preferred_submission_id and chosen_task['submission_id'] == preferred_submission_id)
            if chosen_task.get('regrade_position') != chosen_row['position']:
                chosen_task = put(db, 'tasks', {**chosen_task, 'regrade_position': chosen_row['position'],
                                                'score_revision': chosen_task.get('score_revision', 0) + 1},
                                  uid, audit_action='review.regrade-claim')
            return _finish(public_task({**chosen_task, 'regrading': True}, db), matched=matched)

    # 3. Resume existing live claim (expire stale claims so other pool members can pick them up).
    existing = find(db, 'tasks', user_id=uid, template_id=tid, question_id=qid, status='claimed')
    live_claims = []
    for task in existing:
        if task['expires_at'] <= now:
            task['status'] = 'expired'
            put(db, 'tasks', task, uid)
            continue
        if task['id'] in held:
            continue
        sub = get(db, task['submission_id'], 'submissions')
        if not sub or sub.get('status') != 'ready' or sub.get('identity_review') or result_for(db, sub, question) is not None:
            retire_review_task(db, task, uid)
            continue
        rnd = task.get('review_round') or 1
        allowed_pool = (rnd == 3 and uid in arbiter_set) or (rnd != 3 and uid in ordinary_set) or bool(task.get('exception_assignment'))
        if not allowed_pool:
            retire_review_task(db, task, uid)
            continue
        if arbitration_pending and rnd != 3:
            continue
        live_claims.append((task, sub))
    if live_claims:
        chosen_task, chosen_sub = next(
            ((t, s) for t, s in live_claims if preferred_submission_id and t['submission_id'] == preferred_submission_id),
            live_claims[0],
        )
        matched = bool(preferred_submission_id and chosen_task['submission_id'] == preferred_submission_id)
        chosen_task['expires_at'] = now + 900
        return _finish(public_task(put(db, 'tasks', chosen_task, uid), db, submission=chosen_sub, template=template, assignment=assignment), matched=matched)

    # 4. Priority arbitration claim in free mode (honor preferred submission first via FIFO).
    if arbitration_pending:
        if preferred_submission_id:
            pref_sub = get(db, preferred_submission_id, 'submissions')
            if pref_sub and pref_sub.get('template_id') == tid:
                pref_rel = _check_free_arb_submission(db, pref_sub, question, uid, held, now)
                if pref_rel is not None:
                    return _finish(_issue_claim(pref_sub, 3, relevant=pref_rel), matched=True)
        for row in arb_candidates:
            submission = json.loads(row['body'])
            if preferred_submission_id and submission['id'] == preferred_submission_id:
                continue
            relevant = _check_free_arb_submission(db, submission, question, uid, held, now)
            if relevant is not None:
                return _finish(_issue_claim(submission, 3, relevant=relevant), matched=False)

    # 5. Delegated exception assignment directly targeted to this teacher.
    delegated = sorted([
        t for t in find(db, 'tasks', user_id=uid, template_id=tid, question_id=qid)
        if t.get('exception_assignment') and t['status'] in ('assigned', 'skipped', 'expired') and t['id'] not in held
    ], key=lambda t: (t.get('skipped_at') or 0, t['created_at']))
    if preferred_submission_id:
        delegated.sort(key=lambda t: 0 if t['submission_id'] == preferred_submission_id else 1)
    for dtask in delegated:
        sub = get(db, dtask['submission_id'], 'submissions')
        if not sub or sub.get('status') != 'ready' or sub.get('identity_review') or result_for(db, sub, question) is not None:
            continue
        relevant = tasks_for_answer(db, sub['id'], qid)
        if open_exception_report(db, dtask['id']):
            continue
        done_ord = [t for t in relevant if t['status'] == 'completed' and t.get('review_round') != 3]
        rnd = dtask.get('review_round') or (3 if review_mode == 'double' and len(done_ord) >= 2 else (1 if not done_ord else 2))
        matched = bool(preferred_submission_id and sub['id'] == preferred_submission_id)
        return _finish(_issue_claim(sub, rnd, assigned=dtask, relevant=relevant), matched=matched)

    # 6. Dynamic claim from shared ordinary free pool (strict FIFO contention check).
    if uid not in ordinary_set:
        return None
    if preferred_submission_id:
        pref_sub = get(db, preferred_submission_id, 'submissions')
        if pref_sub and pref_sub.get('template_id') == tid:
            checked = _check_free_ord_submission(db, pref_sub, question, uid, held, slots, arbiter_set, now)
            if checked is not None:
                pref_rel, pref_round = checked
                return _finish(_issue_claim(pref_sub, pref_round, relevant=pref_rel), matched=True)

    exclude_ids = (preferred_submission_id,) if preferred_submission_id else ()
    ord_rows = _free_mode_ord_candidates(db, tid, qid, uid, held_list, slots, now, exclude_ids=exclude_ids, limit=50)
    for row in ord_rows:
        submission = json.loads(row['body'])
        checked = _check_free_ord_submission(db, submission, question, uid, held, slots, arbiter_set, now)
        if checked is None:
            continue
        relevant, round_num = checked
        return _finish(_issue_claim(submission, round_num, relevant=relevant), matched=False)
    return None


def claim_in_transaction(db, prepared, current, body):
    lease = body.get('claim_session')
    if lease is not None and (not isinstance(lease, str) or not 16 <= len(lease) <= 80):
        raise HTTPException(422, '阅卷窗口标识无效')
    preferred_submission_id = body.get('preferred_submission_id')
    if preferred_submission_id is not None and (not isinstance(preferred_submission_id, str) or not 1 <= len(preferred_submission_id) <= 128):
        raise HTTPException(422, '预加载答卷标识无效')
    prefetch_token = body.get('prefetch_token')
    if prefetch_token is not None and (not isinstance(prefetch_token, str) or not 1 <= len(prefetch_token) <= 128):
        raise HTTPException(422, '预加载凭证无效')
    tid, qid = body.get('template_id'), body.get('question_id')
    if prefetch_token and not preferred_submission_id and isinstance(tid, str) and isinstance(qid, str):
        preferred_submission_id = _peek_prefetch_submission(prefetch_token, current['id'], tid, qid)
    result = _claim_in_transaction(db, prepared, current, body, preferred_submission_id=preferred_submission_id)
    if result and lease and result.get('status') == 'claimed':
        task = require(db, result['id'], 'tasks')
        put(db, 'tasks', {**task, 'claim_session': lease}, current['id'])
        result = {**result, 'claim_session': lease}
    if prefetch_token or (result and result.get('submission_id')):
        _consume_prefetch_record(
            prefetch_token,
            current['id'],
            lease,
            (result or {}).get('template_id') or (tid if isinstance(tid, str) else ''),
            (result or {}).get('question_id') or (qid if isinstance(qid, str) else ''),
            (result or {}).get('submission_id'),
        )
    return result


@router.post('/tasks/release')
def release_claims(body: dict, request: Request, current=Depends(user)):
    lease = body.get('claim_session')
    keep = body.get('keep_task_ids', [])
    target_ids = body.get('task_ids')
    if (not isinstance(lease, str) or not 16 <= len(lease) <= 80
            or not isinstance(keep, list) or len(keep) > 500
            or any(not isinstance(i, str) for i in keep)
            or (target_ids is not None and (not isinstance(target_ids, list) or len(target_ids) > 500
                                            or any(not isinstance(i, str) for i in target_ids)))):
        raise HTTPException(422, '阅卷释放参数无效')
    target_set = set(target_ids) if target_ids is not None else None
    released = []
    touched_scopes = set()
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        filters = {'user_id': current['id'], 'status': 'claimed'}
        for key in ('template_id', 'question_id'):
            value = body.get(key)
            if value is not None:
                if not isinstance(value, str):
                    raise HTTPException(422, '题卡或题目标识无效')
                filters[key] = value
        for task in find(db, 'tasks', **filters):
            if task.get('claim_session') != lease or task['id'] in keep:
                continue
            if target_set is not None and task['id'] not in target_set:
                continue
            # A committed score or a resumed regrade is never abandoned here.
            if task.get('score') is not None or db.execute('SELECT 1 FROM scores WHERE task_id=? LIMIT 1', (task['id'],)).fetchone():
                continue
            put(db, 'tasks', {**task, 'status': 'expired', 'expires_at': 0,
                              'released_at': time.time()}, current['id'], audit_action='review.release')
            released.append(task['id'])
            if task.get('template_id') and task.get('question_id'):
                touched_scopes.add((task['template_id'], task['question_id']))
    for tid, qid in touched_scopes:
        _notify_review_progress(request, tid, qid)
    return {'released_task_ids': released}


def _claim_in_transaction(db, prepared, current, body, *, preferred_submission_id=None):
    held=body.get('pending_task_ids',[])
    if not isinstance(held,list) or any(not isinstance(value,str) for value in held):
        raise HTTPException(422,'本地作答编号列表无效')
    held=set(held)
    tid, qid = body.get('template_id'), body.get('question_id')
    if not isinstance(tid, str) or not isinstance(qid, str):
        raise HTTPException(422, '需要有效的题卡与题目编号')
    key = ('claim', tid, qid)
    config = prepared.get(key)
    if config is None:
        template, raw_question = question_for(db, tid, qid)
        if raw_question['type'] != 'subjective':
            raise HTTPException(422, '客观题由系统给分')
        if require(db, template['group_id'], 'groups').get('frozen'):
            raise HTTPException(409, RESULTS_REVIEW_GUIDE)
        assignment = assignment_for_question(db, tid, qid)
        if not assignment:
            raise HTTPException(409, '请先配置阅卷教师')
        question = pool_effective_config(template, assignment, db=db) or raw_question
        config = template, question, assignment, participants(assignment)
    template, question, assignment, teachers = config
    qid = question['id']
    if current['id'] not in teachers:
        if (tid,qid) not in delegated_questions(db,current['id'],template_id=tid,question_id=qid):
            raise HTTPException(403, '尚未分配该题')
    if key not in prepared:
        ensure(db, template, question, assignment)
        prepared[key] = config
    if is_free_mode(assignment):
        return _claim_free_mode_in_transaction(db, template, question, assignment, current, held, preferred_submission_id=preferred_submission_id)
    arbitration_pending = False
    if question.get('review_mode') == 'double':
        allocate_arbitration(db, template, question, assignment)
        arbitration_pending = db.execute("""SELECT 1 FROM review_allocations a JOIN objects s ON s.id=a.submission_id
            WHERE a.user_id=? AND a.question_id=? AND a.template_id=? AND a.round=3 AND s.deleted=0
            AND json_extract(s.body,'$.status')='ready'
            AND NOT EXISTS (SELECT 1 FROM review_results r WHERE r.submission_id=a.submission_id
                AND r.question_id=a.question_id AND r.final_cents IS NOT NULL)
            AND NOT EXISTS (
                SELECT 1 FROM objects t INDEXED BY object_task_answer WHERE t.kind='tasks' AND t.deleted=0
                AND json_extract(t.body,'$.submission_id')=+a.submission_id AND json_extract(t.body,'$.question_id')=a.question_id
                AND json_extract(t.body,'$.status')='completed' AND json_extract(t.body,'$.user_id')=a.user_id) LIMIT 1""",
            (current['id'], qid, tid)).fetchone() is not None
    queued=db.execute('SELECT task_id,position FROM regrade_queue WHERE user_id=? AND template_id=? AND question_id=? ORDER BY position,task_id',(current['id'],template['id'],question['id'])).fetchall()
    # Each pending ID still belongs to its teacher. Both regrades and ordinary
    # claims must pass over these papers until their local score arrives.
    for row in ([] if arbitration_pending else queued):
        if row[0] in held:continue
        task=require(db,row[0],'tasks')
        if task['status']=='completed':
            if open_exception_report(db,task['id']):continue
            # A new queue entry (or a skip) invalidates the old claim immediately.
            # Only the first claim issues a fresh revision to existing v1 clients.
            if task.get('regrade_position') != row['position']:
                task = put(db, 'tasks', {**task, 'regrade_position': row['position'],
                                         'score_revision': task.get('score_revision', 0) + 1},
                           current['id'], audit_action='review.regrade-claim')
            return public_task({**task,'regrading':True},db)
        db.execute('DELETE FROM regrade_queue WHERE task_id=?',(row[0],))
    existing=find(db,'tasks',user_id=current['id'],template_id=template['id'],question_id=question['id'],status='claimed')
    for task in existing:
        if task['user_id']==current['id'] and task['question_id']==question['id'] and task['status']=='claimed':
            if task['expires_at']>time.time():
                if task['id'] in held:continue
                allocated=db.execute('SELECT round FROM review_allocations WHERE submission_id=? AND question_id=? AND user_id=?',(task['submission_id'],question['id'],current['id'])).fetchone()
                if not allocated or task.get('review_round') not in (None, allocated['round']):
                    retire_review_task(db, task, current['id'])
                    continue
                if arbitration_pending and allocated['round']!=3:continue
                task['review_round']=allocated['round']
                task['expires_at']=time.time()+900
                return public_task(put(db,'tasks',task,current['id']),db)
            task['status']='expired';put(db,'tasks',task,current['id'])
    # OFFSET 0 keeps the correlated lookup from flattening into a join scanning the
    # whole exam before PostgreSQL has statistics on newly assigned papers.
    rows=db.execute('''WITH assigned AS MATERIALIZED (
            SELECT submission_id, question_id, template_id, user_id, round
            FROM review_allocations WHERE user_id=? AND question_id=? AND template_id=?
        )
        SELECT s.body, a.round FROM assigned a
        CROSS JOIN LATERAL (
            SELECT body,kind,deleted FROM objects WHERE id=a.submission_id OFFSET 0
        ) s
        CROSS JOIN LATERAL (
            SELECT count(*) FILTER (WHERE t.body::jsonb #>> '{status}'='completed') AS completed,
                   bool_or(t.body::jsonb #>> '{user_id}'=a.user_id AND
                       (t.body::jsonb #>> '{status}' IN ('completed','reported') OR t.id=ANY(?::text[])
                        OR (t.body::jsonb #>> '{status}' IN ('skipped','invalidated') AND EXISTS (
                            SELECT 1 FROM objects e WHERE e.kind='exceptions' AND e.deleted=0
                              AND e.body::jsonb #>> '{task_id}'=t.id AND e.body::jsonb #>> '{kind}'='exception'
                              AND e.body::jsonb #>> '{status}'='open')))) AS held,
                   count(*) FILTER (WHERE t.body::jsonb #>> '{status}'='claimed'
                       AND (t.body::jsonb #>> '{expires_at}')::double precision>?) AS live,
                   max((t.body::jsonb #>> '{skipped_at}')::double precision) FILTER (
                       WHERE t.body::jsonb #>> '{user_id}'=a.user_id AND t.body::jsonb #>> '{status}'='skipped') AS skipped
            FROM (SELECT id,body,kind,deleted FROM objects
                  WHERE body::jsonb #>> '{submission_id}'=a.submission_id
                    AND body::jsonb #>> '{question_id}'=a.question_id OFFSET 0) t
            WHERE t.kind='tasks' AND t.deleted=0
        ) task_counts
        WHERE s.kind='submissions' AND s.deleted=0 AND s.body::jsonb #>> '{template_id}'=a.template_id
          AND s.body::jsonb #>> '{status}'='ready'
          AND (a.round<3 OR task_counts.completed=2) AND task_counts.held IS NOT TRUE
          AND task_counts.live+task_counts.completed <
              CASE WHEN ?='single' THEN 1 WHEN task_counts.completed<2 THEN 2 ELSE 3 END
          AND NOT EXISTS (SELECT 1 FROM review_results r WHERE r.submission_id=a.submission_id
              AND r.question_id=a.question_id AND r.final_cents IS NOT NULL)
        ORDER BY a.round DESC, COALESCE(task_counts.skipped,0)
        LIMIT 1''',(current['id'],qid,tid,list(held),time.time(),question.get('review_mode','single'))).fetchall()
    for row in rows:
        submission=json.loads(row['body'])
        relevant=tasks_for_answer(db,submission['id'],question['id'])
        if any(t['user_id']==current['id'] and t['status']=='completed' for t in relevant): continue
        if result_for(db,submission,question) is not None: continue
        done=[t for t in relevant if t['status']=='completed']
        live=[t for t in relevant if t['status']=='claimed' and t['expires_at']>time.time()]
        slots=1 if question.get('review_mode','single')=='single' else (2 if len(done)<2 else 3)
        if len(done)+len(live)>=slots: continue
        for stale in relevant:
            if stale['status']=='claimed' and stale['expires_at']<=time.time():
                stale['status']='expired'; put(db,'tasks',stale,current['id'])
        from .answer_slices import sync
        submission=sync(db,submission,template,current['id'])
        assigned=next((t for t in relevant if t['user_id']==current['id'] and t.get('exception_assignment')
                       and t['status'] in ('assigned','skipped','expired','claimed')),None)
        clean_regions = [{k: v for k, v in r.items() if k != '_source_question_id'} for r in question['regions']]
        task=assigned or {'id':str(uuid4()),'template_id':template['id'],'question_id':question['id'],'question_ids':question.get('question_ids',[question['id']]),'submission_id':submission['id'],'student_id':submission['student_id'],'student_name':'匿名作答','user_id':current['id'],'created_at':time.time(),'score':None,'final_score':None,'regions':clean_regions}
        if assigned and task['status']!='assigned':task['score_revision']=task.get('score_revision',0)+1
        task.update(status='claimed',expires_at=time.time()+900,review_round=row['round'])
        task['answer_slice_id']=submission.get('answer_slice_ids',{}).get(question['id']) if len(question.get('question_ids',[question['id']]))==1 else None
        task['image_url']=f"/api/v1/tasks/{task['id']}/image"
        return public_task(put(db,'tasks',task,current['id']),db,submission=submission,template=template,assignment=assignment)
    return None


@router.post('/tasks/{identifier}/score')
async def score(identifier: str, body: dict, request: Request):
    result = await submit_write(request, score_in_transaction, identifier, body)
    if isinstance(result, dict):
        _notify_review_progress(request, result.get('template_id'), result.get('question_id'))
    return JSONResponse(result)


def review_amount(value):
    try:
        amount=cents(value)
        if Decimal(str(value))!=Decimal(amount)/100:raise ValueError
        return amount
    except (ValueError,TypeError,ArithmeticError):raise HTTPException(422,'分值无效')


def score_in_transaction(db, prepared, current, identifier, body):
    amount=review_amount(body.get('score'))
    key=str(body.get('idempotency_key',''))
    if not 1<=len(key)<=200: raise HTTPException(422,'需要提交幂等编号')
    row=db.execute("""
        SELECT t.body, s.body AS submission, k.task_id AS prior_task, k.score AS prior_score,
               q.position AS regrade_position,
               r.final_cents, (SELECT round FROM review_allocations a
                WHERE a.submission_id=json_extract(t.body,'$.submission_id') AND a.question_id=json_extract(t.body,'$.question_id')
                  AND a.user_id=json_extract(t.body,'$.user_id') LIMIT 1) AS review_round
        FROM objects t LEFT JOIN objects s ON s.id=json_extract(t.body,'$.submission_id')
            AND s.kind='submissions' AND s.deleted=0
        LEFT JOIN scores k ON k.user_id=? AND k.idempotency_key=?
        LEFT JOIN regrade_queue q ON q.task_id=t.id
        LEFT JOIN review_results r ON r.submission_id=s.id AND r.question_id=json_extract(t.body,'$.question_id')
        WHERE t.id=? AND t.kind='tasks' AND t.deleted=0
        """,(current['id'],key,identifier)).fetchone()
    if row is None:raise HTTPException(404,'记录不存在')
    task=json.loads(row['body'])
    authorize_task(db,task,current)
    if current['role'] != 'admin' and task['user_id'] != current['id']:
        raise HTTPException(403, '无权评阅该任务')
    submission=json.loads(row['submission']) if row['submission'] is not None else None
    round_number = task.get('review_round') or row['review_round']
    review_role='arbitration' if round_number==3 else 'ordinary'
    if task['status']=='invalidated':
        if submission and task['question_id'] in submission.get('subjective_overrides', {}):
            raise HTTPException(409,'本题已核定采用分')
        raise HTTPException(409,'该评阅任务已作废，请重新领取')
    if row['prior_task'] is not None:
        if row['prior_task']!=identifier or row['prior_score']!=amount: raise HTTPException(409,'提交编号已用于其他评分')
        return {**public_task(task,db,submission=submission,review_role=review_role),'accepted_operation':{'id':key,'score':amount/100}}
    if submission and submission.get('identity_review'):
        raise HTTPException(409,'该题卡正在核对考生身份或科目标签，已暂停批阅；本地评分请保留至核对完成')
    config_key = ('score', task['template_id'], task['question_id'])
    config = prepared.get(config_key)
    if config is None:
        template, raw_question = question_for(db, task['template_id'], task['question_id'])
        assignment = assignment_for_question(db, task['template_id'], task['question_id'])
        question = pool_effective_config(template, assignment, db=db) if assignment else raw_question
        group = require(db, template['group_id'], 'groups')
        config = prepared[config_key] = template, question, assignment, group
    template, question, assignment, group = config
    _ensure_group_unlocked(group)
    if task['status'] not in ('claimed','completed') or (task['status']=='claimed' and task['expires_at']<time.time()): raise HTTPException(409,'任务已失效，请重新领取')
    if task['status'] == 'claimed':
        if assignment and is_free_mode(assignment):
            ordinary_pool, arbiter_pool = pools(assignment)
            if current['role'] != 'admin' and not task.get('exception_assignment'):
                if round_number == 3:
                    if current['id'] not in arbiter_pool:
                        raise HTTPException(403, '您已移出本题仲裁池')
                elif current['id'] not in ordinary_pool:
                    raise HTTPException(403, '您已移出本题阅卷池')
            if submission is not None:
                done_others = [t for t in completed(db, submission['id'], question['id']) if t['id'] != task['id']]
                if round_number == 3:
                    ord_done = [t for t in done_others if t.get('review_round') != 3]
                    arb_done = [t for t in done_others if t.get('review_round') == 3]
                    if len(ord_done) != 2 or arb_done or any(t['user_id'] == task['user_id'] for t in ord_done):
                        raise HTTPException(409, '该仲裁任务已变更或已完成，请重新领取')
                else:
                    slots = 2 if question.get('review_mode', 'single') == 'double' else 1
                    ord_done = [t for t in done_others if t.get('review_round') != 3]
                    if len(ord_done) >= slots or any(t['user_id'] == task['user_id'] for t in ord_done):
                        raise HTTPException(409, '该答卷已被其他教师评阅完成，请领取下一份')
        elif question.get('review_mode') == 'double' or round_number is not None:
            if row['review_round'] is None or row['review_round'] != round_number:
                raise HTTPException(409, '该评次分配已变更，请重新领取')
    if 'offline_protocol' in body and (type(body['offline_protocol']) is not int or body['offline_protocol']!=1):
        raise HTTPException(422,'离线评分协议不受支持')
    if row['regrade_position'] is not None:
        if task.get('regrade_position') != row['regrade_position'] or 'base_score_revision' not in body:
            raise HTTPException(409, '重阅安排已更新，请重新领取后提交，本地评分已保留')
    if 'offline_protocol' in body or 'base_score_revision' in body:
        revision=body.get('base_score_revision')
        if type(revision) is not int or revision<0:raise HTTPException(422,'缺少有效的评分版本')
        if revision!=task.get('score_revision',0):raise HTTPException(409,'评分已在其他窗口更新，本地记录已保留，请核对后再评阅')
    if submission is None:raise HTTPException(404,'记录不存在')
    if question['id'] in submission.get('subjective_overrides', {}):raise HTTPException(409,'本题已核定采用分')
    if task['status'] == 'completed' and current['role'] != 'admin' and not task.get('exception_assignment'):
        pool_key = ('rescore-pool', task['template_id'], task['question_id'])
        if pool_key not in prepared:
            prepared[pool_key] = current_review_pool(db, task['template_id'], task['question_id'])
        if current['id'] not in prepared[pool_key]:
            raise HTTPException(403, '您已移出本题阅卷池')
    if task.get('exception_report_id') and open_exception_report(db,identifier):raise HTTPException(409,'该作答正在核查')
    validate_review_amount(question, amount)
    sub_cents = validate_sub_scores(question, body.get('sub_scores'), amount) if question.get('scoring_mode') == 'split' else None
    tasks_list = completed(db, submission['id'], question['id'])
    scored_task = {**task, 'score_cents': amount, 'review_round': round_number,
                   **({'sub_scores_cents': sub_cents} if sub_cents is not None else {})}
    for index, previous in enumerate(tasks_list):
        if previous['id'] == scored_task['id']:
            tasks_list[index] = scored_task
            break
    else:
        tasks_list.append(scored_task)
        tasks_list.sort(key=lambda item: item['created_at'])
    if (forced := submission.get('subjective_overrides', {}).get(question['id'])) is not None:
        final_total, final_sub = forced, None
    else:
        final_total, final_sub = compute_final_pool_scores(question, tasks_list)
    task=save_review_score(db, task, submission, question, current['id'], key, amount, final_total,
                           previous_final=row['final_cents'], round_number=round_number,
                           sub_scores_cents=sub_cents, template=template, assignment=assignment, final_sub=final_sub)
    return {**public_task(task,db,submission=submission,group=group,review_role=review_role,template=template,assignment=assignment),'accepted_operation':{'id':key,'score':amount/100}}


def validate_review_amount(question, amount):
    if not 0 <= amount <= cents(question['points']):
        raise HTTPException(422, '分值超出范围')
    step = cents(question.get('step', .5))
    if step <= 0 or amount % step:
        raise HTTPException(422, '分值不符合评分步长')


def store_review_result(db, submission_id, question_id, final, *, clear_sub_scores=True):
    if clear_sub_scores:
        db.execute(
            'INSERT INTO review_results(submission_id,question_id,final_cents,sub_scores_json) VALUES(?,?,?,NULL) '
            'ON CONFLICT(submission_id,question_id) DO UPDATE SET final_cents=excluded.final_cents, sub_scores_json=NULL',
            (submission_id, question_id, final),
        )
    else:
        db.execute(
            'INSERT INTO review_results(submission_id,question_id,final_cents) VALUES(?,?,?) '
            'ON CONFLICT(submission_id,question_id) DO UPDATE SET final_cents=excluded.final_cents',
            (submission_id, question_id, final),
        )


def retire_review_task(db, task, actor, *, audit_action=None, audit_details=None):
    db.execute('DELETE FROM regrade_queue WHERE task_id=?', (task['id'],))
    if task['status'] != 'invalidated':
        put(db, 'tasks', {**task, 'status': 'invalidated', 'invalidated_at': time.time()}, actor,
            audit_action=audit_action, audit_details=audit_details)


def set_subjective_override(db, submission, question, tasks, actor, amount, previous_final, reason, **context):
    from .review_pools import clear_pool_results
    if question.get('scoring_mode') == 'split':
        raise HTTPException(422, '分项给分池须通过分项评阅提交完整得分，当前核定入口不支持单独修改总分')
    question_id = question.get('anchor_id', question['id'])
    pool_qids = set(question.get('question_ids') or [question_id])
    override = {k: v for k, v in submission.get('subjective_overrides', {}).items() if k not in pool_qids}
    override[question_id] = amount
    put(db, 'submissions', {**submission, 'subjective_overrides': override}, actor,
        audit_action='review.force-final', audit_details={'question_id': question_id, 'previous_final': previous_final,
                                                          'score_cents': amount, 'reason': reason, **context})
    clear_pool_results(db, submission['id'], question, amount, clear_sub_scores=True)
    for task in tasks:
        if task['status'] == 'completed':
            db.execute('DELETE FROM regrade_queue WHERE task_id=?', (task['id'],))
        else:
            retire_review_task(db, task, actor)


def save_review_score(db, task, submission, question, actor, key, amount, final, *,
                      previous_final, round_number, action='score', reason=None,
                      operation_id=None, history_id=None, sub_scores_cents=None,
                      template=None, assignment=None, final_sub=None):
    details = {'previous_score': task.get('score'),
               'previous_final': previous_final / 100 if previous_final is not None else None,
               'reason': reason, 'operation_id': operation_id, 'history_id': history_id}
    task = {**task, 'status': 'completed', 'score_cents': amount, 'score': amount / 100,
            'score_revision': task.get('score_revision', 0) + 1,
            'final_score': final / 100 if final is not None else None}
    if sub_scores_cents is not None:
        task['sub_scores_cents'] = sub_scores_cents
        task['sub_scores'] = {k: v / 100 for k, v in sub_scores_cents.items()}
    else:
        task.pop('sub_scores_cents', None)
        task.pop('sub_scores', None)
    task.pop('regrade_position', None)
    if round_number is not None:
        task['review_round'] = round_number
    if assignment is not None and template is not None:
        persist_pool_results(db, submission['id'], template, assignment, question, final, final_sub)
    else:
        store_review_result(db,submission['id'],question['id'],final)
    put(db, 'tasks', task, actor, audit_action=f'review.{action}', audit_details={'review_event': details})
    if final is not None and question.get('review_mode') == 'double':
        # Withdraw the in-flight arbitration and its seat together. Completed
        # arbitration scores remain historical records when ordinary scores change.
        withdrawn = db.execute("""DELETE FROM review_allocations WHERE submission_id=? AND question_id=? AND round=3
            AND NOT EXISTS (
                SELECT 1 FROM objects t WHERE t.kind='tasks' AND t.deleted=0
                AND json_extract(t.body,'$.submission_id')=review_allocations.submission_id
                AND json_extract(t.body,'$.question_id')=review_allocations.question_id
                AND json_extract(t.body,'$.user_id')=review_allocations.user_id
                AND json_extract(t.body,'$.status')='completed'
            ) RETURNING user_id""", (submission['id'], question['id'])).fetchone()
        if withdrawn:
            for pending in tasks_for_answer(db, submission['id'], question['id']):
                if (pending['user_id'] == withdrawn['user_id'] and pending.get('review_round') in (None, 3)
                        and pending['status'] not in ('completed', 'invalidated')):
                    retire_review_task(db, pending, actor, audit_action='review.withdraw-arbitration')
        elif assignment and is_free_mode(assignment):
            for pending in tasks_for_answer(db, submission['id'], question['id']):
                if pending.get('review_round') == 3 and pending['status'] not in ('completed', 'invalidated'):
                    retire_review_task(db, pending, actor, audit_action='review.withdraw-arbitration')
    db.execute('INSERT INTO scores VALUES(?,?,?,?,?)', (str(uuid4()), task['id'], actor, amount, key))
    db.execute('DELETE FROM regrade_queue WHERE task_id=?', (task['id'],))
    return task


@router.get('/review/offline-capabilities')
def offline_capabilities(current=Depends(user)):
    return {'protocols':[1],'score_revision':True}


@router.post('/tasks/{identifier}/regrade-from')
def regrade_from(identifier:str,body:dict,current=Depends(user)):
    note = operation_note(body)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        first=own_task(db,identifier,current)
        if first['user_id']!=current['id'] or first['status']!='completed':raise HTTPException(409,'请选择本人已完成的一份评分')
        template,_=question_for(db,first['template_id'],first['question_id'])
        _ensure_group_unlocked(require(db,template['group_id'],'groups'))
        assigned = current['role'] == 'admin' or current['id'] in current_review_pool(db, template['id'], first['question_id'])
        if not assigned and not first.get('exception_assignment'):
            raise HTTPException(403, '您已移出本题阅卷池，无法加入重阅队列')
        tasks=sorted(find(db,'tasks',user_id=current['id'],template_id=template['id'],question_id=first['question_id'],status='completed'),key=lambda t:(t['created_at'],t['id']))
        tasks=[t for t in tasks if (t['created_at'],t['id'])>=(first['created_at'],first['id'])
               and (assigned or t.get('exception_assignment'))]
        forced={row[0] for row in db.execute("""SELECT id FROM objects WHERE kind='submissions' AND deleted=0
            AND json_extract(body,'$.template_id')=? AND jsonb_exists(body::jsonb->'subjective_overrides',?)""",
            (template['id'],first['question_id']))}
        if first['submission_id'] in forced:raise HTTPException(409,'本题已核定采用分')
        tasks=[t for t in tasks if t['submission_id'] not in forced]
        position=time.time_ns()
        for i,task in enumerate(tasks):
            db.execute('INSERT INTO regrade_queue VALUES(?,?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET position=excluded.position',(task['id'],current['id'],template['id'],first['question_id'],position+i))
        put(db,'regrade-events',{'task_id':identifier,'template_id':template['id'],'question_id':first['question_id'],'user_id':current['id'],'reason':note,'count':len(tasks)},current['id'],audit_action='review.regrade-request')
        return {'queued':len(tasks)}


@router.post('/tasks/{identifier}/skip')
def skip(identifier:str,request:Request,current=Depends(user)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        task=own_task(db,identifier,current)
        _ensure_task_group_unlocked(db,task)
        if task['status']=='reported':return public_task(task,db)
        queued=db.execute('SELECT 1 FROM regrade_queue WHERE task_id=? AND user_id=?',(identifier,current['id'])).fetchone()
        if task['status']=='completed' and queued:
            db.execute('UPDATE regrade_queue SET position=? WHERE task_id=?',(time.time_ns(),identifier))
            return public_task(task,db)
        if task['status']!='claimed': raise HTTPException(409,'只能跳过待评分任务')
        task['status']='skipped';task['skipped_at']=time.time()
        saved = public_task(put(db,'tasks',task,current['id']),db)
    _notify_review_progress(request, saved.get('template_id'), saved.get('question_id'))
    return saved


@router.post('/tasks/{identifier}/report')
def report(identifier:str,body:dict,current=Depends(user)):
    if body.get('kind') != 'exception': raise HTTPException(422,'报告类型无效')
    reason=body.get('reason','')
    if not isinstance(reason,str) or len(reason.strip())>500:
        raise HTTPException(422,'异常说明最多 500 字')
    category=body.get('category')
    if category is not None and (not isinstance(category,str) or category not in REPORT_CATEGORIES):
        raise HTTPException(422,'请选择异常类别')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        task=own_task(db,identifier,current)
        return report_exception_in_db(db,task,reason,current['id'],category)


def open_exception_report(db,task_id):
    return next((item for item in find(db,'exceptions',task_id=task_id)
                 if item.get('kind')=='exception' and item.get('status')=='open'),None)


def report_exception_in_db(db,task,reason,actor,category=None):
    _ensure_task_group_unlocked(db,task)
    cleaned = reason.strip()
    if current_report:=open_exception_report(db,task['id']):
        changed=False
        existing_reason = (current_report.get('reason') or '').strip()
        if cleaned and cleaned not in existing_reason:
            notes = list(current_report.get('notes') or ([] if not existing_reason else [existing_reason]))
            notes.append(cleaned)
            current_report['notes'] = notes
            current_report['reason'] = '；'.join(notes)[:1500]
            changed=True
        if category and not current_report.get('category'):
            current_report['category']=category
            changed=True
        if changed:current_report=put(db,'exceptions',current_report,actor)
    else:
        if task['status'] not in ('claimed','skipped','completed'):
            raise HTTPException(409,'阅卷任务已变更，请刷新')
        current_report=put(db,'exceptions',{'task_id':task['id'],'submission_id':task['submission_id'],
                           'kind':'exception','category':category,'reason':cleaned,'status':'open'},actor)
    if task['status'] in ('claimed','skipped','completed') and task.get('exception_report_id')!=current_report['id']:
        if task['status']!='completed':
            task={**task,'status':'reported','skipped_at':time.time()}
        put(db,'tasks',{**task,'exception_report_id':current_report['id']},actor)
    return current_report


@router.get('/tasks/{identifier}/image')
def image(identifier:str,request:Request,current=Depends(user)):
    with connect() as db:
        task=own_task(db,identifier,current)
        submission=require(db,task['submission_id'],'submissions')
        template,question=question_for(db,task['template_id'],task['question_id'])
        assignment=assignment_for_question(db,task['template_id'],task['question_id'])
        members=pool_questions(template,assignment) if assignment else [question]
        answer=get(db,task.get('answer_slice_id'),'answer-slices')
        if len(members) > 1:
            answer = None
    return render_answer_image(submission,template,question,answer,member_questions=members,accept=request.headers.get('accept',''))


def render_answer_image(submission,template,question,answer,*,member_questions=None,accept=''):
    from .review_layout import display_sources,pixel_box
    members=member_questions if member_questions else [question]
    override=submission.get('region_overrides',{}).get(question['id'],{}) if len(members)==1 else {}
    if answer and len(members)==1:override={'asset_id':answer.get('asset_id')}
    if override.get('asset_id'):
        from fastapi.responses import FileResponse
        from .storage import materialize
        return FileResponse(materialize('assets/'+override['asset_id']+'.png'),headers={'Cache-Control':'private, no-store'})
    pieces=[]
    sources=display_sources(submission,template,question,answer,member_questions=members)
    for source in sources:
        region=source['region']
        page=int(region['page'])-1
        if page>=len(submission['pages']): raise HTTPException(409,'答卷缺页')
        with connect() as db:
            page_obj = get(db,source.get('page_id',submission['pages'][page]),'pages') or {}
            if page_obj.get('ros_scan_only'):
                from .lifecycle import project_for
                project_id = project_for(db, 'pages', page_obj)
        if page_obj.get('ros_scan_only'):
            from .ros_review_images import read_page
            from .review_images import full_sheet_redact_boxes
            from PIL import ImageDraw
            with Image.open(io.BytesIO(read_page(page_obj, project_id))) as full:
                image = full.convert('RGB')
                draw = ImageDraw.Draw(image)
                for x, y, width, height in full_sheet_redact_boxes(template, page + 1):
                    draw.rectangle((x, y, x + width - 1, y + height - 1), fill='white')
                pieces.append(image.crop(pixel_box(region)))
            continue
        if page_obj.get('upload_format')=='jpeg-sheet-1':
            from .storage import materialize
            from .scan_files import normalized_relative
            with Image.open(materialize(normalized_relative(page_obj))) as full:
                rgb = full.convert('RGB')
                l, t, r, b = pixel_box(region)
                l, t = max(0, l), max(0, t)
                r, b = min(rgb.width, r), min(rgb.height, b)
                if r > l and b > t:
                    crop = rgb.crop((l, t, r, b))
                    if source.get('masks'):
                        from PIL import ImageDraw
                        draw = ImageDraw.Draw(crop)
                        for mx, my, mw, mh in source['masks']:
                            draw.rectangle([mx - l, my - t, mx - l + mw, my - t + mh], fill=(255, 255, 255))
                    pieces.append(crop)
            continue
        from .scanner_pipeline import local_piece
        prepared=local_piece(source.get('page_id',submission['pages'][page]),question['id'],region,source.get('normalized_sha256'))
        if prepared is not None:
            with Image.open(io.BytesIO(prepared)) as cut:pieces.append(cut.convert('RGB'))
            continue
        from .storage import remote_piece
        prepared=remote_piece('pages/'+source.get('page_id',submission['pages'][page])+'.png',region)
        if prepared is not None:
            with Image.open(io.BytesIO(prepared)) as cut:pieces.append(cut.convert('RGB'))
            continue
        from .storage import materialize
        try:path=materialize('pages/'+source.get('page_id',submission['pages'][page])+'.png')
        except FileNotFoundError:raise HTTPException(409,'校正图尚未就绪')
        if not path.exists(): raise HTTPException(409,'校正图尚未就绪')
        with Image.open(path) as original:
            x,y,w,h=(region[k]*4 for k in ('x','y','width','height'))
            pieces.append(original.crop((int(x),int(y),int(x+w),int(y+h))).convert('RGB'))
    if not pieces: raise HTTPException(409,'题目没有答题区')
    merged=Image.new('RGB',(max(p.width for p in pieces),sum(p.height for p in pieces)+12*(len(pieces)-1)),'white')
    top=0
    for piece,source in zip(pieces,sources):
        if source.get('masks'):
            left,upper,right,bottom=pixel_box(source['region'])
            sx,sy=piece.width/(right-left),piece.height/(bottom-upper)
            for x,y,w,h in source['masks']:
                piece.paste('white',(int((x-left)*sx),int((y-upper)*sy),
                                     ceil((x+w-left)*sx),ceil((y+h-upper)*sy)))
        merged.paste(piece,(0,top))
        top+=piece.height+12
    buffer=io.BytesIO()
    accept_header = (accept or '').lower()
    if 'image/webp' in accept_header:
        merged.save(buffer,format='WEBP',quality=90,method=4)
        return Response(buffer.getvalue(),media_type='image/webp',headers={'Cache-Control':'private, no-store','Vary':'Accept'})
    merged.save(buffer,format='JPEG',quality=90,subsampling=0,optimize=True)
    return Response(buffer.getvalue(),media_type='image/jpeg',headers={'Cache-Control':'private, no-store','Vary':'Accept'})


@router.get('/exceptions')
def exceptions(group_id:str|None=None,status:str|None=None,room_tag_id:str|None=None,school_tag:str|None=None,
               category:str|None=None,project_id:str|None=None,include_archived:bool=False,current=Depends(admin)):
    if category is not None and category not in (*REPORT_CATEGORIES,'unclassified'):
        raise HTTPException(422,'请选择异常类别')
    with connect() as db:
        from .room_tags import exception_source,includes,view as room_view
        from .school import entity_school_tags, school_tag_names
        school_names=school_tag_names(db)
        groups_map={g['id']:g for g in objects(db,'groups')}
        subjects_map={s['id']:s for s in objects(db,'subjects')}
        projects_map={p['id']:p for p in objects(db,'projects')}
        project_status_map={
            p['id']:p['exam_status']
            for p in project_views(
                db,
                list(projects_map.values()),
                subjects=list(subjects_map.values()),
                groups=list(groups_map.values()),
            )
        }
        classes_map={c['id']:c for c in objects(db,'classes')}
        students_map={s['id']:s for s in objects(db,'students')}
        output=[]
        for item in objects(db,'exceptions'):
            if item.get('kind')=='excellent':continue
            if category and (item['kind']!='exception' or (item.get('category') or 'unclassified')!=category):continue
            source=exception_source(db,item)
            item={**item,'room_tags':room_view(db,source.get('room_tags',[]))}
            if not includes(item,room_tag_id):continue
            if not item.get('group_id'):
                item['group_id']=source.get('group_id')
            if not item.get('candidate_number'):
                page=get(db,item.get('page_id'),'pages') or {}
                item['candidate_number']=source.get('candidate_number') or page.get('candidate_number')
            gid=item.get('group_id')
            grp=groups_map.get(gid) or {}
            subj=subjects_map.get(grp.get('subject_id')) or {}
            proj=projects_map.get(subj.get('project_id') or item.get('project_id')) or {}
            proj_id=proj.get('id')
            exam_status=project_status_map.get(proj_id)
            if project_id is not None and proj_id!=project_id:continue
            if project_id is None and not include_archived and exam_status=='archived':continue
            stu=students_map.get(source.get('student_id') or item.get('student_id')) or source.get('student_snapshot') or {}
            cls=classes_map.get(stu.get('class_id')) or {}
            entity_schools=list(dict.fromkeys([*entity_school_tags(cls.get('tags'),school_names),*entity_school_tags(stu.get('tags'),school_names)]))
            item_schools=entity_schools or list(proj.get('school_tags') or [])
            item['school_tags']=item_schools
            item['project_id']=proj_id
            item['exam_status']=exam_status
            if school_tag and school_tag not in item_schools:continue
            if (group_id is None or item.get('group_id')==group_id) and (status is None or item['status']==status):output.append(item)
        return output


@router.get('/exceptions/{identifier}')
def exception_details(identifier:str,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN')
        item=require(db,identifier,'exceptions')
        submission=get(db,item.get('submission_id'),'submissions')
        task=get(db,item.get('task_id'),'tasks')
        if not submission and task:submission=get(db,task['submission_id'],'submissions')
        page=get(db,item.get('page_id'),'pages')
        pages=[get(db,page_id,'pages') for page_id in submission.get('pages',[])] if submission else [page]
        pages=[entry for entry in pages if entry]
        page=page or next(iter(pages),None)
        batch=get(db,(page or {}).get('batch_id') or item.get('batch_id'),'scan-batches')
        group=get(db,item.get('group_id') or (submission or batch or {}).get('group_id'),'groups')
        subject=get(db,(group or {}).get('subject_id'),'subjects')
        project=get(db,(subject or {}).get('project_id'),'projects')
        template_id=next((source['template_id'] for source in (submission,task,batch)
                          if source and source.get('template_id')),None)
        template=get(db,template_id,'templates')
        question=next((q for q in (template or {}).get('questions',[]) if task and q['id']==task['question_id']),None)
        if question:
            from .review_pools import assignment_for_question, pool_effective_config
            question=pool_effective_config(template, assignment_for_question(db, template_id, question['id']), db=db) or question
        subjective=question and question['type']=='subjective' and item['kind']=='exception'
        current_task=get(db,item.get('review_action',{}).get('task_id'),'tasks') or task
        student=(submission or {}).get('student_snapshot') or get(db,(submission or {}).get('student_id'),'students')
        from .school import student_view
        from .room_tags import view as room_view
        if student and (group or {}).get('grade_id'):student=student_view(db,student)
        context = {
            'project_id': (project or {}).get('id'), 'subject_id': (subject or {}).get('id'),
            'group_id': (group or {}).get('id'), 'grade_id': (group or {}).get('grade_id'),
            'batch_id': (batch or {}).get('id'), 'submission_id': (submission or {}).get('id'),
            'page_id': (page or {}).get('id'), 'template_id': (template or {}).get('id'),
            'task_id': (current_task or {}).get('id'), 'task_status': (current_task or {}).get('status'),
            'batch_status': (batch or {}).get('status'), 'group_frozen': bool((group or {}).get('frozen')),
            'scans_purged': bool((project or {}).get('scans_purged')),
            'project': (project or {}).get('name'), 'subject': (subject or {}).get('name'),
            'group': (group or {}).get('name'), 'room': (batch or {}).get('room'),
            'room_tags': room_view(db,(submission or batch or {}).get('room_tags',[])),
            'grade': (get(db,(group or {}).get('grade_id'),'grades') or {}).get('name'),
            'candidate_number': (submission or page or {}).get('candidate_number'),
            'student_name': (student or {}).get('name'),
            'subjective_question': {'scoring_mode':question.get('scoring_mode'), 'label':question_label(question),'points':question['points'],'step':question.get('step',.5)} if subjective else None,
        }
        if subjective and submission:
            from .reviews.exceptions import current_source, review_state
            context['answer_slice_id'] = task.get('answer_slice_id')
            if item['status'] == 'open' and current_source(item, task, submission):
                context['review_version'] = review_state(db, item, submission, question)[0]
        questions = (template or {}).get('questions', [])
        page_views = []
        for entry in pages:
            selections = entry.get('selections', {})
            page_views.append({
                'id': entry['id'], 'batch_id': entry.get('batch_id'), 'side': entry['side'], 'sequence': entry['sequence'],
                'status': entry['status'], 'image_url': f"/api/v1/pages/{entry['id']}/image",
                'candidate_number': entry.get('candidate_number'),
                'absent_mark': bool(entry.get('absent_mark')),
                'dual_recognition': entry.get('dual_recognition'),
                'dual_mismatch_fields': entry.get('dual_mismatch_fields') or [],
                'cloud_recognition': entry.get('cloud_recognition'),
                'exception_reason': entry.get('exception_reason'),
                'scanner_error': entry.get('scanner_error'),
                'scanner_report': entry.get('scanner_report'),
                'scanner_quality': entry.get('scanner_quality'),
                'auto_diagnosis': entry.get('auto_diagnosis'),
                'review_upload': bool(entry.get('review_upload')),
                'recognition_osd': entry.get('recognition_osd'),
                'raw_selections': selections,
                'selections': {str(q['number']): selections[q['id']] for q in questions
                               if q['type'] != 'subjective' and q['id'] in selections},
            })
        objective_questions = [
            {'id': q['id'], 'number': q.get('number'), 'type': q.get('type'), 'options': q.get('options', 4),
             'pages': sorted({int(r.get('page', 1)) for r in (q.get('regions') or [])})}
            for q in questions if q.get('type') != 'subjective'
        ]
        from .osd import build_osd_geometry
        return {'exception': item, 'context': context, 'pages': page_views, 'objective_questions': objective_questions,
                'candidate_length': (template or {}).get('candidate_length', 8),
                'osd_geometry': build_osd_geometry(template),
                'answer_image_url': f'/api/v1/exceptions/{identifier}/answer-image' if subjective and submission else None}


@router.get('/exceptions/{identifier}/answer-image')
def exception_answer_image(identifier:str,request:Request,current=Depends(admin)):
    from .reviews.exceptions import target
    with connect() as db:
        db.execute('BEGIN')
        item=require(db,identifier,'exceptions')
        task,submission,template,question,_=target(db,item)
        slice_id = task.get('answer_slice_id')
        if not slice_id and submission.get('answer_slice_ids', {}).get(question['id']):
            raise HTTPException(409, '原阅卷切片已失效，请核对历史记录')
        answer = require(db, slice_id, 'answer-slices') if slice_id else None
    return render_answer_image(submission,template,question,answer,accept=request.headers.get('accept',''))


@router.get('/exceptions/{identifier}/reviewers')
def exception_reviewers(identifier:str,current=Depends(admin)):
    from .reviews.exceptions import candidates
    with connect() as db:
        db.execute('BEGIN')
        return candidates(db,require(db,identifier,'exceptions'))


@router.post('/exceptions/{identifier}/review')
def review_exception(identifier:str,body:dict,current=Depends(admin)):
    from .reviews.exceptions import apply
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        return apply(db,require(db,identifier,'exceptions'),body,current)


@router.post('/exceptions/resolve')
def resolve_many(body:dict,current=Depends(admin)):
    identifiers=body.get('ids',[]);resolution=operation_note(body, 'resolution')
    if not isinstance(identifiers,list) or not 1<=len(identifiers)<=500 or any(not isinstance(i,str) for i in identifiers):raise HTTPException(422,'请选择1至500条记录')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        items=[require(db,i,'exceptions') for i in set(identifiers)]
        for item in items:
            close_exception(db,item,resolution,current['id'])
        return {'resolved':len(items)}


@router.post('/exceptions/{identifier}/resolve')
def resolve(identifier:str,body:dict,current=Depends(admin)):
    resolution = operation_note(body, 'resolution')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        exception=require(db,identifier,'exceptions')
        return close_exception(db,exception,resolution,current['id'])


def close_exception(db,item,resolution,actor):
    if item['kind']=='exception' and item['status']=='open':
        task=get(db,item.get('task_id'),'tasks')
        if task and task['status']=='reported' and task.get('exception_report_id')==item['id']:
            put(db,'tasks',{**task,'status':'skipped'},actor)
    return put(db,'exceptions',{**item,'status':'resolved','resolution':resolution,'resolved_at':time.time()},actor)


@router.get('/results')
def results(group_id:str,room_tag_id:str|None=None,current=Depends(user)):
    with connect() as db:
        from .analysis import _mark_other_card_duplicates
        from .room_tags import includes
        group = require(db, group_id, 'groups')
        rows = results_for(db, group_id, current)
        if group.get('frozen'):
            rows = _mark_other_card_duplicates(db, group, current, rows)
        return [row for row in rows if includes(row, room_tag_id)]


_CARD_ROWS_PUBLISHED_DOMAINS = (
    'groups', 'subjects', 'projects', 'grades', 'templates', 'assignments',
    'classes', 'students', 'score-conversions', 'conversion-bindings',
    'result-snapshots', 'room-tags', 'tags', 'tag-meta', 'rosters',
    'deletion_locks', 'exceptions',
)
_CARD_ROWS_LIVE_DOMAINS = (
    *_CARD_ROWS_PUBLISHED_DOMAINS,
    'submissions', 'pages', 'tasks', 'review_results', 'regrade_queue',
)


def _enriched_card_result_rows(db, group, convert_scores=True):
    from .cache import cached_json
    group_id = group['id']
    snap_id = group.get('result_snapshot_id') or ''
    is_pub = bool(group.get('frozen') and snap_id and get(db, snap_id, 'result-snapshots') is not None)
    has_uncommitted = bool(getattr(db, '_touched_domains', None))
    cache_key = f"{group_id}:{int(bool(convert_scores))}:{int(is_pub)}:{snap_id}"
    domains = _CARD_ROWS_PUBLISHED_DOMAINS if is_pub else _CARD_ROWS_LIVE_DOMAINS
    ttl = 600 if is_pub else 120

    def _compute():
        rows = card_result_rows(db, group, convert_scores)
        from .review_pools import bind_snapshot_score_members, result_columns_for_template
        from .subject_sections import score_projection
        enriched = []
        projection_cache = {}
        cols_cache = {}
        template_by_submission = {
            sid: tid
            for sid, tid in db.execute(
                "SELECT id,json_extract(body,'$.template_id') FROM objects WHERE kind='submissions' AND deleted=0 AND json_extract(body,'$.group_id')=?",
                (group_id,),
            )
        }
        for row in rows:
            tid = template_by_submission.get(row.get('submission_id')) or group.get('template_id')
            if tid not in projection_cache:
                tpl = get(db, tid, 'templates') if tid else None
                assigns = find(db, 'assignments', template_id=tid) if tpl else []
                cols_cache[tid] = result_columns_for_template(tpl, assigns, db=db) if tpl else []
                projection_cache[tid] = score_projection(tpl, assigns) if tpl else {}
            if '_section_member_ids' not in row:
                proj = dict(projection_cache[tid])
                if cols_cache[tid] and isinstance(row.get('scores'), dict):
                    proj['_score_members'] = bind_snapshot_score_members(row, cols_cache[tid])
                row = {**row, **proj}
            enriched.append(row)
        return enriched

    return cached_json(
        'card-result-rows-v1',
        cache_key,
        domains,
        ttl,
        _compute,
        skip=has_uncommitted,
    )


def results_for(db,group_id,current,convert_scores=True):
    group=require(db,group_id,'groups')
    from .statistics_projects import is_statistics_group
    if is_statistics_group(db,group):raise HTTPException(404,'请选择考试项目查看成绩')
    allowed_classes=result_class_scope(db,group,current)
    rows=_enriched_card_result_rows(db,group,convert_scores)
    from .class_memberships import score_rows
    return score_rows(db,group,rows,allowed_classes)


def result_class_scope(db,group,current):
    group_id=group['id']
    allowed_classes=None
    if current['role'] not in ('admin','manager'):
        from .visibility import class_scope,groups_for_classes
        allowed_classes=class_scope(db,current['id'],group.get('subject_id'))
        if not allowed_classes or group_id not in groups_for_classes(db,sorted(allowed_classes)):
            raise HTTPException(403,'无权查看该题卡成绩')
    return allowed_classes


def card_result_rows(db,group,convert_scores=True):
    """Internal scoring rows before applying a caller-authorized view."""
    if group.get('frozen'):
        snapshot = get(db, group.get('result_snapshot_id'), 'result-snapshots')
        if snapshot is not None:
            # Published snapshots already capture the frozen release state (including any pre-publish identity holds);
            # unpaired uploads or cross-group conflicts arriving afterward must go through score review instead of mutating published results.
            rows = snapshot['rows']
            if convert_scores:
                return rows
            return [{k: v for k, v in row.items() if k != 'converted_score'} for row in rows]
    from .conversion_bindings import resolve
    group=resolve(db,group)
    group_id=group['id']
    roster=require(db,group['roster_id'],'rosters') if group.get('roster_id') else None
    from .school import entity_school_tags, group_students, school_tag_names, student_view
    from .room_tags import view as room_view
    live=bool(group.get('grade_id') and not group.get('frozen'))
    members=group_students(db,group)
    roster_students={s['id']:s for s in members or []}
    classes={c['id']:c for c in objects(db,'classes')}
    live_students={s['id']:s for s in objects(db,'students')}
    grades_by_id={g['id']:g for g in objects(db,'grades')}
    from .school import _student_with_class
    def current_student_view(student):
        value=live_students.get(student['id'],student)
        cls=classes.get(value.get('class_id'),{})
        return _student_with_class(value,cls,grades_by_id.get(cls.get('grade_id'),{}))
    subject=get(db,group.get('subject_id'),'subjects') or {}
    project=get(db,subject.get('project_id'),'projects') or {}
    project_schools=list(project.get('school_tags') or [])
    school_names=school_tag_names(db)
    def identity(student):
        live_student=live_students.get(student.get('id'), student)
        extras=list(live_student.get('extra_candidate_numbers') or student.get('extra_candidate_numbers') or [])
        if live:
            value=current_student_view(student)
            cls_tags=list(value.get('class_tags') or [])
            s_tags=list(dict.fromkeys([*entity_school_tags(cls_tags, school_names), *entity_school_tags(live_student.get('tags'), school_names)])) or project_schools
            return {**{k:value.get(k) for k in ('name','class_id','class_name','grade','grade_id')},'student_id':student['id'],'group_grade_id':group['grade_id'],'extra_candidate_numbers':extras,'class_tags':cls_tags,'school_tags':s_tags}
        saved=roster_students.get(student['id'],{})
        label=saved if saved.get('class_id')==student['class_id'] else {}
        cls=classes.get(student['class_id'],{})
        cls_tags=list(cls.get('tags') or [])
        s_tags=list(dict.fromkeys([*entity_school_tags(cls_tags, school_names), *entity_school_tags(live_student.get('tags'), school_names)])) or project_schools
        return {'student_id':student['id'],'name':student['name'],'class_id':student['class_id'],
                'class_name':student.get('class_name',label.get('class_name',cls.get('name',student['class_id']))),
                'grade':student.get('grade',label.get('grade',cls.get('grade'))),
                'extra_candidate_numbers':extras,'class_tags':cls_tags,'school_tags':s_tags}
    from .subject_sections import score_projection
    output=[]
    versions={}
    assignments_by_tid={}
    cols_by_tid={}
    projections_by_tid={}
    is_published=bool(group.get('frozen'))
    submissions=find(db,'submissions',group_id=group_id)
    submission_ids=[s['id'] for s in submissions]
    page_ids=list({pid for s in submissions for pid in s.get('pages',[])})
    page_options={}
    if page_ids:
        for pid,selection in db.execute("SELECT id,body::jsonb->'selections' FROM objects WHERE kind='pages' AND deleted=0 AND id=ANY(?)",(page_ids,)):
            page_options[pid]=selection or {}
    completed_by_answer={}
    finals_by_submission={}
    if submission_ids:
        task_rows=db.execute("""WITH result_tasks AS MATERIALIZED (
            SELECT id,rowid,body::jsonb AS doc FROM objects WHERE kind='tasks' AND deleted=0
              AND json_extract(body,'$.status')='completed' AND json_extract(body,'$.submission_id')=ANY(?))
            SELECT jsonb_strip_nulls(jsonb_build_object(
            'id',id,'submission_id',doc->'submission_id','question_id',doc->'question_id',
            'created_at',doc->'created_at','review_round',doc->'review_round',
            'score_cents',doc->'score_cents','score',doc->'score',
            'sub_scores_cents',doc->'sub_scores_cents')) FROM result_tasks ORDER BY rowid""",(submission_ids,))
        for (task,) in task_rows:
            if 'score_cents' not in task:task['score_cents']=cents(task['score'])
            completed_by_answer.setdefault((task['submission_id'],task['question_id']),[]).append(task)
        for tasks in completed_by_answer.values():tasks.sort(key=lambda task:task['created_at'])
        for sid,qid,final,subscores in db.execute('SELECT submission_id,question_id,final_cents,sub_scores_json FROM review_results WHERE submission_id=ANY(?)',(submission_ids,)):
            finals_by_submission.setdefault(sid,{})[qid]=(final,json.loads(subscores) if subscores else None)
    for submission in submissions:
        student=submission.get('student_snapshot') or require(db,submission['student_id'],'students')
        tid=submission['template_id']
        if tid not in versions:
            versions[tid]=require(db,tid,'templates')
            assignments_by_tid[tid]=find(db,'assignments',template_id=tid)
            cols_by_tid[tid]=result_columns_for_template(versions[tid],assignments_by_tid[tid],db=db)
            projections_by_tid[tid]=score_projection(versions[tid],assignments_by_tid[tid])
        questions=versions[tid]['questions']
        col_defs=cols_by_tid[tid]
        read_options=submission['status']!='absent' and any(q['type']!='subjective' and q.get('answer') and q['id'] not in submission.get('objective_overrides',{}) for q in questions)
        selections={}
        if read_options:
            for pid in submission.get('pages',[]):
                if pid not in page_options:require(db,pid,'pages')
                for qid,selected in page_options.get(pid,{}).items():selections.setdefault(qid,set()).update(selected)
            selections.update({qid:set(selected) for qid,selected in submission.get('objective_overrides',{}).items()})
        rr_rows=finals_by_submission.get(submission['id'],{})
        scores={}
        sub_scores_map={}
        for col in col_defs:
            if col['kind']=='question':
                q_obj=col['question']
                val=result_for(db,submission,q_obj,selections=selections,
                    completed_tasks=completed_by_answer.get((submission['id'],q_obj.get('anchor_id',q_obj['id'])),[]))
                scores[col['label']]=val
                rr=rr_rows.get(q_obj['id'])
                if rr and rr[1] is not None:
                    sub_scores_map[col['label']]={k: v/100 for k, v in rr[1].items()}
            elif col['kind']=='split_question':
                if submission['status']=='absent':
                    val=0
                else:
                    rr_anchor=rr_rows.get(col['anchor_id'])
                    if rr_anchor and rr_anchor[1] and col['split_item_id'] in rr_anchor[1]:
                        val=rr_anchor[1][col['split_item_id']]
                    elif col.get('assignment') and (cfg:=pool_effective_config(versions[tid],col['assignment'],db=db)):
                        sub_map = compute_final_pool_scores(cfg, completed_by_answer.get((submission['id'],col['anchor_id']),[]))[1]
                        val=sub_map.get(col['split_item_id']) if isinstance(sub_map, dict) else None
                    elif col['question']['id'] != col['anchor_id'] and ':split:' not in str(col['question']['id']):
                        rr_direct=rr_rows.get(col['question']['id'])
                        val=rr_direct[0] if rr_direct else None
                    else:
                        val=None
                scores[col['label']]=val
            else:
                if submission['status']=='absent':
                    val=0
                else:
                    cfg=pool_effective_config(versions[tid],col['assignment'],db=db)
                    rr_anchor=rr_rows.get(col['anchor_id'])
                    if rr_anchor and rr_anchor[0] is not None:
                        val=rr_anchor[0]
                    elif cfg:
                        val=compute_final_pool_scores(cfg, completed_by_answer.get((submission['id'],col['anchor_id']),[]))[0]
                    else:
                        val=None
                    if rr_anchor and rr_anchor[1]:
                        sub_scores_map[col['label']]={k: v/100 for k, v in rr_anchor[1].items()}
                scores[col['label']]=val
        ready=all(v is not None for v in scores.values())
        scored_values=[v for v in scores.values() if v is not None]
        scored_total=0 if submission['status']=='absent' else (sum(scored_values)/100 if scored_values else None)
        row_status='absent' if submission['status']=='absent' else 'completed' if ready else 'pending'
        output.append({**identity(student),'submission_id':submission['id'],'candidate_number':current_student_view(student)['candidate_number'] if live else submission['candidate_number'],'scanned_candidate_number':submission['candidate_number'],'room_tags':room_view(db,submission.get('room_tags',[])) if live else submission.get('room_tags',[]),**projections_by_tid[tid], 'scores':{k:v/100 if v is not None else None for k,v in scores.items()},**({'sub_scores':sub_scores_map} if sub_scores_map else {}),'total':sum(scores.values())/100 if ready else None,'scored_total':scored_total,'scored_questions':len(scored_values),'total_questions':len(col_defs),'partial':bool(row_status=='pending' and scored_total is not None),'published':is_published,'status':row_status})
    if members is not None:
        seen={r['student_id'] for r in output}
        template=get(db,group.get('template_id'),'templates') or {'questions':[]}
        t_assigns=find(db,'assignments',template_id=template.get('id')) if template.get('id') else []
        t_cols=result_columns_for_template(template,t_assigns,db=db) if template.get('id') else []
        q_count=len(t_cols) or len(template['questions'])
        empty_scores={c['label']:None for c in t_cols} if t_cols else {question_label(q):None for q in template['questions']}
        for student in members:
            if student['id'] not in seen:
                output.append({**identity(student),'submission_id':None,'candidate_number':student['candidate_number'],'scores':dict(empty_scores),'total':None,'scored_total':None,'scored_questions':0,'total_questions':q_count,'partial':False,'published':is_published,'status':'unscanned'})
    from .scan_identity import mask_result_rows
    output = mask_result_rows(db, group, output)
    # Decide the official sample across the subject before conversion or any
    # class projection. Frozen snapshots returned above are never recalculated.
    from collections import Counter as _Counter
    from .subject_submissions import submitted_students
    actual_counts = _Counter(r['student_id'] for r in output if r.get('submission_id') or r.get('status') != 'unscanned')
    dup_sids = {sid for sid, cnt in actual_counts.items() if cnt > 1}
    dup_sids.update(submitted_students(db, group, actual_counts))
    if dup_sids:
        for r in output:
            if r['student_id'] in dup_sids and (r.get('submission_id') or r.get('status') != 'unscanned'):
                r['status'] = 'duplicate_subject'
                r['total'] = None
                r['scored_total'] = None
                r['scores'] = dict.fromkeys(r['scores'])
                r['scored_questions'] = 0
                r['partial'] = False
                r['converted_score'] = None
    if group.get('conversion_id') and convert_scores:
        from .conversion import apply,active_config
        conversion=active_config(group,require(db,group['conversion_id'],'score-conversions'))
        try:apply(output,conversion)
        except ValueError as error:raise HTTPException(422,str(error))
    return output


@router.post('/results/publish')
def publish_results(body:dict,current=Depends(system_admin),request:Request=None):
    group_id=body.get('group_id')
    group_template_ids = []
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        rows=results_for(db,group_id,current)
        unscanned=[r['student_id'] for r in rows if r['status']=='unscanned']
        group=require(db,group_id,'groups')
        if group.get('frozen'):
            raise HTTPException(409, '成绩已发布；如需更新快照，请先发起成绩复核后再重新发布')
        from .workflow import overview,publication_blockers
        blockers=publication_blockers(overview(db,group,current))
        if blockers:raise HTTPException(409,'；'.join(blockers))
        submissions={s['id'] for s in objects(db,'submissions') if s['group_id']==group_id}
        batches={b['id'] for b in objects(db,'scan-batches') if b['group_id']==group_id}
        if db.execute("SELECT 1 FROM regrade_queue r JOIN objects t ON t.id=r.task_id JOIN objects s ON s.id=json_extract(t.body,'$.submission_id') WHERE s.deleted=0 AND json_extract(s.body,'$.group_id')=? LIMIT 1",(group_id,)).fetchone():raise HTTPException(409,'存在尚未完成的重阅任务')
        if any(e['status']=='open' and e['kind']!='excellent' and (e.get('submission_id') in submissions or e.get('batch_id') in batches) for e in objects(db,'exceptions')): raise HTTPException(409,'存在未处理异常')
        put(db,'publication-events',{'group_id':group_id,'forced_unscanned':bool(unscanned),'unscanned_student_ids':unscanned,'reason':str(body.get('reason',''))},current['id'])
        from .conversion_bindings import resolve
        group=resolve(db,group)
        if group.get('conversion_id'):
            from copy import deepcopy
            group['conversion_snapshot']=deepcopy(require(db,group['conversion_id'],'score-conversions'))
            group['conversion_revision']=group['conversion_snapshot'].get('revision',1)
        else:
            group.pop('conversion_snapshot', None)
            group.pop('conversion_revision', None)
        from .review_pools import result_columns_for_template, snapshot_column_descriptors
        active_tpl = get(db, group.get('template_id'), 'templates') if group.get('template_id') else None
        group_template_ids = [t['id'] for t in find(db, 'templates', group_id=group_id)]
        snap_cols = (
            snapshot_column_descriptors(result_columns_for_template(active_tpl, find(db, 'assignments', template_id=active_tpl['id']), db=db))
            if active_tpl else []
        )
        snapshot=put(db,'result-snapshots',{'group_id':group_id,'schema_version':2,'score_columns':snap_cols,'rows':rows},current['id'])
        group.update(frozen=True,published_at=time.time(),published_unscanned_count=len(unscanned),result_snapshot_id=snapshot['id'])
        from .review_chat import purge_group_chat
        purge_group_chat(db, group_id)
        saved_group = put(db,'groups',group,current['id'])
    hub = getattr(request.app.state, 'event_hub', None) if request is not None else None
    if hub is not None and hasattr(hub, 'evict_templates_chat') and group_template_ids:
        hub.evict_templates_chat(group_template_ids, '题卡成绩已锁定，聊天记录已自动清理')
    return saved_group


@router.get('/tasks/{identifier}/image-manifest')
def image_manifest(identifier:str,current=Depends(user)):
    from .review_images import manifest
    from fastapi.responses import JSONResponse
    return JSONResponse(manifest(identifier,current),headers={'Cache-Control':'private, no-store'})


@router.get('/tasks/{identifier}/image-source/{index}')
def image_source(identifier:str,index:int,version:str='',current=Depends(user)):
    from .review_images import proxy
    return proxy(identifier,index,version,current)


@router.get('/tasks/{identifier}/full-sheet-manifest')
def full_sheet_manifest(identifier:str,current=Depends(user)):
    from .review_images import full_sheet_manifest as build_manifest
    from fastapi.responses import JSONResponse
    return JSONResponse(build_manifest(identifier,current),headers={'Cache-Control':'private, no-store'})


@router.get('/tasks/{identifier}/full-sheet-source/{index}')
def full_sheet_source(identifier:str,index:int,version:str='',current=Depends(user)):
    from .review_images import full_sheet_proxy
    return full_sheet_proxy(identifier,index,version,current)
