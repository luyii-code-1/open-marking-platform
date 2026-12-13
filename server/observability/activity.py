"""Authenticated web page history and per-account presence."""
from collections import Counter
from hashlib import sha256
import time
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StrictBool, UUID4, ValidationError

from .. import db as database
from ..browser_sessions import digest
from ..dependencies import system_admin, user
from . import activity_store
from .access_api import Service, storage_call, window
from .activity_pages import PAGES, page_titles
from .analytics import check_origin

router = APIRouter(prefix='/api/v1', tags=['account-activity'])
STATES = ('active', 'idle', 'background', 'offline')


class Activity(BaseModel):
    model_config = ConfigDict(extra='forbid')
    tab: UUID4
    visit: UUID4
    seq: int = Field(strict=True, ge=1, le=2**53 - 1)
    view: str = Field(max_length=80)
    refs: dict[Literal['project', 'subject', 'grade', 'group', 'template', 'question', 'cls'], UUID]
    state: Literal['visible', 'hidden', 'closed']
    platform: Literal['desktop', 'mobile']
    pwa: StrictBool
    idle_ms: int | None = Field(strict=True, ge=0, le=2**53 - 1)


def _session_key(token_digest):
    # The telemetry store must never contain a bearer token or a session lookup key.
    return sha256(('web-activity:' + token_digest).encode()).hexdigest()[:32]


@router.post('/telemetry/activity', status_code=204)
async def record_activity(request: Request, current=Depends(user)):
    check_origin(request)
    if request.headers.get('content-type', '').split(';', 1)[0].strip().lower() != 'application/json':
        raise HTTPException(415, '需要 JSON 请求')
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > 1024:
            raise HTTPException(413, '活动记录过大')
        data.extend(chunk)
    try:
        body = Activity.model_validate_json(data)
    except ValidationError:
        raise HTTPException(422, '活动记录格式无效') from None
    if body.view not in PAGES:
        raise HTTPException(422, '页面标识无效')
    now = time.time()
    event = body.model_dump(mode='json', exclude={'idle_ms'})
    request.app.state.access_log.offer({
        **event, 'kind': 'activity', 'ts': now, 'actor': current['id'],
        'session': _session_key(digest(request.headers['authorization'][7:])),
        'last_action': None if body.idle_ms is None else max(0, now - body.idle_ms / 1000),
    })
    # A status heartbeat must not count as a business request or renew the session.
    request.state.activity_heartbeat = True
    return Response(status_code=204, headers={'Cache-Control': 'no-store'})


def _since(guard, hours):
    retention = guard.retention_days * 24
    return time.time() - 3600 * min(hours or retention, retention)


def _visits(rows):
    titles = page_titles(rows)
    return [{**{key: row[key] for key in ('id', 'ts', 'platform', 'pwa')}, 'title': title}
            for row, title in zip(rows, titles, strict=True)]


@router.get('/system/access/activity', dependencies=[Depends(system_admin)])
def account_activity(guard: Service, hours: int = Depends(window),
                     status: Literal['all', 'active', 'idle', 'background', 'offline'] = 'all',
                     q: str = Query('', max_length=100), offset: int = Query(0, ge=0),
                     limit: int = Query(20, ge=1, le=100)):
    with database.connect() as db:
        sessions = {(row['user_id'], _session_key(row['token'])) for row in db.execute(
            'SELECT user_id,token FROM sessions WHERE expires>?', (time.time(),))}
        people = {row['id']: dict(row) for row in db.execute('SELECT id,name,username,role FROM users')}
    since = _since(guard, hours)
    rows = storage_call(activity_store.latest, guard.store, since, sessions)
    visits = storage_call(activity_store.visit_counts, guard.store, since)
    query = q.strip().casefold()
    candidates = []
    for row in rows:
        person = people.get(row['actor'])
        if not person or query and query not in (person['name'] + ' ' + person['username']).casefold():
            continue
        candidates.append({**row, **{key: person[key] for key in ('username', 'name', 'role')},
                           'visits': visits.get(row['actor'], 0)})
    counts = Counter(row['status'] for row in candidates)
    if status != 'all':
        candidates = [row for row in candidates if row['status'] == status]
    candidates.sort(key=lambda row: (STATES.index(row['status']), -(row['last_action'] or row['ts']), row['actor']))
    page = candidates[offset:offset + limit]
    fields = ('actor', 'name', 'username', 'role', 'status', 'last_action', 'last_seen', 'visits')
    items = [{**visit, **{key: row[key] for key in fields}} for row, visit in zip(page, _visits(page))]
    return {'items': items, 'total': len(candidates), 'total_visits': sum(row['visits'] for row in candidates),
            'counts': {key: counts[key] for key in STATES}}


@router.get('/system/access/activity/{actor}', dependencies=[Depends(system_admin)])
def account_history(actor: UUID, guard: Service, hours: int = Depends(window),
                    before: int | None = Query(None, ge=1, le=2**63 - 1),
                    limit: int = Query(50, ge=1, le=100)):
    since = _since(guard, hours)
    rows = storage_call(activity_store.history, guard.store, str(actor), since, before, limit + 1)
    count = storage_call(activity_store.history_count, guard.store, str(actor), since)
    return {'items': _visits(rows[:limit]), 'total_visits': count,
            'next_before': rows[limit - 1]['id'] if len(rows) > limit else None}
