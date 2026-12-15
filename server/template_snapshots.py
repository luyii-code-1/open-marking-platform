"""Unified snapshot history and restore helpers for both exam templates and teacher templates."""
from copy import deepcopy
import hashlib
import json
import time
from uuid import uuid4

from fastapi import HTTPException

from .db import objects, put

SNAPSHOT_KIND = 'template-snapshots'
MILESTONE_TRIGGERS = {'manual', 'submit', 'approve', 'adopt', 'publish', 'restore_backup'}
MAX_SNAPSHOTS_PER_TARGET = 50


def snapshot_digest(definition: dict) -> str:
    return hashlib.sha256(json.dumps(definition or {}, sort_keys=True, ensure_ascii=False).encode('utf-8')).hexdigest()


def _meta_digest(meta: dict | None) -> str:
    return hashlib.sha256(json.dumps(meta or {}, sort_keys=True, ensure_ascii=False).encode('utf-8')).hexdigest()


def _all_for_target(db, *, scope: str, target_id: str) -> list[dict]:
    rows = [
        s for s in objects(db, SNAPSHOT_KIND)
        if s.get('scope') == scope and s.get('target_id') == target_id
    ]
    rows.sort(key=lambda s: (int(s.get('version_number') or 0), float(s.get('created_at') or 0)), reverse=True)
    return rows


def _summary(snap: dict) -> dict:
    return {k: v for k, v in snap.items() if k != 'definition'}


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
) -> dict:
    clean_def = deepcopy(definition or {})
    clean_meta = deepcopy(meta or {})
    digest = snapshot_digest(clean_def)
    meta_hash = _meta_digest(clean_meta)
    existing = _all_for_target(db, scope=scope, target_id=target_id)
    if dedupe and existing:
        latest = existing[0]
        if latest.get('digest') == digest and latest.get('meta_digest', _meta_digest(latest.get('meta'))) == meta_hash:
            return latest

    version_number = max((int(s.get('version_number') or 0) for s in existing), default=0) + 1
    questions = clean_def.get('questions') or []
    snap_id = str(uuid4())
    clean_label = str(label or '').strip()[:80]
    record = {
        'id': snap_id,
        'scope': scope,
        'target_id': target_id,
        'group_id': group_id,
        'version_number': version_number,
        'label': clean_label,
        'trigger': trigger,
        'digest': digest,
        'meta_digest': meta_hash,
        'actor_id': actor.get('id', ''),
        'actor_name': actor.get('name') or actor.get('username') or '系统',
        'created_at': time.time(),
        'name': clean_def.get('name') or clean_meta.get('name') or '未命名题卡',
        'paper': clean_def.get('paper', 'A4'),
        'sides': clean_def.get('sides', 2),
        'question_count': len(questions),
        'total_points': round(sum(float(q.get('points') or 0) for q in questions), 2),
        'meta': clean_meta,
        'definition': clean_def,
    }
    saved = put(db, SNAPSHOT_KIND, record, actor.get('id', ''))

    # Prune oldest automatic 'save' snapshots beyond cap, preserving milestone/manual entries.
    if len(existing) + 1 > MAX_SNAPSHOTS_PER_TARGET:
        auto_saves = [s for s in reversed(existing) if s.get('trigger') == 'save']
        excess = (len(existing) + 1) - MAX_SNAPSHOTS_PER_TARGET
        to_remove = [s['id'] for s in auto_saves[:excess]]
        if to_remove:
            placeholders = ','.join('?' for _ in to_remove)
            db.execute(f'UPDATE objects SET deleted=1 WHERE id IN ({placeholders})', to_remove)

    return saved


def list_snapshots(db, *, scope: str, target_id: str) -> list[dict]:
    return [_summary(s) for s in _all_for_target(db, scope=scope, target_id=target_id)]


def get_snapshot(db, snapshot_id: str, *, scope: str, target_id: str) -> dict:
    snap = next(
        (
            s for s in objects(db, SNAPSHOT_KIND)
            if s.get('id') == snapshot_id and s.get('scope') == scope and s.get('target_id') == target_id
        ),
        None,
    )
    if not snap:
        raise HTTPException(404, '未找到指定的历史版本快照')
    return snap
