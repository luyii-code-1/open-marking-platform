from uuid import uuid4

from fastapi.testclient import TestClient

from server import db
from server.main import app
from test_templates import setup


def test_marking_exception_report_is_retryable_and_visible_to_admin(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin = setup(client)

        def teacher(name):
            account = {'username': name, 'password': 'teacher-password', 'name': name, 'role': 'teacher'}
            user = client.post('/api/v1/users', headers=admin, json=account).raise_for_status().json()
            token = client.post('/api/v1/auth/login', json=account).raise_for_status().json()['token']
            return user, {'Authorization': 'Bearer ' + token}

        owner, owner_auth = teacher('teacher-one')
        _, other_auth = teacher('teacher-two')
        with db.connect() as connection:
            group = db.put(connection, 'groups', {'name': '题卡'})
            question = {'id': str(uuid4()), 'number': 1, 'type': 'subjective'}
            template = db.put(connection, 'templates', {'group_id': group['id'], 'questions': [question]})
            submission = db.put(connection, 'submissions', {'group_id': group['id'], 'template_id': template['id']})
            task = db.put(connection, 'tasks', {'template_id': template['id'], 'question_id': question['id'],
                'submission_id': submission['id'], 'user_id': owner['id'], 'status': 'claimed'})
            historic = db.put(connection, 'exceptions', {'task_id': task['id'], 'submission_id': submission['id'],
                'kind': 'excellent', 'status': 'open'})

        route = '/api/v1/tasks/' + task['id'] + '/report'
        body = {'kind': 'exception', 'reason': '答题图边缘不清楚'}
        assert client.post(route, headers=other_auth, json=body).status_code == 403
        assert client.post(route, headers=owner_auth, json={**body, 'kind': 'excellent'}).status_code == 422
        reported = client.post(route, headers=owner_auth, json=body).raise_for_status().json()
        assert client.post(route, headers=owner_auth, json=body).raise_for_status().json()['id'] == reported['id']
        items = client.get('/api/v1/exceptions', headers=admin).raise_for_status().json()
        assert [item['id'] for item in items] == [reported['id']]
        with db.connect() as connection:
            assert db.get(connection, historic['id'], 'exceptions') is not None
