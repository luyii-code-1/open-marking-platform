"""A single database lease applies the application's log retention policy."""
from datetime import datetime, timedelta, timezone
import logging
import threading
import time

from ..db import connect
from . import log_settings as settings
from .business_history import preserve
from .log_archive import archive_rows, archive_file

log = logging.getLogger(__name__)
RETENTION_LOCK = 1330466820
LIMIT = 1000


def purge_database(db, root, config, table, cutoff):
    columns = {
        'request_log': ('created', 'seq'),
        'audit': ('created', 'rowid'),
        'scanner_diagnostic_logs': ('occurred_at', 'device_id,id'),
    }
    timestamp, keys = columns[table]
    rows = db.execute(
        f'SELECT * FROM {table} WHERE {timestamp}<? ORDER BY {timestamp},{keys} LIMIT ?',
        (cutoff, LIMIT),
    ).fetchall()
    if not rows:
        return 0
    result = archive_rows(root, config, table, rows)
    if config.archive_target != 'none' and not config.delete_on_archive_failure and result and result.get('status') == 'failed':
        log.warning('日志归档失败且未启用失败后删除，暂留批次：%s', table)
        return 0
    db.execute('BEGIN IMMEDIATE')
    if table == 'audit':
        preserve(db, [row['rowid'] for row in rows])
    if table == 'scanner_diagnostic_logs':
        db.executemany('DELETE FROM scanner_diagnostic_logs WHERE device_id=? AND id=?',
                       [(row['device_id'], row['id']) for row in rows])
    else:
        db.execute(f'DELETE FROM {table} WHERE {keys}=ANY(?)', ([row[keys] for row in rows],))
    db.commit()
    return len(rows)


def purge_files(root, config, cutoff):
    deleted, freed = 0, 0
    logs = root / 'logs'
    for path in logs.iterdir() if logs.is_dir() else ():
        if not path.is_file() or path.is_symlink():
            continue
        stat = path.stat()
        if stat.st_mtime >= cutoff:
            continue
        result = archive_file(root, config, path)
        if config.archive_target != 'none' and not config.delete_on_archive_failure and result and result.get('status') == 'failed':
            log.warning('文件日志归档失败且未启用失败后删除，暂留文件：%s', path.name)
            continue
        if path.stat().st_mtime_ns == stat.st_mtime_ns:
            path.unlink()
            deleted += 1
            freed += stat.st_size
    return deleted, freed


class Retention:
    def __init__(self, root):
        self.root = root
        self.stop = threading.Event()
        self.wake = threading.Event()
        self.next_purge = 0
        self.thread = threading.Thread(target=self.run, daemon=True, name='omp-log-retention')

    def start(self): self.thread.start()

    def close(self):
        self.stop.set(); self.wake.set(); self.thread.join(timeout=5)

    def run(self):
        while not self.stop.is_set():
            try: delay = self.tick()
            except Exception:
                log.exception('访问日志保留任务失败'); delay = 60
            self.wake.wait(delay); self.wake.clear()

    def tick(self):
        if time.monotonic() < self.next_purge: return 60
        with connect(self.root) as db, db.service_lock(RETENTION_LOCK) as owns_retention:
            if not owns_retention: return 60
            from ..maintenance import is_maintenance_enabled
            if is_maintenance_enabled(db):
                self.next_purge = time.monotonic() + 60
                return 60
            config = settings.read(db)
            if not config.request_retention_days:
                self.next_purge = time.monotonic()+60; return 60
            cutoff = datetime.now(timezone.utc)-timedelta(days=config.request_retention_days)
            counts = [
                purge_database(db, self.root, config, 'request_log', cutoff.isoformat(timespec='milliseconds')),
                purge_database(db, self.root, config, 'audit', cutoff.strftime('%Y-%m-%d %H:%M:%S')),
                purge_database(db, self.root, config, 'scanner_diagnostic_logs', int(cutoff.timestamp())),
            ]
            from .access_store import AccessStore
            store = AccessStore(self.root)
            archive = None if config.archive_target == 'none' else lambda table, rows: archive_rows(
                self.root, config, 'traffic-'+table, rows)
            store.purge(config.request_retention_days, archive=archive)
            purge_files(self.root, config, cutoff.timestamp())
            delay = 3 if LIMIT in counts else 3600
            self.next_purge = time.monotonic()+delay
            return delay
