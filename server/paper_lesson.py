"""Classroom paper discussion using the published paper and its final scoring items."""
from collections import defaultdict
from fastapi import APIRouter, Depends, HTTPException
from .analysis import rounded
from .db import connect, find, get, objects
from .dependencies import require, user
from .merged_questions import label
from .result_reports import mean, percent
from .review import card_result_rows, objective_selections, result_class_scope
from .scoring import cents

router=APIRouter(prefix='/api/v1/analysis')


def grade_key(cls):
    return ('id',cls['grade_id']) if cls.get('grade_id') else ('legacy',cls.get('grade') or '')


def score_ratio(values,points):
    if not values or not points or points<=0:return None
    return sum(values)/(len(values)*points)


def difficulty_tier(ratio):
    if ratio is None:return None
    if ratio<0.60:return 'difficult'
    if ratio<0.70:return 'hard'
    if ratio<0.85:return 'medium'
    return 'easy'


def review_holds(db,submissions):
    """Only the affected questions are withheld when a finding identifies them."""
    by_id={s['id']:s for s in submissions}
    by_page={pid:s for s in submissions for pid in s.get('pages',[])}
    holds=defaultdict(set)
    labels={}
    for issue in find(db,'exceptions',status='open'):
        if issue.get('kind')=='excellent':continue
        sub=by_id.get(issue.get('submission_id')) or by_page.get(issue.get('page_id'))
        if not sub:continue
        evidence=issue.get('evidence') or {}
        numbers={str(n) for n in evidence.get('question_numbers',[])}
        for run in evidence.get('runs',[]):numbers.update(map(str,run.get('question_numbers',[])))
        task=get(db,issue['task_id'],'tasks') if issue.get('task_id') else {}
        qid=issue.get('question_id') or (task or {}).get('question_id')
        if qid:
            tid=sub['template_id']
            if tid not in labels:labels[tid]={q['id']:label(q) for q in require(db,tid,'templates')['questions']}
            numbers.add(labels[tid].get(qid,qid))
        holds[sub['student_id']].update(numbers or {'*'})
    return holds


def on_hold(q,holds):
    return '*' in holds or q['id'] in holds or label(q) in holds or any(str(p['number']) in holds for p in q.get('parts',[]))


def score_bands(values,points):
    maximum=cents(points)
    target=max(1,(maximum+4)//5)
    unit=10**(len(str(target))-1)
    width=next(step*unit for step in (1,2,3,5,10) if step*unit>=target)
    bounds=(list(range(0,maximum,width)) or [0])+[maximum]
    segments=len(bounds)-1
    bins=[{'lower':lo/100,'upper':hi/100,'inclusive':i==segments-1,'count':0}
          for i,(lo,hi) in enumerate(zip(bounds,bounds[1:]))]
    for value in values:
        score=cents(value)
        for i,upper in enumerate(bounds[1:]):
            if score<upper or i==segments-1:
                bins[i]['count']+=1
                break
    return bins


def grade_comparison(rows,questions,holds,classes,full_score=None,submissions_by_id=None,db=None,template=None):
    scores=defaultdict(lambda:defaultdict(list))
    grade_scores=defaultdict(list)
    points_by_key={q['id']:q['points'] for q in questions}
    if full_score is None:full_score=sum(q['points'] for q in questions)
    points_by_key['total']=full_score
    versions={template['id']:{label(q):q for q in questions}} if template else {}
    for row in rows:
        cls_scores=scores[row['class_id']]
        if row['status'] in ('absent','unscanned','duplicate_subject'):continue
        blocked=holds.get(row['student_id'],set())
        sub=submissions_by_id.get(row.get('submission_id')) if submissions_by_id and row.get('submission_id') else None
        version=None
        if sub and db is not None and template is not None:
            tid=sub.get('template_id')
            if tid and tid not in versions:
                versions[tid]={label(q):q for q in require(db,tid,'templates')['questions']}
            version=versions.get(tid)
        values={}
        for q in questions:
            if on_hold(q,blocked):continue
            title=label(q)
            if version is not None:
                actual=version.get(title)
                if not actual or actual.get('type')!=q.get('type') or actual.get('points')!=q.get('points'):
                    continue
            values[q['id']]=row['scores'].get(title)
        if row['status']=='completed' and not blocked:values['total']=row['total']
        for key,value in values.items():
            if value is not None:
                grade_scores[key].append(value)
                cls_scores[key].append(value)
    grade_ratios={k:score_ratio(grade_scores.get(k),points_by_key.get(k)) for k in points_by_key}
    score_rates={k:(rounded(r*100) if r is not None else None) for k,r in grade_ratios.items()}
    # The response contains only means for comparison classes, with no personal or count fields.
    chart={'averages':{k:mean(v) for k,v in grade_scores.items()},
           'score_rates':score_rates,
           'classes':[{'name':classes[cid]['name'],'averages':{k:mean(v) for k,v in metrics.items()}}
                      for cid,metrics in scores.items()]}
    return chart,grade_ratios


def class_questions(db,questions,rows,submissions,template,holds,grade_averages=None,grade_ratios=None):
    versions={template['id']:{label(q):q for q in questions}}
    read={}
    for row in rows:
        if row['status'] in ('absent','unscanned','duplicate_subject'):continue
        sub=submissions.get(row.get('submission_id')) if row.get('submission_id') else None
        if not sub:continue
        tid=sub['template_id']
        if tid not in versions:
            versions[tid]={label(q):q for q in require(db,tid,'templates')['questions']}
        options=objective_selections(db,sub) if any(q['type']!='subjective' for q in versions[tid].values()) else {}
        read[row['submission_id']]=(versions[tid],options)
    output=[]
    for q in questions:
        title=label(q);values=[];correct=0;graded=0;respondents=0;incomparable=0
        buckets={c:[] for c in 'ABCDEFG'[:q.get('options',4)]}
        buckets['blank']=[]
        for row in rows:
            sub_id=row.get('submission_id')
            if not sub_id or sub_id not in read:continue
            sid=row['student_id']
            version,selections=read[sub_id]
            actual=version.get(title)
            if not actual or actual['type']!=q['type'] or on_hold(actual,holds.get(sid,set())):continue
            comparable_points=actual.get('points')==q.get('points')
            if not comparable_points:
                incomparable+=1
            else:
                score=row['scores'].get(title)
                if score is not None:values.append(score)
            if q['type']=='subjective':continue
            selected=selections.get(actual['id'],set())
            respondents+=1
            for option in sorted(selected) or ['blank']:
                if option in buckets:buckets[option].append(row['name'])
            if actual.get('answer'):
                graded+=1
                correct+=selected==set(actual['answer'])
        ratio=score_ratio(values,q['points'])
        grade_ratio=(grade_ratios or {}).get(q['id'])
        item={
            'id':q['id'],'number':title,'type':q['type'],'points':q['points'],'average':mean(values),
            'scored_count':len(values),
            'score_rate':rounded(ratio*100) if ratio is not None else None,
            'raw_score_rate':ratio*100 if ratio is not None else None,
            'difficulty':difficulty_tier(ratio),
            'grade_average':(grade_averages or {}).get(q['id']),
            'grade_score_rate':rounded(grade_ratio*100) if grade_ratio is not None else None,
            'rate_diff':rounded((ratio-grade_ratio)*100) if (ratio is not None and grade_ratio is not None) else None,
            'incomparable_count':incomparable,
        }
        if q['type']=='subjective':
            item.update(count=len(values),bands=score_bands(values,q['points']))
        else:
            item.update(answer=q.get('answer',[]),count=respondents,graded=graded,correct=correct,
                        correct_rate=percent(correct,graded),options=buckets)
        output.append(item)
    return output


@router.get('/paper-lesson')
def paper_lesson(group_id:str,class_id:str,current=Depends(user)):
    with connect() as db:
        db.execute('BEGIN')
        group=require(db,group_id,'groups')
        subject_obj=require(db,group['subject_id'],'subjects')
        project_obj=get(db,subject_obj.get('project_id'),'projects') or {}
        if group.get('statistics_mode') or project_obj.get('category')=='statistics':
            raise HTTPException(404,'统计项目请使用统计汇总入口')
        if not group.get('frozen'):
            raise HTTPException(403, '成绩发布后可讲评')
        allowed=result_class_scope(db,group,current)
        if allowed is not None and class_id not in allowed:raise HTTPException(403,'无权讲评该班本科目')
        classes={c['id']:c for c in objects(db,'classes')}
        if class_id not in classes:raise HTTPException(404,'班级不存在')
        cls=classes[class_id];grade=grade_key(cls)
        subject=subject_obj['name'].strip()
        from .class_memberships import class_type, score_rows, class_rows
        from .subject_scope import covers_subject, matches_teaching_class
        if not matches_teaching_class(cls, subject):
            raise HTTPException(403,'班级科目与题卡不一致')
        peers={cid:c for cid,c in classes.items() if grade_key(c)==grade and class_type(c)==class_type(cls)
               and matches_teaching_class(c, subject)}
        if allowed is None:
            all_classes=True
            ids=set(peers)
        else:
            from .school import entity_school_tags
            from .visibility import has_grade_wide_subject, resolve_teacher_permissions
            ctx=resolve_teacher_permissions(db,current['id'])
            teaching_peers=[c for cid,c in peers.items() if
                cid in allowed and covers_subject(c.get('teaching',{}).get(current['id'],{}).get('subjects',[]),subject)
            ]
            ids=allowed.intersection(peers)
            all_classes=bool(grade[1]) and has_grade_wide_subject(db,current['id'],cls.get('grade_id'),subject,ctx=ctx)
            if grade[1] and teaching_peers and class_type(cls) == 'administrative':
                if not ctx.school_names:
                    ids=set(peers)
                else:
                    teaching_schools={school for c in teaching_peers for school in entity_school_tags(c.get('tags'),ctx.school_names)}
                    same_schools=teaching_schools.intersection(entity_school_tags(cls.get('tags'),ctx.school_names))
                    ids.update(cid for cid,c in peers.items()
                               if same_schools.intersection(entity_school_tags(c.get('tags'),ctx.school_names)))
        base_rows=card_result_rows(db,group,convert_scores=False)
        rows=class_rows(score_rows(db,group,base_rows),ids)
        own=[r for r in rows if r['class_id']==class_id]
        if not own:raise HTTPException(404,'该班无此题卡的成绩记录')
        template=require(db,group['template_id'],'templates')
        questions=sorted(template['questions'],key=lambda q:q['number'])
        full_score=sum(q['points'] for q in questions)
        submissions=find(db,'submissions',group_id=group_id)
        subs_by_id={s['id']:s for s in submissions}
        holds=review_holds(db,submissions)
        chart,grade_ratios=grade_comparison(rows,questions,holds,classes,full_score=full_score,submissions_by_id=subs_by_id,db=db,template=template)
        chart['grade_wide']=all_classes
        items=class_questions(db,questions,own,subs_by_id,template,holds,chart['averages'],grade_ratios)
        weak_order=[item['id'] for _,item in sorted(enumerate(items),key=lambda pair:(pair[1]['raw_score_rate'] is None,pair[1]['raw_score_rate'] if pair[1]['raw_score_rate'] is not None else 0.0,pair[0]))]
        return {'group_id':group_id,'class_id':class_id,'full_score':full_score,
                'questions':items,'weak_order':weak_order,'comparison':chart}
