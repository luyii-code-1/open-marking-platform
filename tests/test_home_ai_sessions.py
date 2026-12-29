import json
from uuid import uuid4

from fastapi.testclient import TestClient

from server import db, home_ai, home_ai_actions
from server.main import app
from test_templates import setup


OAUTH_ROOT = '/api/v1/assistant-oauth'
CLIENT_ID = 'openmarking-assistant'
ACTION_URL = '/api/v1/assistant/actions'


def _auth(token):
    return {'Authorization': 'Bearer ' + token}


def _begin_device(client, portal):
    return client.post(OAUTH_ROOT + '/device-authorization', data={
        'client_id': CLIENT_ID, 'scope': 'assistant:' + portal,
    }).raise_for_status().json()


def _decide_device(client, headers, device, decision='approve'):
    return client.post(OAUTH_ROOT + '/decision', headers=headers, json={
        'user_code': device['user_code'], 'decision': decision,
    })


def _token(client, device):
    return client.post(OAUTH_ROOT + '/token', data={
        'client_id': CLIENT_ID,
        'grant_type': 'urn:ietf:params:oauth:grant-type:device_code',
        'device_code': device['device_code'],
    })


def _assistant(client, headers, portal):
    device = _begin_device(client, portal)
    _decide_device(client, headers, device).raise_for_status()
    response = _token(client, device).raise_for_status()
    assert 'no-store' in response.headers['Cache-Control']
    assert response.json()['token_type'].lower() == 'bearer'
    url = response.json()['operations_url']
    external = _auth(response.json()['access_token'])
    manifest = client.get(url, headers=external).raise_for_status().json()
    return {**manifest, 'token': response.json()['access_token']}, url, external


def test_home_ai_reissues_only_same_browser_portal_and_rejects_normal_tokens(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        browser = setup(client)
        admin = {'username': 'admin', 'password': 'administrator-password'}
        another_browser = _auth(client.post('/api/v1/auth/login', json=admin).raise_for_status().json()['token'])
        management, old_url, old_auth = _assistant(client, browser, 'management')
        _, teaching_url, teaching_auth = _assistant(client, browser, 'teaching')
        _, other_url, other_auth = _assistant(client, another_browser, 'management')

        latest, url, temporary = _assistant(client, browser, 'management')
        assert management['id'] != latest['id']
        assert client.get(old_url, headers=old_auth).status_code == 401
        assert client.get(teaching_url, headers=teaching_auth).is_success
        assert client.get(other_url, headers=other_auth).is_success
        discovery = client.get(url, headers=temporary).raise_for_status()
        assert discovery.headers['Cache-Control'] == 'private, no-store'
        assert discovery.json()['portal'] == 'management'
        assert 'operations' in discovery.json() and 'token' not in discovery.json()
        assert client.get(url, headers=browser).status_code == 401
        assert client.get(url, headers=teaching_auth).raise_for_status().json()['portal'] == 'teaching'
        assert client.get(f"/api/v1/assistant-api/{latest['id']}", headers=temporary).status_code == 404
        assert client.get('/api/v1/dashboard', headers=temporary).status_code == 401
        with db.connect() as connection:
            row = db.get(connection, latest['id'])
            assert latest['token'] not in json.dumps(row)
            assert latest['token'] not in json.dumps(discovery.json())

        current = '/api/v1/assistant-sessions/current?portal=management'
        assert client.get(current, headers=browser).raise_for_status().json()['id'] == latest['id']
        assert 'token' not in client.get(current, headers=browser).raise_for_status().json()
        prepared = client.post(discovery.json()['actions_url'], headers=temporary, json={'action': 'create_exam',
            'arguments': {'request_id': str(uuid4()), 'name': '待确认项目', 'category': 'exam'}}).raise_for_status().json()
        assert prepared['status'] == 'pending_approval'
        assert _decide_device(client, browser, _begin_device(client, 'management')).status_code == 409
        assert client.get(current, headers=browser).raise_for_status().json()['proposals'] == [prepared['proposal']]
        revoke = '/api/v1/assistant-sessions/' + latest['id']
        assert client.delete(revoke, headers=another_browser).status_code == 404
        assert client.delete(revoke, headers=browser).raise_for_status().json()['revoked']
        assert client.get(current, headers=browser).raise_for_status().json() is None
        assert client.get(url, headers=temporary).status_code == 401

        client.post('/api/v1/auth/logout', headers=browser).raise_for_status()
        assert client.get(teaching_url, headers=teaching_auth).status_code == 401
        assert client.get(other_url, headers=other_auth).is_success


def test_home_ai_respects_teacher_portal_role_expiry_and_proposal_owner(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    monkeypatch.setattr(home_ai_actions, 'execute_action',
                        lambda connection, session, person, action, arguments: {'role': person['role']})
    with TestClient(app) as client:
        browser = setup(client)
        teacher = {'username': 'ai-teacher', 'name': '教师', 'role': 'teacher', 'password': 'teacher-password'}
        client.post('/api/v1/users', headers=browser, json=teacher).raise_for_status()
        teacher_browser = _auth(client.post('/api/v1/auth/login', json=teacher).raise_for_status().json()['token'])
        assert _decide_device(client, teacher_browser, _begin_device(client, 'management')).status_code == 403
        assert _decide_device(client, teacher_browser, _begin_device(client, 'teaching')).status_code == 403
        manager = {'username': 'ai-manager', 'name': '管理教师', 'role': 'manager', 'password': 'manager-password'}
        client.post('/api/v1/users', headers=browser, json=manager).raise_for_status()
        manager_browser = _auth(client.post('/api/v1/auth/login', json=manager).raise_for_status().json()['token'])
        assert _decide_device(client, manager_browser, _begin_device(client, 'management')).status_code == 403
        assert _decide_device(client, manager_browser, _begin_device(client, 'teaching')).status_code == 403

        second_admin = {'username': 'ai-admin-2', 'name': '第二管理员', 'role': 'admin', 'password': 'admin2-password'}
        client.post('/api/v1/users', headers=browser, json=second_admin).raise_for_status()
        second_browser = _auth(client.post('/api/v1/auth/login', json=second_admin).raise_for_status().json()['token'])

        credential, url, temporary = _assistant(client, browser, 'teaching')
        _, second_url, second_temporary = _assistant(client, second_browser, 'teaching')
        action = {'action': 'query', 'arguments': {}}
        assert client.post(ACTION_URL, headers=temporary, json=action).raise_for_status().json() == {'role': 'teacher'}
        invalid = client.post(ACTION_URL, headers=temporary, json={**action, 'method': 'DO_NOT_ECHO'})
        assert invalid.status_code == 422 and 'DO_NOT_ECHO' not in invalid.text
        assert client.post(ACTION_URL, headers=temporary, json={**action, 'arguments': {'text': '长' * 4100}}).status_code == 422
        assert client.get(second_url, headers=second_temporary).is_success

        decision = f"/api/v1/assistant-sessions/{credential['id']}/proposals/{uuid4()}"
        assert client.post(decision, headers=temporary, json={'decision': 'approve'}).status_code == 401
        assert client.post(decision, headers=second_browser, json={'decision': 'approve'}).status_code == 404

        with db.connect() as connection:
            connection.execute('UPDATE users SET role=? WHERE username=?', ('manager', second_admin['username']))
        assert client.get(second_url, headers=second_temporary).status_code == 401
        monkeypatch.setattr(home_ai, 'time', lambda: credential['expires_at'] + 1)
        assert client.get(url, headers=temporary).status_code == 401
        assert client.post(decision, headers=browser, json={'decision': 'approve'}).status_code == 409
        assert client.get('/api/v1/assistant-sessions/current?portal=teaching', headers=browser).json() is None
