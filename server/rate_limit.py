"""Bounded token buckets for account and device authorization endpoints."""
from collections import OrderedDict
from dataclasses import dataclass
from math import ceil
import threading
import time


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
