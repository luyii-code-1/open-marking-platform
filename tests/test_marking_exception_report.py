from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from server import db
from server.main import app
from test_templates import setup
from test_allocation import seed, setup as review_setup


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


@pytest.mark.parametrize('action', ['review', 'assign', 'force'])
def test_resolve_subjective_exception_uses_the_requested_review_path(tmp_path, monkeypatch, action):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin, teachers = review_setup(client, 4)
        reporter, second, arbiter, delegate = teachers
        manager_account = {'username': 'manager', 'password': 'manager-password', 'name': '核查教师', 'role': 'manager'}
        client.post('/api/v1/users', headers=admin, json=manager_account).raise_for_status()
        admin_id = client.get('/api/v1/auth/me', headers=admin).raise_for_status().json()['id']
        manager_headers = {'Authorization': 'Bearer ' + client.post('/api/v1/auth/login', json=manager_account).raise_for_status().json()['token']}
        scope = seed(1, 'double')
        with db.connect() as connection:
            template = db.get(connection, scope['template_id'], 'templates')
            group = db.get(connection, template['group_id'], 'groups')
            project = db.put(connection, 'projects', {'name': '演练'})
            subject = db.put(connection, 'subjects', {'name': '数学', 'project_id': project['id']})
            group = db.put(connection, 'groups', {**group, 'subject_id': subject['id']})
            other_question = {'id': str(uuid4()), 'number': 2, 'type': 'single', 'points': 2, 'answer': ['A'], 'regions': []}
            db.put(connection, 'templates', {**template, 'questions': [*template['questions'], other_question]})
        assignment = {**scope, 'user_ids': [reporter[0], second[0]], 'arbitrator_ids': [arbiter[0]], 'arbitration_mode': 'fixed'}
        client.post('/api/v1/assignments', headers=admin, json=assignment).raise_for_status()

        def claim(teacher):
            return client.post('/api/v1/tasks/claim', headers=teacher[1], json=scope).raise_for_status().json()

        def grade(task, teacher, score):
            return client.post('/api/v1/tasks/' + task['id'] + '/score', headers=teacher[1],
                               json={'score': score, 'idempotency_key': str(uuid4())})

        original = claim(reporter)
        sid = original['submission_id']
        route = f'/api/v1/tasks/{original["id"]}/report'
        body = {'kind': 'exception', 'category': 'answer', 'reason': '作答需核查'}
        if action == 'review':
            # Reports from the previous frontend could remain open after a separate skip.
            client.post(f'/api/v1/tasks/{original["id"]}/skip', headers=reporter[1]).raise_for_status()
            with db.connect() as connection:
                report = db.put(connection, 'exceptions', {'kind': 'exception', 'task_id': original['id'],
                    'status': 'open', 'submission_id': sid})
        else:
            assert client.post(route, headers=reporter[1], json={**body, 'category': 'unknown'}).status_code == 422
            report = client.post(route, headers=reporter[1], json=body).raise_for_status().json()
            assert client.post(route, headers=reporter[1], json=body).raise_for_status().json() == report
            assert client.get('/api/v1/exceptions', headers=admin, params={'category': 'answer'}).raise_for_status().json()[0]['id'] == report['id']
            assert client.get('/api/v1/exceptions', headers=admin, params={'category': 'scan'}).raise_for_status().json() == []
            with db.connect() as connection:
                stored = db.get(connection, original['id'], 'tasks')
                assert stored['status'] == 'reported' and stored['score'] is None
        assert claim(reporter) is None
        assert grade(original, reporter, -1).status_code in (409, 422)

        other = claim(second)
        assert other['submission_id'] == sid
        base = '/api/v1/exceptions/' + report['id']
        previous = client.get(base, headers=admin).raise_for_status().json()['context']['review_version']
        assert grade(other, second, 10).raise_for_status().json()['final_score'] is None
        details = client.get(base, headers=admin).raise_for_status().json()
        version = details['context']['review_version']
        assert version != previous
        request = {'action': action, **({'user_id': delegate[0]} if action == 'assign' else {'score': 6})}
        for stale in (request, {**request, 'review_version': previous}):
            assert client.post(base + '/review', headers=admin, json=stale).status_code == 409
        assert client.post(base + '/review', headers=manager_headers, json={**request, 'review_version': version}).status_code == 403
        assert details['context']['subjective_question'] == {'label': '1', 'points': 20, 'step': .5, 'scoring_mode': 'unified'}
        assert client.post(base + '/review', headers=reporter[1], json={'action': action}).status_code == 403
        with db.connect() as connection:
            db.put(connection, 'groups', {**group, 'frozen': True})
        assert client.post(base + '/review', headers=admin, json={'action': 'force', 'score': 7, 'reason': '核查', 'review_version': version}).status_code == 409
        with db.connect() as connection:
            db.put(connection, 'groups', group)

        if action == 'review':
            payload = {'action': 'review', 'score': 6, 'review_version': version}
            result = client.post(base + '/review', headers=admin, json=payload).raise_for_status().json()
            assert client.post(base + '/review', headers=admin, json=payload).raise_for_status().json() == result
            with db.connect() as connection:
                task = db.get(connection, result['review_action']['task_id'], 'tasks')
                assert task['user_id'] == admin_id and task['score'] == 6
            judge = claim(arbiter)
            assert judge['review_role'] == 'arbitration' and judge['submission_id'] == sid
            assert grade(judge, arbiter, 7).raise_for_status().json()['final_score'] == 7
        elif action == 'assign':
            assert client.get(base + '/reviewers', headers=manager_headers).status_code == 403
            eligible = client.get(base + '/reviewers', headers=admin).raise_for_status().json()
            assert delegate[0] in {row['id'] for row in eligible}
            for forbidden in (second[0], arbiter[0]):
                assert client.post(base + '/review', headers=admin, json={'action': 'assign', 'user_id': forbidden, 'review_version': version}).status_code == 409
            payload = {'action': 'assign', 'user_id': delegate[0], 'review_version': version}
            result = client.post(base + '/review', headers=admin, json=payload).raise_for_status().json()
            assert {row['id'] for row in client.get('/api/v1/review-projects', headers=delegate[1]).raise_for_status().json()} == {project['id']}
            progress = client.get('/api/v1/review-task-progress', headers=delegate[1], params={'project_id': project['id']}).raise_for_status().json()[0]
            assert progress['ordinary_pending'] == 1
            with db.connect() as connection:
                connection.execute('DELETE FROM allocation_state WHERE question_id=?', (scope['question_id'],))
            assigned = claim(delegate)
            assert assigned['id'] == result['review_action']['task_id'] and assigned['submission_id'] == sid
            assert grade(assigned, delegate, 8).raise_for_status().json()['final_score'] == 9
            assert claim(delegate) is None and claim(reporter) is None
            assert client.get('/api/v1/assignments', headers=admin).raise_for_status().json()[0]['user_ids'] == [reporter[0], second[0]]
        else:
            payload = {'action': 'force', 'score': 7, 'reason': '按实际作答核定', 'review_version': version}
            assert client.post(base + '/review', headers=manager_headers, json=payload).status_code == 403
            result = client.post(base + '/review', headers=admin, json=payload).raise_for_status().json()
            assert client.post(base + '/review', headers=admin, json=payload).raise_for_status().json() == result
            assert claim(reporter) is None and claim(arbiter) is None
            assert grade(other, second, 9).status_code == 409
            with db.connect() as connection:
                from server.review import result_for
                submission = db.get(connection, sid, 'submissions')
                assert result_for(connection, submission, template['questions'][0]) == 700
                assert submission.get('objective_overrides') is None
                assert db.get(connection, other['id'], 'tasks')['score'] == 10
