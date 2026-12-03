"""OAuth device authorization and external API access administration."""

import json
import os
import re
import secrets
from time import time
from typing import Literal
from urllib.parse import parse_qsl, urlencode

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StrictBool
from uuid import UUID, uuid4

from .browser_sessions import digest
from .db import connect, get
from .dependencies import is_manager, system_admin, user
from .home_ai import PrivateAssistantRoute, _check_portal, ensure_assistant_session_replaceable, mint_assistant_session
from .http_guard_adaptive import AdaptiveLimiter
from .oauth_access import (
    ACCESS_KIND, CARD_SCOPES, CLIENT_ID, DEVICE_KIND, HOME_SCOPES, SCHOOL_SCOPE, SCOPE_LABELS,
    canonical_uuid, issue_access, live_access_accounts, parent_login, record_scope, revoke_access, revoke_previous_browser_access,
    revoke_previous_resource_access, save_device, scope_enabled, scope_policy, set_scope_enabled,
)


router = APIRouter(prefix='/api/v1', tags=['external-oauth'], route_class=PrivateAssistantRoute)
_DEVICE_PATH = '/assistant-oauth'
_ADMIN_PATH = '/system/oauth'
_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
_LIFETIME = 10 * 60
_POLL_INTERVAL = 5
_ALPHABET = 'BCDFGHJKLMNPQRSTVWXYZ'
_USER_CODE = re.compile(rf'[{_ALPHABET}]{{4}}-?[{_ALPHABET}]{{4}}', re.ASCII | re.IGNORECASE)
_DEVICE_CODE = re.compile(r'[A-Za-z0-9_-]{43}')
_FORM_LIMIT = 2_048
_HEADERS = {'Cache-Control': 'private, no-store', 'Pragma': 'no-cache', 'Referrer-Policy': 'no-referrer',
            'X-Content-Type-Options': 'nosniff'}
_limits = AdaptiveLimiter()


class DeviceDecision(BaseModel):
    model_config = ConfigDict(extra='forbid')
    user_code: str = Field(max_length=16)
    decision: Literal['approve', 'deny']


class OAuthScopeUpdate(BaseModel):
    model_config = ConfigDict(extra='forbid')
    enabled: StrictBool


def _oauth_error(error, description=None, status=400, retry=0):
    body = {'error': error}
    if description:
        body['error_description'] = description
    headers = {**_HEADERS, 'Retry-After': str(retry)} if retry else _HEADERS
    return JSONResponse(body, status_code=status, headers=headers)


async def _oauth_form(request: Request):
    content_type = request.headers.get('content-type', '').split(';', 1)[0].strip().lower()
    if content_type != 'application/x-www-form-urlencoded':
        return {}
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > _FORM_LIMIT:
            return {}
        data.extend(chunk)
    try:
        fields = parse_qsl(data.decode('utf-8'), keep_blank_values=True, errors='strict', max_num_fields=12)
    except (UnicodeError, ValueError):
        return {}
    result = dict(fields)
    return result if len(result) == len(fields) else {}


def _client_error(fields):
    if not fields.get('client_id'):
        return _oauth_error('invalid_request', '请在表单中填写 client_id。')
    if fields['client_id'] != CLIENT_ID:
        return _oauth_error('invalid_client', '无法识别此助手客户端。')
    return None


def _client_source(request):
    guard = getattr(request.app.state, 'http_guard', None)
    if guard is not None:
        return guard.client_ip(request.scope)
    return request.client.host if request.client else ''


def _verification_url(request):
    domain = os.getenv('OMP_DOMAIN', '').strip()
    if domain and domain != 'localhost':
        return 'https://' + domain + '/#/assistant-oauth'
    url = request.url
    try:
        host, port = url.hostname, url.port
    except ValueError:
        host, port = None, None
    if host not in ('localhost', '127.0.0.1', '::1'):
        return 'http://localhost:8000/#/assistant-oauth'
    address = '[::1]' if host == '::1' else host
    if port:
        address += f':{port}'
    scheme = 'https' if url.scheme == 'https' else 'http'
    return f'{scheme}://{address}/#/assistant-oauth'


def _user_code_key(code):
    return 'assistant-device:' + digest(code.replace('-', '').upper())


def _read_device(db, device_code):
    row = db.execute('''
        SELECT body FROM objects WHERE kind=? AND deleted=0 AND json_extract(body,'$.token_hash')=?
    ''', (DEVICE_KIND, digest(device_code))).fetchone()
    return json.loads(row['body']) if row else None


def _device_error(record, now):
    if not record or record['status'] == 'consumed':
        return _oauth_error('invalid_grant')
    if record['expires_at'] <= now:
        return _oauth_error('expired_token')
    if record['status'] == 'denied':
        return _oauth_error('access_denied')
    return None


@router.post(_DEVICE_PATH + '/device-authorization')
def device_authorization(request: Request, fields=Depends(_oauth_form)):
    if error := _client_error(fields):
        return error
    scope = fields.get('scope')
    if scope not in SCOPE_LABELS:
        return _oauth_error('invalid_scope', '请选择一个有效的访问范围。')
    resource_id = fields.get('resource_id')
    if (scope in CARD_SCOPES and not canonical_uuid(resource_id)) or (scope not in CARD_SCOPES and resource_id is not None):
        return _oauth_error('invalid_request', '此访问范围的工作会话参数无效。')
    if retry := _limits.check('anonymous', ('issue', _client_source(request)), 120):
        return _oauth_error('temporarily_unavailable', '授权请求过于频繁，请稍后再试。', 429, retry)

    device_code = secrets.token_urlsafe(32)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        if not scope_enabled(db, scope):
            return _oauth_error('invalid_scope', '此 OAuth 权限已停用。')
        now = time()
        db.execute('''DELETE FROM objects WHERE kind=? AND id IN (
            SELECT id FROM objects WHERE kind=? AND CAST(json_extract(body,'$.expires_at') AS DOUBLE PRECISION)<=?
            ORDER BY rowid LIMIT 100)''', (DEVICE_KIND, DEVICE_KIND, now - _LIFETIME))
        for _ in range(4):
            letters = ''.join(secrets.choice(_ALPHABET) for _ in range(8))
            user_code = f'{letters[:4]}-{letters[4:]}'
            record = {'id': _user_code_key(user_code), 'scope': scope, 'status': 'pending',
                      'token_hash': digest(device_code), 'expires_at': now + _LIFETIME,
                      'next_poll': now, 'interval': _POLL_INTERVAL}
            if resource_id is not None:
                record['resource_id'] = resource_id
            inserted = db.execute('INSERT INTO objects(id,kind,body) VALUES(?,?,?) ON CONFLICT (id) DO NOTHING',
                                  (record['id'], DEVICE_KIND, json.dumps(record, separators=(',', ':'))))
            if inserted.rowcount:
                break
        else:
            return _oauth_error('temporarily_unavailable', '暂时无法生成授权码，请重试。', 503)

    url = _verification_url(request)
    return JSONResponse({'device_code': device_code, 'user_code': user_code, 'verification_uri': url,
                         'verification_uri_complete': url + '?' + urlencode({'code': user_code}),
                         'expires_in': _LIFETIME, 'interval': _POLL_INTERVAL}, headers=_HEADERS)


def _scope_context(db, record, person, now):
    scope = record['scope']
    if not scope_enabled(db, scope):
        raise HTTPException(403, '此 OAuth 权限已停用。', headers=_HEADERS)
    if scope in HOME_SCOPES:
        _check_portal(person, HOME_SCOPES[scope])
        return {'operations_url': '/api/v1/assistant/operations'}
    if scope == SCHOOL_SCOPE:
        if not is_manager(person):
            raise HTTPException(403, '当前账号没有校务管理权限。', headers=_HEADERS)
        return {'operations_url': '/api/v1/ai/capabilities'}
    from .compatible_ai_sessions import oauth_card_context
    return oauth_card_context(db, record['resource_id'], scope, person, now)


def _mint_access(db, record, person, context, now):
    scope = record['scope']
    browser_hash = record['browser_token_hash']
    if scope in HOME_SCOPES:
        return mint_assistant_session(db, person, browser_hash, HOME_SCOPES[scope], now)
    if scope == SCHOOL_SCOPE:
        revoke_previous_browser_access(db, scope, person['id'], browser_hash, now)
        return issue_access(db, person, browser_hash, scope, now)
    resource_id = record['resource_id']
    revoke_previous_resource_access(db, scope, resource_id, person['id'], now)
    return issue_access(db, person, browser_hash, scope, now, resource_id=resource_id,
                        expires_at=context['expires_at'], fields={'resource_label': context.get('resource_label')})


@router.post(_DEVICE_PATH + '/token')
def device_token(request: Request, fields=Depends(_oauth_form)):
    if error := _client_error(fields):
        return error
    if not fields.get('grant_type'):
        return _oauth_error('invalid_request', '请在表单中填写 grant_type。')
    if fields['grant_type'] != _GRANT:
        return _oauth_error('unsupported_grant_type')
    device_code = fields.get('device_code', '')
    if not device_code:
        return _oauth_error('invalid_request', '请在表单中填写 device_code。')
    if not _DEVICE_CODE.fullmatch(device_code):
        return _oauth_error('invalid_grant')
    if retry := _limits.check('anonymous', ('poll', _client_source(request)), 300):
        return _oauth_error('slow_down', '授权查询过于频繁，请稍后再试。', 429, max(_POLL_INTERVAL, retry))

    with connect() as db:
        record = _read_device(db, device_code)
        if error := _device_error(record, time()):
            return error
        db.execute('BEGIN IMMEDIATE')
        record = _read_device(db, device_code)
        now = time()
        if error := _device_error(record, now):
            return error
        if not scope_enabled(db, record['scope']):
            return _oauth_error('access_denied', '此 OAuth 权限已停用。')
        if record['status'] == 'pending':
            too_soon = record['next_poll'] > now
            if too_soon:
                record['interval'] += _POLL_INTERVAL
            record['next_poll'] = now + record['interval']
            save_device(db, record)
            return _oauth_error('slow_down' if too_soon else 'authorization_pending')

        person = parent_login(db, record['owner_id'], record['browser_token_hash'], now)
        if not person or person['role'] != record['role']:
            record['status'] = 'denied'
            save_device(db, record)
            return _oauth_error('access_denied', '授权所用的登录已失效，请重新授权。')
        try:
            context = _scope_context(db, record, person, now)
            session, token = _mint_access(db, record, person, context, now)
        except HTTPException as error:
            if error.status_code not in (403, 404, 409, 410):
                raise
            record['status'] = 'denied'
            save_device(db, record)
            return _oauth_error('access_denied', error.detail)
        record['status'] = 'consumed'
        save_device(db, record)
    return JSONResponse({'access_token': token, 'token_type': 'Bearer',
                         'expires_in': max(1, int(session['expires_at'] - now)), 'scope': record['scope'],
                         'operations_url': context['operations_url']}, headers=_HEADERS)


def _verification_record(db, current, browser_hash, code, now):
    if not _USER_CODE.fullmatch(code):
        raise HTTPException(400, '请输入 AI 工具提供的八位授权码。', headers=_HEADERS)
    record = get(db, _user_code_key(code), DEVICE_KIND)
    if not record or (record.get('owner_id') and (record['owner_id'] != current['id']
                                                or record['browser_token_hash'] != browser_hash)):
        raise HTTPException(404, '找不到授权请求，请核对授权码。', headers=_HEADERS)
    if record['expires_at'] <= now:
        raise HTTPException(410, '授权码已过期，请让 AI 重新发起授权。', headers=_HEADERS)
    return record


def _verification_response(record, code, context):
    letters = code.replace('-', '').upper()
    status = 'approved' if record['status'] == 'consumed' else record['status']
    scope = record['scope']
    response = {'user_code': f'{letters[:4]}-{letters[4:]}', 'scope': scope, 'status': status,
                'expires_at': record['expires_at']}
    if scope in HOME_SCOPES:
        response['portal'] = HOME_SCOPES[scope]
    if context.get('resource_label'):
        response['resource_label'] = context['resource_label']
    return JSONResponse(response, headers=_HEADERS)


def _check_verification_rate(current):
    if retry := _limits.check('authenticated', ('verify', current['id']), 60):
        raise HTTPException(429, '授权码查询过于频繁，请稍后再试。', headers={**_HEADERS, 'Retry-After': str(retry)})


@router.get(_DEVICE_PATH + '/verification')
def verify_code(user_code: str = Query(max_length=16), authorization: str = Header(), current=Depends(user)):
    _check_verification_rate(current)
    browser_hash = digest(authorization[7:])
    with connect() as db:
        now = time()
        record = _verification_record(db, current, browser_hash, user_code, now)
        context = _scope_context(db, record, current, now)
    return _verification_response(record, user_code, context)


@router.post(_DEVICE_PATH + '/decision')
def decide(body: DeviceDecision, authorization: str = Header(), current=Depends(user)):
    _check_verification_rate(current)
    browser_hash = digest(authorization[7:])
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        now = time()
        person = parent_login(db, current['id'], browser_hash, now)
        if not person:
            raise HTTPException(401, '登录已过期，请重新登录。', headers=_HEADERS)
        record = _verification_record(db, person, browser_hash, body.user_code, now)
        context = _scope_context(db, record, person, now)
        status = 'approved' if body.decision == 'approve' else 'denied'
        final_status = 'approved' if record['status'] == 'consumed' else record['status']
        if final_status == status:
            return _verification_response(record, body.user_code, context)
        if final_status != 'pending':
            raise HTTPException(409, '此授权请求已处理。', headers=_HEADERS)
        if status == 'approved' and record['scope'] in HOME_SCOPES:
            ensure_assistant_session_replaceable(db, person, browser_hash, HOME_SCOPES[record['scope']], now)
        record.update(status=status, owner_id=person['id'], browser_token_hash=browser_hash, role=person['role'])
        save_device(db, record)
    return _verification_response(record, body.user_code, context)


def _scope_view(scope, enabled):
    return {'id': scope, 'label': SCOPE_LABELS[scope], 'enabled': enabled}


@router.get(_ADMIN_PATH)
def oauth_settings(offset: int = Query(0, ge=0, le=100_000), limit: int = Query(50, ge=1, le=100),
                   current=Depends(system_admin)):
    with connect() as db:
        db.execute('BEGIN')
        now = time()
        policy = scope_policy(db)
        grants = []
        for record, person in live_access_accounts(db, now):
            scope = record_scope(record)
            if scope not in SCOPE_LABELS or not policy.get(scope, True):
                continue
            grant = {'id': record['id'], 'scope': scope, 'owner_name': person['name'],
                     'owner_username': person['username'], 'issued_at': record.get('issued_at'),
                     'expires_at': record['expires_at']}
            if scope in CARD_SCOPES:
                try:
                    context = _scope_context(db, {**record, 'scope': scope}, person, now)
                except HTTPException:
                    continue
                if context.get('resource_label'):
                    grant['resource_label'] = context['resource_label']
            if offset:
                offset -= 1
                continue
            grants.append(grant)
            if len(grants) > limit:
                break
        scopes = [_scope_view(scope, policy.get(scope, True)) for scope in SCOPE_LABELS]
    return JSONResponse({'client_id': CLIENT_ID, 'scopes': scopes, 'grants': grants[:limit],
                         'has_more': len(grants) > limit}, headers=_HEADERS)


@router.put(_ADMIN_PATH + '/scopes/{scope}')
def configure_oauth_scope(scope: str, body: OAuthScopeUpdate, current=Depends(system_admin)):
    if scope not in SCOPE_LABELS:
        raise HTTPException(404, '找不到此 OAuth 权限。', headers=_HEADERS)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        set_scope_enabled(db, scope, body.enabled, current['id'], time())
    return JSONResponse(_scope_view(scope, body.enabled), headers=_HEADERS)


@router.delete(_ADMIN_PATH + '/grants/{grant_id}')
def revoke_oauth_grant(grant_id: UUID, current=Depends(system_admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        record = get(db, str(grant_id), ACCESS_KIND)
        if not record:
            raise HTTPException(404, '找不到此 OAuth 授权。', headers=_HEADERS)
        if record.get('revoked_at') is None:
            revoke_access(db, record, time())
            db.execute('INSERT INTO audit(id,actor,action,object_id,body) VALUES(?,?,?,?,?)',
                       (str(uuid4()), current['id'], 'oauth-grant-revoked', record['id'],
                        json.dumps({'scope': record_scope(record)})))
    return JSONResponse({'id': str(grant_id), 'revoked': True}, headers=_HEADERS)
