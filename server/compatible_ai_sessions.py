"""Answer-sheet work sessions and their resource-scoped OAuth operations."""
import hashlib
import json
import re
import time
from typing import Literal
from uuid import UUID, uuid4

import cv2
from fastapi import APIRouter, Depends, File, Form, Header, HTTPException, UploadFile
from fastapi.responses import JSONResponse, Response
from PIL import Image

from . import db as database
from .ai_question_units import validate_draft_subjective_labels
from .compatible_ai_assets import FIGURE_UPLOAD_LIMIT, attach_backgrounds, attach_figure, prepare_figure
from .compatible_ai_layout import (
    build_draft,
    calibrate_sample,
    draft_geometry_warnings,
    draft_review_warnings,
    merge_calibrated,
    validate_page_layout,
)
from .compatible_templates import _calibration_source, _slots, draft_in_group, input_pages, prep_dimensions, read_file
from .dependencies import admin, is_manager, require
from .lifecycle import writable
from .oauth_access import read_access, resource_authorization, revoke_resource_authorizations
from .paper_ai_layout import build_paper_draft, validate_paper_spec
from .statistics_projects import is_statistics_group
from .storage import direct_child
from .subjective_layout import reflow as reflow_subjective_layout
from .template_checks import asset_ids, issues
from .templates import DEFINITION_FIELDS, require_replaceable, save_draft_in_db

router = APIRouter(prefix='/api/v1')
workbench_router = APIRouter(route_class=router.route_class)
ADMIN = '/groups/{group_id}/compatible/ai-sessions'
PAPER_ADMIN = '/groups/{group_id}/paper-ai-sessions'
EXTERNAL = '/compatible-ai/{session_id}'
_KIND = 'compatible-ai-sessions'
_SCOPES = {mode: f'answer-sheet:{mode}' for mode in ('compatible', 'paper', 'edit')}
_TOKEN_RE = re.compile(r'omp_(?:ai_[A-Za-z0-9_-]{43}|oauth_[0-9a-f-]{36}\.[A-Za-z0-9_-]{43})')
_RETENTION_SECONDS = 24 * 60 * 60
_MAX_ACTIVE_SESSIONS = 6
_MAX_FIGURES = 24
_MAX_FIGURE_BYTES = 48 * 1024 * 1024
_MAX_EDIT_BYTES = 1024 * 1024
_MEDIA_EXTENSIONS = {'jpg': '.jpg', 'png': '.png'}
_EDIT_FIELDS = (frozenset(DEFINITION_FIELDS) | {'fiducial_mode', 'positioning_markers'}) - {'background_asset_id', 'background_assets', 'layout_version', 'statistics_layout'}
_DRAFT_IDENTITY_FIELDS = ('id', 'group_id', 'status', 'revision', 'draft_version', 'statistics_mode', 'statistics_sheet')
_PRIVATE = {'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'}


def _error(status, detail):
    return HTTPException(status, detail, headers=_PRIVATE)


def _json(content):
    return JSONResponse(content, headers=_PRIVATE)


def _canonical_uuid(value):
    if not isinstance(value, str) or len(value) != 36:
        return None
    try:
        canonical = str(UUID(value))
    except ValueError:
        return None
    return canonical if canonical == value else None


def _valid_uuid(value):
    return _canonical_uuid(value) is not None


def _session_root():
    return direct_child(database.ROOT, 'compatible-ai')


def _directory(session_id):
    canonical = _canonical_uuid(session_id)
    if canonical is None:
        raise _error(404, '制版会话不存在')
    try:
        return direct_child(_session_root(), canonical)
    except ValueError as exc:
        raise _error(404, '制版会话不存在') from exc


def _media_path(session_id, filename):
    if not isinstance(filename, str):
        raise _error(404, '样张不属于此制版会话')
    name, _, suffix = filename.rpartition('.')
    canonical = _canonical_uuid(name)
    extension = _MEDIA_EXTENSIONS.get(suffix)
    if canonical is None or extension is None:
        raise _error(404, '样张不属于此制版会话')
    try:
        return direct_child(_directory(session_id), canonical + extension)
    except ValueError as exc:
        raise _error(404, '样张不属于此制版会话') from exc


def _state(db, session_id):
    return database.get(db, session_id, _KIND) if _valid_uuid(session_id) else None


def _save(db, state, *, new=False):
    state.pop('token_hash', None)
    state.pop('expires_at', None)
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
    try:
        target = _directory(session_id)
    except HTTPException:
        return
    if not target.is_dir():
        return
    _forget_paths(path for path in target.iterdir() if path.is_file(follow_symlinks=False))
    try:
        target.rmdir()
    except OSError:
        pass


def _forget_media(session_id, filenames):
    for name in filenames:
        try:
            path = _media_path(session_id, name)
        except HTTPException:
            continue
        _forget_paths((path,))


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


def _cancel(db, state, now):
    revoke_resource_authorizations(db, _SCOPES[_mode(state)], state['id'], state['owner_id'], now)
    state.update(cancelled=True, retention_until=now, message='')


def _manager(db, identifier):
    current = db.execute('SELECT id,role FROM users WHERE id=?', (identifier,)).fetchone()
    if current is None or current['role']!='admin':
        raise _error(403, '创建者已失去制版权限')
    return dict(current)


def _authorized_card(db, session_id, scope, person, now):
    if not is_manager(person):
        raise _error(403, '当前账号没有 AI 制版权限')
    state = _state(db, session_id)
    if not state or state['owner_id'] != person['id'] or _SCOPES[_mode(state)] != scope:
        raise _error(404, '未找到可授权的制版会话')
    if state['cancelled'] or state['retention_until'] <= now:
        raise _error(410, '制版会话已结束，请在工作台重新发起')
    template = _active_draft(db, state['group_id'], state['template_id'], state['template_version'], mode=_mode(state))
    if _mode(state) == 'edit':
        _sync_edit_state(state, template)
    return state, template


def oauth_card_context(db, resource_id, scope, person, now):
    """Describe the exact writable work session during OAuth consent and redemption."""
    state, template = _authorized_card(db, resource_id, scope, person, now)
    group = database.get(db, state['group_id'], 'groups') or {}
    subject = database.get(db, group.get('subject_id'), 'subjects') or {}
    project = database.get(db, subject.get('project_id'), 'projects') or {}
    groups = [group.get('name')] if not group.get('is_default') and group.get('name') != 'Default' else []
    labels = [project.get('name'), subject.get('name'), *groups, template.get('name') or '题卡草稿']
    return {'resource_label': ' / '.join(dict.fromkeys(label for label in labels if label)),
            'expires_at': state['retention_until'],
            'operations_url': '/api/v1/compatible-ai/' + state['id']}


def _external_access(db, session_id, authorization):
    now = time.time()
    access, person = read_access(db, authorization, _SCOPES.values(), resource_id=session_id, now=now)
    state, template = _authorized_card(db, session_id, access['scope'], person, now)
    return state, template, person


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


def _mode(state):
    return state.get('mode', 'compatible')


def _require_mode(state, mode):
    if _mode(state) != mode:
        raise _error(404, '当前制版会话不支持此操作')


def _editable_draft(db, group_id, template_id):
    try:
        group = require(db, group_id, 'groups')
        writable(db, 'groups', group)
        if group.get('statistics_group'):
            require_replaceable(db, group_id)
            if group.get('statistics_external_draft_id') not in (None, template_id):
                raise HTTPException(409, '请选择当前统计题卡草稿')
    except HTTPException as exc:
        raise _error(exc.status_code, exc.detail) from exc
    template = database.get(db, template_id, 'templates')
    if not template or template.get('group_id') != group_id:
        raise _error(404, '题卡草稿不存在')
    if group.get('frozen') or template.get('status') != 'draft' or not template.get('draft_version'):
        raise _error(409, '请选择可编辑的已保存题卡草稿')
    return template


def _edit_conflict(template):
    return _error(409, {'message': '草稿已有更新，请读取最新草稿后再提交修改',
                        'template_version': template['draft_version']})


def _sync_edit_state(state, template):
    state.update(template_version=template['draft_version'], paper=template['paper'], sides=template['sides'],
                 candidate_length=template.get('candidate_length', 9))
    if state.get('statistics'):
        state['candidate_enabled'] = template.get('candidate_enabled', True)


def _active_draft(db, group_id, template_id, version, *, mode='compatible'):
    if mode == 'edit':
        return _editable_draft(db, group_id, template_id)
    try:
        group = draft_in_group(db, group_id, None)
    except HTTPException as exc:
        raise _error(exc.status_code, exc.detail) from exc
    template = database.get(db, template_id, 'templates')
    if not template or template['group_id'] != group_id or group.get('statistics_group') or template.get('statistics_sheet'):
        raise _error(404, '当前题卡草稿不可用于外部 AI 制版')
    if is_statistics_group(db, group) != (template.get('statistics_mode') is True):
        raise _error(409, '题卡类型已变更，请在工作台重新发起 AI 制版')
    profile = template.get('external_sheet')
    compatible = isinstance(profile, dict) and profile.get('mode') in ('blank', 'completed')
    if template.get('status') != 'draft' or (mode == 'paper' and profile is not None) or (mode == 'compatible' and not compatible):
        raise _error(409, '请选择可编辑的内置题卡草稿' if mode == 'paper' else '请选择可编辑的兼容题卡草稿')
    if template.get('draft_version', 0) != version:
        raise _error(409, '草稿已有修改，请在工作台重新发起 AI 制版')
    return template


def _status(state):
    if state['cancelled']:
        return 'cancelled'
    if state['retention_until'] <= time.time():
        return 'expired'
    if _mode(state) == 'paper':
        return 'applied' if state['applied'] else 'awaiting_paper'
    if _mode(state) == 'edit':
        return 'applied' if state['applied'] else 'ready'
    if any(not sample.get('corrected') for sample in state['samples']):
        return 'awaiting_corners'
    if any(entry.get('layout') is None for entry in state['pages'].values()):
        return 'awaiting_layout'
    return 'applied' if state['applied'] else 'ready'


def _public(state):
    return {
        'id': state['id'],
        **({'mode': _mode(state)} if _mode(state) != 'compatible' else {}),
        **({'statistics': True, 'candidate_enabled': state['candidate_enabled']} if state.get('statistics') else {}),
        **({'major_subjective_units': True} if state.get('major_subjective_units') else {}),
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
        'retention_until': state['retention_until'],
    }


def _browser_status(state, access=None):
    return {**_public(state), 'authorization_expires_at': access['expires_at'] if access else None}


def _sample(state, sample_id):
    _require_mode(state, 'compatible')
    sample = next((item for item in state['samples'] if item['id'] == sample_id), None)
    if sample is None:
        raise _error(404, '样张不属于此制版会话')
    return sample


def _page(state, page):
    _require_mode(state, 'compatible')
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


def _session_record(db, group_id, template, owner_id, *, mode='compatible'):
    now = time.time()
    active = [
        state for state in database.find(db, _KIND, owner_id=owner_id)
        if state['retention_until'] > now and not state['cancelled']
        and (_mode(state) == 'edit') == (mode == 'edit')
    ]
    template_id = template['id']
    if sum((mode == 'edit' or not state['applied']) and state['template_id'] != template_id
           for state in active) >= _MAX_ACTIVE_SESSIONS:
        raise _error(409, '待处理的 AI 制版会话过多，请先关闭一个会话')
    retired = []
    for state in active:
        if state['template_id'] == template_id:
            _cancel(db, state, now)
            retired.append(state['id'])
            _save(db, state)
    state = {
        'id': str(uuid4()), 'group_id': group_id, 'template_id': template_id, 'owner_id': owner_id,
        'template_version': template.get('draft_version', 0), 'paper': template['paper'], 'sides': template['sides'],
        'candidate_length': template.get('candidate_length', 9), 'generation': 0, 'revision': 0,
        'cancelled': False, 'applied': False, 'message': '', 'retention_until': now + _RETENTION_SECONDS,
        'samples': [], 'pages': {}, 'mode': mode,
    }
    if template.get('statistics_mode') is True or template.get('statistics_sheet') is True:
        state.update(statistics=True, candidate_enabled=template.get('candidate_enabled', True))
    elif mode in ('paper', 'compatible'):
        state['major_subjective_units'] = True
    return state, retired


@workbench_router.post(ADMIN)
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
    target = None
    created = []
    try:
        with database.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            _manager(db, current['id'])
            template = _active_draft(db, group_id, template_id, base_version)
            state, retired = _session_record(db, group_id, template, current['id'])
            state.update(apply_grayscale=apply_grayscale, pages={str(page): {} for page in set(pages)},
                         protected_question_ids=[q['id'] for q in template.get('questions', [])])
            target = _directory(state['id'])
            target.mkdir(parents=True, mode=0o700)
            for page, (data, width, height) in zip(pages, prepared, strict=True):
                state['samples'].append({
                    'id': str(uuid4()), 'page': page, 'width': width, 'height': height,
                    'source': _write_image(state, data, '.jpg', created),
                })
            _save(db, state, new=True)
    except Exception:
        _forget_paths(created)
        if target is not None and target.is_dir():
            try:
                target.rmdir()
            except OSError:
                pass
        raise
    for identifier in retired:
        _forget_session(identifier)
    return _json(_browser_status(state))


@workbench_router.post(PAPER_ADMIN)
def create_paper_session(group_id: str, body: dict, current=Depends(admin)):
    template_id, base_version = body.get('template_id'), body.get('base_version')
    if not _valid_uuid(template_id) or type(base_version) is not int or base_version < 1:
        raise _error(422, '请提供已保存的空白题卡草稿及版本')
    with database.connect() as db:
        db.execute('BEGIN IMMEDIATE')
        _manager(db, current['id'])
        template = _active_draft(db, group_id, template_id, base_version, mode='paper')
        if template.get('questions'):
            raise _error(409, '请在工作台新建草稿后发起原卷制卡')
        state, retired = _session_record(db, group_id, template, current['id'], mode='paper')
        _save(db, state, new=True)
    for identifier in retired:
        _forget_session(identifier)
    return _json(_browser_status(state))


@workbench_router.post(ADMIN + '/edit')
def create_edit_session(group_id: str, body: dict, current=Depends(admin)):
    template_id, base_version = body.get('template_id'), body.get('base_version')
    if not _valid_uuid(template_id) or type(base_version) is not int or base_version < 1:
        raise _error(422, '请提供已保存的题卡草稿及版本')
    with database.connect() as db:
        db.execute('BEGIN IMMEDIATE')
        _manager(db, current['id'])
        template = _editable_draft(db, group_id, template_id)
        if base_version != template['draft_version']:
            raise _edit_conflict(template)
        state, _ = _session_record(db, group_id, template, current['id'], mode='edit')
        _save(db, state, new=True)
    return _json(_browser_status(state))


@workbench_router.get(ADMIN)
def latest_session(group_id: str, template_id: str, mode: Literal['compatible', 'paper', 'edit'] | None = None,
                   current=Depends(admin)):
    with database.connect() as db:
        states = database.find(db, _KIND, group_id=group_id, template_id=template_id, owner_id=current['id'])
        states = [state for state in states if (_mode(state) == mode if mode else _mode(state) != 'edit')]
        if not states:
            return _json(None)
        state = states[-1]
        if _status(state) in ('cancelled', 'expired'):
            return _json(_browser_status(state))
        if _mode(state) == 'edit':
            template = _editable_draft(db, group_id, template_id)
            _sync_edit_state(state, template)
        else:
            template = database.get(db, template_id, 'templates')
            if (not template or template.get('status') != 'draft'
                    or template.get('draft_version', 0) != state['template_version']):
                return _json({**_browser_status(state), 'message': '草稿已有修改，请在工作台重新发起 AI 制版'})
        access = resource_authorization(db, _SCOPES[_mode(state)], state['id'], current['id'], time.time())
        public = _browser_status(state, access)
        if _mode(state) == 'edit' or state['revision']:
            public['template'] = template
        return _json(public)


@workbench_router.delete(ADMIN + '/{session_id}/authorization')
def revoke_authorization(group_id: str, session_id: str, current=Depends(admin)):
    with database.connect() as db:
        db.execute('BEGIN IMMEDIATE')
        state = _admin_state(db, group_id, session_id, current)
        _manager(db, current['id'])
        revoke_resource_authorizations(db, _SCOPES[_mode(state)], state['id'], state['owner_id'], time.time())
    return _json(_browser_status(state))


@workbench_router.delete(ADMIN + '/{session_id}')
def revoke_session(group_id: str, session_id: str, current=Depends(admin)):
    with database.connect() as db:
        db.execute('BEGIN IMMEDIATE')
        state = _admin_state(db, group_id, session_id, current)
        _manager(db, current['id'])
        if not state['cancelled']:
            _cancel(db, state, time.time())
            _save(db, state)
    _forget_session(session_id)
    return _json(_browser_status(state))


@workbench_router.get(ADMIN + '/{session_id}/pages/{page}')
def admin_preview(group_id: str, session_id: str, page: int, current=Depends(admin)):
    with database.connect() as db:
        state = _admin_state(db, group_id, session_id, current)
        if _status(state) in ('cancelled', 'expired'):
            raise _error(410, '制版会话已结束')
        _require_mode(state, 'compatible')
        _active_draft(db, group_id, state['template_id'], state['template_version'])
        entry = _page(state, page)
        return _image(state, entry.get('applied_image') or entry.get('corrected'), 'image/png')


def _operations(state):
    base = '/api/v1/compatible-ai/' + state['id']
    mode = _mode(state)
    statistics = state.get('statistics') is True

    def operation(identifier, method, suffix, description, **details):
        return {'id': identifier, 'method': method, 'path': base + suffix, 'description': description, **details}

    request_id = '本次提交生成的 UUID，重试时沿用'
    result = [operation('status', 'GET', '', '读取工作状态、草稿版本、样张和纸面。')]
    if mode == 'compatible':
        layout_fields = {
            'coord_unit': '固定为 norm1000',
            'image_revision': '从当前状态读取本面的整数 image_revision',
            'choices': [{'number': '印刷题号', 'type': 'single 或 multiple',
                         'cells': '按印刷选项顺序逐格框选。统计题卡 2 至 26 格，普通题卡 3 至 7 格。',
                         **({'title': '可选题名，最多 64 字'} if statistics else {'points': '整题满分，待核对用 null'})}],
            'subjective': [] if statistics else [{
                'number': '原卷主编号', 'label': '原卷主编号文字或独立节名',
                'points': '整题满分，待核对用 null', 'regions': '按作答顺序提交同一大题在本面的全部方框',
                'scoring_points': '可选，给分点数组 [{id?, label, max_points, step?}]，各点满分之和须等于整题满分',
                'range': '独立节覆盖连续小题号时可填 [首号,末号]',
            }],
            'fiducial_mode': '可选定位方式：anchors（印刷锚点）/ simple_5pt（简单 5 点定位）/ v4（V4 多点抗干扰定位）',
            'positioning_markers': '可选，简单 5 点定位坐标数组 [{id:"TL"|"TR"|"BR"|"BL"|"OR", x_mm, y_mm, role, size_mm?}]（亦支持 norm1000 的 x/y）',
            'anchors': '可选，anchors 模式下为稳定印刷定位框数组',
            'redact_regions': '可选，本面需要脱敏遮挡的姓名/考号/条码等身份区域方框数组（norm1000）',
        }
        if not statistics or state.get('candidate_enabled'):
            layout_fields['candidate'] = {'length': '考号位数', 'direction': 'vertical 或 horizontal',
                                          'reverse': '数字倒序时为 true', 'box': '正面考号区方框'}
        if not statistics:
            layout_fields['absent'] = '可选，正面缺考区方框'
        if not statistics:
            layout_fields['force'] = '可选布尔值，默认 false；仅在用户明确确认需单独拆题或保留特殊编号时设为 true'
        result.extend([
            operation('sample', 'GET', '/samples/{sample_id}', '下载样张原图。', response='image/jpeg'),
            operation('calibrate', 'PUT', '/samples/{sample_id}/corners',
                      '从原图真实纸边读取四角。左上为 (0,0)，右下为 (1000,1000)。',
                      content_type='application/json',
                      request={'corners': '四个 [x,y] 数组，依次为左上、右上、右下、左下',
                               'rotation': '校正后使文字朝上的顺时针角度，取 0、90、180 或 270'}),
            operation('corrected_page', 'GET', '/pages/{page}', '下载全部样张校准后的纸面。', response='image/png'),
            operation('layout', 'GET', '/pages/{page}/layout', '读取该纸面当前完整题区配置。'),
            operation('save_layout', 'PUT', '/pages/{page}/layout',
                      '提交该纸面全部题区。方框用 0 至 1000 的 x、y、width、height。'
                      '重新校准后需用最新的 image_revision。题内小问沿用大题编号。',
                      content_type='application/json', request=layout_fields),
            operation('finish', 'POST', '/finish', '全部纸面校准和识别完成后保存草稿。返回 applied 表示已保存。',
                      content_type='application/json',
                      request={'request_id': request_id,
                               **({} if statistics else {'force': '可选布尔值，默认 false；仅用户明确确认拆题时设为 true'})}),
        ])
    elif mode == 'paper':
        question = {'number': '印刷题号', 'type': 'single 或 multiple', 'options': '实际选项数 2 至 26'}
        specification = {
            'request_id': request_id, 'title': '可选试卷标题，最多 64 字',
            'subtitle': '可选副标题，最多 80 字',
            'paper': '用户确认的 A3 或 A4', 'sides': '用户确认的 1 或 2',
            'sheet_columns': '可选分栏数，A3 支持 2 或 3，A4 为 1',
            'font_size': '可选全局字号（6–36 磅）', 'leading': '可选全局行距（磅）',
            'column_frame': '可选布尔值，是否显示分栏红色外框',
            'notice_template': '可选 none 或 standard-v1（注意事项框）',
            'candidate_length': '可选准考证号位数（1–10）',
            'fiducial_mode': '可选定位方式：v4（默认）/ simple_5pt（简单 5 点定位）',
            'positioning_markers': '可选，simple_5pt 模式下的 5 点坐标数组 [{id:"TL"|"TR"|"BR"|"BL"|"OR", x_mm, y_mm, role, size_mm?}]',
            'compact': '可选布尔值，设为 true 时强制启用栏底紧凑续排与小问跨栏拆分以提高空间利用率',
            'lock_format': '确认纸型和单双面后设为 true', 'questions': [question],
            'print_notes': '可选，自由版面文字框数组 [{page,x,y,width,height,html}]（V4 背面及右栏顶边 18mm，底边最高至 282mm）',
            'forbidden_regions': '可选，禁答区数组 [{page,x,y,width,height}]（V4 背面及右栏顶边 18mm，底边最高至 282mm）',
            'notes': '可选，待核对事项数组，最多 12 项',
        }
        if statistics:
            question['title'] = '可选题名，最多 64 字'
        else:
            question.update(options='实际选项数 2 至 26，待核对用 null', points='整题满分，待核对用 null')
            specification['questions'].append({
                'number': '主观大题主编号', 'type': 'subjective', 'points': '整题满分，待核对用 null',
                'section_title': '可选，在该题上方自动排入的大节标题文字或 HTML',
                'writing': 'blank 空白区、blanks 短横线、lines 长横线、essay 作文格 或 rich 纯富文本题干',
                'content_html': '可选，题干/填空富文本 HTML（writing 为 rich 时必填；支持 <p>、<b>、<span>、<table> 及 _ 下划线/data-answer-line）',
                'lines': 'blank 或 lines 可填 1 至 32', 'characters': 'essay 可填 1 至 2000',
                'cell_size': '可选，essay 作文格边长毫米（4–20，默认 8；版面紧张可调 6–7）',
                'blank_widths': 'blanks 填 1 至 100 个宽度，单位毫米，每个 12 至 100',
                'blank_labels': '可选，逐一对应 blank_widths',
                'figure_id': '可选，当前会话上传的题图 ID',
                'scoring_points': '可选，主观大题得分点数组 [{id?, label, max_points, step?}]，各得分点满分之和须等于整题满分',
                'subitems': '可用 1 至 32 个分项代替大题自身作答区，每项含 label 及上述作答区/content_html/cell_size/figure_id 字段',
            })
            specification['subjective_units'] = [
                {'number': '主编号', 'printed': '卷面主编号或独立节名', 'parts': '小问标签数组，与作答区一致',
                 'range': '可选，独立节的 [首号,末号]'},
            ]
            specification['force'] = '可选布尔值，默认 false；仅在用户明确确认需单独拆题或保留特殊编号时设为 true'
            result.append(operation('upload_figure', 'POST', '/paper/figures',
                                    '上传从原卷裁出的题图，返回 id、width、height。单张 8 MiB，最多 24 张。',
                                    content_type='multipart/form-data', request={'file': 'PNG 或 JPEG 文件'}))
        result.extend([
            operation('paper', 'GET', '/paper', '读取上次提交的原卷配置及纸型与面数确认状态。'),
            operation('save_paper', 'PUT', '/paper', '按原卷提交完整题目信息。返回 applied 表示已保存。',
                      content_type='application/json', request=specification),
        ])
    else:
        result.extend([
            operation('draft', 'GET', '/draft', '读取已保存的最新草稿，以及 template_version。'),
            operation('save_draft', 'PUT', '/draft', '按毫米编辑版式、文字与题区（V4 背面及右栏顶边 18mm，底边可达 282mm）。可编辑 subtitle、font_size、leading、'
                      'sheet_columns、column_frame、notice_template、fiducial_mode、positioning_markers、print_notes（自由文字框）、forbidden_regions（禁答区），'
                      '以及 questions 中各题的 scoring_points（得分点）、content_html（富文本题干/填空）、cell_size、print_label、print_parts 和跨栏 regions 续区。'
                      '修改题目时提交完整 questions 数组，并保留已有 UUID；版本冲突时重新读取草稿再以新请求编号提交。',
                      content_type='application/json',
                      request={'request_id': request_id, 'base_version': '读取到的 template_version',
                               'changes': {'name': '示例字段，仅提交实际变更字段'},
                               **({} if statistics else {'force': '可选布尔值，默认 false；仅用户明确确认拆题或保留特殊编号时设为 true'})},
                      editable_fields=sorted(_EDIT_FIELDS)),
            operation('reflow', 'POST', '/reflow', '按当前题干文字与行数自动紧排全部非固定主观题至 282mm 底边，自动顺延跨栏并消除栏底留白。',
                      content_type='application/json',
                      request={'request_id': request_id, 'base_version': '读取到的 template_version'}),
        ])
    if not statistics:
        readiness = '' if mode == 'edit' else '先将题区保存为 applied，再录入答案。'
        result.extend([
            operation('answers', 'GET', '/answers', '读取 template_version、客观题号及现有答案。' + readiness),
            operation('save_answers', 'PUT', '/answers', '按印刷题号录入最多 500 道客观题答案。'
                      '确认替换已有答案时才设 replace_existing 为 true。' + readiness,
                      content_type='application/json',
                      request={'request_id': request_id, 'base_version': '读取到的 template_version',
                               'answers': [{'number': 1, 'answer': ['B']}], 'replace_existing': False}),
        ])
    result.append(operation('progress', 'POST', '/progress', '在工作台报告需要用户核对的内容。',
                            content_type='application/json', request={'message': '500 字以内的进度说明'}))
    return result


@router.get(EXTERNAL)
def session_status(session_id: str, authorization: str | None = Header(None)):
    with database.connect() as db:
        state, _, _ = _external_access(db, session_id, authorization)
        return _json({**_public(state), 'scope': _SCOPES[_mode(state)], 'operations': _operations(state)})


@router.get(EXTERNAL + '/paper')
def paper_proposal(session_id: str, authorization: str | None = Header(None)):
    with database.connect() as db:
        state, _, _ = _external_access(db, session_id, authorization)
        _require_mode(state, 'paper')
        return _json(state.get('proposal'))


def _draft_result(template):
    definition = {key: template[key] for key in (*_DRAFT_IDENTITY_FIELDS, *DEFINITION_FIELDS) if key in template}
    return _json({'template_version': template['draft_version'], 'template': definition})


@router.get(EXTERNAL + '/draft')
def get_edit_draft(session_id: str, authorization: str | None = Header(None)):
    with database.connect() as db:
        state, template, _ = _external_access(db, session_id, authorization)
        _require_mode(state, 'edit')
        return _draft_result(template)


def _edit_definition(template, changes, *, force=False):
    if 'external_sheet' in changes:
        old, new = template.get('external_sheet'), changes['external_sheet']
        if (not isinstance(old, dict) or not isinstance(new, dict)
                or any(new.get(k) != old.get(k) for k in ('version', 'mode'))):
            raise _error(422, '请保持当前兼容题卡类型')
    if 'questions' in changes:
        questions = changes['questions']
        if not isinstance(questions, list) or len(questions) > 500:
            raise _error(422, '请提交最多 500 道题的完整题目列表')
        ids = [q.get('id') if isinstance(q, dict) else None for q in questions]
        if any(not _valid_uuid(identifier) for identifier in ids) or len(set(ids)) != len(ids):
            raise _error(422, '请为每道题保留或填写唯一的标准 UUID')
        if not template.get('statistics_mode') and not template.get('statistics_sheet'):
            try:
                validate_draft_subjective_labels(questions, template.get('questions'), allow_split=force)
            except ValueError as exc:
                raise _error(422, str(exc)) from exc
    definition = {**template, **changes}
    if definition.get('paper') not in ('A3', 'A4') or type(definition.get('sides')) is not int or definition['sides'] not in (1, 2):
        raise _error(422, '请选择有效的纸型和面数')
    try:
        has_new_assets = set(asset_ids(definition)) - set(asset_ids(template))
        existing_issues = set(issues(template, require_answers=False))
        added_issues = [issue for issue in issues(definition, require_answers=False) if issue not in existing_issues]
    except (ValueError, TypeError, KeyError, OverflowError, AttributeError) as exc:
        raise _error(422, '请检查题目、题区和图片配置') from exc
    if has_new_assets:
        raise _error(422, '请在工作台上传新图片，AI 会话可复用当前草稿已有图片')
    if added_issues:
        raise _error(422, '；'.join(added_issues)[:500])
    return definition


@router.put(EXTERNAL + '/draft')
def put_edit_draft(session_id: str, body: dict, authorization: str | None = Header(None)):
    with database.connect() as db:
        db.execute('BEGIN IMMEDIATE')
        state, template, actor = _external_access(db, session_id, authorization)
        _require_mode(state, 'edit')
        request_id, base_version, changes = body.get('request_id'), body.get('base_version'), body.get('changes')
        force = body.get('force', False)
        if not _valid_uuid(request_id) or type(base_version) is not int or base_version < 1:
            raise _error(422, '请提交有效的保存请求编号和草稿版本')
        if type(force) is not bool:
            raise _error(422, 'force 应为布尔值')
        if not ({'request_id', 'base_version', 'changes'} <= set(body) <= {'request_id', 'base_version', 'changes', 'force'}) or not isinstance(changes, dict) or not changes:
            raise _error(422, '请在 changes 中提交需修改的草稿字段')
        if set(changes) - _EDIT_FIELDS:
            raise _error(422, '请求包含不可编辑的草稿字段')
        try:
            payload = [base_version, changes, True] if force else [base_version, changes]
            encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)
            content = encoded.encode()
        except (ValueError, TypeError, RecursionError) as exc:
            raise _error(422, '草稿修改内容无效') from exc
        if len(content) > _MAX_EDIT_BYTES:
            raise _error(413, '草稿修改内容最多 1 MB，请分次提交')
        if _TOKEN_RE.search(encoded):
            raise _error(422, '请将凭据放在请求头中')
        signature = hashlib.sha256(content).hexdigest()
        requests = state.get('edit_requests', {})
        if request_id in requests:
            if requests[request_id] != signature:
                raise _error(409, '保存请求编号重复，请为修改另建请求编号')
            return _draft_result(template)
        if request_id in state.get('answer_requests', {}) or template.get('draft_request_id') == request_id:
            raise _error(409, '保存请求编号重复，请为修改另建请求编号')
        if base_version != template['draft_version']:
            raise _edit_conflict(template)
        definition = _edit_definition(template, changes, force=force)
        try:
            saved = save_draft_in_db(db, state['group_id'], state['template_id'], {
                'value': definition, 'base_version': base_version, 'request_id': request_id,
            }, actor)
        except HTTPException as exc:
            raise _error(exc.status_code, exc.detail) from exc
        requests[request_id] = signature
        _sync_edit_state(state, saved)
        state.update(applied=True, revision=state['revision'] + 1, edit_requests=dict(list(requests.items())[-32:]))
        _save(db, state)
        return _draft_result(saved)


@router.post(EXTERNAL + '/reflow')
def reflow_edit_draft(session_id: str, body: dict, authorization: str | None = Header(None)):
    with database.connect() as db:
        db.execute('BEGIN IMMEDIATE')
        state, template, actor = _external_access(db, session_id, authorization)
        _require_mode(state, 'edit')
        request_id, base_version = body.get('request_id'), body.get('base_version')
        if not _valid_uuid(request_id) or type(base_version) is not int or base_version < 1:
            raise _error(422, '请提交有效的保存请求编号和草稿版本')
        if set(body) != {'request_id', 'base_version'}:
            raise _error(422, 'reflow 仅接收 request_id 与 base_version')
        signature = hashlib.sha256(f'reflow:{base_version}'.encode()).hexdigest()
        requests = state.get('edit_requests', {})
        if request_id in requests:
            if requests[request_id] != signature:
                raise _error(409, '保存请求编号重复，请为修改另建请求编号')
            return _draft_result(template)
        if request_id in state.get('answer_requests', {}) or template.get('draft_request_id') == request_id:
            raise _error(409, '保存请求编号重复，请为修改另建请求编号')
        if base_version != template['draft_version']:
            raise _edit_conflict(template)
        try:
            reflowed, _ = reflow_subjective_layout(template)
            saved = save_draft_in_db(db, state['group_id'], state['template_id'], {
                'value': reflowed, 'base_version': base_version, 'request_id': request_id,
            }, actor)
        except ValueError as exc:
            raise _error(422, str(exc)[:500]) from exc
        except HTTPException as exc:
            raise _error(exc.status_code, exc.detail) from exc
        requests[request_id] = signature
        _sync_edit_state(state, saved)
        state.update(applied=True, revision=state['revision'] + 1, edit_requests=dict(list(requests.items())[-32:]))
        _save(db, state)
        return _draft_result(saved)


def _require_answers(state):
    if state.get('statistics'):
        raise _error(404, '当前题卡不支持录入标准答案')
    if _mode(state) != 'edit' and _status(state) != 'applied':
        raise _error(409, '请先将题区保存到草稿，再录入标准答案')


def _answer_questions(template):
    from .question_numbers import question_sort_key
    return {q['number']: q for q in sorted(template.get('questions', []), key=lambda q: question_sort_key(q['number']))
            if q['type'] in ('single', 'multiple')}


def _answer_progress(state, template):
    questions = _answer_questions(template)
    missing = [number for number, question in questions.items() if not question.get('answer')]
    return _json({**_public(state), 'answered_count': len(questions) - len(missing), 'missing_numbers': missing})


def _answer_entries(rows):
    if not isinstance(rows, list) or not 1 <= len(rows) <= 500:
        raise _error(422, '每次请提交 1 至 500 道客观题的标准答案')
    entries = {}
    from .question_numbers import parse_flexible_question_number, question_number_str
    for row in rows:
        number = parse_flexible_question_number(row.get('number')) if isinstance(row, dict) else None
        if number is None:
            raise _error(422, '请提交有效的印刷题号')
        if question_number_str(number) in {question_number_str(k) for k in entries}:
            raise _error(422, f'第 {number} 题重复，请每题只提交一次')
        answer = row.get('answer')
        if (not isinstance(answer, list) or not 1 <= len(answer) <= 7
                or any(not isinstance(letter, str) or len(letter) != 1 or letter not in 'ABCDEFG' for letter in answer)
                or len(set(answer)) != len(answer)):
            raise _error(422, f'第 {number} 题的标准答案应为不重复的大写选项字母')
        entries[number] = sorted(answer)
    return entries


@router.get(EXTERNAL + '/answers')
def get_answers(session_id: str, authorization: str | None = Header(None)):
    with database.connect() as db:
        state, template, _ = _external_access(db, session_id, authorization)
        _require_answers(state)
        questions = [{'number': q['number'], 'type': q['type'], 'options': q.get('options', 4),
                      'answer': q.get('answer') or []} for q in _answer_questions(template).values()]
        return _json({'template_version': state['template_version'], 'questions': questions})


@router.put(EXTERNAL + '/answers')
def put_answers(session_id: str, body: dict, authorization: str | None = Header(None)):
    with database.connect() as db:
        db.execute('BEGIN IMMEDIATE')
        state, template, actor = _external_access(db, session_id, authorization)
        _require_answers(state)
        request_id, base_version = body.get('request_id'), body.get('base_version')
        replace_existing = body.get('replace_existing', False)
        if not _valid_uuid(request_id) or type(base_version) is not int or base_version < 1:
            raise _error(422, '请提交有效的保存请求编号和草稿版本')
        if type(replace_existing) is not bool:
            raise _error(422, 'replace_existing 应为布尔值')
        entries = _answer_entries(body.get('answers'))
        signature = hashlib.sha256(json.dumps([base_version, replace_existing, sorted(entries.items(), key=lambda pair: str(pair[0]))]).encode()).hexdigest()
        requests = state.get('answer_requests', {})
        if request_id in requests:
            if requests[request_id] != signature:
                raise _error(409, '保存请求编号重复，请为修改另建请求编号')
            return _answer_progress(state, template)
        if (request_id in state.get('applied_requests', {}) or request_id in state.get('edit_requests', {})
                or state.get('last_finish_id') == request_id):
            raise _error(409, '保存请求编号重复，请为修改另建请求编号')
        if base_version != state['template_version']:
            if _mode(state) == 'edit':
                raise _edit_conflict(template)
            raise _error(409, '草稿已有修改，请重新读取客观题及版本后再提交答案')

        questions = _answer_questions(template)
        updates = {}
        conflicts = []
        for number, answer in entries.items():
            question = questions.get(number)
            if question is None:
                raise _error(422, f'第 {number} 题不是当前草稿中的客观题')
            if (question['type'] == 'single' and len(answer) != 1
                    or any(letter not in 'ABCDEFG'[:question.get('options', 4)] for letter in answer)):
                raise _error(422, f'第 {number} 题的答案与单多选类型或可用选项不符')
            old = question.get('answer') or []
            if not isinstance(old, list) or any(not isinstance(letter, str) for letter in old):
                raise _error(422, f'第 {number} 题的已有答案格式无效，请在工作台核对')
            if sorted(old) != answer:
                if old and not replace_existing:
                    conflicts.append(number)
                updates[number] = answer
        if conflicts:
            numbers = '、'.join(map(str, sorted(conflicts)[:15]))
            suffix = '等' if len(conflicts) > 15 else ''
            raise _error(409, f'第 {numbers}{suffix} 题已有不同答案，请确认后再替换')

        if updates:
            for number, answer in updates.items():
                questions[number]['answer'] = answer
            try:
                template = save_draft_in_db(db, state['group_id'], state['template_id'], {
                    'value': template, 'base_version': base_version, 'request_id': request_id,
                }, actor)
            except HTTPException as exc:
                raise _error(exc.status_code, exc.detail) from exc
            state.update(template_version=template['draft_version'], revision=state['revision'] + 1)
            if _mode(state) == 'edit':
                state['applied'] = True
        requests[request_id] = signature
        state['answer_requests'] = dict(list(requests.items())[-32:])
        _save(db, state)
        return _answer_progress(state, template)


def _allow_paper_figures(state):
    _require_mode(state, 'paper')
    if state.get('statistics'):
        raise _error(422, '请选择普通考试的原卷制卡会话上传作答底图')


@router.post(EXTERNAL + '/paper/figures')
def upload_paper_figure(session_id: str, file: UploadFile = File(), authorization: str | None = Header(None)):
    with database.connect() as db:
        state, _, _ = _external_access(db, session_id, authorization)
        _allow_paper_figures(state)
    if not _slots.acquire(blocking=False):
        raise _error(503, '作答底图处理较繁忙，请稍后重试')
    try:
        content = file.file.read(FIGURE_UPLOAD_LIMIT + 1)
        if len(content) > FIGURE_UPLOAD_LIMIT:
            raise _error(413, '作答底图不能超过 8 MB，请裁取实际绘图区域')
        png, width, height = prepare_figure(content)
    except (OSError, SyntaxError, Image.DecompressionBombError) as exc:
        raise _error(422, '请上传可读取的 PNG 或 JPEG 作答底图') from exc
    except ValueError as exc:
        raise _error(422, str(exc)) from exc
    finally:
        _slots.release()
    digest = hashlib.sha256(png).hexdigest()
    created = []
    try:
        with database.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            state, _, _ = _external_access(db, session_id, authorization)
            _allow_paper_figures(state)
            figures = state.setdefault('figures', {})
            existing = next((item for item in figures.values() if item['sha256'] == digest), None)
            if existing:
                path = _media_path(state['id'], existing['source'])
                if not path.is_file():
                    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
                    created.append(path)
                    path.write_bytes(png)
                return _json({key: existing[key] for key in ('id', 'width', 'height')})
            if len(figures) >= _MAX_FIGURES or sum(item['bytes'] for item in figures.values()) + len(png) > _MAX_FIGURE_BYTES:
                raise _error(413, '会话最多保留 24 张且合计 48 MB 的作答底图，请缩小图片或重新发起制卡')
            _directory(state['id']).mkdir(parents=True, mode=0o700, exist_ok=True)
            identifier = str(uuid4())
            figures[identifier] = {'id': identifier, 'asset_id': str(uuid4()), 'width': width, 'height': height,
                                   'sha256': digest, 'bytes': len(png), 'source': _write_image(state, png, '.png', created)}
            _save(db, state)
    except Exception:
        _forget_paths(created)
        raise
    return _json({'id': identifier, 'width': width, 'height': height})


def _paper_figure_refs(state, proposal):
    attached = {}
    available = state.get('figures', {})
    for question in proposal['questions']:
        for part in (question, *question.get('subitems', ())):
            if figure_id := part.get('figure_id'):
                if figure_id not in available:
                    raise ValueError(f"第 {question['number']} 题作答底图不属于此会话，请先上传该题的底图")
                attached[figure_id] = available[figure_id]
    return attached


@router.put(EXTERNAL + '/paper')
def apply_paper_proposal(session_id: str, body: dict, authorization: str | None = Header(None)):
    with database.connect() as db:
        state, template, _ = _external_access(db, session_id, authorization)
        _require_mode(state, 'paper')
    request_id = body.get('request_id')
    if not _valid_uuid(request_id):
        raise _error(422, '请提交有效的请求编号')
    if request_id in state.get('answer_requests', {}):
        raise _error(409, '保存请求编号重复，请为修改另建请求编号')
    try:
        encoded = json.dumps(body, ensure_ascii=False, allow_nan=False)
        if len(encoded.encode()) > 256 * 1024:
            raise ValueError('原卷制卡数据过大，请只提交题目与文字排版信息')
        if _TOKEN_RE.search(encoded):
            raise ValueError('请将凭据放在请求头中，制卡数据只提交题目信息')
        proposal = validate_paper_spec(body, statistics=bool(state.get('statistics')),
                                       require_subjective_units=not bool(state.get('statistics')))
        signature = hashlib.sha256(json.dumps(
            proposal, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False,
        ).encode()).hexdigest()
        applied_requests = state.get('applied_requests', {})
        if request_id in applied_requests:
            if applied_requests[request_id] != signature:
                raise _error(409, '保存请求编号重复，请为修改另建请求编号')
            return _json(_public(state))
        figures = _paper_figure_refs(state, proposal)
        definition, warnings = build_paper_draft(template, proposal, figures=figures)
        if figures and not {figure['asset_id'] for figure in figures.values()}.issubset(asset_ids(definition)):
            raise ValueError('有作答底图未排入题卡，请检查对应题号')
    except (ValueError, TypeError, OverflowError) as exc:
        raise _error(422, str(exc)[:500]) from exc
    created = []
    try:
        with database.connect() as db:
            state, _, actor = _external_for_write(db, session_id, authorization, state['generation'])
            for figure in figures.values():
                attach_figure(db, figure, _media_path(state['id'], figure['source']), actor['id'], created)
            saved = save_draft_in_db(db, state['group_id'], state['template_id'], {
                'value': definition, 'base_version': state['template_version'], 'request_id': request_id,
            }, actor)
            applied_requests[request_id] = signature
            state.update(applied=True, template_version=saved['draft_version'],
                         paper=saved['paper'], sides=saved['sides'], candidate_length=saved.get('candidate_length', 9),
                         proposal=proposal, applied_requests=dict(list(applied_requests.items())[-32:]),
                         revision=state['revision'] + 1, message='；'.join(warnings)[:500])
            _save(db, state)
    except Exception as exc:
        _forget_paths(created)
        if isinstance(exc, HTTPException):
            raise _error(exc.status_code, exc.detail) from exc
        if isinstance(exc, ValueError):
            raise _error(422, str(exc)[:500]) from exc
        raise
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
    _forget_media(state['id'], previous - _files(state))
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
        layout = validate_page_layout(
            body, state['paper'], page, statistics=bool(state.get('statistics')),
            candidate_enabled=state.get('candidate_enabled', True),
            require_major_labels=bool(state.get('major_subjective_units')),
        )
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
    force = body.get('force', False)
    if not _valid_uuid(request_id):
        raise _error(422, '请提交有效的请求编号')
    if type(force) is not bool:
        raise _error(422, 'force 应为布尔值')
    with database.connect() as db:
        state, template, _ = _external_access(db, session_id, authorization)
        _require_mode(state, 'compatible')
        if request_id in state.get('answer_requests', {}):
            raise _error(409, '保存请求编号重复，请为修改另建请求编号')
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
        definition = build_draft(template, layouts, images, revisable_question_ids=revisable, force=force)
        warnings = draft_review_warnings(template, layouts, revisable_question_ids=revisable, force=force)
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
    _forget_media(state['id'], previous - _files(state))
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
    try:
        root = _session_root()
    except ValueError:
        return
    if not root.is_dir():
        return
    with database.connect() as db:
        for folder in root.iterdir():
            if (_valid_uuid(folder.name) and folder.is_dir(follow_symlinks=False)
                    and folder.stat(follow_symlinks=False).st_mtime < now - _RETENTION_SECONDS
                    and _state(db, folder.name) is None):
                _forget_session(folder.name)
