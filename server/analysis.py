from .merged_questions import label as question_label
from .question_numbers import major_question_key, question_all_numbers, question_sort_key
import json
import math
import re
from collections import Counter, defaultdict
from decimal import Decimal, ROUND_HALF_UP
from statistics import median, pstdev
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from .cache import cached_json, db_audit_epoch
from .db import connect, find, get, objects
from .dependencies import user, require
from .exam_status import project_views
from .export_tables import ExportTable, FileFormat, table_response, ranking_response
from .review import card_result_rows, results_for
from .room_tags import includes
from .result_filters import (STATUS_NAMES, ResultFilters, result_filter_query, filter_rows,
                             filter_options, summary_school, unique_answer_rows, has_answer)
from .subject_sections import TECH_SECTION_LABELS, project_row_to_section, questions_for_section, section_summary

router=APIRouter(prefix='/api/v1')


def rounded(value):
    return float(Decimal(str(value)).quantize(Decimal('.01'),rounding=ROUND_HALF_UP)) if value is not None else None


def describe(values,maximum,pass_ratio,excellent_ratio):
    count=len(values)
    amounts=[Decimal(str(v)) for v in values];full=Decimal(str(maximum))
    passed=sum(v>=full*Decimal(str(pass_ratio)) for v in amounts);excellent=sum(v>=full*Decimal(str(excellent_ratio)) for v in amounts)
    return {'analyzed':count,'average':rounded(sum(amounts)/count) if count else None,'median':rounded(median(values)) if count else None,'minimum':min(values) if count else None,'maximum':max(values) if count else None,'standard_deviation':rounded(pstdev(values)) if count else None,'score_rate':rounded(100*sum(amounts)/(full*count)) if count and full>0 else None,'pass_count':passed,'pass_rate':rounded(100*Decimal(passed)/count) if count else None,'excellent_count':excellent,'excellent_rate':rounded(100*Decimal(excellent)/count) if count else None}


def _actual_answer(row):
    return bool(row.get('submission_id')) or row.get('status') != 'unscanned'


def _project_schools(db, group):
    subject = get(db, group.get('subject_id'), 'subjects') or {}
    project = get(db, subject.get('project_id'), 'projects') or {}
    return project.get('school_tags') or []


def _subject_groups(db, subject_id, fallback_groups=()):
    """Return all template-bearing groups in `subject_id`, falling back to preloaded groups in DB-less mocks."""
    if not subject_id:
        return []
    if db is not None and hasattr(db, 'execute'):
        try:
            return [g for g in find(db, 'groups', subject_id=subject_id) if g.get('template_id')]
        except TypeError:
            pass
    return [g for g in fallback_groups if g.get('subject_id') == subject_id and g.get('template_id')]


def _snapshot_actual_counts(db, group, current=None, rows=None):
    """Count actual answers per student_id recorded in a group's latest published snapshot.

    When `group` is frozen and the caller has already loaded & projected `rows` (via
    `published_rows`), reuse those rows directly to avoid re-reading and re-projecting the
    same snapshot. Otherwise, read the immutable `result-snapshots` record and, for
    non-admin/manager callers, project through `class_scope` + `score_rows` directly without
    depending on live `result_groups` membership.
    """
    if group.get('frozen') and rows is not None:
        return Counter(r['student_id'] for r in rows if _actual_answer(r))
    snap_id = group.get('result_snapshot_id')
    snapshot = get(db, snap_id, 'result-snapshots') if snap_id else None
    if snapshot is not None:
        snap_rows = snapshot.get('rows') or ()
        if current is not None and current.get('role') not in ('admin', 'manager'):
            from .class_memberships import score_rows
            from .visibility import class_scope
            allowed_classes = class_scope(db, current['id'], group.get('subject_id'))
            if not allowed_classes:
                return Counter()
            snap_rows = score_rows(db, group, snap_rows, allowed_classes)
        return Counter(r['student_id'] for r in snap_rows if _actual_answer(r))
    if not group.get('frozen'):
        return Counter()
    if current is None:
        src = card_result_rows(db, group, convert_scores=False)
    else:
        try:
            src = results_for(db, group['id'], current, convert_scores=False)
        except HTTPException:
            return Counter()
    return Counter(r['student_id'] for r in src if _actual_answer(r))


def _subject_snapshot_counts(db, subject_ids, current=None, loaded_groups=None, preloaded_rows=None):
    """Count actual answers per (subject_id, student_id) across all published snapshots
    in `subject_ids`, evaluated before group/grade/class/section filters or live visibility
    changes caused by reopening a sibling card after student class transfers.
    """
    preloaded_rows = preloaded_rows or {}
    loaded_groups = list(loaded_groups or ())
    by_subject = {}
    for g in loaded_groups:
        sid = g.get('subject_id')
        if sid in subject_ids and g.get('template_id'):
            by_subject.setdefault(sid, {})[g['id']] = g
    for sid in subject_ids:
        if not sid:
            continue
        for g in _subject_groups(db, sid, loaded_groups):
            by_subject.setdefault(sid, {}).setdefault(g['id'], g)
    totals = Counter()
    per_group = {}
    for sid, group_map in by_subject.items():
        for gid, g in group_map.items():
            counts = _snapshot_actual_counts(db, g, current=current, rows=preloaded_rows.get(gid))
            per_group[gid] = counts
            for student_id, cnt in counts.items():
                totals[(sid, student_id)] += cnt
    return totals, per_group


def _mark_other_card_duplicates(db, group, current, rows):
    """A single-card drill-down must exclude the same anomalies as the project.

    For a frozen (published) card, cross-card duplicate detection checks the published
    snapshots of all sibling groups in the same subject via `_snapshot_actual_counts`
    (which projects each snapshot through the caller's authorized `class_scope` + `score_rows`
    identically across frozen and reopened states).
    Unfrozen cards check all visible sibling cards so duplicate anomalies appear before publishing.
    """
    if not rows:
        return rows
    is_frozen = bool(group.get('frozen'))
    siblings = [
        g for g in find(db, 'groups', subject_id=group['subject_id'])
        if g['id'] != group['id'] and g.get('template_id')
    ] if group.get('subject_id') else []
    if not is_frozen and siblings and current is not None and current['role'] not in ('admin', 'manager'):
        from .visibility import result_groups
        visible = result_groups(db, current['id'])
        siblings = [g for g in siblings if g['id'] in visible]
    elsewhere = set()
    for sibling in siblings:
        if is_frozen:
            elsewhere.update(_snapshot_actual_counts(db, sibling, current=current).keys())
        else:
            sibling_rows = (card_result_rows(db, sibling, convert_scores=False) if current is None
                            else results_for(db, sibling['id'], current, convert_scores=False))
            elsewhere.update(r['student_id'] for r in sibling_rows if _actual_answer(r))
    # Older published snapshots may still contain duplicate rows for the same student within the card.
    counts = Counter(r['student_id'] for r in rows if _actual_answer(r))
    return [
        {**r, 'status': 'duplicate_subject', 'total': None, 'converted_score': None,
         'scored_total': None, 'scored_questions': 0, 'partial': False, 'scores': dict.fromkeys(r.get('scores') or {})}
        if _actual_answer(r) and (r['student_id'] in elsewhere or counts[r['student_id']] > 1
                                  or r['status'] == 'duplicate_subject') else r for r in rows
    ]


def _group_full_score(db, group):
    tid = group.get('template_id')
    tpl = get(db, tid, 'templates') if tid else None
    if not tpl:
        return None
    return round(sum(float(q['points']) for q in (tpl.get('questions') or ())), 2)


def _published_snapshot_rows(db, group):
    if group.get('frozen'):
        return card_result_rows(db, group, convert_scores=False)
    snap_id = group.get('result_snapshot_id')
    if not snap_id:
        return None
    snapshot = get(db, snap_id, 'result-snapshots')
    if snapshot is None:
        return None
    return [{k: v for k, v in r.items() if k != 'converted_score'} for r in (snapshot.get('rows') or ())]


def _grade_class_averages(db, group, scope_rows):
    """Publish a fixed aggregate for grades already visible to this teacher,
    merging comparable sibling cards within the same exam, subject, and grade.
    """
    from .class_memberships import class_rows, score_rows
    from .paper_lesson import grade_key

    classes = {cls['id']: cls for cls in objects(db, 'classes')}

    def grade_of(row):
        return grade_key(classes.get(row['class_id'], row))

    visible_grades = {grade_of(row) for row in class_rows(scope_rows, expand=True)}
    if not visible_grades:
        return []

    is_frozen = bool(group.get('frozen'))
    base_full = _group_full_score(db, group)
    subject_cards = _subject_groups(db, group.get('subject_id'), [group])
    if all(g['id'] != group['id'] for g in subject_cards):
        subject_cards = [group, *subject_cards]

    cohorts = defaultdict(list)
    included_groups_by_grade = defaultdict(set)
    excluded_grades = set()

    for card in subject_cards:
        same_card = card['id'] == group['id']
        if same_card:
            comparable = True
            card_rows = card_result_rows(db, card, convert_scores=False)
        else:
            card_full = _group_full_score(db, card)
            same_scale = (base_full is None or card_full is None or card_full == base_full)
            if is_frozen:
                snap_rows = _published_snapshot_rows(db, card)
                comparable = bool(same_scale and snap_rows is not None)
                card_rows = snap_rows if comparable else card_result_rows(db, card, convert_scores=False)
            else:
                comparable = same_scale
                card_rows = card_result_rows(db, card, convert_scores=False)

        if not comparable:
            for row in class_rows(score_rows(db, card, card_rows), expand=True):
                if _actual_answer(row):
                    grade = grade_of(row)
                    if grade in visible_grades:
                        excluded_grades.add(grade)
            continue

        dedup_group = {**card, 'frozen': True} if (is_frozen and not card.get('frozen')) else card
        marked = _mark_other_card_duplicates(db, dedup_group, None, card_rows)
        for row in class_rows(score_rows(db, card, marked), expand=True):
            grade = grade_of(row)
            if grade in visible_grades:
                cohorts[grade].append(row)
                if _actual_answer(row) or same_card:
                    included_groups_by_grade[grade].add(card['id'])

    def average(rows):
        scores = []
        for row in unique_answer_rows(rows):
            if row['status'] in ('absent', 'duplicate_subject'):
                continue
            score = row.get('total')
            if score is None:
                score = row.get('scored_total')
            if score is not None:
                scores.append(Decimal(str(score)))
        return rounded(sum(scores) / len(scores)) if scores else None

    output = []
    for grade, rows in sorted(cohorts.items()):
        by_class = defaultdict(list)
        for row in rows:
            by_class[row['class_id']].append(row)
        if grade not in excluded_grades:
            scope = 'grade'
        elif len(included_groups_by_grade[grade]) > 1:
            scope = 'comparable_cards'
        else:
            scope = 'card'
        output.append({
            'grade': classes.get(rows[0]['class_id'], {}).get('grade') or rows[0].get('grade') or '',
            'average': average(rows),
            'scope': scope,
            'classes': [{'name': cohort[0]['class_name'], 'average': average(cohort)}
                        for cohort in by_class.values()],
        })
    return output


def analyze(db,group_id,current,metric='raw',include_absent=False,pass_ratio=.6,excellent_ratio=.85,room_tag_id=None,filters=None,section=None,include_grade_averages=False):
    if metric not in ('raw','converted') or not math.isfinite(pass_ratio) or not math.isfinite(excellent_ratio) or not 0<=pass_ratio<=excellent_ratio<=1:raise HTTPException(422,'统计口径或比例无效')
    group=require(db,group_id,'groups')
    template=require(db,group.get('template_id'),'templates')
    configured_sections = section_summary(template)
    section_key = section.strip() if isinstance(section, str) and section.strip() else None
    if section_key:
        if metric == 'converted':
            raise HTTPException(422, '分科筛选仅支持按原始分统计，赋分仅适用于技术总分')
        active_questions = questions_for_section(template, section_key)
    else:
        active_questions = template['questions']
    from .gradebook import published_rows
    scope_rows=published_rows(db,group,current) if group.get('frozen') else results_for(db,group_id,current)
    grade_averages = []
    if include_grade_averages and current['role'] == 'teacher' and metric == 'raw' and not section_key:
        grade_averages = _grade_class_averages(db, group, scope_rows)
    scope_rows = _mark_other_card_duplicates(db, group, current, scope_rows)
    if section_key:
        scope_rows = [project_row_to_section(r, active_questions, section_key) for r in scope_rows]
    subject=get(db,group.get('subject_id'),'subjects') or {}
    project=get(db,subject.get('project_id'),'projects') or {}
    project_schools=list(project.get('school_tags') or [])
    rows=filter_rows(scope_rows,filters,room_tag_id,project_schools)
    if filters and filters.group_ids and group_id not in filters.group_ids:rows=[]
    maximum=round(sum(float(q['points']) for q in active_questions), 2)
    from .conversion_bindings import resolve as resolve_conversion
    resolved_group=resolve_conversion(db,group)
    conversion_enabled=False if section_key else bool(resolved_group.get('conversion_id'))
    if metric=='converted':
        if not resolved_group.get('conversion_id'):raise HTTPException(422,'本题卡组尚未配置赋分')
        from .conversion import active_config
        conversion=active_config(resolved_group,require(db,resolved_group['conversion_id'],'score-conversions'))
        maximum=float(conversion.get('table_ceiling',max(float(v) for v in conversion['table'].values()))) if conversion.get('mode')=='table' else max(float(s[k]) for s in conversion['segments'] for k in ('target_min','target_max'))
    key='total' if metric=='raw' else 'converted_score'
    def effective_value(row):
        if row.get('status')=='duplicate_subject':
            return None
        if section_key and row.get('unsplittable_pools'):
            return None
        if metric=='converted':
            return row.get('converted_score')
        val=row.get('total')
        return val if val is not None else row.get('scored_total')
    def summarize(cohort):
        values=[v for r in cohort if r['status']!='duplicate_subject' and (include_absent or r['status']!='absent') and (v:=effective_value(r)) is not None]
        partial_cnt=sum(1 for r in cohort if r['status']=='pending' and r.get('scored_total') is not None)
        return {'records':len(cohort),'completed':sum(r['status']=='completed' for r in cohort),'absent':sum(r['status']=='absent' for r in cohort),'pending':sum(r['status']=='pending' for r in cohort),'unscanned':sum(r['status']=='unscanned' for r in cohort),'duplicate':sum(r['status']=='duplicate_subject' for r in cohort),'partial_count':partial_cnt,**describe(values,maximum,pass_ratio,excellent_ratio)}
    by_class=[]
    for cid in sorted({r['class_id'] for r in rows}):
        cohort=[r for r in rows if r['class_id']==cid]
        by_class.append({'id':cid,'name':cohort[0]['class_name'],'grade':cohort[0]['grade'],**summarize(cohort)})
    unique_rows=unique_answer_rows(rows)
    from .review_pools import result_columns_for_template, row_score_for_column
    allowed_ids={q['id'] for q in active_questions}
    score_questions=[]
    for col in result_columns_for_template(template,find(db,'assignments',template_id=template['id'])):
        if col['kind']=='pool':
            if all(q['id'] in allowed_ids for q in col['questions']):
                score_questions.append({
                    'id':col['anchor_id'],
                    'number':col['questions'][0]['number'],
                    'type':'subjective',
                    'points':col['points'],
                    '_pool_label':col['label'],
                    '_score_key':col['label'],
                    '_legacy_score_keys':list(col.get('legacy_labels') or ()),
                    '_source_qids':[q['id'] for q in col['questions']],
                })
        elif col['kind']=='split_question':
            mids = col.get('member_ids') or [col['question']['id']]
            if all(mid in allowed_ids for mid in mids):
                score_questions.append({
                    **col['question'],
                    '_score_key':col['label'],
                    '_legacy_score_keys':list(col.get('legacy_labels') or ()),
                    '_source_qids':mids,
                })
        elif col['question']['id'] in allowed_ids:
            q_item = {
                **col['question'],
                '_score_key':col['label'],
                '_legacy_score_keys':list(col.get('legacy_labels') or ()),
                '_source_qids':[col['question']['id']],
            }
            if col['label'] != question_label(col['question']):
                q_item['_pool_label'] = col['label']
            score_questions.append(q_item)
    active_questions=score_questions
    questions=[]
    for q in active_questions:
        lbl = q.get('_score_key') or q.get('_pool_label') or question_label(q)
        values=[
            v
            for r in unique_rows
            if r['status']!='duplicate_subject'
            and (include_absent or r['status']!='absent')
            and (v := row_score_for_column(r, q)) is not None
        ]
        questions.append({'id':q['id'],'number':lbl if (q.get('parts') or q.get('group_items') or q.get('_pool_label') or lbl != question_label(q)) else q['number'],'type':q['type'],'points':q['points'],**describe(values,q['points'],pass_ratio,excellent_ratio)})
    group_buckets={}
    raw_q_map={q['id']:q for q in template.get('questions',[])}
    for q in active_questions:
        major, mlabel = major_question_key(q)
        gkey = major if major is not None else question_label(q)
        bucket = group_buckets.setdefault(gkey, {'major': major, 'label': f'第 {mlabel} 题' if major is not None else str(mlabel), 'questions': [], 'source_qids': set()})
        bucket['questions'].append(q)
        bucket['source_qids'].update(q.get('_source_qids') or [q['id']])
    question_groups=[]
    for _, bucket in sorted(group_buckets.items(), key=lambda pair: question_sort_key(pair[0])):
        g_qs = sorted(bucket['questions'], key=lambda item: (question_sort_key(item.get('number')), item.get('_split_index', 0)))
        unique_raw = [raw_q_map[qid] for qid in bucket['source_qids'] if qid in raw_q_map]
        item_count = sum(len(question_all_numbers(item)) for item in unique_raw) if unique_raw else sum(len(question_all_numbers(item)) for item in g_qs)
        if item_count < 2 and len(g_qs) < 2:
            continue
        g_labels = [item.get('_score_key') or item.get('_pool_label') or question_label(item) for item in g_qs]
        g_points = round(sum(float(item.get('points', 0)) for item in g_qs), 2)
        g_values = []
        for r in unique_rows:
            if r['status'] == 'duplicate_subject' or (not include_absent and r['status'] == 'absent'):
                continue
            item_vals = [row_score_for_column(r, item) for item in g_qs]
            if item_vals and all(v is not None for v in item_vals):
                g_values.append(round(sum(float(v) for v in item_vals), 2))
        stats = describe(g_values, g_points, pass_ratio, excellent_ratio)
        question_groups.append({
            'major': bucket['major'],
            'label': bucket['label'],
            'question_labels': g_labels,
            'item_count': item_count,
            'points': g_points,
            **stats,
            'mean': stats['average'],
            'std': stats['standard_deviation'],
        })
    eligible=[r for r in unique_rows if effective_value(r) is not None and (include_absent or r['status']!='absent')]
    rank_eligible=[r for r in scope_rows if effective_value(r) is not None and (include_absent or r['status']!='absent')]
    # Competition ranks: ties share their rank and the next rank has a gap.
    score_counts={}
    class_counts={}
    for row in rank_eligible:
        value=effective_value(row);score_counts[value]=score_counts.get(value,0)+1
    from .class_memberships import class_rows
    for row in class_rows(rank_eligible,expand=True):
        value=effective_value(row)
        counts=class_counts.setdefault(row['class_id'],{});counts[value]=counts.get(value,0)+1
    def rank_map(counts):
        rank=1;mapping={}
        for score in sorted(counts,reverse=True):mapping[score]=rank;rank+=counts[score]
        return mapping
    overall_ranks=rank_map(score_counts);class_ranks={cid:rank_map(counts) for cid,counts in class_counts.items()}
    ranked=[]
    for row in rows:
        value=effective_value(row);valid=value is not None and (include_absent or row['status']!='absent')
        ranked.append({**row,'effective_score':value,'scope_rank':overall_ranks[value] if valid else None,'class_rank':class_ranks[row['class_id']][value] if valid else None})
    values=[effective_value(r) for r in eligible]
    from .scoring import cents
    low=min(0,min((cents(v) for v in values),default=0));high=max(cents(maximum),max((cents(v) for v in values),default=0));width=max(1,(high-low+9)//10)
    buckets=max(1,(high-low+width-1)//width)
    distribution=[{'lower':(low+i*width)/100,'upper':min(high,low+(i+1)*width)/100,'upper_inclusive':i==buckets-1,'count':0} for i in range(buckets)]
    for value in values:distribution[min(buckets-1,max(0,(cents(value)-low)//width))]['count']+=1
    summary=summarize(unique_rows)
    school_buckets={}
    for row in unique_rows:
        if sc := summary_school(row, project_schools):
            school_buckets.setdefault(sc,[]).append(row)
    schools_summary=[{'school':sc,**summarize(cohort)} for sc,cohort in sorted(school_buckets.items())]
    section_subtotals = []
    if not section_key and configured_sections:
        for sec in configured_sections:
            sec_qs = questions_for_section(template, sec['key'])
            sec_rows = [project_row_to_section(r, sec_qs, sec['key']) for r in unique_rows]
            sec_full = sec['points']
            sec_vals = [
                v
                for r in sec_rows
                if r['status'] != 'duplicate_subject'
                and not r.get('unsplittable_pools')
                and (include_absent or r['status'] != 'absent')
                and (v := (r.get('total') if r.get('total') is not None else r.get('scored_total'))) is not None
            ]
            section_subtotals.append({
                'key': sec['key'],
                'label': sec['label'],
                'question_count': sec['question_count'],
                'full_score': sec_full,
                'has_unsplittable': any(bool(r.get('unsplittable_pools')) for r in sec_rows),
                **describe(sec_vals, sec_full, pass_ratio, excellent_ratio),
            })
    is_pub=bool(group.get('frozen'))
    return {'room_tag_id':room_tag_id,'group_id':group_id,'group_name':group['name'],'subject_name':subject.get('name',''),'published':is_pub,'conversion_enabled':conversion_enabled,'in_progress':bool(not is_pub or summary['pending']>0),'school_tags':sorted({sc for r in scope_rows for sc in (r.get('school_tags') or [])}|set(project_schools)),'roster_configured':bool(group.get('roster_id') or group.get('grade_id')),'metric':metric,'full_score':maximum,'include_absent':include_absent,'pass_ratio':pass_ratio,'excellent_ratio':excellent_ratio,'rank_scope':'group' if current['role'] in ('admin','manager') else 'assigned_classes','subject_sections':configured_sections,'active_section':section_key,'section_subtotals':section_subtotals,'summary':summary,'grade_averages':grade_averages,'schools':schools_summary,'classes':by_class,'questions':questions,'question_groups':question_groups,'distribution':distribution,'students':ranked}


@router.get('/analysis/group')
def group_analysis(group_id:str,metric:str='raw',include_absent:bool=False,pass_ratio:float=.6,excellent_ratio:float=.85,current=Depends(user),room_tag_id:str|None=None,section:str|None=None,filters:ResultFilters=Depends(result_filter_query),
                   include_students:bool=True,students_page:int|None=Query(None,ge=1),students_page_size:int=Query(50,ge=1,le=200)):
    filter_payload = {
        'class_ids': sorted(filters.class_ids) if filters else [],
        'student_ids': sorted(filters.student_ids) if filters else [],
        'statuses': sorted(filters.statuses) if filters else [],
        'q': filters.q if filters else '',
        'group_ids': sorted(filters.group_ids) if filters else [],
        'school_tags': sorted(filters.school_tags) if filters else [],
    }
    cache_key = json.dumps({
        'group_id': group_id,
        'metric': metric,
        'include_absent': include_absent,
        'pass_ratio': pass_ratio,
        'excellent_ratio': excellent_ratio,
        'room_tag_id': room_tag_id or '',
        'section': (section or '').strip(),
        'filters': filter_payload,
        'uid': 'admin' if current['role'] == 'admin' else current['id'],
        'role': current['role'],
    }, sort_keys=True, ensure_ascii=False)
    domains = ('groups', 'subjects', 'projects', 'grades', 'templates', 'submissions', 'pages', 'classes', 'students', 'tasks', 'review_results', 'regrade_queue', 'score-conversions', 'conversion-bindings', 'result-snapshots', 'room-tags', 'tags', 'tag-meta', 'users', 'teacher-profiles', 'assignments', 'rosters', 'deletion_locks')

    def _compute():
        with connect() as db:
            db.execute('BEGIN')
            return analyze(db,group_id,current,metric,include_absent,pass_ratio,excellent_ratio,room_tag_id,filters,section=section,include_grade_averages=True)

    data=cached_json('analysis-group-v5', cache_key, domains, 300, _compute, min_fresh_seconds=5)
    all_students=data.get('students',[])
    data['students_total']=len(all_students)
    if not include_students:data['students']=[]
    elif students_page is not None:
        start=(students_page-1)*students_page_size
        data['students']=all_students[start:start+students_page_size]
    return data


def project_result_groups(db,identifier,current):
    project=require(db,identifier,'projects')
    if project.get('category')=='statistics':
        raise HTTPException(404,'请在统计项目中查看选项汇总')
    subjects={s['id']:s for s in find(db,'subjects',project_id=identifier)}
    groups=[g for g in objects(db,'groups') if g.get('subject_id') in subjects and g.get('template_id')]
    if current['role'] not in ('admin','manager'):
        from .visibility import has_any_result_scope, result_groups
        if not has_any_result_scope(db,current['id']):
            raise HTTPException(403,'未配置任教班级或成绩查看权限')
        visible=result_groups(db,current['id'])
        groups=[g for g in groups if g['id'] in visible]
        if not groups:raise HTTPException(403,'本考试暂无可见范围的成绩记录')
    return project, subjects, groups


def project_rows(db,identifier,current,group_ids=None,class_ids=None):
    from .conversion_bindings import resolve as resolve_conversion
    from .gradebook import published_rows
    project,subjects,groups=project_result_groups(db,identifier,current)
    if group_ids:groups=[g for g in groups if g['id'] in group_ids]
    columns=[];students={}
    teaching_selected = bool(class_ids and any(c['id'] in class_ids and c.get('class_type')=='teaching' for c in objects(db,'classes')))
    loaded_rows = {}
    for group in groups:
        is_pub = bool(group.get('frozen'))
        loaded_rows[group['id']] = published_rows(db, group, current) if is_pub else results_for(db, group['id'], current)
    subject_snap_counts, group_snap_counts = _subject_snapshot_counts(
        db, {g['subject_id'] for g in groups}, current=current, loaded_groups=groups, preloaded_rows=loaded_rows,
    )
    for group in groups:
        is_pub=bool(group.get('frozen'))
        rows=loaded_rows[group['id']]
        snap_counts=group_snap_counts.get(group['id'], Counter())
        from .class_memberships import class_rows
        rows=class_rows(rows,class_ids,expand=bool(current['role'] not in ('admin','manager')))
        if not rows and (teaching_selected or current['role'] not in ('admin','manager')):continue
        resolved_group=resolve_conversion(db,group)
        grade=(get(db,group.get('grade_id'),'grades') or {}).get('name','')
        columns.append({'id':group['id'],'subject_id':group['subject_id'],'subject':subjects[group['subject_id']]['name'],'grade':grade,'group':group['name'],'conversion_enabled':bool(resolved_group.get('conversion_id')),'published':is_pub})
        by_student={}
        for row in rows:
            cohort = row['class_id'] if row.get('class_type') == 'teaching' else None
            by_student.setdefault((row['student_id'],cohort),[]).append(row)
        for student_key,srows in by_student.items():
            sid=student_key[0]
            actual=[r for r in srows if r.get('submission_id') or r.get('status')!='unscanned']
            in_snap=bool(snap_counts[sid])
            primary=actual[0] if actual else srows[0]
            priority=(2 if actual else 0)+(1 if is_pub else 0)
            student=students.get(student_key)
            if student is None:
                student={k:primary[k] for k in ('student_id','candidate_number','name','class_id','class_name','grade')}
                student['class_type']=primary.get('class_type','administrative')
                student['_priority']=priority
                students[student_key]=student
            elif priority>student.get('_priority',-1):
                for k in ('class_id','class_name','grade'):
                    student[k]=primary[k]
                student['_priority']=priority
            for row in srows:
                row_schools=list(row.get('school_tags') or project.get('school_tags') or [])
                student['school_tags']=list(dict.fromkeys([*(student.get('school_tags') or []),*row_schools]))
                student['class_tags']=list(dict.fromkeys([*(student.get('class_tags') or []),*(row.get('class_tags') or [])]))
            if len(actual)>1 or any(r.get('status')=='duplicate_subject' for r in actual):
                merged_rooms=[]
                seen_room_ids=set()
                for r in actual:
                    for rt in (r.get('room_tags') or []):
                        rtid=rt.get('id') if isinstance(rt,dict) else rt
                        if rtid not in seen_room_ids:
                            seen_room_ids.add(rtid);merged_rooms.append(rt)
                student.setdefault('scores',{})[group['id']]={'raw':None,'scored_total':None,'partial':False,'published':is_pub,'in_published_snapshot':in_snap,'converted':None,'status':'duplicate_subject','room_tags':merged_rooms,'grade_id':primary.get('group_grade_id'),'actual_count':len(actual)}
            else:
                row=actual[0] if len(actual)==1 else srows[0]
                eff=row['total'] if row['total'] is not None else row.get('scored_total')
                student.setdefault('scores',{})[group['id']]={'raw':row['total'],'scored_total':eff,'partial':bool(row.get('partial')),'published':is_pub,'in_published_snapshot':in_snap,'converted':row.get('converted_score'),'status':row['status'],'room_tags':row.get('room_tags',[]),'grade_id':row.get('group_grade_id'),'submission_id':row.get('submission_id'),'actual_count':len(actual)}
    col_subject={c['id']:c['subject_id'] for c in columns}
    for student in students.values():
        student.pop('_priority',None)
        by_subj={}
        for gid,sc in student.get('scores',{}).items():
            by_subj.setdefault(col_subject.get(gid),[]).append((gid,sc))
        for subj_id,items in by_subj.items():
            snap_total=subject_snap_counts.get((subj_id,student['student_id']),0)
            all_actual=sum(sc.get('actual_count',0) for _,sc in items)
            snap_dup=snap_total>1 or any(sc.get('in_published_snapshot') and sc.get('status')=='duplicate_subject' for _,sc in items)
            unpub_dup=all_actual>1 or snap_total>1 or any(sc.get('status')=='duplicate_subject' for _,sc in items)
            for gid,sc in items:
                is_dup=snap_dup if sc.get('in_published_snapshot') else unpub_dup
                if is_dup and (sc.get('actual_count',0)>0 or sc.get('status')=='duplicate_subject'):
                    sc['raw']=None;sc['scored_total']=None;sc['converted']=None;sc['partial']=False;sc['status']='duplicate_subject'
        scores=student['scores'].values()
        known=[s for s in scores if s['status']!='duplicate_subject' and s['scored_total'] is not None]
        student.update(completed_records=sum(s['status']=='completed' for s in scores),absent_records=sum(s['status']=='absent' for s in scores),pending_records=sum(s['status']=='pending' for s in scores),unscanned_records=sum(s['status']=='unscanned' for s in scores),recorded_raw_sum=rounded(sum(s['scored_total'] for s in known)) if known else None,recorded_effective_sum=rounded(sum((s['converted'] if s['converted'] is not None else s['scored_total']) for s in known)) if known else None)
    from .gradebook import name_initial_sort_key
    return {'project_id':identifier,'project_name':project['name'],'columns':columns,'students':sorted(students.values(),key=lambda s:(s['recorded_effective_sum'] is None,-(s['recorded_effective_sum'] or 0.0),name_initial_sort_key(s.get('name')),s['student_id']))}


@router.get('/analysis/project')
def project_analysis(project_id:str,current=Depends(user),room_tag_id:str|None=None,filters:ResultFilters=Depends(result_filter_query)):
    with connect() as db:
        db.execute('BEGIN')
        from .class_ranking import class_totals,filter_project
        return filter_project(class_totals(project_rows(db,project_id,current,filters.group_ids,filters.class_ids)),filters,room_tag_id)


@router.get('/analysis/project/class-summary')
def project_class_summary(project_id:str,current=Depends(user),room_tag_id:str|None=None,include_absent:bool=False,filters:ResultFilters=Depends(result_filter_query)):
    with connect() as db:
        db.execute('BEGIN')
        from .class_ranking import class_totals,filter_project
        return filter_project(class_totals(project_rows(db,project_id,current,filters.group_ids,filters.class_ids),include_absent),filters,room_tag_id)


_ANALYSIS_READ_DOMAINS = (
    'groups', 'subjects', 'projects', 'grades', 'templates', 'submissions', 'pages',
    'classes', 'students', 'tasks', 'review_results', 'regrade_queue',
    'score-conversions', 'conversion-bindings', 'result-snapshots', 'room-tags',
    'tags', 'tag-meta', 'users', 'teacher-profiles', 'assignments', 'rosters',
    'deletion_locks', 'exceptions', 'electives', 'subject-tags',
)


@router.get('/analysis/filter-options')
def result_filter_options(group_id:str|None=None,project_id:str|None=None,current=Depends(user)):
    if bool(group_id)==bool(project_id):raise HTTPException(422,'请选择一个题卡或考试范围')
    uid = 'admin' if current['role'] == 'admin' else current['id']
    cache_key = json.dumps({'group_id': group_id or '', 'project_id': project_id or '', 'uid': uid, 'role': current['role']}, sort_keys=True)

    def _compute():
        with connect() as db:
            db.execute('BEGIN')
            project_schools=()
            if group_id:
                rows=results_for(db,group_id,current)
                group=require(db,group_id,'groups');subject=get(db,group.get('subject_id'),'subjects') or {}
                project_schools=(get(db,subject.get('project_id'),'projects') or {}).get('school_tags') or []
                if group.get('frozen'):
                    rows=_mark_other_card_duplicates(db,group,current,rows)
                groups=[{'id':group['id'],'subject':subject.get('name',''),'name':group['name']}]
            else:
                from .class_ranking import class_totals
                data=class_totals(project_rows(db,project_id,current));rows=data['students']
                groups=[{**column,'name':' · '.join(v for v in (column['subject'],column['grade'],column['group']) if v)} for column in data['columns']]
            from .class_memberships import class_rows
            return {**filter_options(class_rows(rows,expand=True),project_schools),'groups':groups}

    return cached_json('analysis-filter-options-v1', cache_key, _ANALYSIS_READ_DOMAINS, 180, _compute)


@router.get('/analysis/project-cards')
def project_cards(project_id: str, current=Depends(user)):
    """Lightweight cached metadata for exam subject tabs and visible classes."""
    uid = 'admin' if current['role'] == 'admin' else current['id']
    cache_key = json.dumps({'project_id': project_id, 'uid': uid, 'role': current['role']}, sort_keys=True)

    def _compute():
        from .class_memberships import class_rows
        from .gradebook import published_rows
        with connect() as db:
            db.execute('BEGIN')
            project, subjects, groups = project_result_groups(db, project_id, current)
            project_schools = list(project.get('school_tags') or [])
            grades = {g['id']: g['name'] for g in objects(db, 'grades')}
            cards = []
            all_classes = {}
            for group in groups:
                subject = subjects[group['subject_id']]
                published = bool(group.get('frozen'))
                rows = published_rows(db, group, current) if published else results_for(db, group['id'], current)
                card_classes = {}
                for row in class_rows(rows, expand=True):
                    cid = row.get('class_id')
                    if not cid:
                        continue
                    entry = {
                        'id': cid,
                        'name': row.get('class_name') or cid,
                        'grade': row.get('grade') or '',
                        'schools': list(row.get('school_tags') or project_schools),
                    }
                    card_classes[cid] = entry
                    all_classes[cid] = entry
                cards.append({
                    'group_id': group['id'],
                    'group_name': group['name'],
                    'subject_id': subject['id'],
                    'subject_name': subject['name'],
                    'grade_id': group.get('grade_id'),
                    'grade_name': grades.get(group.get('grade_id'), ''),
                    'published': published,
                    'class_ids': sorted(card_classes.keys()),
                })
            unpublished = sum(not c['published'] for c in cards)
            return {
                'project_id': project['id'],
                'project_name': project['name'],
                'all_published': bool(cards) and unpublished == 0,
                'unpublished_count': unpublished,
                'cards': cards,
                'classes': sorted(all_classes.values(), key=lambda c: (c['grade'], c['name'])),
            }

    return cached_json('analysis-project-cards-v1', cache_key, _ANALYSIS_READ_DOMAINS, 180, _compute)


def overview_rows(db,current,project_id=None,group_id=None,detail_id=None,school_tag=None):
    """Comparable paper, subject, grade and class cohorts within the visible scope (includes unpublished/in-progress scores)."""
    projects={p['id']:p for p in objects(db,'projects')}
    subjects={s['id']:s for s in objects(db,'subjects')}
    grades={g['id']:g for g in objects(db,'grades')}
    all_groups=objects(db,'groups')
    project_status_map={p['id']:p for p in project_views(db,list(projects.values()),list(subjects.values()),all_groups)}
    groups=[g for g in all_groups if g.get('template_id') and g.get('subject_id') in subjects and projects.get(subjects[g['subject_id']].get('project_id'),{}).get('category')!='statistics']
    if project_id:
        require(db,project_id,'projects')
        groups=[g for g in groups if subjects[g['subject_id']]['project_id']==project_id]
    if school_tag:
        target_school=school_tag.strip()
        if target_school:
            groups=[g for g in groups if not (projects.get(subjects[g['subject_id']]['project_id'],{}).get('school_tags')) or target_school in projects[subjects[g['subject_id']]['project_id']]['school_tags']]
    if current['role'] not in ('admin','manager'):
        from .visibility import result_groups
        visible=result_groups(db,current['id'])
        groups=[g for g in groups if g['id'] in visible]
    target_groups = groups
    if group_id:
        target_groups=[g for g in target_groups if g['id']==group_id]
    if detail_id:
        kind,_,scope=detail_id.partition(':')
        if kind=='card':
            target_groups=[g for g in target_groups if g['id']==scope]
        elif kind in ('subject','grade','class','school'):
            subject_id=scope.partition(':')[0]
            target_groups=[g for g in target_groups if g['subject_id']==subject_id]
        else:
            return []
    target_subject_ids = {g['subject_id'] for g in target_groups}
    target_group_ids = {g['id'] for g in target_groups}
    cohorts={}
    from .gradebook import published_rows
    preloaded=[]
    subject_actual_counts={}
    preloaded_rows={}
    in_scope_groups=[]
    for group in groups:
        if group['subject_id'] not in target_subject_ids:
            continue
        subject=subjects[group['subject_id']];project=projects.get(subject['project_id'])
        if not project:continue
        is_pub=bool(group.get('frozen'))
        rows=published_rows(db,group,current) if is_pub else results_for(db,group['id'],current)
        preloaded_rows[group['id']]=rows
        in_scope_groups.append(group)
        for r in rows:
            if r.get('submission_id') or r.get('status')!='unscanned':
                skey=(subject['id'],r['student_id'])
                subject_actual_counts[skey]=subject_actual_counts.get(skey,0)+1
        if group['id'] in target_group_ids:
            template=require(db,group['template_id'],'templates')
            maximum=sum(q['points'] for q in template.get('questions',[]))
            preloaded.append((group,subject,project,maximum,is_pub,rows))
    subject_frozen_counts, group_snap_counts = _subject_snapshot_counts(
        db, target_subject_ids, current=current, loaded_groups=in_scope_groups, preloaded_rows=preloaded_rows,
    )
    dup_by_subject={skey for skey,cnt in subject_actual_counts.items() if cnt>1}
    frozen_dup_by_subject={skey for skey,cnt in subject_frozen_counts.items() if cnt>1}
    for group,subject,project,maximum,is_pub,raw_rows in preloaded:
        snap_counts=group_snap_counts.get(group['id'], Counter())
        proj_view=project_status_map.get(project['id'],{})
        base={'project_id':project['id'],'project':project['name'],'subject':subject['name'],'subject_id':subject.get('subject_tag_id') or subject['name'],'project_schools':list(project.get('school_tags') or []),'exam_status':proj_view.get('exam_status','in_progress'),'exam_status_mode':proj_view.get('exam_status_mode','auto')}
        rows=[({**r,'status':'duplicate_subject','total':None,'scored_total':None,'converted_score':None} if (((subject['id'],r['student_id']) in (frozen_dup_by_subject if snap_counts[r['student_id']]>0 else dup_by_subject)) and (r.get('submission_id') or r.get('status')!='unscanned')) else r) for r in raw_rows]
        if school_tag:
            rows=[r for r in rows if summary_school(r, base['project_schools']) == target_school]
        school_buckets={}
        for row in rows:
            if school := summary_school(row, base['project_schools']):
                school_buckets.setdefault(school,[]).append(row)
        for kind,cohort_key,label,subset,extra in [
            ('card',group['id'],group['name'],rows,{'grade':grades.get(group.get('grade_id'),{}).get('name',''),'grade_id':group.get('grade_id')}),
            ('subject',subject['id'],subject['name'],rows,{}),
            *[('school',subject['id']+':'+school,school,subset_rows,{}) for school,subset_rows in sorted(school_buckets.items())],
            *[('grade',subject['id']+':'+str(grade),str(grade or '未设置年级'),[r for r in rows if r.get('grade')==grade],{'grade':grade,'grade_id':next((r.get('grade_id') or group.get('grade_id') for r in rows if r.get('grade')==grade),None)}) for grade in {r.get('grade') for r in rows}],
            *[('class',subject['id']+':'+cid,next(r['class_name'] for r in rows if r['class_id']==cid),[r for r in rows if r['class_id']==cid],{'class_id':cid,'class_name':next(r['class_name'] for r in rows if r['class_id']==cid),'grade':next(r.get('grade') for r in rows if r['class_id']==cid)}) for cid in {r['class_id'] for r in rows}],
        ]:
            key=kind+':'+cohort_key
            if detail_id and detail_id!=key:continue
            target=cohorts.setdefault(key,{'id':key,'kind':kind,'label':label,**base,**extra,'group_ids':set(),'values':[],'full_scores':set(),'published_flags':[]})
            target['group_ids'].add(group['id'])
            target['full_scores'].add(maximum)
            target['published_flags'].append(is_pub)
            record={'full_score':maximum,'published':is_pub}
            if detail_id:record.update(group_id=group['id'],card=group['name'])
            target['values'].extend({**r,**record,'in_published_snapshot':bool(snap_counts[r['student_id']])} for r in subset)
    output=[]
    for cohort in cohorts.values():
        rows=cohort.pop('values')
        pub_flags=cohort.pop('published_flags')
        by_student={}
        for row in rows:by_student.setdefault(row['student_id'],[]).append(row)
        deduped=[]
        for srows in by_student.values():
            actual=[r for r in srows if r.get('submission_id') or r.get('status')!='unscanned']
            snap_actual=[r for r in actual if r.get('in_published_snapshot')]
            if len(snap_actual)==1:
                deduped.append(snap_actual[0])
            elif len(snap_actual)>1 or len(actual)>1:
                deduped.append({**actual[0],'status':'duplicate_subject','total':None,'scored_total':None})
            elif len(actual)==1:
                deduped.append(actual[0])
            else:
                deduped.append(srows[0])
        rows=deduped
        scored=[]
        for r in rows:
            eff=r.get('total') if r.get('total') is not None else r.get('scored_total')
            if r['status'] in ('completed','pending') and eff is not None:
                scored.append((r,eff))
        full_scores=cohort.pop('full_scores');maximum=next(iter(full_scores)) if len(full_scores)==1 else None
        values=[val for _,val in scored]
        stats=describe(values,maximum or 0,.6,.85)
        rates=[100*val/r['full_score'] for r,val in scored if r['full_score']>0]
        passed_cnt=sum(Decimal(str(val))>=Decimal(str(r['full_score']))*Decimal('0.6') for r,val in scored if r['full_score']>0)
        excellent_cnt=sum(Decimal(str(val))>=Decimal(str(r['full_score']))*Decimal('0.85') for r,val in scored if r['full_score']>0)
        stats['score_rate']=rounded(sum(rates)/len(rates)) if rates else None
        stats['pass_count']=passed_cnt
        stats['pass_rate']=rounded(100*Decimal(passed_cnt)/len(scored)) if scored else None
        stats['excellent_count']=excellent_cnt
        stats['excellent_rate']=rounded(100*Decimal(excellent_cnt)/len(scored)) if scored else None
        all_pub=bool(pub_flags) and all(pub_flags)
        pending_cnt=sum(r['status']=='pending' for r in rows)
        partial_cnt=sum(1 for r in rows if r['status']=='pending' and r.get('scored_total') is not None)
        if detail_id:
            fields=('group_id','card','student_id','name','candidate_number','class_name','grade','total','scored_total','partial','published','status','full_score')
            cohort['students']=[{**{k:r.get(k) for k in fields},'effective_score':r.get('total') if r.get('total') is not None else r.get('scored_total')} for r in rows]
        output.append({**cohort,'group_ids':sorted(cohort['group_ids']),'full_score':maximum,'published':all_pub,'in_progress':bool(not all_pub or pending_cnt>0),'partial_count':partial_cnt,'records':len(rows),
                       **{status:sum(r['status']==status for r in rows) for status in ('completed','absent','pending','unscanned')},**stats})
    return sorted(output,key=lambda r:(r['project'],r['subject'],r['kind'],str(r.get('grade') or ''),r['label']))


@router.get('/analysis/overview')
def overview(project_id:str|None=None,group_id:str|None=None,school_tag:str|None=None,include_archived:bool=True,current=Depends(user)):
    uid = 'admin' if current['role'] == 'admin' else current['id']
    cache_key = json.dumps({'project_id': project_id or '', 'group_id': group_id or '', 'school_tag': school_tag or '', 'uid': uid, 'role': current['role']}, sort_keys=True)

    def _compute():
        with connect() as db:
            db.execute('BEGIN')
            return {'scopes':overview_rows(db,current,project_id,group_id,school_tag=school_tag)}

    data = cached_json('analysis-overview-v2', cache_key, _ANALYSIS_READ_DOMAINS, 180, _compute)
    if not include_archived and not project_id and not group_id:
        return {'scopes': [r for r in data['scopes'] if r.get('exam_status') != 'archived']}
    return data


@router.get('/analysis/exams')
def result_exams(current=Depends(user)):
    uid = 'admin' if current['role'] == 'admin' else current['id']
    cache_key = json.dumps({'uid': uid, 'role': current['role']}, sort_keys=True)
    domains = ('projects', 'subjects', 'groups', 'templates', 'users', 'teacher-profiles', 'classes', 'students', 'tags', 'tag-meta', 'subject-tags', 'electives', 'assignments', 'rosters', 'tasks', 'submissions', 'result-snapshots')

    def _compute():
        with connect() as db:
            db.execute('BEGIN')
            projects = [p for p in objects(db, 'projects') if p.get('category') != 'statistics']
            subjects = objects(db, 'subjects')
            groups = objects(db, 'groups')
            visible = None
            if current['role'] not in ('admin', 'manager'):
                from .visibility import result_groups
                visible = result_groups(db, current['id'])
            project_ids = {s['id']: s.get('project_id') for s in subjects}
            progress = {}
            for group in groups:
                if visible is not None and (group['id'] not in visible or not group.get('template_id')):
                    continue
                counts = progress.setdefault(project_ids.get(group.get('subject_id')), {'cards': 0, 'published': 0})
                counts['cards'] += 1
                counts['published'] += bool(group.get('frozen'))
            result = []
            for project in project_views(db, projects, subjects, groups):
                if visible is not None and project['id'] not in progress:
                    continue
                result.append({k: project[k] for k in ('id', 'name', 'exam_status', 'exam_status_mode', 'school_tags', 'created_at')}
                              | progress.get(project['id'], {'cards': 0, 'published': 0}))
            return result

    return cached_json('analysis-exams-v1', cache_key, domains, 120, _compute)


@router.get('/analysis/overview/detail')
def overview_detail(scope_id:str,project_id:str,group_id:str|None=None,school_tag:str|None=None,current=Depends(user),
                    page:int|None=Query(None,ge=1),page_size:int=Query(50,ge=1,le=200)):
    with connect() as db:
        db.execute('BEGIN')
        rows=overview_rows(db,current,project_id,group_id,detail_id=scope_id,school_tag=school_tag)
        if not rows:raise HTTPException(404,'此统计范围不存在或不可查看')
        data=rows[0]
        if page is not None:
            students=data.get('students',[])
            start=(page-1)*page_size
            data={**data,'students':students[start:start+page_size],'students_total':len(students),'page':page}
        return data


def _overview_card(rows, full_score, include_absent):
    """Compute marks only for a single card, or a school subset of that card."""
    counts = Counter(row['status'] for row in rows)
    values = []
    partial = 0
    for row in rows:
        status = row['status']
        if status == 'absent' and include_absent:
            values.append(0)
        elif status in ('completed', 'pending'):
            value = row.get('total')
            if value is None:
                value = row.get('scored_total')
            if value is not None:
                values.append(value)
                partial += status == 'pending'
    return {
        'records': len(rows), 'completed': counts['completed'], 'pending': counts['pending'],
        'absent': counts['absent'], 'unscanned': counts['unscanned'],
        'duplicate': counts['duplicate_subject'], 'partial_count': partial,
        **describe(values, full_score, .6, .85),
    }


@router.get('/analysis/project-overview')
def project_overview(project_id: str, school_tag: str | None = None, grade_id: str | None = None,
                     class_id: str | None = None, include_absent: bool = False, current=Depends(user)):
    cache_key = json.dumps({
        'project_id': project_id,
        'school_tag': school_tag or '',
        'grade_id': grade_id or '',
        'class_id': class_id or '',
        'include_absent': include_absent,
        'uid': 'admin' if current['role'] == 'admin' else current['id'],
        'role': current['role'],
    }, sort_keys=True, ensure_ascii=False)
    domains = ('groups', 'subjects', 'projects', 'grades', 'templates', 'submissions', 'pages', 'classes', 'students', 'tasks', 'review_results', 'regrade_queue', 'score-conversions', 'conversion-bindings', 'result-snapshots', 'room-tags', 'tags', 'tag-meta', 'users', 'teacher-profiles', 'assignments', 'rosters', 'deletion_locks')

    def _compute():
        from .class_memberships import class_rows
        from .gradebook import published_rows
        with connect() as db:
            db.execute('BEGIN')
            project, subjects, groups = project_result_groups(db, project_id, current)
            project_schools = list(project.get('school_tags') or [])
            grades = {g['id']: g['name'] for g in objects(db, 'grades')}
            grade_ids = {g['grade_id'] for g in groups if g.get('grade_id') in grades}
            school_options = set(project_schools)
            class_options = {}
            cards = []
            actual = Counter()
            preloaded_rows = {}
            for group in groups:
                published = bool(group.get('frozen'))
                preloaded_rows[group['id']] = published_rows(db, group, current) if published else results_for(db, group['id'], current)
            frozen_actual, group_snap_counts = _subject_snapshot_counts(
                db, {g['subject_id'] for g in groups}, current=current, loaded_groups=groups, preloaded_rows=preloaded_rows,
            )
            for group in groups:
                subject = subjects[group['subject_id']]
                published = bool(group.get('frozen'))
                rows = preloaded_rows[group['id']]
                snap_counts = group_snap_counts.get(group['id'], Counter())
                # Detect duplicate answers in the full authorized scope before narrowing the view.
                actual.update((subject['id'], r['student_id']) for r in rows if _actual_answer(r))
                for row in rows:
                    school_options.update(row.get('school_tags') or [])
                if grade_id and group.get('grade_id') != grade_id:
                    continue
                template = require(db, group['template_id'], 'templates')
                meta = {
                    'group_id': group['id'], 'group_name': group['name'], 'published': published,
                    'subject_id': subject['id'], 'subject_name': subject['name'],
                    'grade_id': group.get('grade_id'), 'grade_name': grades.get(group.get('grade_id'), ''),
                    'full_score': sum(q['points'] for q in template.get('questions', [])),
                    'subject_sections': section_summary(template),
                }
                if school_tag:
                    rows = [r for r in rows if school_tag == summary_school(r, project_schools)]
                for row in class_rows(rows, expand=True):
                    if row.get('class_id'):
                        class_options[row['class_id']] = {
                            'id': row['class_id'], 'name': row.get('class_name') or row['class_id'],
                            'grade': row.get('grade') or '', 'school_tags': row.get('school_tags') or project_schools,
                        }
                if class_id:
                    rows = class_rows(rows, {class_id})
                # Keep full section projection fields only for split technology cards.
                if meta['subject_sections']:
                    keep_keys = (
                        'student_id', 'status', 'submission_id', 'total', 'scored_total', 'school_tags',
                        'scores', 'sub_scores', '_score_members', '_section_member_ids', 'unsplittable_pools',
                    )
                    cards.append((meta, template, snap_counts, [{k: r.get(k) for k in keep_keys if k in r} for r in rows]))
                else:
                    cards.append((meta, None, snap_counts, [{k: r.get(k) for k in (
                        'student_id', 'status', 'submission_id', 'total', 'scored_total', 'school_tags'
                    )} for r in rows]))

            student_ids = set()
            subjects_summary = []
            schools_summary = []
            for meta, card_template, snap_counts, rows in cards:
                schools = {}
                for row in rows:
                    student_ids.add(row['student_id'])
                    dup_counter = frozen_actual if snap_counts[row['student_id']] > 0 else actual
                    if _actual_answer(row) and dup_counter[(meta['subject_id'], row['student_id'])] > 1:
                        row['status'] = 'duplicate_subject'
                    if school := summary_school(row, project_schools):
                        schools.setdefault(school, []).append(row)
                stats = _overview_card(rows, meta['full_score'], include_absent)
                section_subtotals = []
                if meta['subject_sections'] and card_template is not None:
                    for sec in meta['subject_sections']:
                        sec_qs = questions_for_section(card_template, sec['key'])
                        sec_rows = [project_row_to_section(r, sec_qs, sec['key']) for r in rows]
                        sec_vals = [
                            v
                            for r in sec_rows
                            if r['status'] != 'duplicate_subject'
                            and not r.get('unsplittable_pools')
                            and (include_absent or r['status'] != 'absent')
                            and (v := (0 if r['status'] == 'absent' and include_absent else (r.get('total') if r.get('total') is not None else r.get('scored_total')))) is not None
                        ]
                        section_subtotals.append({
                            'key': sec['key'],
                            'label': sec['label'],
                            'question_count': sec['question_count'],
                            'full_score': sec['points'],
                            **describe(sec_vals, sec['points'], .6, .85),
                        })
                subjects_summary.append({
                    **meta, **stats, 'section_subtotals': section_subtotals, 'in_progress': not meta['published'] or stats['pending'] > 0,
                })
                for school, subset in sorted(schools.items()):
                    schools_summary.append({
                        **meta, 'school': school, **_overview_card(subset, meta['full_score'], include_absent),
                    })

            # A pupil may have several papers. Only counts, never marks, can be added across cards.
            totals = {
                'records': len(student_ids), 'papers': sum(card['records'] for card in subjects_summary),
                **{key: sum(card[key] for card in subjects_summary) for key in
                   ('completed', 'pending', 'absent', 'unscanned', 'duplicate', 'partial_count', 'analyzed')},
            }
            unpublished = sum(not card['published'] for card in subjects_summary)
            return {
                'project_id': project['id'], 'project_name': project['name'], 'school_tags': project_schools,
                'subject_count': len(subjects) if current['role'] in ('admin', 'manager') else len({g['subject_id'] for g in groups}),
                'card_count': len(groups), 'include_absent': include_absent,
                'all_published': bool(cards) and unpublished == 0,
                'in_progress': bool(unpublished or totals['pending']), 'unpublished_count': unpublished,
                'pending_submissions': totals['pending'], 'total_summary': totals,
                'subjects': subjects_summary, 'schools': schools_summary,
                'filter_options': {
                    'schools': sorted(school_options),
                    'grades': [{'id': gid, 'name': grades[gid]} for gid in sorted(grade_ids, key=grades.get)],
                    'classes': sorted(class_options.values(), key=lambda c: (c['grade'], c['name'])),
                },
            }

    return cached_json('project-overview-v5', cache_key, domains, 300, _compute, min_fresh_seconds=5)


@router.get('/analysis/overview/export')
def export_overview(scope_ids:str='',project_id:str|None=None,group_id:str|None=None,format:FileFormat='csv',current=Depends(user),school_tag:str|None=None):
    requested=set(scope_ids.split(',')) if scope_ids else None
    with connect() as db:
        db.execute('BEGIN')
        rows=overview_rows(db,current,project_id,group_id,school_tag=school_tag)
    if requested is not None:
        if requested-set(row['id'] for row in rows):raise HTTPException(403,'对比范围不存在或不可访问')
        rows=[row for row in rows if row['id'] in requested]
    fields=('project','subject','kind','grade','label','records','completed','pending','absent','unscanned','analyzed','average','full_score','score_rate','pass_rate','excellent_rate')
    names={'card':'题卡','subject':'科目','school':'学校','grade':'年级','class':'班级'}
    values=([names.get(row.get(key),row.get(key)) if key=='kind' else row.get(key) for key in fields] for row in rows)
    return table_response(ExportTable('成绩概览与对比',['考试','科目','范围类型','年级','范围','应考份次','已结分','待结分','缺考','未扫描','统计份数','平均分','满分','平均得分率%','及格率%','优秀率%'],values),'result-comparison',format)


def question_score_table(db, group, students, title, *, section=None):
    from .review_pools import result_columns_for_template, row_score_for_column
    template = get(db, group.get('template_id'), 'templates') or {}
    col_by_label = {}
    if section:
        qs = questions_for_section(template, section)
        labels = list(dict.fromkeys(label for row in students for label in row['scores'])) or [question_label(q) for q in qs]
    else:
        cols = result_columns_for_template(template, find(db, 'assignments', template_id=template.get('id'))) if template.get('id') else []
        ordered = [c['label'] for c in cols] if cols else [question_label(q) for q in template.get('questions', [])]
        col_by_label = {c['label']: c for c in cols}
        covered_legacy = set()
        for c in cols:
            if not any(c['label'] in row.get('scores', {}) for row in students):
                for old_lbl in c.get('legacy_labels') or ():
                    if any(old_lbl in row.get('scores', {}) for row in students):
                        covered_legacy.add(old_lbl)
        seen = set(ordered) | covered_legacy
        extra = []
        for row in students:
            for lbl in row['scores']:
                if lbl not in seen:
                    seen.add(lbl)
                    extra.append(lbl)
        from .question_numbers import question_sort_key
        labels = ordered + sorted(extra, key=question_sort_key)
    subject = get(db, group.get('subject_id'), 'subjects') or {}
    subject_name = str(subject.get('name') or '').strip()
    total_heading = f"{subject_name}（{TECH_SECTION_LABELS[section]}）" if section and subject_name else (subject_name or '总分')
    headings = ['准考证号', '姓名', '班级', '状态', total_heading, '赋分']
    for label in labels:
        combined = '～' in label or '、' in label
        headings.append(f'第{label}题' + ('（不可拆分）' if any(label in row.get('unsplittable_pools', []) for row in students) else '（合计）' if combined else ''))
    headings.extend(['年级', '考场'])

    def student_rows():
        for row in students:
            yield [
                str(row['candidate_number']), row['name'], row['class_name'], STATUS_NAMES[row['status']],
                row['total'], row.get('converted_score'),
                *(
                    row_score_for_column(row, col_by_label[label]) if label in col_by_label else row['scores'].get(label)
                    for label in labels
                ),
                row.get('grade'), '、'.join(tag.get('label') or tag['name'] for tag in row.get('room_tags', [])),
            ]

    return ExportTable(title, headings, student_rows(), 'C2')


@router.get('/results/export')
def export_results(group_id: str, room_tag_id: str | None = None, section: str | None = None, current=Depends(user), format: FileFormat = 'csv',filters:ResultFilters=Depends(result_filter_query)):
    from .result_filters import question_export_scope
    with connect() as db:
        db.execute('BEGIN')
        group = question_export_scope(db,current,group_id,filters.class_ids)
        from .gradebook import published_rows
        rows = published_rows(db, group, current) if group.get('frozen') else results_for(db, group_id, current)
        rows = _mark_other_card_duplicates(db, group, current, rows)
        section_key = section.strip() if isinstance(section, str) and section.strip() else None
        if section_key:
            template = require(db, group.get('template_id'), 'templates')
            sec_qs = questions_for_section(template, section_key)
            rows = [project_row_to_section(r, sec_qs, section_key) for r in rows]
        students = filter_rows(rows,filters,room_tag_id,_project_schools(db, group))
        table = question_score_table(db, group, students, '小题分', section=section_key)
    return table_response(table, 'results', format)


@router.get('/analysis/group/export')
def export_group(group_id:str,view:str='classes',metric:str='raw',include_absent:bool=False,pass_ratio:float=.6,excellent_ratio:float=.85,current=Depends(user),room_tag_id:str|None=None,section:str|None=None,format:FileFormat='csv',filters:ResultFilters=Depends(result_filter_query)):
    with connect() as db:
        db.execute('BEGIN')
        data=analyze(db,group_id,current,metric,include_absent,pass_ratio,excellent_ratio,room_tag_id,filters,section=section)
        group=require(db,group_id,'groups')
        subject=get(db,group.get('subject_id'),'subjects') or {}
    if view=='ranking':
        from .class_ranking import subject_tables
        return ranking_response(subject_tables(data,subject.get('name',data['group_name']),bool(data.get('conversion_enabled'))),'class-subject-ranking',format)
    if view=='students':
        headers=['考号','姓名','班级','状态','原始分','赋分','当前可见范围排名','班级排名','考场','年级']
        rows=([STATUS_NAMES.get(r.get(k),r.get(k)) if k=='status' else r.get(k) for k in ('candidate_number','name','class_name','status','total','converted_score','scope_rank','class_rank')]+['、'.join(t.get('label',t['name']) for t in r.get('room_tags',[])),r.get('grade')] for r in data['students'])
        return table_response(ExportTable('考生成绩与排名',headers,rows,'C2'),'student-analysis',format)
    if view=='distribution':
        rows=([r['lower'],r['upper'],r['upper_inclusive'],r['count']] for r in data['distribution'])
        return table_response(ExportTable('分数分布',['下界（含）','上界','上界包含','人数'],rows),'score-distribution',format)
    if view not in ('classes','questions'):raise HTTPException(422,'导出类型无效')
    fields=('analyzed','average','median','minimum','maximum','standard_deviation','score_rate','pass_count','pass_rate','excellent_count','excellent_rate')
    headers=['班级' if view=='classes' else '题号','统计口径','满分','缺考参与统计','及格比例','优秀比例','统计人数','平均分','中位数','最低分','最高分','标准差','得分率%','及格人数','及格率%','优秀人数','优秀率%']
    rows=([r['name'] if view=='classes' else r['number'],'原始分' if view=='questions' or metric=='raw' else '赋分',r['points'] if view=='questions' else data['full_score'],include_absent,pass_ratio,excellent_ratio]+[r[k] for k in fields] for r in data[view])
    return table_response(ExportTable('班级统计' if view=='classes' else '单题分析',headers,rows),view+'-analysis',format)


@router.get('/analysis/project/export')
def export_project(project_id:str,current=Depends(user),view:Literal['summary','items','class-summary']='summary',format:FileFormat|None=None,room_tag_id:str|None=None,include_absent:bool=False,filters:ResultFilters=Depends(result_filter_query)):
    if view=='class-summary':
        from .class_ranking import project_tables
        data=project_class_summary(project_id,current,room_tag_id,include_absent,filters)
        return ranking_response(project_tables(data),'class-summary',format or 'xlsx')
    if view == 'items':
        raise HTTPException(422,'请在题卡成绩中导出小题分')
    data=project_analysis(project_id,current,room_tag_id,filters)
    columns=data['columns']
    headers=['考号','姓名','班级','已完成记录','缺考记录','待结分记录','未扫描记录','已记录原始分合计','已记录采用分合计']
    for col in columns:headers.extend('/'.join(v for v in (col['subject'],col['grade'],col['group']) if v)+f' {name}' for name in ('原始分','赋分','状态','考场'))
    rows=[]
    for student in data['students']:
        row=[student[k] for k in ('candidate_number','name','class_name','completed_records','absent_records','pending_records','unscanned_records','recorded_raw_sum','recorded_effective_sum')]
        for col in columns:
            score=student['scores'].get(col['id'],{})
            row.extend(STATUS_NAMES.get(score.get(k),score.get(k)) if k=='status' else score.get(k) for k in ('raw','converted','status'))
            row.append('、'.join(t.get('label',t['name']) for t in score.get('room_tags',[])))
        rows.append(row+[student.get('grade')])
    return table_response(ExportTable('跨科成绩汇总',headers+['学生年级'],rows,'C2'),'project-results',format or 'csv')


def detail_question(db,group_id,question_id):
    group=require(db,group_id,'groups')
    template=require(db,group.get('template_id'),'templates')
    q=next((q for q in template['questions'] if q['id']==question_id),None)
    if q is None:raise HTTPException(404,'题目不存在')
    return q


@router.get('/analysis/groups/{group_id}/questions/{question_id}')
def answer_details(group_id:str,question_id:str,room_tag_id:str|None=None,include_absent:bool=False,current=Depends(user),filters:ResultFilters=Depends(result_filter_query)):
    from .room_tags import includes
    with connect() as db:
        db.execute('BEGIN')
        group=require(db,group_id,'groups')
        scope=_mark_other_card_duplicates(db,group,current,results_for(db,group_id,current,convert_scores=False))
        rows=unique_answer_rows(filter_rows(scope,filters,room_tag_id,_project_schools(db, group)))
        q=detail_question(db,group_id,question_id)
        subs={s['id']:s for s in find(db,'submissions',group_id=group_id)}
        label=question_label(q)
        objective=q['type']!='subjective'
        counts={k:0 for k in 'ABCDEFG'[:q.get('options',4)]} if objective else {}
        rows_out=[];respondents=0;blank=0
        versions={}
        for r in rows:
            if not includes(r,room_tag_id) or (r['status']=='absent' and not include_absent):continue
            sub=subs.get(r.get('submission_id'))
            item={k:r[k] for k in ('student_id','candidate_number','name','class_name','status')}
            item['score']=r['scores'].get(label)
            if sub and has_answer(r):
                tid=sub['template_id']
                if tid not in versions:
                    versions[tid]={question_label(v):v for v in require(db,tid,'templates')['questions']}
                actual=versions[tid].get(label)
                if actual and actual['type']==q['type']:
                    if objective:
                        qid=actual['id'];selected=sub.get('objective_overrides',{}).get(qid)
                        if selected is None:
                            selected={a for pid in sub['pages'] for a in require(db,pid,'pages').get('selections',{}).get(qid,[])}
                        item.update(selected=sorted(set(selected)),answer=actual.get('answer',[]))
                        respondents+=1
                        if not selected:blank+=1
                        for a in set(selected):counts[a]=counts.get(a,0)+1
                    else:item['image_url']=f"/api/v1/analysis/groups/{group_id}/answers/{sub['id']}/{actual['id']}/image"
            rows_out.append(item)
        return {'rows':rows_out,'counts':counts,'respondents':respondents,'blank':blank,'answer':q.get('answer',[])}


def detail_image_context(group_id,submission_id,question_id,current):
    with connect() as db:
        db.execute('BEGIN')
        sub=require(db,submission_id,'submissions')
        from .lifecycle import writable
        writable(db,'submissions',sub)
        if sub['group_id']!=group_id or not any(
            r.get('submission_id')==submission_id and r['student_id']==sub['student_id']
            for r in results_for(db,group_id,current,convert_scores=False)
        ):
            raise HTTPException(403,'无权查看该答卷')
        q=next((v for v in require(db,sub['template_id'],'templates')['questions'] if v['id']==question_id and v['type']=='subjective'),None)
        if not q:raise HTTPException(404,'主观题不存在')
        answer=get(db,sub.get('answer_slice_ids',{}).get(question_id),'answer-slices')
        template=require(db,sub['template_id'],'templates')
    return sub,template,q,answer


@router.get('/analysis/groups/{group_id}/answers/{submission_id}/{question_id}/image')
def detail_image(group_id:str,submission_id:str,question_id:str,current=Depends(user)):
    from .review import render_answer_image
    sub,template,q,answer=detail_image_context(group_id,submission_id,question_id,current)
    return render_answer_image(sub,template,q,answer)


@router.get('/analysis/groups/{group_id}/answers/{submission_id}/{question_id}/image-manifest')
def detail_image_manifest(group_id:str,submission_id:str,question_id:str,current=Depends(user)):
    from .review_images import answer_sources,manifest_for
    from fastapi.responses import JSONResponse
    sub,template,q,answer=detail_image_context(group_id,submission_id,question_id,current)
    with connect() as db:mode,rows=answer_sources(db,sub,template,q,answer)
    base=f'/analysis/groups/{group_id}/answers/{submission_id}/{question_id}'
    return JSONResponse(manifest_for(mode,rows,base),headers={'Cache-Control':'private, no-store'})


@router.get('/analysis/groups/{group_id}/answers/{submission_id}/{question_id}/image-source/{index}')
def detail_image_source(group_id:str,submission_id:str,question_id:str,index:int,version:str='',current=Depends(user)):
    from .review_images import answer_sources,proxy_for
    sub,template,q,answer=detail_image_context(group_id,submission_id,question_id,current)
    with connect() as db:_,rows=answer_sources(db,sub,template,q,answer)
    return proxy_for(rows,index,version)
