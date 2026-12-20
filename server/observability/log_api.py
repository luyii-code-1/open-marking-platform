import json
from typing import Annotated
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from ..cache import mark_db_dirty
from ..db import add_audit, connect, get, objects
from ..dependencies import system_admin
from . import log_settings as settings

router = APIRouter(prefix='/api/v1/system/logging', tags=['logging'])
Admin = Annotated[dict, Depends(system_admin)]


@router.get('')
def logging_settings(response: Response, current: Admin):
    response.headers['Cache-Control'] = 'private, no-store'
    with connect() as db:
        return settings.public(db)


@router.get('/storage')
def logging_storage(response: Response, current: Admin):
    response.headers['Cache-Control'] = 'private, no-store'
    with connect() as db:
        config = settings.read(db)
        rows = db.execute("""SELECT c.relname, pg_total_relation_size(c.oid) AS bytes,
                    GREATEST(0, s.n_live_tup) AS estimated_rows
                FROM pg_class c
                JOIN pg_namespace n ON n.oid=c.relnamespace AND n.nspname=current_schema()
                LEFT JOIN pg_stat_user_tables s ON s.relid=c.oid
                WHERE c.relname IN ('audit','request_log','scanner_diagnostic_logs','scores','business_audit_events','business_audit_markers')
                ORDER BY c.relname""").fetchall()
        from ..scanner_diagnostics import MAX_PER_DEVICE
        receipts = sorted(objects(db, 'log-archive-receipts'), key=lambda r: float(r.get('at') or 0), reverse=True)[:20]
        connections = [
            {'id': c['id'], 'name': c.get('name') or c['id'], 'kind': c.get('kind')}
            for c in objects(db, 'storage-connections')
            if c.get('kind') in ('s3', 'ros')
        ]
        return {
            'tables': [dict(row) for row in rows],
            'request_retention_days': config.request_retention_days,
            'scanner_retention_days': config.request_retention_days,
            'scanner_max_per_device': MAX_PER_DEVICE,
            'receipts': receipts,
            'connections': connections,
        }


@router.put('')
def save_logging_settings(config: settings.LogSettings, request: Request, current: Admin):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        old = settings.read(db)
        if config.revision != old.revision:
            raise HTTPException(409, '日志设置已修改，请刷新后重试')
        from .log_archive import validate
        from ..storage_connections import cipher
        stored = get(db, settings.SETTINGS_ID, settings.SETTINGS_KIND) or {}
        password = stored.get('archive_ftp_password_ciphertext')
        validate(config, db, password)
        if config.archive_ftp_password:
            password = cipher(True).encrypt(config.archive_ftp_password.get_secret_value().encode()).decode()
        config.revision += 1
        public_body = config.model_dump(mode='json')
        stored_body = {'id': settings.SETTINGS_ID, **public_body, 'archive_ftp_password_ciphertext': password}
        encoded = json.dumps(stored_body, ensure_ascii=False)
        existing = db.execute('SELECT 1 FROM objects WHERE id=?', (settings.SETTINGS_ID,)).fetchone()
        if existing:
            db.execute('UPDATE objects SET body=?, deleted=0 WHERE id=?', (encoded, settings.SETTINGS_ID))
        else:
            db.execute('INSERT INTO objects(id,kind,body) VALUES(?,?,?)', (settings.SETTINGS_ID, settings.SETTINGS_KIND, encoded))
        add_audit(
            db,
            current['id'],
            'logging.configure',
            settings.SETTINGS_ID,
            {**public_body, 'archive_ftp_password_saved': bool(password)},
        )
        mark_db_dirty(db, settings.SETTINGS_KIND)
        body = settings.public(db)
    retention = getattr(request.app.state, 'log_retention', None)
    if retention:
        retention.next_purge = 0
        retention.wake.set()
    return body
