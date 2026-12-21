from fastapi.testclient import TestClient

from server import db, maintenance, realtime
from server.main import app
from server.observability.retention import Retention
from test_templates import setup


PUBLIC = '/api/v1/public/maintenance'
SETTINGS = '/api/v1/system/maintenance'


def test_maintenance_mode_permissions_blocking_and_allowlist(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    monkeypatch.delenv('OMP_MAINTENANCE_MODE', raising=False)
    monkeypatch.delenv('OMP_MAINTENANCE_MESSAGE', raising=False)

    with TestClient(app) as client:
        pub = client.get(PUBLIC).raise_for_status()
        assert pub.json()['enabled'] is False
        assert pub.json()['env_locked'] is False
        assert 'no-store' in pub.headers['cache-control']
        assert client.get(SETTINGS).status_code == 401
        assert client.put(SETTINGS, json={'enabled': True, 'message': ''}).status_code == 401

        admin = setup(client)
        teacher_tokens = {}
        for role in ('manager', 'teacher'):
            person = {'username': role, 'name': role, 'password': 'account-password', 'role': role}
            client.post('/api/v1/users', headers=admin, json=person).raise_for_status()
            token = client.post('/api/v1/auth/login', json=person).raise_for_status().json()['token']
            auth = {'Authorization': 'Bearer ' + token}
            teacher_tokens[role] = (person, auth)
            assert client.get(SETTINGS, headers=auth).status_code == 403
            assert client.put(SETTINGS, headers=auth, json={'enabled': True, 'message': ''}).status_code == 403
            assert realtime.topics(person, {}, {}, 'maintenance-mode', {'enabled': True}) == {'maintenance-mode'}

        # Enable maintenance mode as system admin.
        enabled = client.put(
            SETTINGS,
            headers=admin,
            json={'enabled': True, 'message': '  生产复盘维护中  '},
        ).raise_for_status()
        payload = enabled.json()
        assert payload['enabled'] is True
        assert payload['db_enabled'] is True
        assert payload['env_locked'] is False
        assert payload['message'] == '生产复盘维护中'
        assert 'no-store' in enabled.headers['cache-control']

        assert client.get(PUBLIC).json()['enabled'] is True
        assert client.get(PUBLIC).json()['message'] == '生产复盘维护中'

        # All business/config/card writes are blocked, including system admin.
        for method, path, body in (
            ('POST', '/api/v1/projects', {'name': '新考试'}),
            ('PUT', '/api/v1/system/site-title', {'title': '修改标题'}),
            ('POST', '/api/v1/users', {'username': 'u2', 'name': 'u2', 'password': 'account-password', 'role': 'teacher'}),
            ('POST', '/api/card/v1/teacher-templates', {'name': '测试题卡'}),
        ):
            res = client.request(method, path, headers=admin, json=body)
            assert res.status_code == 503, (method, path, res.status_code, res.text)
            assert res.headers.get('x-omp-maintenance') == '1'
            assert res.headers.get('x-omp-error-code') == 'maintenance_mode'
            assert '维护模式' in res.json()['detail']
            assert '生产复盘维护中' in res.json()['detail']

        # Read-only GET endpoints remain accessible for all roles.
        assert client.get('/api/v1/projects', headers=admin).status_code == 200
        assert client.get('/api/v1/projects', headers=teacher_tokens['teacher'][1]).status_code == 200

        # Login & logout remain allowed so users can still sign in to view data read-only.
        relogin = client.post(
            '/api/v1/auth/login',
            json={'username': 'teacher', 'password': 'account-password'},
        )
        assert relogin.status_code == 200
        fresh_auth = {'Authorization': 'Bearer ' + relogin.json()['token']}
        assert client.post('/api/v1/auth/logout', headers=fresh_auth).status_code == 200

        # Table export and manual backup remain allowed.
        export_res = client.post(
            '/api/v1/table-export',
            headers=admin,
            json={'filename': 'check', 'columns': ['姓名'], 'rows': [['张三']]},
        )
        assert export_res.status_code == 200
        backup_res = client.post('/api/v1/system/backup', headers=admin)
        assert backup_res.status_code == 200

        # Log retention task skips purging during maintenance mode.
        retention = Retention(tmp_path)
        retention.next_purge = 0
        assert retention.tick() == 60
        assert retention.next_purge > 0

        # Disable maintenance mode and verify writes succeed again.
        disabled = client.put(SETTINGS, headers=admin, json={'enabled': False, 'message': ''}).raise_for_status()
        assert disabled.json()['enabled'] is False
        assert client.get(PUBLIC).json()['enabled'] is False
        created = client.post('/api/v1/projects', headers=admin, json={'name': '恢复后可建考试'})
        assert created.status_code in (200, 201)


def test_maintenance_mode_env_lock_and_validation(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    monkeypatch.delenv('OMP_MAINTENANCE_MODE', raising=False)
    monkeypatch.delenv('OMP_MAINTENANCE_MESSAGE', raising=False)

    with TestClient(app) as client:
        admin = setup(client)
        assert client.put(SETTINGS, headers=admin, json={'enabled': True, 'message': 'x' * 201}).status_code == 422
        assert client.put(SETTINGS, headers=admin, json={'enabled': True, 'message': 'a\nb'}).status_code == 422
        assert client.put(SETTINGS, headers=admin, json={'enabled': True, 'message': '', 'extra': 1}).status_code == 422

        monkeypatch.setenv('OMP_MAINTENANCE_MODE', '1')
        monkeypatch.setenv('OMP_MAINTENANCE_MESSAGE', '服务器维护窗口')
        pub = client.get(PUBLIC).raise_for_status().json()
        assert pub['enabled'] is True
        assert pub['env_locked'] is True
        assert pub['message'] == '服务器维护窗口'

        # Cannot modify via web API while env-locked.
        locked = client.put(SETTINGS, headers=admin, json={'enabled': False, 'message': ''})
        assert locked.status_code == 409
        # Writes are still blocked.
        blocked = client.post('/api/v1/projects', headers=admin, json={'name': '不可建'})
        assert blocked.status_code == 503
        assert '服务器维护窗口' in blocked.json()['detail']
        assert maintenance.is_allowed_in_maintenance('POST', '/api/v1/archives/abc/download-link') is True
        assert maintenance.is_allowed_in_maintenance('DELETE', '/api/v1/system/backups/abc') is False
