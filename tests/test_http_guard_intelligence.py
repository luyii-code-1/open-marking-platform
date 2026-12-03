from contextlib import closing
from io import BytesIO
import sqlite3
import time
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from server import http_guard_intel
from server.dependencies import system_admin
from server.http_guard_api import router
from server.http_guard_store import GuardStore, SCHEMA


@pytest.fixture(autouse=True)
def database_environment():
    # These tests use an isolated telemetry database without the business API.
    pass


@pytest.fixture
def guard_api(tmp_path):
    store = GuardStore(tmp_path)
    app = FastAPI()
    app.state.http_guard = SimpleNamespace(store=store)
    app.dependency_overrides[system_admin] = lambda: {'username': 'admin'}
    app.include_router(router)
    return store, TestClient(app, base_url='https://omp.example.test')


BASE = '/api/v1/system/http-guard'
JA3 = 'a' * 32
JA4 = 't13d1516h2_8daaf6152771_02705d924276'


def event(ip, **fields):
    return {'ts': time.time(), 'ip': ip, 'country': 'CN', 'method': 'POST',
            'route': '/api/v1/resource/{id}', 'decision': 'challenge', 'reason': 'pow_required',
            'status': 401, 'duration_ms': 1, 'bytes_out': 20, **fields}


def test_log_schema_upgrade_and_combined_search(guard_api):
    store, client = guard_api
    store.path.parent.mkdir()
    with closing(sqlite3.connect(store.path)) as db, db:
        db.executescript(SCHEMA)
        db.execute('INSERT INTO event(ts,ip,country,method,route,status,duration_ms,'
                   'bytes_out,decision,reason) VALUES (?,?,?,?,?,?,?,?,?,?)',
                   (time.time(), '192.0.2.1', 'CN', 'GET', '/', 200, 2, 20, 'pass', ''))
    store.append([
        event('192.0.2.2', ja3=JA3, ja4=JA4, user_agent='Scanner_A% 1.0', source='local',
              fingerprint_source='caddy', rule_id='test-rule', request_id='guard-123',
              asn=64500, actor_label='teacher', pow_outcome='required'),
        event('2001:db8::1', decision='blocked', request_id='guard-456'),
    ])
    entries = client.get(BASE + '/events', params={'ip': '192.0.2.1/24'}).json()['items']
    assert [entry['ip'] for entry in entries] == ['192.0.2.2', '192.0.2.1']
    assert not entries[1]['ja3']
    assert 'ip_key' not in entries[0]
    response = client.get(BASE + '/events', params={
        'ip': '::ffff:192.0.2.1/120', 'ja3': JA3.upper(), 'ja4': JA4, 'country': 'cn',
        'actor': 'teacher', 'asn': 64500, 'decision': 'challenge', 'status': 401, 'method': 'post',
        'route': 'RESOURCE/{ID}', 'user_agent': '_a%', 'request_id': 'guard-123',
        'source': 'local', 'fingerprint_source': 'caddy', 'rule_id': 'test-rule', 'pow_outcome': 'required',
    })
    assert response.json()['items'] == entries[:1]
    assert client.get(BASE + '/events', params={'ip': '192.0.2.1/not-cidr'}).status_code == 422
    assert client.get(BASE + '/events', params={'ip': '2001:db8::/32'}).json()['items'][0]['request_id'] == 'guard-456'


def test_fingerprint_crud_atomic_import_expiry_and_cross_worker_refresh(guard_api, monkeypatch):
    store, client = guard_api
    second_worker = GuardStore(store.path.parent.parent)
    url = BASE + '/fingerprints'
    rule = {'kind': 'ja4', 'value': JA4, 'action': 'block', 'confidence': 'medium',
            'source': 'local', 'reason': 'Corroborated test indicator', 'ttl_hours': 1}
    assert client.post(url, json=rule).status_code == 422
    rule['confidence'] = 'high'
    assert client.post(url + '/import', json={'rules': [rule, rule]}).status_code == 422
    assert not client.get(url).json()['items']
    assert client.post(url, json=rule).status_code == 200
    identifier = client.get(url).json()['items'][0]['id']
    second_worker.refresh_intelligence()
    assert second_worker.match_fingerprint('', JA4)['action'] == 'block'
    assert client.put(url + '/' + identifier, json={**rule, 'revision': 1, 'action': 'observe'}).status_code == 200
    assert client.delete(url + '/' + identifier, params={'revision': 1}).status_code == 409
    second_worker.refresh_intelligence()
    assert second_worker.match_fingerprint('', JA4)['action'] == 'observe'
    now = time.time()
    monkeypatch.setattr(http_guard_intel.time, 'time', lambda: now + 3601)
    assert second_worker.match_fingerprint('', JA4) is None
    assert client.delete(url + '/' + identifier, params={'revision': 2}).status_code == 200
    assert not client.get(url).json()['items']


def test_sslbl_retains_observed_date_and_only_challenges(guard_api, monkeypatch):
    store, client = guard_api
    row = f'# header\n{JA3},2021-08-02 12:00:00,2021-08-03 12:00:00,Sample\n'.encode()
    monkeypatch.setattr(http_guard_intel, 'urlopen', lambda *a, **k: BytesIO(row))
    result = client.post(BASE + '/fingerprints/refresh-sslbl')
    assert result.status_code == 200 and result.json()['entries'] == 1
    assert result.json()['last_seen'] < result.json()['fetched_at']
    matched = store.match_fingerprint(JA3, '')
    assert matched['action'] == 'challenge' and matched['confidence'] == 'low'
    assert client.get(BASE + '/fingerprints', params={'provider': 'sslbl'}).json()['items'][0]['id'] == matched['id']
