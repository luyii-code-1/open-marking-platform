"""Two-tier L1 in-memory LRU + L2 Redis versioned cache with atomic invalidation."""
from __future__ import annotations

import hashlib
import json
import logging
import os
import threading
import time
import zlib
from collections import OrderedDict
from urllib.parse import urlparse, urlunparse

logger = logging.getLogger(__name__)

_L1_LOCK = threading.RLock()
_L1: OrderedDict[tuple[str, str], tuple[float, float, tuple, frozenset[str], bytes, bool]] = OrderedDict()
_L1_BYTES = 0
_LOCAL_VERSIONS: dict[str, int] = {}
_PENDING_REDIS_BUMPS: set[str] = set()
_REDIS_LOCK = threading.Lock()
_REDIS_CLIENT = None
_REDIS_DISABLED_UNTIL = 0.0
_ZLIB_MAGIC = b'\x78\x9c'
_COMPRESS_THRESHOLD = 4096
_MAX_L1_ITEM_BYTES = 4 * 1024 * 1024
_DB_SCOPE_CACHE: tuple[str, str] = ('', '')
_STATS = {'l1_hits': 0, 'l2_hits': 0, 'misses': 0, 'coalesced': 0}


class _InFlightCall:
    __slots__ = ('event', 'payload', 'compressed', 'has_result', 'error')

    def __init__(self) -> None:
        self.event = threading.Event()
        self.payload: bytes | None = None
        self.compressed = False
        self.has_result = False
        self.error: BaseException | None = None


_INFLIGHT_LOCK = threading.Lock()
_INFLIGHT: dict[tuple[str, str, tuple], _InFlightCall] = {}


def _after_fork() -> None:
    global _L1_LOCK, _L1, _L1_BYTES, _LOCAL_VERSIONS, _PENDING_REDIS_BUMPS
    global _REDIS_LOCK, _REDIS_CLIENT, _REDIS_DISABLED_UNTIL, _INFLIGHT_LOCK, _INFLIGHT, _STATS
    _L1_LOCK = threading.RLock()
    _L1 = OrderedDict()
    _L1_BYTES = 0
    _LOCAL_VERSIONS = {}
    _PENDING_REDIS_BUMPS = set()
    _REDIS_LOCK = threading.Lock()
    _REDIS_CLIENT = None
    _REDIS_DISABLED_UNTIL = 0.0
    _INFLIGHT_LOCK = threading.Lock()
    _INFLIGHT = {}
    _STATS = {'l1_hits': 0, 'l2_hits': 0, 'misses': 0, 'coalesced': 0}


if hasattr(os, 'register_at_fork'):
    os.register_at_fork(after_in_child=_after_fork)


def _enabled() -> bool:
    return os.getenv('OMP_CACHE_ENABLED', 'on').strip().lower() not in ('0', 'off', 'false', 'no')


def _l1_max_size() -> int:
    try:
        return max(32, int(os.getenv('OMP_L1_CACHE_SIZE', '2048')))
    except ValueError:
        return 2048


def _l1_max_bytes() -> int:
    try:
        return max(4 * 1024 * 1024, int(os.getenv('OMP_L1_CACHE_MAX_BYTES', str(48 * 1024 * 1024))))
    except ValueError:
        return 48 * 1024 * 1024


def _db_scope() -> str:
    global _DB_SCOPE_CACHE
    raw = os.getenv('OMP_DATABASE_URL', '')
    if not raw:
        return 'default'
    cached_raw, cached_sig = _DB_SCOPE_CACHE
    if raw == cached_raw and cached_sig:
        return cached_sig
    sig = hashlib.sha256(raw.encode('utf-8')).hexdigest()[:12]
    _DB_SCOPE_CACHE = (raw, sig)
    return sig


def _l1_store(
    l1_key: tuple[str, str],
    expires_at: float,
    min_fresh_until: float,
    full_versions: tuple,
    domains: frozenset[str],
    payload_bytes: bytes,
    compressed: bool,
) -> None:
    global _L1_BYTES
    size = len(payload_bytes)
    if size > _MAX_L1_ITEM_BYTES:
        return
    with _L1_LOCK:
        old = _L1.pop(l1_key, None)
        if old is not None:
            _L1_BYTES = max(0, _L1_BYTES - len(old[4]))
        _L1[l1_key] = (expires_at, min_fresh_until, full_versions, domains, payload_bytes, compressed)
        _L1_BYTES += size
        _L1.move_to_end(l1_key)
        max_size = _l1_max_size()
        max_bytes = _l1_max_bytes()
        while _L1 and (len(_L1) > max_size or _L1_BYTES > max_bytes):
            _, evicted = _L1.popitem(last=False)
            _L1_BYTES = max(0, _L1_BYTES - len(evicted[4]))


def _redis_url() -> str | None:
    explicit = os.getenv('OMP_REDIS_CACHE_URL')
    if explicit:
        return explicit.strip() or None
    broker = os.getenv('OMP_REDIS_URL')
    if not broker:
        return None
    parsed = urlparse(broker.strip())
    if parsed.scheme not in ('redis', 'rediss', 'unix'):
        return None
    db_path = (parsed.path or '/0').lstrip('/')
    if db_path == '0' or not db_path:
        return urlunparse(parsed._replace(path='/1'))
    return broker.strip()


def _redis():
    global _REDIS_CLIENT, _REDIS_DISABLED_UNTIL
    if not _enabled():
        return None
    url = _redis_url()
    if not url:
        return None
    now = time.monotonic()
    if now < _REDIS_DISABLED_UNTIL:
        return None
    with _REDIS_LOCK:
        if _REDIS_CLIENT is not None:
            return _REDIS_CLIENT
        try:
            from redis import Redis
            client = Redis.from_url(
                url,
                max_connections=64,
                socket_connect_timeout=1.5,
                socket_timeout=1.5,
                health_check_interval=30,
                retry_on_timeout=False,
            )
            _REDIS_CLIENT = client
            return client
        except Exception:
            _REDIS_DISABLED_UNTIL = now + 15.0
            return None


def close_cache() -> None:
    global _REDIS_CLIENT, _L1_BYTES
    with _REDIS_LOCK:
        client, _REDIS_CLIENT = _REDIS_CLIENT, None
    if client is not None:
        try:
            client.close()
        except Exception:
            pass
    with _L1_LOCK:
        _L1.clear()
        _L1_BYTES = 0


def _mark_redis_down() -> None:
    global _REDIS_DISABLED_UNTIL
    _REDIS_DISABLED_UNTIL = time.monotonic() + 10.0


def _normalized_domains(domains) -> tuple[str, ...]:
    ordered = ['objects_all']
    seen = {'objects_all'}
    for domain in domains:
        if domain and domain not in seen:
            seen.add(domain)
            ordered.append(domain)
    return tuple(ordered)


def _flush_pending_bumps(client) -> bool:
    with _L1_LOCK:
        pending = tuple(_PENDING_REDIS_BUMPS)
    if not pending:
        return True
    if client is None:
        return False
    try:
        pipe = client.pipeline(transaction=False)
        for domain in pending:
            pipe.incr(f'omp:v:{domain}')
        pipe.execute()
        with _L1_LOCK:
            _PENDING_REDIS_BUMPS.difference_update(pending)
        return True
    except Exception:
        _mark_redis_down()
        return False


def has_pending_bumps(*domains: str) -> bool:
    with _L1_LOCK:
        if not _PENDING_REDIS_BUMPS:
            return False
        if not domains:
            return True
        return bool(_PENDING_REDIS_BUMPS & (set(domains) | {'objects_all'}))


def bump(*domains: str) -> None:
    """Atomically increment local and Redis domain versions so all workers drop stale entries."""
    global _L1_BYTES
    unique = [d for d in dict.fromkeys(domains) if d]
    if not unique:
        return
    touched = set(unique)
    now = time.monotonic()
    with _L1_LOCK:
        for domain in unique:
            _LOCAL_VERSIONS[domain] = _LOCAL_VERSIONS.get(domain, 0) + 1
        if 'objects_all' in touched:
            _L1.clear()
            _L1_BYTES = 0
        else:
            stale = [k for k, entry in _L1.items() if entry[1] <= now and not entry[3].isdisjoint(touched)]
            for k in stale:
                evicted = _L1.pop(k, None)
                if evicted is not None:
                    _L1_BYTES = max(0, _L1_BYTES - len(evicted[4]))
    client = _redis()
    if client is None:
        with _L1_LOCK:
            _PENDING_REDIS_BUMPS.update(unique)
        return
    with _L1_LOCK:
        merged = list(dict.fromkeys([*_PENDING_REDIS_BUMPS, *unique]))
    try:
        pipe = client.pipeline(transaction=False)
        for domain in merged:
            pipe.incr(f'omp:v:{domain}')
        pipe.execute()
        with _L1_LOCK:
            _PENDING_REDIS_BUMPS.difference_update(merged)
    except Exception:
        _mark_redis_down()
        with _L1_LOCK:
            _PENDING_REDIS_BUMPS.update(unique)
        logger.debug('Redis cache version bump recorded for retry', exc_info=False)


def _version_token(domains: tuple[str, ...]) -> tuple[tuple[int, ...], bool]:
    client = _redis()
    redis_usable = client is not None and _flush_pending_bumps(client)
    if redis_usable:
        try:
            raw_vals = client.mget([f'omp:v:{d}' for d in domains])
            if raw_vals is not None and len(raw_vals) == len(domains):
                return tuple(int(v) if v is not None else 0 for v in raw_vals), True
        except Exception:
            _mark_redis_down()
    with _L1_LOCK:
        return tuple(_LOCAL_VERSIONS.get(d, 0) for d in domains), False


def db_audit_epoch() -> int:
    """Fast committed audit-cursor check so permission/result caches never outlive DB writes."""
    from .db import connect
    with connect() as db:
        row = db.execute('SELECT COALESCE(MAX(rowid), 0) FROM audit').fetchone()
        return int(row[0]) if row else 0


def _encode_payload(value) -> tuple[bytes, bool]:
    raw = json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    if len(raw) >= _COMPRESS_THRESHOLD:
        return zlib.compress(raw, level=1), True
    return raw, False


def _decode_payload(raw: bytes, compressed: bool | None = None):
    if compressed is True or (compressed is None and raw.startswith(b'Z:')):
        data = raw[2:] if raw.startswith(b'Z:') else raw
        return json.loads(zlib.decompress(data).decode('utf-8'))
    if raw.startswith(b'R:'):
        return json.loads(raw[2:].decode('utf-8'))
    return json.loads(raw.decode('utf-8'))


def _redis_key(namespace: str, key: str, versions: tuple) -> str:
    digest = hashlib.sha256(f'{key}|{".".join(map(str, versions))}'.encode('utf-8')).hexdigest()[:32]
    return f'omp:c:{namespace}:{digest}'


def _redis_time_key(namespace: str, key: str, global_ver: int) -> str:
    digest = hashlib.sha256(f'{key}|g:{global_ver}'.encode('utf-8')).hexdigest()[:32]
    return f'omp:ct:{namespace}:{digest}'


def cached_json(
    namespace: str,
    key: str,
    domains,
    ttl: int,
    compute,
    *,
    skip: bool = False,
    epoch_fn=None,
    min_fresh_seconds: float = 0,
):
    """Fetch JSON-serializable data from L1 LRU -> L2 Redis -> singleflight compute fallback."""
    global _L1_BYTES
    if skip or not _enabled() or ttl <= 0:
        return compute()
    normalized = _normalized_domains(domains)
    domain_set = frozenset(normalized)
    versions, redis_usable = _version_token(normalized)
    global_ver = versions[0] if versions else 0
    epoch = epoch_fn() if epoch_fn is not None else None
    full_versions = (*versions, ('e', epoch)) if epoch is not None else versions
    scoped_key = f'{_db_scope()}:{key}'
    l1_key = (namespace, scoped_key)
    now = time.monotonic()

    with _L1_LOCK:
        entry = _L1.get(l1_key)
        if entry is not None:
            expires_at, min_fresh_until, cached_versions, _entry_domains, payload, compressed = entry
            same_global = bool(cached_versions) and cached_versions[0] == global_ver
            if expires_at > now and (cached_versions == full_versions or (min_fresh_until > now and same_global)):
                _L1.move_to_end(l1_key)
                _STATS['l1_hits'] += 1
                return _decode_payload(payload, compressed)
            evicted = _L1.pop(l1_key, None)
            if evicted is not None:
                _L1_BYTES = max(0, _L1_BYTES - len(evicted[4]))

    r_key = _redis_key(namespace, scoped_key, full_versions)
    rt_key = _redis_time_key(namespace, scoped_key, global_ver) if min_fresh_seconds > 0 else None
    client = _redis() if redis_usable else None
    if client is not None:
        try:
            blob = client.get(r_key)
            used_time_window = False
            if not (isinstance(blob, (bytes, bytearray)) and blob) and rt_key is not None:
                blob = client.get(rt_key)
                used_time_window = isinstance(blob, (bytes, bytearray)) and bool(blob)
            if isinstance(blob, (bytes, bytearray)) and blob:
                raw_bytes = bytes(blob)
                compressed = raw_bytes.startswith(b'Z:')
                payload_bytes = raw_bytes[2:] if (compressed or raw_bytes.startswith(b'R:')) else raw_bytes
                result = _decode_payload(payload_bytes, compressed)
                fresh_until = (now + min_fresh_seconds) if min_fresh_seconds > 0 else 0.0
                l1_ttl = min(ttl, 120) if not used_time_window else max(1.0, min_fresh_seconds)
                _l1_store(l1_key, now + l1_ttl, fresh_until, full_versions, domain_set, payload_bytes, compressed)
                with _L1_LOCK:
                    _STATS['l2_hits'] += 1
                return result
        except Exception:
            _mark_redis_down()

    # Singleflight: coalesce simultaneous cache misses for the same key.
    sf_key = (namespace, scoped_key, ('t', global_ver)) if min_fresh_seconds > 0 else (namespace, scoped_key, full_versions)
    with _INFLIGHT_LOCK:
        existing = _INFLIGHT.get(sf_key)
        if existing is None:
            call = _InFlightCall()
            _INFLIGHT[sf_key] = call
            leader = True
        else:
            call = existing
            leader = False

    if not leader:
        call.event.wait()
        if call.has_result and call.payload is not None:
            with _L1_LOCK:
                _STATS['coalesced'] += 1
            return _decode_payload(call.payload, call.compressed)
        if call.error is not None:
            raise call.error
        return compute()

    try:
        with _L1_LOCK:
            _STATS['misses'] += 1
        result = compute()
        payload_bytes, compressed = _encode_payload(result)
        call.payload = payload_bytes
        call.compressed = compressed
        call.has_result = True

        # Re-check versions & epoch before storing in case a concurrent write occurred while computing.
        latest_versions, latest_redis_usable = _version_token(normalized)
        latest_global = latest_versions[0] if latest_versions else 0
        latest_epoch = epoch_fn() if epoch_fn is not None else None
        latest_full = (*latest_versions, ('e', latest_epoch)) if latest_epoch is not None else latest_versions
        stored_at = time.monotonic()
        if latest_full == full_versions:
            fresh_until = (stored_at + min_fresh_seconds) if min_fresh_seconds > 0 else 0.0
            _l1_store(l1_key, stored_at + min(ttl, 120), fresh_until, full_versions, domain_set, payload_bytes, compressed)
            if client is not None and latest_redis_usable:
                try:
                    wire = (b'Z:' if compressed else b'R:') + payload_bytes
                    client.set(r_key, wire, ex=ttl)
                    if rt_key is not None:
                        client.set(rt_key, wire, ex=max(1, int(round(min_fresh_seconds))))
                except Exception:
                    _mark_redis_down()
        elif min_fresh_seconds > 0 and latest_global == global_ver:
            # Within a time-bounded overview window, still publish the 5s snapshot across workers.
            fresh_until = stored_at + min_fresh_seconds
            _l1_store(l1_key, fresh_until, fresh_until, latest_full, domain_set, payload_bytes, compressed)
            if client is not None and latest_redis_usable and rt_key is not None:
                try:
                    wire = (b'Z:' if compressed else b'R:') + payload_bytes
                    client.set(rt_key, wire, ex=max(1, int(round(min_fresh_seconds))))
                except Exception:
                    _mark_redis_down()
        return result
    except BaseException as exc:
        call.error = exc
        raise
    finally:
        with _INFLIGHT_LOCK:
            if _INFLIGHT.get(sf_key) is call:
                _INFLIGHT.pop(sf_key, None)
        call.event.set()


def mark_db_dirty(db, *domains: str) -> None:
    if db is None:
        return
    for attr in ('_visibility_snapshot', '_teacher_perm_ctx', '_visibility_subject_names'):
        if hasattr(db, attr):
            try:
                delattr(db, attr)
            except Exception:
                pass
    bucket = getattr(db, '_touched_domains', None)
    if bucket is None:
        bucket = set()
        try:
            setattr(db, '_touched_domains', bucket)
        except Exception:
            bump(*domains)
            return
    for domain in domains:
        if domain:
            bucket.add(domain)


def flush_db_dirty(db) -> None:
    if db is None:
        return
    bucket = getattr(db, '_touched_domains', None)
    if bucket:
        domains = tuple(bucket)
        bucket.clear()
        bump(*domains)


def discard_db_dirty(db) -> None:
    if db is None:
        return
    bucket = getattr(db, '_touched_domains', None)
    if bucket:
        bucket.clear()


def cache_stats() -> dict:
    with _L1_LOCK:
        l1_size = len(_L1)
        l1_bytes = _L1_BYTES
        stats = dict(_STATS)
    client = _redis()
    redis_ok = False
    redis_keys = None
    if client is not None:
        try:
            client.ping()
            redis_ok = True
            redis_keys = int(client.dbsize())
        except Exception:
            _mark_redis_down()
    return {
        'enabled': _enabled(),
        'l1_entries': l1_size,
        'l1_capacity': _l1_max_size(),
        'l1_bytes': l1_bytes,
        'l1_max_bytes': _l1_max_bytes(),
        'redis_connected': redis_ok,
        'redis_db_keys': redis_keys,
        **stats,
    }
