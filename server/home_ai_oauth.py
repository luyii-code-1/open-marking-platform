"""Device authorization for the homepage assistant (RFC 8628)."""

import json
import os
import re
import secrets
from time import time
from typing import Literal
from urllib.parse import parse_qsl, urlencode

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from .browser_sessions import digest
from .db import connect, get
from .dependencies import user
from .home_ai import (PrivateAssistantRoute, _check_portal, _parent_login, ensure_assistant_session_replaceable,
                      mint_assistant_session)
from .http_guard_adaptive import AdaptiveLimiter


router = APIRouter(prefix='/api/v1/assistant-oauth', tags=['assistant-oauth'], route_class=PrivateAssistantRoute)
_CLIENT = 'openmarking-assistant'
_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
_SCOPES = {'assistant:management': 'management', 'assistant:teaching': 'teaching'}
_KIND = 'homepage-ai-device-grants'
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
    if fields['client_id'] != _CLIENT:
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
    ''', (_KIND, digest(device_code))).fetchone()
    return json.loads(row['body']) if row else None


def _save(db, record):
    db.execute('UPDATE objects SET body=? WHERE id=? AND kind=?',
               (json.dumps(record, separators=(',', ':')), record['id'], _KIND))


def _device_error(record, now):
    if not record or record['status'] == 'consumed':
        return _oauth_error('invalid_grant')
    if record['expires_at'] <= now:
        return _oauth_error('expired_token')
    if record['status'] == 'denied':
        return _oauth_error('access_denied')
    return None


@router.post('/device-authorization')
def device_authorization(request: Request, fields=Depends(_oauth_form)):
    if error := _client_error(fields):
        return error
    scope = fields.get('scope')
    if scope not in _SCOPES:
        return _oauth_error('invalid_scope', '请选择一个助手入口的访问范围。')
    if retry := _limits.check('anonymous', ('issue', _client_source(request)), 120):
        return _oauth_error('temporarily_unavailable', '授权请求过于频繁，请稍后再试。', 429, retry)

    device_code = secrets.token_urlsafe(32)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        now = time()
        db.execute('''DELETE FROM objects WHERE kind=? AND id IN (
            SELECT id FROM objects WHERE kind=? AND CAST(json_extract(body,'$.expires_at') AS DOUBLE PRECISION)<=?
            ORDER BY rowid LIMIT 100)''', (_KIND, _KIND, now - _LIFETIME))
        for _ in range(4):
            letters = ''.join(secrets.choice(_ALPHABET) for _ in range(8))
            user_code = f'{letters[:4]}-{letters[4:]}'
            record = {'id': _user_code_key(user_code), 'scope': scope, 'portal': _SCOPES[scope], 'status': 'pending',
                      'token_hash': digest(device_code), 'expires_at': now + _LIFETIME,
                      'next_poll': now, 'interval': _POLL_INTERVAL}
            inserted = db.execute('INSERT INTO objects(id,kind,body) VALUES(?,?,?) ON CONFLICT (id) DO NOTHING',
                                  (record['id'], _KIND, json.dumps(record, separators=(',', ':'))))
            if inserted.rowcount:
                break
        else:
            return _oauth_error('temporarily_unavailable', '暂时无法生成授权码，请重试。', 503)

    url = _verification_url(request)
    return JSONResponse({'device_code': device_code, 'user_code': user_code, 'verification_uri': url,
                         'verification_uri_complete': url + '?' + urlencode({'code': user_code}),
                         'expires_in': _LIFETIME, 'interval': _POLL_INTERVAL}, headers=_HEADERS)


@router.post('/token')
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
        if record['status'] == 'pending':
            too_soon = record['next_poll'] > now
            if too_soon:
                record['interval'] += _POLL_INTERVAL
            record['next_poll'] = now + record['interval']
            _save(db, record)
            return _oauth_error('slow_down' if too_soon else 'authorization_pending')

        person = _parent_login(db, record['owner_id'], record['browser_token_hash'], now)
        if not person or person['role'] != record['role']:
            record['status'] = 'denied'
            _save(db, record)
            return _oauth_error('access_denied', '授权所用的登录已失效，请重新授权。')
        try:
            session, token = mint_assistant_session(db, person, record['browser_token_hash'], record['portal'], now)
        except HTTPException as error:
            if error.status_code not in (403, 409):
                raise
            record['status'] = 'denied'
            _save(db, record)
            return _oauth_error('access_denied', error.detail)
        record['status'] = 'consumed'
        _save(db, record)
    return JSONResponse({'access_token': token, 'token_type': 'Bearer',
                         'expires_in': max(1, int(session['expires_at'] - now)), 'scope': record['scope'],
                         'operations_url': '/api/v1/assistant/operations'}, headers=_HEADERS)


def _verification_record(db, current, browser_hash, code, now):
    if not _USER_CODE.fullmatch(code):
        raise HTTPException(400, '请输入 AI 工具提供的八位授权码。', headers=_HEADERS)
    record = get(db, _user_code_key(code), _KIND)
    if not record or (record.get('owner_id') and (record['owner_id'] != current['id']
                                                or record['browser_token_hash'] != browser_hash)):
        raise HTTPException(404, '找不到授权请求，请核对授权码。', headers=_HEADERS)
    if record['expires_at'] <= now:
        raise HTTPException(410, '授权码已过期，请让 AI 重新发起授权。', headers=_HEADERS)
    _check_portal(current, record['portal'])
    return record


def _verification_response(record, code):
    letters = code.replace('-', '').upper()
    status = 'approved' if record['status'] == 'consumed' else record['status']
    return JSONResponse({'user_code': f'{letters[:4]}-{letters[4:]}', 'portal': record['portal'], 'status': status,
                         'expires_at': record['expires_at']}, headers=_HEADERS)


def _check_verification_rate(current):
    if retry := _limits.check('authenticated', ('verify', current['id']), 60):
        raise HTTPException(429, '授权码查询过于频繁，请稍后再试。', headers={**_HEADERS, 'Retry-After': str(retry)})


@router.get('/verification')
def verify_code(user_code: str = Query(max_length=16), authorization: str = Header(), current=Depends(user)):
    _check_verification_rate(current)
    browser_hash = digest(authorization[7:])
    with connect() as db:
        record = _verification_record(db, current, browser_hash, user_code, time())
    return _verification_response(record, user_code)


@router.post('/decision')
def decide(body: DeviceDecision, authorization: str = Header(), current=Depends(user)):
    _check_verification_rate(current)
    browser_hash = digest(authorization[7:])
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        now = time()
        person = _parent_login(db, current['id'], browser_hash, now)
        if not person:
            raise HTTPException(401, '登录已过期，请重新登录。', headers=_HEADERS)
        record = _verification_record(db, person, browser_hash, body.user_code, now)
        status = 'approved' if body.decision == 'approve' else 'denied'
        final_status = 'approved' if record['status'] == 'consumed' else record['status']
        if final_status == status:
            return _verification_response(record, body.user_code)
        if final_status != 'pending':
            raise HTTPException(409, '此授权请求已处理。', headers=_HEADERS)
        if status == 'approved':
            ensure_assistant_session_replaceable(db, person, browser_hash, record['portal'], now)
        record.update(status=status, owner_id=person['id'], browser_token_hash=browser_hash, role=person['role'])
        _save(db, record)
    return _verification_response(record, body.user_code)
