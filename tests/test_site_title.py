from fastapi.testclient import TestClient

from server import db, realtime
from server.main import app
from test_templates import setup


PUBLIC = '/api/v1/public/site-title'
SETTINGS = '/api/v1/system/site-title'


def test_site_title_permissions_persistence_and_reset(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    value = {'title': '第一中学 · 阅卷平台'}
    with TestClient(app) as client:
        response = client.get(PUBLIC).raise_for_status()
        assert response.json() == {'title': ''}
        assert 'no-store' in response.headers['cache-control']
        assert client.get(SETTINGS).status_code == 401
        assert client.put(SETTINGS, json=value).status_code == 401
        admin = setup(client)
        for role in ('manager', 'teacher'):
            person = {'username': role, 'name': role, 'password': 'account-password', 'role': role}
            client.post('/api/v1/users', headers=admin, json=person).raise_for_status()
            token = client.post('/api/v1/auth/login', json=person).raise_for_status().json()['token']
            auth = {'Authorization': 'Bearer ' + token}
            assert client.get(SETTINGS, headers=auth).status_code == 403
            assert client.put(SETTINGS, headers=auth, json=value).status_code == 403
            assert realtime.topics(person, {}, {}, 'site-title', value) == {'site-title'}

        saved = client.put(SETTINGS, headers=admin, json={'title': '  第一中学 · 阅卷平台　'})
        assert saved.raise_for_status().json() == value
        assert 'no-store' in saved.headers['cache-control']
        assert client.get(PUBLIC).json() == value
        assert client.put(SETTINGS, headers=admin, json=value).json() == value

    with TestClient(app) as client:
        assert client.get(SETTINGS, headers=admin).json() == value
        assert client.get(PUBLIC).json() == value
        assert client.put(SETTINGS, headers=admin, json={'title': '   '}).json() == {'title': ''}
        assert client.get(PUBLIC).json() == {'title': ''}
        with db.connect() as connection:
            settings, = db.find(connection, 'site-title')
            audit = connection.execute('SELECT COUNT(*) FROM audit WHERE object_id=?', (settings['id'],))
            assert audit.fetchone()[0] == 2


def test_site_title_validation(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin = setup(client)
        valid = {'title': '测' * 80}
        assert client.put(SETTINGS, headers=admin, json=valid).json() == valid
        for invalid in ('测' * 81, '甲\n乙', '甲\t乙', '甲\x00乙', '甲\u2028乙', None):
            assert client.put(SETTINGS, headers=admin, json={'title': invalid}).status_code == 422
        assert client.put(SETTINGS, headers=admin, json={'title': '', 'id': 'extra'}).status_code == 422
        assert client.get(PUBLIC).json() == valid
