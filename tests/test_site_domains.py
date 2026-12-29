from concurrent.futures import CancelledError
from contextlib import suppress

import pytest
from fastapi.testclient import TestClient

from deploy.deploy_cloud import verify_separate_assistant_access
from server import db, realtime, site_domain_settings
from server.main import app
from server.site_domains import configured_domains, normalize_domain
from test_home_ai_sessions import _auth, _begin_device
from test_templates import setup


BASE = '/api/v1/system'
OLD = 'marking.example.test'
NEW = 'exams.example.test'
PENDING = 'pending.example.test'
EDGE = 'international.example.net'


def test_configured_hosts_are_canonical_and_realtime_rejects_unregistered_origins(monkeypatch):
    assert configured_domains({'OMP_DOMAIN': 'Marking.Example.Test.',
                               'OMP_DOMAIN_ALIASES': 'exams.example.test, marking.example.test'}) == (OLD, NEW)
    assert configured_domains({'OMP_DOMAIN': OLD, 'OMP_DOMAIN_ALIASES': NEW,
                               'OMP_CDN_DOMAIN': EDGE.upper() + '.'}) == (OLD, NEW, EDGE)
    for invalid in ('https://redirect.example.test', '*.example.test', 'host.example.test/other',
                    'host.example.test:8443', 'user@host.example.test'):
        with pytest.raises(ValueError):
            normalize_domain(invalid)
    monkeypatch.setenv('OMP_DOMAIN', OLD)
    monkeypatch.setenv('OMP_DOMAIN_ALIASES', NEW)
    monkeypatch.setenv('OMP_CDN_DOMAIN', EDGE)
    monkeypatch.setenv('OMP_WS_ORIGINS', 'https://frontend.example.test')
    assert realtime.allowed_origin('https://' + OLD)
    assert realtime.allowed_origin('https://' + NEW)
    assert realtime.allowed_origin('https://' + EDGE)
    assert not realtime.allowed_origin('http://' + EDGE)
    assert realtime.allowed_origin('https://frontend.example.test')
    assert not realtime.allowed_origin('http://' + NEW)
    assert not realtime.allowed_origin('https://unknown.example.test')


def test_edge_tls_probe_resolves_public_cdn_and_direct_probe_uses_internal_proxy(monkeypatch):
    monkeypatch.setenv('OMP_HTTPS_PROBE_TARGET', 'proxy')
    monkeypatch.setenv('OMP_CDN_DOMAIN', EDGE)
    connections = []

    def record_connection(address, timeout):
        connections.append(address)
        raise TimeoutError

    monkeypatch.setattr(site_domain_settings.socket, 'create_connection', record_connection)
    assert not site_domain_settings.https_ready(OLD)
    assert not site_domain_settings.https_ready(EDGE)
    assert connections == [('proxy', 443), (EDGE, 443)]


def test_only_admin_can_choose_https_ready_domain_and_external_links_follow_selection(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    monkeypatch.setenv('OMP_DOMAIN', OLD)
    monkeypatch.setenv('OMP_DOMAIN_ALIASES', f'{NEW}, {PENDING}')
    monkeypatch.setenv('OMP_CDN_DOMAIN', EDGE)
    monkeypatch.setenv('OMP_API_DOCS', 'off')
    checked = []

    def ready(domain):
        checked.append(domain)
        return domain != PENDING

    monkeypatch.setattr(site_domain_settings, 'https_ready', ready)
    with TestClient(app, base_url='https://' + OLD) as client:
        verify_separate_assistant_access(client, 'https://' + OLD)
        admin = setup(client)
        account = {'name': '管理教师', 'username': 'domain-manager', 'role': 'manager',
                   'password': 'manager-password'}
        client.post('/api/v1/users', headers=admin, json=account).raise_for_status()
        manager = _auth(client.post('/api/v1/auth/login', json=account).raise_for_status().json()['token'])
        settings = BASE + '/site-domains'
        origin = BASE + '/site-origin'
        for path in (settings, origin):
            denied = client.get(path)
            assert denied.status_code == 401 and 'no-store' in denied.headers['Cache-Control']
        assert client.get(settings, headers=manager).status_code == 403
        assert client.put(settings, headers=manager, json={'domain': NEW}).status_code == 403
        assert checked == []
        assert client.put(settings, headers=admin, json={'domain': 'unknown.example.test'}).status_code == 422
        assert checked == []
        initial = client.get(settings, headers=admin).raise_for_status().json()
        assert initial['current_domain'] == OLD
        assert {item['domain']: item['https_ready'] for item in initial['domains']} == {
            OLD: True, NEW: True, PENDING: False, EDGE: True,
        }
        assert client.put(settings, headers=admin, json={'domain': PENDING}).status_code == 409
        assert client.get(origin, headers=manager).raise_for_status().json()['origin'] == 'https://' + OLD

        changed = client.put(settings, headers=admin, json={'domain': NEW}).raise_for_status()
        assert changed.json()['current_domain'] == NEW and 'no-store' in changed.headers['Cache-Control']
        assert client.get(origin, headers={**manager, 'Host': 'unknown.example.test',
                                           'X-Forwarded-Host': EDGE}).raise_for_status().json() == {
            'origin': 'https://' + NEW,
        }
        # The TestClient can cancel the server task while closing a ready socket.
        websocket_ready = None
        with suppress(CancelledError), client.websocket_connect(
            'wss://' + NEW + '/api/v1/events', headers={'Origin': 'https://' + NEW},
        ) as socket:
            socket.send_json({'type': 'auth', 'token': manager['Authorization'][7:]})
            websocket_ready = socket.receive_json()
        assert websocket_ready == {'type': 'ready'}
        assert _begin_device(client, 'management')['verification_uri'] == 'https://' + NEW + '/#/assistant-oauth'
        assert client.post('/api/v1/scanner/pairings', headers=manager).status_code == 403
        pairing = client.post('/api/v1/scanner/pairings', headers=admin).raise_for_status().json()
        assert pairing['server_origin'] == 'https://' + NEW

        with monkeypatch.context() as edge:
            edge.setitem(client.headers, 'Host', EDGE)
            assert client.get(origin, headers=manager).raise_for_status().json()['origin'] == 'https://' + EDGE
            assert _begin_device(client, 'management')['verification_uri'] == 'https://' + EDGE + '/#/assistant-oauth'
            assert client.post('/api/v1/scanner/pairings', headers=manager).status_code == 403
            pairing = client.post('/api/v1/scanner/pairings', headers=admin).raise_for_status().json()
            assert pairing['server_origin'] == 'https://' + EDGE
            assert client.get(settings, headers=admin).raise_for_status().json()['current_domain'] == NEW

        monkeypatch.setenv('OMP_DOMAIN_ALIASES', PENDING)
        assert client.get(origin, headers=manager).raise_for_status().json()['origin'] == 'https://' + OLD
