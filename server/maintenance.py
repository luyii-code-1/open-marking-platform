"""Site-wide read-only maintenance mode state, API endpoints, and write-blocking middleware."""
import asyncio
import os
import re
import time
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from .db import connect, get, put
from .dependencies import system_admin


router = APIRouter(prefix='/api/v1', tags=['maintenance'])
_ID = '7b96b04d-6963-4411-9430-6b4e93b37a0b'
_KIND = 'maintenance-mode'
_HEADERS = {'Cache-Control': 'no-store'}
_TRUE_VALUES = frozenset({'1', 'true', 'yes', 'on'})
_SAFE_METHODS = frozenset({'GET', 'HEAD', 'OPTIONS'})
_API_PREFIXES = ('/api/v1/', '/api/card/v1/')

# Non-GET endpoints allowed while maintenance mode is active:
# - toggling maintenance mode itself (guarded by system_admin and env_locked)
# - authentication / session lifecycle (read-only access for all roles)
# - pure export/download ticket generation and manual database backup
# - non-business page-view / activity telemetry
_ALLOWED_EXACT = frozenset({
    ('PUT', '/api/v1/system/maintenance'),
    ('POST', '/api/v1/auth/login'),
    ('POST', '/api/v1/auth/logout'),
    ('POST', '/api/v1/auth/activity'),
    ('POST', '/api/v1/auth/api-docs-session'),
    ('POST', '/api/v1/passkeys/login/options'),
    ('POST', '/api/v1/passkeys/login/verify'),
    ('POST', '/api/v1/table-export'),
    ('POST', '/api/v1/system/backup'),
    ('POST', '/api/v1/scanner/download-link'),
    ('POST', '/api/v1/telemetry/activity'),
    ('POST', '/api/v1/telemetry/page-view'),
})
_ALLOWED_PATTERNS = (
    ('POST', re.compile(r'^/api/v1/archives/[^/]+/download-link$')),
)


class MaintenanceUpdate(BaseModel):
    model_config = ConfigDict(extra='forbid', str_strip_whitespace=True)
    enabled: bool
    message: str = Field(default='', max_length=200, pattern=r'^[^\x00-\x1f\x7f-\x9f\u2028\u2029]*$')


def env_locked() -> bool:
    return os.getenv('OMP_MAINTENANCE_MODE', '').strip().lower() in _TRUE_VALUES


def env_message() -> str:
    raw = os.getenv('OMP_MAINTENANCE_MESSAGE', '').strip()
    return re.sub(r'[\x00-\x1f\x7f-\x9f\u2028\u2029]+', ' ', raw)[:200]


def read_record(db) -> dict:
    row = get(db, _ID, _KIND) or {}
    return {
        'db_enabled': bool(row.get('enabled', False)),
        'db_message': str(row.get('message') or '').strip()[:200],
        'updated_at': row.get('updated_at'),
        'updated_by': str(row.get('updated_by') or ''),
        'updated_by_name': str(row.get('updated_by_name') or ''),
    }


def _build_state(record: dict) -> dict:
    locked = env_locked()
    override_msg = env_message() if locked else ''
    enabled = locked or bool(record.get('db_enabled', False))
    message = override_msg or str(record.get('db_message') or '')
    return {
        'enabled': enabled,
        'message': message,
        'env_locked': locked,
        'db_enabled': bool(record.get('db_enabled', False)),
        'updated_at': record.get('updated_at'),
        'updated_by_name': str(record.get('updated_by_name') or ''),
    }


def current_state(db=None) -> dict:
    if db is not None:
        return _build_state(read_record(db))
    from .cache import cached_json

    def _compute():
        with connect() as conn:
            return read_record(conn)

    record = cached_json('maintenance-mode-v1', 'public', (_KIND,), 30, _compute)
    return _build_state(record)


def is_maintenance_enabled(db=None) -> bool:
    if env_locked():
        return True
    return bool(current_state(db)['enabled'])


def maintenance_detail(message: str = '') -> str:
    text = (message or '').strip()
    if text:
        return f'系统当前处于维护模式，所有数据为只读状态：{text}'
    return '系统当前处于维护模式，所有数据为只读状态'


def is_allowed_in_maintenance(method: str, path: str) -> bool:
    upper = method.upper()
    if upper in _SAFE_METHODS:
        return True
    if (upper, path) in _ALLOWED_EXACT:
        return True
    for allowed_method, pattern in _ALLOWED_PATTERNS:
        if upper == allowed_method and pattern.match(path):
            return True
    return False


class MaintenanceModeMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http':
            return await self.app(scope, receive, send)
        path = scope.get('path') or ''
        method = (scope.get('method') or 'GET').upper()
        if not path.startswith(_API_PREFIXES) or is_allowed_in_maintenance(method, path):
            return await self.app(scope, receive, send)
        if env_locked():
            state = {'enabled': True, 'message': env_message()}
        else:
            state = await asyncio.to_thread(current_state)
        if state.get('enabled'):
            response = JSONResponse(
                {'detail': maintenance_detail(state.get('message', '')), 'code': 'maintenance_mode'},
                status_code=503,
                headers={
                    'Cache-Control': 'no-store',
                    'X-OMP-Maintenance': '1',
                    'X-OMP-Error-Code': 'maintenance_mode',
                },
            )
            return await response(scope, receive, send)
        return await self.app(scope, receive, send)


def _public_payload(state: dict) -> dict:
    return {
        'enabled': state['enabled'],
        'message': state['message'],
        'env_locked': state['env_locked'],
        'updated_at': state['updated_at'],
        'updated_by_name': state['updated_by_name'],
    }


@router.get('/public/maintenance')
def public_maintenance():
    return JSONResponse(_public_payload(current_state()), headers=_HEADERS)


@router.get('/system/maintenance', dependencies=[Depends(system_admin)])
def system_maintenance():
    return JSONResponse(current_state(), headers=_HEADERS)


@router.put('/system/maintenance')
def save_maintenance(body: MaintenanceUpdate, current=Depends(system_admin)):
    if env_locked():
        raise HTTPException(409, '维护模式已由服务器环境变量 OMP_MAINTENANCE_MODE 强制启用，无法在网页端修改')
    now = time.time()
    actor_name = str(current.get('name') or current.get('username') or '')[:100]
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        put(
            db,
            _KIND,
            {
                'id': _ID,
                'enabled': body.enabled,
                'message': body.message,
                'updated_at': now,
                'updated_by': current['id'],
                'updated_by_name': actor_name,
            },
            current['id'],
        )
        state = current_state(db)
    return JSONResponse(state, headers=_HEADERS)
