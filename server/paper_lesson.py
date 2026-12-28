"""Classroom paper discussion within the teacher's live or published result scope."""
from collections import defaultdict
from fastapi import APIRouter, Depends, HTTPException
from .analysis import rounded
from .db import connect, find, get, objects
from .dependencies import require, user
from .merged_questions import label
from .result_reports import mean, percent
from .review import card_result_rows, objective_selections, result_class_scope
from .review_pools import result_columns_for_template, row_score_for_column
from .scoring import cents
from .subject_sections import question_section, questions_for_section, section_summary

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


def _lesson_label(q):
    return q.get('_display_label') or q.get('_score_key') or label(q)


def _lesson_units(template, assignments, *, db=None):
    from .question_numbers import question_sort_key
    units = []
    for col in result_columns_for_template(template, assignments, db=db):
        if col['kind'] == 'question':
            base = col['question']
            units.append({
                **base,
                'id': col['unit_id'],
                'points': base.get('points', col.get('points', 0)),
                '_score_key': col['label'],
                '_display_label': col['label'],
                '_base_label': label(base),
                '_legacy_score_keys': list(col.get('legacy_labels') or ()),
                '_member_ids': [base['id']],
                '_anchor_id': col['anchor_id'],
                '_split_index': 0,
            })
        elif col['kind'] == 'split_question':
            base = col['question']
            mids = list(col.get('member_ids') or [col['anchor_id']])
            units.append({
                **base,
                'id': col['unit_id'],
                'type': base.get('type', 'subjective'),
                'points': col['points'],
                '_score_key': col['label'],
                '_display_label': col['label'],
                '_base_label': label(base),
                '_legacy_score_keys': list(col.get('legacy_labels') or ()),
                '_member_ids': mids,
                '_anchor_id': col['anchor_id'],
                '_split_item_id': col.get('split_item_id'),
                '_split_index': base.get('_split_index', 0),
                '_is_split': True,
            })
        else:
            members = col['questions']
            base = members[0]
            units.append({
                **base,
                'id': col['unit_id'],
                'type': 'subjective',
                'points': col['points'],
                '_score_key': col['label'],
                '_display_label': col['label'],
                '_base_label': label(base),
                '_legacy_score_keys': list(col.get('legacy_labels') or ()),
                '_member_ids': [m['id'] for m in members],
                '_anchor_id': col['anchor_id'],
                '_pool_members': members,
                '_split_index': 0,
            })
    units.sort(key=lambda item: (question_sort_key(item.get('number')), item.get('_split_index', 0)))
    return units


def _version_units_map(db, template, assignments=None):
    assigns = find(db, 'assignments', template_id=template['id']) if assignments is None else assignments
    return {_lesson_label(u): u for u in _lesson_units(template, assigns, db=db)}


def _unit_section(template, q, raw_by_id):
    if not template:
        return None
    mids = q.get('_member_ids') or [q.get('id')]
    found = {}
    for mid in mids:
        raw_q = raw_by_id.get(mid)
        if not raw_q:
            continue
        sec = question_section(template, raw_q)
        if sec:
            found[sec['key']] = sec
    return next(iter(found.values())) if len(found) == 1 else None


def on_hold(q,holds):
    if '*' in holds or q['id'] in holds or _lesson_label(q) in holds or label(q) in holds:
        return True
    if q.get('_anchor_id') and q['_anchor_id'] in holds:
        return True
    if q.get('_base_label') and q['_base_label'] in holds:
        return True
    if any(mid in holds for mid in q.get('_member_ids') or ()):
        return True
    if any(on_hold(m, holds) for m in q.get('_pool_members') or ()):
        return True
    return any(str(p['number']) in holds for p in q.get('parts',[]))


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
    sec_defs = section_summary(template) if template else []
    sec_qids = {s['key']: {sq['id'] for sq in questions_for_section(template, s['key'])} for s in sec_defs}
    for sec in sec_defs:
        points_by_key[f"section:{sec['key']}"] = sec['points']
    versions={template['id']:{_lesson_label(q):q for q in questions}} if template else {}
    for row in rows:
        cls_scores=scores[row['class_id']]
        if row['status'] in ('absent','unscanned','duplicate_subject'):continue
        blocked=holds.get(row['student_id'],set())
        sub=submissions_by_id.get(row.get('submission_id')) if submissions_by_id and row.get('submission_id') else None
        version=None
        if sub and db is not None and template is not None:
            tid=sub.get('template_id')
            if tid and tid not in versions:
                other_tpl=require(db,tid,'templates')
                versions[tid]=_version_units_map(db,other_tpl)
            version=versions.get(tid)
        values={}
        for q in questions:
            if on_hold(q,blocked):continue
            title=_lesson_label(q)
            if version is not None:
                actual=version.get(title)
                if not actual or actual.get('type')!=q.get('type') or actual.get('points')!=q.get('points'):
                    continue
            values[q['id']]=row_score_for_column(row,q)
        if row['status']=='completed' and not blocked:values['total']=row['total']
        for sec in sec_defs:
            allowed_qids=sec_qids.get(sec['key'], set())
            sq_list=[q for q in questions if allowed_qids and set(q.get('_member_ids') or [q['id']]) <= allowed_qids]
            if sq_list and all(q['id'] in values and values[q['id']] is not None for q in sq_list):
                values[f"section:{sec['key']}"] = round(sum(float(values[q['id']]) for q in sq_list), 2)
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
    versions={template['id']:{_lesson_label(q):q for q in questions}}
    raw_by_id={rq['id']:rq for rq in template.get('questions',[])}
    read={}
    for row in rows:
        if row['status'] in ('absent','unscanned','duplicate_subject'):continue
        sub=submissions.get(row.get('submission_id')) if row.get('submission_id') else None
        if not sub:continue
        tid=sub['template_id']
        if tid not in versions:
            other_tpl=require(db,tid,'templates')
            versions[tid]=_version_units_map(db,other_tpl)
        options=objective_selections(db,sub) if any(q['type']!='subjective' for q in versions[tid].values()) else {}
        read[row['submission_id']]=(versions[tid],options)
    output=[]
    for q in questions:
        title=_lesson_label(q);values=[];correct=0;graded=0;respondents=0;incomparable=0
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
                score=row_score_for_column(row,q)
                if score is not None:values.append(score)
            if q['type']=='subjective':continue
            selected=selections.get(actual['id'],set())
            respondents+=1
            for option in sorted(selected) or ['blank']:
                if option in buckets:buckets[option].append(row['name'])
            if actual.get('answer'):
                graded+=1
                from .scoring import objective_is_correct
                correct+=objective_is_correct(selected,actual['answer'],actual.get('rule'))
        ratio=score_ratio(values,q['points'])
        grade_ratio=(grade_ratios or {}).get(q['id'])
        sec = _unit_section(template, q, raw_by_id)
        item={
            'id':q['id'],'number':title,'type':q['type'],'points':q['points'],'average':mean(values),
            'section_key': sec['key'] if sec else None,
            'section_label': sec['label'] if sec else None,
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
        allowed=result_class_scope(db,group,current)
        if allowed is not None and class_id not in allowed:raise HTTPException(403,'无权讲评该班本科目')
        classes={c['id']:c for c in objects(db,'classes')}
        if class_id not in classes:raise HTTPException(404,'班级不存在')
        cls=classes[class_id];grade=grade_key(cls)
        subject=subject_obj['name'].strip()
        from .class_memberships import class_type, score_rows, class_rows
        from .subject_scope import matches_teaching_class
        if not matches_teaching_class(cls, subject):
            raise HTTPException(403,'班级科目与题卡不一致')
        peers={cid:c for cid,c in classes.items() if grade_key(c)==grade and class_type(c)==class_type(cls)
               and matches_teaching_class(c, subject)}
        ids=set(peers) if allowed is None else allowed.intersection(peers)
        all_classes=ids==set(peers)
        base_rows=card_result_rows(db,group,convert_scores=False)
        rows=class_rows(score_rows(db,group,base_rows,allowed),ids)
        own=[r for r in rows if r['class_id']==class_id]
        if not own:raise HTTPException(404,'该班无此题卡的成绩记录')
        template=require(db,group['template_id'],'templates')
        assignments=find(db,'assignments',template_id=template['id'])
        questions=_lesson_units(template,assignments,db=db)
        full_score=round(sum(float(q['points']) for q in questions),2)
        submissions=find(db,'submissions',group_id=group_id)
        subs_by_id={s['id']:s for s in submissions}
        holds=review_holds(db,submissions)
        chart,grade_ratios=grade_comparison(rows,questions,holds,classes,full_score=full_score,submissions_by_id=subs_by_id,db=db,template=template)
        chart['grade_wide']=all_classes
        items=class_questions(db,questions,own,subs_by_id,template,holds,chart['averages'],grade_ratios)
        weak_order=[item['id'] for _,item in sorted(enumerate(items),key=lambda pair:(pair[1]['raw_score_rate'] is None,pair[1]['raw_score_rate'] if pair[1]['raw_score_rate'] is not None else 0.0,pair[0]))]
        return {'group_id':group_id,'class_id':class_id,'full_score':full_score,
                'subject_sections': section_summary(template),
                'questions':items,'weak_order':weak_order,'comparison':chart}
