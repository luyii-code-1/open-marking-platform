from urllib.parse import parse_qs, urlsplit

from fastapi.testclient import TestClient

from server import api_docs, db
from server.main import app
from test_templates import setup


def test_api_reference_requires_a_live_login(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    monkeypatch.delenv('OMP_API_DOCS', raising=False)
    with TestClient(app, base_url='https://testserver', follow_redirects=False) as client:
        anonymous = client.get('/openapi.json')
        assert anonymous.status_code == 401 and anonymous.headers['WWW-Authenticate'] == 'Bearer'
        assert anonymous.headers['Cache-Control'] == 'private, no-store'
        assert client.post('/api/v1/auth/api-docs-session').status_code == 401
        for path in ('/docs', '/redoc', '/openapi.json'):
            browser = client.get(path, headers={'Accept': 'text/html'})
            assert browser.status_code == 303 and browser.headers['Cache-Control'] == 'private, no-store'
            location = urlsplit(browser.headers['Location'])
            assert location.path == '/' and location.fragment.startswith('/login?')
            assert parse_qs(location.fragment.partition('?')[2]) == {'apiDocs': [path]}

        admin = setup(client)
        assert client.get('/openapi.json', headers=admin).status_code == 200
        account = {'username': 'doc-reader', 'password': 'teacher-password', 'name': '文档读者', 'role': 'teacher'}
        client.post('/api/v1/users', headers=admin, json=account).raise_for_status()
        token = client.post('/api/v1/auth/login', json=account).raise_for_status().json()['token']
        bearer = {'Authorization': f'Bearer {token}'}
        issued = client.post('/api/v1/auth/api-docs-session', headers=bearer).raise_for_status()
        assert issued.json() == {'ready': True} and issued.headers['Cache-Control'] == 'private, no-store'
        cookies = issued.headers.get_list('set-cookie')
        assert len(cookies) == 6
        for path in ('/docs', '/redoc', '/openapi.json', '/api/card/docs', '/api/card/redoc', '/api/card/openapi.json'):
            cookie = next(value for value in cookies if f'Path={path};' in value)
            assert 'HttpOnly' in cookie and 'Secure' in cookie and 'SameSite=lax' in cookie and token not in cookie
            result = client.get(path).raise_for_status()
            assert result.headers['Cache-Control'] == 'private, no-store'
            if path == '/openapi.json':
                assert '/api/v1/auth/api-docs-session' in result.json()['paths']
                assert not any(p.startswith('/api/card/v1/') for p in result.json()['paths'])
                assert '/api/v1/templates/versions' not in result.json()['paths']
                assert 'get' in result.json()['paths']['/api/v1/templates']
            elif path == '/api/card/openapi.json':
                paths = result.json()['paths']
                assert '/api/card/v1/templates/versions' in paths
                assert all(p.startswith('/api/card/v1/') for p in paths)
            else:
                assert '/openapi.json' in result.text
        assert client.get('/api/v1/auth/me').status_code == 401
        assert client.get('/openapi.json', headers={'Authorization': 'Bearer invalid'}).status_code == 401

        with monkeypatch.context() as production:
            production.setenv('OMP_API_DOCS', 'off')
            assert client.get('/api/v1/auth/me', headers=bearer).status_code == 200
            for path in ('/docs', '/redoc', '/openapi.json', '/api/card/docs', '/api/card/redoc', '/api/card/openapi.json'):
                for accept in ('text/html', 'application/json'):
                    for auth in ({}, admin):
                        closed = client.get(path, headers={**auth, 'Accept': accept})
                        assert closed.status_code == 404
                        assert closed.headers['Cache-Control'] == 'private, no-store'
                        assert 'Location' not in closed.headers
            for auth in ({}, bearer):
                issuance = client.post('/api/v1/auth/api-docs-session', headers=auth)
                assert issuance.status_code == 404 and 'Set-Cookie' not in issuance.headers
            assert client.get('/docs/oauth2-redirect').status_code == 404

        current_time = api_docs.time
        with monkeypatch.context() as clock:
            clock.setattr(api_docs, 'time', lambda: current_time() + api_docs._TTL + 1)
            assert client.get('/openapi.json').status_code == 401
        client.post('/api/v1/auth/logout', headers=bearer).raise_for_status()
        assert client.get('/openapi.json').status_code == 401
        assert client.get('/docs').status_code == 303
