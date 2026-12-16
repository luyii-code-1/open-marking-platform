"""Global server load metrics endpoint for client-side performance indicator."""
from __future__ import annotations

import os
from pathlib import Path
import threading
import time

from fastapi import APIRouter, Depends, Response

from .dependencies import user

router = APIRouter(prefix='/api/v1/system', tags=['system-load'])

_CACHE_TTL_SECONDS = 5.0
_CACHE_LOCK = threading.Lock()
_CACHED_AT = 0.0
_CACHED_PAYLOAD: dict | None = None


def _effective_cpu_count() -> float:
    """Return effective CPU core count, respecting Linux cgroup v1/v2 quotas inside containers."""
    host_cpus = float(os.cpu_count() or 1)
    try:
        # cgroup v2: /sys/fs/cgroup/cpu.max -> "<quota> <period>" or "max <period>"
        cg2 = Path('/sys/fs/cgroup/cpu.max')
        if cg2.is_file():
            parts = cg2.read_text(encoding='utf-8').strip().split()
            if len(parts) >= 2 and parts[0] != 'max':
                quota = float(parts[0])
                period = float(parts[1])
                if quota > 0 and period > 0:
                    return max(0.5, min(host_cpus, quota / period))
    except OSError:
        pass
    try:
        # cgroup v1
        q_path = Path('/sys/fs/cgroup/cpu/cpu.cfs_quota_us')
        p_path = Path('/sys/fs/cgroup/cpu/cpu.cfs_period_us')
        if q_path.is_file() and p_path.is_file():
            quota = float(q_path.read_text(encoding='utf-8').strip())
            period = float(p_path.read_text(encoding='utf-8').strip())
            if quota > 0 and period > 0:
                return max(0.5, min(host_cpus, quota / period))
    except OSError:
        pass
    return max(1.0, host_cpus)


def _read_loadavg() -> tuple[float, float, float]:
    if hasattr(os, 'getloadavg'):
        try:
            l1, l5, l15 = os.getloadavg()
            return round(float(l1), 2), round(float(l5), 2), round(float(l15), 2)
        except OSError:
            pass
    try:
        raw = Path('/proc/loadavg').read_text(encoding='utf-8').strip().split()
        if len(raw) >= 3:
            return round(float(raw[0]), 2), round(float(raw[1]), 2), round(float(raw[2]), 2)
    except (OSError, ValueError):
        pass
    return 0.0, 0.0, 0.0


def classify_load(load_1m: float, cpu_count: float) -> dict:
    cores = max(0.5, float(cpu_count or 1.0))
    ratio = round(float(load_1m) / cores, 3)
    if ratio < 0.35:
        return {'level': 'fast', 'label': '快速', 'message': '服务器运行流畅'}
    if ratio < 0.70:
        return {'level': 'normal', 'label': '正常', 'message': '服务器运行正常'}
    if ratio < 1.00:
        return {'level': 'light', 'label': '轻微负载', 'message': '服务器轻微负载，响应正常'}
    if ratio < 1.50:
        return {'level': 'medium', 'label': '中负载', 'message': '中负载（响应可能慢，请耐心等待）'}
    return {'level': 'high', 'label': '高负载', 'message': '高负载（当前卡顿，请耐心等待或反馈管理员）'}


def sample_server_load() -> dict:
    global _CACHED_AT, _CACHED_PAYLOAD
    now = time.monotonic()
    with _CACHE_LOCK:
        if _CACHED_PAYLOAD is not None and (now - _CACHED_AT) < _CACHE_TTL_SECONDS:
            return dict(_CACHED_PAYLOAD)
    cpu_count = _effective_cpu_count()
    l1, l5, l15 = _read_loadavg()
    grade = classify_load(l1, cpu_count)
    payload = {
        'load_1m': l1,
        'load_5m': l5,
        'load_15m': l15,
        'cpu_count': round(cpu_count, 2),
        'ratio': round(l1 / max(0.5, cpu_count), 3),
        **grade,
        'sampled_at': time.time(),
    }
    with _CACHE_LOCK:
        _CACHED_AT = now
        _CACHED_PAYLOAD = payload
    return dict(payload)


@router.get('/load')
def system_load(response: Response, current=Depends(user)):
    response.headers['Cache-Control'] = 'private, no-store'
    return sample_server_load()
