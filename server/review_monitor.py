from .beijing_time import bjt_iso
"""Read-only review workload and exam progress; aggregate responses contain no student marks."""
from collections import defaultdict
from datetime import datetime, time as day_time, timedelta, timezone
import json
import time
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query
from .db import connect, find, objects
from .dependencies import user, system_admin, require
from .exam_status import project_views
from .cache import cached_json
from .merged_questions import label as question_label
from .review_pools import pool_effective_config, pool_question_ids

router=APIRouter(prefix='/api/v1/review-monitor',tags=['review-monitor'])
DOMAINS=('projects','subjects','groups','templates','assignments','students','classes','grades','rosters','submissions','tasks','review_results','regrade_queue','regrade-events','exceptions','results','users')


def catalog(db):
    return [p for p in objects(db,'projects') if p.get('category')!='statistics']


@router.get('/projects')
def projects(q:str='',selected_id:str='',include_archived:bool=True,page:int=Query(1,ge=1),page_size:int=Query(50,ge=1,le=200),current=Depends(user)):
    with connect() as db:
        viewed = project_views(db, catalog(db))
        rows=[
            {
                'id': p['id'],
                'name': p.get('name', '考试'),
                'school_tags': p.get('school_tags', []),
                'exam_status': p['exam_status'],
                'exam_status_mode': p['exam_status_mode'],
            }
            for p in viewed
            if q.casefold() in p.get('name', '').casefold()
            and (include_archived or p['exam_status'] != 'archived' or (selected_id and p['id'] == selected_id))
        ]
    rows.reverse()
    if selected_id:rows.sort(key=lambda r:r['id']!=selected_id)
    return {'rows':rows[(page-1)*page_size:page*page_size],'total':len(rows)}


def _units(template,assignments):
    lookup={qid:a for a in assignments if a.get('template_id')==template['id'] for qid in pool_question_ids(a)}
    units={}
    for q in template.get('questions',[]):
        if q.get('type')!='subjective':continue
        a=lookup.get(q['id']);cfg=pool_effective_config(template,a) if a else None
        anchor=cfg['anchor_id'] if cfg else q['id']
        units.setdefault(anchor,{'id':anchor,'label':cfg.get('label') if cfg else question_label(q),
            'review_mode':(cfg or q).get('review_mode','single'),'assigned':bool(a and (a.get('user_ids') or a.get('reviewers') or a.get('users')))})
    return units


def _progress_data(project_id):
    from .allocation import participants
    with connect() as db:
        db.execute('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
        project=require(db,project_id,'projects')
        if project.get('category')=='statistics':raise HTTPException(422,'请在考试项目查看阅卷进度')
        subjects={s['id']:s for s in find(db,'subjects',project_id=project_id)}
        groups=[g for g in objects(db,'groups') if g.get('subject_id') in subjects]
        gids=[g['id'] for g in groups]
        grades={g['id']:g.get('name','年级') for g in objects(db,'grades')}
        templates={t['id']:t for t in objects(db,'templates') if t.get('group_id') in gids}
        assignments=[a for a in objects(db,'assignments') if a.get('template_id') in templates]
        definitions={tid:_units(t,assignments) for tid,t in templates.items()}
        for tid,units in definitions.items():
            for qid,unit in units.items():unit['assigned']=any(a.get('template_id')==tid and qid in pool_question_ids(a) and participants(a) for a in assignments)
        subs=[]
        if gids:
            for (body,) in db.execute("SELECT body::jsonb - 'student_snapshot' - 'answer_slice_ids' - 'pages' - 'room_tags' FROM objects WHERE kind='submissions' AND deleted=0 AND body::jsonb->>'group_id'=ANY(?)",(gids,)):subs.append(body)
        subids=[s['id'] for s in subs]
        finals={};queued=set();task_stats={};arbitrations=set()
        if subids:
            finals={(sid,qid):value for sid,qid,value in db.execute('SELECT submission_id,question_id,final_cents FROM review_results WHERE submission_id=ANY(?)',(subids,)) if value is not None}
            queued={(sid,qid) for sid,qid in db.execute("SELECT t.body::jsonb->>'submission_id',r.question_id FROM regrade_queue r JOIN objects t ON t.id=r.task_id AND t.deleted=0 WHERE t.body::jsonb->>'submission_id'=ANY(?)",(subids,))}
            arbitrations={(sid,qid) for sid,qid in db.execute('SELECT submission_id,question_id FROM review_allocations WHERE submission_id=ANY(?) AND round=3',(subids,))}
            task_sql="""WITH t AS MATERIALIZED (SELECT body::jsonb d FROM objects WHERE kind='tasks' AND deleted=0 AND body::jsonb->>'submission_id'=ANY(?))
                SELECT d->>'submission_id',d->>'question_id',
                    bool_or(d->>'status'='completed' AND COALESCE((d->>'review_round')::int,1)=1),
                    bool_or(d->>'status'='completed' AND (d->>'review_round')::int=2),
                    bool_or(d->>'status'='claimed' AND COALESCE((d->>'expires_at')::double precision,0)>?)
                FROM t GROUP BY 1,2"""
            task_stats={(sid,qid):(one,two,claimed) for sid,qid,one,two,claimed in db.execute(task_sql,(subids,time.time()))}
        pending_scans={}
        if gids:
            scan_sql="""WITH owned AS MATERIALIZED (
                SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(body::jsonb->'pages')='array' THEN body::jsonb->'pages' ELSE '[]'::jsonb END) pid FROM objects
                WHERE kind='submissions' AND deleted=0 AND body::jsonb->>'group_id'=ANY(?))
                SELECT b.body::jsonb->>'group_id',
                    count(DISTINCT (b.id,COALESCE(p.body::jsonb->>'sequence','1'))),
                    count(DISTINCT (b.id,COALESCE(p.body::jsonb->>'sequence','1'))) FILTER(WHERE
                        p.body::jsonb->>'status' IN ('needs_review','quarantined') OR jsonb_exists(p.body::jsonb,'identity_review'))
                FROM objects p JOIN objects b ON b.id=p.body::jsonb->>'batch_id' AND b.kind='scan-batches' AND b.deleted=0
                LEFT JOIN owned ON owned.pid=p.id
                WHERE p.kind='pages' AND p.deleted=0 AND b.body::jsonb->>'group_id'=ANY(?) AND owned.pid IS NULL
                    AND COALESCE(p.body::jsonb->>'excluded','false')<>'true'
                    AND COALESCE(p.body::jsonb->>'superseded','false')<>'true'
                GROUP BY 1"""
            pending_scans={gid:(count,issues) for gid,count,issues in db.execute(scan_sql,(gids,gids))}
        student_classes={sid:cid for sid,cid in db.execute("SELECT id,body::jsonb->>'class_id' FROM objects WHERE kind='students' AND deleted=0")}
        class_grades={cid:gid for cid,gid in db.execute("SELECT id,body::jsonb->>'grade_id' FROM objects WHERE kind='classes' AND deleted=0")}
        rosters={r['id']:r for r in objects(db,'rosters')}
        by_group=defaultdict(list)
        for sub in subs:by_group[sub['group_id']].append(sub)
        cards=[];details={}
        for g in groups:
            subject=subjects[g['subject_id']];papers=by_group[g['id']]
            gradeids=g.get('grade_ids') or ([g['grade_id']] if g.get('grade_id') else [])
            roster=rosters.get(g.get('roster_id'),{});mode=g.get('roster_mode') or ('grade' if g.get('grade_id') else None)
            scanned={s['student_id'] for s in papers if s.get('student_id')}
            if mode=='grade':
                expected={sid for sid,cid in student_classes.items() if class_grades.get(cid) in (set(gradeids) or {None})}|set(roster.get('supplemental_ids',[]))|scanned
                expected &= set(student_classes)
            elif mode in ('open','selected'):
                expected=set(roster.get('student_ids',[]))
                if roster.get('class_ids'):expected.update(s['id'] for s in roster.get('students',[]))
                if mode=='open':expected |= scanned
                expected &= set(student_classes)
            elif roster:expected={s['id'] for s in roster.get('students',[])}
            else:expected=None
            row={'id':g['id'],'subject_id':subject['id'],'subject_name':subject.get('name','科目'),
                 'grade_ids':gradeids,'grade_name':'、'.join(grades.get(i,'年级') for i in gradeids) or '待设置年级',
                 'name':subject.get('name','')+'题卡' if g.get('name')=='Default' or g.get('is_default') else g.get('name','题卡'),
                 'expected':len(expected) if expected is not None else None,'scanned':len(papers),
                 'unscanned':len(expected-scanned) if expected is not None else None,'published':bool(g.get('frozen')),
                 'pending_scan':pending_scans.get(g['id'],(0,0))[0],'scan_exceptions':pending_scans.get(g['id'],(0,0))[1],
                 'eligible':0,'absent':0,'paused':0,'completed':0,'pending':0,'question_total':0,'question_completed':0,'arbitration_pending':0,'regrade_pending':0}
            question_rows={}
            tids=set(s['template_id'] for s in papers)|({g['template_id']} if g.get('template_id') in templates else set())
            for tid in sorted(tids,key=lambda i:(templates.get(i,{}).get('version') or 0,i)):
                for qid,unit in definitions.get(tid,{}).items():
                    key=(tid,qid)
                    question_rows[key]={'template_id':tid,'question_id':qid,**unit,'id':tid+':'+qid,
                        'version':templates[tid].get('version'),'total':0,'completed':0,'pending':0,'first_reviewed':0,'second_reviewed':0,'claimed':0,'arbitration_pending':0,'regrade_pending':0}
            for sub in papers:
                if sub.get('identity_review') or sub.get('status')=='identity_review':row['paused']+=1;continue
                if sub.get('status')=='absent':row['absent']+=1;continue
                if sub.get('status')!='ready':row['paused']+=1;continue
                row['eligible']+=1
                tid=sub['template_id'];units=definitions.get(tid,{})
                complete=tid in templates and all(q.get('type')=='subjective' or q.get('answer') for q in templates.get(tid,{}).get('questions',[]))
                for qid in units:
                    qr=question_rows[(tid,qid)];key=(sub['id'],qid)
                    done=(key in finals or qid in sub.get('subjective_overrides',{})) and key not in queued
                    one,two,claimed=task_stats.get(key,(False,False,False))
                    qr['total']+=1;qr['completed']+=int(done);qr['pending']+=int(not done)
                    qr['first_reviewed']+=int(bool(one));qr['second_reviewed']+=int(bool(two));qr['claimed']+=int(bool(claimed))
                    qr['regrade_pending']+=int(key in queued)
                    qr['arbitration_pending']+=int(not done and key not in queued and (key in arbitrations or (units[qid]['review_mode']=='double' and one and two)))
                    complete=complete and done
                row['completed']+=int(complete)
            row['pending']=row['eligible']-row['completed']
            for qr in question_rows.values():
                qr['percent']=round(100*qr['completed']/qr['total'],1) if qr['total'] else 0
                row['question_total']+=qr['total'];row['question_completed']+=qr['completed']
                row['arbitration_pending']+=qr['arbitration_pending'];row['regrade_pending']+=qr['regrade_pending']
            row['percent']=round(100*row['completed']/row['eligible'],1) if row['eligible'] else 0
            cards.append(row);details[g['id']]=list(question_rows.values())
        return {'project':{'id':project['id'],'name':project.get('name','考试')},'cards':cards,'details':details,'updated_at':time.time()}


def progress_snapshot(project_id):
    return cached_json('review-monitor-progress-v1',project_id,DOMAINS,30,lambda:_progress_data(project_id),min_fresh_seconds=5)


@router.get('/progress')
def progress(project_id:str,subject_id:str='',grade_id:str='',q:str='',page:int=Query(1,ge=1),page_size:int=Query(50,ge=1,le=200),current=Depends(user)):
    data=progress_snapshot(project_id)
    cards=data['cards']
    rows=[r for r in cards if (not subject_id or r['subject_id']==subject_id) and (not grade_id or grade_id in r['grade_ids']) and (not q or q.casefold() in (r['name']+r['subject_name']+r['grade_name']).casefold())]
    keys=('pending_scan','scan_exceptions','scanned','eligible','absent','paused','completed','pending','question_total','question_completed','arbitration_pending','regrade_pending')
    summary={key:sum(r[key] for r in rows) for key in keys}
    summary.update(expected=sum(r['expected'] or 0 for r in rows),unscanned=sum(r['unscanned'] or 0 for r in rows),unknown_roster=sum(r['expected'] is None for r in rows))
    summary['percent']=round(100*summary['completed']/summary['eligible'],1) if summary['eligible'] else 0
    return {'project':data['project'],'summary':summary,'rows':rows[(page-1)*page_size:page*page_size],'total':len(rows),'updated_at':data['updated_at'],
        'subjects':list({r['subject_id']:{'value':r['subject_id'],'label':r['subject_name']} for r in cards}.values()),
        'grades':list({gid:{'value':gid,'label':name} for r in cards for gid,name in zip(r['grade_ids'],r['grade_name'].split('、'))}.values())}


@router.get('/questions')
def questions(group_id:str,current=Depends(user)):
    with connect() as db:
        group=require(db,group_id,'groups');subject=require(db,group['subject_id'],'subjects')
    data=progress_snapshot(subject['project_id'])
    return {'rows':data['details'].get(group_id,[]),'updated_at':data['updated_at']}


def _statistics(project_id,days,q):
    from .allocation import participants
    today=datetime.now(ZoneInfo('Asia/Shanghai')).date()
    since=datetime.combine(today-timedelta(days=days-1),day_time(),ZoneInfo('Asia/Shanghai')).astimezone(timezone.utc).strftime('%Y-%m-%d %H:%M:%S') if days else ''
    with connect() as db:
        db.execute('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
        exams=catalog(db);pids={p['id'] for p in exams}
        if project_id and project_id not in pids:raise HTTPException(404,'考试项目不存在')
        subjects={s['id']:s for s in objects(db,'subjects') if s.get('project_id') in ({project_id} if project_id else pids)}
        gids=[g['id'] for g in objects(db,'groups') if g.get('subject_id') in subjects]
        templates={t['id'] for t in objects(db,'templates') if t.get('group_id') in gids}
        rows={}
        def teacher(uid):
            return rows.setdefault(uid,{'id':uid,'operations':0,'changes':0,'restores':0,'effective':0,'arbitration':0,'paused':0,'regrade_pending':0,'invalidated':0,'last_scored_at':None})
        for a in objects(db,'assignments'):
            if a.get('template_id') in templates:
                for uid in participants(a):teacher(uid)
        if gids:
            cte="""WITH s AS MATERIALIZED (SELECT id,deleted,body::jsonb d FROM objects WHERE kind='submissions' AND body::jsonb->>'group_id'=ANY(?)),
                t AS MATERIALIZED (SELECT x.id,x.deleted t_deleted,s.deleted s_deleted,x.body::jsonb d,s.d sd FROM objects x JOIN s ON s.id=x.body::jsonb->>'submission_id' WHERE x.kind='tasks'),
                e AS MATERIALIZED (SELECT a.rowid,a.actor,a.action,a.object_id,a.created FROM business_audit a JOIN t ON t.id=a.object_id WHERE a.action IN ('review.score','review.exception-score','review.change','review.restore')) """
            events=db.execute(cte+"SELECT actor,count(*),count(*) FILTER(WHERE action='review.change'),count(*) FILTER(WHERE action='review.restore'),max(created) FROM e WHERE created>=? GROUP BY actor",(gids,since))
            for uid,count,changes,restores,last in events:
                if not uid:continue
                teacher(uid).update(operations=count,changes=changes,restores=restores,last_scored_at=bjt_iso(last))
            aggregates=db.execute(cte+""", latest AS (SELECT DISTINCT ON(object_id) object_id,created FROM e ORDER BY object_id,rowid DESC)
                SELECT t.d->>'user_id',
                count(*) FILTER(WHERE t.d->>'status'='completed' AND t.sd->>'status'='ready' AND NOT(jsonb_exists(t.sd,'identity_review')) AND rq.task_id IS NULL AND (l.created>=? OR ?='')),
                count(*) FILTER(WHERE t.d->>'status'='completed' AND t.sd->>'status'='ready' AND NOT(jsonb_exists(t.sd,'identity_review')) AND rq.task_id IS NULL AND (t.d->>'review_round')::int=3 AND (l.created>=? OR ?='')),
                count(*) FILTER(WHERE (jsonb_exists(t.sd,'identity_review') OR t.sd->>'status'='identity_review') AND t.d->>'status'='completed'),
                count(*) FILTER(WHERE rq.task_id IS NOT NULL),count(*) FILTER(WHERE t.d->>'status'='invalidated')
                FROM t LEFT JOIN latest l ON l.object_id=t.id LEFT JOIN regrade_queue rq ON rq.task_id=t.id WHERE t.t_deleted=0 AND t.s_deleted=0 GROUP BY 1""",(gids,since,since,since,since))
            for uid,valid,arbitration,paused,regrade,invalidated in aggregates:
                if uid:teacher(uid).update(effective=valid,arbitration=arbitration,paused=paused,regrade_pending=regrade,invalidated=invalidated)
        names={r[0]:{'name':r[1],'username':r[2]} for r in db.execute('SELECT id,name,username FROM users')}
        output=[{**r,**names.get(uid,{'name':'历史账号','username':''})} for uid,r in rows.items()]
        output=[r for r in output if not q or q.casefold() in (r['name']+r['username']).casefold()]
        output.sort(key=lambda r:(-r['effective'],-r['operations'],r['name'],r['id']))
        summary={key:sum(r[key] for r in output) for key in ('operations','effective','arbitration','changes','restores','paused','regrade_pending','invalidated')}
        return {'rows':output,'summary':summary,'teacher_count':len(output),'updated_at':time.time()}


@router.get('/statistics')
def statistics(project_id:str='',days:int=Query(1,ge=0,le=366),q:str='',page:int=Query(1,ge=1),page_size:int=Query(50,ge=1,le=200),current=Depends(system_admin)):
    data=cached_json('review-monitor-statistics-v1',json.dumps([project_id,days,q,datetime.now(ZoneInfo('Asia/Shanghai')).date().isoformat()],ensure_ascii=False),DOMAINS,30,lambda:_statistics(project_id,days,q),min_fresh_seconds=5)
    return {**data,'rows':data['rows'][(page-1)*page_size:page*page_size],'total':len(data['rows'])}
