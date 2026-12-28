"""Dedicated Web Paper Exception & Mis-registration (易名登记) Workbench API."""

import json
import time
from string import ascii_uppercase
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Query

from .answer_slices import sync as sync_answer_slices
from .candidate_numbers import all_numbers, resolve_scanned_students, scanner_student_index, valid_scan_number
from .corrections import invalidate
from .db import connect, find, get, objects, put
from .dependencies import admin, operation_note, require
from .lifecycle import RESULTS_REVIEW_GUIDE, writable
from .scan_quality import ISSUES as QUALITY_ISSUES
from .scanner_pipeline import submission_mark_stats
from .school import enroll_students_in_group, group_students, student_view
from .statistics_sheet import uses_absence_mark, uses_candidate_number

router = APIRouter(prefix='/api/v1/paper-workbench')


def _pending_batch_pages(db, batch):
    from .workflow import batch_admitted_pages
    admitted = batch_admitted_pages(db, batch)
    return [
        p for p in find(db, 'pages', batch_id=batch['id'])
        if not p.get('excluded') and not p.get('superseded')
        and not p.get('linked_submission_id') and p['id'] not in admitted
    ]


def _unpaired_key(batch_id: str, sequence: int) -> str:
    return f'unpaired:{batch_id}:{sequence}'


def _sub_key(submission_id: str) -> str:
    return f'sub:{submission_id}'


def _parse_sheet_key(sheet_key: str) -> tuple[str, str, int | None]:
    raw = (sheet_key or '').strip()
    if raw.startswith('sub:'):
        sid = raw[4:].strip()
        if not sid:
            raise HTTPException(422, '答卷标识无效')
        return 'submission', sid, None
    if raw.startswith('unpaired:'):
        parts = raw.split(':')
        if len(parts) == 3 and parts[1]:
            try:
                return 'unpaired', parts[1], int(parts[2])
            except ValueError:
                pass
    raise HTTPException(422, '工作台答卷键格式无效')


def _candidate_similarity_suggestions(
    raw_candidate: str | None,
    expected_len: int | None,
    roster_students: list[dict],
    all_students: list[dict],
    occupied_by_sid: dict[str, dict],
    other_group_by_sid: dict[str, str],
    limit: int = 6,
) -> list[dict]:
    raw = str(raw_candidate or '').strip()
    if not raw or set(raw) <= {'?'}:
        return []
    target_len = expected_len or len(raw)
    if len(raw) != target_len:
        return []

    roster_ids = {s['id'] for s in roster_students}
    seen_sids: set[str] = set()
    scored: list[tuple[int, int, int, dict]] = []

    pool = [*roster_students, *(s for s in all_students if s['id'] not in roster_ids)]
    for stu in pool:
        sid = stu['id']
        if sid in seen_sids:
            continue
        seen_sids.add(sid)
        num = str(stu.get('candidate_number') or '')
        if len(num) != target_len:
            continue
        mismatches = 0
        wildcard_hits = 0
        for ch_raw, ch_stu in zip(raw, num):
            if ch_raw == '?':
                wildcard_hits += 1
            elif ch_raw != ch_stu:
                mismatches += 1
                if mismatches > 2:
                    break
        if mismatches == 0 and wildcard_hits == 0:
            continue
        # Allow wildcard matches with up to 1 extra typo, or pure 1-2 digit typos
        if (wildcard_hits > 0 and mismatches <= 1 and wildcard_hits <= 3) or (wildcard_hits == 0 and mismatches <= 1):
            in_roster = sid in roster_ids
            occ = 'other_group' if sid in other_group_by_sid else ('same_group' if sid in occupied_by_sid else 'none')
            # Rank: unoccupied roster student first, then exact wildcard match, then 1-digit typo
            rank_occ = 0 if occ == 'none' else 1
            rank_roster = 0 if in_roster else 1
            scored.append((
                mismatches,
                rank_occ,
                rank_roster,
                {
                    'student_id': sid,
                    'candidate_number': num,
                    'name': stu.get('name') or '',
                    'class_name': stu.get('class_name') or '',
                    'grade_name': stu.get('grade_name') or '',
                    'in_roster': in_roster,
                    'occupancy': occ,
                    'match_reason': '补齐缺位' if mismatches == 0 else f'相差 {mismatches} 位数字',
                },
            ))
    scored.sort(key=lambda item: (item[0], item[1], item[2], item[3]['candidate_number']))
    return [item[3] for item in scored[:limit]]


def _format_quality_summary(quality: dict | None) -> tuple[list[str], str]:
    if not isinstance(quality, dict):
        return [], ''
    issues = [QUALITY_ISSUES.get(str(code), str(code)) for code in (quality.get('issues') or []) if code]
    metrics = []
    if isinstance(quality.get('dpi'), (int, float)):
        metrics.append(f"分辨率 {round(quality['dpi'])} DPI")
    if isinstance(quality.get('sharpness'), (int, float)):
        metrics.append(f"清晰度 {round(quality['sharpness'])}")
    if isinstance(quality.get('corners'), int):
        metrics.append(f"定位角标 {quality['corners']}/4")
    return issues, ' · '.join(metrics)


def _build_page_view(entry: dict, questions: list[dict], overrides: dict | None = None) -> dict:
    raw_sel = entry.get('selections') or {}
    eff_sel = {**raw_sel, **(overrides or {})}
    q_issues, q_metrics = _format_quality_summary(entry.get('scanner_quality'))
    return {
        'id': entry['id'],
        'batch_id': entry.get('batch_id'),
        'side': entry.get('side'),
        'sequence': entry.get('sequence', 1),
        'status': entry.get('status'),
        'image_url': f"/api/v1/pages/{entry['id']}/image",
        'candidate_number': entry.get('candidate_number'),
        'absent_mark': bool(entry.get('absent_mark')),
        'dual_recognition': entry.get('dual_recognition'),
        'dual_mismatch_fields': entry.get('dual_mismatch_fields') or [],
        'cloud_recognition': entry.get('cloud_recognition'),
        'scanner_error': entry.get('scanner_error') or '',
        'scanner_report': entry.get('scanner_report'),
        'scanner_quality': entry.get('scanner_quality'),
        'quality_issues': q_issues,
        'quality_metrics': q_metrics,
        'auto_diagnosis': entry.get('auto_diagnosis') or '',
        'exception_reason': entry.get('exception_reason') or '',
        'review_upload': bool(entry.get('review_upload')),
        'recognition_osd': entry.get('recognition_osd'),
        'raw_selections': raw_sel,
        'effective_selections': eff_sel,
        'display_selections': {
            str(q['number']): eff_sel.get(q['id'], [])
            for q in questions if q.get('type') != 'subjective'
        },
    }


def _occupying_view(db, occ_sub: dict, occ_group: dict, mark_stats: dict[str, int]) -> dict:
    snap = occ_sub.get('student_snapshot') or {}
    if not snap.get('class_name') and occ_sub.get('student_id'):
        stu = get(db, occ_sub['student_id'], 'students')
        if stu:
            snap = student_view(db, stu)
    occ_pages = []
    for pid in (occ_sub.get('pages') or []):
        p = get(db, pid, 'pages')
        if p:
            occ_pages.append({
                'id': p['id'],
                'side': p.get('side'),
                'sequence': p.get('sequence', 1),
                'candidate_number': p.get('candidate_number'),
                'image_url': f"/api/v1/pages/{p['id']}/image",
                'recognition_osd': p.get('recognition_osd'),
                'selections': p.get('selections') or {},
                'absent_mark': bool(p.get('absent_mark')),
            })
    marks = mark_stats.get(occ_sub['id'], 0)
    return {
        'submission_id': occ_sub['id'],
        'sheet_key': _sub_key(occ_sub['id']),
        'group_id': occ_sub['group_id'],
        'group_name': occ_group.get('name') or '',
        'student_id': occ_sub.get('student_id'),
        'candidate_number': occ_sub.get('candidate_number') or '',
        'student_name': snap.get('name') or occ_sub.get('student_name') or '',
        'class_name': snap.get('class_name') or '',
        'grade_name': snap.get('grade_name') or '',
        'status': occ_sub.get('status') or 'ready',
        'absent_mark': occ_sub.get('status') == 'absent',
        'mark_count': marks,
        'has_marks': marks > 0,
        'pages': occ_pages,
    }


def _diagnose_sheet(
    pages: list[dict],
    open_excs: list[dict],
    template: dict,
    anonymous: bool,
    student_idx: dict,
    occupied_by_sid: dict[str, dict],
    other_group_by_sid: dict[str, tuple[dict, dict]],
    self_submission_id: str | None = None,
) -> tuple[list[dict], dict | None]:
    """Build structured, de-duplicated human-readable diagnostics + occupying conflict info."""
    diagnostics: list[dict] = []
    seen_texts: set[str] = set()

    def add_diag(level: Literal['error', 'warning', 'info'], source: str, message: str):
        msg = (message or '').strip()
        if not msg or msg in seen_texts:
            return
        seen_texts.add(msg)
        diagnostics.append({'level': level, 'source': source, 'message': msg})

    sides_expected = int(template.get('sides') or 1)
    front = next((p for p in pages if p.get('side') == 'front'), None)
    back = next((p for p in pages if p.get('side') == 'back'), None)

    if sides_expected == 2 and (not front or not back):
        missing_label = '正面' if not front else '背面'
        add_diag('error', '纸张完整性', f'双面题卡缺少{missing_label}原图，无法单独配对入库，请核对或排除后重扫整张')

    for p in pages:
        side_label = '正面' if p.get('side') == 'front' else '背面'
        if p.get('status') == 'received':
            add_diag('info', f'云端识读（{side_label}）', '后台尚未生成识读结果，请完成后刷新；当前不判定为空白答题或未涂考号')
        if p.get('scanner_error'):
            add_diag('info', f'扫描端原始上报（{side_label}）', str(p['scanner_error']))
        q_issues, q_metrics = _format_quality_summary(p.get('scanner_quality'))
        if q_issues:
            suffix = f'（{q_metrics}）' if q_metrics else ''
            add_diag('error', f'图像质检（{side_label}）', '、'.join(q_issues) + suffix)
        if p.get('dual_recognition') == 'mismatch':
            cloud = p.get('cloud_recognition') or {}
            diffs = []
            if p.get('side') == 'front' and str(p.get('candidate_number') or '') != str(cloud.get('candidate_number') or ''):
                diffs.append(f"考号（本地 {p.get('candidate_number') or '空'} / 云端 {cloud.get('candidate_number') or '空'}）")
            local_sel = p.get('selections') or {}
            cloud_sel = (cloud.get('selections') or {}) if isinstance(cloud, dict) else {}
            q_by_id = {q['id']: q.get('number') for q in (template.get('questions') or []) if q.get('type') != 'subjective'}
            for qid, qnum in q_by_id.items():
                l_val = ''.join(sorted(local_sel.get(qid) or [])) or '空'
                c_val = ''.join(sorted(cloud_sel.get(qid) or [])) or '空'
                if l_val != c_val:
                    diffs.append(f'第{qnum}题（本地 {l_val} / 云端 {c_val}）')
            diff_text = '；'.join(diffs[:6]) + (f' 等 {len(diffs)} 项' if len(diffs) > 6 else '')
            add_diag('warning', f'双端识读差异（{side_label}）', diff_text or '本地扫描端与云端二次识读不一致')

    occupying_info = None
    if not anonymous and front is not None and front.get('status') != 'received':
        raw_cand = str(front.get('candidate_number') or '').strip()
        cand_len = template.get('candidate_length')
        if not raw_cand or set(raw_cand) <= {'?'}:
            add_diag('error', '准考证号核验', '考生未填涂准考证号（识读为空），请查看原卷手写姓名/考号后手动检索补录')
        elif '?' in raw_cand or not valid_scan_number(raw_cand, template):
            len_hint = f'（要求 {cand_len} 位纯数字）' if cand_len else ''
            add_diag('error', '准考证号核验', f'准考证号缺填或位数不符：当前识读为「{raw_cand}」{len_hint}')
        elif raw_cand not in student_idx:
            add_diag('error', '学生库核验', f'准考证号「{raw_cand}」未在全校学生库中匹配到（学生涂错考号，请对照原图姓名检索正确考生）')
        elif student_idx[raw_cand] is None:
            add_diag('error', '学生库核验', f'准考证号「{raw_cand}」在学生库中对应多名学生，请先核查学生档案')
        else:
            matched_stu = student_idx[raw_cand]
            sid = matched_stu['id']
            if sid in other_group_by_sid:
                occ_sub, occ_grp = other_group_by_sid[sid]
                if occ_sub['id'] != self_submission_id:
                    occupying_info = ('other_group', occ_sub, occ_grp)
                    add_diag(
                        'error',
                        '跨题卡同号冲突',
                        f"考生「{matched_stu.get('name')}（{raw_cand}）」在本科目另一题卡「{occ_grp.get('name')}」已有入库答卷",
                    )
            elif sid in occupied_by_sid:
                occ_sub = occupied_by_sid[sid]
                if occ_sub['id'] != self_submission_id:
                    occupying_info = ('same_group', occ_sub, None)
                    add_diag(
                        'warning',
                        '考号已被占用（疑似易名登记或重扫）',
                        f"考生「{matched_stu.get('name')}（{raw_cand}）」已有入库答卷。请核对占用卷原图：若为他人误涂考号导致易名登记，可一键将占用卷改绑原主并入库本卷；若确系重扫可覆盖旧卷。",
                    )

    for exc in open_excs:
        reason = str(exc.get('reason') or '').strip()
        if reason in (
            '扫描台已上传异常原图，待人工核查',
            '随正面异常卷整张上传（背面原图，正面核对修正后自动配对入库）',
            '随正面异常卷整张上传（背面原图，随正面修正后自动配对入库）',
            '准考证号缺填、多填或无法可靠识读',
        ) and diagnostics:
            continue
        kind_label = {
            'exception': '阅卷教师上报',
            'wrong_paper': '串卷/二维码异常',
            'recognition': '识读异常',
            'scan_quality': '扫描端送审',
            'automatic': '系统检查',
        }.get(exc.get('kind') or '', '异常记录')
        add_diag('warning', kind_label, reason or '待人工核查')

    return diagnostics, occupying_info


@router.get('/items')
def list_workbench_items(
    project_id: str | None = None,
    group_id: str | None = None,
    view: Literal['pending', 'admitted', 'all'] = 'pending',
    q: str = '',
    include_archived: bool = False,
    focus_page_id: str | None = None,
    focus_exception_id: str | None = None,
    focus_submission_id: str | None = None,
    focus_batch_id: str | None = None,
    limit: int = Query(default=250, ge=1, le=600),
    current=Depends(admin),
):
    term = (q or '').strip().lower()
    with connect() as db:
        db.execute('BEGIN')
        from .exam_status import project_views
        subjects = {s['id']: s for s in objects(db, 'subjects')}
        grades = {g['id']: g for g in objects(db, 'grades')}
        classes = {c['id']: c for c in objects(db, 'classes')}
        all_groups = {g['id']: g for g in objects(db, 'groups')}
        projects = {
            p['id']: p
            for p in project_views(db, objects(db, 'projects'), list(subjects.values()), list(all_groups.values()))
        }
        templates = {t['id']: t for t in objects(db, 'templates')}

        all_students_raw = objects(db, 'students')
        all_students = []
        students_by_id = {}
        for s in all_students_raw:
            cls = classes.get(s.get('class_id')) or {}
            grd = grades.get(cls.get('grade_id') or s.get('grade_id')) or {}
            enriched = {
                **s,
                'class_name': cls.get('name') or s.get('class_name') or '',
                'grade_name': grd.get('name') or s.get('grade_name') or '',
            }
            all_students.append(enriched)
            students_by_id[s['id']] = enriched

        # Resolve optional deep-link focus target first so we can default group_id if omitted
        focused_key = None
        focus_gid = None
        if focus_exception_id:
            exc_obj = get(db, focus_exception_id, 'exceptions')
            if exc_obj:
                if exc_obj.get('submission_id'):
                    focus_submission_id = exc_obj['submission_id']
                elif exc_obj.get('task_id'):
                    t_obj = get(db, exc_obj['task_id'], 'tasks')
                    if t_obj and t_obj.get('submission_id'):
                        focus_submission_id = t_obj['submission_id']
                elif exc_obj.get('page_id'):
                    focus_page_id = exc_obj['page_id']
                elif exc_obj.get('batch_id'):
                    focus_batch_id = exc_obj['batch_id']
        if focus_submission_id:
            sub_obj = get(db, focus_submission_id, 'submissions')
            if sub_obj:
                focused_key = _sub_key(sub_obj['id'])
                focus_gid = sub_obj.get('group_id')
        elif focus_page_id:
            p_obj = get(db, focus_page_id, 'pages')
            if p_obj:
                if p_obj.get('linked_submission_id'):
                    focused_key = _sub_key(p_obj['linked_submission_id'])
                    s_obj = get(db, p_obj['linked_submission_id'], 'submissions')
                    focus_gid = (s_obj or {}).get('group_id')
                else:
                    b_obj = get(db, p_obj.get('batch_id'), 'scan-batches')
                    if b_obj:
                        focused_key = _unpaired_key(b_obj['id'], int(p_obj.get('sequence') or 1))
                        focus_gid = b_obj.get('group_id')
        elif focus_batch_id:
            b_obj = get(db, focus_batch_id, 'scan-batches')
            if b_obj:
                focus_gid = b_obj.get('group_id')
                b_pages = [p for p in find(db, 'pages', batch_id=b_obj['id']) if not p.get('excluded') and not p.get('superseded')]
                if b_pages:
                    first_p = sorted(b_pages, key=lambda x: (x.get('sequence', 1), 0 if x.get('side') == 'front' else 1))[0]
                    if first_p.get('linked_submission_id'):
                        focused_key = _sub_key(first_p['linked_submission_id'])
                    else:
                        focused_key = _unpaired_key(b_obj['id'], int(first_p.get('sequence') or 1))

        effective_group_id = group_id or focus_gid
        effective_project_id = project_id
        if effective_group_id and not effective_project_id:
            g_tmp = all_groups.get(effective_group_id)
            if g_tmp:
                s_tmp = subjects.get(g_tmp.get('subject_id')) or {}
                effective_project_id = s_tmp.get('project_id')

        # Index all submissions, batches, pages, and open exceptions
        all_subs = objects(db, 'submissions')
        subs_by_group: dict[str, list[dict]] = {}
        paired_page_ids: set[str] = set()
        page_to_sub: dict[str, dict] = {}
        for sub in all_subs:
            subs_by_group.setdefault(sub.get('group_id') or '', []).append(sub)
            for pid in (sub.get('pages') or []):
                paired_page_ids.add(pid)
                page_to_sub[pid] = sub
        for response in objects(db, 'statistics-responses'):
            paired_page_ids.update(response.get('pages') or [])
        if focus_page_id and focus_page_id in page_to_sub:
            focused_key = _sub_key(page_to_sub[focus_page_id]['id'])
            if not effective_group_id:
                effective_group_id = page_to_sub[focus_page_id].get('group_id')

        all_batches = {b['id']: b for b in objects(db, 'scan-batches')}
        unpaired_sheets_by_group: dict[str, dict[tuple[str, int], list[dict]]] = {}
        for p in objects(db, 'pages'):
            if p.get('excluded') or p.get('superseded'):
                continue
            if p['id'] in paired_page_ids or p.get('linked_submission_id'):
                continue
            batch = all_batches.get(p.get('batch_id') or '')
            if not batch:
                continue
            gid = batch.get('group_id') or ''
            seq = int(p.get('sequence') or 1)
            unpaired_sheets_by_group.setdefault(gid, {}).setdefault((batch['id'], seq), []).append(p)

        open_excs_by_page: dict[str, list[dict]] = {}
        open_excs_by_sub: dict[str, list[dict]] = {}
        tasks_cache: dict[str, dict] = {}
        for r in db.execute(
            "SELECT body FROM objects WHERE kind='exceptions' AND deleted=0 AND json_extract(body,'$.status')='open'"
        ).fetchall():
            exc = json.loads(r[0])
            if exc.get('kind') == 'excellent':
                continue
            if exc.get('page_id'):
                if exc['page_id'] in page_to_sub:
                    open_excs_by_sub.setdefault(page_to_sub[exc['page_id']]['id'], []).append(exc)
                else:
                    open_excs_by_page.setdefault(exc['page_id'], []).append(exc)
            elif exc.get('submission_id'):
                open_excs_by_sub.setdefault(exc['submission_id'], []).append(exc)
            elif exc.get('task_id'):
                tid = exc['task_id']
                if tid not in tasks_cache:
                    tasks_cache[tid] = get(db, tid, 'tasks') or {}
                sid = tasks_cache[tid].get('submission_id')
                if sid:
                    open_excs_by_sub.setdefault(sid, []).append(exc)

        # Build group directory options with live pending counts
        group_options = []
        project_options_map = {}
        explicit_archived_project_id = (
            project_id
            if project_id and (projects.get(project_id) or {}).get('exam_status') == 'archived'
            else (
                effective_project_id
                if (focused_key or group_id) and effective_project_id and (projects.get(effective_project_id) or {}).get('exam_status') == 'archived'
                else None
            )
        )
        for gid, grp in all_groups.items():
            subj = subjects.get(grp.get('subject_id')) or {}
            proj = projects.get(subj.get('project_id')) or {}
            if not proj:
                continue
            is_archived = proj.get('exam_status') == 'archived'
            if is_archived and not include_archived and proj['id'] != explicit_archived_project_id:
                continue
            tpl = templates.get(grp.get('template_id')) or {}
            if not tpl and not unpaired_sheets_by_group.get(gid) and not subs_by_group.get(gid):
                continue
            anonymous = not uses_candidate_number(tpl) if tpl else False
            g_subs = subs_by_group.get(gid, [])
            admitted_exc_count = sum(
                1 for s in g_subs
                if s['id'] in open_excs_by_sub
                or s.get('status') == 'identity_review'
                or bool(s.get('identity_review'))
                or (not anonymous and not s.get('student_id'))
            )
            unpaired_count = len(unpaired_sheets_by_group.get(gid, {}))
            pending_total = unpaired_count + admitted_exc_count
            card_name = f"{subj.get('name') or ''}题卡" if (grp.get('is_default') or grp.get('name') == 'Default') else (grp.get('name') or '题卡')
            grd_name = (grades.get(grp.get('grade_id')) or {}).get('name') or grp.get('grade_name') or ''
            project_options_map[proj['id']] = {
                'id': proj['id'],
                'name': proj.get('name') or '',
                'exam_status': proj.get('exam_status') or 'in_progress',
            }
            group_options.append({
                'id': gid,
                'project_id': proj['id'],
                'project_name': proj.get('name') or '',
                'exam_status': proj.get('exam_status') or 'in_progress',
                'subject_id': subj.get('id') or '',
                'subject_name': subj.get('name') or '',
                'grade_name': grd_name,
                'name': card_name,
                'label': ' / '.join(x for x in (proj.get('name'), subj.get('name'), grd_name, card_name) if x),
                'frozen': bool(grp.get('frozen')),
                'scans_purged': bool(proj.get('scans_purged')),
                'anonymous': anonymous,
                'candidate_length': tpl.get('candidate_length', 8),
                'unpaired_count': unpaired_count,
                'admitted_exception_count': admitted_exc_count,
                'pending_count': pending_total,
                'admitted_count': len(g_subs),
            })

        group_options.sort(key=lambda g: (-g['pending_count'], g['project_name'], g['subject_name'], g['name']))
        project_options = sorted(project_options_map.values(), key=lambda p: p['name'], reverse=True)

        # Determine target groups to collect items from
        target_gids = [
            g['id'] for g in group_options
            if (not effective_project_id or g['project_id'] == effective_project_id)
            and (not effective_group_id or g['id'] == effective_group_id)
        ]

        student_idx_by_number = {}
        for stu in all_students:
            for num in all_numbers(stu):
                if num in student_idx_by_number and (student_idx_by_number[num] is None or student_idx_by_number[num]['id'] != stu['id']):
                    student_idx_by_number[num] = None
                else:
                    student_idx_by_number[num] = stu

        items: list[dict] = []
        for gid in target_gids:
            grp = all_groups[gid]
            subj = subjects.get(grp.get('subject_id')) or {}
            proj = projects.get(subj.get('project_id')) or {}
            tpl = templates.get(grp.get('template_id')) or {}
            anonymous = not uses_candidate_number(tpl) if tpl else False
            card_name = f"{subj.get('name') or ''}题卡" if (grp.get('is_default') or grp.get('name') == 'Default') else (grp.get('name') or '题卡')
            scope_title = ' / '.join(x for x in (proj.get('name'), subj.get('name'), card_name) if x)

            g_subs = subs_by_group.get(gid, [])
            occupied_by_sid = {
                s['student_id']: s for s in g_subs
                if s.get('student_id') and (s.get('pages') or s.get('status') == 'absent')
            }
            other_group_by_sid: dict[str, tuple[dict, dict]] = {}
            if grp.get('subject_id'):
                for ogid, ogrp in all_groups.items():
                    if ogid != gid and ogrp.get('subject_id') == grp.get('subject_id'):
                        for osub in subs_by_group.get(ogid, []):
                            if osub.get('student_id') and (osub.get('pages') or osub.get('status') == 'absent'):
                                other_group_by_sid[osub['student_id']] = (osub, ogrp)

            # 1) Unpaired sheets
            if view in ('pending', 'all') or focused_key:
                for (bid, seq), sheet_pages in sorted(unpaired_sheets_by_group.get(gid, {}).items()):
                    s_key = _unpaired_key(bid, seq)
                    if view == 'admitted' and s_key != focused_key:
                        continue
                    ordered_pages = sorted(sheet_pages, key=lambda x: 0 if x.get('side') == 'front' else 1)
                    front = next((p for p in ordered_pages if p.get('side') == 'front'), ordered_pages[0])
                    sheet_excs = [e for p in ordered_pages for e in open_excs_by_page.get(p['id'], [])]
                    diags, occ_info = _diagnose_sheet(
                        ordered_pages, sheet_excs, tpl, anonymous,
                        student_idx_by_number, occupied_by_sid, other_group_by_sid,
                    )
                    raw_cand = str(front.get('candidate_number') or '').strip()
                    matched_stu = student_idx_by_number.get(raw_cand) if raw_cand and '?' not in raw_cand else None
                    stu_name = (matched_stu or {}).get('name') or ''
                    cls_name = (matched_stu or {}).get('class_name') or ''
                    primary_issue = diags[0]['message'] if diags else '待核对配对入库'
                    if (matched_stu and occ_info is None and all(p.get('status') == 'recognized' for p in ordered_pages)
                            and not any(d['level'] == 'error' for d in diags)):
                        primary_issue = f"考号已匹配 {stu_name}，请核对客观题后入库"

                    if any(p.get('status') == 'received' for p in ordered_pages):
                        stage_label, stage_color = '云端识读中', 'processing'
                    elif not raw_cand or set(raw_cand) <= {'?'}:
                        stage_label, stage_color = '未涂考号', 'red'
                    elif '?' in raw_cand or not valid_scan_number(raw_cand, tpl):
                        stage_label, stage_color = '考号缺位', 'red'
                    elif raw_cand not in student_idx_by_number:
                        stage_label, stage_color = '考号未匹配', 'volcano'
                    elif occ_info is not None:
                        stage_label, stage_color = '考号占用/疑似易名', 'orange'
                    elif any(p.get('dual_recognition') == 'mismatch' for p in ordered_pages):
                        stage_label, stage_color = '双端识读差异', 'orange'
                    elif any((p.get('scanner_quality') or {}).get('issues') for p in ordered_pages):
                        stage_label, stage_color = '图像质检待查', 'volcano'
                    else:
                        stage_label, stage_color = '未入库待配对', 'blue'

                    haystack = f"{s_key} {bid} {raw_cand} {stu_name} {cls_name} {scope_title} {primary_issue}".lower()
                    if term and s_key != focused_key and term not in haystack:
                        continue
                    items.append({
                        'sheet_key': s_key,
                        'kind': 'unpaired',
                        'project_id': proj.get('id'),
                        'group_id': gid,
                        'scope_title': scope_title,
                        'subject_name': subj.get('name') or '',
                        'card_name': card_name,
                        'batch_id': bid,
                        'sequence': seq,
                        'candidate_number': raw_cand,
                        'student_name': stu_name,
                        'class_name': cls_name,
                        'stage_group': 'blocked',
                        'stage_label': stage_label,
                        'stage_color': stage_color,
                        'has_conflict': occ_info is not None,
                        'page_count': len(ordered_pages),
                        'expected_sides': int(tpl.get('sides') or 1),
                        'primary_issue': primary_issue,
                        'issue_count': len(diags),
                        'frozen': bool(grp.get('frozen')),
                    })

            # 2) Admitted submissions (with open exceptions/identity_review in 'pending', or all in 'admitted'/'all')
            mark_stats = None
            for sub in g_subs:
                s_key = _sub_key(sub['id'])
                sub_excs = open_excs_by_sub.get(sub['id'], [])
                is_identity_hold = sub.get('status') == 'identity_review' or bool(sub.get('identity_review')) or (not anonymous and not sub.get('student_id'))
                has_open_exc = len(sub_excs) > 0 or is_identity_hold
                if view == 'pending' and not has_open_exc and s_key != focused_key:
                    continue
                sub_sid = sub.get('student_id') or ''
                snap = sub.get('student_snapshot') or (students_by_id.get(sub_sid) if sub_sid else None) or {}
                cand = str(sub.get('candidate_number') or '')
                sname = snap.get('name') or sub.get('student_name') or ''
                cname = snap.get('class_name') or ''
                reassigned = bool(sub.get('candidate_history'))
                hold_reasons = list((sub.get('identity_review') or {}).get('reasons') or sub.get('anomaly_reasons') or [])
                exc_reasons = [str(e.get('reason') or '') for e in sub_excs if e.get('reason')]
                issue_text = '；'.join(dict.fromkeys([*exc_reasons, *hold_reasons]))
                if not has_open_exc:
                    stage_label, stage_color = ('已入库·曾改绑', 'cyan') if reassigned else ('已入库', 'green')
                elif not anonymous and not sub_sid:
                    if not cand or set(cand) <= {'?'}:
                        stage_label, stage_color = '未涂考号', 'red'
                    elif '?' in cand or not valid_scan_number(cand, tpl):
                        stage_label, stage_color = '考号缺位', 'red'
                    else:
                        stage_label, stage_color = '考号未匹配', 'volcano'
                elif '科目标签' in issue_text:
                    stage_label, stage_color = '缺少选科标签', 'orange'
                elif '多份题卡' in issue_text or '重复' in issue_text:
                    stage_label, stage_color = '同科重号', 'orange'
                else:
                    stage_label, stage_color = '已入库·异常待查', 'orange'
                haystack = f"{s_key} {sub['id']} {cand} {sname} {cname} {scope_title} {issue_text}".lower()
                if term and s_key != focused_key and term not in haystack:
                    continue
                if mark_stats is None:
                    mark_stats = submission_mark_stats(db, g_subs)
                m_cnt = mark_stats.get(sub['id'], 0)
                items.append({
                    'sheet_key': s_key,
                    'kind': 'submission',
                    'submission_id': sub['id'],
                    'project_id': proj.get('id'),
                    'group_id': gid,
                    'scope_title': scope_title,
                    'subject_name': subj.get('name') or '',
                    'card_name': card_name,
                    'candidate_number': cand,
                    'student_name': sname,
                    'class_name': cname,
                    'unmatched_student': bool(not anonymous and not sub_sid),
                    'status': sub.get('status') or 'ready',
                    'stage_group': 'blocked' if has_open_exc else 'uploaded',
                    'stage_label': stage_label,
                    'stage_color': stage_color,
                    'has_conflict': False,
                    'page_count': len(sub.get('pages') or []),
                    'expected_sides': int(tpl.get('sides') or 1),
                    'primary_issue': issue_text or (f'已评 {m_cnt} 题次' if m_cnt > 0 else '正常入库（支持核查原图或纠正易名登记）'),
                    'issue_count': len(sub_excs) or len(hold_reasons),
                    'has_marks': m_cnt > 0,
                    'mark_count': m_cnt,
                    'frozen': bool(grp.get('frozen')),
                })

        # Sort: focused first -> blocked unpaired -> admitted with exception -> admitted by candidate_number
        def _item_rank(row: dict):
            is_focus = 0 if (focused_key and row['sheet_key'] == focused_key) else 1
            stage_ord = 0 if (row['kind'] == 'unpaired') else (1 if row['stage_group'] == 'blocked' else 2)
            return (is_focus, stage_ord, row.get('subject_name') or '', row.get('candidate_number') or 'zzzzzz')

        items.sort(key=_item_rank)
        total_matching = len(items)
        return {
            'projects': project_options,
            'groups': group_options,
            'selected_project_id': effective_project_id,
            'selected_group_id': effective_group_id,
            'focused_key': focused_key,
            'total': total_matching,
            'items': items[:limit],
        }


@router.get('/sheet')
def get_workbench_sheet(sheet_key: str, current=Depends(admin)):
    kind, ref_id, seq = _parse_sheet_key(sheet_key)
    with connect() as db:
        db.execute('BEGIN')
        classes = {c['id']: c for c in objects(db, 'classes')}
        grades = {g['id']: g for g in objects(db, 'grades')}
        all_students = []
        students_by_id = {}
        for s in objects(db, 'students'):
            cls = classes.get(s.get('class_id')) or {}
            grd = grades.get(cls.get('grade_id') or s.get('grade_id')) or {}
            enriched = {
                **s,
                'class_name': cls.get('name') or s.get('class_name') or '',
                'grade_name': grd.get('name') or s.get('grade_name') or '',
            }
            all_students.append(enriched)
            students_by_id[s['id']] = enriched

        if kind == 'unpaired':
            batch = require(db, ref_id, 'scan-batches')
            group = require(db, batch['group_id'], 'groups')
            template = require(db, group.get('template_id') or batch['template_id'], 'templates')
            raw_pages = [
                p for p in _pending_batch_pages(db, batch)
                if int(p.get('sequence') or 1) == seq
            ]
            if not raw_pages:
                raise HTTPException(404, '该待处理题卡已完成入库或已排除，请刷新队列')
            pages = sorted(raw_pages, key=lambda p: 0 if p.get('side') == 'front' else 1)
            submission = None
            open_excs = [
                e for p in pages
                for e in find(db, 'exceptions', page_id=p['id'], status='open')
                if e.get('kind') != 'excellent'
            ]
        else:
            submission = require(db, ref_id, 'submissions')
            group = require(db, submission['group_id'], 'groups')
            template = require(db, submission.get('template_id') or group.get('template_id'), 'templates')
            pages = [p for pid in (submission.get('pages') or []) if (p := get(db, pid, 'pages'))]
            batch = get(db, (pages[0].get('batch_id') if pages else None), 'scan-batches')
            open_excs = [
                e for e in find(db, 'exceptions', submission_id=submission['id'], status='open')
                if e.get('kind') != 'excellent'
            ]
            for p in pages:
                for e in find(db, 'exceptions', page_id=p['id'], status='open'):
                    if e.get('kind') != 'excellent':
                        open_excs.append(e)
            for t in find(db, 'tasks', submission_id=submission['id']):
                for e in find(db, 'exceptions', task_id=t['id'], status='open'):
                    if e.get('kind') != 'excellent':
                        open_excs.append(e)

        subject = get(db, group.get('subject_id'), 'subjects') or {}
        project = get(db, subject.get('project_id'), 'projects') or {}
        anonymous = not uses_candidate_number(template)
        attendance = uses_absence_mark(template)
        questions = template.get('questions') or []

        roster_raw = group_students(db, group) or []
        roster_ids = {s['id'] for s in roster_raw}
        roster_students = [students_by_id.get(s['id'], s) for s in roster_raw]

        g_subs = find(db, 'submissions', group_id=group['id'])
        mark_stats = submission_mark_stats(db, g_subs)
        occupied_by_sid = {
            s['student_id']: s for s in g_subs
            if s.get('student_id') and (s.get('pages') or s.get('status') == 'absent')
        }
        other_group_by_sid: dict[str, tuple[dict, dict]] = {}
        if group.get('subject_id'):
            for ogrp in find(db, 'groups', subject_id=group['subject_id']):
                if ogrp['id'] != group['id']:
                    for osub in find(db, 'submissions', group_id=ogrp['id']):
                        if osub.get('student_id') and (osub.get('pages') or osub.get('status') == 'absent'):
                            other_group_by_sid[osub['student_id']] = (osub, ogrp)

        student_idx = scanner_student_index(db, group)
        diags, occ_info = _diagnose_sheet(
            pages,
            open_excs,
            template,
            anonymous,
            student_idx,
            occupied_by_sid,
            other_group_by_sid,
            self_submission_id=submission['id'] if submission else None,
        )

        occupying_submission = None
        if occ_info is not None:
            occ_scope, occ_sub, occ_grp = occ_info
            occ_marks = mark_stats if occ_scope == 'same_group' else submission_mark_stats(db, [occ_sub])
            occupying_submission = {
                'scope': occ_scope,
                **_occupying_view(db, occ_sub, occ_grp or group, occ_marks),
            }

        front = next((p for p in pages if p.get('side') == 'front'), pages[0] if pages else None)
        current_cand = (submission.get('candidate_number') if submission else (front or {}).get('candidate_number')) or ''
        bound_student = None
        if submission and submission.get('student_id'):
            stu = students_by_id.get(submission['student_id']) or (submission.get('student_snapshot') or {})
            bound_student = {
                'id': submission['student_id'],
                'name': stu.get('name') or submission.get('student_name') or '',
                'candidate_number': submission.get('candidate_number') or stu.get('candidate_number') or '',
                'class_name': stu.get('class_name') or '',
                'grade_name': stu.get('grade_name') or '',
                'in_roster': submission['student_id'] in roster_ids if roster_ids else True,
            }
        elif not anonymous and current_cand and '?' not in current_cand and student_idx.get(current_cand):
            stu = students_by_id.get(student_idx[current_cand]['id'], student_idx[current_cand])
            bound_student = {
                'id': stu['id'],
                'name': stu.get('name') or '',
                'candidate_number': current_cand,
                'class_name': stu.get('class_name') or '',
                'grade_name': stu.get('grade_name') or '',
                'in_roster': stu['id'] in roster_ids if roster_ids else True,
            }

        suggestions = []
        if not anonymous and (not submission or not submission.get('student_id')):
            suggestions = _candidate_similarity_suggestions(
                current_cand,
                template.get('candidate_length'),
                roster_students,
                all_students,
                occupied_by_sid,
                {sid: grp_obj.get('name') or '' for sid, (_, grp_obj) in other_group_by_sid.items()},
            )

        sel_issue = None
        if bound_student and not anonymous:
            from .scan_identity import subject_selection_issue
            stu_obj = get(db, bound_student['id'], 'students')
            if stu_obj:
                sel_issue = subject_selection_issue(db, group, stu_obj)

        overrides = (submission or {}).get('objective_overrides') or {}
        page_views = [_build_page_view(p, questions, overrides) for p in pages]
        objective_questions = [
            {
                'id': q['id'],
                'number': q.get('number'),
                'type': q.get('type'),
                'options': q.get('options', 4),
                'points': q.get('points', 0),
                'answer': q.get('answer') or [],
                'pages': sorted({int(r.get('page', 1)) for r in (q.get('regions') or [])}),
            }
            for q in questions if q.get('type') != 'subjective'
        ]

        sub_marks = mark_stats.get(submission['id'], 0) if submission else 0
        card_name = f"{subject.get('name') or ''}题卡" if (group.get('is_default') or group.get('name') == 'Default') else (group.get('name') or '题卡')
        unscanned_count = sum(1 for s in roster_raw if s['id'] not in occupied_by_sid)

        return {
            'sheet_key': sheet_key,
            'kind': kind,
            'batch_id': (batch or {}).get('id'),
            'sequence': seq if kind == 'unpaired' else ((front or {}).get('sequence') or 1),
            'submission_id': submission['id'] if submission else None,
            'status': submission.get('status') if submission else (batch or {}).get('status'),
            'context': {
                'project_id': project.get('id'),
                'project_name': project.get('name') or '',
                'subject_id': subject.get('id'),
                'subject_name': subject.get('name') or '',
                'group_id': group['id'],
                'card_name': card_name,
                'frozen': bool(group.get('frozen')),
                'scans_purged': bool(project.get('scans_purged')),
                'anonymous': anonymous,
                'attendance': attendance,
                'candidate_length': template.get('candidate_length', 8),
                'expected_sides': int(template.get('sides') or 1),
                'roster_expected_count': len(roster_raw),
                'roster_admitted_count': len(occupied_by_sid),
                'roster_unscanned_count': unscanned_count,
            },
            'candidate_number': current_cand,
            'absent_mark': (submission.get('status') == 'absent') if submission else bool((front or {}).get('absent_mark')),
            'unmatched_student': bool(submission and not anonymous and not submission.get('student_id')),
            'identity_review': (submission or {}).get('identity_review'),
            'anomaly_reasons': (submission or {}).get('anomaly_reasons') or list(((submission or {}).get('identity_review') or {}).get('reasons') or []),
            'subject_selection_issue': sel_issue,
            'subject_selection_waived': bool((submission or {}).get('subject_selection_waived')),
            'bound_student': bound_student,
            'mark_count': sub_marks,
            'has_marks': sub_marks > 0,
            'candidate_history': (submission or {}).get('candidate_history') or [],
            'diagnostics': diags,
            'occupying_submission': occupying_submission,
            'candidate_suggestions': suggestions,
            'exceptions': open_excs,
            'pages': page_views,
            'objective_questions': objective_questions,
            'osd_geometry': __import__('server.osd', fromlist=['build_osd_geometry']).build_osd_geometry(template),
        }


@router.get('/groups/{group_id}/students')
def search_workbench_students(
    group_id: str,
    q: str = '',
    filter_mode: Literal['all', 'unscanned', 'admitted'] = 'all',
    limit: int = Query(default=80, ge=1, le=300),
    current=Depends(admin),
):
    term = (q or '').strip().lower()
    with connect() as db:
        db.execute('BEGIN')
        group = require(db, group_id, 'groups')
        classes = {c['id']: c for c in objects(db, 'classes')}
        grades = {g['id']: g for g in objects(db, 'grades')}

        roster_raw = group_students(db, group) or []
        roster_ids = {s['id'] for s in roster_raw}

        g_subs = [s for s in find(db, 'submissions', group_id=group['id']) if s.get('pages') or s.get('status') == 'absent']
        mark_stats = submission_mark_stats(db, g_subs)
        sub_by_sid = {s['student_id']: s for s in g_subs if s.get('student_id')}

        other_by_sid: dict[str, tuple[dict, str]] = {}
        if group.get('subject_id'):
            for ogrp in find(db, 'groups', subject_id=group['subject_id']):
                if ogrp['id'] != group['id']:
                    oname = ogrp.get('name') or '同科其他题卡'
                    for osub in find(db, 'submissions', group_id=ogrp['id']):
                        if osub.get('student_id') and (osub.get('pages') or osub.get('status') == 'absent'):
                            other_by_sid[osub['student_id']] = (osub, oname)

        all_students = objects(db, 'students')
        rows = []
        for s in all_students:
            sid = s['id']
            in_roster = sid in roster_ids
            # When no search query is entered, default to showing current group's roster (or all if roster isn't configured)
            if not term and roster_ids and not in_roster:
                continue
            occ = 'other_group' if sid in other_by_sid else ('same_group' if sid in sub_by_sid else 'none')
            if filter_mode == 'unscanned' and occ != 'none':
                continue
            if filter_mode == 'admitted' and occ == 'none':
                continue
            cls = classes.get(s.get('class_id')) or {}
            grd = grades.get(cls.get('grade_id') or s.get('grade_id')) or {}
            cname = cls.get('name') or s.get('class_name') or ''
            gname = grd.get('name') or s.get('grade_name') or ''
            cand = str(s.get('candidate_number') or '')
            extras = [str(x) for x in (s.get('extra_candidate_numbers') or [])]
            sname = str(s.get('name') or '')
            if term:
                hay = f"{sname} {cand} {' '.join(extras)} {cname} {gname}".lower()
                if term not in hay:
                    continue
            occ_sub = sub_by_sid.get(sid)
            rows.append({
                'id': sid,
                'name': sname,
                'candidate_number': cand,
                'extra_candidate_numbers': extras,
                'class_name': cname,
                'grade_name': gname,
                'in_roster': in_roster,
                'occupancy': occ,
                'submission_id': occ_sub['id'] if occ_sub else (other_by_sid[sid][0]['id'] if sid in other_by_sid else None),
                'other_group_name': other_by_sid[sid][1] if sid in other_by_sid else '',
                'has_marks': (mark_stats.get(occ_sub['id'], 0) > 0) if occ_sub else False,
                'mark_count': mark_stats.get(occ_sub['id'], 0) if occ_sub else 0,
            })

        rows.sort(key=lambda r: (0 if r['in_roster'] else 1, 0 if r['occupancy'] == 'none' else 1, r['class_name'], r['candidate_number']))
        return {
            'roster_configured': bool(roster_ids),
            'roster_expected_count': len(roster_ids),
            'roster_admitted_count': sum(1 for sid in roster_ids if sid in sub_by_sid),
            'roster_unscanned_count': sum(1 for sid in roster_ids if sid not in sub_by_sid and sid not in other_by_sid),
            'total': len(rows),
            'items': rows[:limit],
        }


@router.get('/groups/{group_id}/check-candidate')
def check_workbench_candidate(
    group_id: str,
    candidate_number: str,
    exclude_submission_id: str = '',
    current=Depends(admin),
):
    cand = (candidate_number or '').strip()
    with connect() as db:
        db.execute('BEGIN')
        group = require(db, group_id, 'groups')
        template = require(db, group.get('template_id'), 'templates')
        cand_len = template.get('candidate_length', 8)
        if not valid_scan_number(cand, template):
            return {
                'valid': False,
                'status': 'invalid_format',
                'message': f'请输入 {cand_len} 位纯数字准考证号',
                'student': None,
                'occupying_submission': None,
            }
        idx = scanner_student_index(db, group)
        if cand not in idx:
            return {
                'valid': False,
                'status': 'not_found',
                'message': f'准考证号 {cand} 未在全校学生库中匹配到',
                'student': None,
                'occupying_submission': None,
            }
        if idx[cand] is None:
            return {
                'valid': False,
                'status': 'ambiguous',
                'message': f'准考证号 {cand} 对应多名学生档案，请先核查人员档案',
                'student': None,
                'occupying_submission': None,
            }
        stu = student_view(db, idx[cand])
        roster_ids = {s['id'] for s in (group_students(db, group) or [])}
        in_roster = (stu['id'] in roster_ids) if roster_ids else True
        from .scan_identity import subject_selection_issue
        sel_issue = subject_selection_issue(db, group, idx[cand])
        student_payload = {
            'id': stu['id'],
            'name': stu.get('name') or '',
            'candidate_number': stu.get('candidate_number') or cand,
            'class_name': stu.get('class_name') or '',
            'grade_name': stu.get('grade_name') or '',
            'in_roster': in_roster,
            'subject_selection_issue': sel_issue,
        }

        subject_id = group.get('subject_id')
        subject_groups = find(db, 'groups', subject_id=subject_id) if subject_id else [group]
        for sgrp in subject_groups:
            for osub in find(db, 'submissions', group_id=sgrp['id']):
                if osub['id'] == exclude_submission_id:
                    continue
                if not (osub.get('pages') or osub.get('status') == 'absent'):
                    continue
                if osub.get('student_id') == stu['id'] or (cand and osub.get('candidate_number') == cand):
                    scope = 'same_group' if sgrp['id'] == group['id'] else 'other_group'
                    m_stats = submission_mark_stats(db, [osub])
                    return {
                        'valid': True,
                        'status': 'occupied',
                        'message': (
                            f"考生「{stu.get('name')}（{cand}）」已有入库答卷，请核对占用卷原图（支持一键易名改绑或重扫覆盖）"
                            if scope == 'same_group'
                            else f"考生「{stu.get('name')}（{cand}）」在本科目另一题卡「{sgrp.get('name')}」已有入库答卷"
                        ),
                        'student': student_payload,
                        'occupying_submission': {
                            'scope': scope,
                            **_occupying_view(db, osub, sgrp, m_stats),
                        },
                    }

        return {
            'valid': True,
            'status': 'available',
            'message': (
                f"已匹配：{stu.get('name')}（{stu.get('class_name') or '未分班'}）· 注意：{sel_issue}"
                if sel_issue
                else f"已匹配：{stu.get('name')}（{stu.get('class_name') or '未分班'}）· 当前未入库，可直接绑定"
            ),
            'student': student_payload,
            'occupying_submission': None,
        }


def _reassign_submission_in_tx(
    db,
    submission: dict,
    group: dict,
    template: dict,
    new_candidate: str,
    note: str,
    actor_id: str,
) -> dict:
    """Use the same whole-paper transfer as the quick correction entry point."""
    if group.get('frozen'):
        raise HTTPException(409, RESULTS_REVIEW_GUIDE)
    from .corrections import reassign_submission_candidate
    reassign_submission_candidate(db, submission['id'], {
        'candidate_number': new_candidate, 'reason': note,
        'expected_student_id': submission.get('student_id') or '',
        'expected_candidate_number': submission.get('candidate_number') or '',
    }, {'id': actor_id, 'role': 'admin'})
    return require(db, submission['id'], 'submissions')


def _validate_and_apply_page_selections(page: dict, raw_selections: dict, template: dict, anonymous: bool):
    if page.get('status') == 'received' and raw_selections:
        raise HTTPException(409, '该页面正在后台识读，请读取完成后再核对客观题')
    side_num = 1 if page.get('side') == 'front' else 2
    by_id = {
        q['id']: q for q in (template.get('questions') or [])
        if q.get('type') != 'subjective' and any(int(r.get('page', 1)) == side_num for r in (q.get('regions') or []))
    }
    if not isinstance(raw_selections, dict):
        raise HTTPException(422, '客观题选项数据格式无效')
    cleaned = {}
    for qid, answers in raw_selections.items():
        if qid not in by_id:
            continue
        letters = (ascii_uppercase if anonymous or template.get('statistics_mode') else 'ABCDEFG')[:by_id[qid].get('options', 4)]
        if not isinstance(answers, list) or any(not isinstance(v, str) or len(v) != 1 or v not in letters for v in answers):
            raise HTTPException(422, f'第 {by_id[qid].get("number")} 题选项超出允许范围')
        cleaned[qid] = sorted(set(answers))
    page['selections'] = {**(page.get('selections') or {}), **cleaned}
    return cleaned


@router.post('/unpaired/save')
def save_and_admit_unpaired_sheet(body: dict, current=Depends(admin)):
    note = operation_note(body, limit=500) or '网页端异常处理工作台核对入库'
    batch_id = str(body.get('batch_id') or '').strip()
    try:
        seq = int(body.get('sequence') or 1)
    except (TypeError, ValueError):
        raise HTTPException(422, '纸张序号无效')
    if not batch_id or seq < 1:
        raise HTTPException(422, '缺少批次或纸张序号')

    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        batch = require(db, batch_id, 'scan-batches')
        group = require(db, batch['group_id'], 'groups')
        writable(db, 'scan-batches', batch)
        if group.get('frozen'):
            raise HTTPException(409, RESULTS_REVIEW_GUIDE)
        template = require(db, group.get('template_id') or batch['template_id'], 'templates')
        anonymous = not uses_candidate_number(template)
        attendance = uses_absence_mark(template)
        sides_expected = int(template.get('sides') or 1)

        sheet_pages = [
            p for p in _pending_batch_pages(db, batch)
            if int(p.get('sequence') or 1) == seq
        ]
        if not sheet_pages:
            raise HTTPException(404, '该待处理题卡已入库或已被排除，请刷新列表')
        for side in ('front', 'back'):
            if sum(p.get('side') == side for p in sheet_pages) > 1:
                raise HTTPException(409, '同一纸张存在重复面，请先核对并排除重复扫描页')

        front = next((p for p in sheet_pages if p.get('side') == 'front'), None)
        back = next((p for p in sheet_pages if p.get('side') == 'back'), None)

        # 1) Optional atomic reassignment of an occupying submission ("易名登记" one-click fix!)
        reassigned_info = None
        reassign_req = body.get('reassign_occupying')
        if reassign_req is not None:
            if anonymous or not isinstance(reassign_req, dict):
                raise HTTPException(422, '占用答卷改绑参数无效')
            occ_sub_id = str(reassign_req.get('submission_id') or '').strip()
            occ_new_cand = str(reassign_req.get('new_candidate_number') or '').strip()
            if not occ_sub_id or not occ_new_cand:
                raise HTTPException(422, '请填写占用答卷归属考生的正确准考证号')
            occ_sub = require(db, occ_sub_id, 'submissions')
            occ_group = require(db, occ_sub['group_id'], 'groups')
            if occ_group.get('frozen'):
                raise HTTPException(409, '占用答卷所在题卡成绩已发布锁定，无法直接改绑')
            occ_tpl = require(db, occ_sub.get('template_id') or occ_group.get('template_id'), 'templates')
            occ_reason = str(reassign_req.get('reason') or note).strip()[:500] or '纠正易名登记，释放被占准考证号'
            updated_occ = _reassign_submission_in_tx(db, occ_sub, occ_group, occ_tpl, occ_new_cand, occ_reason, current['id'])
            reassigned_info = {
                'submission_id': updated_occ['id'],
                'new_candidate_number': occ_new_cand,
                'new_student_name': (updated_occ.get('student_snapshot') or {}).get('name') or updated_occ.get('student_name') or '',
            }

        # 2) Update front candidate_number, absent_mark, and per-page objective selections
        page_selections_map = body.get('page_selections') if isinstance(body.get('page_selections'), dict) else {}
        if any(p.get('status') == 'received' and page_selections_map.get(p['id']) for p in sheet_pages):
            raise HTTPException(409, '该页面正在后台识读，请读取完成后再核对客观题')
        if front is not None and not anonymous and 'candidate_number' in body:
            cand = str(body.get('candidate_number') or '').strip()
            if not valid_scan_number(cand, template):
                raise HTTPException(422, f'请填写 {template.get("candidate_length", 8)} 位纯数字准考证号')
            resolve_scanned_students(db, group, [cand], missing_status=422)
            front['candidate_number'] = cand
            front['candidate_number_corrected'] = True
        if front is not None and attendance and 'absent_mark' in body:
            if type(body['absent_mark']) is not bool:
                raise HTTPException(422, '缺考标记须为布尔值')
            front['absent_mark'] = body['absent_mark']
            front['absent_mark_corrected'] = True

        now_ts = time.time()
        for p in sheet_pages:
            if p['id'] in page_selections_map:
                _validate_and_apply_page_selections(p, page_selections_map[p['id']], template, anonymous)
            if p.get('dual_recognition') == 'mismatch':
                p['dual_recognition'] = 'reviewed'
            p.pop('external_mark_review', None)
            p.pop('exception_reason', None)
            if p.get('status') in ('needs_review', 'quarantined'):
                p['status'] = 'recognized'
            p['correction_reason'] = note
            from .anomalies import check_candidate
            check_candidate(db, p, current['id'], identity=False)
            put(db, 'pages', p, current['id'])
            for exc in find(db, 'exceptions', page_id=p['id'], status='open'):
                if exc.get('kind') != 'excellent':
                    exc.update(status='resolved', resolution=note, resolved_at=now_ts)
                    put(db, 'exceptions', exc, current['id'])

        # Unfreeze batch if no other open exceptions remain
        if batch.get('status') == 'frozen':
            rem_excs = [e for e in find(db, 'exceptions', batch_id=batch['id'], status='open') if e.get('kind') != 'excellent']
            if not rem_excs:
                batch['status'] = 'front'
                put(db, 'scan-batches', batch, current['id'])

        # 3) Attempt to pair & admit this sheet right inside the transaction!
        if not front or (sides_expected == 2 and not back):
            return {
                'saved': True,
                'admitted': False,
                'admit_error': '双面题卡缺少另一面图像，已保存当前面修正，请补齐或排除后重扫',
                'reassigned_occupying': reassigned_info,
            }
        if any(p.get('status') != 'recognized' for p in sheet_pages):
            return {
                'saved': True,
                'admitted': False,
                'admit_error': '页面仍在后台识读中，请稍后重试配对入库',
                'reassigned_occupying': reassigned_info,
            }

        ordered_ids = [front['id']] + ([back['id']] if sides_expected == 2 and back else [])
        if anonymous:
            from .statistics_projects import confirm
            confirm(db, batch, template, [[front] + ([back] if sides_expected == 2 and back else [])], current['id'])
            rem_unlinked = [
                p for p in find(db, 'pages', batch_id=batch['id'])
                if not p.get('excluded') and not p.get('superseded')
                and not any(p['id'] in r.get('pages', []) for r in find(db, 'statistics-responses', batch_id=batch['id']))
            ]
            if not rem_unlinked:
                batch['status'] = 'paired'
                put(db, 'scan-batches', batch, current['id'])
            return {'saved': True, 'admitted': True, 'submission_id': None, 'reassigned_occupying': reassigned_info}

        final_cand = str(front.get('candidate_number') or '').strip()
        if not valid_scan_number(final_cand, template):
            return {
                'saved': True,
                'admitted': False,
                'admit_error': f'准考证号尚未补录完整（需 {template.get("candidate_length", 8)} 位数字），请填写后再入库',
                'reassigned_occupying': reassigned_info,
            }
        student = resolve_scanned_students(db, group, [final_cand], missing_status=422)[final_cand]
        waive_subject = body.get('waive_subject_selection') is True
        from .scan_identity import subject_selection_issue, check_page as check_identity_page
        if not waive_subject and (issue := subject_selection_issue(db, group, student)):
            check_identity_page(db, front, current['id'])
            return {'saved': True, 'admitted': False, 'admit_error': issue,
                    'reassigned_occupying': reassigned_info}
        from .subject_submissions import submitted_students
        if submitted_students(db, group, {student['id']}, include_current=False):
            check_identity_page(db, front, current['id'])
            return {'saved': True, 'admitted': False,
                    'admit_error': '本科目其他题卡已有该考生答卷，两份题卡均已暂停，请核对实际作答人',
                    'reassigned_occupying': reassigned_info}

        existing_sub = next(
            (s for s in find(db, 'submissions', group_id=group['id'])
             if (s.get('student_id') == student['id'] or s.get('candidate_number') == final_cand)
             and (s.get('pages') or s.get('status') == 'absent')),
            None,
        )
        overwrite_existing = bool(body.get('overwrite_existing') is True)
        confirm_invalidate_marks = bool(body.get('confirm_invalidate_marks') is True)
        if existing_sub and not overwrite_existing:
            check_identity_page(db, front, current['id'])
            return {'saved': True, 'admitted': False,
                    'admit_error': '重复考号的两份题卡均已暂停，请核对占用卷并将题卡连同评分改绑给实际作答人',
                    'reassigned_occupying': reassigned_info}

        enroll_students_in_group(db, group, [student], current['id'])
        from .student_history import snapshot as history_snapshot
        student_snap = history_snapshot(db, student)
        is_absent = attendance and bool(front.get('absent_mark'))

        if existing_sub:
            m_count = submission_mark_stats(db, [existing_sub]).get(existing_sub['id'], 0)
            if m_count > 0 and not confirm_invalidate_marks:
                raise HTTPException(409, f'被覆盖的旧答卷已有 {m_count} 条教师主观题评分，请勾选确认作废旧评分后再执行覆盖')
            old_sub = dict(existing_sub)
            old_tpl = get(db, old_sub.get('template_id'), 'templates') or template
            all_qids = {q['id'] for q in (old_tpl.get('questions') or [])} | {q['id'] for q in (template.get('questions') or [])}
            invalidate(db, old_sub, all_qids, current['id'])
            if old_sub.get('template_id') != template['id']:
                db.execute('DELETE FROM review_allocations WHERE submission_id=?', (old_sub['id'],))
            old_pages = list(old_sub.get('pages') or [])
            for old_pid in old_pages:
                if old_pid not in ordered_ids:
                    old_p = get(db, old_pid, 'pages')
                    if old_p:
                        old_p.pop('linked_submission_id', None)
                        old_p.update(superseded=True, superseded_at=now_ts, superseded_by_batch_id=batch['id'])
                        put(db, 'pages', old_p, current['id'])
            old_sub.pop('objective_overrides', None)
            old_sub.pop('region_overrides', None)
            old_sub.pop('attendance_reason', None)
            old_sub.setdefault('page_history', []).append({
                'action': 'workbench_overwrite',
                'old_template_id': old_sub.get('template_id'),
                'new_template_id': template['id'],
                'old_pages': old_pages,
                'new_pages': ordered_ids,
                'invalidated_marks': m_count,
                'reason': note,
                'actor': current['id'],
                'at': now_ts,
            })
            from .room_tags import from_pages
            room_tags = from_pages(db, ordered_ids) or batch.get('room_tags', [])
            old_sub.update({
                'template_id': template['id'],
                'student_id': student['id'],
                'student_name': student.get('name') or '',
                'student_snapshot': student_snap,
                'room_tags': room_tags,
                'grade_id': batch.get('grade_id'),
                'candidate_number': final_cand,
                'pages': ordered_ids,
                'status': 'absent' if is_absent else 'ready',
                'attendance_source': 'scan_mark' if is_absent else 'scan',
                'overwritten_at': now_ts,
                'overwritten_by': current['id'],
            })
            admitted_sub = put(db, 'submissions', old_sub, current['id'])
        else:
            admitted_sub = put(
                db,
                'submissions',
                {
                    'group_id': batch['group_id'],
                    'template_id': template['id'],
                    'student_id': student['id'],
                    'student_name': student.get('name') or '',
                    'student_snapshot': student_snap,
                    'room_tags': batch.get('room_tags', []),
                    'grade_id': batch.get('grade_id'),
                    'candidate_number': final_cand,
                    'pages': ordered_ids,
                    'status': 'absent' if is_absent else 'ready',
                    'attendance_source': 'scan_mark' if is_absent else 'scan',
                    **({'subject_selection_waived': True, 'subject_selection_waived_by': current['id'], 'subject_selection_waived_at': now_ts, 'subject_selection_waived_reason': note} if waive_subject else {}),
                },
                current['id'],
            )

        for p in sheet_pages:
            p['linked_submission_id'] = admitted_sub['id']
            put(db, 'pages', p, current['id'])

        admitted_sub = sync_answer_slices(db, admitted_sub, template, current['id'])
        from .anomalies import check_submission
        check_submission(db, admitted_sub, current['id'])

        # Close scan-batch if all active pages in this batch are now paired/linked
        rem_active = _pending_batch_pages(db, batch)
        rem_open_exc = [
            e for e in find(db, 'exceptions', batch_id=batch['id'], status='open')
            if e.get('kind') != 'excellent'
        ]
        if not rem_active and not rem_open_exc:
            batch['status'] = 'paired'
            put(db, 'scan-batches', batch, current['id'])

        db.execute(
            'INSERT INTO audit(id,actor,action,object_id,body) VALUES(?,?,?,?,?)',
            (
                str(uuid4()),
                current['id'],
                'workbench_admit_sheet',
                admitted_sub['id'],
                json.dumps({
                    'batch_id': batch['id'],
                    'sequence': seq,
                    'group_id': group['id'],
                    'candidate_number': final_cand,
                    'student_id': student['id'],
                    'student_name': student.get('name') or '',
                    'overwrote_existing': bool(existing_sub),
                    'reassigned_occupying': reassigned_info,
                    'reason': note,
                }, ensure_ascii=False),
            ),
        )
        return {
            'saved': True,
            'admitted': True,
            'submission_id': admitted_sub['id'],
            'sheet_key': _sub_key(admitted_sub['id']),
            'candidate_number': final_cand,
            'student_name': student.get('name') or '',
            'reassigned_occupying': reassigned_info,
        }


@router.post('/unpaired/exclude')
def exclude_unpaired_sheets(body: dict, current=Depends(admin)):
    note = operation_note(body, limit=500) or '网页端异常处理工作台排除无效扫描页'
    raw_items = body.get('items')
    if not isinstance(raw_items, list) or not 1 <= len(raw_items) <= 200:
        raise HTTPException(422, '请选择需要排除的待处理题卡')

    targets: list[tuple[str, int]] = []
    for item in raw_items:
        if isinstance(item, str) and item.startswith('unpaired:'):
            _, bid, seq = _parse_sheet_key(item)
            targets.append((bid, int(seq or 1)))
        elif isinstance(item, dict) and item.get('batch_id'):
            targets.append((str(item['batch_id']), int(item.get('sequence') or 1)))
    if not targets:
        raise HTTPException(422, '待排除题卡标识无效')

    now_ts = time.time()
    excluded_pages = 0
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        touched_batches: set[str] = set()
        for bid, seq in dict.fromkeys(targets):
            batch = get(db, bid, 'scan-batches')
            if not batch:
                continue
            group = require(db, batch['group_id'], 'groups')
            if group.get('frozen'):
                raise HTTPException(409, RESULTS_REVIEW_GUIDE)
            writable(db, 'scan-batches', batch)
            touched_batches.add(bid)
            for p in _pending_batch_pages(db, batch):
                if int(p.get('sequence') or 1) != seq:
                    continue
                p['excluded'] = True
                p['exclusion_reason'] = note
                put(db, 'pages', p, current['id'])
                excluded_pages += 1
                from .scan_identity import check_page as check_identity_page
                check_identity_page(db, p, current['id'])
                for exc in find(db, 'exceptions', page_id=p['id'], status='open'):
                    if exc.get('kind') != 'excellent':
                        exc.update(status='resolved', resolution=note, resolved_at=now_ts)
                        put(db, 'exceptions', exc, current['id'])

        for bid in touched_batches:
            batch = get(db, bid, 'scan-batches')
            if not batch or batch.get('status') == 'paired':
                continue
            rem_pages = _pending_batch_pages(db, batch)
            rem_excs = [
                e for e in find(db, 'exceptions', batch_id=bid, status='open')
                if e.get('kind') != 'excellent'
            ]
            if not rem_pages and not rem_excs:
                batch['status'] = 'paired'
                put(db, 'scan-batches', batch, current['id'])
            elif not rem_excs and batch.get('status') == 'frozen':
                batch['status'] = 'front'
                put(db, 'scan-batches', batch, current['id'])

    return {'excluded_sheets': len(targets), 'excluded_pages': excluded_pages}


@router.post('/submissions/{submission_id}/save')
def save_admitted_submission(submission_id: str, body: dict, current=Depends(admin)):
    note = operation_note(body, limit=500) or '网页端异常处理工作台修正已入库答卷'
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        submission = require(db, submission_id, 'submissions')
        group = require(db, submission['group_id'], 'groups')
        if group.get('frozen'):
            raise HTTPException(409, RESULTS_REVIEW_GUIDE)
        writable(db, 'groups', group)
        template = require(db, submission.get('template_id') or group.get('template_id'), 'templates')
        anonymous = not uses_candidate_number(template)
        attendance = uses_absence_mark(template)
        now_ts = time.time()

        swapped_info = None
        reassigned_occupying = None
        released_student = None

        # Option A: Atomic swap of two admitted submissions whose candidates filled each other's numbers!
        swap_sub_id = str(body.get('swap_with_submission_id') or '').strip()
        if swap_sub_id:
            if anonymous:
                raise HTTPException(422, '统计题卡不支持互换考生')
            if swap_sub_id == submission['id']:
                raise HTTPException(422, '不能与同一份答卷互换考号')
            other_sub = require(db, swap_sub_id, 'submissions')
            other_group = require(db, other_sub['group_id'], 'groups')
            if other_group.get('frozen'):
                raise HTTPException(409, '对方答卷所在题卡成绩已发布锁定，无法互换')
            writable(db, 'groups', other_group)
            if not group.get('subject_id') or other_group.get('subject_id') != group.get('subject_id'):
                raise HTTPException(422, '仅支持同科目内的两份已入库答卷互换考生绑定')

            cand_a, sid_a = submission.get('candidate_number') or '', submission.get('student_id') or ''
            name_a, snap_a = submission.get('student_name') or '', submission.get('student_snapshot')
            cand_b, sid_b = other_sub.get('candidate_number') or '', other_sub.get('student_id') or ''
            name_b, snap_b = other_sub.get('student_name') or '', other_sub.get('student_snapshot')
            if not sid_a or not sid_b:
                raise HTTPException(422, '未匹配到学生的异常答卷不支持互换，请直接绑定正确准考证号')

            stu_a = get(db, sid_a, 'students')
            stu_b = get(db, sid_b, 'students')
            if stu_b:
                enroll_students_in_group(db, group, [stu_b], current['id'])
            if stu_a:
                enroll_students_in_group(db, other_group, [stu_a], current['id'])

            submission.update(candidate_number=cand_b, student_id=sid_b, student_name=name_b, student_snapshot=snap_b)
            submission.setdefault('candidate_history', []).append({
                'action': 'swap_candidates',
                'with_submission_id': other_sub['id'],
                'old_candidate_number': cand_a,
                'new_candidate_number': cand_b,
                'old_student_id': sid_a,
                'new_student_id': sid_b,
                'reason': note,
                'actor': current['id'],
                'at': now_ts,
            })
            other_sub.update(candidate_number=cand_a, student_id=sid_a, student_name=name_a, student_snapshot=snap_a)
            other_sub.setdefault('candidate_history', []).append({
                'action': 'swap_candidates',
                'with_submission_id': submission['id'],
                'old_candidate_number': cand_b,
                'new_candidate_number': cand_a,
                'old_student_id': sid_b,
                'new_student_id': sid_a,
                'reason': note,
                'actor': current['id'],
                'at': now_ts,
            })
            for pid in (submission.get('pages') or []):
                p = get(db, pid, 'pages')
                if p and p.get('side') == 'front':
                    p['candidate_number'] = cand_b
                    p['correction_reason'] = note
                    put(db, 'pages', p, current['id'])
            for pid in (other_sub.get('pages') or []):
                p = get(db, pid, 'pages')
                if p and p.get('side') == 'front':
                    p['candidate_number'] = cand_a
                    p['correction_reason'] = note
                    put(db, 'pages', p, current['id'])
            put(db, 'submissions', other_sub, current['id'])
            for binding in (submission, other_sub):
                for task in find(db, 'tasks', submission_id=binding['id']):
                    if task.get('student_id') != binding['student_id']:
                        put(db, 'tasks', {**task, 'student_id': binding['student_id']}, current['id'])
            from .scan_identity import check_submission as check_identity_submission
            check_identity_submission(db, other_sub, current['id'])
            put(db, 'submissions', other_sub, current['id'])
            swapped_info = {
                'other_submission_id': other_sub['id'],
                'this_new_candidate': cand_b,
                'this_new_name': (snap_b or {}).get('name') or name_b,
                'other_new_candidate': cand_a,
                'other_new_name': (snap_a or {}).get('name') or name_a,
            }
            db.execute(
                'INSERT INTO audit(id,actor,action,object_id,body) VALUES(?,?,?,?,?)',
                (
                    str(uuid4()),
                    current['id'],
                    'submission_swap_candidates',
                    submission['id'],
                    json.dumps({'other_submission_id': other_sub['id'], 'cand_a': cand_a, 'cand_b': cand_b, 'reason': note}, ensure_ascii=False),
                ),
            )
        else:
            # Option B: Chain-reassign an occupying submission first, then rebind this submission
            reassign_req = body.get('reassign_occupying')
            if isinstance(reassign_req, dict) and reassign_req.get('submission_id') and reassign_req.get('new_candidate_number'):
                occ_sub = require(db, str(reassign_req['submission_id']).strip(), 'submissions')
                occ_grp = require(db, occ_sub['group_id'], 'groups')
                if occ_grp.get('frozen'):
                    raise HTTPException(409, '占用答卷所在题卡成绩已发布锁定，无法改绑')
                occ_tpl = require(db, occ_sub.get('template_id') or occ_grp.get('template_id'), 'templates')
                occ_updated = _reassign_submission_in_tx(
                    db, occ_sub, occ_grp, occ_tpl, str(reassign_req['new_candidate_number']).strip(), note, current['id'],
                )
                reassigned_occupying = {
                    'submission_id': occ_updated['id'],
                    'new_candidate_number': occ_updated.get('candidate_number'),
                    'new_student_name': (occ_updated.get('student_snapshot') or {}).get('name') or occ_updated.get('student_name') or '',
                }

            if not anonymous and 'candidate_number' in body:
                next_cand = str(body.get('candidate_number') or '').strip()
                if next_cand and (next_cand != (submission.get('candidate_number') or '') or not submission.get('student_id')):
                    if not submission.get('student_id'):
                        if not valid_scan_number(next_cand, template):
                            raise HTTPException(422, f'请填写 {template.get("candidate_length", 8)} 位数字准考证号')
                        target_stu = resolve_scanned_students(db, group, [next_cand], missing_status=422)[next_cand]
                        if 'target_student_id' in body and body['target_student_id'] != target_stu['id']:
                            raise HTTPException(409, '目标考生资料已变化，请重新选择归属考生')
                        subject_id = group.get('subject_id')
                        subject_group_ids = {g['id'] for g in find(db, 'groups', subject_id=subject_id)} if subject_id else {group['id']}
                        for other_gid in subject_group_ids:
                            for other_sub in find(db, 'submissions', group_id=other_gid):
                                if other_sub['id'] != submission['id'] and (
                                    (other_sub.get('student_id') and other_sub.get('student_id') == target_stu['id'])
                                    or (next_cand and other_sub.get('candidate_number') == next_cand)
                                ):
                                    raise HTTPException(409, f'考生「{target_stu.get("name") or next_cand}（{next_cand}）」在本科目已有答卷，请核对占用卷归属')
                        enroll_students_in_group(db, group, [target_stu], current['id'])
                        old_cand = submission.get('candidate_number') or ''
                        snap_stu = student_view(db, target_stu)
                        submission.update(
                            candidate_number=next_cand,
                            student_id=target_stu['id'],
                            student_name=target_stu.get('name') or '',
                            student_snapshot=snap_stu,
                        )
                        submission.pop('unmatched_student', None)
                        submission.pop('subject_selection_waived', None)
                        submission.pop('subject_selection_waived_by', None)
                        submission.pop('subject_selection_waived_at', None)
                        submission.pop('subject_selection_waived_reason', None)
                        submission.setdefault('candidate_history', []).append({
                            'old_candidate_number': old_cand,
                            'new_candidate_number': next_cand,
                            'old_student_id': '',
                            'new_student_id': target_stu['id'],
                            'reason': note,
                            'actor': current['id'],
                            'at': now_ts,
                        })
                        for pid in (submission.get('pages') or []):
                            p = get(db, pid, 'pages')
                            if p and p.get('side') == 'front':
                                p['candidate_number'] = next_cand
                                p['candidate_number_corrected'] = True
                                p['correction_reason'] = note
                                put(db, 'pages', p, current['id'])
                        put(db, 'submissions', submission, current['id'])
                        db.execute(
                            'INSERT INTO audit(id,actor,action,object_id,body) VALUES(?,?,?,?,?)',
                            (
                                str(uuid4()), current['id'], 'submission_bind_unmatched_candidate', submission['id'],
                                json.dumps({'group_id': group['id'], 'old_candidate_number': old_cand, 'new_candidate_number': next_cand, 'student_id': target_stu['id'], 'student_name': target_stu.get('name') or '', 'reason': note}, ensure_ascii=False),
                            ),
                        )
                    else:
                        from .corrections import reassign_submission_candidate
                        transferred = reassign_submission_candidate(db, submission['id'], {
                            'candidate_number': next_cand, 'reason': note,
                            **{k: body[k] for k in ('expected_student_id', 'expected_candidate_number', 'target_student_id') if k in body},
                        }, current)
                        released_student = transferred.get('released_student')
                        submission = require(db, submission['id'], 'submissions')
                        submission.pop('subject_selection_waived', None)
                        submission.pop('subject_selection_waived_by', None)
                        submission.pop('subject_selection_waived_at', None)
                        submission.pop('subject_selection_waived_reason', None)
                        put(db, 'submissions', submission, current['id'])

        if body.get('waive_subject_selection') is True and submission.get('student_id'):
            submission['subject_selection_waived'] = True
            submission['subject_selection_waived_by'] = current['id']
            submission['subject_selection_waived_at'] = now_ts
            submission['subject_selection_waived_reason'] = note
            put(db, 'submissions', submission, current['id'])

        # Attendance change
        if attendance and 'absent_mark' in body:
            if type(body['absent_mark']) is not bool:
                raise HTTPException(422, '缺考标记须为布尔值')
            want_absent = body['absent_mark']
            if want_absent and submission.get('status') != 'absent':
                m_cnt = submission_mark_stats(db, [submission]).get(submission['id'], 0)
                if m_cnt > 0 and not body.get('confirm_invalidate_marks'):
                    raise HTTPException(409, f'该答卷已有 {m_cnt} 条教师主观题评分，标记缺考将作废既有评分，请二次确认')
                invalidate(db, submission, {q['id'] for q in (template.get('questions') or [])}, current['id'])
                submission.update(status='absent', attendance_source='manual', attendance_reason=note)
            elif not want_absent and submission.get('status') == 'absent':
                submission.update(status='ready', attendance_source='manual', attendance_reason=note)
            for pid in (submission.get('pages') or []):
                p = get(db, pid, 'pages')
                if p and p.get('side') == 'front':
                    p['absent_mark'] = want_absent
                    p['absent_mark_corrected'] = True
                    put(db, 'pages', p, current['id'])

        # Objective selections update across front/back pages
        page_selections_map = body.get('page_selections') if isinstance(body.get('page_selections'), dict) else {}
        merged_overrides = dict(submission.get('objective_overrides') or {})
        changed_selections = False
        for pid in (submission.get('pages') or []):
            if pid not in page_selections_map:
                continue
            p = get(db, pid, 'pages')
            if not p:
                continue
            cleaned = _validate_and_apply_page_selections(p, page_selections_map[pid], template, anonymous)
            if cleaned:
                merged_overrides.update(cleaned)
                changed_selections = True
            p['correction_reason'] = note
            put(db, 'pages', p, current['id'])
        if changed_selections:
            if submission.get('status') == 'absent':
                raise HTTPException(409, '缺考状态答卷不能修改客观题选项，请先取消缺考标记')
            submission['objective_overrides'] = merged_overrides
            submission['objective_correction_reason'] = note

        if body.get('resolve_exceptions') is True:
            for exc in find(db, 'exceptions', submission_id=submission['id'], status='open'):
                if exc.get('kind') not in ('excellent', 'exception'):
                    exc.update(status='resolved', resolution=note, resolved_at=now_ts)
                    put(db, 'exceptions', exc, current['id'])
            for pid in (submission.get('pages') or []):
                p = get(db, pid, 'pages')
                if p:
                    p_changed = False
                    if p.get('dual_recognition') == 'mismatch':
                        p['dual_recognition'] = 'reviewed'
                        p_changed = True
                    if p.pop('external_mark_review', None) is not None:
                        p_changed = True
                    if p.pop('exception_reason', None) is not None:
                        p_changed = True
                    if p.get('scanner_anomalies') and not p.get('scanner_anomalies_resolved'):
                        p['scanner_anomalies_resolved'] = True
                        p_changed = True
                    if p.get('status') in ('needs_review', 'quarantined'):
                        p['status'] = 'recognized'
                        p_changed = True
                    if p_changed:
                        put(db, 'pages', p, current['id'])
                for exc in find(db, 'exceptions', page_id=pid, status='open'):
                    if exc.get('kind') != 'excellent':
                        exc.update(status='resolved', resolution=note, resolved_at=now_ts)
                        put(db, 'exceptions', exc, current['id'])

        from .anomalies import check_submission
        check_submission(db, submission, current['id'])
        saved = sync_answer_slices(db, put(db, 'submissions', submission, current['id']), template, current['id'])
        sel_issue = None
        if saved.get('student_id') and not anonymous:
            from .scan_identity import subject_selection_issue
            stu_obj = get(db, saved['student_id'], 'students')
            if stu_obj and not saved.get('subject_selection_waived'):
                sel_issue = subject_selection_issue(db, group, stu_obj)
        snap = saved.get('student_snapshot') or {}
        return {
            'saved': True,
            'submission_id': saved['id'],
            'sheet_key': _sub_key(saved['id']),
            'status': saved.get('status') or 'ready',
            'released_to_marking': saved.get('status') == 'ready' and not saved.get('identity_review'),
            'identity_review': saved.get('identity_review'),
            'anomaly_reasons': saved.get('anomaly_reasons') or [],
            'subject_selection_issue': sel_issue,
            'candidate_number': saved.get('candidate_number') or '',
            'student_name': snap.get('name') or saved.get('student_name') or '',
            'swapped': swapped_info,
            'reassigned_occupying': reassigned_occupying,
            'released_student': released_student,
        }
