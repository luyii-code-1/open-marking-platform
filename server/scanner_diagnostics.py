"""Store a bounded, structured timeline from paired scanner clients."""
import re
import time
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.routing import APIRoute
from pydantic import BaseModel, Field, ValidationError
from starlette.concurrency import run_in_threadpool

from .db import connect
from .dependencies import admin, require, scan_user
from .scanner_auth import active


RETENTION_SECONDS = 30 * 86400
MAX_PER_DEVICE = 10000
MAX_ENTRIES = 50
MAX_PAYLOAD_BYTES = 24 * 1024
MAX_CLOCK_DRIFT_SECONDS = 300

EventType = Literal[
    'client_started', 'connection_failed', 'capture_started', 'capture_progress',
    'capture_completed', 'capture_stopped', 'capture_auto_stopped', 'capture_failed',
    'recognition_completed', 'recognition_failed', 'upload_started', 'upload_completed',
    'upload_failed',
]
Reason = Literal[
    'device_not_selected', 'device_offline', 'device_busy', 'paper_jam', 'no_pages',
    'timeout', 'cancelled', 'driver_error', 'disk_write_error', 'missing_binding', 'missing_qr',
    'wrong_paper', 'multiple_qr', 'missing_markers', 'low_resolution', 'low_dpi', 'blur', 'blurry',
    'too_large', 'recognition_error', 'candidate_issue', 'fatal_paper_error',
    'offline', 'server_rejected', 'upload_error', 'storage_error', 'transient_error',
]
PageCount = Annotated[int, Field(ge=0, le=100000)]


class DiagnosticEvent(BaseModel, extra='forbid', strict=True):
    id: UUID
    occurred_at: int = Field(ge=0, le=4102444800)
    event: EventType
    level: Literal['info', 'warning', 'error']
    pages: PageCount | None = None
    failed: PageCount | None = None
    reason: Reason | None = None
    detail: str | None = Field(default=None, max_length=240)


class DiagnosticBatch(BaseModel, extra='forbid', strict=True):
    client_version: str = Field(max_length=17, pattern=r'^[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}$')
    events: list[DiagnosticEvent] = Field(min_length=1, max_length=MAX_ENTRIES)


class PrivateDiagnosticRoute(APIRoute):
    def get_route_handler(self):
        route = super().get_route_handler()

        async def handle(request):
            try:
                response = await route(request)
            except HTTPException as exc:
                headers = {**(exc.headers or {}), 'Cache-Control': 'private, no-store'}
                raise HTTPException(exc.status_code, exc.detail, headers) from None
            response.headers['Cache-Control'] = 'private, no-store'
            return response

        return handle


router = APIRouter(prefix='/api/v1/scanner', route_class=PrivateDiagnosticRoute)


def store_batch(device_id: str, batch: DiagnosticBatch):
    now = int(time.time())
    rows = [
        (device_id, item.id, item.occurred_at if item.occurred_at <= now + MAX_CLOCK_DRIFT_SECONDS else now,
         item.event, item.level, item.pages, item.failed, item.reason, item.detail, batch.client_version)
        for item in batch.events if item.occurred_at > now - RETENTION_SECONDS
    ]
    if not rows:
        return
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        # Device authorization may have changed while the request body arrived.
        active(db, device_id)
        db.executemany("""
            INSERT INTO scanner_diagnostic_logs
                (device_id, id, occurred_at, event, level, pages, failed, reason, detail, client_version)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (device_id, id) DO NOTHING
        """, rows)
        from .observability.log_settings import read
        if read(db).archive_target == 'none':
            db.execute("""
            DELETE FROM scanner_diagnostic_logs WHERE device_id=? AND id IN (
                SELECT id FROM scanner_diagnostic_logs WHERE device_id=?
                ORDER BY occurred_at DESC, id DESC LIMIT ? OFFSET ?
            )
            """, (device_id, device_id, MAX_ENTRIES, MAX_PER_DEVICE))


@router.post('/diagnostic-logs')
async def receive_diagnostics(request: Request, current=Depends(scan_user)):
    if current['role'] != 'scanner':
        raise HTTPException(403, '只有已配对的扫描设备可以上传日志')
    if request.headers.get('content-type', '').partition(';')[0].strip().lower() != 'application/json':
        raise HTTPException(415, '需要 JSON 格式的扫描日志')
    size = request.headers.get('content-length')
    if size is not None:
        if not re.fullmatch(r'[0-9]{1,12}', size):
            raise HTTPException(400, '扫描日志请求长度无效')
        if int(size) > MAX_PAYLOAD_BYTES:
            raise HTTPException(413, '扫描日志请求过大')
    payload = bytearray()
    async for chunk in request.stream():
        if len(payload) + len(chunk) > MAX_PAYLOAD_BYTES:
            raise HTTPException(413, '扫描日志请求过大')
        payload.extend(chunk)
    try:
        batch = DiagnosticBatch.model_validate_json(payload)
    except ValidationError:
        # The response must not reflect the rejected payload back to the sender.
        raise HTTPException(422, '扫描日志包含无效或不受支持的字段') from None
    await run_in_threadpool(store_batch, current['id'], batch)
    return {'accepted': len(batch.events)}


def parse_cursor(before: str | None):
    if before is None:
        return None
    timestamp, _, event_id = before.partition(':')
    if re.fullmatch(r'[0-9]{1,10}', timestamp) and len(event_id) == 36:
        try:
            return int(timestamp), UUID(event_id)
        except ValueError:
            pass
    raise HTTPException(422, '日志分页位置无效')


@router.get('/devices/{identifier}/diagnostic-logs')
def get_diagnostics(identifier: str, limit: str = '50', before: str | None = None, current=Depends(admin)):
    if not re.fullmatch(r'[0-9]{1,3}', limit) or not 1 <= int(limit) <= 100:
        raise HTTPException(422, '每页日志数量需为 1 至 100 条')
    page_size = int(limit)
    cursor = parse_cursor(before)
    with connect() as db:
        db.execute('BEGIN')
        device = require(db, identifier, 'scanner-devices')
        if current['role'] != 'admin' and device.get('owner_id') != current['id']:
            raise HTTPException(403, '仅可查看本人授权设备的日志')
        query = """
            SELECT id, occurred_at, event, level, pages, failed, reason, detail, client_version
            FROM scanner_diagnostic_logs WHERE device_id=? AND occurred_at>?
        """
        parameters = [identifier, int(time.time()) - RETENTION_SECONDS]
        if cursor is not None:
            query += ' AND (occurred_at, id) < (?, ?)'
            parameters.extend(cursor)
        rows = db.execute(query + ' ORDER BY occurred_at DESC, id DESC LIMIT ?', (*parameters, page_size + 1)).fetchall()
    items = [dict(row) for row in rows[:page_size]]
    next_cursor = None
    if len(rows) > page_size:
        last = items[-1]
        next_cursor = f"{last['occurred_at']}:{last['id']}"
    return {'items': items, 'next_cursor': next_cursor}


@router.get('/diagnostic-logs')
def query_all_diagnostics(
    device_id: str = '',
    level: str = '',
    event: str = '',
    reason: str = '',
    q: str = '',
    limit: str = '50',
    before: str | None = None,
    current=Depends(admin),
):
    if not re.fullmatch(r'[0-9]{1,3}', limit) or not 1 <= int(limit) <= 100:
        raise HTTPException(422, '每页日志数量需为 1 至 100 条')
    page_size = int(limit)
    cursor = parse_cursor(before)
    clauses = ['l.occurred_at>?']
    params: list = [int(time.time()) - RETENTION_SECONDS]
    if device_id.strip():
        clauses.append('l.device_id=?')
        params.append(device_id.strip())
    if level.strip():
        clauses.append('l.level=?')
        params.append(level.strip())
    if event.strip():
        clauses.append('l.event=?')
        params.append(event.strip())
    if reason.strip():
        clauses.append('l.reason=?')
        params.append(reason.strip())
    if q.strip():
        needle = q.strip()
        fields = ["l.device_id", "l.event", "l.reason", "l.detail", "l.client_version", "json_extract(d.body,'$.label')"]
        clauses.append('(' + ' OR '.join(f"instr(lower(COALESCE({f},'')),lower(?))>0" for f in fields) + ')')
        params.extend([needle] * len(fields))
    if cursor is not None:
        clauses.append('(l.occurred_at, l.id) < (?, ?)')
        params.extend(cursor)
    where = ' WHERE ' + ' AND '.join(clauses)
    with connect() as db:
        db.execute('BEGIN')
        rows = db.execute(
            """SELECT l.device_id, l.id, l.occurred_at, l.event, l.level, l.pages, l.failed, l.reason, l.detail,
                      l.client_version, json_extract(d.body,'$.label') AS device_label
               FROM scanner_diagnostic_logs l
               LEFT JOIN objects d ON d.id=l.device_id AND d.kind='scanner-devices'"""
            + where
            + ' ORDER BY l.occurred_at DESC, l.id DESC LIMIT ?',
            (*params, page_size + 1),
        ).fetchall()
    items = [dict(row) for row in rows[:page_size]]
    next_cursor = None
    if len(rows) > page_size:
        last = items[-1]
        next_cursor = f"{last['occurred_at']}:{last['id']}"
    return {'items': items, 'next_cursor': next_cursor}


def purge_expired():
    cutoff = int(time.time()) - RETENTION_SECONDS
    with connect() as db:
        if not db.execute('SELECT 1 FROM scanner_diagnostic_logs WHERE occurred_at<=? LIMIT 1', (cutoff,)).fetchone():
            return
        db.execute("""
            DELETE FROM scanner_diagnostic_logs WHERE (device_id, id) IN (
                SELECT device_id, id FROM scanner_diagnostic_logs WHERE occurred_at<=?
                ORDER BY occurred_at LIMIT 2000
            )
        """, (cutoff,))
