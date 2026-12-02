from uuid import uuid4

from fastapi.testclient import TestClient

from server import db
from server.main import app
from test_templates import setup


def open_assistant(client, headers, portal):
    credential = client.post('/api/v1/assistant-sessions', headers=headers, json={'portal': portal}).raise_for_status().json()
    external = {'Authorization': 'Bearer ' + credential['token']}
    return credential['id'], f"/api/v1/assistant-api/{credential['id']}/actions", external


def test_assistant_management_proposals_require_approval_and_replay(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin = setup(client)
        session_id, action_path, external = open_assistant(client, admin, 'management')
        action = {'action': 'create_exam', 'arguments': {'request_id': str(uuid4()), 'name': '问卷项目', 'category': 'statistics'}}
        staged = client.post(action_path, headers=external, json=action).raise_for_status().json()
        assert staged['status'] == 'pending_approval' and 'url' not in staged['proposal']
        assert client.post(action_path, headers=external, json=action).raise_for_status().json() == staged
        assert client.post(action_path, headers=external, json={**action, 'arguments': {**action['arguments'], 'name': '另一个名称'}}).status_code == 409
        assert client.get('/api/v1/projects', headers=admin).raise_for_status().json() == []
        proposal_id = staged['proposal']['id']
        approval = f'/api/v1/assistant-sessions/{session_id}/proposals/{proposal_id}'
        decision = {'decision': 'approve'}
        assert client.post(approval, headers=external, json=decision).status_code == 401
        approved = client.post(approval, headers=admin, json=decision).raise_for_status().json()
        project, = client.get('/api/v1/projects', headers=admin).raise_for_status().json()
        assert project['name'] == '问卷项目' and project['category'] == 'statistics' and project['status'] == 'draft'
        assert approved['proposal']['url'] == f"#/exams/{project['id']}"
        assert client.post(approval, headers=admin, json=decision).raise_for_status().json() == approved
        assert client.post(action_path, headers=external, json=action).raise_for_status().json() == approved
        assert client.post(approval, headers=admin, json={'decision': 'reject'}).status_code == 409

        subject = {'action': 'create_subject', 'arguments': {'request_id': str(uuid4()), 'project_id': project['id'], 'name': '数学'}}
        staged_subject = client.post(action_path, headers=external, json=subject).raise_for_status().json()
        with db.connect() as connection:
            assert db.objects(connection, 'subjects') == []
        subject_approval = f"/api/v1/assistant-sessions/{session_id}/proposals/{staged_subject['proposal']['id']}"
        committed = client.post(subject_approval, headers=admin, json=decision).raise_for_status().json()
        with db.connect() as connection:
            created, = db.objects(connection, 'subjects')
            assert created['group_mode'] == 'custom'
        assert committed['proposal']['url'] == f"#/exams/{project['id']}/subjects/{created['id']}"


def test_assistant_teaching_can_only_propose_reports_for_own_task(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin = setup(client)

        def teacher(name):
            account = {'username': name, 'password': 'teacher-password', 'name': name, 'role': 'teacher'}
            person = client.post('/api/v1/users', headers=admin, json=account).raise_for_status().json()
            token = client.post('/api/v1/auth/login', json=account).raise_for_status().json()['token']
            return person['id'], {'Authorization': 'Bearer ' + token}

        owner_id, owner = teacher('teacher-owner')
        other_id, _ = teacher('teacher-other')
        with db.connect() as connection:
            group = db.put(connection, 'groups', {'name': '题卡'})
            question = {'id': str(uuid4()), 'number': 1, 'type': 'subjective'}
            template = db.put(connection, 'templates', {'group_id': group['id'], 'name': '数学', 'questions': [question]})
            submission = db.put(connection, 'submissions', {'group_id': group['id'], 'template_id': template['id']})
            tasks = [db.put(connection, 'tasks', {'template_id': template['id'], 'question_id': question['id'],
                      'submission_id': submission['id'], 'user_id': uid, 'status': 'claimed'}) for uid in (owner_id, other_id)]
        session_id, path, external = open_assistant(client, owner, 'teaching')
        wrong = {'action': 'report_exception', 'arguments': {'request_id': str(uuid4()), 'task_id': tasks[1]['id']}}
        assert client.post(path, headers=external, json=wrong).status_code == 404
        own = {'action': 'report_exception', 'arguments': {'request_id': str(uuid4()), 'task_id': tasks[0]['id'], 'reason': '图像缺边'}}
        staged = client.post(path, headers=external, json=own).raise_for_status().json()
        assert '图像缺边' in staged['proposal']['summary'] and 'url' not in staged['proposal']
        with db.connect() as connection:
            assert not db.objects(connection, 'exceptions')
        approval = f"/api/v1/assistant-sessions/{session_id}/proposals/{staged['proposal']['id']}"
        rejected = client.post(approval, headers=owner, json={'decision': 'reject'}).raise_for_status().json()
        assert rejected['status'] == 'rejected'
        with db.connect() as connection:
            assert not db.objects(connection, 'exceptions')
        own['arguments']['request_id'] = str(uuid4())
        staged = client.post(path, headers=external, json=own).raise_for_status().json()
        approval = f"/api/v1/assistant-sessions/{session_id}/proposals/{staged['proposal']['id']}"
        approved = client.post(approval, headers=owner, json={'decision': 'approve'}).raise_for_status().json()
        assert approved['status'] == 'approved' and approved['proposal']['url'] == '#/marking'
        with db.connect() as connection:
            report, = db.objects(connection, 'exceptions')
            assert report['task_id'] == tasks[0]['id'] and report['reason'] == '图像缺边'
