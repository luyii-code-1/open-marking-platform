import time

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response

from .. import paper
from ..db import connect, find, get, objects, put
from ..dependencies import admin, require, user
from ..identifiers import prepare_questions
from ..lifecycle import RESULTS_REVIEW_GUIDE
from ..template_snapshots import (
    DRAFT_BRANCH,
    create_snapshot,
    latest_release_commit,
    merge_draft_to_release,
    snapshot_digest,
    update_release_commit_attributes,
)


router = APIRouter()


def _actor_name(current: dict) -> str:
    return str(current.get('name') or current.get('username') or '系统')


def _can_download_published_pdf(db, template: dict, current: dict) -> bool:
    """Authorize admin or the published template's creator/publisher/source-card author."""
    if current.get('role') == 'admin':
        return True
    if template.get('status') != 'published':
        return False
    uid = current.get('id')
    if not uid:
        return False
    if template.get('published_by') == uid:
        return True
    src_id = template.get('source_teacher_template_id')
    if src_id:
        entry = get(db, src_id, 'teacher-templates')
        if entry and (entry.get('owner_id') == uid or uid in (entry.get('collaborator_ids') or [])):
            return True
    # Fallback for legacy adopted cards lacking source_teacher_template_id
    for entry in objects(db, 'teacher-templates'):
        if entry.get('adopted_template_id') == template.get('id'):
            if entry.get('owner_id') == uid or uid in (entry.get('collaborator_ids') or []):
                return True
    return False


@router.put('/templates/{identifier}')
def edit_template(identifier: str, body: dict, current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        old = require(db, identifier, 'templates')
        if old.get('statistics_sheet') or body.get('statistics_sheet'):
            raise HTTPException(422, '请在统计项目中设计题卡')
        if old['status'] in ('published', 'superseded'):
            raise HTTPException(409, '已发布版式不能直接编辑，请先新建分支修改')
        if body.get('draft_version', 0) != old.get('draft_version', 0):
            raise HTTPException(409, '草稿已更新，请重新载入后编辑')
        merged = {**old, **body}
        body = {
            **merged,
            'id': identifier,
            'group_id': old['group_id'],
            'status': 'draft',
            'revision': old['revision'],
            'layout_version': 4,
            'draft_version': old.get('draft_version', 0) + 1,
        }
        body['external_trials'] = old.get('external_trials', {}) if 'external_sheet' in body else None
        if body['external_trials'] is None:
            body.pop('external_trials')
        body.pop('draft_request_id', None)
        body.pop('draft_signature', None)
        body.setdefault('notice_template', 'standard-v1')
        from ..sheet_style import defaults
        from ..richtext import sanitize_template_html
        defaults(body)
        prepare_questions(body)
        sanitize_template_html(body)
        if 'external_sheet' in body:
            from ..compatible_templates import fingerprint, geometry_fingerprint
            valid_sigs = {geometry_fingerprint(body), fingerprint(body)}
            body['external_trials'] = {
                side: sig for side, sig in (body.get('external_trials') or {}).items()
                if side in ('front', 'back')[:body.get('sides', 1)] and sig in valid_sigs
            }
        from ..statistics_projects import set_template_mode
        group = require(db, old['group_id'], 'groups')
        set_template_mode(db, group, body, previous=old)
        saved = put(db, 'templates', body, current['id'])
        create_snapshot(
            db,
            scope='template',
            target_id=identifier,
            group_id=old['group_id'],
            definition=saved,
            trigger='save',
            actor=current,
            dedupe=True,
            branch=DRAFT_BRANCH,
        )
        return saved


@router.post('/templates/{identifier}/publish')
def publish(identifier: str, body: dict | None = None, current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        template = require(db, identifier, 'templates')
        group = require(db, template['group_id'], 'groups')
        if body is not None and 'draft_version' in body:
            expected = body['draft_version']
            if type(expected) is not int or expected < 0:
                raise HTTPException(422, '草稿版本无效')
            if expected != template.get('draft_version', 0):
                raise HTTPException(409, '草稿已更新，请核对最新内容后再发布')
        if template['status'] != 'published':
            if group.get('frozen'):
                raise HTTPException(409, RESULTS_REVIEW_GUIDE + '也可以选择其他题卡。')
            if template['status'] != 'draft':
                raise HTTPException(409, '请选择草稿发布')
            if group.get('template_id') != (body or {}).get('replace_id'):
                raise HTTPException(409, '当前正式版本已变化，请重新载入后确认替换')
            from ..templates import require_replaceable
            require_replaceable(db, group['id'])
        from ..template_checks import asset_ids, issues
        if template['status'] == 'draft' and not group.get('statistics_group'):
            from ..statistics_projects import set_template_mode
            set_template_mode(db, group, template)
        errors = issues(template, complete=True, require_answers=False)
        if errors:
            raise HTTPException(422, '；'.join(errors))
        if template['status'] != 'published' and template.get('external_sheet'):
            from ..compatible_templates import trials_current
            if not trials_current(template):
                raise HTTPException(422, '请对当前标定配置逐面试扫并核对识读结果')
        try:
            assets = asset_ids(template)
        except (ValueError, KeyError, TypeError) as error:
            raise HTTPException(422, str(error))
        from ..asset_access import authorized_assets
        authorized_assets(db, assets, current, for_template=True)
        if template['status'] != 'published':
            now = time.time()
            actor_name = _actor_name(current)
            versions = find(db, 'templates', group_id=group['id'])
            if group.get('template_id'):
                previous = require(db, group['template_id'], 'templates')
                put(db, 'templates', {**previous, 'status': 'superseded'}, current['id'])
                update_release_commit_attributes(
                    db,
                    'template',
                    previous['id'],
                    review_status='superseded',
                    status_label='已替代',
                    actor=current,
                    superseded_at=now,
                )
            next_rev = max((v.get('revision', 0) for v in versions), default=0) + 1
            template.update(
                status='published',
                revision=next_rev,
                published_at=now,
                published_by=current['id'],
                published_by_name=actor_name,
            )
            put(db, 'templates', template, current['id'])
            group = require(db, template['group_id'], 'groups')
            group['template_id'] = identifier
            if group.get('statistics_group'):
                group.update(statistics_external_draft_id=None, statistics_draft=None)
            put(db, 'groups', group, current['id'])

            # Dual-line rule: mutate matching release commit in place if content is already on release;
            # otherwise perform a single replacement merge from draft onto release.
            existing_rel = latest_release_commit(db, scope='template', target_id=identifier)
            if existing_rel and existing_rel.get('digest') == snapshot_digest(template):
                update_release_commit_attributes(
                    db,
                    'template',
                    identifier,
                    commit_id=existing_rel['id'],
                    review_status='published',
                    status_label='已发布',
                    actor=current,
                    published_at=now,
                    published_by=current['id'],
                    published_by_name=actor_name,
                    revision=next_rev,
                    adopted_group_id=group['id'],
                )
            else:
                merge_draft_to_release(
                    db,
                    scope='template',
                    target_id=identifier,
                    group_id=group['id'],
                    definition=template,
                    actor=current,
                    label=f"第 {next_rev} 版正式发布",
                    trigger='merge_release',
                    review_status='published',
                    status_label='已发布',
                    source_teacher_template_id=template.get('source_teacher_template_id'),
                    source_commit_id=template.get('source_teacher_commit_id'),
                    extra_release_state={
                        'published_at': now,
                        'published_by': current['id'],
                        'published_by_name': actor_name,
                        'revision': next_rev,
                        'adopted_group_id': group['id'],
                    },
                )

            if template.get('source_teacher_template_id'):
                update_release_commit_attributes(
                    db,
                    'teacher',
                    template['source_teacher_template_id'],
                    commit_id=template.get('source_teacher_commit_id'),
                    review_status='published',
                    status_label='已发布',
                    actor=current,
                    published_at=now,
                    published_by=current['id'],
                    published_by_name=actor_name,
                    revision=next_rev,
                    adopted_template_id=identifier,
                    adopted_group_id=group['id'],
                )
        return template


@router.get('/templates/{identifier}/pdf')
def print_template(identifier: str, inline: bool = False, current=Depends(user)):
    with connect() as db:
        template = require(db, identifier, 'templates')
        is_admin = current.get('role') == 'admin'
        can_download = _can_download_published_pdf(db, template, current)
        if not inline:
            if not can_download or template['status'] != 'published':
                raise HTTPException(403, '仅管理员或该题卡创建/发布教师可导出已发布的正式打印稿')
        elif not is_admin and not can_download:
            raise HTTPException(403, '无权预览该题卡')

        if template['status'] == 'draft':
            from ..template_checks import issues
            from ..templates import check_assets
            if not paper.manual_binding(template):
                raise HTTPException(409, '请在制卡页保存当前版式后预览')
            errors = issues(template, complete=True, require_answers=False)
            if errors:
                raise HTTPException(422, '；'.join(errors))
            check_assets(template, current)
        elif template['status'] not in ('published', 'superseded'):
            raise HTTPException(409, '当前版式无法导出')

        from ..template_version_settings import finalize_export_stamp_for_pdf, prepare_export_stamp_for_pdf
        if template['status'] == 'published':
            status_label = f"正式版 R{template.get('revision') or 1}"
        elif template['status'] == 'superseded':
            status_label = f"历史版 R{template.get('revision') or 0}"
        else:
            status_label = '草稿(未发布)'
        stamp_text, prepared = prepare_export_stamp_for_pdf(
            db,
            scope='template',
            target_id=template['id'],
            group_id=template.get('group_id'),
            definition=template,
            status_label=status_label,
            actor=current,
            inline=inline,
            prefer_release=(template['status'] in ('published', 'superseded')),
        )
    stamp_info = prepared['stamp']
    from ..template_pdf import pdf as local_pdf
    try:
        content = local_pdf(
            template,
            export_stamp={'text': stamp_text, 'code': stamp_info['code']} if stamp_text else None,
        )
    except ValueError as error:
        raise HTTPException(422, str(error))
    if not inline and prepared.get('pending_update'):
        with connect() as db:
            db.execute('BEGIN IMMEDIATE')
            _, stamp_info, _ = finalize_export_stamp_for_pdf(db, prepared, current)
    disposition = 'inline' if inline else 'attachment'
    headers = {
        'Content-Disposition': f'{disposition}; filename=answer-sheet.pdf',
        'Cache-Control': 'private, no-store',
        'X-OMP-Export-Code': stamp_info['code'],
        'X-OMP-Export-Count': str(stamp_info.get('export_count', 0)),
    }
    if stamp_info.get('snapshot_id'):
        headers['X-OMP-Snapshot-Id'] = stamp_info['snapshot_id']
    return Response(content, media_type='application/pdf', headers=headers)
