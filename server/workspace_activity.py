"""Small summaries for workspace activity and service-wide latency notifications."""
import time
import json
from datetime import datetime, timedelta, timezone
from fastapi import APIRouter, Depends
from .db import connect, objects
from .dependencies import user, admin
from .exam_status import project_views

router=APIRouter(prefix='/api/v1')


_activity_cache = {}


def pending_review_cards(db, user_id=None):
    ready = """
        SELECT s.id AS submission_id, t.id AS template_id, g.id AS group_id,
               h.id AS subject_id, p.id AS project_id, COALESCE(g.body::jsonb->>'grade_id','unassigned') AS grade_id
        FROM objects g
        JOIN objects t ON t.id=g.body::jsonb->>'template_id' AND t.kind='templates' AND t.deleted=0
        JOIN objects h ON h.id=g.body::jsonb->>'subject_id' AND h.kind='subjects' AND h.deleted=0
        JOIN objects p ON p.id=h.body::jsonb->>'project_id' AND p.kind='projects' AND p.deleted=0
        JOIN objects s ON s.body::jsonb->>'template_id'=t.id AND s.kind='submissions' AND s.deleted=0
        WHERE g.kind='groups' AND g.deleted=0 AND (g.body::jsonb->>'frozen') IS DISTINCT FROM 'true'
          AND (p.body::jsonb->>'scans_purged') IS DISTINCT FROM 'true'
          AND (p.body::jsonb->>'category') IS DISTINCT FROM 'statistics'
          AND s.body::jsonb->>'status'='ready'
          AND NOT EXISTS (SELECT 1 FROM deletion_locks d WHERE d.project_id=p.id)
    """
    if user_id is None:
        assignments = """SELECT t.id AS template_id, question->>'id' AS question_id, NULL::text AS user_id
            FROM objects t CROSS JOIN LATERAL jsonb_array_elements(t.body::jsonb->'questions') question
            WHERE t.kind='templates' AND t.deleted=0 AND question->>'type'='subjective'"""
        available = "a.template_id=s.template_id"
        params = ()
        queue_scope = ""
    else:
        assignments = "SELECT template_id, question_id, submission_id, user_id FROM review_allocations WHERE user_id=?"
        available = """a.template_id=s.template_id AND a.submission_id=s.submission_id
            AND NOT EXISTS (
                SELECT 1 FROM objects task WHERE task.kind='tasks' AND task.deleted=0
                  AND task.body::jsonb->>'submission_id'=s.submission_id
                  AND task.body::jsonb->>'question_id'=a.question_id AND task.body::jsonb->>'user_id'=a.user_id
                  AND task.body::jsonb->>'status' IN ('completed','reported')
            )"""
        params = (user_id, user_id)
        queue_scope = "AND q.user_id=?"
    return [dict(row) for row in db.execute(f"""
        WITH ready AS ({ready}), assignments AS ({assignments})
        SELECT project_id,subject_id,grade_id,group_id,COUNT(*) AS pending
        FROM ready s WHERE EXISTS (
            SELECT 1 FROM assignments a
            WHERE {available}
              AND NOT EXISTS (SELECT 1 FROM review_results r WHERE r.submission_id=s.submission_id
                AND r.question_id=a.question_id AND r.final_cents IS NOT NULL)
        ) OR EXISTS (
            SELECT 1 FROM regrade_queue q JOIN objects task ON task.id=q.task_id AND task.kind='tasks' AND task.deleted=0
            WHERE q.template_id=s.template_id AND task.body::jsonb->>'submission_id'=s.submission_id
              AND task.body::jsonb->>'status'='completed' {queue_scope}
        )
        GROUP BY project_id,subject_id,grade_id,group_id ORDER BY pending DESC,group_id
    """, params)]


@router.get('/workspace/activity')
def activity(current=Depends(admin)):
    role = current['role']
    now = time.monotonic()
    cached = _activity_cache.get(role)
    if cached and now - cached[0] < 3:
        return cached[1]
    with connect() as db:
        projects=objects(db,'projects');subjects={s['id']:s for s in objects(db,'subjects')}
        groups=objects(db,'groups')
        template_to_group={r[0]:r[1] for r in db.execute("SELECT id,json_extract(body,'$.group_id') FROM objects WHERE kind='templates' AND deleted=0")}
        group_map={g['id']:g for g in groups}
        progress={}
        for tid, cnt in db.execute("""SELECT a.template_id, COUNT(*) FROM review_allocations a
            JOIN objects s ON s.id=a.submission_id AND s.deleted=0 AND json_extract(s.body,'$.status')='ready'
            GROUP BY 1"""):
            group=group_map.get(template_to_group.get(tid))
            if not group:continue
            pid=subjects.get(group.get('subject_id'),{}).get('project_id')
            counts=progress.setdefault(pid,{'completed':0,'total':0});counts['total']+=cnt
        for tid, cnt in db.execute("""SELECT json_extract(t.body,'$.template_id'), COUNT(DISTINCT (json_extract(t.body,'$.submission_id') || ':' || json_extract(t.body,'$.question_id') || ':' || json_extract(t.body,'$.user_id')))
            FROM objects t WHERE t.kind='tasks' AND t.deleted=0 AND json_extract(t.body,'$.status')='completed' GROUP BY 1"""):
            group=group_map.get(template_to_group.get(tid))
            if not group:continue
            pid=subjects.get(group.get('subject_id'),{}).get('project_id')
            counts=progress.setdefault(pid,{'completed':0,'total':0});counts['completed']+=cnt
            if counts['completed']>counts['total']:counts['total']=counts['completed']
        exams=[]
        for project in project_views(db, projects, subjects.values(), groups):
            cohort=[g for g in groups if subjects.get(g.get('subject_id'),{}).get('project_id')==project['id']]
            counts=progress.get(project['id'],{'completed':0,'total':0})
            exams.append({'id':project['id'],'name':project['name'],'exam_status':project['exam_status'],
                          'category':project.get('category','exam'),
                          'cards':len(cohort),'published':sum(bool(g.get('frozen')) for g in cohort),**counts})
        # Only administrators see all users' activity. Summaries omit audit payloads.
        events=[]
        if role=='admin':
            for row in db.execute('SELECT a.rowid AS cursor,a.action,a.created,a.body,o.kind,u.name AS actor_name FROM audit a LEFT JOIN objects o ON o.id=a.object_id LEFT JOIN users u ON u.id=a.actor ORDER BY a.rowid DESC LIMIT 10'):
                item=dict(row);body=json.loads(item.pop('body'))
                if item.get('kind')=='tasks' and body.get('status')=='completed':
                    amount=body.get('score_cents')
                    item['detail']='评阅 '+str(amount/100)+' 分' if isinstance(amount,(int,float)) else '完成评阅'
                events.append(item)
        job_rows=db.execute("""SELECT j.body FROM objects j WHERE j.kind='jobs' AND j.deleted=0
            AND json_extract(j.body,'$.status') IN ('pending','running','failed')
            AND (json_extract(j.body,'$.project_id') IS NULL OR EXISTS (
                SELECT 1 FROM objects p WHERE p.id=json_extract(j.body,'$.project_id')
                    AND p.kind='projects' AND p.deleted=0))
            ORDER BY j.rowid DESC LIMIT 50""").fetchall()
        jobs=[json.loads(r['body']) for r in reversed(job_rows)]
        payload={'exams':exams,'events':events,'jobs':jobs}
        _activity_cache[role]=(now,payload)
        return payload


_cached=(0,None)


@router.get('/system/service-status')
def service_status(current=Depends(user)):
    global _cached
    now=time.monotonic()
    if _cached[1] is not None and now-_cached[0]<10:return _cached[1]
    cutoff=(datetime.now(timezone.utc)-timedelta(seconds=90)).isoformat(timespec='milliseconds')
    with connect() as db:
        recent=db.execute('SELECT duration_ms,status,created,route FROM request_log ORDER BY seq DESC LIMIT 2000').fetchall()
    samples=[r for r in recent if r['created']>=cutoff and r['route'] not in ('/api/v1/system/service-status','/api/v1/system/build')]
    durations=sorted(r['duration_ms'] for r in samples)
    p95=durations[min(len(durations)-1,int(len(durations)*.95))] if durations else 0
    errors=sum(r['status']>=500 for r in samples)
    slow=len(samples)>=10 and (p95>=1500 or errors/max(1,len(samples))>=.2)
    result={'state':'slow' if slow else 'normal','p95_ms':round(p95),'samples':len(samples),'checked_at':time.time()}
    _cached=(now,result)
    return result
