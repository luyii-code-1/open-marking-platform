from uuid import uuid4

from fastapi.testclient import TestClient

from server import db
from server.main import app
from test_templates import setup


def test_statistics_grade_scope_reuses_one_card_and_filters_named_results(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        client.headers.update(setup(client))

        def create(kind, value):
            response = client.post('/api/v1/' + kind, json=value)
            assert response.is_success, response.text
            return response.json()

        first, second, third = [create('grades', {'name': name})['id'] for name in ('高一', '高二', '高三')]
        project = create('projects', {'name': '跨年级调查', 'category': 'statistics'})
        subject = create('subjects', {'project_id': project['id'], 'name': '问卷'})
        card = create('groups', {'subject_id': subject['id'], 'name': '共享题卡', 'grade_ids': [first, second]})
        assert card['grade_id'] == first and card['grade_ids'] == [first, second]
        path = f"/api/v1/groups/{card['id']}"
        assert client.put(path + '/grade', json={'grade_ids': [first, third]}).is_success
        assert client.put(path + '/grade', json={'grade_ids': [first, second]}).is_success
        grade_selection = {'ids': [second], 'mode': 'unlink'}
        preview = client.post('/api/v1/records/grades/delete-preview', json=grade_selection).json()
        assert preview['force_allowed'] is False
        assert client.post('/api/v1/records/grades/delete', json={**grade_selection,
                           'cascade': True, 'force': True}).status_code == 409
        with db.connect() as connection:
            students = []
            for index, grade in enumerate((first, second, third), 1):
                cls = db.put(connection, 'classes', {'name': '一班', 'grade_id': grade})
                students.append(db.put(connection, 'students', {
                    'name': '学生' + str(index), 'candidate_number': str(100 + index), 'class_id': cls['id'],
                }))
        assert client.put(path + '/roster', json={'mode': 'grade'}).json()['expected_students'] == 2
        assert {row['id'] for row in client.get(path + '/roster').json()['students']} == {s['id'] for s in students[:2]}

        question = str(uuid4())
        with db.connect() as connection:
            template = db.put(connection, 'templates', {'group_id': card['id'], 'name': '共享题卡',
                'status': 'published', 'revision': 1, 'sides': 1, 'paper': 'A4', 'statistics_mode': True,
                'questions': [{'id': question, 'number': 1, 'type': 'single', 'options': 2}]})
            db.put(connection, 'groups', {**db.get(connection, card['id'], 'groups'), 'template_id': template['id']})
            for student, choice in zip(students[:2], ('A', 'B')):
                db.put(connection, 'submissions', {'group_id': card['id'], 'template_id': template['id'],
                    'student_id': student['id'], 'candidate_number': student['candidate_number'],
                    'status': 'ready', 'answer_source': 'data_import', 'objective_overrides': {question: [choice]}})

        root = f"/api/v1/projects/{project['id']}/statistics"
        scoped = client.get(root + '/overview', params={'grade_ids': f'{first},{second}'}).json()
        assert scoped['card_count'] == 1 and scoped['total_received'] == 2
        assert scoped['cards'][0]['grade_ids'] == [first, second]
        assert client.get(root + '/overview', params={'grade_id': third}).json()['card_count'] == 0
        lookup = {'group_id': card['id'], 'grade_ids': second}
        results = client.get(root + '/results', params=lookup).json()
        assert results['total'] == 1 and results['rows'][0]['counts'] == {'A': 0, 'B': 1}
        records = client.get(root + '/export', params={**lookup, 'view': 'records', 'format': 'csv'})
        assert records.is_success
        exported = records.content.decode('utf-8-sig')
        assert '学生2' in exported and '学生1' not in exported
