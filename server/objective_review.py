"""Objective question inspection, statistics, and sheet-assisted online regrading."""
from string import ascii_uppercase

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import JSONResponse

from .db import connect, find, get, objects
from .dependencies import admin, require
from .omr import dimensions
from .review_images import manifest_for, proxy_for
from .scan_files import normalized_relative
from .school import entity_school_tags, school_tag_names, student_view
from .scoring import objective_score
from .storage import expected_hash

router = APIRouter(prefix='/api/v1')


@router.get('/groups/{group_id}/objective-review')
def group_objective_review(
    group_id: str,
    school_tag: str | None = None,
    class_id: str | None = None,
    q: str = '',
    filter_mode: str = 'all',
    current=Depends(admin),
):
    if filter_mode not in ('all', 'blank', 'multi', 'overridden', 'wrong'):
        raise HTTPException(422, '筛选条件无效')

    with connect() as db:
        db.execute('BEGIN')
        group = require(db, group_id, 'groups')
        subject = get(db, group.get('subject_id'), 'subjects') or {}
        project = get(db, subject.get('project_id'), 'projects') or {}
        if project.get('category') == 'statistics':
            raise HTTPException(404, '请在统计项目中查看选项汇总')
        template_id = group.get('template_id')
        if not template_id:
            raise HTTPException(409, '本题卡组尚未关联正式题卡')
        template = require(db, template_id, 'templates')
        objective_questions = sorted(
            [item for item in template.get('questions', []) if item.get('type') != 'subjective'],
            key=lambda item: item['number'],
        )
        full_obj_score = round(sum(float(item.get('points', 0)) for item in objective_questions), 2)

        submissions = find(db, 'submissions', group_id=group_id)
        batches = find(db, 'scan-batches', group_id=group_id)
        pages_by_id = {p['id']: p for b in batches for p in find(db, 'pages', batch_id=b['id'])}
        for sub in submissions:
            for pid in sub.get('pages', []):
                if pid not in pages_by_id:
                    page = get(db, pid, 'pages')
                    if page:
                        pages_by_id[pid] = page

        classes_map = {c['id']: c for c in objects(db, 'classes')}
        live_students = {s['id']: s for s in objects(db, 'students')}
        school_names = school_tag_names(db)
        project_schools = list(project.get('school_tags') or [])
        live = bool(group.get('grade_id'))

        # Summary accumulators per question
        q_stats = {
            item['id']: {
                'id': item['id'],
                'number': item['number'],
                'type': item.get('type', 'single'),
                'options': int(item.get('options', 4) or 4),
                'points': item.get('points', 0),
                'answer': list(item.get('answer') or []),
                'rule': item.get('rule') or {'mode': 'exact'},
                'analyzed': 0,
                'correct_count': 0,
                'blank_count': 0,
                'multi_count': 0,
                'override_count': 0,
                'score_sum_cents': 0,
                'option_counts': {ch: 0 for ch in ascii_uppercase[: int(item.get('options', 4) or 4)]},
            }
            for item in objective_questions
        }

        all_rows = []
        school_options = set(project_schools)
        class_options = {}

        term = q.strip().casefold()

        for sub in submissions:
            student_raw = sub.get('student_snapshot') or live_students.get(sub.get('student_id'), {})
            live_student = live_students.get(sub.get('student_id'), student_raw)
            if live and student_raw.get('id'):
                sv = student_view(db, student_raw)
                cls_id = sv.get('class_id') or student_raw.get('class_id') or ''
                cls_name = sv.get('class_name') or ''
                grade_name = sv.get('grade') or ''
                cls_tags = list(sv.get('class_tags') or [])
                cand_no = sv.get('candidate_number') or sub.get('candidate_number', '')
            else:
                cls_id = student_raw.get('class_id') or ''
                cls_obj = classes_map.get(cls_id, {})
                cls_name = student_raw.get('class_name') or cls_obj.get('name', cls_id)
                grade_name = student_raw.get('grade') or cls_obj.get('grade') or ''
                cls_tags = list(cls_obj.get('tags') or [])
                cand_no = sub.get('candidate_number') or student_raw.get('candidate_number', '')

            s_tags = list(dict.fromkeys([
                *entity_school_tags(cls_tags, school_names),
                *entity_school_tags(live_student.get('tags'), school_names),
            ])) or project_schools
            for sc in s_tags:
                school_options.add(sc)
            if cls_id:
                class_options[cls_id] = {'id': cls_id, 'name': cls_name, 'grade': grade_name, 'school_tags': s_tags}

            if school_tag and school_tag not in s_tags and school_tag not in project_schools:
                continue
            if class_id and cls_id != class_id:
                continue
            extras = list(live_student.get('extra_candidate_numbers') or student_raw.get('extra_candidate_numbers') or [])
            if term:
                haystack = [student_raw.get('name', ''), cand_no, sub.get('candidate_number', ''), *extras]
                if not any(term in str(v).casefold() for v in haystack if v is not None):
                    continue

            sub_pages = [pages_by_id[pid] for pid in sub.get('pages', []) if pid in pages_by_id]
            overrides = sub.get('objective_overrides') or {}
            is_absent = sub.get('status') == 'absent'

            orig_map = {}
            eff_map = {}
            score_map = {}
            total_cents = 0
            has_blank = False
            has_multi = False
            has_override = bool(overrides)
            wrong_count = 0

            for item in objective_questions:
                qid = item['id']
                raw_sel = sorted({ch for p in sub_pages for ch in p.get('selections', {}).get(qid, [])})
                orig_map[qid] = raw_sel
                eff_sel = sorted(overrides[qid]) if qid in overrides else raw_sel
                eff_map[qid] = eff_sel

                if is_absent:
                    score_map[qid] = 0
                    continue

                st = q_stats[qid]
                st['analyzed'] += 1
                if qid in overrides:
                    st['override_count'] += 1
                if not eff_sel:
                    st['blank_count'] += 1
                    has_blank = True
                else:
                    if len(eff_sel) > 1:
                        st['multi_count'] += 1
                        if item.get('type') == 'single':
                            has_multi = True
                    for ch in eff_sel:
                        if ch in st['option_counts']:
                            st['option_counts'][ch] += 1

                answer = item.get('answer') or []
                if answer:
                    cents = objective_score(eff_sel, answer, item.get('points', 0), item.get('rule'))
                    total_cents += cents
                    st['score_sum_cents'] += cents
                    pts = cents / 100
                    score_map[qid] = pts
                    if sorted(eff_sel) == sorted(answer):
                        st['correct_count'] += 1
                    else:
                        wrong_count += 1
                else:
                    score_map[qid] = None

            row = {
                'submission_id': sub['id'],
                'student_id': sub.get('student_id'),
                'name': student_raw.get('name', ''),
                'candidate_number': cand_no,
                'class_id': cls_id,
                'class_name': cls_name,
                'grade': grade_name,
                'school_tags': s_tags,
                'status': 'absent' if is_absent else 'ready',
                'page_count': len(sub_pages),
                'objective_score': 0 if is_absent else round(total_cents / 100, 2),
                'full_objective_score': full_obj_score,
                'has_blank': has_blank,
                'has_multi': has_multi,
                'has_override': has_override,
                'wrong_count': wrong_count,
                'correction_reason': sub.get('objective_correction_reason') or '',
                'selections': eff_map,
                'original_selections': orig_map,
                'overrides': overrides,
                'scores': score_map,
            }
            if filter_mode == 'blank' and not has_blank:
                continue
            if filter_mode == 'multi' and not has_multi:
                continue
            if filter_mode == 'overridden' and not has_override:
                continue
            if filter_mode == 'wrong' and wrong_count == 0:
                continue
            all_rows.append(row)

        all_rows.sort(key=lambda r: (r['grade'], r['class_name'], r['candidate_number']))

        question_summaries = []
        for item in objective_questions:
            st = q_stats[item['id']]
            cnt = st.pop('score_sum_cents')
            analyzed = st['analyzed']
            st['correct_rate'] = round(100 * st['correct_count'] / analyzed, 1) if analyzed and st['answer'] else None
            st['average'] = round(cnt / 100 / analyzed, 2) if analyzed and st['answer'] else None
            question_summaries.append(st)

        can_reprocess = bool(
            not group.get('frozen')
            and not project.get('scans_purged')
            and objective_questions
            and any(pages_by_id)
        )

        return {
            'group': {
                'id': group['id'],
                'name': group['name'],
                'subject_id': subject.get('id'),
                'subject_name': subject.get('name', ''),
                'project_id': project.get('id'),
                'project_name': project.get('name', ''),
                'school_tags': project_schools,
                'published': bool(group.get('frozen')),
                'scans_purged': bool(project.get('scans_purged')),
                'can_reprocess': can_reprocess,
                'full_objective_score': full_obj_score,
            },
            'questions': question_summaries,
            'students': all_rows,
            'filter_options': {
                'schools': sorted(school_options),
                'classes': sorted(class_options.values(), key=lambda c: (c['grade'], c['name'])),
            },
        }


def _submission_sheet_rows(db, submission_id):
    submission = require(db, submission_id, 'submissions')
    template = require(db, submission['template_id'], 'templates')
    group = require(db, submission['group_id'], 'groups')
    subject = require(db, group['subject_id'], 'subjects')
    project = require(db, subject['project_id'], 'projects')
    mode = project.get('review_image_delivery', 'direct')
    width, height = dimensions(template)

    rows = []
    page_index_by_num = {}
    for idx, pid in enumerate(submission.get('pages', [])):
        page = require(db, pid, 'pages')
        rel = normalized_relative(page)
        page_num = 1 if page.get('side') == 'front' else (2 if page.get('side') == 'back' else idx + 1)
        page_index_by_num[page_num] = idx
        rows.append({
            'relative': rel,
            'sha256': expected_hash(db, rel),
            'width': width * 4,
            'height': height * 4,
            'rect': [0, 0, width * 4, height * 4],
            'side': page.get('side') or ('front' if page_num == 1 else 'back'),
            'page_num': page_num,
        })
    if not rows:
        raise HTTPException(409, '该答卷暂无扫描图像')

    objective_boxes = {}
    for q in template.get('questions', []):
        if q.get('type') == 'subjective':
            continue
        regions = q.get('regions') or []
        if not regions:
            continue
        region = regions[0]
        p_num = int(region.get('page', 1))
        p_idx = page_index_by_num.get(p_num, 0)
        x = max(0, int(region['x'] * 4))
        y = max(0, int(region['y'] * 4))
        w = max(4, int(region['width'] * 4))
        h = max(4, int(region['height'] * 4))
        objective_boxes[q['id']] = {'page_index': p_idx, 'rect': [x, y, w, h]}

    return mode, rows, objective_boxes


@router.get('/submissions/{submission_id}/sheet-images')
def submission_sheet_images(submission_id: str, current=Depends(admin)):
    with connect() as db:
        mode, rows, objective_boxes = _submission_sheet_rows(db, submission_id)
    data = manifest_for(mode, rows, f'/submissions/{submission_id}/sheet-source', source_suffix='')
    for page_item, row in zip(data['pages'], rows):
        page_item['side'] = row['side']
        page_item['page_num'] = row['page_num']
    data['objective_boxes'] = objective_boxes
    return JSONResponse(data, headers={'Cache-Control': 'private, no-store'})


@router.get('/submissions/{submission_id}/sheet-source/{index}')
def submission_sheet_source(submission_id: str, index: int, version: str = '', current=Depends(admin)):
    with connect() as db:
        _, rows, _ = _submission_sheet_rows(db, submission_id)
    return proxy_for(rows, index, version)
