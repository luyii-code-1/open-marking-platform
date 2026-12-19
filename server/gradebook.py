"""Scoped result tables. Preview and download share columns, rows and a content digest."""
import hashlib
import json
from collections import defaultdict
from fastapi import APIRouter, Depends, HTTPException, Query
from .db import connect, find, get, objects
from .dependencies import user, require
from .analysis import _mark_other_card_duplicates, project_result_groups
from .review import objective_selections, results_for
from .result_filters import selected, STATUS_NAMES, summary_school, unique_answer_rows, has_answer
from .class_memberships import class_rows
from .scoring import objective_is_correct, objective_score
from .export_tables import ExportTable, FileFormat, table_response
from .merged_questions import label as question_label
from .subject_sections import (
    TECH_SECTIONS,
    TECH_SECTION_KEYS,
    TECH_SECTION_LABELS,
    project_row_to_section,
    questions_for_section,
    section_summary,
)

router = APIRouter(prefix='/api/v1')


def published_rows(db, group, current):
    return results_for(db, group['id'], current)


SUBJECT_RANK_ORDER = ('数学', '语文', '英语', '物理', '化学', '生物', '历史', '地理', '政治', '技术')


def _rank_students(rows, subject_columns):
    priorities = {name: index for index, name in enumerate(SUBJECT_RANK_ORDER)}

    def subject_order(sid):
        name = subject_columns[sid].split('（', 1)[0].strip()
        name = {'思想政治': '政治', '道德与法治': '政治', '外语': '英语',
                '生物学': '生物'}.get(name, name)
        return priorities.get(name, len(priorities)), name, sid

    subject_ids = sorted(subject_columns, key=subject_order)

    def rank_key(row):
        scores = tuple((row.get(sid) is None, -(row.get(sid) or 0)) for sid in subject_ids)
        return -row['total'], scores, str(row.get('candidate_number') or ''), row['student_id']

    ranks = {}
    for row in sorted(rows, key=rank_key):
        student_id = row['student_id']
        if student_id not in ranks:
            ranks[student_id] = len(ranks) + 1
        row['rank'] = ranks[student_id]


def _build_option_distribution(db, current, project, subjects, scope, groups, filters, q, choices, section=''):
    from .school import entity_school_tags, school_tag_names
    class_objects = {c['id']: c for c in objects(db, 'classes')}
    school_names = school_tag_names(db)
    option_rows = []
    max_options = 4
    term = q.strip().casefold()

    project_schools = project.get('school_tags') or []
    group_ids = {g['id'] for g in groups}
    for g in scope:
        rows = published_rows(db, g, current) if g.get('frozen') else results_for(db, g['id'], current)
        for row in class_rows(rows,expand=True):
            row_schools = [school] if (school := summary_school(row, project_schools)) else []
            for sc in row_schools:
                choices.setdefault('schools', []).append({'id': sc, 'name': sc})
            if row.get('class_id'):
                c_obj = class_objects.get(row['class_id'], {})
                cls_schools = row_schools or entity_school_tags(c_obj.get('tags', []), school_names)
                choices['classes'].append({
                    'id': row['class_id'],
                    'name': str(row.get('grade') or '') + ' · ' + row['class_name'],
                    'grade_name': str(row.get('grade') or ''),
                    'class_name': row['class_name'],
                    'tags': c_obj.get('tags', []),
                    'schools': cls_schools,
                })
            choices['students'].append({'id': row['student_id'], 'name': row['name'] + ' · ' + str(row.get('candidate_number', ''))})

        if g['id'] not in group_ids:
            continue
        template = get(db, g.get('template_id'), 'templates')
        if not template:
            continue
        subject = subjects[g['subject_id']]
        if g.get('frozen'):
            rows = _mark_other_card_duplicates(db, g, current, rows)
        filtered_students = [
            r for r in unique_answer_rows(class_rows(rows,filters['classes']))
            if (not filters['classes'] or r.get('class_id') in filters['classes'])
            and (not filters['students'] or r.get('student_id') in filters['students'])
            and (not filters['statuses'] or r.get('status') in filters['statuses'])
            and (not filters['schools'] or summary_school(r, project_schools) in filters['schools'])
            and (not term or any(term in str(v).casefold() for v in (r.get('name', ''), r.get('candidate_number', ''), r.get('scanned_candidate_number', ''), *(r.get('extra_candidate_numbers') or [])) if v is not None))
        ]
        subs_by_id = {s['id']: s for s in find(db, 'submissions', group_id=g['id'])}
        active_subs = []
        for r in filtered_students:
            if not has_answer(r):
                continue
            sub = subs_by_id.get(r.get('submission_id')) if r.get('submission_id') else None
            if sub and sub.get('status') != 'absent':
                active_subs.append(sub)
        selections_by_sub = {sub['id']: objective_selections(db, sub) for sub in active_subs}

        questions = questions_for_section(template, section) if section else template.get('questions', [])
        for question in questions:
            if question.get('type') == 'subjective':
                continue
            opt_count = int(question.get('options', 4) or 4)
            max_options = max(max_options, opt_count)
            counts = {ch: 0 for ch in 'ABCDEFG'}
            blank_count = 0
            correct_count = 0
            analyzed = 0
            score_sum = 0
            answers = question.get('answer') or []
            for sub in active_subs:
                analyzed += 1
                chosen = selections_by_sub[sub['id']].get(question['id'], set())
                if not chosen:
                    blank_count += 1
                else:
                    for ch in chosen:
                        if ch in counts:
                            counts[ch] += 1
                if answers:
                    score_sum += objective_score(chosen, answers, question['points'], question.get('rule'))
                    if objective_is_correct(chosen, answers, question.get('rule')):
                        correct_count += 1

            def fmt(cnt: int) -> str:
                return f'{cnt} ({round(cnt * 100 / analyzed, 1)}%)' if analyzed else '0 (0%)'

            item = {
                'row_key': f"{g['id']}:{question['id']}",
                'subject': subject['name'],
                'group': g['name'],
                'number': f"第 {question['number']} 题",
                'question_type': '单选（异常多答）' if question.get('type') == 'single' and (question.get('rule') or {}).get('mode') == 'any_of' else ('单选' if question.get('type') == 'single' else '多选'),
                'answer': ('/'.join(answers) if (question.get('rule') or {}).get('mode') == 'any_of' and len(answers) > 1 else ''.join(answers)) if answers else '未设',
                'analyzed': analyzed,
                'correct_rate': f'{round(correct_count * 100 / analyzed, 1)}%' if analyzed and answers else '—',
                'average': round(score_sum / 100 / analyzed, 2) if analyzed and answers else '—',
                'opt_A': fmt(counts['A']),
                'opt_B': fmt(counts['B']),
                'opt_C': fmt(counts['C']),
                'opt_D': fmt(counts['D']) if opt_count >= 4 else '—',
                'opt_E': fmt(counts['E']) if opt_count >= 5 else '—',
                'opt_F': fmt(counts['F']) if opt_count >= 6 else '—',
                'opt_G': fmt(counts['G']) if opt_count >= 7 else '—',
                'opt_blank': fmt(blank_count),
                '_option_meta': {'answers': answers, 'analyzed': analyzed, 'counts': counts, 'blank': blank_count},
            }
            option_rows.append(item)

    columns = [
        {'key': 'subject', 'label': '科目'},
        {'key': 'group', 'label': '题卡'},
        {'key': 'number', 'label': '题号'},
        {'key': 'question_type', 'label': '题型'},
        {'key': 'answer', 'label': '标准答案'},
        {'key': 'analyzed', 'label': '作答人数'},
        {'key': 'correct_rate', 'label': '正答率'},
        {'key': 'average', 'label': '平均分'},
        {'key': 'opt_A', 'label': '选项 A'},
        {'key': 'opt_B', 'label': '选项 B'},
        {'key': 'opt_C', 'label': '选项 C'},
        {'key': 'opt_D', 'label': '选项 D'},
        *([{'key': 'opt_E', 'label': '选项 E'}] if max_options >= 5 else []),
        *([{'key': 'opt_F', 'label': '选项 F'}] if max_options >= 6 else []),
        *([{'key': 'opt_G', 'label': '选项 G'}] if max_options >= 7 else []),
        {'key': 'opt_blank', 'label': '未作答'},
    ]
    for key, values in choices.items():
        choices[key] = list({r['id']: r for r in values}.values())
    choices['statuses'] = [{'id': key, 'name': name} for key, name in STATUS_NAMES.items()]
    return {'project_name': project['name'], 'columns': columns, 'rows': option_rows, 'options': choices}


def build_table(db, current, project_id, subject_id='', grade_id='', group_id='',
                subject_ids='', grade_ids='', class_ids='', student_ids='', group_ids='', school_tags='',
                statuses='', q='', view='totals', metric='raw', section='', **unused):
    if view not in ('totals', 'items', 'options') or metric not in ('raw', 'converted'):
        raise HTTPException(422, '成绩视图或口径无效')
    section_key = section.strip() if isinstance(section, str) and section.strip() else ''
    if section_key and section_key not in TECH_SECTION_KEYS:
        raise HTTPException(422, '技术分科筛选参数无效')
    if section_key and view == 'totals' and metric == 'converted':
        raise HTTPException(422, '分科筛选仅支持按原始分查看，赋分仅针对技术总分')
    project, subjects, groups = project_result_groups(db, project_id, current)
    if subject_id and subject_id not in subjects:raise HTTPException(404, '科目不属于当前考试')
    if group_id:
        group = require(db, group_id, 'groups')
        if group.get('subject_id') not in subjects or subject_id and group['subject_id'] != subject_id:
            raise HTTPException(404, '题卡不属于当前范围')
    from .school import group_grade_ids
    scope = [g for g in groups if (not subject_id or g['subject_id'] == subject_id)
             and (not grade_id or grade_id in (group_grade_ids(g) or ['unassigned']))
             and (not group_id or g['id'] == group_id)]
    unpublished_groups = sum(1 for g in scope if not g.get('frozen'))
    choices = {'subjects':[], 'grades':[], 'groups':[], 'classes':[], 'students':[], 'schools':[], 'subject_sections':[]}
    seen_section_keys = set()
    group_sections_map = {}
    group_templates = {}
    for g in scope:
        s = subjects[g['subject_id']]
        choices['subjects'].append({'id':s['id'], 'name':s['name']})
        grade = get(db, g.get('grade_id'), 'grades')
        if grade:choices['grades'].append({'id':grade['id'], 'name':grade['name']})
        choices['groups'].append({'id':g['id'], 'name':s['name']+' · '+g['name']})
        tpl = get(db, g.get('template_id'), 'templates')
        group_templates[g['id']] = tpl
        secs = section_summary(tpl)
        if secs:
            group_sections_map[g['id']] = secs
            for sec in secs:
                seen_section_keys.add(sec['key'])
    for key, label in TECH_SECTIONS:
        if key in seen_section_keys:
            choices['subject_sections'].append({'id': key, 'name': label})
    filters = {k:selected(v) for k,v in [('subjects',subject_ids),('grades',grade_ids),('groups',group_ids),('classes',class_ids),('students',student_ids),('statuses',statuses),('schools',school_tags)]}
    groups = [g for g in scope if (not filters['subjects'] or g['subject_id'] in filters['subjects'])
              and (not filters['grades'] or bool(set(group_grade_ids(g)) & filters['grades']))
              and (not filters['groups'] or g['id'] in filters['groups'])
              and (not section_key or any(sec['key'] == section_key for sec in group_sections_map.get(g['id'], ())))]
    if view == 'options':
        return _build_option_distribution(db, current, project, subjects, scope, groups, filters, q, choices, section=section_key)
    columns = [{'key':k, 'label':v} for k,v in [('candidate_number','准考证号'),('name','姓名'),('grade','年级'),('class_name','班级')]]
    students = {}; question_columns = {}; subject_columns = {}; subject_section_columns = {}
    from .db import objects as db_objects
    from .school import entity_school_tags, school_tag_names
    class_objects = {c['id']:c for c in db_objects(db,'classes')}
    school_names = school_tag_names(db)
    project_schools = project.get('school_tags') or []
    selected_teaching = any(class_objects.get(cid, {}).get('class_type') == 'teaching' for cid in filters['classes'])
    for g in groups:
        is_pub = bool(g.get('frozen'))
        rows = published_rows(db, g, current) if is_pub else results_for(db, g['id'], current)
        # A restricted view may omit the other half of a historical conflict.
        if is_pub and (group_id or grade_id or filters['groups'] or filters['grades']):
            rows = _mark_other_card_duplicates(db, g, current, rows)
        if filters['classes'] and not class_rows(rows, filters['classes']):
            continue
        tpl = group_templates.get(g['id'])
        if section_key and tpl:
            sec_qs = questions_for_section(tpl, section_key)
            rows = [project_row_to_section(r, sec_qs, section_key) for r in rows]
        subject = subjects[g['subject_id']]
        subject_columns[subject['id']] = f"{subject['name']}（{TECH_SECTION_LABELS[section_key]}）" if section_key else subject['name']
        g_secs = group_sections_map.get(g['id'], [])
        sec_q_labels = {}
        if not section_key and view == 'totals' and metric == 'raw' and g_secs and tpl:
            for sec in g_secs:
                col_key = f"{subject['id']}:sec:{sec['key']}"
                subject_section_columns.setdefault(subject['id'], [])
                if all(item['key'] != col_key for item in subject_section_columns[subject['id']]):
                    subject_section_columns[subject['id']].append({'key': col_key, 'label': f"{subject['name']}·{sec['label']}"})
                sec_q_labels[col_key] = [question_label(item) for item in questions_for_section(tpl, sec['key'])]
        expanded = class_rows(rows, expand=True)
        for row in expanded:
            if row.get('class_type') == 'teaching' and row['class_id']:
                school = summary_school(row, project_schools)
                choices['classes'].append({'id': row['class_id'], 'name': f"{row['grade'] or ''} · {row['class_name']}",
                                           'class_name': row['class_name'], 'grade_name': row['grade'] or '',
                                           'tags': row['class_tags'], 'schools': [school] if school else []})
        # Resolve scope ranks before filtering the displayed classes. The expanded
        # memberships have already been restricted to the reader's permissions.
        projected = expanded if selected_teaching else rows
        for row in projected:
            row_schools = list(row.get('school_tags') or project_schools)
            school = summary_school(row, project_schools)
            if school:
                choices['schools'].append({'id': school, 'name': school})
            if row.get('class_id'):
                c_obj = class_objects.get(row['class_id'], {})
                cls_schools = [school] if school else entity_school_tags(c_obj.get('tags', []), school_names)
                choices['classes'].append({
                    'id':row['class_id'],
                    'name':str(row.get('grade') or '')+' · '+row['class_name'],
                    'grade_name':str(row.get('grade') or ''),
                    'class_name':row['class_name'],
                    'tags':c_obj.get('tags', []),
                    'schools':cls_schools,
                })
            choices['students'].append({'id':row['student_id'],'name':row['name']+' · '+str(row.get('candidate_number',''))})
            if filters['classes'] and row['class_id'] not in filters['classes']:
                continue
            is_actual = bool(row.get('submission_id') or row.get('status') != 'unscanned')
            priority = (2 if is_actual else 0) + (1 if is_pub else 0)
            cohort = row['class_id'] if filters['classes'] and row.get('class_type') == 'teaching' else None
            key = (row['student_id'], cohort)
            student = students.get(key)
            if student is None:
                student = {**{k:row.get(k) for k in ('student_id','candidate_number','name','grade','grade_id','class_id','class_name')}, 'extra_candidate_numbers':list(row.get('extra_candidate_numbers') or []), 'school_tags':row_schools, 'class_tags':list(row.get('class_tags') or []), '_scores':{}, '_records':[], '_priority':priority, '_item_keys':{}}
                students[key] = student
            else:
                if priority > student['_priority']:
                    for k in ('grade','grade_id','class_id','class_name'):
                        student[k] = row.get(k)
                    student['_priority'] = priority
                student['school_tags'] = list(dict.fromkeys([*(student.get('school_tags') or []), *row_schools]))
                student['class_tags'] = list(dict.fromkeys([*(student.get('class_tags') or []), *(row.get('class_tags') or [])]))
            student['_records'].append((subject['id'], row))
            student['_scores'].setdefault(subject['id'], []).append(row)
            row['_sec_proj'] = {}
            if sec_q_labels:
                for sec in g_secs:
                    col_key = f"{subject['id']}:sec:{sec['key']}"
                    proj = project_row_to_section(row, questions_for_section(tpl, sec['key']), sec['key'])
                    row['_sec_proj'][col_key] = {
                        'label': sec['label'],
                        'total': proj.get('total'),
                        'scored_total': proj.get('scored_total'),
                        'unsplittable_pools': list(proj.get('unsplittable_pools') or ()),
                    }
            for number, score in (row['scores'].items() if view != 'totals' else ()):
                key = g['id']+':'+str(number)
                if len(groups) == 1:
                    question_columns[key] = '第' + str(number) + '题'
                elif len(subject_columns) <= 1 and len({gr['subject_id'] for gr in groups}) <= 1:
                    question_columns[key] = f"{g['name']}-第{number}题"
                else:
                    question_columns[key] = f"{subject['name']}-第{number}题"
                student['_item_keys'].setdefault(subject['id'], set()).add(key)
                student[key] = score
    if view == 'totals':
        for sid, name in subject_columns.items():
            columns.append({'key': sid, 'label': name})
            for sec_col in subject_section_columns.get(sid, ()):
                columns.append(sec_col)
        columns += [{'key':'total','label':'总分'},{'key':'rank','label':'范围排名'}]
    else:columns += [{'key':key, 'label':label} for key,label in question_columns.items()]
    columns += [{'key':'status','label':'状态'},{'key':'note','label':'说明'}]
    output = []
    ranking_scopes = defaultdict(list)
    for student in students.values():
        scores = student.pop('_scores'); student.pop('_records'); student.pop('_priority', None); item_keys_by_subj = student.pop('_item_keys', {}); sec_labels_by_subj = student.pop('_sec_labels', {})
        duplicate = []
        effective_rows = {}
        for sid, rows in scores.items():
            actual_rows = [r for r in rows if r.get('submission_id') or r.get('status') != 'unscanned']
            if len(actual_rows) > 1 or any(r.get('status') == 'duplicate_subject' for r in actual_rows):
                duplicate.append(sid)
                for ik in item_keys_by_subj.get(sid, ()):
                    student[ik] = None
            else:
                effective_rows[sid] = actual_rows[0] if len(actual_rows) == 1 else rows[0]
        states = {r['status'] for r in effective_rows.values()}
        student['status'] = 'duplicate_subject' if duplicate else 'unscanned' if 'unscanned' in states else 'pending' if 'pending' in states else 'absent' if states == {'absent'} else 'completed'
        student['note'] = '、'.join(subject_columns[sid] for sid in duplicate)+'存在多张题卡，按异常卷处理' if duplicate else ''
        values = []
        raw_values = []
        converted_raw_values = []
        raw_map = {}
        missing_conversion = False
        for sid, rows in scores.items():
            is_dup = sid in duplicate
            row = effective_rows.get(sid) or rows[0]
            effective_raw = row['total'] if row.get('total') is not None else row.get('scored_total')
            raw_value = None if is_dup else effective_raw
            value = raw_value if metric == 'raw' else (None if is_dup else (row.get('converted_score') if row.get('total') is not None else None))
            student[sid] = value
            for col_key, proj in row.get('_sec_proj', {}).items():
                if is_dup or row.get('status') in ('duplicate_subject', 'unscanned'):
                    student[col_key] = None
                elif row.get('status') == 'absent':
                    student[col_key] = 0 if row.get('total') == 0 else None
                elif proj.get('unsplittable_pools'):
                    student[col_key] = None
                    attr = proj.get('scored_total')
                    student.setdefault('_sec_attributable', {})[col_key] = attr
                    attr_text = f"（已归属 {attr:g} 分）" if attr is not None else ''
                    student['note'] += ('；' if student['note'] else '') + f"{proj['label']}含跨分科不可拆分池{attr_text}"
                else:
                    student[col_key] = proj['total'] if proj.get('total') is not None else proj.get('scored_total')
            if value is not None:
                values.append(value)
                if raw_value is not None:
                    converted_raw_values.append(raw_value)
            if raw_value is not None:
                raw_values.append(raw_value)
            if metric == 'converted' and view == 'totals':
                raw_map[sid] = raw_value if value is not None else None
            if metric == 'converted' and not is_dup and row.get('status') != 'absent' and row.get('total') is not None and value is None:
                missing_conversion = True
                student['note'] += ('；' if student['note'] else '')+subject_columns[sid]+'未配置赋分'
        student['total'] = round(sum(values),2) if (values and not duplicate and not missing_conversion) else None
        if metric == 'converted' and view == 'totals':
            raw_total = round(sum(converted_raw_values),2) if converted_raw_values and not duplicate and not missing_conversion else None
            student['_raw'] = {**raw_map, 'total': raw_total}
        if student['status'] == 'pending' and student['total'] is not None:
            student['note'] += ('；' if student['note'] else '')+'按目前已评分题目累计'
        student['rank'] = None
        student["_rank_subjects"] = frozenset(scores)
        output.append(student)
    # Class, school and grade select the ranking population. Search and pagination
    # only narrow the displayed rows.
    output = [r for r in output if (not filters['classes'] or r['class_id'] in filters['classes'])
              and (not grade_id or not r.get('grade_id') or r.get('grade_id') == grade_id)
              and (not filters['grades'] or not r.get('grade_id') or r.get('grade_id') in filters['grades'])
              and (not filters['schools'] or summary_school(r, project_schools) in filters['schools'])]
    for row in output:
        if row['status'] in ('completed', 'pending') and row['total'] is not None:
            ranking_scopes[row["_rank_subjects"]].append(row)
    for cohort in ranking_scopes.values():
        _rank_students(cohort, subject_columns)
    if view == 'totals' and len(ranking_scopes) > 1:
        rank_index = next(i for i, col in enumerate(columns) if col['key'] == 'rank')
        columns.insert(rank_index + 1, {'key': 'rank_subjects', 'label': '排名科目'})
        for row in output:
            if row['rank'] is not None:
                row['rank_subjects'] = '、'.join(sorted(subject_columns[sid] for sid in row["_rank_subjects"]))
    output = [r for r in output if (not filters['students'] or r['student_id'] in filters['students'])
              and (not filters['statuses'] or r['status'] in filters['statuses'])
              and (not q.strip() or any(q.strip().casefold() in str(v).casefold() for v in (r.get('name', ''), r.get('candidate_number', ''), *(r.get('extra_candidate_numbers') or [])) if v is not None))]
    output.sort(key=lambda r:(r['rank'] is None,r['rank'] or 0,str(r.get('candidate_number') or ''),r['student_id']))
    partial_rows = sum(1 for r in output if r['status'] == 'pending' and r.get('total') is not None)
    pending_rows = sum(1 for r in output if r['status'] == 'pending')
    for row in output:
        row['status'] = STATUS_NAMES.get(row['status'],row['status'])
        row.pop('_rank_subjects', None)
        row.pop('school_tags', None)
        row.pop('class_tags', None)
    for key,values in choices.items():choices[key] = list({r['id']:r for r in values}.values())
    choices['statuses'] = [{'id':key,'name':name} for key,name in STATUS_NAMES.items()]
    return {'project_name':project['name'],'school_tags':list(project.get('school_tags') or []),'all_published':unpublished_groups==0,'unpublished_count':unpublished_groups,'pending_count':pending_rows,'partial_count':partial_rows,'in_progress':bool(unpublished_groups or pending_rows),'columns':columns,'rows':output,'options':choices}


@router.get('/gradebook')
def gradebook(project_id:str, subject_id:str='', grade_id:str='', group_id:str='', subject_ids:str='', grade_ids:str='',
              class_ids:str='', student_ids:str='', group_ids:str='', school_tags:str='', statuses:str='', q:str='', view:str='totals', metric:str='raw',
              section:str='', columns:str='', page:int=Query(1,ge=1), page_size:int=Query(50,ge=1,le=200),
              format:FileFormat|None=None, preview_version:str='', read_snapshot:str=Query('',max_length=80),current=Depends(user)):
    from .result_filters import question_export_scope
    def compute():
        with connect() as db:
            db.execute('BEGIN')
            if format and view=='items':
                question_export_scope(db,current,group_id,selected(class_ids))
            return build_table(db,current,project_id,subject_id,grade_id,group_id,subject_ids,grade_ids,class_ids,student_ids,group_ids,school_tags,statuses,q,view,metric,section=section)
    if read_snapshot and not format:
        from .cache import cached_json
        cache_key=json.dumps([current['id'],current['role'],project_id,subject_id,grade_id,group_id,subject_ids,grade_ids,class_ids,student_ids,group_ids,school_tags,statuses,q,view,metric,section,read_snapshot],ensure_ascii=False)
        # A manually refreshed report keeps one ranking scope across its pages.
        # Permission, publication and identity-review changes still invalidate it.
        domains=('users','teacher-profiles','classes','students','grades','subject-tags','room-tags','tags','tag-meta','electives','subjects','projects','groups','templates','assignments','delegated-tasks','rosters','exceptions','deletion_locks','score-conversions','conversion-bindings')
        data=cached_json('gradebook-paged-v2',cache_key,domains,180,compute)
    else:data=compute()
    chosen = selected(columns)
    if chosen-set(c['key'] for c in data['columns']):raise HTTPException(422,'导出列已变化，请重新预览')
    cols = [c for c in data['columns'] if not chosen or c['key'] in chosen]
    values = [{c['key']:r.get(c['key']) for c in cols} for r in data['rows']]
    version = hashlib.sha256(json.dumps([cols,values],ensure_ascii=False,sort_keys=True).encode()).hexdigest()
    if format:
        if preview_version != version:raise HTTPException(409,'成绩或导出条件已变化，请重新预览')
        from .export_tables import sanitize_export_filename
        view_label = '选项分布' if view == 'options' else '小题分' if view == 'items' else '概览成绩'
        name_parts = [data.get('project_name') or '成绩']
        if subject_id or group_id:
            with connect() as db:
                if subject_id:
                    subj_obj = get(db, subject_id, 'subjects')
                    if subj_obj and subj_obj.get('name'):
                        name_parts.append(subj_obj['name'])
                if group_id:
                    grp_obj = get(db, group_id, 'groups')
                    if grp_obj:
                        if not subject_id and grp_obj.get('subject_id'):
                            subj_obj = get(db, grp_obj['subject_id'], 'subjects')
                            if subj_obj and subj_obj.get('name'):
                                name_parts.append(subj_obj['name'])
                        gname = grp_obj.get('name') or ''
                        if gname and gname != 'Default' and gname not in name_parts:
                            name_parts.append(gname)
        name_parts.append(view_label)
        export_name = sanitize_export_filename('-'.join(name_parts), fallback='exam-results')
        return table_response(ExportTable(view_label,[c['label'] for c in cols],([r.get(c['key']) for c in cols] for r in data['rows'])),export_name,format)
    start = (page-1)*page_size
    return {**data,'rows':data['rows'][start:start+page_size],'columns':cols,'total':len(data['rows']),'page':page,'page_size':page_size,'version':version}
