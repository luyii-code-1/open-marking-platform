from contextlib import nullcontext
from datetime import datetime, timezone

from redis.exceptions import ConnectionError as RedisConnectionError, WatchError

from server import db, workspace_activity as activity


def test_status_ignores_ws_and_internal_checks(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    db.initialize()
    now = datetime.now(timezone.utc).isoformat(timespec='milliseconds')
    with db.connect() as conn:
        conn.executemany(
            'INSERT INTO request_log(id,method,route,status,duration_ms,created) VALUES(?,?,?,?,?,?)',
            [(str(i), 'GET', '/api/v1/projects', 200, 40, now) for i in range(10)] + [
                ('socket', 'WS', '/api/v1/events', 101, 2736657, now),
                ('status', 'GET', '/api/v1/system/service-status', 200, 3000, now),
                ('build', 'GET', '/api/v1/system/build', 200, 3000, now),
            ],
        )
    sample = activity._sample_status()
    assert (sample['state'], sample['samples'], sample['p95_ms']) == ('normal', 10, 40)
    with db.connect() as conn:
        conn.execute("UPDATE request_log SET duration_ms=1800 WHERE id='0'")
    assert activity._sample_status()['state'] == 'slow'


def test_service_incident_across_workers_recovery_and_cache_failure(monkeypatch):
    class SharedCache:
        def __init__(self):
            self.data = {}

        def pipeline(self):
            return nullcontext(self)

        def watch(self, key):
            self.watched = key

        def get(self, key):
            return self.data.get(key)

        def multi(self):
            pass

        def set(self, key, value, *, ex):
            assert ex > 10 and key == self.watched
            self.pending = value

        def execute(self):
            self.data[self.watched] = self.pending

    cache = SharedCache()
    monkeypatch.setenv('OMP_REDIS_CACHE_URL', 'redis://test')
    monkeypatch.setattr(activity, 'redis_client', lambda url: cache)

    def check(at, state='slow', previous=None):
        return activity._shared_status({'checked_at': at, 'state': state}, previous)

    first = check(0)
    assert first['incident_id']
    assert check(1) == first
    assert check(15)['incident_id'] == first['incident_id']
    assert check(30, 'normal')['incident_id'] == ''
    next_slow = check(45, previous=first)
    assert next_slow['incident_id'] and next_slow['incident_id'] != first['incident_id']

    attempts = []
    def conflict():
        attempts.append(1)
        raise WatchError('lost connection while watching')

    monkeypatch.setattr(cache, 'execute', conflict)
    assert check(60, previous=next_slow)['incident_id'] == next_slow['incident_id']
    assert len(attempts) == 2

    def unavailable(url):
        raise RedisConnectionError('offline')

    monkeypatch.setattr(activity, 'redis_client', unavailable)
    assert check(60, previous=next_slow)['incident_id'] == next_slow['incident_id']
    assert check(75, 'normal', next_slow)['incident_id'] == ''


def test_job_notice_key_tracks_state_and_attempt_not_progress(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    monkeypatch.setattr(activity, '_activity_cache', {})
    db.initialize()
    with db.connect() as conn:
        job = db.put(conn, 'jobs', {'kind': 'mirror', 'status': 'running', 'attempts': 1, 'run_token': 'secret-run'})
    key = activity.activity({'role': 'admin'})['jobs'][0]['notice_key']
    assert key.startswith(f"job:{job['id']}:running:1:") and 'secret-run' not in key
    assert activity._job_notice_key(dict(job, progress_current=10)) == key
    for change in ({'status': 'failed'}, {'attempts': 2}, {'run_token': 'new-run'},
                   {'resumed_after_cancellation': 'resume-id'}, {'cancelled_by_deletion': 'delete-id'}):
        changed = activity._job_notice_key({**job, **change})
        assert changed != key and 'secret-run' not in changed
