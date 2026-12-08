"""Same-origin page-view collection and administrator traffic analytics."""
import hashlib
import json
import os
import time
from typing import Annotated, Literal
from urllib.parse import urlsplit
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response

from . import db as database
from .dependencies import system_admin
from .http_access_api import Service, storage_call, window
from .http_guard_timeline import timeline
from .site_domains import configured_origins


router = APIRouter(prefix='/api/v1')
PAGES = {
    'dashboard', 'scanner', 'subject-catalog', 'electives', 'exams', 'marking', 'exceptions',
    'results', 'people', 'conversions', 'settings', 'account', 'archives', 'lesson', 'teacher-templates',
    'assistant-oauth', 'login', 'login/admin', 'login/marking',
    'http-guard/overview', 'http-guard/accounts', 'http-guard/events', 'http-guard/policies',
    'http-guard/performance', 'http-guard/traffic',
}


def check_origin(request):
    supplied = request.headers.get('origin', '')
    site = request.headers.get('sec-fetch-site')
    try:
        origin = urlsplit(supplied)
        valid = (origin.scheme in ('http', 'https') and not origin.path and not origin.query and not origin.fragment
                 and not origin.username and not origin.password and origin.netloc
                 and origin.netloc.lower() == request.headers.get('host', '').lower())
        # The edge proxy terminates TLS. Modern browsers attest the origin relation directly.
        # Older clients behind the proxy can use the configured public origin.
        if valid and site is None and origin.scheme != request.url.scheme:
            configured = os.getenv('OMP_WS_ORIGINS', '') + ',' + os.getenv('OMP_WEBAUTHN_ORIGINS', '')
            valid = supplied in configured_origins() or supplied in (value.strip() for value in configured.split(','))
    except ValueError:
        valid = False
    if not valid or site not in (None, 'same-origin'):
        raise HTTPException(403, '仅接收同源页面访问')


def uuid4_value(value):
    if not isinstance(value, str) or len(value) != 36:
        raise ValueError
    parsed = UUID(value)
    if parsed.version != 4 or str(parsed) != value.lower():
        raise ValueError
    return parsed


@router.post('/telemetry/page-view', status_code=204)
async def collect_page_view(request: Request):
    check_origin(request)
    guard = request.app.state.http_guard
    if request.headers.get('content-type', '').split(';', 1)[0].strip().lower() != 'application/json':
        raise HTTPException(415, '需要 JSON 请求')
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > 512:
            raise HTTPException(413, '页面访问事件过大')
        data.extend(chunk)
    try:
        body = json.loads(data)
        if not isinstance(body, dict) or set(body) != {'id', 'visitor', 'page'} or body['page'] not in PAGES:
            raise ValueError
        view_id = uuid4_value(body['id'])
        visitor = uuid4_value(body['visitor'])
    except (ValueError, TypeError, UnicodeError, RecursionError) as error:
        raise HTTPException(422, '页面访问事件格式无效') from error
    if guard.client_ip(request.scope) not in ('127.0.0.1', '::1'):
        guard.offer({'kind': 'page_view', 'ts': time.time(), 'id': str(view_id),
                     'visitor': hashlib.sha256(visitor.bytes).digest(), 'page': body['page']})
    return Response(status_code=204, headers={'Cache-Control': 'no-store'})


def _enrich_accounts_and_roles(result):
    accounts = result.get('accounts') or []
    user_ids = {item['actor'] for item in accounts if item.get('actor_kind') == 'user' and item.get('actor')}
    profiles = {}
    profiles_by_username = {}
    if user_ids:
        try:
            with database.connect() as db:
                for row in db.execute('SELECT id, username, name, role FROM users').fetchall():
                    entry = {
                        'username': row['username'] or '',
                        'name': row['name'] or '',
                        'role': row['role'] or 'teacher',
                    }
                    if row['id']:
                        profiles[row['id']] = entry
                    if entry['username']:
                        profiles_by_username[entry['username']] = entry
        except Exception:
            profiles = {}
            profiles_by_username = {}

    role_buckets = {}

    def add_role(role_key, entities, requests, errors, bytes_out):
        bucket = role_buckets.setdefault(role_key, {'role': role_key, 'entities': 0, 'requests': 0, 'errors': 0, 'bytes_out': 0})
        bucket['entities'] += entities
        bucket['requests'] += requests
        bucket['errors'] += errors
        bucket['bytes_out'] += bytes_out

    for item in accounts:
        kind = item.get('actor_kind')
        if kind == 'device':
            item['role'] = 'scanner'
            item['username'] = item.get('actor_label') or item['actor']
            item['name'] = item.get('actor_label') or item['actor']
            add_role('scanner', 1, item['requests'], item['errors_4xx'] + item['errors_5xx'], item['bytes_out'])
        else:
            actor_id = str(item.get('actor') or '')
            looks_like_uuid = len(actor_id) == 36 and actor_id.count('-') == 4
            profile = profiles.get(actor_id)
            if profile is None and not looks_like_uuid:
                profile = profiles_by_username.get(item.get('actor_label') or actor_id)
            role = profile['role'] if profile else 'unknown'
            item['role'] = role
            item['username'] = (profile['username'] if profile else '') or item.get('actor_label') or actor_id
            item['name'] = (profile['name'] if profile else '') or item.get('actor_label') or actor_id
            add_role(role, 1, item['requests'], item['errors_4xx'] + item['errors_5xx'], item['bytes_out'])

    anon = (result.get('actor_kinds') or {}).get('anonymous')
    if anon and anon.get('requests', 0) > 0:
        add_role('anonymous', anon.get('entities', 0), anon.get('requests', 0), anon.get('errors', 0), anon.get('bytes_out', 0))

    order = {'admin': 0, 'manager': 1, 'teacher': 2, 'scanner': 3, 'unknown': 4, 'anonymous': 5}
    result['roles'] = sorted(role_buckets.values(), key=lambda r: (-r['requests'], order.get(r['role'], 9)))
    result['account_summary'] = {
        'total_accounts': len(accounts),
        'multi_ip_accounts': sum(1 for item in accounts if (item.get('unique_ips') or 0) > 1),
        'error_accounts': sum(1 for item in accounts if ((item.get('errors_4xx') or 0) + (item.get('errors_5xx') or 0)) > 0),
        'shown_accounts': min(len(accounts), 100),
        'truncated': len(accounts) > 100,
    }
    result['accounts'] = accounts[:100]
    return result


@router.get('/system/http-guard/analytics', dependencies=[Depends(system_admin)])
def analytics(guard: Service, hours: int = Depends(window)):
    result = storage_call(guard.store.analytics, hours)
    return _enrich_accounts_and_roles(result)


@router.get('/system/http-guard/timeline', dependencies=[Depends(system_admin)])
def traffic_timeline(guard: Service, start: Annotated[int, Query(ge=0, le=253402300799)],
                     end: Annotated[int, Query(ge=0, le=253402300799)],
                     interval: Literal['auto', 'minute', 'hour', 'day'] = 'auto'):
    return storage_call(timeline, guard.store, start, end, interval)
