"""Hold questionable sheet identities without changing their saved marks."""
import json
import time
from uuid import NAMESPACE_URL, uuid5

from .db import find, get, objects, put
from .statistics_sheet import uses_candidate_number

SOURCE = 'scan_identity'
HOLD_STATUS = 'identity_review'


def _context(db):
    value = getattr(db, '_scan_identity_context', None)
    if value is None:
        value = {'tags': objects(db, 'subject-tags'), 'electives': objects(db, 'electives'),
                 'classes': {c['id']: c for c in objects(db, 'classes')}, 'indices': {}}
        db._scan_identity_context = value
    return value


def subject_selection_issue(db, group, student):
    subject = get(db, group.get('subject_id'), 'subjects') or {}
    project = get(db, subject.get('project_id'), 'projects') or {}
    if project.get('category') == 'statistics' or group.get('statistics_group'):
        return None
    context = _context(db)
    tags = context['tags']
    tag = next((t for t in tags if t['id'] == subject.get('subject_tag_id')), None)
    tag = tag or next((t for t in tags if t.get('name') == subject.get('name')), None)
    # Legacy standalone cards without a catalog subject have no elective tag.
    if not tag:
        return None
    name = str(tag.get('name') or '').strip()
    cls = context['classes'].get(student.get('class_id'), {})
    for choice in context['electives']:
        if str(choice.get('subject') or '').strip() != name:
            continue
        if choice.get('kind_of_subject') == 'required':
            if cls.get('grade_id') and cls['grade_id'] == choice.get('grade_id'):
                return None
        elif student['id'] in (choice.get('student_ids') or []):
            return None
    return f'该学生没有「{name}」科目标签，请核对考号、实际作答人及选科资料'


def _submission_for_page(db, page):
    linked = get(db, page.get('linked_submission_id'), 'submissions')
    if linked and page['id'] in linked.get('pages', []):
        return linked
    row = db.execute("""SELECT body FROM objects WHERE kind='submissions' AND deleted=0
        AND jsonb_exists(body::jsonb->'pages', ?) LIMIT 1""", (page['id'],)).fetchone()
    return json.loads(row[0]) if row else None


def _fronts_for_identity(db, group, student, number):
    if not student or not student.get('id'):
        return []
    from .candidate_numbers import all_numbers
    gids = [g['id'] for g in find(db, 'groups', subject_id=group['subject_id'])] if group.get('subject_id') else [group['id']]
    numbers = list(dict.fromkeys(n for n in [number, *all_numbers(student)] if n))
    if not numbers:
        return []
    rows = db.execute("""SELECT p.body FROM objects p JOIN objects b
        ON b.id=p.body::jsonb->>'batch_id' AND b.kind='scan-batches' AND b.deleted=0
        WHERE p.kind='pages' AND p.deleted=0 AND p.body::jsonb->>'side'='front'
          AND b.body::jsonb->>'group_id'=ANY(?)
          AND p.body::jsonb->>'candidate_number'=ANY(?)
          AND COALESCE(p.body::jsonb->>'excluded','false')<>'true'
          AND COALESCE(p.body::jsonb->>'superseded','false')<>'true'
          AND p.body::jsonb->>'status'<>'received'""", (gids, numbers))
    return [json.loads(r[0]) for r in rows]


def _write_finding(db, page, group, issues, conflicts, actor):
    eid = str(uuid5(NAMESPACE_URL, 'omp/scan-identity/' + page['id']))
    previous = get(db, eid, 'exceptions')
    if not issues and not page.get('identity_review') and not (previous and previous.get('status') == 'open'):
        return
    submission = _submission_for_page(db, page)
    hold = {'reasons': issues, 'conflicting_page_ids': sorted(conflicts)}
    old_hold = page.get('identity_review')
    is_frozen_group = bool(group.get('frozen'))
    if issues:
        finding = {'id': eid, 'kind': 'identity', 'source': SOURCE, 'status': 'open',
                   'page_id': page['id'], 'batch_id': page['batch_id'], 'group_id': group['id'],
                   **({'submission_id': submission['id']} if submission else {}),
                   'reason': '；'.join(issues), 'evidence': hold}
        if not previous or any(previous.get(k) != v for k, v in finding.items()):
            put(db, 'exceptions', {**finding, 'detected_at': time.time()}, actor)
        # Never mutate submissions or page states inside a frozen/published card group;
        # the open exception directs administrators through the official score-review workflow.
        if is_frozen_group:
            return
        page['identity_review'] = hold
        if not submission and page.get('status') == 'recognized':
            page['status'] = 'needs_review'
            page['identity_previous_status'] = 'recognized'
        if submission:
            unmatched = not bool(submission.get('student_id'))
            changed = (
                submission.get('identity_review') != hold
                or submission.get('status') != HOLD_STATUS
                or submission.get('anomaly_reasons') != issues
                or bool(submission.get('unmatched_student')) != unmatched
            )
            if submission.get('status') != HOLD_STATUS:
                submission['identity_previous_status'] = submission.get('status', 'ready')
            submission.update(status=HOLD_STATUS, identity_review=hold, anomaly_reasons=issues)
            if unmatched:
                submission['unmatched_student'] = True
            else:
                submission.pop('unmatched_student', None)
            if changed:
                put(db, 'submissions', submission, actor)
                for task in find(db, 'tasks', submission_id=submission['id'], status='claimed'):
                    put(db, 'tasks', {**task, 'status': 'expired', 'expires_at': 0,
                                      'identity_paused_at': time.time()}, actor)
    else:
        if is_frozen_group:
            if previous and previous.get('status') == 'open':
                put(db, 'exceptions', {**previous, 'status': 'resolved', 'resolved_at': time.time(),
                                      'resolution': '考生身份及异常核查项重新核对后冲突已解除'}, actor)
            return
        page.pop('identity_review', None)
        previous_status = page.pop('identity_previous_status', None)
        if previous_status and page.get('status') == 'needs_review' and not page.get('external_mark_review') and page.get('dual_recognition') != 'mismatch':
            page['status'] = previous_status
        if previous and previous.get('status') == 'open':
            put(db, 'exceptions', {**previous, 'status': 'resolved', 'resolved_at': time.time(),
                                  'resolution': '考生身份及异常核查项重新核对后冲突已解除'}, actor)
        if submission and (submission.get('identity_review') or submission.get('status') == HOLD_STATUS):
            submission.pop('identity_review', None)
            submission.pop('anomaly_reasons', None)
            submission.pop('identity_issues', None)
            if submission.get('student_id'):
                submission.pop('unmatched_student', None)
            prior = submission.pop('identity_previous_status', 'ready')
            if submission.get('status') == HOLD_STATUS:
                submission['status'] = prior if submission.get('student_id') else HOLD_STATUS
            put(db, 'submissions', submission, actor)
    if old_hold != page.get('identity_review'):
        put(db, 'pages', page, actor)


def _page_non_identity_issues(page):
    issues = []
    if page.get('external_mark_review'):
        issues.append('客观题或填涂结果存在不确定项，请核对原图')
    if page.get('dual_recognition') == 'mismatch':
        issues.append(page.get('exception_reason') or '云端二次识读与扫描端结果不一致，请核对原图')
    if not page.get('scanner_anomalies_resolved'):
        for raw in (page.get('scanner_anomalies') or []):
            text = str(raw or '').strip()
            if not text:
                continue
            # Avoid duplicating candidate/subject-tag messages that are freshly computed below.
            if any(k in text for k in ('准考证号', '全校学生库', '科目标签', '多份题卡', '重复扫描')):
                continue
            if text not in issues:
                issues.append(text)
    return issues


def check_page(db, page, actor=None, *, update_peers=True):
    if page.get('side') != 'front' or page.get('status') == 'received':
        return page
    batch = get(db, page.get('batch_id'), 'scan-batches') or {}
    group = get(db, batch.get('group_id'), 'groups') or {}
    template = get(db, batch.get('template_id'), 'templates') or {}
    if not group or not uses_candidate_number(template):
        return page
    old_conflicts = set((page.get('identity_review') or {}).get('conflicting_page_ids') or [])
    issues, peers = [], []
    active = not page.get('excluded') and not page.get('superseded')
    if active:
        from .candidate_numbers import scanner_student_index, valid_scan_number
        submission = _submission_for_page(db, page)
        raw_cand = str(page.get('candidate_number') or '').strip()
        indices = _context(db)['indices']
        key = (group.get('grade_id'), group.get('roster_mode'), group.get('roster_id'))
        if key not in indices:
            indices[key] = scanner_student_index(db, group)
        if not raw_cand or set(raw_cand) <= {'?'}:
            issues.append('准考证号未填涂（空白），请核对原图后绑定考生')
        elif '?' in raw_cand or not valid_scan_number(raw_cand, template):
            issues.append(f'准考证号缺填、多涂或位数不符（当前识读：{raw_cand}），请核对原图后修正')
        elif raw_cand not in indices[key]:
            issues.append(f'准考证号「{raw_cand}」未在全校学生库中匹配到，请核对原图后绑定考生')
        elif indices[key][raw_cand] is None:
            issues.append(f'准考证号「{raw_cand}」在学生库中对应多名学生，请先核查学生档案')
        else:
            student = indices[key][raw_cand]
            waived = bool(submission and submission.get('subject_selection_waived'))
            if not waived and (issue := subject_selection_issue(db, group, student)):
                issues.append(issue)
            peers = [p for p in _fronts_for_identity(db, group, student, raw_cand) if p['id'] != page['id']]
            if peers:
                issues.append('同一学生同科出现多份题卡，所有重复答卷均暂停批阅与成绩统计，请核对实际作答人')
        for extra_issue in _page_non_identity_issues(page):
            if extra_issue not in issues:
                issues.append(extra_issue)
        if submission:
            for pid in submission.get('pages') or []:
                if pid == page['id']:
                    continue
                companion = get(db, pid, 'pages')
                if companion and not companion.get('excluded') and not companion.get('superseded'):
                    for extra_issue in _page_non_identity_issues(companion):
                        if extra_issue not in issues:
                            issues.append(extra_issue)
    conflicts = {p['id'] for p in peers}
    _write_finding(db, page, group, issues, conflicts, actor)
    if update_peers:
        for pid in sorted(conflicts | old_conflicts):
            peer = get(db, pid, 'pages')
            if peer:
                check_page(db, peer, actor, update_peers=False)
    return page


def check_submission(db, submission, actor=None):
    before = get(db, submission['id'], 'submissions') or {}
    desired_status = submission.get('status')
    for pid in submission.get('pages', []):
        page = get(db, pid, 'pages')
        if page and page.get('side') == 'front':
            # Corrected submission identity is authoritative for its front page.
            target_cand = submission.get('candidate_number')
            target_cand = '' if target_cand is None else str(target_cand)
            if (page.get('candidate_number') or '') != target_cand:
                page['candidate_number'] = target_cand
                put(db, 'pages', page, actor)
            check_page(db, page, actor)
    fresh = get(db, submission['id'], 'submissions')
    if fresh and fresh.get('identity_review'):
        submission['identity_review'] = fresh['identity_review']
        submission['anomaly_reasons'] = fresh.get('anomaly_reasons') or fresh['identity_review'].get('reasons') or []
        submission['identity_previous_status'] = (desired_status
            if desired_status != HOLD_STATUS and desired_status != before.get('status')
            else fresh.get('identity_previous_status', 'ready'))
        submission['status'] = HOLD_STATUS
        if not submission.get('student_id'):
            submission['unmatched_student'] = True
    elif before.get('identity_review') or submission.get('identity_review') or before.get('status') == HOLD_STATUS:
        submission.pop('identity_review', None)
        submission.pop('anomaly_reasons', None)
        submission.pop('identity_issues', None)
        if submission.get('student_id'):
            submission.pop('unmatched_student', None)
        prior = submission.pop('identity_previous_status', 'ready')
        if desired_status == HOLD_STATUS:
            fresh_status = fresh.get('status') if fresh else None
            resolved_status = fresh_status if fresh_status and fresh_status != HOLD_STATUS else prior
            submission['status'] = resolved_status if submission.get('student_id') else HOLD_STATUS
    return submission


def mask_result_rows(db, group, rows):
    held = {
        s['id']: s for s in find(db, 'submissions', group_id=group['id'])
        if s.get('identity_review') or s.get('status') == HOLD_STATUS or not s.get('student_id')
    }
    if not held:
        return rows
    return [
        {**r, 'status': 'pending',
         'identity_review': held[r['submission_id']].get('identity_review') or {'reasons': held[r['submission_id']].get('anomaly_reasons') or ['异常卷待核查'], 'conflicting_page_ids': []},
         'total': None, 'scored_total': None, 'converted_score': None, 'partial': False,
         'scores': {key: None for key in (r.get('scores') or {})}, 'sub_scores': {}, 'scored_questions': 0}
        if r.get('submission_id') in held else r
        for r in rows
    ]
