"""Teacher-facing score reports, with one authoritative calculation per report."""
import io
import math
import re
import zipfile
from collections import Counter
from dataclasses import dataclass
from statistics import pstdev
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from .db import connect, find, get, objects
from .dependencies import user, require
from .exam_status import project_views
from .result_filters import (STATUS_NAMES, ResultFilters, has_answer, question_export_scope,
                             result_filter_query, unique_answer_rows)
from .merged_questions import label as question_label
from .export_tables import worksheet_name, XLSX_TYPE
from .subject_sections import TECH_SECTION_LABELS, questions_for_section, section_summary, question_sections

router = APIRouter(prefix='/api/v1/analysis')
REPORT_NAMES = {'items':'小题分', 'averages':'小题平均分对比', 'questions':'试题分析', 'ranks':'名次段分析', 'bands':'分数段分析'}


@router.get('/class-catalog')
def class_catalog(include_archived: bool = True, current=Depends(user)):
    import json
    from .cache import cached_json
    uid = 'admin' if current['role'] == 'admin' else current['id']
    cache_key = json.dumps({'uid': uid, 'role': current['role']}, sort_keys=True)
    domains = (
        'projects', 'subjects', 'groups', 'templates', 'classes', 'students', 'grades',
        'submissions', 'result-snapshots', 'score-conversions', 'conversion-bindings',
        'users', 'teacher-profiles', 'tags', 'tag-meta', 'subject-tags', 'electives',
        'rosters', 'deletion_locks', 'exceptions',
    )

    def _compute():
        from .school import entity_school_tags, group_students, school_tag_names
        from .class_memberships import memberships
        from .visibility import resolve_teacher_permissions, result_groups
        from .conversion_bindings import resolve as resolve_conversion
        from .gradebook import published_rows
        with connect() as db:
            db.execute('BEGIN')
            admin=current['role'] in ('admin','manager')
            ctx=None if admin else resolve_teacher_permissions(db,current['id'])
            visible=None if admin else result_groups(db,current['id'],ctx=ctx)
            all_projects=objects(db,'projects')
            all_subjects_list=objects(db,'subjects')
            all_groups_list=objects(db,'groups')
            status_map={p['id']:p for p in project_views(db,all_projects,all_subjects_list,all_groups_list)}
            exams=[p for p in reversed(all_projects) if p.get('category')!='statistics']
            exam_ids={p['id'] for p in exams}
            subjects={s['id']:s for s in all_subjects_list if s.get('project_id') in exam_ids}
            classes={c['id']:c for c in objects(db,'classes')}
            students={s['id']:s for s in objects(db,'students')}
            grades={g['id']:g['name'] for g in objects(db,'grades')}
            school_names=school_tag_names(db)
            all_groups=[
                card for card in all_groups_list
                if card.get('template_id') and (visible is None or card['id'] in visible) and card.get('subject_id') in subjects
            ]
            unpublished_gids=[card['id'] for card in all_groups if not card.get('frozen')]
            subs_by_group={}
            if unpublished_gids:
                for (raw_body,) in db.execute(
                    "SELECT body FROM objects WHERE kind='submissions' AND deleted=0 AND json_extract(body,'$.group_id')=ANY(?)",
                    (unpublished_gids,),
                ):
                    sub = json.loads(raw_body)
                    subs_by_group.setdefault(sub.get('group_id'), []).append(sub)
            template_ids = list({card['template_id'] for card in all_groups if card.get('template_id')})
            templates_by_id = {}
            if template_ids:
                for tid, raw_body in db.execute(
                    "SELECT id, body FROM objects WHERE kind='templates' AND deleted=0 AND id=ANY(?)",
                    (template_ids,),
                ):
                    templates_by_id[tid] = json.loads(raw_body)
            cards=[]
            for card in all_groups:
                subject=subjects.get(card.get('subject_id'))
                if not subject:continue
                is_pub=bool(card.get('frozen'))
                if is_pub:
                    rows=published_rows(db,card,current)
                    ids={r['class_id'] for r in rows if r.get('class_id')}
                    sids={r['student_id'] for r in rows}
                else:
                    members=group_students(db,card)
                    ids={s['class_id'] for s in members or []}
                    sids={s['id'] for s in members or []}
                    for sub in subs_by_group.get(card['id'], ()):
                        sids.add(sub['student_id'])
                        student=students.get(sub['student_id'],{}) if card.get('grade_id') else sub.get('student_snapshot') or students.get(sub['student_id'],{})
                        if student.get('class_id'):ids.add(student['class_id'])
                ids.update(c['id'] for sid in sids for c in memberships(students.get(sid,{}),classes,subject['name'].strip()))
                ids={cid for cid in ids if cid in classes and (admin or ctx.can_view(cid,subject['name'].strip()))}
                if not ids and not admin:continue
                resolved_card=resolve_conversion(db,card)
                tpl=templates_by_id.get(card.get('template_id'))
                cards.append({'id':card['id'],'name':card['name'],'subject':subject['name'],'project_id':subject['project_id'],'grade':grades.get(card.get('grade_id'),''),'class_ids':sorted(ids),'conversion_enabled':bool(resolved_card.get('conversion_id')),'published':is_pub,'subject_sections':section_summary(tpl)})
            projects=[]
            for project in exams:
                selected=[c for c in cards if c['project_id']==project['id']]
                if not selected:continue
                ids=set().union(*(set(c['class_ids']) for c in selected))
                rows=[]
                for cid in ids:
                    cls=classes[cid];grade=grades.get(cls.get('grade_id'),cls.get('grade',''))
                    schools=entity_school_tags(cls.get('tags',[]),school_names)
                    all_subj=cls.get('class_type')!='teaching' and (admin or ctx.all_subjects_for_class(cid))
                    rows.append({'id':cid,'name':cls['name'],'grade':grade,'grade_id':cls.get('grade_id'),'schools':schools,'all_subjects':all_subj,'class_type':cls.get('class_type','administrative'),'subject':cls.get('subject')})
                pview=status_map.get(project['id'],{})
                projects.append({'id':project['id'],'name':project['name'],'school_tags':list(project.get('school_tags') or []),'exam_status':pview.get('exam_status','in_progress'),'exam_status_mode':pview.get('exam_status_mode','auto'),'cards':selected,'classes':sorted(rows,key=lambda c:(str(c['grade'] or ''),c['name']))})
            return {'projects':projects}

    data = cached_json('analysis-class-catalog-v2', cache_key, domains, 180, _compute)
    if not include_archived:
        return {'projects': [p for p in data['projects'] if p.get('exam_status') != 'archived']}
    return data


@dataclass
class ReportTable:
    name: str
    columns: list
    rows: list
    frozen_columns: int = 1


def leaf(key, title, width=12):
    return {'key':key, 'title':title, 'width':width}


def group(title, columns):
    return {'title':title,'children':columns}


def leaves(columns):
    return [child for column in columns for child in column.get('children',[column])]


def mean(values):
    from .analysis import rounded
    return rounded(sum(values)/len(values)) if values else None


def percent(count, total):
    from .analysis import rounded
    return rounded(100*count/total) if total else None


def rank_limits(value):
    try:
        parts=value.split(',')
        if not 1 <= len(parts) <= 20 or any(not re.fullmatch(r'\s*[0-9]+\s*',part) for part in parts):raise ValueError()
        result=sorted(set(int(part) for part in parts))
        if not result or result[0]<1 or result[-1]>1000000:raise ValueError()
        return result
    except (ValueError, AttributeError):raise HTTPException(422,'名次段应填写1至1000000之间的整数，最多20项，以逗号分隔')


def prepare(db, group_id, current, filters=None, room_tag_id=None, metric='raw', score_step=10, ranks='10,30,50,100,200', section=None):
    from .analysis import analyze
    if not math.isfinite(score_step) or score_step<=0:raise HTTPException(422,'分数段间隔应大于0')
    limits=rank_limits(ranks)
    section_key = section.strip() if isinstance(section, str) and section.strip() else None
    effective_metric = 'raw' if section_key else metric
    data=analyze(db,group_id,current,metric=effective_metric,filters=filters,room_tag_id=room_tag_id,section=section_key)
    if math.ceil(data['full_score']/score_step)>200:raise HTTPException(422,'分数段最多200段，请增大分段间隔')
    card=require(db,group_id,'groups');template=require(db,card['template_id'],'templates')
    subject=require(db,card['subject_id'],'subjects');project=require(db,subject['project_id'],'projects')
    from .question_numbers import question_sort_key
    from .review_pools import result_columns_for_template
    raw_questions = questions_for_section(template, section_key) if section_key else template.get('questions', [])
    allowed_qids = {q['id'] for q in raw_questions}
    col_defs = result_columns_for_template(template, find(db, 'assignments', template_id=template['id']))
    questions = []
    for col in col_defs:
        if col['kind'] == 'pool':
            members = [q for q in col['questions'] if q['id'] in allowed_qids]
            if not members or (section_key and len(members) != len(col['questions'])):
                continue
            questions.append({
                'id': col['anchor_id'],
                'number': members[0]['number'],
                'type': 'subjective',
                'points': round(sum(float(q.get('points', 0)) for q in members), 2) if section_key and len(members) != len(col['questions']) else col['points'],
                '_pool_label': col['label'],
                '_score_key': col['label'],
                '_legacy_score_keys': list(col.get('legacy_labels') or ()),
                '_pool_note': '不可拆分' if len({s['key'] for m in col['questions'] for s in question_sections(template,m)}) > 1 else '合并池',
                '_member_ids': [m['id'] for m in col['questions']],
            })
        elif col['kind'] == 'split_question':
            mids = col.get('member_ids') or [col['question']['id']]
            if all(mid in allowed_qids for mid in mids):
                questions.append({
                    **col['question'],
                    '_score_key': col['label'],
                    '_legacy_score_keys': list(col.get('legacy_labels') or ()),
                    '_member_ids': mids,
                })
        elif col['question']['id'] in allowed_qids:
            q_entry = {
                **col['question'],
                '_score_key': col['label'],
                '_legacy_score_keys': list(col.get('legacy_labels') or ()),
            }
            if col['label'] != question_label(col['question']):
                q_entry['_pool_label'] = col['label']
            questions.append(q_entry)
    questions = sorted(questions, key=lambda q: (question_sort_key(q['number']), q.get('_split_index', 0)))
    subs={s['id']:s for s in find(db,'submissions',group_id=group_id)}
    page_ids=list({pid for s in subs.values() for pid in s.get('pages',[])})
    page_selections={}
    if page_ids:
        for pid,sel in db.execute("SELECT id,body::jsonb->'selections' FROM objects WHERE kind='pages' AND deleted=0 AND id=ANY(?)",(page_ids,)):
            page_selections[pid]=sel or {}
    students=[]
    for row in data['students']:
        sub=subs.get(row.get('submission_id')) if row.get('submission_id') else None;answers={}
        if sub and has_answer(row):
            for q in questions:
                if q['type']=='subjective':continue
                if q['id'] in sub.get('objective_overrides',{}):selected=sub['objective_overrides'][q['id']]
                else:
                    selected=[]
                    for pid in sub.get('pages',[]):
                        selected.extend(page_selections.get(pid,{}).get(q['id'],[]))
                answers[q['id']]=sorted(set(selected))
        students.append({**row,'answers':answers})
    title = ' · '.join((project['name'], subject['name'], card['name']))
    if section_key:
        title += f'（{TECH_SECTION_LABELS.get(section_key, section_key)}）'
    section_question_map = {}
    if not section_key and data.get('subject_sections'):
        for sec in data['subject_sections']:
            sec_raw = questions_for_section(template, sec['key'])
            sec_ids = {q['id'] for q in sec_raw}
            sec_items = []
            covered_ids = set()
            for q in questions:
                mids = q.get('_member_ids')
                if mids:
                    if all(mid in sec_ids for mid in mids):
                        sec_items.append(q)
                        covered_ids.update(mids)
                elif q['id'] in sec_ids:
                    sec_items.append(q)
                    covered_ids.add(q['id'])
            section_question_map[sec['key']] = sec_items if covered_ids == sec_ids else []
    return {**data,'students':students,'question_definitions':questions,'question_groups':data.get('question_groups',[]),'rank_limits':limits,'score_step':score_step,
            'section_question_map':section_question_map,'title':title}


def score(row, q):
    if not has_answer(row):
        return None
    from .review_pools import row_score_for_column
    return row_score_for_column(row, q)


def subtotal(row, questions):
    seen_keys = set()
    values = []
    for q in questions:
        dedupe_key = q.get('_score_key') or q.get('_pool_label') or q.get('id')
        if dedupe_key in seen_keys:
            continue
        seen_keys.add(dedupe_key)
        values.append(score(row, q))
    return round(sum(values),2) if values and all(v is not None for v in values) else None


def qtitle(q):
    if q.get('_pool_label'):
        lbl = str(q['_pool_label'])
        head = lbl if lbl.startswith('第') else f'第{lbl}题'
        return f"{head}（{q['points']:g}分，{q.get('_pool_note', '合并池')}）"
    name={'single':'单选','multiple':'多选','subjective':'第'}[q['type']]+question_label(q)
    return f"{name}{'题' if q['type']=='subjective' else ''}（{q['points']:g}分{'，合计' if q.get('parts') else ''}）"


def class_cohorts(students):
    classes={}
    for row in students:classes.setdefault(row['class_id'],[]).append(row)
    groups=[(str(rows[0].get('grade') or '')+' '+rows[0]['class_name'], rows) for rows in sorted(classes.values(),key=lambda rows:(str(rows[0].get('grade') or ''),[int(t) if t.isdigit() else t for t in re.split(r'(\d+)',rows[0]['class_name'])]))]
    return groups


def tables(data):
    from .analysis import rounded
    qs=data['question_definitions'];students=data['students'];objective=[q for q in qs if q['type']!='subjective'];subjective=[q for q in qs if q['type']=='subjective']
    multi_groups=[g for g in (data.get('question_groups') or []) if len(g.get('question_labels') or []) >= 2]
    identity=[leaf('candidate_number','准考证号',18),leaf('name','姓名',12),leaf('grade','年级',12),leaf('class_name','行政班级',14),leaf('state','状态',12)]
    totals=[leaf('total','全卷'),leaf('objective','客观题'),leaf('subjective','主观题')]
    sec_defs = data.get('subject_sections') or [] if not data.get('active_section') else []
    sec_q_map = data.get('section_question_map') or {}
    for sec in sec_defs:
        totals.append(leaf(f"section-{sec['key']}", sec['label']))
    if not data.get('active_section') and any('converted_score' in row for row in students):totals.append(leaf('converted','赋分'))
    item_columns=[*identity,group('成绩汇总',totals)]
    if multi_groups:
        item_columns.append(group('大题汇总', [leaf(f"grp-{g.get('major')}", f"{g['label']}（{g['points']:g}分）", 16) for g in multi_groups]))
    for q in qs:
        cols=[leaf(q['id'],'得分',24 if q['type']=='subjective' else 10)]
        if q['type']!='subjective':cols.append(leaf(q['id']+'-answer','作答（答案'+(''.join(q.get('answer',[])) or '待录入')+'）',17))
        item_columns.append(group(qtitle(q),cols))
    item_rows=[]
    for row in sorted(students,key=lambda r:(str(r.get('grade') or ''),r['class_name'],r['candidate_number'])):
        value={k:row.get(k) for k in ('candidate_number','name','grade','class_name')}
        value.update(state=STATUS_NAMES[row['status']],total=row['total'] if has_answer(row) else None,objective=subtotal(row,objective),subjective=subtotal(row,subjective),converted=row.get('converted_score') if has_answer(row) else None)
        for sec in sec_defs:
            value[f"section-{sec['key']}"] = subtotal(row, sec_q_map.get(sec['key'], []))
        q_by_score_key = {
            (q.get('_score_key') or q.get('_pool_label') or question_label(q)): q
            for q in qs
        }
        for g in multi_groups:
            lbls = g['question_labels']
            grp_vals = [
                (score(row, q_by_score_key[lbl]) if lbl in q_by_score_key else (row['scores'].get(lbl) if has_answer(row) else None))
                for lbl in lbls
            ]
            value[f"grp-{g.get('major')}"] = (
                round(sum(grp_vals), 2)
                if has_answer(row) and grp_vals and all(v is not None for v in grp_vals) else None
            )
        for q in qs:
            value[q['id']]=score(row,q)
            if q['type']!='subjective':value[q['id']+'-answer']=(''.join(row['answers'][q['id']]) or '留空') if has_answer(row) and q['id'] in row['answers'] else None
        item_rows.append(value)
    result={'items':ReportTable(REPORT_NAMES['items'],item_columns,item_rows,5)}
    average_columns=[leaf('class','班级',22),leaf('records','应考人数'),leaf('completed','已结分'),leaf('absent','缺考'),leaf('unscanned','未扫描'),leaf('pending','待结分'),leaf('duplicate_subject',STATUS_NAMES['duplicate_subject'],16)]
    average_columns += [group(qtitle(q),[leaf(q['id'],'均分'),leaf(q['id']+'-rate','得分率（%）',15)]) for q in qs]
    averages=[]
    unique_students=unique_answer_rows(students)
    cs=class_cohorts(students)+[('当前范围合计',unique_students)]
    for name,rows in cs:
        value={'class':name,'records':len(rows),**{s:sum(r['status']==s for r in rows) for s in STATUS_NAMES}}
        for q in qs:
            values=[v for row in rows if (v:=score(row,q)) is not None];average=mean(values)
            value[q['id']]=average;value[q['id']+'-rate']=percent(sum(values),len(values)*q['points'])
        averages.append(value)
    result['averages']=ReportTable(REPORT_NAMES['averages'],average_columns,averages)
    options=list('ABCDEFG'[:max((q.get('options',4) for q in objective),default=4)])
    question_columns=[leaf('question','题号',24),leaf('answer','标准答案',14),leaf('points','满分'),leaf('analyzed','评分人数'),leaf('respondents','作答人数'),leaf('maximum','最大值'),leaf('minimum','最小值'),leaf('average','平均分'),leaf('deviation','标准差'),leaf('rate','得分率（%）',15),leaf('full_rate','满分率（%）',15),leaf('zero_rate','零分率（%）',15),leaf('difficulty','难度')]
    question_columns += [group(option,[leaf(option+'-count','人数'),leaf(option+'-rate','选率（%）',14)]) for option in [*options,'多选','留空']]
    analyzed=[]
    sample=[row for row in unique_students if has_answer(row)]
    for q in qs:
        values=[v for row in sample if (v:=score(row,q)) is not None]
        answers=[row['answers'][q['id']] for row in sample if q['id'] in row['answers']]
        average=mean(values)
        answer_text = ('/'.join(q.get('answer',[])) if (q.get('rule') or {}).get('mode') == 'any_of' and len(q.get('answer',[])) > 1 else ''.join(q.get('answer',[])))
        value={'question':qtitle(q),'answer':answer_text or ('待录入' if q['type']!='subjective' else None),'points':q['points'],'analyzed':len(values),'respondents':len(answers) if q['type']!='subjective' else None,'maximum':max(values,default=None),'minimum':min(values,default=None),'average':average,'deviation':rounded(pstdev(values)) if values else None,'rate':percent(sum(values),len(values)*q['points']),'full_rate':percent(sum(v==q['points'] for v in values),len(values)),'zero_rate':percent(values.count(0),len(values)),'difficulty':rounded(sum(values)/(len(values)*q['points'])) if values and q['points'] else None}
        if q['type']!='subjective':
            for option in [*options,'多选','留空']:
                count=sum((len(a)>1 if option=='多选' else len(a)==0 if option=='留空' else option in a) for a in answers)
                value[option+'-count']=count;value[option+'-rate']=percent(count,len(answers))
        analyzed.append(value)
    for g in multi_groups:
        analyzed.append({
            'question': f"{g['label']}汇总（{g['points']:g}分）",
            'answer': None,
            'points': g['points'],
            'analyzed': g.get('analyzed'),
            'respondents': None,
            'maximum': g.get('maximum'),
            'minimum': g.get('minimum'),
            'average': g.get('average'),
            'deviation': g.get('standard_deviation'),
            'rate': g.get('score_rate'),
            'full_rate': None,
            'zero_rate': None,
            'difficulty': rounded(g['average'] / g['points']) if g.get('average') is not None and g['points'] else None,
        })
    result['questions']=ReportTable(REPORT_NAMES['questions'],question_columns,analyzed)
    key='converted_score' if data['metric']=='converted' else 'total'
    eligible=lambda rows:[r for r in rows if r['status']=='completed' and r.get(key) is not None]
    ranks=[]
    for limit in data['rank_limits']:
        value={'band':f'前{limit}名'}
        for index,(_,rows) in enumerate(cs):
            selected=[r[key] for r in eligible(rows) if r.get('scope_rank') is not None and r['scope_rank']<=limit]
            value[f'{index}-count']=len(selected);value[f'{index}-mean']=mean(selected)
        ranks.append(value)
    bands=[];step=data['score_step'];top=max(0,math.ceil(data['full_score']/step)-1)
    for segment in range(top,-1,-1):
        lower=round(segment*step,6);upper=round((segment+1)*step,6)
        value={'band':f'{lower:g}分及以上' if segment==top else f'[{lower:g}, {upper:g})'}
        for index,(_,rows) in enumerate(cs):
            values=[r[key] for r in eligible(rows)]
            count=sum(v>=lower and (segment==top or v<upper) for v in values);cumulative=sum(v>=lower for v in values)
            value.update({f'{index}-count':count,f'{index}-cumulative':cumulative,f'{index}-rate':percent(cumulative,len(values))})
        bands.append(value)
    for label,fn in [('人数',len),('最高分',lambda v:max(v,default=None)),('最低分',lambda v:min(v,default=None)),('平均分',mean),('标准差',lambda v:rounded(pstdev(v)) if v else None)]:
        value={'band':label}
        for index,(_,rows) in enumerate(cs):value[f'{index}-count']=fn([r[key] for r in eligible(rows)])
        ranks.append(dict(value));bands.append(dict(value))
    result['ranks']=ReportTable(REPORT_NAMES['ranks'],[leaf('band','名次段',20)]+[group(name,[leaf(f'{i}-count','人数'),leaf(f'{i}-mean','均分')]) for i,(name,_) in enumerate(cs)],ranks)
    result['bands']=ReportTable(REPORT_NAMES['bands'],[leaf('band','分数段',20)]+[group(name,[leaf(f'{i}-count','本段'),leaf(f'{i}-cumulative','累计'),leaf(f'{i}-rate','累计比例（%）',18)]) for i,(name,_) in enumerate(cs)],bands)
    return result


def xlsx(data, selected='workbook'):
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font
    from .export_tables import TABLE_FONT, TABLE_BORDER
    from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
    from openpyxl.utils import get_column_letter
    reports=tables(data)
    if selected!='workbook' and selected not in reports:raise HTTPException(422,'导出报表类型无效')
    book=Workbook();book.remove(book.active);taken=set()
    for report in reports.values() if selected=='workbook' else [reports[selected]]:
        sheet=book.create_sheet(worksheet_name(report.name,taken));cols=leaves(report.columns);size=len(cols)
        sheet.sheet_view.showGridLines=False
        sheet.merge_cells(start_row=1,start_column=1,end_row=1,end_column=size)
        sheet.cell(1,1,report.name+'（'+data['title'].replace(' · ',' ')+'）').font=TABLE_FONT
        sheet.cell(1,1).alignment=Alignment(horizontal='center',vertical='center')
        sheet.cell(1,1).data_type='s';sheet.row_dimensions[1].height=25
        at=1
        for column in report.columns:
            children=column.get('children')
            if children:
                printed=column['title'].replace('第','',1).replace('题（','（').replace('，合计','合计')
                if len(children)==1:
                    sheet.merge_cells(start_row=2,start_column=at,end_row=3,end_column=at)
                    sheet.cell(2,at,printed).data_type='s';at+=1
                else:
                    sheet.merge_cells(start_row=2,start_column=at,end_row=2,end_column=at+len(children)-1)
                    sheet.cell(2,at,printed).data_type='s'
                    for child in children:sheet.cell(3,at,child['title'].replace('作答（答案','作答（').replace('（%）','%')).data_type='s';at+=1
            else:
                sheet.merge_cells(start_row=2,start_column=at,end_row=3,end_column=at)
                sheet.cell(2,at,column['title'].replace('（%）','%')).data_type='s';at+=1
        for row in sheet.iter_rows(min_row=2,max_row=3,max_col=size):
            for cell in row:
                cell.font=TABLE_FONT
                cell.alignment=Alignment(horizontal='center',vertical='center',wrap_text=True)
                cell.border=TABLE_BORDER
        for i,column in enumerate(cols,1):
            key=column['key'];width=12 if key=='candidate_number' else 9
            if key in ('class','band'):width=14
            elif key=='question':width=20
            elif column['title']=='累计比例（%）':width=10
            elif report.name==REPORT_NAMES['items']:
                if key.endswith('-answer'):width=12
                elif column['width']==24:width=20
            sheet.column_dimensions[get_column_letter(i)].width=width
        for r,record in enumerate(report.rows,4):
            for c,column in enumerate(cols,1):
                value=record.get(column['key']);cell=sheet.cell(r,c,ILLEGAL_CHARACTERS_RE.sub('',value) if isinstance(value,str) else value)
                if column['key']=='question' and isinstance(value,str):
                    printed=re.sub(r'（[^）]*）$','',value).replace('第','',1).replace('题','')
                    cell.value=printed+('（合计）' if '合计' in value else '')
                if isinstance(value,str):cell.data_type='s';cell.number_format='@'
                cell.font=TABLE_FONT;cell.border=TABLE_BORDER
                cell.alignment=Alignment(horizontal='center',vertical='center')
                if isinstance(value,(int,float)):cell.number_format='0' if float(value).is_integer() else '0.00'
            sheet.row_dimensions[r].height=15
        sheet.row_dimensions[2].height=18;sheet.row_dimensions[3].height=18
        sheet.freeze_panes=f'{get_column_letter(report.frozen_columns+1)}4'
        sheet.auto_filter.ref=f'A3:{get_column_letter(size)}{max(3,sheet.max_row)}' if report.name=='小题分' else None
        sheet.print_title_rows='1:3';sheet.sheet_properties.pageSetUpPr.fitToPage=True
        sheet.page_setup.orientation='landscape';sheet.page_setup.paperSize=sheet.PAPERSIZE_A3 if size>20 else sheet.PAPERSIZE_A4
        sheet.page_setup.fitToWidth=0 if size>20 else 1;sheet.page_setup.fitToHeight=0
        sheet.print_title_cols=f'A:{get_column_letter(report.frozen_columns)}'
        sheet.sheet_properties.outlinePr.summaryRight=False
        if report.name in (REPORT_NAMES['averages'],REPORT_NAMES['questions']):
            note_row=sheet.max_row+1
            sheet.merge_cells(start_row=note_row,start_column=1,end_row=note_row,end_column=size)
            note=sheet.cell(note_row,1,'小题统计按该题已评分的实考答卷计算；作答选率按实考作答人数计算。名次段和分数段仅统计已结分实考答卷。')
            note.font=Font(name='Arial',size=9,color='000000');note.alignment=Alignment(vertical='center',wrap_text=True)
            sheet.row_dimensions[note_row].height=15
    output=io.BytesIO();book.save(output);return output.getvalue()


@router.get('/reports')
def report_data(group_id:str,current=Depends(user),filters:ResultFilters=Depends(result_filter_query),room_tag_id:str|None=None,metric:str='raw',score_step:float=10,ranks:str='10,30,50,100,200',section:str|None=None,only_report:str=''):
    if only_report and only_report not in REPORT_NAMES:raise HTTPException(422,'报表类型无效')
    with connect() as db:
        db.execute('BEGIN');data=prepare(db,group_id,current,filters,room_tag_id,metric,score_step,ranks,section=section)
        return {'group_id':group_id,'title':data['title'],'metric':data['metric'],'active_section':data.get('active_section'),'subject_sections':data.get('subject_sections',[]),'summary':data['summary'],'rank_scope':data['rank_scope'],
                'reports':{key:{'name':table.name,'columns':table.columns,'rows':table.rows} for key,table in tables(data).items() if not only_report or key==only_report}}


@router.get('/reports/export')
def export_reports(group_id:str|None=None,project_id:str|None=None,report:str='workbook',current=Depends(user),filters:ResultFilters=Depends(result_filter_query),room_tag_id:str|None=None,metric:str='raw',score_step:float=10,ranks:str='10,30,50,100,200',section:str|None=None):
    if bool(group_id)==bool(project_id):raise HTTPException(422,'请选择一个题卡或考试范围')
    if report!='workbook' and report not in REPORT_NAMES:raise HTTPException(422,'导出报表类型无效')
    with connect() as db:
        db.execute('BEGIN')
        if report in ('workbook','items'):
            question_export_scope(db,current,group_id,filters.class_ids)
        if group_id:
            content=xlsx(prepare(db,group_id,current,filters,room_tag_id,metric,score_step,ranks,section=section),report)
            return Response(content,media_type=XLSX_TYPE,headers={'Content-Disposition':'attachment; filename="score-reports.xlsx"','Cache-Control':'private, no-store'})
        from .analysis import project_result_groups
        _,subjects,cards=project_result_groups(db,project_id,current)
        if filters.group_ids:cards=[c for c in cards if c['id'] in filters.group_ids]
        output=io.BytesIO();taken=set();count=0
        with zipfile.ZipFile(output,'w',zipfile.ZIP_DEFLATED) as archive:
            for card in cards:
                data=prepare(db,card['id'],current,filters,room_tag_id,metric,score_step,ranks)
                if not data['students']:continue
                title=' · '.join(v for v in (subjects[card['subject_id']]['name'],(get(db,card.get('grade_id'),'grades') or {}).get('name'),card['name']) if v)
                name=worksheet_name(title,taken)+'.xlsx';archive.writestr(name,xlsx(data,report));count+=1
        if not count:raise HTTPException(409,'当前范围没有可导出的题卡成绩')
        return Response(output.getvalue(),media_type='application/zip',headers={'Content-Disposition':'attachment; filename="project-score-reports.zip"','Cache-Control':'private, no-store'})
