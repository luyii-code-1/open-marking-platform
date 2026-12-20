from .beijing_time import BJT, log_export_row
"""System disk usage summary and log retention/cleanup/packaging endpoints."""
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import shutil
import tempfile
from uuid import NAMESPACE_URL, uuid5
import zipfile
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse
from starlette.background import BackgroundTask
from . import db as database
from .db import connect, get, put
from .dependencies import system_admin

router = APIRouter(prefix='/api/v1/system')
RETENTION_SETTING_ID = str(uuid5(NAMESPACE_URL, 'omp:system-log-retention'))


def _dir_size(path: Path) -> tuple[int, int]:
    if not path.exists():
        return 0, 0
    total = 0
    count = 0
    for root, _, files in os.walk(path):
        for fname in files:
            fp = Path(root) / fname
            try:
                total += fp.stat().st_size
                count += 1
            except OSError:
                pass
    return total, count


def _get_retention_days(db) -> int:
    from .observability import log_settings
    return log_settings.read(db).request_retention_days


@router.get('/storage-summary')
def storage_summary(current=Depends(system_admin)):
    root = database.ROOT
    root.mkdir(parents=True, exist_ok=True)
    disk = shutil.disk_usage(root)
    categories = [
        ('pages', '扫描图片（pages）', root / 'pages'),
        ('archives', '考试归档（archives）', root / 'archives'),
        ('backups', '数据库备份（backups）', root / 'backups'),
        ('assets', '题卡底图与资源（assets）', root / 'assets'),
        ('template-pdfs', '题卡 PDF', root / 'template-pdfs'),
        ('scanner-distribution', '扫描端安装包（scanner-distribution）', root / 'scanner-distribution'),
        ('access-analytics', '站点访问统计', root / 'http-guard'),
        ('logs', '文件日志（logs）', root / 'logs'),
    ]
    breakdown = []
    tracked_bytes = 0
    for key, label, path in categories:
        size, count = _dir_size(path)
        tracked_bytes += size
        breakdown.append({'key': key, 'label': label, 'bytes': size, 'files': count})

    with connect() as db:
        req_count = db.execute('SELECT COUNT(*) FROM request_log').fetchone()[0]
        req_oldest = db.execute('SELECT MIN(created) FROM request_log').fetchone()[0]
        audit_count = db.execute('SELECT COUNT(*) FROM audit').fetchone()[0]
        retention_days = _get_retention_days(db)

    return {
        'disk': {'total': disk.total, 'used': disk.used, 'free': disk.free},
        'data_root': str(root),
        'tracked_bytes': tracked_bytes,
        'breakdown': breakdown,
        'logs': {
            'request_log_count': req_count,
            'request_log_oldest': req_oldest,
            'audit_count': audit_count,
            'retention_days': retention_days,
        },
    }


@router.put('/log-retention')
def update_log_retention(body: dict, request: Request, current=Depends(system_admin)):
    days = body.get('retention_days')
    if type(days) is not int or not 0 <= days <= 3650:
        raise HTTPException(422, '保留天数需为 0 至 3650 的整数（0 表示不限）')
    from .observability import log_settings
    from .cache import mark_db_dirty
    from .db import add_audit
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        current_cfg = log_settings.read(db)
        stored = get(db, log_settings.SETTINGS_ID, log_settings.SETTINGS_KIND) or {}
        password = stored.get('archive_ftp_password_ciphertext')
        current_cfg.request_retention_days = days
        current_cfg.revision += 1
        public_body = current_cfg.model_dump(mode='json')
        stored_body = {'id': log_settings.SETTINGS_ID, **public_body, 'archive_ftp_password_ciphertext': password}
        encoded = json.dumps(stored_body, ensure_ascii=False)
        existing = db.execute('SELECT 1 FROM objects WHERE id=?', (log_settings.SETTINGS_ID,)).fetchone()
        if existing:
            db.execute('UPDATE objects SET body=?, deleted=0 WHERE id=?', (encoded, log_settings.SETTINGS_ID))
        else:
            db.execute('INSERT INTO objects(id,kind,body) VALUES(?,?,?)', (log_settings.SETTINGS_ID, log_settings.SETTINGS_KIND, encoded))
        add_audit(db, current['id'], 'logging.configure', log_settings.SETTINGS_ID, {**public_body, 'archive_ftp_password_saved': bool(password)})
        mark_db_dirty(db, log_settings.SETTINGS_KIND)
    retention = getattr(request.app.state, 'log_retention', None)
    if retention:
        retention.next_purge = 0
        retention.wake.set()
    return {'retention_days': days}


@router.post('/logs/cleanup')
def cleanup_logs(body: dict | None = None, current=Depends(system_admin)):
    payload = body or {}
    from .observability import log_settings
    from .observability.retention import purge_database, purge_files
    with connect() as db:
        config = log_settings.read(db)
        explicit_days = payload.get('days')
        if explicit_days is None:
            days = config.request_retention_days
            if days == 0:
                return {'deleted_request_logs': 0, 'deleted_files': 0, 'freed_bytes': 0, 'days': 0}
        else:
            days = explicit_days
        if type(days) is not int or not 0 <= days <= 3650:
            raise HTTPException(422, '清理天数参数无效')
        cutoff_dt = datetime.now(timezone.utc) + timedelta(seconds=1) if days == 0 else datetime.now(timezone.utc) - timedelta(days=days)
        cutoff_iso = cutoff_dt.isoformat(timespec='milliseconds')
        deleted_req = 0
        while True:
            batch = purge_database(db, database.ROOT, config, 'request_log', cutoff_iso)
            deleted_req += batch
            if batch == 0:
                break
        deleted_files, freed_bytes = purge_files(database.ROOT, config, cutoff_dt.timestamp())
        return {'deleted_request_logs': max(0, deleted_req or 0), 'deleted_files': deleted_files, 'freed_bytes': freed_bytes, 'days': days}


@router.get('/logs/export')
def export_logs(days: int = Query(30, ge=0, le=3650), current=Depends(system_admin)):
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(prefix='omp-logs-', suffix='.zip', delete=False) as tmp:
            tmp_path = Path(tmp.name)
        cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat(timespec='milliseconds') if days > 0 else None
        cutoff_ts = (datetime.now(timezone.utc) - timedelta(days=days)).timestamp() if days > 0 else None
        with connect() as db:
            db.execute('BEGIN')
            if cutoff:
                req_rows = db.execute('SELECT * FROM request_log WHERE created >= ? ORDER BY seq DESC', (cutoff,)).fetchall()
                audit_rows = db.execute('SELECT * FROM audit WHERE created >= ? ORDER BY rowid DESC', (cutoff,)).fetchall()
            else:
                req_rows = db.execute('SELECT * FROM request_log ORDER BY seq DESC').fetchall()
                audit_rows = db.execute('SELECT * FROM audit ORDER BY rowid DESC').fetchall()

        with zipfile.ZipFile(tmp_path, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
            req_lines = '\n'.join(json.dumps(log_export_row(r), ensure_ascii=False, default=str) for r in req_rows)
            audit_lines = '\n'.join(json.dumps(log_export_row(r), ensure_ascii=False, default=str) for r in audit_rows)
            zf.writestr('request_log.jsonl', req_lines.encode('utf-8'))
            zf.writestr('audit.jsonl', audit_lines.encode('utf-8'))
            zf.writestr(
                'summary.json',
                json.dumps({
                    'exported_at': datetime.now(BJT).isoformat(),
                    'days': days,
                    'time_zone': 'Asia/Shanghai',
                    'request_log_rows': len(req_rows),
                    'audit_rows': len(audit_rows),
                    'truncated': False,
                }, ensure_ascii=False, indent=2).encode('utf-8'),
            )
            logs_dir = database.ROOT / 'logs'
            if logs_dir.is_dir():
                for fp in logs_dir.rglob('*'):
                    if fp.is_file():
                        try:
                            if cutoff_ts is not None and fp.stat().st_mtime < cutoff_ts:
                                continue
                            zf.write(fp, arcname='files/' + str(fp.relative_to(logs_dir)).replace('\\', '/'))
                        except OSError:
                            pass

        stamp = datetime.now(BJT).strftime('%Y%m%d-%H%M%S')
        return FileResponse(
            tmp_path,
            media_type='application/zip',
            filename=f'omp-logs-{stamp}.zip',
            headers={'Cache-Control': 'no-store'},
            background=BackgroundTask(tmp_path.unlink, missing_ok=True),
        )
    except BaseException:
        if tmp_path:
            tmp_path.unlink(missing_ok=True)
        raise
