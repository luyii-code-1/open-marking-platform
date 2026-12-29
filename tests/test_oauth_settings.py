from fastapi.testclient import TestClient

from server import db
from server.main import app
from test_home_ai_sessions import CLIENT_ID, OAUTH_ROOT, _assistant, _auth, _begin_device, _decide_device, _token
from test_templates import setup


SETTINGS = '/api/v1/system/oauth'


def test_only_system_admin_can_manage_oauth_grants_and_no_credentials_are_disclosed(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin = setup(client)
        manager = {'username': 'oauth-manager', 'name': '管理教师', 'role': 'manager', 'password': 'manager-password'}
        client.post('/api/v1/users', headers=admin, json=manager).raise_for_status()
        manager_browser = _auth(client.post('/api/v1/auth/login', json=manager).raise_for_status().json()['token'])
        assert client.get(SETTINGS).status_code == 401
        assert client.get(SETTINGS, headers=manager_browser).status_code == 403
        assert client.put(SETTINGS + '/scopes/assistant:management', headers=manager_browser,
                          json={'enabled': False}).status_code == 403
        assert _decide_device(client, manager_browser, _begin_device(client, 'management')).status_code == 403

        operator = {'username': 'oauth-operator', 'name': '管理管理员', 'role': 'admin', 'password': 'operator-password'}
        client.post('/api/v1/users', headers=admin, json=operator).raise_for_status()
        operator_browser = _auth(client.post('/api/v1/auth/login', json=operator).raise_for_status().json()['token'])
        session, catalog, access = _assistant(client, operator_browser, 'management')
        response = client.get(SETTINGS, headers=admin).raise_for_status()
        assert 'no-store' in response.headers['Cache-Control']
        assert session['token'] not in response.text
        assert response.json()['client_id'] == CLIENT_ID
        grant, = response.json()['grants']
        assert set(grant) == {'id', 'scope', 'owner_name', 'owner_username', 'issued_at', 'expires_at'}
        assert grant['id'] == session['id']
        assert grant['owner_name'] == operator['name']
        assert grant['owner_username'] == operator['username']
        assert grant['issued_at'] < grant['expires_at']
        assert client.get(SETTINGS, headers=access).status_code == 401

        revoke = SETTINGS + '/grants/' + grant['id']
        assert client.delete(revoke, headers=manager_browser).status_code == 403
        assert client.delete(revoke, headers=admin).raise_for_status().json() == {'id': grant['id'], 'revoked': True}
        assert client.get(catalog, headers=access).status_code == 401
        assert client.get(SETTINGS, headers=admin).raise_for_status().json()['grants'] == []


def test_disabling_scope_revokes_only_that_scope_and_denies_unspent_device_codes(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin = setup(client)
        management, catalog, access = _assistant(client, admin, 'management')
        teaching, _, teaching_access = _assistant(client, admin, 'teaching')
        first = client.get(SETTINGS, headers=admin, params={'limit': 1}).raise_for_status().json()
        second = client.get(SETTINGS, headers=admin, params={'limit': 1, 'offset': 1}).raise_for_status().json()
        assert [grant['id'] for grant in first['grants']] == [teaching['id']] and first['has_more']
        assert [grant['id'] for grant in second['grants']] == [management['id']] and not second['has_more']
        assert client.get(SETTINGS, headers=admin, params={'limit': 101}).status_code == 422
        approved = _begin_device(client, 'management')
        _decide_device(client, admin, approved).raise_for_status()
        pending = _begin_device(client, 'management')
        scope_url = SETTINGS + '/scopes/assistant:management'

        assert client.put(scope_url, headers=admin, json={'enabled': 'false'}).status_code == 422
        disabled = client.put(scope_url, headers=admin, json={'enabled': False}).raise_for_status().json()
        assert disabled['enabled'] is False
        assert client.get(catalog, headers=access).status_code == 401
        assert client.get(catalog, headers=teaching_access).is_success
        attempt = client.post(OAUTH_ROOT + '/device-authorization', data={
            'client_id': CLIENT_ID, 'scope': 'assistant:management',
        })
        assert attempt.status_code == 400 and attempt.json()['error'] == 'invalid_scope'
        assert client.get('/api/v1/auth/me', headers=admin).is_success

        active, = client.get(SETTINGS, headers=admin).raise_for_status().json()['grants']
        assert active['id'] == teaching['id']
        assert active['id'] != management['id']
        assert client.put(scope_url, headers=admin, json={'enabled': True}).raise_for_status().json()['enabled']
        assert client.get(catalog, headers=access).status_code == 401
        assert _token(client, approved).json()['error'] == 'access_denied'
        assert _token(client, pending).json()['error'] == 'access_denied'
        assert _decide_device(client, admin, pending).status_code == 409
        new, _, new_access = _assistant(client, admin, 'management')
        assert new['id'] != management['id']
        assert client.get(catalog, headers=new_access).is_success


def test_role_reassignment_does_not_restore_prior_oauth_grants(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin = setup(client)
        operator = {'username': 'oauth-role-change', 'name': '管理管理员', 'role': 'admin', 'password': 'operator-password'}
        operator_id = client.post('/api/v1/users', headers=admin, json=operator).raise_for_status().json()['id']
        browser = _auth(client.post('/api/v1/auth/login', json=operator).raise_for_status().json()['token'])
        _, catalog, access = _assistant(client, browser, 'management')
        approved = _begin_device(client, 'management')
        _decide_device(client, browser, approved).raise_for_status()

        person = '/api/v1/users/' + operator_id
        client.put(person, headers=admin, json={'name': '新显示名'}).raise_for_status()
        assert client.get(catalog, headers=access).is_success
        client.post('/api/v1/users/batch-role', headers=admin,
                    json={'user_ids': [operator_id], 'role': 'teacher'}).raise_for_status()
        client.put(person, headers=admin, json={'role': 'admin'}).raise_for_status()
        assert client.get('/api/v1/auth/me', headers=browser).raise_for_status().json()['role'] == 'admin'
        assert client.get(catalog, headers=access).status_code == 401
        assert _token(client, approved).json()['error'] == 'access_denied'
