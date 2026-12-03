"""Scoped sessions, browser approvals, and resources for the homepage assistant."""

import hmac
import json
import re
import secrets
from time import time
from typing import Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .browser_sessions import digest
from .db import connect, get
from .dependencies import is_manager, set_request_actor, user


Portal = Literal['management', 'teaching']
_KIND = 'homepage-ai-sessions'
_TTL = 30 * 60
_LEGACY_TOKEN = re.compile(r'Bearer (omp_assist_[A-Za-z0-9_-]{43})')
_OAUTH_TOKEN = re.compile(r'(?i:Bearer) (omp_oauth_([0-9a-f-]{36})\.[A-Za-z0-9_-]{43})')
_ACTIONS_PATH = '/assistant/actions'
_PRIVATE = {'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'}


class PrivateAssistantRoute(APIRoute):
    def get_route_handler(self):
        handle = super().get_route_handler()

        async def route(request):
            try:
                return await handle(request)
            except RequestValidationError as error:
                raise _error(422, '助手请求格式无效，请按接口声明填写。') from error
            except HTTPException as error:
                raise HTTPException(error.status_code, error.detail, headers={**(error.headers or {}), **_PRIVATE}) from error

        return route


router = APIRouter(prefix='/api/v1', tags=['homepage-assistant'], route_class=PrivateAssistantRoute)


class AssistantActionRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    action: str = Field(pattern=r'^[a-z][a-z0-9_]{0,63}$')
    arguments: dict = Field(default_factory=dict, max_length=24)

    @field_validator('arguments')
    @classmethod
    def small_arguments(cls, value):
        try:
            size = len(json.dumps(value, allow_nan=False, ensure_ascii=False).encode('utf-8'))
        except (ValueError, RecursionError) as error:
            raise ValueError('助手操作参数格式无效') from error
        if size > 12_000:
            raise ValueError('助手操作参数过长')
        return value


class AssistantDecision(BaseModel):
    model_config = ConfigDict(extra='forbid')
    decision: Literal['approve', 'reject']


def _error(status, detail):
    return HTTPException(status, detail, headers=_PRIVATE)


def _public(record):
    return {key: record[key] for key in ('id', 'portal', 'expires_at')}


def _parent_login(db, owner_id, browser_token_hash, now):
    row = db.execute('''
        SELECT u.id, u.username, u.name, u.role, s.expires
        FROM sessions s JOIN users u ON u.id=s.user_id
        WHERE s.user_id=? AND s.token=? AND s.expires>?
    ''', (owner_id, browser_token_hash, now)).fetchone()
    return dict(row) if row else None


def _browser_record(db, owner_id, browser_token_hash, portal):
    row = db.execute('''
        SELECT body FROM objects WHERE kind=? AND deleted=0 AND json_extract(body,'$.owner_id')=?
        AND json_extract(body,'$.browser_token_hash')=? AND json_extract(body,'$.portal')=?
    ''', (_KIND, owner_id, browser_token_hash, portal)).fetchone()
    return json.loads(row['body']) if row else None


def _check_portal(current, portal):
    if is_manager(current) or (portal == 'teaching' and current['role'] == 'teacher'):
        return
    raise _error(403, '当前账号没有此助手入口的权限')


def _scoped_actor(current, portal):
    return {**{key: current[key] for key in ('id', 'username', 'name')},
            'role': 'teacher' if portal == 'teaching' else current['role']}


def _record(db, session_id):
    try:
        return get(db, session_id, _KIND) if str(UUID(session_id)) == session_id else None
    except (ValueError, TypeError):
        return None


def save_session(db, record):
    """Persist assistant state during a write transaction."""
    updated = db.execute('UPDATE objects SET body=? WHERE id=? AND kind=? AND deleted=0',
                         (json.dumps(record, ensure_ascii=False, allow_nan=False, separators=(',', ':')),
                          record['id'], _KIND))
    if updated.rowcount != 1:
        raise _error(409, '助手会话已失效，请重新授权。')


def external_access(db, session_id, authorization, request, *, oauth=False):
    """Validate a dedicated session from inside the caller's transaction."""
    invalid = HTTPException(401, '助手访问令牌无效或已失效，请重新授权。',
                            headers={'WWW-Authenticate': 'Bearer realm="openmarking-assistant"', **_PRIVATE})
    match = (_OAUTH_TOKEN if oauth else _LEGACY_TOKEN).fullmatch(authorization or '')
    if oauth and match:
        session_id = match[2]
    record = _record(db, session_id) if match else None
    now = time()
    if not record or record['expires_at'] <= now or not hmac.compare_digest(record['token_hash'], digest(match[1])):
        raise invalid
    current = _parent_login(db, record['owner_id'], record['browser_token_hash'], now)
    if not current or current['role'] != record['role']:
        raise invalid
    _check_portal(current, record['portal'])
    actor = _scoped_actor(current, record['portal'])
    set_request_actor(request, actor)
    return record, actor


def ensure_assistant_session_replaceable(db, person, browser_token_hash, portal, now):
    _check_portal(person, portal)
    previous = _browser_record(db, person['id'], browser_token_hash, portal)
    if (previous and previous['expires_at'] > now and previous['role'] == person['role']
            and any(proposal['status'] == 'pending_approval' for proposal in previous.get('proposals', []))):
        raise _error(409, '当前助手有待确认操作，请在首页处理后再授权。')


def mint_assistant_session(db, person, browser_token_hash, portal, now):
    """Issue an OAuth resource token inside the caller's write transaction."""
    ensure_assistant_session_replaceable(db, person, browser_token_hash, portal, now)
    identifier = str(uuid4())
    token = f'omp_oauth_{identifier}.{secrets.token_urlsafe(32)}'
    record = {
        'id': identifier, 'portal': portal, 'expires_at': min(now + _TTL, person['expires']),
        'owner_id': person['id'], 'browser_token_hash': browser_token_hash,
        'token_hash': digest(token), 'role': person['role'],
    }
    db.execute('''
        DELETE FROM objects WHERE kind=? AND (
          (json_extract(body,'$.browser_token_hash')=? AND json_extract(body,'$.portal')=?) OR
          id IN (SELECT id FROM objects WHERE kind=?
                 AND CAST(json_extract(body,'$.expires_at') AS DOUBLE PRECISION)<=? ORDER BY rowid LIMIT 100)
        )
    ''', (_KIND, browser_token_hash, portal, _KIND, now))
    db.execute('INSERT INTO objects(id,kind,body) VALUES(?,?,?)',
               (record['id'], _KIND, json.dumps(record, separators=(',', ':'))))
    return record, token


@router.get('/assistant-sessions/current')
def current_session(portal: Portal, authorization: str = Header(), current=Depends(user)):
    from .home_ai_proposals import list_proposals

    browser_token_hash = digest(authorization[7:])
    with connect() as db:
        db.execute('BEGIN')
        now = time()
        person = _parent_login(db, current['id'], browser_token_hash, now)
        if not person:
            raise _error(401, '登录已过期')
        _check_portal(person, portal)
        record = _browser_record(db, current['id'], browser_token_hash, portal)
        if not record or record['role'] != person['role'] or record['expires_at'] <= now:
            return JSONResponse(None, headers=_PRIVATE)
        return JSONResponse({**_public(record), 'proposals': list_proposals(db, record)}, headers=_PRIVATE)


@router.delete('/assistant-sessions/{session_id}')
def revoke_session(session_id: str, authorization: str = Header(), current=Depends(user)):
    browser_token_hash = digest(authorization[7:])
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        if not _parent_login(db, current['id'], browser_token_hash, time()):
            raise _error(401, '登录已过期')
        record = _record(db, session_id)
        if not record or record['owner_id'] != current['id'] or record['browser_token_hash'] != browser_token_hash:
            raise _error(404, '该助手会话不存在')
        db.execute('DELETE FROM objects WHERE id=? AND kind=?', (record['id'], _KIND))
    return JSONResponse({'id': record['id'], 'revoked': True}, headers=_PRIVATE)


@router.post('/assistant-sessions/{session_id}/proposals/{proposal_id}')
def decide(session_id: str, proposal_id: UUID, body: AssistantDecision,
           authorization: str = Header(), current=Depends(user)):
    from .home_ai_proposals import decide_proposal

    browser_token_hash = digest(authorization[7:])
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        now = time()
        person = _parent_login(db, current['id'], browser_token_hash, now)
        if not person:
            raise _error(401, '登录已过期')
        record = _record(db, session_id)
        if not record or record['owner_id'] != current['id'] or record['browser_token_hash'] != browser_token_hash:
            raise _error(404, '该助手会话不存在')
        if record['expires_at'] <= now or person['role'] != record['role']:
            raise _error(409, '助手会话已失效，请重新授权。')
        _check_portal(person, record['portal'])
        result = decide_proposal(db, record, _scoped_actor(person, record['portal']), str(proposal_id), body.decision)
    return JSONResponse(result, headers=_PRIVATE)


def _manifest(session_id, request, authorization, *, oauth=False):
    from .home_ai_actions import operations
    from .home_ai_proposals import list_proposals

    with connect() as db:
        db.execute('BEGIN')
        record, _ = external_access(db, session_id, authorization, request, oauth=oauth)
        result = {**_public(record), 'operations': operations(record['portal']),
                  'proposals': list_proposals(db, record)}
        if oauth:
            result.update(actions_url=router.prefix + _ACTIONS_PATH, request_method='POST',
                          request_body=AssistantActionRequest.model_json_schema(),
                          proposal_confirmation={
                              'pending_status': 'pending_approval',
                              'description': '提案提交后请提醒用户回到首页的 AI 操作助手确认。确认后通过操作目录查看处理结果。',
                          })
        return JSONResponse(result, headers=_PRIVATE)


def _action(session_id, body, request, authorization, *, oauth=False):
    from .home_ai_actions import execute_action, is_proposal

    with connect() as db:
        write = any(is_proposal(portal, body.action) for portal in ('management', 'teaching'))
        db.execute('BEGIN IMMEDIATE' if write else 'BEGIN')
        record, current = external_access(db, session_id, authorization, request, oauth=oauth)
        result = execute_action(db, record, current, body.action, body.arguments)
    return JSONResponse(result, headers=_PRIVATE)


@router.get('/assistant/operations')
def oauth_operations(request: Request, authorization: str | None = Header(default=None)):
    return _manifest(None, request, authorization, oauth=True)


@router.post(_ACTIONS_PATH)
def oauth_action(body: AssistantActionRequest, request: Request, authorization: str | None = Header(default=None)):
    return _action(None, body, request, authorization, oauth=True)


# Allow prompts copied before OAuth rollout to finish within their original TTL.
@router.get('/assistant-api/{session_id}', include_in_schema=False)
def assistant_manifest(session_id: str, request: Request, authorization: str | None = Header(default=None)):
    return _manifest(session_id, request, authorization)


@router.post('/assistant-api/{session_id}/actions', include_in_schema=False)
def assistant_action(session_id: str, body: AssistantActionRequest, request: Request,
                     authorization: str | None = Header(default=None)):
    return _action(session_id, body, request, authorization)
