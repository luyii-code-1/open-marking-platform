import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.datastructures import Headers

from server import waf_pow_gate
from server.http_guard import Guard, HttpGuardMiddleware, Policy


@pytest.fixture(autouse=True)
def database_environment():
    pass


class ClearanceFixture:
    async def clearance(self, scope):
        headers = Headers(scope=scope)
        if headers.get('x-omp-pow') == 'api-clearance':
            return 'api'
        return 'browser' if headers.get('cookie') == 'omp_pow=browser-clearance' else None


def make_app(tmp_path):
    app = FastAPI()
    guard = Guard(tmp_path)
    app.state.http_guard = guard
    app.state.waf_pow = ClearanceFixture()
    app.include_router(waf_pow_gate.router)
    app.add_middleware(HttpGuardMiddleware)

    @app.get('/')
    @app.get('/api/v1/health')
    @app.get('/api/v1/system/build')
    @app.post('/api/v1/scanner/challenge')
    @app.post('/api/v1/assistant-oauth/token')
    async def opened():
        return {'admitted': True}

    return app, guard


def test_navigation_asset_and_machine_bootstrap(tmp_path, monkeypatch):
    app, guard = make_app(tmp_path)
    guard.policy = Policy.compile({'risk_ips': ['198.51.100.0/24']})
    (tmp_path / 'assets').mkdir()
    (tmp_path / 'index.html').write_text('Verification', encoding='utf-8')
    (tmp_path / 'assets' / 'solver.worker-test1611.js').write_text('export {}', encoding='utf-8')
    monkeypatch.setattr(waf_pow_gate, '_BUILD', tmp_path)

    with TestClient(app, client=('198.51.100.9', 5000)) as http:
        navigation = http.get('/?platform=mobile', headers={'Accept': 'text/html'}, follow_redirects=False)
        assert navigation.status_code == 303
        assert navigation.headers['Location'] == '/api/waf-pow/?next=%2F%3Fplatform%3Dmobile'
        event = guard._events.get_nowait()
        assert event['decision'] == 'challenge' and event['reason'] == 'risk_ip' and event['route'] == '/'
        assert http.get(navigation.headers['Location']).text == 'Verification'
        assert http.get('/api/waf-pow/assets/solver.worker-test1611.js').status_code == 200
        assert http.get('/api/v1/health').json()['code'] == 'pow_required'
        assert http.get('/api/v1/system/build').json()['admitted']
        assert http.post('/api/v1/scanner/challenge').json()['admitted']
        assert http.post('/api/v1/assistant-oauth/token', headers={'Cookie': 'omp_pow=browser-clearance'}).status_code == 401
        assert http.post('/api/v1/assistant-oauth/token', headers={'X-OMP-PoW': 'api-clearance'}).json()['admitted']

    with TestClient(app, client=('127.0.0.1', 5000)) as http:
        assert http.get('/api/v1/health').json()['admitted']
        assert http.get('/api/v1/health', headers={'X-Forwarded-For': '127.0.0.1'}).status_code == 401


def test_fingerprints_and_request_id_require_proxy(tmp_path, monkeypatch):
    monkeypatch.setenv('OMP_HTTP_TRUSTED_PROXIES', '192.0.2.10')
    app, guard = make_app(tmp_path)
    guard._maintain(refresh_proxies=True)
    fingerprint = 'a' * 32
    identifier = '12345678-1234-1234-1234-123456789012'
    headers = {'X-OMP-JA3': fingerprint, 'X-OMP-Request-ID': identifier, 'User-Agent': 'Mozilla/5.0'}
    with TestClient(app, client=('198.51.100.9', 5000)) as http:
        assert http.get('/', headers=headers).headers['x-request-id'] != identifier
        assert not guard._events.get_nowait()['ja3']
    with TestClient(app, client=('192.0.2.10', 5000)) as http:
        response = http.get('/', headers={**headers, 'X-Forwarded-For': '198.51.100.9'})
        event = guard._events.get_nowait()
        assert response.headers['x-request-id'] == identifier
        assert (event['ja3'], event['fingerprint_source'], event['ip']) == (fingerprint, 'caddy', '198.51.100.9')
