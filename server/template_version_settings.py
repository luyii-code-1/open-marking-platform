"""System settings and global management endpoints for answer-sheet version snapshots and PDF export stamps."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json
import re
import time
from urllib.parse import quote
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field

from . import paper
from .asset_access import authorized_assets
from .db import connect, get, objects, put
from .dependencies import require, system_admin
from .identifiers import prepare_questions
from .question_numbers import normalize_definition_numbers
from .template_checks import asset_ids
from .template_snapshots import (
    DRAFT_BRANCH,
    RELEASE_BRANCH,
    SNAPSHOT_KIND,
    _summary as snapshot_summary,
    classify_legacy_branch,
    create_snapshot,
    fork_to_draft,
    snapshot_digest,
    version_code_for_id,
)

router = APIRouter(prefix='/api/v1/system/template-versions', tags=['template-version-settings'])
_ID = 'b5e7c934-8d2a-4c3e-9a1b-4f8c2d6e1097'
_KIND = 'template-version-settings'
_HEADERS = {'Cache-Control': 'no-store'}
_CN_TZ = timezone(timedelta(hours=8))

DEFAULT_SETTINGS = {
    'pdf_stamp_enabled': True,
    'record_pdf_export_snapshot': True,
    'max_auto_snapshots_per_target': 50,
    'pdf_stamp_prefix': '',
}


class TemplateVersionSettingsBody(BaseModel):
    model_config = ConfigDict(extra='forbid', str_strip_whitespace=True)
    pdf_stamp_enabled: bool = True
    record_pdf_export_snapshot: bool = True
    max_auto_snapshots_per_target: int = Field(default=50, ge=10, le=200)
    pdf_stamp_prefix: str = Field(default='', max_length=24, pattern=r'^[^\x00-\x1f\x7f-\x9f\u2028\u2029]*$')


class PruneSnapshotsBody(BaseModel):
    model_config = ConfigDict(extra='forbid')
    older_than_days: int = Field(default=30, ge=1, le=3650)
    include_manual: bool = False


def read_settings(db) -> dict:
    stored = get(db, _ID, _KIND) or {}
    merged = {**DEFAULT_SETTINGS}
    if isinstance(stored.get('pdf_stamp_enabled'), bool):
        merged['pdf_stamp_enabled'] = stored['pdf_stamp_enabled']
    if isinstance(stored.get('record_pdf_export_snapshot'), bool):
        merged['record_pdf_export_snapshot'] = stored['record_pdf_export_snapshot']
    raw_cap = stored.get('max_auto_snapshots_per_target')
    if type(raw_cap) is int and 10 <= raw_cap <= 200:
        merged['max_auto_snapshots_per_target'] = raw_cap
    prefix = stored.get('pdf_stamp_prefix')
    if isinstance(prefix, str):
        merged['pdf_stamp_prefix'] = prefix.strip()[:24]
    return merged


def build_export_stamp_text(settings: dict, stamp: dict) -> str:
    """Format a compact short-commit-style sheet record stamp (e.g. r2v3-a1b2c3d4)."""
    prefix = str((settings or {}).get('pdf_stamp_prefix') or '').strip()
    status_label = str((stamp or {}).get('status_label') or '').strip()
    version_number = (stamp or {}).get('version_number')
    code = str((stamp or {}).get('code') or '').strip().lower()

    rev_tag = ''
    m_pub = re.search(r'正式版\s*R(\d+)', status_label)
    m_hist = re.search(r'历史版\s*R(\d+)', status_label)
    if m_pub:
        rev_tag = f'r{m_pub.group(1)}'
    elif m_hist:
        rev_tag = f'h{m_hist.group(1)}'
    else:
        rev_tag = 'd'

    ver_tag = f'v{version_number}' if version_number is not None else ''
    head = f'{rev_tag}{ver_tag}' if rev_tag != 'd' else (f'd-{ver_tag}' if ver_tag else 'd')
    core = f'{head}-{code}' if code else head
    return f'{prefix}-{core}' if prefix else core


def _snapshot_stats(db) -> dict:
    rows = objects(db, SNAPSHOT_KIND)
    by_trigger: dict[str, int] = {}
    by_branch: dict[str, int] = {DRAFT_BRANCH: 0, RELEASE_BRANCH: 0}
    for row in rows:
        trig = str(row.get('trigger') or 'save')
        by_trigger[trig] = by_trigger.get(trig, 0) + 1
        b = classify_legacy_branch(row.get('branch'), trig)
        by_branch[b] = by_branch.get(b, 0) + 1
    return {
        'total': len(rows),
        'draft': by_branch.get(DRAFT_BRANCH, 0),
        'release': by_branch.get(RELEASE_BRANCH, 0),
        'merge_release': by_trigger.get('merge_release', 0),
        'fork': by_trigger.get('fork', 0),
        'export_pdf': by_trigger.get('export_pdf', 0),
        'publish': by_trigger.get('publish', 0),
        'manual': by_trigger.get('manual', 0),
        'save': by_trigger.get('save', 0),
        'other': sum(v for k, v in by_trigger.items() if k not in ('export_pdf', 'publish', 'manual', 'save', 'merge_release', 'fork')),
    }


def _find_snapshot(db, snapshot_id: str) -> dict:
    snap = get(db, snapshot_id, SNAPSHOT_KIND)
    if not snap:
        raise HTTPException(404, '未找到指定的题卡版本记录')
    if not snap.get('version_code') and snap.get('id'):
        snap = {**snap, 'version_code': version_code_for_id(snap['id'])}
    return snap


def _context_maps(db) -> tuple[dict, dict, dict, dict, dict]:
    projects = {p['id']: p for p in objects(db, 'projects')}
    subjects = {s['id']: s for s in objects(db, 'subjects')}
    groups = {g['id']: g for g in objects(db, 'groups')}
    templates = {t['id']: t for t in objects(db, 'templates')}
    teachers = {t['id']: t for t in objects(db, 'teacher-templates')}
    return projects, subjects, groups, templates, teachers


def _enrich_summary(snap: dict, projects: dict, subjects: dict, groups: dict, templates: dict, teachers: dict) -> dict:
    item = snapshot_summary(snap)
    scope = item.get('scope')
    target_id = item.get('target_id')
    project_name = ''
    subject_name = ''
    group_name = ''
    target_status = ''
    target_exists = False
    if scope == 'teacher':
        row = teachers.get(target_id)
        if row:
            target_exists = True
            target_status = str(row.get('status') or '')
            subject_name = str(row.get('subject_name') or '')
            project_name = str(row.get('adopted_project_name') or '')
    else:
        tpl = templates.get(target_id)
        if tpl:
            target_exists = True
            target_status = str(tpl.get('status') or '')
        gid = item.get('group_id') or (tpl.get('group_id') if tpl else None)
        grp = groups.get(gid) if gid else None
        if grp:
            group_name = str(grp.get('name') or '')
            subj = subjects.get(grp.get('subject_id'))
            if subj:
                subject_name = str(subj.get('name') or '')
                proj = projects.get(subj.get('project_id'))
                if proj:
                    project_name = str(proj.get('name') or '')
    item.update({
        'project_name': project_name,
        'subject_name': subject_name,
        'group_name': group_name,
        'target_status': target_status,
        'target_exists': target_exists,
    })
    return item


@router.get('/settings')
def get_version_settings(current=Depends(system_admin)):
    with connect() as db:
        return JSONResponse({'settings': read_settings(db), 'stats': _snapshot_stats(db)}, headers=_HEADERS)


@router.put('/settings')
def save_version_settings(body: TemplateVersionSettingsBody, current=Depends(system_admin)):
    payload = body.model_dump()
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        put(db, _KIND, {'id': _ID, **payload}, current['id'])
        stats = _snapshot_stats(db)
    return JSONResponse({'settings': payload, 'stats': stats}, headers=_HEADERS)


@router.get('/snapshots')
def list_all_snapshots(
    q: str = '',
    scope: str = '',
    trigger: str = '',
    branch: str = '',
    limit: int = 50,
    offset: int = 0,
    current=Depends(system_admin),
):
    limit = max(1, min(200, int(limit)))
    offset = max(0, int(offset))
    clean_q = q.strip().lstrip('#').lower()
    clean_branch = branch.strip()
    with connect() as db:
        projects, subjects, groups, templates, teachers = _context_maps(db)
        rows = objects(db, SNAPSHOT_KIND)
        rows.sort(key=lambda s: (float(s.get('created_at') or 0), int(s.get('version_number') or 0)), reverse=True)
        matched = []
        for snap in rows:
            if scope and snap.get('scope') != scope:
                continue
            if trigger and snap.get('trigger') != trigger:
                continue
            enriched = _enrich_summary(snap, projects, subjects, groups, templates, teachers)
            if clean_branch and enriched.get('branch') != clean_branch:
                continue
            if clean_q:
                haystack = ' '.join([
                    str(enriched.get('version_code') or ''),
                    str(enriched.get('id') or ''),
                    str(enriched.get('target_id') or ''),
                    str(enriched.get('name') or ''),
                    str(enriched.get('label') or ''),
                    str(enriched.get('actor_name') or ''),
                    str(enriched.get('project_name') or ''),
                    str(enriched.get('subject_name') or ''),
                    str(enriched.get('group_name') or ''),
                ]).lower()
                if clean_q not in haystack:
                    continue
            matched.append(enriched)
        total = len(matched)
        return JSONResponse(
            {'items': matched[offset:offset + limit], 'total': total, 'limit': limit, 'offset': offset},
            headers=_HEADERS,
        )


@router.get('/snapshots/{snapshot_id}/pdf')
def download_snapshot_pdf(snapshot_id: str, current=Depends(system_admin)):
    with connect() as db:
        snap = _find_snapshot(db, snapshot_id)
        settings = read_settings(db)
        definition = deepcopy(snap.get('definition') or {})
        authorized_assets(db, asset_ids(definition), current, for_template=True)
    definition.setdefault('id', snap.get('target_id') or snap['id'])
    definition.setdefault('revision', 0)
    definition.setdefault('layout_version', 4)
    code = snap.get('version_code') or version_code_for_id(snap['id'])
    stamp = {
        'code': code,
        'version_number': snap.get('version_number'),
        'status_label': f"历史快照({snap.get('trigger') or 'save'})",
        'exported_at': snap.get('created_at') or time.time(),
        'snapshot_id': snap['id'],
    }
    stamp_text = build_export_stamp_text(settings, stamp) if settings.get('pdf_stamp_enabled', True) else None
    try:
        from .template_pdf import pdf as local_pdf
        content = local_pdf(definition, strict=False, export_stamp=stamp_text)
    except ValueError as error:
        raise HTTPException(422, str(error))
    raw_name = re.sub(r'[\\/:*?"<>|]+', '_', str(snap.get('name') or 'snapshot-sheet')).strip() or 'snapshot-sheet'
    encoded_name = quote(f"{raw_name}-v{snap.get('version_number', 1)}-{code}.pdf")
    return Response(
        content,
        media_type='application/pdf',
        headers={
            'Content-Disposition': f"attachment; filename=snapshot-sheet.pdf; filename*=UTF-8''{encoded_name}",
            'Cache-Control': 'private, no-store',
            'X-OMP-Export-Code': code,
            'X-OMP-Snapshot-Id': snap['id'],
        },
    )


@router.post('/snapshots/{snapshot_id}/restore')
def restore_snapshot_from_settings(snapshot_id: str, current=Depends(system_admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        snap = _find_snapshot(db, snapshot_id)
        snap_def = deepcopy(snap.get('definition') or {})
        code = snap.get('version_code') or version_code_for_id(snap['id'])
        if snap.get('scope') == 'teacher':
            from .teacher_templates import (
                _clean_definition,
                _save,
                _serialize,
                _teacher_meta_snapshot,
            )
            orig = get(db, snap.get('target_id'), 'teacher-templates')
            if not orig:
                raise HTTPException(409, '原教师题卡已被删除，无法在原题卡上恢复')
            base_name = str(snap_def.get('name') or snap.get('name') or orig.get('name') or '未命名题卡').strip()[:100] or '未命名题卡'
            clean_def = _clean_definition(snap_def, base_name, previous=orig.get('definition') or {})
            # Preserve exact restored coordinates unless re-layout is explicitly enabled later.
            clean_def['auto_subjective_layout'] = False
            authorized_assets(db, asset_ids(clean_def), current, for_template=True)
            was_locked = orig.get('status') not in ('draft', 'rejected')
            saved = _save(
                db,
                orig,
                current,
                definition=clean_def,
                name=clean_def['name'],
                status='draft',
                confirmed_ids=[],
                review_note='',
                submitted_at=None,
            )
            if was_locked:
                fork_to_draft(
                    db,
                    scope='teacher',
                    target_id=orig['id'],
                    definition=saved.get('definition') or clean_def,
                    meta=_teacher_meta_snapshot(saved),
                    actor=current,
                    label=f"从版本记录 #{code} (v{snap.get('version_number', '?')}) Fork 恢复至草稿",
                    source_release_id=snap['id'],
                )
            else:
                create_snapshot(
                    db,
                    scope='teacher',
                    target_id=orig['id'],
                    definition=saved.get('definition') or clean_def,
                    meta=_teacher_meta_snapshot(saved),
                    trigger='checkout',
                    label=f"从版本记录 #{code} (v{snap.get('version_number', '?')}) 检出恢复",
                    actor=current,
                    dedupe=False,
                    parent_id=snap['id'],
                    branch=DRAFT_BRANCH,
                )
            return {'mode': 'in_place', 'teacher_template': _serialize(saved, current, db=db)}

        # scope == 'template'
        from .templates import DEFINITION_FIELDS, _require_template_mutable_for_branch
        from .sheet_style import defaults
        from .richtext import sanitize_template_html
        from .objective_groups import ensure_objective_groups
        from .statistics_projects import set_template_mode

        target = get(db, snap.get('target_id'), 'templates')
        if not target:
            raise HTTPException(409, '原考试题卡已被删除，无法在原题卡上恢复')
        group = require(db, target['group_id'], 'groups')
        _require_template_mutable_for_branch(db, target, group)

        restored_def = {k: deepcopy(snap_def[k]) for k in DEFINITION_FIELDS if k in snap_def}
        restored_def.setdefault('name', snap.get('name') or target.get('name') or '未命名题卡')
        restored_def.setdefault('paper', snap.get('paper') or target.get('paper', 'A4'))
        restored_def.setdefault('sides', snap.get('sides') or target.get('sides', 2))
        restored_def.setdefault('questions', [])
        defaults(restored_def)
        normalize_definition_numbers(restored_def)
        prepare_questions(restored_def)
        sanitize_template_html(restored_def)
        ensure_objective_groups(restored_def, repack=False)
        authorized_assets(db, asset_ids(restored_def), current, for_template=True)

        was_locked = target.get('status') in ('published', 'superseded')
        if was_locked and group.get('template_id') == target['id']:
            put(db, 'groups', {**group, 'template_id': None}, current['id'])
        restored_def.update(
            id=target['id'],
            group_id=group['id'],
            status='draft',
            revision=target.get('revision', 0),
            draft_version=target.get('draft_version', 0) + 1,
            auto_subjective_layout=False,
        )
        if 'external_sheet' in restored_def:
            restored_def.update(
                layout_version=4,
                notice_template='none',
                auto_subjective_layout=False,
                external_trials=deepcopy(target.get('external_trials') or {}),
            )
        restored_def.setdefault('notice_template', 'standard-v1')
        set_template_mode(db, group, restored_def, previous=target)
        saved = put(db, 'templates', restored_def, current['id'])
        if was_locked:
            fork_to_draft(
                db,
                scope='template',
                target_id=target['id'],
                group_id=group['id'],
                definition=saved,
                actor=current,
                label=f"从版本记录 #{code} (v{snap.get('version_number', '?')}) Fork 恢复至草稿",
                source_release_id=snap['id'],
            )
        else:
            create_snapshot(
                db,
                scope='template',
                target_id=target['id'],
                group_id=group['id'],
                definition=saved,
                trigger='checkout',
                label=f"从版本记录 #{code} (v{snap.get('version_number', '?')}) 检出恢复",
                actor=current,
                dedupe=False,
                parent_id=snap['id'],
                branch=DRAFT_BRANCH,
            )
        return {'mode': 'in_place', 'template': saved, 'group_id': group['id']}


@router.delete('/snapshots/{snapshot_id}')
def delete_snapshot_from_settings(snapshot_id: str, current=Depends(system_admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        snap = _find_snapshot(db, snapshot_id)
        db.execute(
            "INSERT INTO audit(id,actor,action,object_id,body) SELECT ?,?,'delete',id,body FROM objects WHERE id=?",
            (str(uuid4()), current['id'], snapshot_id),
        )
        db.execute('UPDATE objects SET deleted=1 WHERE id=?', (snapshot_id,))
    return {'status': 'deleted', 'id': snap['id']}


@router.post('/snapshots/prune')
def prune_snapshots(body: PruneSnapshotsBody, current=Depends(system_admin)):
    cutoff = time.time() - body.older_than_days * 86400
    protected = {'export_pdf', 'publish', 'approve', 'adopt', 'submit', 'merge_release', 'fork', 'restore_backup', 'branch', 'checkout'}
    if not body.include_manual:
        protected.add('manual')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        rows = objects(db, SNAPSHOT_KIND)
        to_remove = [
            s['id']
            for s in rows
            if float(s.get('created_at') or 0) < cutoff
            and classify_legacy_branch(s.get('branch'), s.get('trigger')) != RELEASE_BRANCH
            and str(s.get('trigger') or 'save') not in protected
        ]
        if to_remove:
            placeholders = ','.join('?' for _ in to_remove)
            db.execute(
                f"INSERT INTO audit(id,actor,action,object_id,body) SELECT ?,?,'delete',id,body FROM objects WHERE id IN ({placeholders})",
                [str(uuid4()), current['id'], *to_remove],
            )
            db.execute(f'UPDATE objects SET deleted=1 WHERE id IN ({placeholders})', to_remove)
    return {'deleted': len(to_remove), 'older_than_days': body.older_than_days}


def prepare_export_stamp_for_pdf(
    db,
    *,
    scope: str,
    target_id: str,
    group_id: str | None = None,
    definition: dict,
    meta: dict | None = None,
    status_label: str = '',
    actor: dict,
    inline: bool = False,
    prefer_release: bool = False,
    commit_id: str | None = None,
) -> tuple[str | None, dict]:
    """Read version settings and resolve existing commit PDF stamp without creating a new commit."""
    from .template_snapshots import prepare_pdf_export_snapshot

    settings = read_settings(db)
    should_record = bool(settings.get('record_pdf_export_snapshot', True))
    stamp_enabled = bool(settings.get('pdf_stamp_enabled', True))
    prepared = prepare_pdf_export_snapshot(
        db,
        scope=scope,
        target_id=target_id,
        group_id=group_id,
        definition=definition,
        meta=meta,
        status_label=status_label,
        actor=actor,
        record_snapshot=should_record,
        inline=inline,
        prefer_release=prefer_release,
        commit_id=commit_id,
    )
    stamp_text = build_export_stamp_text(settings, prepared['stamp']) if stamp_enabled else None
    return stamp_text, prepared


def finalize_export_stamp_for_pdf(db, prepared: dict, actor: dict) -> tuple[str | None, dict, bool]:
    """Apply in-place export_count update on the matching commit; never creates a new commit."""
    from .template_snapshots import commit_pdf_export_snapshot

    committed = commit_pdf_export_snapshot(db, prepared, actor)
    changed = bool(committed.pop('_changed', False))
    settings = read_settings(db)
    stamp_enabled = bool(settings.get('pdf_stamp_enabled', True))
    stamp_text = build_export_stamp_text(settings, committed) if stamp_enabled else None
    return stamp_text, committed, bool(changed and stamp_enabled)


def commit_export_stamp_for_pdf(db, prepared: dict, actor: dict) -> dict:
    """Apply in-place export metadata update once PDF rendering has succeeded."""
    _, committed, _ = finalize_export_stamp_for_pdf(db, prepared, actor)
    return committed


def export_stamp_for_pdf(
    db,
    *,
    scope: str,
    target_id: str,
    group_id: str | None = None,
    definition: dict,
    meta: dict | None = None,
    status_label: str = '',
    actor: dict,
    inline: bool = False,
    prefer_release: bool = False,
    commit_id: str | None = None,
) -> tuple[str | None, dict]:
    """Read version settings, update export count in place on existing commit, and return (stamp_text, stamp_info)."""
    stamp_text, prepared = prepare_export_stamp_for_pdf(
        db,
        scope=scope,
        target_id=target_id,
        group_id=group_id,
        definition=definition,
        meta=meta,
        status_label=status_label,
        actor=actor,
        inline=inline,
        prefer_release=prefer_release,
        commit_id=commit_id,
    )
    stamp = commit_pdf_export_snapshot(db, prepared, actor)
    return stamp_text, stamp
