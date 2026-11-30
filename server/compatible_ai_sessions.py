"""Scoped sessions for external agents preparing ordinary compatible exam drafts."""
import hashlib
import json
import re
import secrets
import time
from pathlib import Path
from uuid import UUID, uuid4

import cv2
from fastapi import APIRouter, Depends, File, Form, Header, HTTPException, UploadFile
from fastapi.responses import JSONResponse, Response

from . import db as database
from .compatible_ai_assets import attach_backgrounds
from .compatible_ai_layout import (
    build_draft,
    calibrate_sample,
    draft_geometry_warnings,
    draft_review_warnings,
    merge_calibrated,
    validate_page_layout,
)
from .compatible_templates import _calibration_source, _slots, draft_in_group, input_pages, prep_dimensions, read_file
from .dependencies import admin
from .statistics_projects import is_statistics_group
from .storage import local_path
from .template_checks import issues
from .templates import save_draft_in_db

router = APIRouter(prefix='/api/v1')
ADMIN = '/groups/{group_id}/compatible/ai-sessions'
EXTERNAL = '/compatible-ai/{session_id}'
_KIND = 'compatible-ai-sessions'
_TOKEN_PREFIX = 'omp_ai_'
_TOKEN_RE = re.compile(r'omp_ai_[A-Za-z0-9_-]{43}')
_TOKEN_SECONDS = 60 * 60
_RETENTION_SECONDS = 24 * 60 * 60
_MAX_ACTIVE_SESSIONS = 6
_PRIVATE = {'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'}


def _error(status, detail):
    return HTTPException(status, detail, headers=_PRIVATE)


def _json(content):
    return JSONResponse(content, headers=_PRIVATE)


def _valid_uuid(value):
    try:
        return isinstance(value, str) and str(UUID(value)) == value
    except (ValueError, TypeError, AttributeError):
        return False


def _directory(session_id):
    if not _valid_uuid(session_id):
        raise _error(404, '制版会话不存在')
    root = local_path('compatible-ai')
    target = local_path(f'compatible-ai/{session_id}')
    if target.parent != root or target.name != session_id:
        raise _error(404, '制版会话不存在')
    return target


def _media_path(session_id, filename):
    target = local_path(f'compatible-ai/{session_id}/{filename}')
    if target.parent != _directory(session_id) or target.name != filename:
        raise _error(404, '样张不属于此制版会话')
    return target


def _state(db, session_id):
    return database.get(db, session_id, _KIND) if _valid_uuid(session_id) else None


def _save(db, state, *, new=False):
    state['generation'] += 1
    serialized = json.dumps(state, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
    if new:
        db.execute('INSERT INTO objects(id,kind,body) VALUES(?,?,?)', (state['id'], _KIND, serialized))
    else:
        db.execute('UPDATE objects SET body=? WHERE id=? AND kind=? AND deleted=0', (serialized, state['id'], _KIND))


def _files(state):
    return {
        name for entry in [*state['samples'], *state['pages'].values()]
        for key in ('source', 'corrected', 'applied_image')
        if (name := entry.get(key))
    }


def _forget_paths(paths):
    for path in paths:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            # The periodic cleanup also scans abandoned media after retention.
            pass


def _forget_session(session_id):
    target = _directory(session_id)
    if not target.is_dir():
        return
    _forget_paths(path for path in target.iterdir() if path.is_file())
    try:
        target.rmdir()
    except OSError:
        pass


def _read_image(state, name):
    if not name:
        raise _error(409, '这一面尚未完成校准')
    try:
        return _media_path(state['id'], name).read_bytes()
    except FileNotFoundError as exc:
        raise _error(410, '制版样张已不可用，请重新上传') from exc


def _image(state, name, content_type):
    return Response(_read_image(state, name), media_type=content_type, headers=_PRIVATE)


def _write_image(state, data, extension, created):
    path = _media_path(state['id'], str(uuid4()) + extension)
    created.append(path)
    path.write_bytes(data)
    return path.name


def _issue_token(state, now):
    token = _TOKEN_PREFIX + secrets.token_urlsafe(32)
    state['token_hash'] = hashlib.sha256(token.encode()).hexdigest()
    state['expires_at'] = min(now + _TOKEN_SECONDS, state['retention_until'])
    return token


def _cancel(state, now):
    state.update(cancelled=True, token_hash='', expires_at=now, retention_until=now, message='')


def _manager(db, identifier):
    current = db.execute('SELECT id,role FROM users WHERE id=?', (identifier,)).fetchone()
    if current is None or current['role'] not in ('admin', 'manager'):
        raise _error(403, '创建者已失去制版权限')
    return dict(current)


def _external_access(db, session_id, authorization):
    state = _state(db, session_id)
    now = time.time()
    if not state or not authorization or len(authorization) > 150 or not authorization.startswith('Bearer ' + _TOKEN_PREFIX):
        raise _error(401, '请使用制版工作台提供的会话凭据')
    digest = hashlib.sha256(authorization[7:].encode()).hexdigest()
    if not secrets.compare_digest(state['token_hash'], digest) or min(state['expires_at'], state['retention_until']) <= now or state['cancelled']:
        raise _error(401, '制版会话凭据已失效，请从工作台重新复制提示词')
    current = _manager(db, state['owner_id'])
    template = _active_draft(db, state['group_id'], state['template_id'], state['template_version'])
    return state, template, current


def _external_for_write(db, session_id, authorization, generation):
    db.execute('BEGIN IMMEDIATE')
    state, template, actor = _external_access(db, session_id, authorization)
    if state['generation'] != generation:
        raise _error(409, '制版会话已有新进度，请读取状态后重试')
    return state, template, actor


def _admin_state(db, group_id, session_id, current):
    state = _state(db, session_id)
    if state is None or state['group_id'] != group_id or state['owner_id'] != current['id']:
        raise _error(404, '制版会话不存在')
    return state


def _active_draft(db, group_id, template_id, version):
    try:
        group = draft_in_group(db, group_id, None)
    except HTTPException as exc:
        raise _error(exc.status_code, exc.detail) from exc
    template = database.get(db, template_id, 'templates')
    if is_statistics_group(db, group) or not template or template['group_id'] != group_id:
        raise _error(404, '当前题卡草稿不可用于外部 AI 制版')
    profile = template.get('external_sheet')
    if template.get('status') != 'draft' or not isinstance(profile, dict) or profile.get('mode') not in ('blank', 'completed'):
        raise _error(409, '请选择可编辑的兼容题卡草稿')
    if template.get('draft_version', 0) != version:
        raise _error(409, '草稿已有修改，请在工作台重新发起 AI 制版')
    return template


def _status(state):
    if state['cancelled']:
        return 'cancelled'
    if state['retention_until'] <= time.time():
        return 'expired'
    if any(not sample.get('corrected') for sample in state['samples']):
        return 'awaiting_corners'
    if any(entry.get('layout') is None for entry in state['pages'].values()):
        return 'awaiting_layout'
    return 'applied' if state['applied'] else 'ready'


def _public(state):
    return {
        'id': state['id'],
        'status': _status(state),
        'samples': [
            {k: sample[k] for k in ('id', 'page', 'width', 'height')}
            | {'calibrated': bool(sample.get('corrected'))}
            for sample in state['samples']
        ],
        'pages': [
            {'page': int(page), 'calibrated': bool(entry.get('corrected')), 'laid_out': entry.get('layout') is not None,
             'combined_count': entry.get('combined_count', 0), 'image_revision': entry.get('image_revision', 0)}
            for page, entry in sorted(state['pages'].items())
        ],
        'message': state['message'],
        'paper': state['paper'],
        'sides': state['sides'],
        'candidate_length': state['candidate_length'],
        'template_version': state['template_version'],
        'revision': state['revision'],
        'expires_at': state['expires_at'],
        'retention_until': state['retention_until'],
    }


def _sample(state, sample_id):
    sample = next((item for item in state['samples'] if item['id'] == sample_id), None)
    if sample is None:
        raise _error(404, '样张不属于此制版会话')
    return sample


def _page(state, page):
    entry = state['pages'].get(str(page))
    if entry is None:
        raise _error(404, '纸面不属于此制版会话')
    return entry


def _normalized_uploads(files):
    output = []
    for file in files:
        try:
            images = input_pages(read_file(file), 1, 1)
            if len(images) != 1:
                raise ValueError('请按纸面提供工作台准备的校准图')
            source = _calibration_source(images[0])
            if min(source.shape) < 32:
                raise ValueError('样张尺寸无效')
            ok, encoded = cv2.imencode('.jpg', source)
            if not ok:
                raise ValueError('无法准备校准图')
        except HTTPException as exc:
            raise _error(exc.status_code, exc.detail) from exc
        except (ValueError, OSError, cv2.error) as exc:
            raise _error(422, '请重新上传有效的校准样张') from exc
        output.append((encoded.tobytes(), source.shape[1], source.shape[0]))
    return output


@router.post(ADMIN)
def create_session(
    group_id: str, files: list[UploadFile] = File(), targets: str = Form(),
    template_id: str = Form(), base_version: int = Form(), apply_grayscale: bool = Form(True),
    current=Depends(admin),
):
    if not _valid_uuid(template_id) or not 1 <= len(files) <= 5 or base_version < 0:
        raise _error(422, '请选择有效的兼容草稿和 1 至 5 张样张')
    try:
        pages = json.loads(targets)
    except ValueError as exc:
        raise _error(422, '请提供每张样张对应的纸面') from exc
    if (not isinstance(pages, list) or len(pages) != len(files)
            or any(type(page) is not int or page not in (1, 2) for page in pages)):
        raise _error(422, '请提供每张样张对应的纸面')
    with database.connect() as db:
        template = _active_draft(db, group_id, template_id, base_version)
        if max(pages) > template['sides']:
            raise _error(422, '样张纸面超出当前题卡面数')
    if not _slots.acquire(blocking=False):
        raise _error(503, '题卡导入较繁忙，请稍后重试')
    try:
        prepared = _normalized_uploads(files)
    finally:
        _slots.release()
    session_id = str(uuid4())
    target = _directory(session_id)
    created = []
    retired = []
    try:
        with database.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            _manager(db, current['id'])
            template = _active_draft(db, group_id, template_id, base_version)
            now = time.time()
            owned = database.find(db, _KIND, owner_id=current['id'])
            active = [state for state in owned if state['retention_until'] > now and not state['cancelled']]
            replace = [state for state in active if state['template_id'] == template_id]
            if sum(not state['applied'] and state['template_id'] != template_id for state in active) >= _MAX_ACTIVE_SESSIONS:
                raise _error(409, '待处理的 AI 制版会话过多，请先关闭一个会话')
            for state in replace:
                _cancel(state, now)
                retired.append(state['id'])
                _save(db, state)
            state = {
                'id': session_id, 'group_id': group_id, 'template_id': template_id, 'owner_id': current['id'],
                'template_version': base_version, 'paper': template['paper'], 'sides': template['sides'],
                'candidate_length': template['candidate_length'], 'apply_grayscale': apply_grayscale,
                'generation': 0, 'revision': 0, 'cancelled': False, 'applied': False, 'message': '',
                'retention_until': now + _RETENTION_SECONDS,
                'samples': [], 'pages': {str(page): {} for page in set(pages)},
                'protected_question_ids': [q['id'] for q in template.get('questions', [])],
            }
            target.mkdir(parents=True, mode=0o700)
            for page, (data, width, height) in zip(pages, prepared, strict=True):
                state['samples'].append({
                    'id': str(uuid4()), 'page': page, 'width': width, 'height': height,
                    'source': _write_image(state, data, '.jpg', created),
                })
            token = _issue_token(state, now)
            _save(db, state, new=True)
    except Exception:
        _forget_paths(created)
        if target.is_dir():
            try:
                target.rmdir()
            except OSError:
                pass
        raise
    for identifier in retired:
        _forget_session(identifier)
    return _json({**_public(state), 'token': token})


@router.get(ADMIN)
def latest_session(group_id: str, template_id: str, current=Depends(admin)):
    with database.connect() as db:
        states = database.find(db, _KIND, group_id=group_id, template_id=template_id, owner_id=current['id'])
        if not states:
            return _json(None)
        state = states[-1]
        public = _public(state)
        if public['status'] not in ('cancelled', 'expired'):
            template = database.get(db, template_id, 'templates')
            if template and template.get('status') == 'draft' and template.get('draft_version', 0) == state['template_version']:
                if state['revision']:
                    public['template'] = template
            else:
                public['message'] = '草稿已有修改，请在工作台重新发起 AI 制版'
        return _json(public)


@router.post(ADMIN + '/{session_id}/credential')
def renew_credential(group_id: str, session_id: str, current=Depends(admin)):
    with database.connect() as db:
        db.execute('BEGIN IMMEDIATE')
        state = _admin_state(db, group_id, session_id, current)
        _manager(db, current['id'])
        if _status(state) in ('cancelled', 'expired'):
            raise _error(410, '制版会话已结束，请重新上传纸样')
        _active_draft(db, group_id, state['template_id'], state['template_version'])
        token = _issue_token(state, time.time())
        _save(db, state)
    return _json({**_public(state), 'token': token})


@router.delete(ADMIN + '/{session_id}')
def revoke_session(group_id: str, session_id: str, current=Depends(admin)):
    with database.connect() as db:
        db.execute('BEGIN IMMEDIATE')
        state = _admin_state(db, group_id, session_id, current)
        _manager(db, current['id'])
        if not state['cancelled']:
            _cancel(state, time.time())
            _save(db, state)
    _forget_session(session_id)
    return _json(_public(state))


@router.get(ADMIN + '/{session_id}/pages/{page}')
def admin_preview(group_id: str, session_id: str, page: int, current=Depends(admin)):
    with database.connect() as db:
        state = _admin_state(db, group_id, session_id, current)
        if _status(state) in ('cancelled', 'expired'):
            raise _error(410, '制版会话已结束')
        _active_draft(db, group_id, state['template_id'], state['template_version'])
        entry = _page(state, page)
        return _image(state, entry.get('applied_image') or entry.get('corrected'), 'image/png')


@router.get(EXTERNAL)
def session_status(session_id: str, authorization: str | None = Header(None)):
    with database.connect() as db:
        state, _, _ = _external_access(db, session_id, authorization)
        return _json(_public(state))


@router.get(EXTERNAL + '/samples/{sample_id}')
def sample_image(session_id: str, sample_id: str, authorization: str | None = Header(None)):
    with database.connect() as db:
        state, _, _ = _external_access(db, session_id, authorization)
        return _image(state, _sample(state, sample_id)['source'], 'image/jpeg')


@router.put(EXTERNAL + '/samples/{sample_id}/corners')
def update_corners(session_id: str, sample_id: str, body: dict, authorization: str | None = Header(None)):
    with database.connect() as db:
        state, _, _ = _external_access(db, session_id, authorization)
        sample = _sample(state, sample_id)
        previous = _files(state)
        if body.get('corners') == sample.get('corners') and body.get('rotation') == sample.get('rotation') and sample.get('corrected'):
            return _json(_public(state))
        siblings = [item for item in state['samples'] if item['page'] == sample['page']]
        source = _read_image(state, sample['source'])
        prior = [_read_image(state, item['corrected']) if item.get('corrected') and item['id'] != sample_id else None
                 for item in siblings]
    if not _slots.acquire(blocking=False):
        raise _error(503, '题卡校准较繁忙，请稍后重试')
    try:
        corrected = calibrate_sample(source, state['paper'], body.get('corners'), body.get('rotation'), state['apply_grayscale'])
        images = [corrected if item['id'] == sample_id else prior[index] for index, item in enumerate(siblings)]
        merged, count = merge_calibrated(images, state['paper']) if all(images) else (None, 0)
    except (ValueError, TypeError, cv2.error) as exc:
        raise _error(422, str(exc)[:240]) from exc
    finally:
        _slots.release()
    created = []
    try:
        with database.connect() as db:
            state, _, _ = _external_for_write(db, session_id, authorization, state['generation'])
            sample = _sample(state, sample_id)
            sample.update(corners=body['corners'], rotation=body['rotation'],
                          corrected=_write_image(state, corrected, '.png', created))
            entry = _page(state, sample['page'])
            entry.update(corrected=_write_image(state, merged, '.png', created) if merged is not None else None,
                         combined_count=count, layout=None, image_revision=entry.get('image_revision', 0) + 1)
            state.update(applied=False, message='')
            _save(db, state)
    except Exception:
        _forget_paths(created)
        raise
    _forget_paths(_directory(session_id) / name for name in previous - _files(state))
    return _json(_public(state))


@router.get(EXTERNAL + '/pages/{page}')
def corrected_page(session_id: str, page: int, authorization: str | None = Header(None)):
    with database.connect() as db:
        state, _, _ = _external_access(db, session_id, authorization)
        return _image(state, _page(state, page).get('corrected'), 'image/png')


@router.get(EXTERNAL + '/pages/{page}/layout')
def current_layout(session_id: str, page: int, authorization: str | None = Header(None)):
    with database.connect() as db:
        state, _, _ = _external_access(db, session_id, authorization)
        return _json(_page(state, page).get('layout'))


@router.put(EXTERNAL + '/pages/{page}/layout')
def update_layout(session_id: str, page: int, body: dict, authorization: str | None = Header(None)):
    with database.connect() as db:
        state, _, _ = _external_access(db, session_id, authorization)
        if not _page(state, page).get('corrected'):
            raise _error(409, '请先完成这一面所有样张的四角校准')
    image_revision = body.get('image_revision')
    if type(image_revision) is not int:
        raise _error(422, '请读取会话状态并提交本面校正图的 image_revision')
    try:
        encoded = json.dumps(body, ensure_ascii=False, allow_nan=False)
        if len(encoded.encode()) > 256 * 1024:
            raise ValueError('题区数据过大，请只提交题区坐标')
        if _TOKEN_RE.search(encoded):
            raise ValueError('请将凭据放在请求头中，题区数据只提交识别结果')
        layout = validate_page_layout(body, state['paper'], page)
    except (ValueError, TypeError, OverflowError) as exc:
        raise _error(422, str(exc)[:400]) from exc
    with database.connect() as db:
        state, _, _ = _external_for_write(db, session_id, authorization, state['generation'])
        entry = _page(state, page)
        if image_revision != entry.get('image_revision'):
            raise _error(409, '校正图已更新，请重新查看后提交题区')
        if entry.get('layout') != layout:
            entry['layout'] = layout
            state.update(applied=False, message='')
            _save(db, state)
    return _json(_public(state))


@router.post(EXTERNAL + '/finish')
def finish_session(session_id: str, body: dict, authorization: str | None = Header(None)):
    request_id = body.get('request_id')
    if not _valid_uuid(request_id):
        raise _error(422, '请提交有效的请求编号')
    with database.connect() as db:
        state, template, _ = _external_access(db, session_id, authorization)
        if state.get('last_finish_id') == request_id or _status(state) == 'applied':
            return _json(_public(state))
        if _status(state) != 'ready':
            raise _error(409, '请先完成本次样张的校准和全部纸面的题区识别')
        images = {int(page): _read_image(state, entry['corrected']) for page, entry in state['pages'].items()}
        layouts = {int(page): entry['layout'] for page, entry in state['pages'].items()}
        previous = _files(state)
    protected = set(state['protected_question_ids'])
    revisable = {q['id'] for q in template.get('questions', []) if q['id'] not in protected}
    try:
        definition = build_draft(template, layouts, images, revisable_question_ids=revisable)
        warnings = draft_review_warnings(template, layouts, revisable_question_ids=revisable)
    except (ValueError, TypeError, cv2.error) as exc:
        raise _error(422, str(exc)[:500]) from exc
    created = []
    try:
        with database.connect() as db:
            state, _, actor = _external_for_write(db, session_id, authorization, state['generation'])
            attach_backgrounds(db, definition, images, actor['id'], created)
            geometry_warnings = draft_geometry_warnings(definition)
            if not geometry_warnings:
                errors = issues(definition, complete=True, require_answers=False)
                if errors:
                    raise _error(422, '；'.join(errors[:8]))
            saved = save_draft_in_db(db, state['group_id'], state['template_id'], {
                'value': definition, 'base_version': state['template_version'], 'request_id': request_id,
            }, actor)
            for entry in state['pages'].values():
                entry['applied_image'] = entry['corrected']
            state.update(applied=True, last_finish_id=request_id, template_version=saved['draft_version'],
                         revision=state['revision'] + 1, message='；'.join([*warnings, *geometry_warnings])[:500])
            _save(db, state)
    except Exception:
        _forget_paths(created)
        raise
    _forget_paths(_directory(session_id) / name for name in previous - _files(state))
    return _json(_public(state))


@router.post(EXTERNAL + '/progress')
def report_progress(session_id: str, body: dict, authorization: str | None = Header(None)):
    message = body.get('message')
    if not isinstance(message, str) or not message.strip() or len(message) > 500:
        raise _error(422, '请提供 500 字以内的进度说明')
    with database.connect() as db:
        db.execute('BEGIN IMMEDIATE')
        state, _, _ = _external_access(db, session_id, authorization)
        state['message'] = _TOKEN_RE.sub('[会话凭据]', message.strip())
        _save(db, state)
    return _json(_public(state))


def cleanup_expired_sessions():
    """Expire media independently of the credential and clear abandoned uploads."""
    now = time.time()
    with database.connect() as db:
        db.execute('BEGIN IMMEDIATE')
        entries = db.execute(
            "SELECT id FROM objects WHERE kind=? AND deleted=0 AND (body::jsonb->>'retention_until')::double precision<=?",
            (_KIND, now),
        )
        identifiers = [row['id'] for row in entries]
        for identifier in identifiers:
            db.execute('DELETE FROM objects WHERE id=? AND kind=?', (identifier, _KIND))
    for identifier in identifiers:
        _forget_session(identifier)
    root = Path(database.ROOT) / 'compatible-ai'
    if not root.is_dir():
        return
    with database.connect() as db:
        for folder in root.iterdir():
            if _valid_uuid(folder.name) and folder.is_dir() and folder.stat().st_mtime < now - _RETENTION_SECONDS and _state(db, folder.name) is None:
                _forget_session(folder.name)
