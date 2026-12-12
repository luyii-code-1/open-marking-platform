"""Re-read objective bubbles concurrently while preserving identities and manual scoring."""
import os
from concurrent.futures import ThreadPoolExecutor, as_completed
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
    sheet_only = page.get('upload_format') == 'jpeg-sheet-1'
    image, _ = decode(materialize(normalized_relative(page) if sheet_only else 'pages/' + page['id'] + '.image').read_bytes(), template)
    if not sheet_only and alignment.get('rotation'):
        image = np.ascontiguousarray(np.rot90(image, -alignment['rotation']))
    if sheet_only and compatible_omr.profile(template):
        _, selections = compatible_omr.read(image, template, page['side'])
    else:
        _, _, selections = recognize(image, template, page['side'], None if sheet_only else alignment.get('corners'))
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


def _flush_page_updates(db_ownership, group_id, actor, pending_updates, failed, allowed_question_ids, succeeded_page_qids):
    if not pending_updates:
        return 0
    updated_count = 0
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        guard(db, db_ownership)
        check_reprocess_admin(db, actor)
        if require(db, group_id, 'groups').get('frozen'):
            raise HTTPException(409, RESULTS_REVIEW_GUIDE)
        for page, selections in pending_updates:
            current = require(db, page['id'], 'pages')
            writable(db, 'pages', current)
            if current.get('excluded') or current.get('normalized_sha256') != page.get('normalized_sha256'):
                failed.append({'page_id': page['id'], 'reason': '页面已更新，请重新运行'})
                continue
            filtered = {k: v for k, v in selections.items() if k in allowed_question_ids}
            current['selections'] = {**current.get('selections', {}), **filtered}
            put(db, 'pages', current, actor)
            updated_count += 1
            succeeded_page_qids.setdefault(page['id'], set()).update(filtered.keys())
    return updated_count


def perform(job, progress):
    ownership = (job['id'], job['run_token'])
    payload = job.get('payload') or {}
    group_id = payload['group_id']
    target_sub_ids = list(dict.fromkeys(payload.get('submission_ids') or []))
    target_q_ids = list(dict.fromkeys(payload.get('question_ids') or [])) or None
    clear_overrides = bool(payload.get('clear_overrides'))

    with connect() as db:
        guard(db, ownership)
        check_reprocess_admin(db, job['actor'])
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
            all_pages = [p for bid in batches for p in find(db, 'pages', batch_id=bid)]
        pages = [p for p in all_pages if not p.get('excluded') and p.get('status') == 'recognized']

        templates_cache = {}
        alignments_cache = {}
        objective_q_ids = set()
        work_items = []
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
            objective_q_ids.update(q_ids)
            aid = page.get('alignment_request_id')
            if aid and aid not in alignments_cache:
                alignments_cache[aid] = get(db, aid, 'page-alignments') or {}
            work_items.append((page, tpl, alignments_cache.get(aid) or {}, q_ids))

    total = len(work_items)
    if total == 0:
        return {'updated_pages': 0, 'failed_pages': [], 'total_pages': 0, 'affected_submissions': 0, 'scope': 'selected' if target_sub_ids else 'all'}

    updated = 0
    failed = []
    pending_updates = []
    succeeded_page_qids = {}
    processed = 0
    max_workers = max(1, min(total, int(os.getenv('OMP_OBJECTIVE_WORKERS', str(min(8, max(4, (os.cpu_count() or 4) * 2)))))))

    def _run_one(item):
        page, tpl, alignment, q_ids = item
        selections = reprocess_page_omr(page, tpl, alignment)
        return page, selections, q_ids

    with ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix='omp-omr') as pool:
        futures = {pool.submit(_run_one, item): item[0] for item in work_items}
        for future in as_completed(futures):
            page = futures[future]
            processed += 1
            try:
                pg, selections, q_ids = future.result()
                pending_updates.append((pg, {k: v for k, v in selections.items() if k in q_ids}))
            except (ValueError, FileNotFoundError) as error:
                failed.append({'page_id': page['id'], 'reason': str(error)})
            if len(pending_updates) >= 20:
                updated += _flush_page_updates(ownership, group_id, job['actor'], pending_updates, failed, objective_q_ids, succeeded_page_qids)
                pending_updates.clear()
            progress(processed, total, '多线程重新识别客观题填涂')

    if pending_updates:
        updated += _flush_page_updates(ownership, group_id, job['actor'], pending_updates, failed, objective_q_ids, succeeded_page_qids)
        pending_updates.clear()

    affected_subs = 0
    sub_succeeded_qids = {}
    with connect() as db:
        guard(db, ownership)
        for sub in find(db, 'submissions', group_id=group_id):
            if sub.get('status') == 'absent':
                continue
            if target_sub_ids and sub['id'] not in target_sub_ids:
                continue
            qids_for_sub = set()
            has_updated_page = False
            for pid in sub.get('pages', []):
                if pid in succeeded_page_qids:
                    has_updated_page = True
                    qids_for_sub.update(succeeded_page_qids[pid])
            if has_updated_page:
                sub_succeeded_qids[sub['id']] = sorted(qids_for_sub)
        if sub_succeeded_qids:
            db.execute('BEGIN IMMEDIATE')
            guard(db, ownership)
            check_reprocess_admin(db, job['actor'])
            if require(db, group_id, 'groups').get('frozen'):
                raise HTTPException(409, RESULTS_REVIEW_GUIDE)
            for sid in sorted(sub_succeeded_qids):
                sub = get(db, sid, 'submissions')
                if not sub or sub.get('status') == 'absent':
                    continue
                tpl = templates_cache.get(sub.get('template_id')) or require(db, sub['template_id'], 'templates')
                qids = sub_succeeded_qids[sid]
                refresh_submission_after_omr(
                    db, sub, tpl, job['actor'],
                    clear_overrides=bool(clear_overrides and qids),
                    question_ids=qids if clear_overrides else target_q_ids,
                )
                affected_subs += 1

    return {
        'updated_pages': updated,
        'failed_pages': failed,
        'total_pages': total,
        'affected_submissions': affected_subs,
        'scope': 'selected' if target_sub_ids else 'all',
    }
