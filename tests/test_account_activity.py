import time
from uuid import uuid4

from fastapi.testclient import TestClient

from server import db
from server.main import app
from test_templates import setup

REPORT = '/api/v1/telemetry/activity'
LIST = '/api/v1/system/access/activity'


def visit():
    return {'tab': str(uuid4()), 'visit': str(uuid4()), 'view': 'dashboard', 'refs': {},
            'seq': 1, 'platform': 'desktop', 'pwa': False, 'idle_ms': 0, 'state': 'visible'}


def test_authenticated_page_history_and_logout(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app, client=('192.0.2.41', 3414)) as client:
        admin = setup(client)
        origin = {'Origin': 'http://testserver'}
        assert client.get(LIST).status_code == 401
        assert client.post(REPORT, json=visit(), headers=origin).status_code == 401
        accounts = {}
        for role in ('manager', 'teacher'):
            person = {'username': role, 'role': role, 'password': 'account-password', 'name': role}
            client.post('/api/v1/users', headers=admin, json=person).raise_for_status()
            auth = client.post('/api/v1/auth/login', json=person).raise_for_status().json()
            actor = auth['user']['id']
            headers = {**origin, 'Authorization': 'Bearer ' + auth['token']}
            accounts[role] = headers
            history = LIST + '/' + actor
            assert client.get(LIST, headers=headers).status_code == 403
            assert client.get(history, headers=headers).status_code == 403
        assert client.get(history).status_code == 401
        first = visit()
        assert client.post(REPORT, json=first, headers={**headers, 'Origin': 'https://other.test'}).status_code == 403
        for change in ({'actor': actor}, {'view': '/exams?token=example'}, {'refs': {'student': str(uuid4())}},
                       {'refs': {'project': 'text'}}, {'idle_ms': -1}, {'idle_ms': True}, {'pwa': 1}):
            assert client.post(REPORT, json={**first, **change}, headers=headers).status_code == 422
        assert client.post(REPORT, json={**first, 'view': 'x' * 1025}, headers=headers).status_code == 413
        received = []
        access = app.state.access_log
        monkeypatch.setattr(access, 'offer', received.append)
        for event in [first, {**first, 'seq': 2}, {**first, 'seq': 3, 'visit': str(uuid4()),
                                                   'view': 'marking/review', 'platform': 'mobile', 'pwa': True}]:
            assert client.post(REPORT, json=event, headers=headers).status_code == 204
        assert [row['kind'] for row in received] == ['activity'] * 3
        access.store.append(received)
        result = client.get(LIST, headers=admin, params={'q': 'teach', 'status': 'active'}).raise_for_status()
        assert 'no-store' in result.headers['cache-control']
        row, = result.json()['items']
        assert row['actor'] == actor and row['title'] == '在线阅卷' and row['pwa']
        assert row['status'] == 'active' and result.json()['total'] == 1
        assert row['visits'] == 2 and result.json()['total_visits'] == 2
        assert not {'session', 'tab', 'visit', 'refs'} & row.keys()
        assert client.get(LIST, headers=admin, params={'q': 'manager'}).json()['total'] == 0
        page = client.get(history, headers=admin, params={'limit': 1}).raise_for_status().json()
        item, = page['items']
        assert set(item) == {'id', 'ts', 'platform', 'pwa', 'title'}
        assert item['title'] == '在线阅卷' and item['platform'] == 'mobile'
        older = client.get(history, headers=admin, params={'before': page['next_before']}).json()
        assert [v['title'] for v in older['items']] == ['工作概览'] and older['next_before'] is None
        assert page['total_visits'] == older['total_visits'] == 2
        assert client.post(REPORT, json=visit(), headers=accounts['manager']).status_code == 204
        access.store.append([{**received[-1], 'ts': time.time() - 2 * 3600}])
        hours = {'hours': 1, 'limit': 1, 'offset': 1}
        assert client.get(LIST, params=hours, headers=admin).json()['total_visits'] == 2
        assert client.get(LIST, params={'hours': 24, 'status': 'offline'}, headers=admin).json()['total_visits'] == 1
        assert client.get(LIST, params={'hours': 24}, headers=admin).json()['total_visits'] == 3
        client.post('/api/v1/auth/logout', headers=headers).raise_for_status()
        row, = client.get(LIST, params={'hours': 1}, headers=admin).json()['items']
        assert row['status'] == 'offline'
        assert client.post(REPORT, json=first, headers=headers).status_code == 401
