"""Scoped sessions, browser approvals, and resources for the homepage assistant."""

import json
from time import time
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .browser_sessions import digest
from .db import connect, get
from .dependencies import is_manager, set_request_actor, user
from .oauth_access import ACCESS_KIND, issue_access, parent_login, read_access, revoke_access, scope_enabled


Portal = Literal['management', 'teaching']
_SCOPES = ('assistant:management', 'assistant:teaching')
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


def _browser_record(db, owner_id, browser_token_hash, portal):
    row = db.execute('''
        SELECT body FROM objects WHERE kind=? AND deleted=0 AND json_extract(body,'$.owner_id')=?
        AND json_extract(body,'$.browser_token_hash')=? AND json_extract(body,'$.portal')=?
        AND json_extract(body,'$.revoked_at') IS NULL ORDER BY rowid DESC LIMIT 1
    ''', (ACCESS_KIND, owner_id, browser_token_hash, portal)).fetchone()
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
        record = get(db, session_id, ACCESS_KIND) if str(UUID(session_id)) == session_id else None
        return record if record and record.get('portal') in ('management', 'teaching') else None
    except (ValueError, TypeError):
        return None


def save_session(db, record):
    """Persist assistant state during a write transaction."""
    updated = db.execute('UPDATE objects SET body=? WHERE id=? AND kind=? AND deleted=0',
                         (json.dumps(record, ensure_ascii=False, allow_nan=False, separators=(',', ':')),
                          record['id'], ACCESS_KIND))
    if updated.rowcount != 1:
        raise _error(409, '助手会话已失效，请重新授权。')


def external_access(db, authorization, request):
    """Validate a dedicated session from inside the caller's transaction."""
    record, current = read_access(db, authorization, _SCOPES, now=time())
    _check_portal(current, record['portal'])
    actor = _scoped_actor(current, record['portal'])
    set_request_actor(request, actor)
    return record, actor


def ensure_assistant_session_replaceable(db, person, browser_token_hash, portal, now):
    _check_portal(person, portal)
    if not scope_enabled(db, f'assistant:{portal}'):
        raise _error(403, '此 OAuth 授权范围已停用')
    previous = _browser_record(db, person['id'], browser_token_hash, portal)
    if (previous and previous['expires_at'] > now and previous['role'] == person['role']
            and any(proposal['status'] == 'pending_approval' for proposal in previous.get('proposals', []))):
        raise _error(409, '当前助手有待确认操作，请在首页处理后再授权。')


def mint_assistant_session(db, person, browser_token_hash, portal, now):
    """Issue an OAuth resource token inside the caller's write transaction."""
    ensure_assistant_session_replaceable(db, person, browser_token_hash, portal, now)
    previous = _browser_record(db, person['id'], browser_token_hash, portal)
    if previous:
        revoke_access(db, previous, now)
    return issue_access(db, person, browser_token_hash, f'assistant:{portal}', now, fields={'portal': portal})


@router.get('/assistant-sessions/current')
def current_session(portal: Portal, authorization: str = Header(), current=Depends(user)):
    from .home_ai_proposals import list_proposals

    browser_token_hash = digest(authorization[7:])
    with connect() as db:
        db.execute('BEGIN')
        now = time()
        person = parent_login(db, current['id'], browser_token_hash, now)
        if not person:
            raise _error(401, '登录已过期')
        _check_portal(person, portal)
        record = _browser_record(db, current['id'], browser_token_hash, portal)
        if (not record or record['role'] != person['role'] or record['expires_at'] <= now
                or not scope_enabled(db, f'assistant:{portal}')):
            return JSONResponse(None, headers=_PRIVATE)
        return JSONResponse({**_public(record), 'proposals': list_proposals(db, record)}, headers=_PRIVATE)


@router.delete('/assistant-sessions/{session_id}')
def revoke_session(session_id: str, authorization: str = Header(), current=Depends(user)):
    browser_token_hash = digest(authorization[7:])
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        now = time()
        if not parent_login(db, current['id'], browser_token_hash, now):
            raise _error(401, '登录已过期')
        record = _record(db, session_id)
        if not record or record['owner_id'] != current['id'] or record['browser_token_hash'] != browser_token_hash:
            raise _error(404, '该助手会话不存在')
        revoke_access(db, record, now)
    return JSONResponse({'id': record['id'], 'revoked': True}, headers=_PRIVATE)


@router.post('/assistant-sessions/{session_id}/proposals/{proposal_id}')
def decide(session_id: str, proposal_id: UUID, body: AssistantDecision,
           authorization: str = Header(), current=Depends(user)):
    from .home_ai_proposals import decide_proposal

    browser_token_hash = digest(authorization[7:])
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        now = time()
        person = parent_login(db, current['id'], browser_token_hash, now)
        if not person:
            raise _error(401, '登录已过期')
        record = _record(db, session_id)
        if not record or record['owner_id'] != current['id'] or record['browser_token_hash'] != browser_token_hash:
            raise _error(404, '该助手会话不存在')
        if (record.get('revoked_at') is not None or record['expires_at'] <= now or person['role'] != record['role']
                or not scope_enabled(db, f"assistant:{record['portal']}")):
            raise _error(409, '助手会话已失效，请重新授权。')
        _check_portal(person, record['portal'])
        result = decide_proposal(db, record, _scoped_actor(person, record['portal']), str(proposal_id), body.decision)
    return JSONResponse(result, headers=_PRIVATE)


@router.get('/assistant/operations')
def oauth_operations(request: Request, authorization: str | None = Header(default=None)):
    from .home_ai_actions import operations
    from .home_ai_proposals import list_proposals

    with connect() as db:
        db.execute('BEGIN')
        record, _ = external_access(db, authorization, request)
        result = {**_public(record), 'operations': operations(record['portal']),
                  'proposals': list_proposals(db, record),
                  'actions_url': router.prefix + _ACTIONS_PATH, 'request_method': 'POST',
                  'request_body': AssistantActionRequest.model_json_schema(),
                  'proposal_confirmation': {
                      'pending_status': 'pending_approval',
                      'description': '提案提交后请提醒用户回到首页的 AI 操作助手确认。确认后通过操作目录查看处理结果。',
                  }}
        return JSONResponse(result, headers=_PRIVATE)


@router.post(_ACTIONS_PATH)
def oauth_action(body: AssistantActionRequest, request: Request, authorization: str | None = Header(default=None)):
    from .home_ai_actions import execute_action, is_proposal

    with connect() as db:
        write = any(is_proposal(portal, body.action) for portal in ('management', 'teaching'))
        db.execute('BEGIN IMMEDIATE' if write else 'BEGIN')
        record, current = external_access(db, authorization, request)
        result = execute_action(db, record, current, body.action, body.arguments)
    return JSONResponse(result, headers=_PRIVATE)
