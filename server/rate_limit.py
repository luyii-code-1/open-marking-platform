"""Bounded token buckets for account and device authorization endpoints."""
from collections import OrderedDict
from dataclasses import dataclass
import hashlib
from math import ceil
import threading
import time

from fastapi import HTTPException


PASSWORD_WINDOW = 300
PASSWORD_SOURCE_LIMIT = 60
PASSWORD_ACCOUNT_LIMIT = 12


def reserve_password_attempt(db, username, source):
    now = int(time.time())
    limits = {
        hashlib.sha256(f'source:{source}'.encode()).hexdigest(): PASSWORD_SOURCE_LIMIT,
        hashlib.sha256(f'account:{username.casefold()}'.encode()).hexdigest(): PASSWORD_ACCOUNT_LIMIT,
    }
    db.execute('BEGIN IMMEDIATE')
    rows = {row['key']: row for row in db.execute(
        'SELECT key, expires_at, attempts FROM password_login_attempts WHERE key=ANY(?::text[]) AND expires_at>?',
        (list(limits), now),
    )}
    retry = max((r['expires_at'] - now for k, r in rows.items() if r['attempts'] >= limits[k]), default=0)
    if retry:
        raise HTTPException(429, '登录尝试过多，请稍后再试', headers={'Retry-After': str(retry)})
    db.execute("""DELETE FROM password_login_attempts WHERE key IN (
        SELECT key FROM password_login_attempts WHERE expires_at<=? ORDER BY expires_at LIMIT 32
    )""", (now,))
    reservations = []
    for key in limits:
        previous = rows.get(key)
        expires = previous['expires_at'] if previous else now + PASSWORD_WINDOW
        count = previous['attempts'] + 1 if previous else 1
        db.execute("""INSERT INTO password_login_attempts VALUES(?,?,?)
            ON CONFLICT(key) DO UPDATE SET expires_at=excluded.expires_at, attempts=excluded.attempts""",
                   (key, expires, count))
        reservations.append((key, expires))
    return reservations


def credit_password_success(db, reservations):
    for key, expires in reservations:
        db.execute('UPDATE password_login_attempts SET attempts=GREATEST(attempts-1,0) WHERE key=? AND expires_at=?',
                   (key, expires))


@dataclass(slots=True)
class Bucket:
    tokens: float
    updated: float
    misses: int = 0
    first_miss: float = 0
    penalty_until: float = 0


class AdaptiveLimiter:
    def __init__(self, clock=time.monotonic, capacity=16384):
        self.clock, self.capacity = clock, capacity
        self._lock = threading.Lock()
        self._groups = {kind: OrderedDict() for kind in ('anonymous', 'authenticated', 'resource', 'credential')}
        self._overflow = {}

    def check(self, kind, key, rpm):
        now = self.clock()
        burst = ceil(rpm / 6)
        with self._lock:
            group = self._groups[kind]
            bucket = group.get(key)
            if bucket is not None:
                group.move_to_end(key)
            else:
                if len(group) >= self.capacity:
                    oldest = next(iter(group.values()))
                    if now - oldest.updated >= 120:
                        group.popitem(last=False)
                if len(group) < self.capacity:
                    bucket = group[key] = Bucket(burst, now)
                else:
                    # Churn of unique IPs cannot evict live accounts/buckets
                    # or continuously grant new initial bursts.
                    bucket = self._overflow.get(kind)
                    if bucket is None:
                        bucket = self._overflow[kind] = Bucket(burst, now)
            elapsed = max(0, now - bucket.updated)
            penalized = min(elapsed, max(0, bucket.penalty_until - bucket.updated))
            rate = rpm / 60
            bucket.tokens = min(burst, bucket.tokens + rate * (elapsed - penalized / 2))
            bucket.updated = now
            if bucket.tokens >= 1:
                bucket.tokens -= 1
                bucket.misses = 0
                return 0
            if kind == 'anonymous':
                if not bucket.misses or now - bucket.first_miss > 10:
                    bucket.misses, bucket.first_miss = 0, now
                bucket.misses += 1
                if bucket.misses >= 3:
                    bucket.penalty_until = now + 60
            missing = 1 - bucket.tokens
            slow_seconds = max(0, bucket.penalty_until - now)
            wait = (missing * 2 / rate if missing <= slow_seconds * rate / 2
                    else slow_seconds + (missing - slow_seconds * rate / 2) / rate)
            return max(1, ceil(wait))
