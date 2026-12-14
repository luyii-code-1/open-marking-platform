"""Lightweight tracker for each user account's latest HTTP request User-Agent."""
import logging
import queue
import threading
import time

from .db import connect

log = logging.getLogger(__name__)

_FLUSH_INTERVAL_SECONDS = 60.0
_CACHE_MAX_SIZE = 4096
_QUEUE_MAX_SIZE = 2048

_LOCK = threading.Lock()
_CACHE: dict[str, tuple[str, float]] = {}
_QUEUE: queue.Queue[tuple[str, str, float]] = queue.Queue(maxsize=_QUEUE_MAX_SIZE)
_WORKER_STARTED = False


def sanitize_user_agent(raw: str | None) -> str:
    """Normalize a raw User-Agent header into at most 512 printable characters."""
    if not raw or not isinstance(raw, str):
        return ''
    return ''.join(ch for ch in raw[:512] if ch.isprintable()).strip()


def upsert_user_agent(db, user_id: str, user_agent: str, ts: float | None = None) -> None:
    """Persist the latest User-Agent and timestamp for `user_id`."""
    clean_ua = sanitize_user_agent(user_agent)
    if not user_id or not clean_ua:
        return
    when = float(ts if ts is not None else time.time())
    db.execute(
        'INSERT INTO user_last_request(user_id, user_agent, updated_at) VALUES(?,?,?) '
        'ON CONFLICT(user_id) DO UPDATE SET user_agent=excluded.user_agent, updated_at=excluded.updated_at '
        'WHERE excluded.updated_at >= user_last_request.updated_at',
        (user_id, clean_ua, when),
    )


def _worker_loop() -> None:
    while True:
        user_id, clean_ua, when = _QUEUE.get()
        try:
            with connect() as db:
                db.execute('BEGIN IMMEDIATE')
                upsert_user_agent(db, user_id, clean_ua, when)
        except Exception:
            log.debug('Failed to persist last user-agent for %s', user_id, exc_info=True)
        finally:
            _QUEUE.task_done()


def _ensure_worker() -> None:
    global _WORKER_STARTED
    if _WORKER_STARTED:
        return
    with _LOCK:
        if _WORKER_STARTED:
            return
        thread = threading.Thread(target=_worker_loop, name='omp-ua-tracker', daemon=True)
        thread.start()
        _WORKER_STARTED = True


def record_user_agent(
    user_id: str | None,
    user_agent: str | None,
    *,
    sync: bool = False,
    db=None,
    now: float | None = None,
) -> bool:
    """Record a user's last User-Agent with 60s coalescing for identical values."""
    if not user_id:
        return False
    clean_ua = sanitize_user_agent(user_agent)
    if not clean_ua:
        return False
    ts = float(now if now is not None else time.time())

    if db is not None or sync:
        with _LOCK:
            _CACHE[user_id] = (clean_ua, ts)
        if db is not None:
            upsert_user_agent(db, user_id, clean_ua, ts)
        else:
            with connect() as conn:
                conn.execute('BEGIN IMMEDIATE')
                upsert_user_agent(conn, user_id, clean_ua, ts)
        return True

    with _LOCK:
        prev = _CACHE.get(user_id)
        if prev is not None and prev[0] == clean_ua and (ts - prev[1]) < _FLUSH_INTERVAL_SECONDS:
            return False
        if len(_CACHE) >= _CACHE_MAX_SIZE and user_id not in _CACHE:
            _CACHE.clear()
        _CACHE[user_id] = (clean_ua, ts)

    _ensure_worker()
    try:
        _QUEUE.put_nowait((user_id, clean_ua, ts))
        return True
    except queue.Full:
        return False


def fetch_last_user_agents(db) -> dict[str, tuple[str, float]]:
    """Return `{user_id: (user_agent, updated_at)}`, or `{}` if table is absent."""
    try:
        rows = db.execute('SELECT user_id, user_agent, updated_at FROM user_last_request').fetchall()
        return {row['user_id']: (row['user_agent'], float(row['updated_at'])) for row in rows}
    except Exception:
        return {}
