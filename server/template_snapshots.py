"""Unified snapshot history and restore helpers for both exam templates and teacher templates."""
from copy import deepcopy
import hashlib
import json
import time
from uuid import uuid4

from fastapi import HTTPException

from .db import get, objects, put

SNAPSHOT_KIND = 'template-snapshots'
MILESTONE_TRIGGERS = {'manual', 'submit', 'approve', 'adopt', 'publish', 'restore_backup', 'export_pdf', 'branch', 'checkout'}
MAX_SNAPSHOTS_PER_TARGET = 50


def version_code_for_id(identifier: str) -> str:
    return str(identifier or '').replace('-', '')[:8].upper()


def snapshot_digest(definition: dict) -> str:
    return hashlib.sha256(json.dumps(definition or {}, sort_keys=True, ensure_ascii=False).encode('utf-8')).hexdigest()


def _meta_digest(meta: dict | None) -> str:
    return hashlib.sha256(json.dumps(meta or {}, sort_keys=True, ensure_ascii=False).encode('utf-8')).hexdigest()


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
    if not item.get('branch'):
        item['branch'] = 'main'
    return item


def _normalize_branch(raw: str | None, fallback: str = 'main') -> str:
    clean = str(raw or '').strip()[:32]
    return clean or fallback


def _auto_save_cap(db) -> int:
    try:
        from .template_version_settings import read_settings
        cap = int(read_settings(db).get('max_auto_snapshots_per_target') or MAX_SNAPSHOTS_PER_TARGET)
        return max(10, min(200, cap))
    except Exception:
        return MAX_SNAPSHOTS_PER_TARGET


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
) -> dict:
    clean_def = deepcopy(definition or {})
    clean_meta = deepcopy(meta or {})
    digest = snapshot_digest(clean_def)
    meta_hash = _meta_digest(clean_meta)
    existing = _all_for_target(db, scope=scope, target_id=target_id)
    if dedupe and existing:
        latest = existing[0]
        if latest.get('digest') == digest and latest.get('meta_digest', _meta_digest(latest.get('meta'))) == meta_hash:
            if not latest.get('version_code') and latest.get('id'):
                latest = {**latest, 'version_code': version_code_for_id(latest['id'])}
            return latest

    version_number = max((int(s.get('version_number') or 0) for s in existing), default=0) + 1
    questions = clean_def.get('questions') or []
    snap_id = str(uuid4())
    version_code = version_code_for_id(snap_id)
    clean_label = str(label or '').strip()[:80]
    resolved_parent = parent_id if parent_id is not None else (existing[0]['id'] if existing else None)
    inherited_branch = existing[0].get('branch') if existing else 'main'
    resolved_branch = _normalize_branch(branch, fallback=_normalize_branch(inherited_branch))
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
    cap = _auto_save_cap(db)
    auto_saves = [s for s in reversed(existing) if s.get('trigger') == 'save']
    if trigger == 'save':
        auto_count = len(auto_saves) + 1
    else:
        auto_count = len(auto_saves)
    if auto_count > cap:
        excess = auto_count - cap
        to_remove = [s['id'] for s in auto_saves[:excess]]
        if to_remove:
            placeholders = ','.join('?' for _ in to_remove)
            db.execute(f'UPDATE objects SET deleted=1 WHERE id IN ({placeholders})', to_remove)

    return saved


def _prune_auto_saves(db, existing: list[dict], *, trigger: str) -> None:
    cap = _auto_save_cap(db)
    auto_saves = [s for s in reversed(existing) if s.get('trigger') == 'save']
    auto_count = len(auto_saves) + (1 if trigger == 'save' else 0)
    if auto_count > cap:
        excess = auto_count - cap
        to_remove = [s['id'] for s in auto_saves[:excess]]
        if to_remove:
            placeholders = ','.join('?' for _ in to_remove)
            db.execute(f'UPDATE objects SET deleted=1 WHERE id IN ({placeholders})', to_remove)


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
) -> dict:
    """Pre-compute export_pdf stamp & pending snapshot without mutating the database."""
    clean_def = deepcopy(definition or {})
    clean_meta = deepcopy(meta or {})
    digest = snapshot_digest(clean_def)
    meta_hash = _meta_digest(clean_meta)
    clean_status = str(status_label or '').strip()[:40]
    label = f"导出PDF（{clean_status}）" if clean_status else '导出PDF'

    if not record_snapshot:
        return {
            'reused': True,
            'record_snapshot': False,
            'pending_record': None,
            'stamp': {
                'code': digest[:8].upper(),
                'version_number': None,
                'status_label': clean_status,
                'exported_at': time.time(),
                'snapshot_id': None,
            },
        }

    existing = _all_for_target(db, scope=scope, target_id=target_id)
    if existing:
        latest = existing[0]
        if (
            latest.get('trigger') == 'export_pdf'
            and latest.get('digest') == digest
            and latest.get('meta_digest', _meta_digest(latest.get('meta'))) == meta_hash
            and latest.get('label') == label
        ):
            code = latest.get('version_code') or version_code_for_id(latest['id'])
            return {
                'reused': True,
                'record_snapshot': True,
                'pending_record': None,
                'stamp': {
                    'code': code,
                    'version_number': latest.get('version_number'),
                    'status_label': clean_status,
                    'exported_at': time.time(),
                    'snapshot_id': latest['id'],
                },
            }

    version_number = max((int(s.get('version_number') or 0) for s in existing), default=0) + 1
    questions = clean_def.get('questions') or []
    snap_id = str(uuid4())
    version_code = version_code_for_id(snap_id)
    now = time.time()
    pending_record = {
        'id': snap_id,
        'version_code': version_code,
        'scope': scope,
        'target_id': target_id,
        'group_id': group_id,
        'version_number': version_number,
        'label': str(label or '').strip()[:80],
        'trigger': 'export_pdf',
        'digest': digest,
        'meta_digest': meta_hash,
        'actor_id': actor.get('id', ''),
        'actor_name': actor.get('name') or actor.get('username') or '系统',
        'created_at': now,
        'name': clean_def.get('name') or clean_meta.get('name') or '未命名题卡',
        'paper': clean_def.get('paper', 'A4'),
        'sides': clean_def.get('sides', 2),
        'question_count': len(questions),
        'total_points': round(sum(float(q.get('points') or 0) for q in questions), 2),
        'meta': clean_meta,
        'definition': clean_def,
    }
    return {
        'reused': False,
        'record_snapshot': True,
        'pending_record': pending_record,
        'stamp': {
            'code': version_code,
            'version_number': version_number,
            'status_label': clean_status,
            'exported_at': now,
            'snapshot_id': snap_id,
        },
    }


def commit_pdf_export_snapshot(db, prepared: dict, actor: dict) -> dict:
    """Persist a previously prepared export_pdf snapshot after PDF rendering succeeds."""
    if not prepared or prepared.get('reused') or not prepared.get('record_snapshot') or not prepared.get('pending_record'):
        return {**dict((prepared or {}).get('stamp') or {}), '_changed': False}
    orig_stamp = prepared.get('stamp') or {}
    record = deepcopy(prepared['pending_record'])
    existing = _all_for_target(db, scope=record['scope'], target_id=record['target_id'])
    if existing:
        latest = existing[0]
        if (
            latest.get('trigger') == 'export_pdf'
            and latest.get('digest') == record['digest']
            and latest.get('meta_digest', _meta_digest(latest.get('meta'))) == record['meta_digest']
            and latest.get('label') == record['label']
        ):
            final_code = latest.get('version_code') or version_code_for_id(latest['id'])
            final_ver = latest.get('version_number')
            changed = (
                final_code != orig_stamp.get('code')
                or final_ver != orig_stamp.get('version_number')
                or latest['id'] != orig_stamp.get('snapshot_id')
            )
            return {
                **orig_stamp,
                'code': final_code,
                'version_number': final_ver,
                'exported_at': latest.get('created_at') or orig_stamp.get('exported_at'),
                'snapshot_id': latest['id'],
                '_changed': changed,
            }
    next_version = max((int(s.get('version_number') or 0) for s in existing), default=0) + 1
    version_bumped = next_version > int(record.get('version_number') or 0)
    if version_bumped:
        record['version_number'] = next_version
    saved = put(db, SNAPSHOT_KIND, record, actor.get('id', ''))
    _prune_auto_saves(db, existing, trigger='export_pdf')
    final_code = saved.get('version_code') or version_code_for_id(saved['id'])
    final_ver = saved.get('version_number')
    return {
        **orig_stamp,
        'code': final_code,
        'version_number': final_ver,
        'exported_at': saved.get('created_at') or orig_stamp.get('exported_at'),
        'snapshot_id': saved['id'],
        '_changed': bool(version_bumped or final_code != orig_stamp.get('code') or final_ver != orig_stamp.get('version_number')),
    }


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
) -> dict:
    """Record or reuse an export_pdf snapshot and return structured export stamp info."""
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
    )
    return commit_pdf_export_snapshot(db, prepared, actor)


def list_snapshots(db, *, scope: str, target_id: str) -> list[dict]:
    rows = _all_for_target(db, scope=scope, target_id=target_id)
    # Chronological oldest->newest to infer implicit linear parent_id for legacy snapshots
    chrono = list(reversed(rows))
    inferred_parent: dict[str, str | None] = {}
    prev_id: str | None = None
    for s in chrono:
        sid = s['id']
        inferred_parent[sid] = s['parent_id'] if 'parent_id' in s else prev_id
        prev_id = sid
    head_id = rows[0]['id'] if rows else None
    result = []
    for s in rows:
        item = _summary(s)
        item['parent_id'] = inferred_parent.get(s['id'])
        item['is_head'] = (s['id'] == head_id)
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
