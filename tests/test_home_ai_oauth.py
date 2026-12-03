from concurrent.futures import ThreadPoolExecutor
from time import time

from fastapi.testclient import TestClient

from server import db, home_ai_oauth
from server.main import app
from test_home_ai_sessions import CLIENT_ID, OAUTH_ROOT, _begin_device, _decide_device, _token
from test_templates import setup


def test_device_codes_follow_oauth_polling_and_can_only_be_used_once(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    now = time()
    monkeypatch.setattr(home_ai_oauth, 'time', lambda: now)
    monkeypatch.setenv('OMP_DOMAIN', 'marking.example.test')
    with TestClient(app) as client:
        browser = setup(client)
        begin = OAUTH_ROOT + '/device-authorization'
        invalid = client.post(begin, data={'client_id': 'unknown', 'scope': 'assistant:teaching'})
        assert invalid.status_code == 400 and invalid.json()['error'] == 'invalid_client'
        assert 'no-store' in invalid.headers['cache-control']
        assert client.post(begin, json={'client_id': CLIENT_ID}).json()['error'] == 'invalid_request'
        assert client.post(begin, data={'client_id': CLIENT_ID, 'scope': 'assistant:full'}).json()['error'] == 'invalid_scope'
        response = client.post(begin, data={'client_id': CLIENT_ID, 'scope': 'assistant:teaching'},
                               headers={'Host': 'untrusted.example', 'X-Forwarded-Host': 'untrusted.example',
                                        'X-Forwarded-Proto': 'http'}).raise_for_status()
        assert 'no-store' in response.headers['cache-control']
        device = response.json()
        url = 'https://marking.example.test/#/assistant-oauth'
        assert device['verification_uri'] == url
        assert device['verification_uri_complete'] == f"{url}?code={device['user_code']}"
        assert device['device_code'] not in device['verification_uri_complete']
        path = OAUTH_ROOT + '/verification'
        code = device['user_code'].lower().replace('-', '')
        assert client.get(path, params={'user_code': code}).status_code == 401
        assert client.get(path, params={'user_code': code}, headers=browser).json()['user_code'] == device['user_code']

        assert _token(client, device).json()['error'] == 'authorization_pending'
        assert _token(client, device).json()['error'] == 'slow_down'
        now += 2 * device['interval']
        assert _token(client, device).json()['error'] == 'authorization_pending'
        assert _decide_device(client, browser, device).raise_for_status().json()['status'] == 'approved'
        now += 2 * device['interval']
        with ThreadPoolExecutor(2) as pool:
            tokens = list(pool.map(lambda _: _token(client, device), range(2)))
        assert sorted(response.status_code for response in tokens) == [200, 400]
        success = next(response.json() for response in tokens if response.is_success)
        assert success['scope'] == 'assistant:teaching'
        assert next(response.json()['error'] for response in tokens if not response.is_success) == 'invalid_grant'


def test_device_grant_expires_and_denial_or_logout_blocks_redemption(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    now = time()
    monkeypatch.setattr(home_ai_oauth, 'time', lambda: now)
    with TestClient(app) as client:
        browser = setup(client)
        denied = _begin_device(client, 'management')
        assert _decide_device(client, browser, denied, 'deny').raise_for_status().json()['status'] == 'denied'
        assert _token(client, denied).json()['error'] == 'access_denied'
        assert _decide_device(client, browser, denied).status_code == 409

        expired = _begin_device(client, 'management')
        now += expired['expires_in']
        assert _decide_device(client, browser, expired).status_code == 410
        assert _token(client, expired).json()['error'] == 'expired_token'

        approved = _begin_device(client, 'management')
        _decide_device(client, browser, approved).raise_for_status()
        client.post('/api/v1/auth/logout', headers=browser).raise_for_status()
        assert _token(client, approved).json()['error'] == 'access_denied'
