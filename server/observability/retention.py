"""A single database lease applies the configured HTTP log retention policy."""
from datetime import datetime, timedelta, timezone
import logging
import threading
import time

from ..db import connect, get, put
from . import log_settings as settings

log = logging.getLogger(__name__)
RETENTION_LOCK = 1330466820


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
            db.execute('BEGIN IMMEDIATE')
            config = settings.read(db)
            if not config.request_retention_days:
                db.rollback(); self.next_purge = time.monotonic()+60; return 60
            cutoff = (datetime.now(timezone.utc)-timedelta(days=config.request_retention_days)).isoformat(timespec='milliseconds')
            deleted = db.execute("""DELETE FROM request_log WHERE seq IN (
                SELECT seq FROM request_log WHERE created<? ORDER BY created,seq LIMIT 1000)
                RETURNING seq""", (cutoff,)).fetchall()
            db.commit()
            delay = 3 if len(deleted) == 1000 else 3600
            self.next_purge = time.monotonic()+delay
            return delay
