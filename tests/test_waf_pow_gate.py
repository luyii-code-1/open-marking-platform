import pytest
from unittest.mock import AsyncMock, MagicMock
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.datastructures import Headers

from server import waf_pow, waf_pow_gate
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
        required = http.get('/api/v1/health')
        assert required.json()['code'] == 'pow_required' and required.headers['X-OMP-PoW-Required'] == '1'
        assert http.get('/api/v1/system/build').json()['admitted']
        assert http.post('/api/v1/scanner/challenge').json()['admitted']
        assert http.post('/api/v1/assistant-oauth/token', headers={'Cookie': 'omp_pow=browser-clearance'}).status_code == 401
        assert http.post('/api/v1/assistant-oauth/token', headers={'X-OMP-PoW': 'api-clearance'}).json()['admitted']

    with TestClient(app, client=('127.0.0.1', 5000)) as http:
        assert http.get('/api/v1/health').json()['admitted']
        assert http.get('/api/v1/health', headers={'X-Forwarded-For': '127.0.0.1'}).status_code == 401


def test_clearance_lifetime_and_authoritative_status(tmp_path):
    app, _ = make_app(tmp_path)
    app.include_router(waf_pow.router)
    redis = MagicMock()
    cache = {}
    def save(key, value, *, nx, ex):
        assert nx and ex == 43200
        cache[key] = value
        return True
    redis.set = AsyncMock(side_effect=save)
    pipe = MagicMock()
    redis.pipeline.return_value.__aenter__.return_value = pipe
    remaining = 43199000
    def read():
        key = pipe.get.call_args.args[0]
        assert pipe.get.return_value.pttl.call_args.args == (key,)
        return cache.get(key), remaining if key in cache else -2
    pipe.get.return_value.pttl.return_value.execute = AsyncMock(side_effect=read)
    pow = app.state.waf_pow = waf_pow.Pow(redis)
    pow.rate = AsyncMock(return_value=0)
    pow.take = AsyncMock(return_value={'answer': 'a' * 64, 'level': 0})
    redis.hmget = AsyncMock(return_value=[None] * 4)
    redis.eval = AsyncMock(return_value=b'{}')
    with TestClient(app, base_url='https://exam.test', client=('192.0.2.40', 5000), headers={'User-Agent': 'test browser'}) as http:
        assert http.get(waf_pow.STATUS_PATH).json()['status'] == 'required'
        issued = http.post('/api/waf-pow/challenge', json={'client': 'browser'}).json()
        assert issued['expires_in'] == redis.eval.call_args.args[-1] == 300
        proof = {'id': issued['id'], 'proof': 'a' * 64}
        response = http.post('/api/waf-pow/verify', json=proof)
        assert response.json() == {'status': 'passed', 'expires_in': 43200}
        assert 'Max-Age=43200' in response.headers['set-cookie']
        assert http.get(waf_pow.STATUS_PATH).json() == {'status': 'passed', 'expires_in': 43199}
        assert http.get('/api/v1/health').json()['admitted']
        assert http.get(waf_pow.STATUS_PATH, headers={'User-Agent': 'changed'}).json()['status'] == 'required'
        assert http.get(waf_pow.STATUS_PATH, headers={'Origin': 'https://other.example'}).status_code == 403
        api = http.post('/api/waf-pow/verify', json={**proof, 'client': 'api'}).json()
        assert api['expires_in'] == 43200 and api['pass_token']
        redis.eval = AsyncMock(return_value=2)
        redeemed = http.post('/api/waf-pow/redeem', json={'handoff_id': 'h' * 32, 'poll_token': 'p' * 32}).json()
        assert redeemed['expires_in'] == redis.eval.call_args.args[-1] == 43200
        remaining = 1
        assert http.get(waf_pow.STATUS_PATH).json()['expires_in'] == 1
        for remaining in (0, -1, 43200001):
            assert http.get(waf_pow.STATUS_PATH).json()['status'] == 'required'
            assert http.get('/api/v1/health').json()['code'] == 'pow_required'
        cache.clear()
        assert http.get(waf_pow.STATUS_PATH).json() == {'status': 'required', 'expires_in': 0}
        assert http.get('/api/v1/health').status_code == 401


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
