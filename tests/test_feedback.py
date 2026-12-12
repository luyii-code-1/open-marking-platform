from html import escape
import json

from fastapi.testclient import TestClient
import httpx

from server import db, feedback
from server.main import app
from test_templates import setup


SETTINGS = '/api/v1/system/feedback'
WORKSPACE = '/api/v1/workspace-feedback'
FRAME = ('https://desk.zoho.com.cn/support/fbw?formType=AdvancedWebForm'
         '&fbwId=edbsn0123456789abcdef&xnQsjsdp=edbsn0123456789abcdef&mode=showNewWidget&displayType=iframe')
OFF = {'enabled': False, 'url': ''}
ON = {'enabled': True, 'url': FRAME}


def test_feedback_settings_permissions_and_workspace_visibility(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        assert client.get(WORKSPACE).status_code == 401
        assert client.get(SETTINGS).status_code == 401
        assert client.put(SETTINGS, json=ON).status_code == 401
        admin = setup(client)
        assert client.get(SETTINGS, headers=admin).json() == OFF
        assert client.get(WORKSPACE, headers=admin).json() == {'url': ''}
        users = [admin]
        for role in ('manager', 'teacher'):
            person = {'username': role, 'name': role, 'password': 'account-password', 'role': role}
            client.post('/api/v1/users', headers=admin, json=person).raise_for_status()
            token = client.post('/api/v1/auth/login', json=person).raise_for_status().json()['token']
            auth = {'Authorization': 'Bearer ' + token}
            assert client.get(SETTINGS, headers=auth).status_code == 403
            assert client.put(SETTINGS, headers=auth, json=ON).status_code == 403
            users.append(auth)

        embed = f'<iframe src="{escape(FRAME)}" width="580"></iframe>'
        assert client.put(SETTINGS, headers=admin, json={'enabled': True, 'url': embed}).json() == ON
        for auth in users:
            response = client.get(WORKSPACE, headers=auth).raise_for_status()
            assert response.json() == {'url': FRAME}
            assert 'no-store' in response.headers['cache-control']

    with TestClient(app) as client:
        assert client.get(SETTINGS, headers=admin).json() == ON
        disabled = {'enabled': False, 'url': FRAME}
        assert client.put(SETTINGS, headers=admin, json=disabled).json() == disabled
        assert client.get(SETTINGS, headers=admin).json() == disabled
        for auth in users:
            assert client.get(WORKSPACE, headers=auth).json() == {'url': ''}
        assert client.put(SETTINGS, headers=admin, json=OFF).json() == OFF
        assert client.get(SETTINGS, headers=admin).json() == OFF


def test_feedback_script_resolution_and_address_validation(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    script = 'https://desk.zoho.com.cn/portal/api/feedbackwidget/12345?orgId=67890&displayType=popout'
    external = FRAME.replace('desk.zoho.com.cn', 'desk.zoho.com.cn.example.test')
    urls = iter([FRAME, external])

    def widget(url, *, params, follow_redirects, **kwargs):
        assert url == script.split('?')[0] and not follow_redirects
        assert params == {'orgId': '67890', 'displayType': 'iframe'}
        config = json.dumps({'fbURL': next(urls)})
        return httpx.Response(200, text=f'var widget = {config};', request=httpx.Request('GET', url))

    monkeypatch.setattr(feedback.httpx, 'get', widget)
    with TestClient(app) as client:
        admin = setup(client)
        code = f'<script src="{script}"></script>'
        assert client.put(SETTINGS, headers=admin, json={'enabled': True, 'url': code}).json() == ON
        for invalid in (script, '', external, FRAME.replace('https:', 'http:'),
                        FRAME + '&fbwId=anotherIdentifier', 'javascript:void(0)'):
            result = client.put(SETTINGS, headers=admin, json={'enabled': True, 'url': invalid})
            assert result.status_code == 422
        assert client.get(SETTINGS, headers=admin).json() == ON
