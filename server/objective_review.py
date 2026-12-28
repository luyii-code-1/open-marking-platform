"""Objective question inspection, statistics, and sheet-assisted online regrading."""
from string import ascii_uppercase

from fastapi import APIRouter, Body, Depends, HTTPException
from fastapi.responses import JSONResponse

from .answer_slices import sync as sync_answer_slices
from .cache import cached_json, db_audit_epoch
from .db import connect, find, get, objects, put
from .dependencies import grade_admin, require, operation_note, system_admin
from .lifecycle import RESULTS_REVIEW_GUIDE, writable
from .omr import dimensions
from .review_images import manifest_for, proxy_for
from .scan_files import normalized_relative
from .school import entity_school_tags, school_tag_names, student_view
from .scoring import objective_is_correct, objective_score
from .storage import expected_hash

router = APIRouter(prefix='/api/v1')


@router.get('/groups/{group_id}/objective-review')
def group_objective_review(
    group_id: str,
    school_tag: str | None = None,
    class_id: str | None = None,
    q: str = '',
    filter_mode: str = 'all',
    submission_id: str | None = None,
    current=Depends(grade_admin),
):
    if filter_mode not in ('all', 'blank', 'multi', 'overridden', 'wrong'):
        raise HTTPException(422, '筛选条件无效')
    if submission_id is not None:
        return _build_objective_review(group_id, None, None, '', 'all', submission_id=submission_id)

    cache_key = f'{group_id}:{school_tag or ""}:{class_id or ""}:{q.strip()}:{filter_mode}'
    domains = ('groups', 'subjects', 'projects', 'grades', 'templates', 'submissions', 'scan-batches', 'pages', 'classes', 'students', 'tags', 'tag-meta', 'jobs', 'result-snapshots')
    return cached_json(
        'objective-review',
        cache_key,
        domains,
        180,
        lambda: _build_objective_review(group_id, school_tag, class_id, q, filter_mode),
    )


def _build_objective_review(
    group_id: str, school_tag: str | None, class_id: str | None, q: str, filter_mode: str,
    *, submission_id: str | None = None,
):
    with connect() as db:
        db.execute('BEGIN')
        group = require(db, group_id, 'groups')
        subject = get(db, group.get('subject_id'), 'subjects') or {}
        project = get(db, subject.get('project_id'), 'projects') or {}
        if project.get('category') == 'statistics':
            raise HTTPException(404, '请在统计项目中查看选项汇总')
        target_submission = require(db, submission_id, 'submissions') if submission_id is not None else None
        if target_submission and target_submission.get('group_id') != group_id:
            raise HTTPException(404, '该答卷不属于当前题卡组')
        template_id = (target_submission or {}).get('template_id') or group.get('template_id')
        if not template_id:
            raise HTTPException(409, '本题卡组尚未关联正式题卡')
        template = require(db, template_id, 'templates')
        from .question_numbers import question_sort_key
        objective_questions = sorted(
            [item for item in template.get('questions', []) if item.get('type') != 'subjective'],
            key=lambda item: question_sort_key(item['number']),
        )
        full_obj_score = round(sum(float(item.get('points', 0)) for item in objective_questions), 2)

        if target_submission:
            submissions = [target_submission]
            pages_by_id = {}
            target_sid = target_submission.get('student_id')
            student = get(db, target_sid, 'students') if target_sid else None
            student_snapshot = target_submission.get('student_snapshot') or student or {}
            cls_id_snap = student_snapshot.get('class_id')
            classroom = get(db, cls_id_snap, 'classes') if cls_id_snap else None
            classes_map = {classroom['id']: classroom} if classroom else {}
            live_students = {student['id']: student} if student else {}
        else:
            submissions = find(db, 'submissions', group_id=group_id)
            batches = find(db, 'scan-batches', group_id=group_id)
            pages_by_id = {p['id']: p for b in batches for p in find(db, 'pages', batch_id=b['id'])}
            classes_map = {c['id']: c for c in objects(db, 'classes')}
            live_students = {s['id']: s for s in objects(db, 'students')}
        for sub in submissions:
            for pid in sub.get('pages', []):
                if pid not in pages_by_id:
                    page = get(db, pid, 'pages')
                    if page:
                        pages_by_id[pid] = page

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
        progress_counts = {
            'total_submissions': 0,
            'scanned_submissions': 0,
            'absent_submissions': 0,
            'overridden_submissions': 0,
            'blank_submissions': 0,
            'multi_submissions': 0,
            'wrong_submissions': 0,
            'completed_items': 0,
            'total_items': 0,
        }
        can_reprocess_group = bool(
            not group.get('frozen')
            and not project.get('scans_purged')
            and objective_questions
            and any(pages_by_id)
        )

        term = q.strip().casefold()

        for sub in submissions:
            sub_sid = sub.get('student_id') or ''
            student_raw = sub.get('student_snapshot') or (live_students.get(sub_sid) if sub_sid else None) or {}
            live_student = (live_students.get(sub_sid) if sub_sid else None) or student_raw
            if live and sub_sid and student_raw.get('id'):
                sv = student_view(db, student_raw)
                cls_id = sv.get('class_id') or student_raw.get('class_id') or ''
                cls_name = sv.get('class_name') or ''
                grade_name = sv.get('grade') or ''
                cls_tags = list(sv.get('class_tags') or [])
                cand_no = sv.get('candidate_number') or sub.get('candidate_number', '')
            else:
                cls_id = student_raw.get('class_id') or ''
                cls_obj = classes_map.get(cls_id, {}) if cls_id else {}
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

            if school_tag and school_tag not in s_tags:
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

            sub_template = get(db, sub.get('template_id'), 'templates') if sub.get('template_id') and sub.get('template_id') != template.get('id') else template
            sub_q_map = {q['id']: q for q in (sub_template or template).get('questions', [])}
            for item in objective_questions:
                qid = item['id']
                score_item = sub_q_map.get(qid) or item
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
                        if score_item.get('type') == 'single':
                            has_multi = True
                    for ch in eff_sel:
                        if ch in st['option_counts']:
                            st['option_counts'][ch] += 1

                answer = score_item.get('answer') or []
                if answer:
                    cents = objective_score(eff_sel, answer, score_item.get('points', 0), score_item.get('rule'))
                    total_cents += cents
                    st['score_sum_cents'] += cents
                    pts = cents / 100
                    score_map[qid] = pts
                    if objective_is_correct(eff_sel, answer, score_item.get('rule')):
                        st['correct_count'] += 1
                    else:
                        wrong_count += 1
                else:
                    score_map[qid] = None

            page_ids = [p['id'] for p in sub_pages]
            page_statuses = [{'id': p['id'], 'side': p.get('side'), 'status': p.get('status'), 'excluded': bool(p.get('excluded'))} for p in sub_pages]
            row_can_reprocess = bool(
                can_reprocess_group
                and not is_absent
                and any(p.get('status') == 'recognized' and not p.get('excluded') for p in sub_pages)
            )
            progress_counts['total_submissions'] += 1
            if is_absent:
                progress_counts['absent_submissions'] += 1
            else:
                progress_counts['scanned_submissions'] += 1
                progress_counts['total_items'] += len(objective_questions)
                progress_counts['completed_items'] += sum(1 for item in objective_questions if score_map.get(item['id']) is not None)
                if has_override:
                    progress_counts['overridden_submissions'] += 1
                if has_blank:
                    progress_counts['blank_submissions'] += 1
                if has_multi:
                    progress_counts['multi_submissions'] += 1
                if wrong_count > 0:
                    progress_counts['wrong_submissions'] += 1

            row = {
                'submission_id': sub['id'],
                'student_id': sub.get('student_id'),
                'name': student_raw.get('name', ''),
                'candidate_number': cand_no,
                'class_id': cls_id,
                'class_name': cls_name,
                'grade': grade_name,
                'school_tags': s_tags,
                'status': 'identity_review' if (sub.get('status') == 'identity_review' or sub.get('identity_review') or not sub.get('student_id')) else ('absent' if is_absent else 'ready'),
                'page_count': len(sub_pages),
                'page_ids': page_ids,
                'page_statuses': page_statuses,
                'can_reprocess': row_can_reprocess,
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

        project_jobs = []
        if target_submission is None:
            project_jobs = [
                j for j in find(db, 'jobs', project_id=project.get('id'))
                if j.get('kind') == 'objective-reprocess' and (j.get('payload') or {}).get('group_id') == group_id
            ]
        project_jobs.sort(key=lambda j: j.get('created_at', 0), reverse=True)
        reprocess_jobs = [
            {
                'id': j['id'],
                'status': j.get('status'),
                'phase': j.get('phase'),
                'progress_current': j.get('progress_current', 0),
                'progress_total': j.get('progress_total', 0),
                'created_at': j.get('created_at', 0),
                'payload_summary': {
                    'scope': 'selected' if (j.get('payload') or {}).get('submission_ids') else 'all',
                    'submission_count': len((j.get('payload') or {}).get('submission_ids') or []),
                    'clear_overrides': bool((j.get('payload') or {}).get('clear_overrides')),
                },
                'result': j.get('result'),
                'error_detail': j.get('error_detail'),
            }
            for j in project_jobs[:10]
        ]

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
                'can_reprocess': can_reprocess_group,
                'full_objective_score': full_obj_score,
            },
            'progress': {
                **progress_counts,
                'question_count': len(objective_questions),
            },
            'reprocess_jobs': reprocess_jobs,
            'questions': question_summaries,
            'students': all_rows,
            'filter_options': {
                'schools': sorted(school_options),
                'classes': sorted(class_options.values(), key=lambda c: (c['grade'], c['name'])),
            },
        }


@router.post('/submissions/{submission_id}/objective/reprocess')
def reprocess_submission_objective(
    submission_id: str,
    body: dict | None = Body(default=None),
    current=Depends(system_admin),
):
    from .objective_reprocess import apply_page_updates, check_reprocess_admin, filter_selections, reprocess_page_omr

    body = body or {}
    clear_overrides = bool(body.get('clear_overrides'))
    question_ids = body.get('question_ids')
    if question_ids is not None:
        if not isinstance(question_ids, list) or not all(isinstance(q, str) and q.strip() for q in question_ids):
            raise HTTPException(422, '指定的题目列表无效')
        question_ids = list(dict.fromkeys(question_ids))

    with connect() as db:
        db.execute('BEGIN')
        cursor = db.execute('SELECT COALESCE(MAX(rowid), 0) FROM audit').fetchone()[0] if clear_overrides else None
        submission = require(db, submission_id, 'submissions')
        group = require(db, submission['group_id'], 'groups')
        writable(db, 'groups', group)
        if group.get('frozen'):
            raise HTTPException(409, RESULTS_REVIEW_GUIDE)
        if submission.get('status') == 'absent':
            raise HTTPException(409, '缺考答卷无需重新识别')
        subject = get(db, group.get('subject_id'), 'subjects') or {}
        project = get(db, subject.get('project_id'), 'projects') or {}
        if project.get('scans_purged'):
            raise HTTPException(409, '扫描文件已清理，无法重新识别')
        template = require(db, submission['template_id'], 'templates')
        if not any(q.get('type') != 'subjective' for q in template.get('questions', [])):
            raise HTTPException(422, '当前题卡没有客观题')
        target_pages = []
        alignments = {}
        for pid in submission.get('pages', []):
            page = get(db, pid, 'pages')
            if page and not page.get('excluded') and page.get('status') == 'recognized':
                target_pages.append(page)
                aid = page.get('alignment_request_id')
                if aid and aid not in alignments:
                    alignments[aid] = get(db, aid, 'page-alignments') or {}
        if not target_pages:
            raise HTTPException(409, '该答卷暂无可重新识别的页面')

    failed_pages = []
    computed = []
    for page in target_pages:
        try:
            raw_sel = reprocess_page_omr(page, template, alignments.get(page.get('alignment_request_id')))
            filtered = filter_selections(raw_sel, template, question_ids)
            computed.append((page, filtered))
        except FileNotFoundError:
            failed_pages.append({'page_id': page['id'], 'reason': '找不到扫描图，请核对文件或补扫'})
        except ValueError:
            failed_pages.append({'page_id': page['id'], 'reason': '扫描图无法识读，请检查图像和题卡版式'})

    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        check_reprocess_admin(db, current['id'])
        submission = require(db, submission_id, 'submissions')
        group = require(db, submission['group_id'], 'groups')
        if group.get('frozen'):
            raise HTTPException(409, RESULTS_REVIEW_GUIDE)
        updated_pages, cleared_overrides = apply_page_updates(
            db, submission, template, current['id'], computed, failed_pages,
            clear_overrides=clear_overrides, cursor=cursor,
        )
        refreshed_pages = [get(db, pid, 'pages') for pid in submission.get('pages', [])]
        eff_map = {}
        overrides = submission.get('objective_overrides') or {}
        for item in template.get('questions', []):
            if item.get('type') == 'subjective':
                continue
            qid = item['id']
            raw = sorted({ch for p in refreshed_pages if p for ch in p.get('selections', {}).get(qid, [])})
            eff_map[qid] = sorted(overrides[qid]) if qid in overrides else raw

    return {
        'submission_id': submission_id,
        'updated_pages': updated_pages,
        'failed_pages': failed_pages,
        'cleared_overrides': cleared_overrides,
        'selections': eff_map,
        'overrides': overrides,
    }


@router.post('/groups/{group_id}/objective/batch-override')
def batch_override_objective(group_id: str, body: dict, current=Depends(system_admin)):
    reason_text = operation_note(body)
    submission_ids = (body or {}).get('submission_ids')
    if not isinstance(submission_ids, list) or not submission_ids or any(not isinstance(s, str) or not s.strip() for s in submission_ids):
        raise HTTPException(422, '请至少选择一份答卷')
    unique_sub_ids = list(dict.fromkeys(submission_ids))
    if len(unique_sub_ids) > 500:
        raise HTTPException(422, '单次批量操作最多支持 500 份答卷')

    mode = (body or {}).get('mode')
    if mode not in ('clear_overrides', 'set_selections'):
        raise HTTPException(422, '批量操作模式无效')

    question_ids = (body or {}).get('question_ids')
    if question_ids is not None:
        if not isinstance(question_ids, list) or any(not isinstance(q, str) for q in question_ids):
            raise HTTPException(422, '指定的题目列表无效')
        question_ids = list(dict.fromkeys(question_ids))

    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        group = require(db, group_id, 'groups')
        writable(db, 'groups', group)
        if group.get('frozen'):
            raise HTTPException(409, RESULTS_REVIEW_GUIDE)
        group_template = require(db, group.get('template_id'), 'templates')
        subs_map = {s['id']: s for s in find(db, 'submissions', group_id=group_id)}
        changes = (body or {}).get('selections') or {}
        if mode == 'set_selections':
            if not isinstance(changes, dict) or not changes:
                raise HTTPException(422, '请提供需设置的客观题选项')

        from .anomalies import check_submission

        updated_count = 0
        skipped_absent = 0
        templates_cache = {group_template['id']: group_template}

        for sid in unique_sub_ids:
            sub = subs_map.get(sid)
            if not sub:
                raise HTTPException(404, '部分选中的答卷不存在或不属于当前题卡')
            if sub.get('status') == 'absent':
                skipped_absent += 1
                continue
            tid = sub['template_id']
            if tid not in templates_cache:
                templates_cache[tid] = require(db, tid, 'templates')
            tpl = templates_cache[tid]
            questions = {q['id']: q for q in tpl.get('questions', []) if q.get('type') != 'subjective'}
            if mode == 'clear_overrides':
                overrides = dict(sub.get('objective_overrides') or {})
                if question_ids is not None:
                    for qid in question_ids:
                        overrides.pop(qid, None)
                else:
                    overrides.clear()
                sub['objective_overrides'] = overrides
            else:
                alphabet = ascii_uppercase if tpl.get('statistics_mode') else 'ABCDEFG'
                for qid, answers in changes.items():
                    if qid not in questions or not isinstance(answers, list) or any(
                        not isinstance(a, str) or a not in alphabet[:questions[qid].get('options', 4)] or len(a) != 1
                        for a in answers
                    ):
                        raise HTTPException(422, '题目或选项无效')
                sub.setdefault('objective_overrides', {}).update({k: sorted(set(v)) for k, v in changes.items()})

            sub['objective_correction_reason'] = reason_text
            check_submission(db, sub, current['id'])
            updated_sub = put(db, 'submissions', sub, current['id'])
            sync_answer_slices(db, updated_sub, tpl, current['id'])
            updated_count += 1

    return {'updated_submissions': updated_count, 'skipped_absent': skipped_absent}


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
            'ros_scan_only': page.get('ros_scan_only'),
            'project_id': project['id'],
            'side': page.get('side') or ('front' if page_num == 1 else 'back'),
            'page_num': page_num,
            'recognition_osd': page.get('recognition_osd'),
            'selections': page.get('selections') or {},
            'absent_mark': bool(page.get('absent_mark')),
            'candidate_number': submission.get('candidate_number') or page.get('candidate_number') or '',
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

    from .osd import build_osd_geometry
    return mode, rows, objective_boxes, build_osd_geometry(template)


@router.get('/submissions/{submission_id}/sheet-images')
def submission_sheet_images(submission_id: str, current=Depends(grade_admin)):
    with connect() as db:
        mode, rows, objective_boxes, osd_geometry = _submission_sheet_rows(db, submission_id)
    data = manifest_for(mode, rows, f'/submissions/{submission_id}/sheet-source', source_suffix='')
    for page_item, row in zip(data['pages'], rows):
        page_item['side'] = row['side']
        page_item['page_num'] = row['page_num']
        page_item['recognition_osd'] = row.get('recognition_osd')
        page_item['selections'] = row.get('selections') or {}
        page_item['absent_mark'] = bool(row.get('absent_mark'))
        page_item['candidate_number'] = row.get('candidate_number') or ''
    data['objective_boxes'] = objective_boxes
    data['osd_geometry'] = osd_geometry
    return JSONResponse(data, headers={'Cache-Control': 'private, no-store'})


@router.get('/submissions/{submission_id}/sheet-source/{index}')
def submission_sheet_source(submission_id: str, index: int, version: str = '', current=Depends(grade_admin)):
    with connect() as db:
        _, rows, _, _ = _submission_sheet_rows(db, submission_id)
    return proxy_for(rows, index, version)
