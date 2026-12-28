"""Unified dual-line ('draft' + 'release') snapshot history helpers for exam and teacher templates."""
from copy import deepcopy
import hashlib
import json
import time
from uuid import uuid4

from fastapi import HTTPException

from .db import get, objects, put

SNAPSHOT_KIND = 'template-snapshots'
DRAFT_BRANCH = 'draft'
RELEASE_BRANCH = 'release'
VALID_BRANCHES = (DRAFT_BRANCH, RELEASE_BRANCH)

RELEASE_TRIGGERS = {'submit', 'approve', 'adopt', 'publish', 'merge_release'}
DRAFT_TRIGGERS = {'save', 'manual', 'fork', 'branch', 'checkout', 'restore_backup'}
MILESTONE_TRIGGERS = {
    'manual',
    'submit',
    'approve',
    'adopt',
    'publish',
    'merge_release',
    'fork',
    'restore_backup',
    'export_pdf',
    'branch',
    'checkout',
}

RELEASE_STATUS_LABELS = {
    'pending_review': '待审查',
    'approved': '审查通过',
    'rejected': '已退回',
    'published': '已发布',
    'superseded': '已替代',
}
MAX_SNAPSHOTS_PER_TARGET = 50
MAX_EXPORT_HISTORY = 20


def version_code_for_id(identifier: str) -> str:
    return str(identifier or '').replace('-', '')[:8].upper()


def snapshot_digest(definition: dict) -> str:
    return hashlib.sha256(json.dumps(definition or {}, sort_keys=True, ensure_ascii=False).encode('utf-8')).hexdigest()


def _meta_digest(meta: dict | None) -> str:
    return hashlib.sha256(json.dumps(meta or {}, sort_keys=True, ensure_ascii=False).encode('utf-8')).hexdigest()


def _actor_name(actor: dict | None) -> str:
    if not actor:
        return '系统'
    return str(actor.get('name') or actor.get('username') or '系统')


def classify_legacy_branch(raw_branch: str | None, trigger: str | None = None) -> str:
    """Classify any historical or incoming branch/trigger into 'draft' or 'release'."""
    clean = str(raw_branch or '').strip()
    if clean in VALID_BRANCHES:
        return clean
    if str(trigger or '').strip() in RELEASE_TRIGGERS:
        return RELEASE_BRANCH
    return DRAFT_BRANCH


def _normalize_branch(raw: str | None, fallback: str = DRAFT_BRANCH, trigger: str = 'save') -> str:
    clean = str(raw or '').strip()
    if clean in VALID_BRANCHES:
        return clean
    if str(trigger or '').strip() in RELEASE_TRIGGERS:
        return RELEASE_BRANCH
    if fallback in VALID_BRANCHES:
        return fallback
    return DRAFT_BRANCH


def _default_release_state_for_legacy(snap: dict) -> dict | None:
    trig = str(snap.get('trigger') or '').strip()
    raw_state = snap.get('release_state')
    if isinstance(raw_state, dict):
        review_status = raw_state.get('review_status')
        status_label = raw_state.get('status_label') or RELEASE_STATUS_LABELS.get(str(review_status or ''), '')
        return {
            'review_status': review_status,
            'status_label': status_label,
            'reviewed_at': raw_state.get('reviewed_at'),
            'reviewed_by': raw_state.get('reviewed_by'),
            'reviewed_by_name': str(raw_state.get('reviewed_by_name') or ''),
            'review_note': str(raw_state.get('review_note') or ''),
            'published_at': raw_state.get('published_at'),
            'published_by': raw_state.get('published_by'),
            'published_by_name': str(raw_state.get('published_by_name') or ''),
            'revision': raw_state.get('revision'),
            'export_count': int(raw_state.get('export_count') or snap.get('export_count') or 0),
            'last_exported_at': raw_state.get('last_exported_at') if raw_state.get('last_exported_at') is not None else snap.get('last_exported_at'),
            'last_exported_by': raw_state.get('last_exported_by') if raw_state.get('last_exported_by') is not None else snap.get('last_exported_by'),
            'last_exported_by_name': str(raw_state.get('last_exported_by_name') or snap.get('last_exported_by_name') or ''),
            'export_history': list(raw_state.get('export_history') or snap.get('export_history') or []),
            'adopted_template_id': raw_state.get('adopted_template_id'),
            'adopted_group_id': raw_state.get('adopted_group_id'),
            'adopted_project_id': raw_state.get('adopted_project_id'),
            'adopted_project_name': str(raw_state.get('adopted_project_name') or ''),
            'adopted_group_name': str(raw_state.get('adopted_group_name') or ''),
            'source_teacher_template_id': raw_state.get('source_teacher_template_id') or snap.get('source_teacher_template_id'),
            'source_commit_id': raw_state.get('source_commit_id') or snap.get('source_commit_id'),
            'superseded_by': raw_state.get('superseded_by') or snap.get('superseded_by'),
            'superseded_at': raw_state.get('superseded_at') if raw_state.get('superseded_at') is not None else snap.get('superseded_at'),
            'previous_review_status': raw_state.get('previous_review_status'),
            'previous_status_label': raw_state.get('previous_status_label'),
        }

    legacy_status_map = {
        'submit': 'pending_review',
        'approve': 'approved',
        'publish': 'published',
        'adopt': 'published',
        'merge_release': 'pending_review',
    }
    inferred = legacy_status_map.get(trig)
    if inferred is None:
        return None
    return {
        'review_status': inferred,
        'status_label': RELEASE_STATUS_LABELS.get(inferred, ''),
        'reviewed_at': snap.get('created_at') if inferred == 'approved' else None,
        'reviewed_by': snap.get('actor_id') if inferred == 'approved' else None,
        'reviewed_by_name': str(snap.get('actor_name') or '') if inferred == 'approved' else '',
        'review_note': '',
        'published_at': snap.get('created_at') if inferred == 'published' else None,
        'published_by': snap.get('actor_id') if inferred == 'published' else None,
        'published_by_name': str(snap.get('actor_name') or '') if inferred == 'published' else '',
        'revision': snap.get('revision'),
        'export_count': int(snap.get('export_count') or 0),
        'last_exported_at': snap.get('last_exported_at'),
        'last_exported_by': snap.get('last_exported_by'),
        'last_exported_by_name': str(snap.get('last_exported_by_name') or ''),
        'export_history': list(snap.get('export_history') or []),
        'adopted_template_id': snap.get('adopted_template_id'),
        'adopted_group_id': snap.get('adopted_group_id') or snap.get('group_id'),
        'adopted_project_id': snap.get('adopted_project_id'),
        'adopted_project_name': str(snap.get('adopted_project_name') or ''),
        'adopted_group_name': str(snap.get('adopted_group_name') or ''),
        'source_teacher_template_id': snap.get('source_teacher_template_id'),
        'source_commit_id': snap.get('source_commit_id'),
        'superseded_by': snap.get('superseded_by'),
        'superseded_at': snap.get('superseded_at'),
        'previous_review_status': None,
        'previous_status_label': None,
    }


def _all_for_target(db, *, scope: str, target_id: str) -> list[dict]:
    rows = [
        json.loads(raw)
        for (raw,) in db.execute(
            "SELECT body FROM objects WHERE kind=? AND deleted=0 "
            "AND json_extract(body,'$.scope')=? AND json_extract(body,'$.target_id')=?",
            (SNAPSHOT_KIND, scope, target_id),
        ).fetchall()
    ]
    rows.sort(key=lambda s: (int(s.get('version_number') or 0), float(s.get('created_at') or 0)), reverse=True)
    return rows


def _summary(snap: dict) -> dict:
    item = {k: v for k, v in snap.items() if k != 'definition'}
    if not item.get('version_code') and item.get('id'):
        item['version_code'] = version_code_for_id(item['id'])
    raw_branch = str(snap.get('branch') or '').strip()
    trigger = str(snap.get('trigger') or 'save').strip()
    branch = classify_legacy_branch(raw_branch, trigger)
    item['branch'] = branch
    if raw_branch and raw_branch not in VALID_BRANCHES:
        item['legacy_branch'] = raw_branch

    rel_state = _default_release_state_for_legacy(snap) if (branch == RELEASE_BRANCH or isinstance(snap.get('release_state'), dict)) else None
    item['release_state'] = rel_state
    if rel_state is not None:
        item['review_status'] = rel_state.get('review_status')
        item['status_label'] = rel_state.get('status_label') or ''
        item['export_count'] = int(rel_state.get('export_count') or 0)
        item['last_exported_at'] = rel_state.get('last_exported_at')
        item['last_exported_by'] = rel_state.get('last_exported_by')
        item['last_exported_by_name'] = rel_state.get('last_exported_by_name') or ''
        item['export_history'] = list(rel_state.get('export_history') or [])
        item['revision'] = rel_state.get('revision')
    else:
        item['review_status'] = None
        item['status_label'] = ''
        item['export_count'] = int(snap.get('export_count') or 0)
        item['last_exported_at'] = snap.get('last_exported_at')
        item['last_exported_by'] = snap.get('last_exported_by')
        item['last_exported_by_name'] = str(snap.get('last_exported_by_name') or '')
        item['export_history'] = list(snap.get('export_history') or [])
    return item


def _auto_save_cap(db) -> int:
    try:
        from .template_version_settings import read_settings
        cap = int(read_settings(db).get('max_auto_snapshots_per_target') or MAX_SNAPSHOTS_PER_TARGET)
        return max(10, min(200, cap))
    except Exception:
        return MAX_SNAPSHOTS_PER_TARGET


def _prune_auto_saves(db, existing: list[dict], *, trigger: str) -> None:
    cap = _auto_save_cap(db)
    auto_saves = [s for s in reversed(existing) if s.get('trigger') == 'save' and classify_legacy_branch(s.get('branch'), s.get('trigger')) == DRAFT_BRANCH]
    auto_count = len(auto_saves) + (1 if trigger == 'save' else 0)
    if auto_count > cap:
        excess = auto_count - cap
        to_remove = [s['id'] for s in auto_saves[:excess]]
        if to_remove:
            placeholders = ','.join('?' for _ in to_remove)
            db.execute(f'UPDATE objects SET deleted=1 WHERE id IN ({placeholders})', to_remove)


def latest_snapshot(db, *, scope: str, target_id: str, branch: str | None = None) -> dict | None:
    rows = _all_for_target(db, scope=scope, target_id=target_id)
    if not rows:
        return None
    if branch is None:
        return rows[0]
    target_branch = DRAFT_BRANCH if branch == DRAFT_BRANCH else RELEASE_BRANCH
    for row in rows:
        if classify_legacy_branch(row.get('branch'), row.get('trigger')) == target_branch:
            return row
    return None


def latest_draft_commit(db, *, scope: str, target_id: str) -> dict | None:
    return latest_snapshot(db, scope=scope, target_id=target_id, branch=DRAFT_BRANCH)


def latest_release_commit(db, *, scope: str, target_id: str) -> dict | None:
    return latest_snapshot(db, scope=scope, target_id=target_id, branch=RELEASE_BRANCH)


def _new_release_state(
    *,
    review_status: str = 'pending_review',
    status_label: str | None = None,
    source_teacher_template_id: str | None = None,
    source_commit_id: str | None = None,
    extra: dict | None = None,
) -> dict:
    resolved_status = review_status if review_status in RELEASE_STATUS_LABELS else 'pending_review'
    state = {
        'review_status': resolved_status,
        'status_label': str(status_label if status_label is not None else RELEASE_STATUS_LABELS.get(resolved_status, '')).strip()[:40],
        'reviewed_at': None,
        'reviewed_by': None,
        'reviewed_by_name': '',
        'review_note': '',
        'published_at': None,
        'published_by': None,
        'published_by_name': '',
        'revision': None,
        'export_count': 0,
        'last_exported_at': None,
        'last_exported_by': None,
        'last_exported_by_name': '',
        'export_history': [],
        'adopted_template_id': None,
        'adopted_group_id': None,
        'adopted_project_id': None,
        'adopted_project_name': '',
        'adopted_group_name': '',
        'source_teacher_template_id': source_teacher_template_id,
        'source_commit_id': source_commit_id,
        'superseded_by': None,
        'superseded_at': None,
        'previous_review_status': None,
        'previous_status_label': None,
    }
    if extra:
        for key, value in extra.items():
            if value is not None or key in state:
                state[key] = value
    if not state.get('status_label') and state.get('review_status') in RELEASE_STATUS_LABELS:
        state['status_label'] = RELEASE_STATUS_LABELS[state['review_status']]
    return state


def create_snapshot(
    db,
    *,
    scope: str,
    target_id: str,
    group_id: str | None = None,
    definition: dict,
    meta: dict | None = None,
    trigger: str = 'manual',
    label: str = '',
    actor: dict,
    dedupe: bool = False,
    parent_id: str | None = None,
    branch: str | None = None,
    merged_from_id: str | None = None,
    source_commit_id: str | None = None,
    forked_from_id: str | None = None,
    source_teacher_template_id: str | None = None,
    release_state: dict | None = None,
) -> dict:
    clean_def = deepcopy(definition or {})
    clean_meta = deepcopy(meta or {})
    digest = snapshot_digest(clean_def)
    meta_hash = _meta_digest(clean_meta)
    existing = _all_for_target(db, scope=scope, target_id=target_id)
    resolved_branch = _normalize_branch(branch, fallback=DRAFT_BRANCH, trigger=trigger)
    same_branch_rows = [
        s for s in existing
        if classify_legacy_branch(s.get('branch'), s.get('trigger')) == resolved_branch
    ]
    if dedupe and same_branch_rows:
        latest = same_branch_rows[0]
        if latest.get('digest') == digest and latest.get('meta_digest', _meta_digest(latest.get('meta'))) == meta_hash:
            if not latest.get('version_code') and latest.get('id'):
                latest = {**latest, 'version_code': version_code_for_id(latest['id'])}
            return latest

    version_number = max((int(s.get('version_number') or 0) for s in existing), default=0) + 1
    questions = clean_def.get('questions') or []
    snap_id = str(uuid4())
    version_code = version_code_for_id(snap_id)
    clean_label = str(label or '').strip()[:80]
    if parent_id is not None:
        resolved_parent = parent_id
    elif resolved_branch == RELEASE_BRANCH:
        resolved_parent = same_branch_rows[0]['id'] if same_branch_rows else None
    else:
        resolved_parent = same_branch_rows[0]['id'] if same_branch_rows else (existing[0]['id'] if existing else None)

    record = {
        'id': snap_id,
        'version_code': version_code,
        'parent_id': resolved_parent,
        'branch': resolved_branch,
        'scope': scope,
        'target_id': target_id,
        'group_id': group_id,
        'version_number': version_number,
        'label': clean_label,
        'trigger': trigger,
        'digest': digest,
        'meta_digest': meta_hash,
        'actor_id': actor.get('id', ''),
        'actor_name': _actor_name(actor),
        'created_at': time.time(),
        'name': clean_def.get('name') or clean_meta.get('name') or '未命名题卡',
        'paper': clean_def.get('paper', 'A4'),
        'sides': clean_def.get('sides', 2),
        'question_count': len(questions),
        'total_points': round(sum(float(q.get('points') or 0) for q in questions), 2),
        'meta': clean_meta,
        'definition': clean_def,
    }
    if merged_from_id is not None:
        record['merged_from_id'] = merged_from_id
    if source_commit_id is not None:
        record['source_commit_id'] = source_commit_id
    if forked_from_id is not None:
        record['forked_from_id'] = forked_from_id
    if source_teacher_template_id is not None:
        record['source_teacher_template_id'] = source_teacher_template_id
    if resolved_branch == RELEASE_BRANCH:
        record['release_state'] = (
            deepcopy(release_state)
            if isinstance(release_state, dict)
            else _new_release_state(
                review_status='pending_review' if trigger in ('submit', 'merge_release') else ('approved' if trigger == 'approve' else 'published'),
                source_teacher_template_id=source_teacher_template_id,
                source_commit_id=source_commit_id or merged_from_id,
            )
        )
        record['export_count'] = int(record['release_state'].get('export_count') or 0)
    else:
        record['export_count'] = 0

    saved = put(db, SNAPSHOT_KIND, record, actor.get('id', ''))
    _prune_auto_saves(db, existing, trigger=trigger)
    return saved


def merge_draft_to_release(
    db,
    *,
    scope: str,
    target_id: str,
    group_id: str | None = None,
    definition: dict,
    meta: dict | None = None,
    actor: dict,
    label: str = '',
    trigger: str = 'merge_release',
    review_status: str = 'pending_review',
    status_label: str | None = None,
    source_draft_id: str | None = None,
    source_teacher_template_id: str | None = None,
    source_commit_id: str | None = None,
    extra_release_state: dict | None = None,
) -> dict:
    """Replace the release branch with the given draft snapshot (replacement merge, not 3-way merge)."""
    existing = _all_for_target(db, scope=scope, target_id=target_id)
    prev_release = next(
        (s for s in existing if classify_legacy_branch(s.get('branch'), s.get('trigger')) == RELEASE_BRANCH),
        None,
    )
    latest_draft = next(
        (s for s in existing if classify_legacy_branch(s.get('branch'), s.get('trigger')) == DRAFT_BRANCH),
        None,
    )
    resolved_src_draft = source_draft_id if source_draft_id is not None else (latest_draft['id'] if latest_draft else None)
    resolved_src_commit = source_commit_id if source_commit_id is not None else resolved_src_draft
    rel_state = _new_release_state(
        review_status=review_status,
        status_label=status_label,
        source_teacher_template_id=source_teacher_template_id,
        source_commit_id=resolved_src_commit,
        extra=extra_release_state,
    )
    created = create_snapshot(
        db,
        scope=scope,
        target_id=target_id,
        group_id=group_id,
        definition=definition,
        meta=meta,
        trigger=trigger,
        label=label or rel_state['status_label'] or '合并至发布分支',
        actor=actor,
        dedupe=False,
        parent_id=prev_release['id'] if prev_release else None,
        branch=RELEASE_BRANCH,
        merged_from_id=resolved_src_draft,
        source_commit_id=resolved_src_commit,
        source_teacher_template_id=source_teacher_template_id,
        release_state=rel_state,
    )
    if prev_release:
        prev_state = _default_release_state_for_legacy(prev_release) or _new_release_state(review_status='pending_review')
        if prev_state.get('review_status') != 'superseded':
            prev_state['previous_review_status'] = prev_state.get('review_status')
            prev_state['previous_status_label'] = prev_state.get('status_label')
            prev_state['review_status'] = 'superseded'
            prev_state['status_label'] = RELEASE_STATUS_LABELS['superseded']
            prev_state['superseded_by'] = created['id']
            prev_state['superseded_at'] = created.get('created_at') or time.time()
            updated_prev = {
                **prev_release,
                'branch': RELEASE_BRANCH,
                'release_state': prev_state,
                'superseded_by': created['id'],
                'superseded_at': prev_state['superseded_at'],
            }
            put(db, SNAPSHOT_KIND, updated_prev, actor.get('id', ''))
    return created


def fork_to_draft(
    db,
    *,
    scope: str,
    target_id: str,
    group_id: str | None = None,
    definition: dict,
    meta: dict | None = None,
    actor: dict,
    label: str = '',
    source_release_id: str | None = None,
) -> dict:
    """Fork a release (or specified) commit back onto the draft branch as a single 'fork' commit."""
    if source_release_id is None:
        source_snap = latest_release_commit(db, scope=scope, target_id=target_id) or latest_snapshot(db, scope=scope, target_id=target_id)
        source_id = source_snap['id'] if source_snap else None
    else:
        source_id = source_release_id
    return create_snapshot(
        db,
        scope=scope,
        target_id=target_id,
        group_id=group_id,
        definition=definition,
        meta=meta,
        trigger='fork',
        label=label or '修订 Fork 至草稿',
        actor=actor,
        dedupe=False,
        parent_id=source_id,
        branch=DRAFT_BRANCH,
        forked_from_id=source_id,
    )


def update_release_commit_attributes(
    db,
    scope: str,
    target_id: str,
    *,
    commit_id: str | None = None,
    expected_digest: str | None = None,
    review_status: str | None = None,
    status_label: str | None = None,
    actor: dict | None = None,
    review_note: str | None = None,
    reviewed_at: float | None = None,
    reviewed_by: str | None = None,
    reviewed_by_name: str | None = None,
    published_at: float | None = None,
    published_by: str | None = None,
    published_by_name: str | None = None,
    revision: int | None = None,
    adopted_template_id: str | None = None,
    adopted_group_id: str | None = None,
    adopted_project_id: str | None = None,
    adopted_project_name: str | None = None,
    adopted_group_name: str | None = None,
    source_teacher_template_id: str | None = None,
    source_commit_id: str | None = None,
    superseded_by: str | None = None,
    superseded_at: float | None = None,
    extra_fields: dict | None = None,
) -> dict | None:
    """Modify metadata/status attributes on an existing release commit in place without creating a new commit."""
    if commit_id:
        snap = get(db, commit_id, SNAPSHOT_KIND)
        if not snap or snap.get('scope') != scope or snap.get('target_id') != target_id:
            return None
    else:
        snap = latest_release_commit(db, scope=scope, target_id=target_id)
    if not snap:
        return None
    if expected_digest is not None and snap.get('digest') != expected_digest:
        return None

    rel_state = _default_release_state_for_legacy(snap) or _new_release_state(review_status='pending_review')
    if review_status is not None:
        if review_status == 'superseded' and rel_state.get('review_status') != 'superseded':
            rel_state['previous_review_status'] = rel_state.get('review_status')
            rel_state['previous_status_label'] = rel_state.get('status_label')
        rel_state['review_status'] = review_status
        rel_state['status_label'] = (
            str(status_label).strip()[:40]
            if status_label is not None
            else RELEASE_STATUS_LABELS.get(review_status, rel_state.get('status_label') or '')
        )
    elif status_label is not None:
        rel_state['status_label'] = str(status_label).strip()[:40]

    if review_note is not None:
        rel_state['review_note'] = str(review_note)[:500]
    if reviewed_at is not None:
        rel_state['reviewed_at'] = reviewed_at
    if reviewed_by is not None:
        rel_state['reviewed_by'] = reviewed_by
    if reviewed_by_name is not None:
        rel_state['reviewed_by_name'] = str(reviewed_by_name)
    elif reviewed_by is not None and actor:
        rel_state['reviewed_by_name'] = _actor_name(actor)

    if published_at is not None:
        rel_state['published_at'] = published_at
    if published_by is not None:
        rel_state['published_by'] = published_by
    if published_by_name is not None:
        rel_state['published_by_name'] = str(published_by_name)
    elif published_by is not None and actor:
        rel_state['published_by_name'] = _actor_name(actor)

    if revision is not None:
        rel_state['revision'] = int(revision)
    if adopted_template_id is not None:
        rel_state['adopted_template_id'] = adopted_template_id
    if adopted_group_id is not None:
        rel_state['adopted_group_id'] = adopted_group_id
    if adopted_project_id is not None:
        rel_state['adopted_project_id'] = adopted_project_id
    if adopted_project_name is not None:
        rel_state['adopted_project_name'] = str(adopted_project_name)
    if adopted_group_name is not None:
        rel_state['adopted_group_name'] = str(adopted_group_name)
    if source_teacher_template_id is not None:
        rel_state['source_teacher_template_id'] = source_teacher_template_id
    if source_commit_id is not None:
        rel_state['source_commit_id'] = source_commit_id
    if superseded_by is not None:
        rel_state['superseded_by'] = superseded_by
    if superseded_at is not None:
        rel_state['superseded_at'] = superseded_at
    if extra_fields:
        rel_state.update(extra_fields)

    updated = {
        **snap,
        'branch': RELEASE_BRANCH,
        'release_state': rel_state,
    }
    if adopted_group_id is not None:
        updated['group_id'] = adopted_group_id
    if source_teacher_template_id is not None:
        updated['source_teacher_template_id'] = source_teacher_template_id
    if source_commit_id is not None:
        updated['source_commit_id'] = source_commit_id
    if superseded_by is not None:
        updated['superseded_by'] = superseded_by
    if superseded_at is not None:
        updated['superseded_at'] = superseded_at
    if not updated.get('version_code') and updated.get('id'):
        updated['version_code'] = version_code_for_id(updated['id'])

    return put(db, SNAPSHOT_KIND, updated, (actor or {}).get('id', ''))


def resolve_export_target_commit(
    db,
    *,
    scope: str,
    target_id: str,
    definition: dict | None = None,
    prefer_release: bool = False,
    commit_id: str | None = None,
) -> dict | None:
    """Resolve the existing commit that a PDF export belongs to without creating any new commit."""
    if commit_id:
        snap = get(db, commit_id, SNAPSHOT_KIND)
        if snap and snap.get('scope') == scope and snap.get('target_id') == target_id:
            return snap
        return None
    rows = _all_for_target(db, scope=scope, target_id=target_id)
    if not rows:
        return None
    rel = next((s for s in rows if classify_legacy_branch(s.get('branch'), s.get('trigger')) == RELEASE_BRANCH), None)
    drf = next((s for s in rows if classify_legacy_branch(s.get('branch'), s.get('trigger')) == DRAFT_BRANCH), None)
    cur_digest = snapshot_digest(definition) if definition is not None else None

    if prefer_release and rel is not None:
        if cur_digest is None or rel.get('digest') == cur_digest:
            return rel
        if drf is not None and drf.get('digest') == cur_digest:
            return drf
        return rel

    if cur_digest is not None:
        if drf is not None and drf.get('digest') == cur_digest:
            return drf
        if rel is not None and rel.get('digest') == cur_digest:
            return rel
    return rows[0]


def increment_commit_export_metadata(
    db,
    *,
    scope: str,
    target_id: str,
    commit_id: str,
    actor: dict,
    status_label: str = '',
    exported_at: float | None = None,
) -> dict | None:
    """Atomically increment export_count and update export history on an existing commit in place."""
    snap = get(db, commit_id, SNAPSHOT_KIND)
    if not snap or snap.get('scope') != scope or snap.get('target_id') != target_id:
        return None
    now = time.time() if exported_at is None else exported_at
    actor_id = str(actor.get('id') or '')
    actor_name = _actor_name(actor)
    entry = {
        'at': now,
        'by': actor_id,
        'by_name': actor_name,
        'status_label': str(status_label or '').strip()[:40],
        'inline': False,
    }

    branch = classify_legacy_branch(snap.get('branch'), snap.get('trigger'))
    if branch == RELEASE_BRANCH or isinstance(snap.get('release_state'), dict):
        rel_state = _default_release_state_for_legacy(snap) or _new_release_state(review_status='published')
        count = int(rel_state.get('export_count') or snap.get('export_count') or 0) + 1
        history = [entry, *list(rel_state.get('export_history') or snap.get('export_history') or [])][:MAX_EXPORT_HISTORY]
        rel_state.update({
            'export_count': count,
            'last_exported_at': now,
            'last_exported_by': actor_id,
            'last_exported_by_name': actor_name,
            'export_history': history,
        })
        updated = {
            **snap,
            'release_state': rel_state,
            'export_count': count,
            'last_exported_at': now,
            'last_exported_by': actor_id,
            'last_exported_by_name': actor_name,
            'export_history': history,
        }
    else:
        count = int(snap.get('export_count') or 0) + 1
        history = [entry, *list(snap.get('export_history') or [])][:MAX_EXPORT_HISTORY]
        updated = {
            **snap,
            'export_count': count,
            'last_exported_at': now,
            'last_exported_by': actor_id,
            'last_exported_by_name': actor_name,
            'export_history': history,
        }

    if not updated.get('version_code') and updated.get('id'):
        updated['version_code'] = version_code_for_id(updated['id'])
    return put(db, SNAPSHOT_KIND, updated, actor_id)


def prepare_pdf_export_snapshot(
    db,
    *,
    scope: str,
    target_id: str,
    group_id: str | None = None,
    definition: dict,
    meta: dict | None = None,
    status_label: str = '',
    actor: dict,
    record_snapshot: bool = True,
    inline: bool = False,
    prefer_release: bool = False,
    commit_id: str | None = None,
) -> dict:
    """Resolve the existing commit stamp for a PDF export without creating a commit or mutating DB."""
    clean_def = deepcopy(definition or {})
    digest = snapshot_digest(clean_def)
    clean_status = str(status_label or '').strip()[:40]
    now = time.time()
    target = resolve_export_target_commit(
        db,
        scope=scope,
        target_id=target_id,
        definition=clean_def,
        prefer_release=prefer_release,
        commit_id=commit_id,
    )
    if target is None:
        return {
            'reused': True,
            'record_snapshot': bool(record_snapshot),
            'inline': bool(inline),
            'pending_record': None,
            'pending_update': None,
            'stamp': {
                'code': digest[:8].upper(),
                'version_number': None,
                'status_label': clean_status,
                'exported_at': now,
                'snapshot_id': None,
                'branch': RELEASE_BRANCH if prefer_release else DRAFT_BRANCH,
                'export_count': 0,
                'inline': bool(inline),
            },
        }

    code = target.get('version_code') or version_code_for_id(target['id'])
    branch = classify_legacy_branch(target.get('branch'), target.get('trigger'))
    rel_state = _default_release_state_for_legacy(target) if branch == RELEASE_BRANCH else None
    cur_count = int((rel_state or {}).get('export_count') or target.get('export_count') or 0)
    should_increment = bool(record_snapshot and not inline)
    return {
        'reused': not should_increment,
        'record_snapshot': bool(record_snapshot),
        'inline': bool(inline),
        'pending_record': None,
        'pending_update': (
            {
                'scope': scope,
                'target_id': target_id,
                'commit_id': target['id'],
                'status_label': clean_status,
                'exported_at': now,
            }
            if should_increment
            else None
        ),
        'stamp': {
            'code': code,
            'version_number': target.get('version_number'),
            'status_label': clean_status,
            'exported_at': now,
            'snapshot_id': target['id'],
            'branch': branch,
            'export_count': cur_count + (1 if should_increment else 0),
            'inline': bool(inline),
        },
    }


def commit_pdf_export_snapshot(db, prepared: dict, actor: dict) -> dict:
    """Apply in-place export_count/last_exported metadata update after PDF rendering succeeds (no new commit)."""
    stamp = dict((prepared or {}).get('stamp') or {})
    update = (prepared or {}).get('pending_update')
    if not update or not (prepared or {}).get('record_snapshot') or (prepared or {}).get('inline'):
        return {**stamp, '_changed': False}
    updated = increment_commit_export_metadata(
        db,
        scope=update['scope'],
        target_id=update['target_id'],
        commit_id=update['commit_id'],
        actor=actor,
        status_label=update.get('status_label') or '',
        exported_at=update.get('exported_at'),
    )
    if updated is not None:
        branch = classify_legacy_branch(updated.get('branch'), updated.get('trigger'))
        rel_state = _default_release_state_for_legacy(updated) if branch == RELEASE_BRANCH else None
        stamp['export_count'] = int((rel_state or {}).get('export_count') or updated.get('export_count') or 0)
        stamp['snapshot_id'] = updated['id']
        stamp['code'] = updated.get('version_code') or version_code_for_id(updated['id'])
        stamp['version_number'] = updated.get('version_number')
    return {**stamp, '_changed': False}


def record_pdf_export_snapshot(
    db,
    *,
    scope: str,
    target_id: str,
    group_id: str | None = None,
    definition: dict,
    meta: dict | None = None,
    status_label: str = '',
    actor: dict,
    record_snapshot: bool = True,
    inline: bool = False,
    prefer_release: bool = False,
    commit_id: str | None = None,
) -> dict:
    """Update export metadata on the current matching commit in place without creating an export_pdf commit."""
    prepared = prepare_pdf_export_snapshot(
        db,
        scope=scope,
        target_id=target_id,
        group_id=group_id,
        definition=definition,
        meta=meta,
        status_label=status_label,
        actor=actor,
        record_snapshot=record_snapshot,
        inline=inline,
        prefer_release=prefer_release,
        commit_id=commit_id,
    )
    return commit_pdf_export_snapshot(db, prepared, actor)


def list_snapshots(db, *, scope: str, target_id: str) -> list[dict]:
    rows = _all_for_target(db, scope=scope, target_id=target_id)
    # Chronological oldest->newest to infer implicit branch-local parent_id for legacy snapshots
    chrono = list(reversed(rows))
    inferred_parent: dict[str, str | None] = {}
    prev_by_branch: dict[str, str | None] = {DRAFT_BRANCH: None, RELEASE_BRANCH: None}
    prev_any: str | None = None
    for s in chrono:
        sid = s['id']
        b = classify_legacy_branch(s.get('branch'), s.get('trigger'))
        if 'parent_id' in s:
            inferred_parent[sid] = s['parent_id']
        else:
            inferred_parent[sid] = prev_by_branch[b] if prev_by_branch[b] is not None else prev_any
        prev_by_branch[b] = sid
        prev_any = sid

    head_id = rows[0]['id'] if rows else None
    branch_heads: dict[str, str] = {}
    for s in rows:
        b = classify_legacy_branch(s.get('branch'), s.get('trigger'))
        branch_heads.setdefault(b, s['id'])

    result = []
    for s in rows:
        item = _summary(s)
        item['parent_id'] = inferred_parent.get(s['id'])
        item['is_head'] = (s['id'] == head_id)
        item['is_branch_head'] = (s['id'] == branch_heads.get(item['branch']))
        result.append(item)
    return result


def diff_snapshots(base_def: dict | None, target_def: dict | None) -> dict:
    """Compute a concise structural diff between two template definitions."""
    b = base_def or {}
    t = target_def or {}
    meta_changes: list[str] = []
    meta_labels = (
        ('name', '标题'),
        ('paper', '纸型'),
        ('sides', '面数'),
        ('sheet_columns', '分栏'),
        ('font_size', '字号'),
        ('leading', '行距'),
    )
    for key, label in meta_labels:
        bv, tv = b.get(key), t.get(key)
        if bv != tv:
            meta_changes.append(f'{label}: {bv} → {tv}')

    def _q_key(q: dict) -> str:
        return str(q.get('print_label') or q.get('number') or q.get('id') or '')

    b_qs = {_q_key(q): q for q in (b.get('questions') or []) if isinstance(q, dict)}
    t_qs = {_q_key(q): q for q in (t.get('questions') or []) if isinstance(q, dict)}
    added = [k for k in t_qs if k not in b_qs]
    removed = [k for k in b_qs if k not in t_qs]
    modified: list[dict] = []
    for k in t_qs:
        if k not in b_qs:
            continue
        bq, tq = b_qs[k], t_qs[k]
        changes: list[str] = []
        if bq.get('points') != tq.get('points'):
            changes.append(f"分值 {bq.get('points')}→{tq.get('points')}")
        if bq.get('type') != tq.get('type'):
            changes.append(f"题型 {bq.get('type')}→{tq.get('type')}")
        if (bq.get('content_html') or '') != (tq.get('content_html') or ''):
            changes.append('题干/填空变动')
        if (bq.get('regions') or []) != (tq.get('regions') or []):
            changes.append('答题区位置/尺寸变动')
        if (bq.get('answer') or []) != (tq.get('answer') or []):
            changes.append('参考答案变动')
        if changes:
            modified.append({'question': k, 'changes': changes})

    b_pts = round(sum(float(q.get('points') or 0) for q in b_qs.values()), 2)
    t_pts = round(sum(float(q.get('points') or 0) for q in t_qs.values()), 2)
    return {
        'meta_changes': meta_changes,
        'added_questions': added,
        'removed_questions': removed,
        'modified_questions': modified,
        'question_delta': len(t_qs) - len(b_qs),
        'points_delta': round(t_pts - b_pts, 2),
        'notes_changed': (b.get('print_notes') or []) != (t.get('print_notes') or []),
    }


def get_snapshot(db, snapshot_id: str, *, scope: str, target_id: str) -> dict:
    snap = get(db, snapshot_id, SNAPSHOT_KIND)
    if not snap or snap.get('scope') != scope or snap.get('target_id') != target_id:
        raise HTTPException(404, '未找到指定的历史版本快照')
    if not snap.get('version_code') and snap.get('id'):
        snap = {**snap, 'version_code': version_code_for_id(snap['id'])}
    return snap
