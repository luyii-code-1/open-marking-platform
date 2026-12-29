from uuid import uuid4

from fastapi.testclient import TestClient

from server import db
from server.main import app
from test_home_ai_proposals import open_assistant
from test_home_ai_sessions import _begin_device, _decide_device
from test_templates import setup


def test_home_ai_queries_are_scoped_and_do_not_prepare_allocations(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin = setup(client)
        regular_teacher = {'username': 'home-ai-teacher', 'password': 'teacher-password', 'name': '普通教师', 'role': 'teacher'}
        client.post('/api/v1/users', headers=admin, json=regular_teacher).raise_for_status()
        teacher_token = client.post('/api/v1/auth/login', json=regular_teacher).raise_for_status().json()['token']
        teacher_headers = {'Authorization': 'Bearer ' + teacher_token}
        assert _decide_device(client, teacher_headers, _begin_device(client, 'teaching')).status_code == 403
        assert _decide_device(client, teacher_headers, _begin_device(client, 'management')).status_code == 403
        reviewer_account = {'username': 'home-ai-reviewer', 'password': 'reviewer-password', 'name': '阅卷管理员', 'role': 'admin'}
        reviewer = client.post('/api/v1/users', headers=admin, json=reviewer_account).raise_for_status().json()
        reviewer_token = client.post('/api/v1/auth/login', json=reviewer_account).raise_for_status().json()['token']
        with db.connect() as connection:
            own, other = [db.put(connection, 'projects', {'name': name, 'category': 'exam'})
                          for name in ('本人考试', '无关考试')]
            subject = db.put(connection, 'subjects', {'name': '数学', 'project_id': own['id']})
            unit = db.put(connection, 'groups', {'name': '第一扫描单位', 'subject_id': subject['id']})
            question = {'id': str(uuid4()), 'number': 16, 'type': 'subjective', 'points': 12}
            template = db.put(connection, 'templates', {'name': '数学题卡', 'group_id': unit['id'], 'questions': [question]})
            db.put(connection, 'groups', {**unit, 'template_id': template['id']})
            db.put(connection, 'assignments', {'template_id': template['id'], 'question_id': question['id'],
                   'user_ids': [reviewer['id']]})
            task, not_mine = [db.put(connection, 'tasks', {'template_id': template['id'], 'question_id': question['id'],
                             'user_id': identifier, 'status': 'claimed'}) for identifier in (reviewer['id'], str(uuid4()))]

        _, management, manager_ai = open_assistant(client, admin, 'management')
        _, teaching, teacher_ai = open_assistant(client, {'Authorization': 'Bearer ' + reviewer_token}, 'teaching')

        def read(path, headers, action, **arguments):
            return client.post(path, headers=headers, json={'action': action, 'arguments': arguments})

        teacher_projects = read(teaching, teacher_ai, 'list_exams').raise_for_status().json()['data']
        assert [item['id'] for item in teacher_projects['items']] == [own['id']]
        manager_projects = read(management, manager_ai, 'list_exams').raise_for_status().json()['data']
        assert {item['id'] for item in manager_projects['items']} == {own['id'], other['id']}
        assert read(teaching, teacher_ai, 'exam_overview', project_id=other['id']).status_code == 403
        assert read(teaching, teacher_ai, 'review_progress', project_id=other['id']).raise_for_status().json()['data']['items'] == []
        scope = read(management, manager_ai, 'exam_overview', project_id=own['id']).raise_for_status().json()['data']
        assert scope['units'][0]['id'] == unit['id'] and scope['units'][0]['published']
        scan = read(management, manager_ai, 'scan_progress', group_id=unit['id']).raise_for_status().json()['data']
        assert scan['scan']['received'] == 0 and scan['link'].endswith(f"/{unit['id']}/scans")
        assert read(management, manager_ai, 'list_exams', limit='2').status_code == 422
        bad_key = read(management, manager_ai, 'list_exams', **{manager_ai['Authorization']: ''})
        assert bad_key.status_code == 422 and manager_ai['Authorization'] not in bad_key.text
        progress = read(teaching, teacher_ai, 'review_progress', project_id=own['id']).raise_for_status().json()['data']['items']
        assert len(progress) == 1 and progress[0]['question_id'] == question['id'] and progress[0]['allocation_pending']
        tasks = read(teaching, teacher_ai, 'list_review_tasks').raise_for_status().json()['data']['items']
        assert [item['id'] for item in tasks] == [task['id']] and tasks[0]['id'] != not_mine['id']
        with db.connect() as connection:
            assert connection.execute('SELECT COUNT(*) FROM review_allocations').fetchone()[0] == 0
