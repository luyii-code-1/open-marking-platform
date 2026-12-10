from fastapi.testclient import TestClient

from server import db
from server.main import app
from test_home_ai_sessions import CLIENT_ID, OAUTH_ROOT, _assistant, _auth, _decide_device, _token
from test_templates import setup


def test_school_integration_accepts_only_its_oauth_scope(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        browser = setup(client)
        capabilities = '/api/v1/ai/capabilities'
        _, _, home = _assistant(client, browser, 'management')
        for headers in ({}, browser, home):
            denied = client.get(capabilities, headers=headers)
            assert denied.status_code == 401 and 'no-store' in denied.headers['Cache-Control']
        device = client.post(OAUTH_ROOT + '/device-authorization', data={
            'client_id': CLIENT_ID, 'scope': 'school:administration',
        }).raise_for_status().json()
        _decide_device(client, browser, device).raise_for_status()
        token = _token(client, device).raise_for_status().json()
        assert token['operations_url'] == capabilities
        school = _auth(token['access_token'])
        assert client.get('/api/v1/assistant/operations', headers=school).status_code == 401
        assert client.get('/api/v1/system/oauth', headers=school).status_code == 401
        manifest = client.get(capabilities, headers=school).raise_for_status().json()
        assert manifest['scope'] == 'school:administration'
        assert all(operation['path'].startswith('/api/v1/ai/') for operation in manifest['operations'])
        assert client.get('/api/v1/ai/school-snapshot', headers=school).is_success

        configure = '/api/v1/ai/teachers/batch-configure'
        body = {'items': [{'teacher': 'oauth-example-teacher', 'subjects': ['数学']}], 'create_missing': True}
        assert client.post(configure, headers=browser, json=body).status_code == 401
        response = client.post(configure, headers=school, json=body).raise_for_status()
        assert 'no-store' in response.headers['Cache-Control']
        created, = response.json()['created_accounts']
        assert created['username'] == 'oauth-example-teacher'
        assert created['password_setup_required'] and 'password' not in created


def test_school_class_reference_requires_unambiguous_scope():
    import pytest
    from fastapi import HTTPException
    from server.ai_admin import ClassReference, _resolve_class

    classes = [
        {'id': 'first', 'grade_id': 'grade', 'name': '1班', 'tags': ['甲校']},
        {'id': 'second', 'grade_id': 'grade', 'name': '1班', 'tags': ['乙校']},
    ]
    grades = {'grade': '高一'}
    schools = {'甲校', '乙校'}
    with pytest.raises(HTTPException) as rejected:
        _resolve_class(classes, grades, ClassReference(grade='高一', class_name='01班'), schools)
    assert rejected.value.status_code == 409
    assert _resolve_class(classes, grades, ClassReference(grade='高一', class_name='1班', school_tag='乙校'), schools) == classes[1]
    assert _resolve_class(classes, grades, ClassReference(class_id='first'), schools) == classes[0]
