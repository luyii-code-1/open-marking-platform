"""Re-read objective bubbles concurrently while preserving identities and manual scoring."""
import os
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from itertools import islice
import numpy as np
from fastapi import HTTPException
from .answer_slices import sync as sync_answer_slices
from .db import connect, find, get, put
from .dependencies import require
from .jobs import guard
from .lifecycle import RESULTS_REVIEW_GUIDE, writable


def reprocess_page_omr(page, template, alignment=None):
    """Decode normalized sheet image and return fresh objective selections dict."""
    from .paper import decode, recognize
    from . import compatible_omr
    from .scan_files import normalized_relative
    from .storage import materialize

    alignment = alignment or {}
    norm_rel = normalized_relative(page)
    raw_rel = 'pages/' + page['id'] + '.image'
    sheet_only = page.get('upload_format') == 'jpeg-sheet-1'
    if page.get('ros_scan_only'):
        from botocore.exceptions import BotoCoreError
        from .ros_review_images import read_scan
        from .omr import recognize_normalized
        with connect() as db:
            batch = require(db, page['batch_id'], 'scan-batches')
            group = require(db, batch['group_id'], 'groups')
            project = require(db, group['subject_id'], 'subjects')['project_id']
        try:
            data = read_scan(norm_rel, page['normalized_sha256'], project)
        except HTTPException as error:
            if error.status_code != 409:
                raise
            raise FileNotFoundError('ROS 扫描图暂不可用') from error
        except BotoCoreError as error:
            raise FileNotFoundError('ROS 扫描图读取失败') from error
        image, _ = decode(data, template)
        if compatible_omr.profile(template):
            return compatible_omr.read(image, template, page['side'])[1]
        return recognize_normalized(image, template, page['side'])[1]
    use_normalized = sheet_only
    raw_bytes = None
    if not sheet_only:
        try:
            raw_bytes = materialize(norm_rel).read_bytes()
            use_normalized = True
        except FileNotFoundError:
            raw_bytes = materialize(raw_rel).read_bytes()
            use_normalized = False
    else:
        raw_bytes = materialize(norm_rel).read_bytes()
    image, _ = decode(raw_bytes, template)
    if not use_normalized and alignment.get('rotation'):
        image = np.ascontiguousarray(np.rot90(image, -alignment['rotation']))
    if use_normalized:
        from .omr import recognize_normalized
        if compatible_omr.profile(template):
            _, selections = compatible_omr.read(image, template, page['side'])
        else:
            _, selections = recognize_normalized(image, template, page['side'])
    else:
        _, _, selections = recognize(image, template, page['side'], alignment.get('corners'))
    return selections


def filter_selections(selections, template, question_ids=None):
    allowed = {q['id'] for q in template.get('questions', []) if q.get('type') != 'subjective'}
    if question_ids:
        allowed &= set(question_ids)
    return {k: sorted(set(v)) for k, v in (selections or {}).items() if k in allowed}


def refresh_submission_after_omr(db, submission, template, actor, *, clear_overrides=False, question_ids=None):
    cleared = 0
    if clear_overrides and submission.get('objective_overrides'):
        overrides = dict(submission['objective_overrides'])
        if question_ids is not None:
            targets = set(question_ids)
            for qid in list(overrides):
                if qid in targets:
                    overrides.pop(qid, None)
                    cleared += 1
        else:
            cleared = len(overrides)
            overrides.clear()
        if cleared:
            submission['objective_overrides'] = overrides
            if not overrides:
                submission.pop('objective_correction_reason', None)
    from .anomalies import check_submission
    check_submission(db, submission, actor)
    updated = put(db, 'submissions', submission, actor)
    sync_answer_slices(db, updated, template, actor)
    return cleared


def check_reprocess_admin(db, actor):
    if not db.execute("SELECT 1 FROM users WHERE id=? AND role='admin'", (actor,)).fetchone():
        raise HTTPException(403, '提交人的系统管理员权限已失效')


def apply_page_updates(db, submission, template, actor, computed, failed, *, clear_overrides, cursor):
    """Check the original request under the same write lock as the page and score changes."""
    def changed(identifier):
        return db.execute(
            'SELECT 1 FROM business_audit_metadata WHERE object_id=? AND rowid>? LIMIT 1', (identifier, cursor)
        ).fetchone() is not None

    def conflict(page, reason):
        failed.append({'page_id': page['id'], 'reason': reason, 'conflict': True})

    if submission and (submission.get('status') == 'absent' or
                       (clear_overrides and changed(submission['id']))):
        for page, _ in computed:
            conflict(page, '答卷已更新，已保留最新更正，请核对后重新识别')
        return 0, 0

    succeeded_qids = set()
    updated = 0
    for page, selections in computed:
        pid = page['id']
        if submission and pid not in submission.get('pages', []):
            conflict(page, '扫描页已被替换，请核对新页后重新识别')
            continue
        current = get(db, pid, 'pages')
        if (not current or current.get('excluded') or current.get('status') != 'recognized'
                or current.get('normalized_sha256') != page.get('normalized_sha256')
                or current.get('selections') != page.get('selections')
                or (clear_overrides and changed(pid))):
            conflict(page, '扫描页已更新，请核对后重新识别')
            continue
        current['selections'] = {**current.get('selections', {}), **selections}
        put(db, 'pages', current, actor)
        updated += 1
        succeeded_qids.update(selections)

    cleared = 0
    if updated and submission:
        cleared = refresh_submission_after_omr(
            db, submission, template, actor, clear_overrides=clear_overrides, question_ids=succeeded_qids,
        )
    return updated, cleared


def _flush_page_updates(db_ownership, group_id, actor, pending, failed, clear_overrides, cursor):
    updated = affected = 0
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        guard(db, db_ownership)
        check_reprocess_admin(db, actor)
        if require(db, group_id, 'groups').get('frozen'):
            raise HTTPException(409, RESULTS_REVIEW_GUIDE)
        templates = {}
        for sid, computed in pending:
            sub = require(db, sid, 'submissions') if sid else None
            if sub and sub['template_id'] not in templates:
                templates[sub['template_id']] = require(db, sub['template_id'], 'templates')
            count, _ = apply_page_updates(
                db, sub, templates[sub['template_id']] if sub else None, actor, computed, failed,
                clear_overrides=clear_overrides, cursor=cursor,
            )
            updated += count
            if sub and count:
                affected += 1
    return updated, affected


def perform(job, progress):
    ownership = (job['id'], job['run_token'])
    payload = job.get('payload') or {}
    group_id = payload['group_id']
    target_sub_ids = list(dict.fromkeys(payload.get('submission_ids') or []))
    target_q_ids = list(dict.fromkeys(payload.get('question_ids') or [])) or None
    clear_overrides = bool(payload.get('clear_overrides'))

    with connect() as db:
        db.execute('BEGIN')
        guard(db, ownership)
        check_reprocess_admin(db, job['actor'])
        # The job creation audit entry is written under the enqueue lock. It
        # survives retries and also covers corrections made before execution.
        cursor = db.execute(
            "SELECT COALESCE(MIN(rowid), 0) FROM business_audit_metadata WHERE object_id=? AND action='create'", (job['id'],)
        ).fetchone()[0] if clear_overrides else None
        group = require(db, group_id, 'groups')
        writable(db, 'groups', group)
        if group.get('frozen'):
            raise HTTPException(409, RESULTS_REVIEW_GUIDE)
        batches = {b['id']: b for b in find(db, 'scan-batches', group_id=group_id)}
        submissions = find(db, 'submissions', group_id=group_id)
        if target_sub_ids:
            allowed_sub_set = set(target_sub_ids)
            submissions = [s for s in submissions if s['id'] in allowed_sub_set and s.get('status') != 'absent']
            target_page_ids = {pid for s in submissions for pid in s.get('pages', [])}
            all_pages = []
            seen_pids = set()
            for bid in batches:
                for p in find(db, 'pages', batch_id=bid):
                    if p['id'] in target_page_ids and p['id'] not in seen_pids:
                        seen_pids.add(p['id'])
                        all_pages.append(p)
            for pid in target_page_ids - seen_pids:
                p = get(db, pid, 'pages')
                if p:
                    all_pages.append(p)
        else:
            absent_pages = {pid for s in submissions if s.get('status') == 'absent' for pid in s.get('pages', [])}
            all_pages = [p for bid in batches for p in find(db, 'pages', batch_id=bid) if p['id'] not in absent_pages]
        pages = [p for p in all_pages if not p.get('excluded') and p.get('status') == 'recognized']

        templates_cache = {}
        alignments_cache = {}
        page_owners = {pid: s['id'] for s in submissions for pid in s.get('pages', [])}
        work_items = {}
        for page in pages:
            batch = batches.get(page.get('batch_id')) or get(db, page.get('batch_id'), 'scan-batches') or {}
            tid = batch.get('template_id') or group.get('template_id')
            if not tid:
                continue
            if tid not in templates_cache:
                templates_cache[tid] = require(db, tid, 'templates')
            tpl = templates_cache[tid]
            q_ids = {q['id'] for q in tpl.get('questions', []) if q.get('type') != 'subjective'}
            if target_q_ids:
                q_ids &= set(target_q_ids)
            if not q_ids:
                continue
            aid = page.get('alignment_request_id')
            if aid and aid not in alignments_cache:
                alignments_cache[aid] = get(db, aid, 'page-alignments') or {}
            # Keep both faces together so a write to the first face cannot
            # invalidate the original revision check on the second face.
            owner = page_owners.get(page['id'])
            key = (owner, None if owner else page['id'])
            work_items.setdefault(key, []).append((page, tpl, alignments_cache.get(aid) or {}, q_ids))

    total = sum(map(len, work_items.values()))
    if total == 0:
        return {'updated_pages': 0, 'failed_pages': [], 'total_pages': 0, 'affected_submissions': 0, 'scope': 'selected' if target_sub_ids else 'all'}

    updated = 0
    failed = []
    pending_updates = []
    pending_count = affected_subs = 0
    processed = 0
    default_workers = 4 if any(page.get('ros_scan_only') for page in pages) else min(8, max(4, (os.cpu_count() or 4) * 2))
    max_workers = max(1, min(total, int(os.getenv('OMP_OBJECTIVE_WORKERS', str(default_workers)))))

    def _run_one(items):
        computed, errors = [], []
        for page, tpl, alignment, q_ids in items:
            try:
                selections = reprocess_page_omr(page, tpl, alignment)
                computed.append((page, {k: v for k, v in selections.items() if k in q_ids}))
            except (ValueError, FileNotFoundError):
                errors.append({'page_id': page['id'], 'reason': '扫描图缺失或无法识读，请核查原卷'})
        return computed, errors

    with ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix='omp-omr') as pool:
        remaining = iter(work_items.items())
        # Bound the number of queued submissions. A worker reads one face
        # at a time and returns selections, then its image buffers go out of scope.
        futures = {pool.submit(_run_one, items): sid for (sid, _), items in islice(remaining, max_workers * 2)}
        while futures:
            ready, _ = wait(futures, return_when=FIRST_COMPLETED)
            for future in ready:
                sid = futures.pop(future)
                computed, errors = future.result()
                processed += len(computed) + len(errors)
                failed.extend(errors)
                if computed:
                    pending_updates.append((sid, computed))
                    pending_count += len(computed)
                if pending_count >= 20 or (pending_count and processed == total):
                    pages_written, subs_written = _flush_page_updates(
                        ownership, group_id, job['actor'], pending_updates, failed, clear_overrides, cursor,
                    )
                    updated += pages_written
                    affected_subs += subs_written
                    pending_updates.clear()
                    pending_count = 0
                progress(processed, total, '分批重新识别客观题填涂')
                item = next(remaining, None)
                if item is not None:
                    (next_sid, _), items = item
                    futures[pool.submit(_run_one, items)] = next_sid

    return {
        'updated_pages': updated,
        'failed_pages': failed,
        'total_pages': total,
        'affected_submissions': affected_subs,
        'scope': 'selected' if target_sub_ids else 'all',
    }
