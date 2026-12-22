"""Versioned ROS question crops for opted-in scans, with bounded lifetime."""
import hashlib
import io
import json
import threading
import time
from uuid import UUID

from PIL import Image, ImageDraw

from .db import connect, find, get
from .storage import for_reference
from .scan_image_access import reference_for, signed_reference, URL_TTL

KIND = 'ros-review-images'
LIFETIME = 6 * 3600

_inflight_guard = threading.Lock()
_inflight_locks: dict[str, tuple[threading.Lock, int]] = {}


def _acquire_inflight(identifier: str) -> threading.Lock:
    with _inflight_guard:
        entry = _inflight_locks.get(identifier)
        if entry is None:
            lock = threading.Lock()
            _inflight_locks[identifier] = (lock, 1)
            return lock
        lock, count = entry
        _inflight_locks[identifier] = (lock, count + 1)
        return lock


def _release_inflight(identifier: str) -> None:
    with _inflight_guard:
        entry = _inflight_locks.get(identifier)
        if entry is None:
            return
        lock, count = entry
        if count <= 1:
            _inflight_locks.pop(identifier, None)
        else:
            _inflight_locks[identifier] = (lock, count - 1)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def crop_profile(row):
    return [row['project_id'], row['relative'], row['sha256'], row.get('rect'), row.get('redact_boxes') or row.get('masks') or []]


def crop_id(row):
    body = json.dumps(['review-crop-v1', *crop_profile(row)], sort_keys=True, separators=(',', ':')).encode()
    return str(UUID(digest(body)[:32]))


def _lock_id(identifier):
    return -1 - (int(UUID(identifier)) & ((1 << 31) - 1))


def scan_reference(relative, expected, project_id):
    if not expected:
        raise FileNotFoundError('扫描页缺少文件摘要')
    with connect() as db:
        from .lifecycle import project_writable
        project_writable(db, project_id)
        ref = reference_for(db, relative, expected, project_id, ros_only=True)
    if ref:
        return ref
    raise FileNotFoundError('ROS 扫描页当前版本不可用')


def read_scan(relative, expected, project_id):
    try:
        ref = scan_reference(relative, expected, project_id)
    except FileNotFoundError:
        if not expected:
            raise
        # Explicit archive restoration may have restored this version locally.
        from .storage import local_path
        with local_path(relative).open('rb') as stream:
            data = stream.read(30 * 1024 * 1024 + 1)
    else:
        data = for_reference(ref).read_bytes(ref['key'])
    if len(data) > 30 * 1024 * 1024 or digest(data) != expected:
        raise FileNotFoundError('ROS 扫描页与登记版本不一致')
    return data


def read_page(page, project_id):
    from .scan_files import normalized_relative
    try:
        return read_scan(normalized_relative(page), page.get('normalized_sha256'), project_id)
    except (FileNotFoundError, OSError) as exc:
        from fastapi import HTTPException
        raise HTTPException(409, 'ROS 校正图暂不可用，请重试') from exc


def render(row):
    data = read_scan(row['relative'], row['sha256'], row['project_id'])
    with Image.open(io.BytesIO(data)) as original:
        if original.size != (row['width'], row['height']):
            raise ValueError('扫描页尺寸与题卡不一致')
        image = original.convert('RGB')
        rect = row.get('rect')
        left, top = 0, 0
        if rect:
            left, top, width, height = rect
            image = image.crop((left, top, left + width, top + height))
        masks = row.get('redact_boxes') or row.get('masks') or []
        if masks:
            painter = ImageDraw.Draw(image)
            for x, y, width, height in masks:
                painter.rectangle((x - left, y - top, x + width - left - 1, y + height - top - 1), fill='white')
        result = io.BytesIO()
        image.save(result, format='PNG')
        return result.getvalue()


def direct(row):
    identifier = crop_id(row)
    # Lock-free fast path: reuse valid cached crop without acquiring DB service_lock.
    with connect() as db:
        cached = get(db, identifier, KIND)
    if cached and cached.get('sha256') and cached['expires_at'] > time.time() + URL_TTL:
        return signed_reference(cached)
    if cached and cached.get('sha256'):
        # Let the sweeper retire this key before generating a new lease.
        return {}

    local_lock = _acquire_inflight(identifier)
    try:
        with local_lock:
            # Re-check after waiting for any concurrent in-process renderer.
            with connect() as db:
                cached = get(db, identifier, KIND)
            if cached and cached.get('sha256') and cached['expires_at'] > time.time() + URL_TTL:
                return signed_reference(cached)
            if cached and cached.get('sha256'):
                return {}

            with connect() as lock, lock.service_lock(_lock_id(identifier)) as acquired:
                if not acquired:
                    return {}
                ref = scan_reference(row['relative'], row['sha256'], row['project_id'])
                with connect() as db:
                    cached = get(db, identifier, KIND)
                if cached and cached.get('sha256') and cached['expires_at'] > time.time() + URL_TTL:
                    return signed_reference(cached)
                if cached and cached.get('sha256'):
                    return {}
                provider = for_reference(ref)
                data = render(row)
                entry = {
                    'id': identifier,
                    'key': f"projects/{row['project_id']}/review-cache/{identifier}.png",
                    'backend': ref['backend'], 'location': ref['location'], 'connection_id': ref.get('connection_id'),
                    'expires_at': time.time() + LIFETIME,
                }
                _save_cache_entry(entry)
                provider.put_bytes(entry['key'], data, 'image/png')
                entry['sha256'] = digest(data)
                _save_cache_entry(entry)
                return signed_reference(entry)
    finally:
        _release_inflight(identifier)


def _save_cache_entry(entry):
    # This is a derived cache lease and can be rebuilt from the source page.
    with connect() as db:
        # Use the same write guard as db.put without invalidating business views.
        db._putting_object = True
        result = db.execute(
            'INSERT INTO objects(id,kind,body) VALUES(?,?,?) '
            'ON CONFLICT(id) DO UPDATE SET body=excluded.body '
            'WHERE objects.kind=excluded.kind AND objects.deleted=0',
            (entry['id'], KIND, json.dumps(entry)),
        )
        if result.rowcount != 1:
            raise ValueError('题图缓存编号冲突')


def due(db, limit):
    return [row[0] for row in db.execute(
        "SELECT id FROM objects WHERE kind=? AND deleted=0 "
        "AND json_extract(body,'$.expires_at')::double precision<=? ORDER BY rowid LIMIT ?",
        (KIND, time.time(), limit),
    )]


def sweep():
    with connect() as db:
        ids = due(db, 200)
    for identifier in ids:
        with connect() as lock, lock.service_lock(_lock_id(identifier)) as acquired:
            if not acquired:
                continue
            with connect() as db:
                entry = get(db, identifier, KIND)
            if not entry or entry['expires_at'] > time.time():
                continue
            try:
                for_reference(entry).delete(entry['key'])
            except Exception:
                continue
            with connect() as db:
                db._putting_object = True
                db.execute('DELETE FROM objects WHERE id=? AND kind=?', (identifier, KIND))
