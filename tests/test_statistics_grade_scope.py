from uuid import uuid4

from fastapi.testclient import TestClient

from server import db
from server.main import app
from server.statistics_projects import confirm
from test_templates import setup


def test_statistics_creation_mode_controls_scanner_units(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        client.headers.update(setup(client))

        def create(kind, value):
            return client.post('/api/v1/' + kind, json=value).raise_for_status().json()

        first, second, other = [create('grades', {'name': name}) for name in ('高一', '高二', '高三')]
        project = create('projects', {'name': '统计收集', 'category': 'statistics'})
        subject = create('subjects', {'project_id': project['id'], 'name': '问卷'})
        selected = [first['id'], second['id']]
        request = {'subject_id': subject['id'], 'name': '统计题卡', 'grade_ids': selected}
        shared, = create('groups', {**request, 'statistics_grouping': 'shared'})['groups']
        split = create('groups', {**request, 'statistics_grouping': 'per_grade'})['groups']
        assert shared['grade_ids'] == selected
        assert [card['grade_ids'] for card in split] == [[first['id']], [second['id']]]
        cards = [shared, *split]
        assert len({card['id'] for card in cards}) == 3
        assert client.post('/api/v1/groups', json={**request, 'statistics_grouping': 'per_grade',
                           'grade_ids': [first['id'], str(uuid4())]}).status_code == 404
        with db.connect() as connection:
            assert {card['id'] for card in db.find(connection, 'groups', subject_id=subject['id'])} == {
                card['id'] for card in cards}
            for card in cards:
                template = db.put(connection, 'templates', {
                    'group_id': card['id'], 'name': card['name'], 'status': 'published', 'revision': 1,
                    'paper': 'A4', 'sides': 1, 'statistics_mode': True, 'candidate_enabled': False,
                    'questions': [],
                })
                db.put(connection, 'groups', {**card, 'template_id': template['id']})

        scanner = '/api/v1/scanner'
        scope = client.get(scanner + '/catalog').raise_for_status().json()
        catalog = [card for card in scope['groups'] if card['subject_id'] == subject['id']]
        assert len(catalog) == 3
        assert next(card for card in catalog if card['id'] == shared['id'])['grades'] == [
            {'id': first['id'], 'name': '高一'}, {'id': second['id'], 'name': '高二'}]
        package = client.get(scanner + '/projects/' + project['id'] + '/package',
                             params={'capability': 'statistics-sheet-1'}).raise_for_status().json()
        assert len(package['groups']) == 3
        selected_unit = next(unit for unit in package['groups'] if unit['id'] == shared['id'])
        assert selected_unit['template']['statistics_mode'] is True
        body = {'group_id': shared['id'], 'template_id': selected_unit['template']['id'], 'template_revision': 1,
                'config_sha256': selected_unit['config_sha256'], 'capture_mode': 'separate', 'back_order': 'same'}
        shared_batch = scanner + '/batches/' + str(uuid4())
        untagged = client.post(shared_batch, json=body).raise_for_status().json()
        assert untagged['group_id'] == shared['id'] and 'statistics_grade_id' not in untagged
        assert client.post(shared_batch, json=body).raise_for_status().json()['id'] == untagged['id']
        assert client.post(shared_batch, json={**body, 'statistics_grade_id': first['id']}).status_code == 409
        assert client.post(scanner + '/batches/' + str(uuid4()),
                           json={**body, 'statistics_grade_id': other['id']}).status_code == 422
        tagged = client.post(scanner + '/batches/' + str(uuid4()),
                             json={**body, 'statistics_grade_id': second['id']}).raise_for_status().json()
        assert tagged['group_id'] == shared['id'] and tagged['statistics_grade_id'] == second['id']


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


def test_anonymous_statistics_results_use_selected_batch_grade(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        client.headers.update(setup(client))

        def create(kind, value):
            return client.post('/api/v1/' + kind, json=value).raise_for_status().json()

        first, second = [create('grades', {'name': name})['id'] for name in ('高一', '高二')]
        project = create('projects', {'name': '匿名跨年级调查', 'category': 'statistics'})
        subject = create('subjects', {'project_id': project['id'], 'name': '问卷'})
        card = create('groups', {'subject_id': subject['id'], 'name': '共享题卡', 'grade_ids': [first, second]})
        question = str(uuid4())
        with db.connect() as connection:
            template = db.put(connection, 'templates', {
                'group_id': card['id'], 'name': '共享题卡', 'status': 'published', 'revision': 1,
                'sides': 1, 'paper': 'A4', 'statistics_mode': True, 'candidate_enabled': False,
                'questions': [{'id': question, 'number': 1, 'type': 'single', 'options': 2}],
            })
            db.put(connection, 'groups', {**card, 'template_id': template['id']})
            for selected_grade, choice in ((first, 'A'), (second, 'B'), (None, 'A')):
                metadata = {'statistics_grade_id': selected_grade} if selected_grade else {}
                batch = db.put(connection, 'scan-batches', {
                    'group_id': card['id'], 'template_id': template['id'], 'status': 'paired',
                    'grade_id': first, **metadata,
                })
                page = db.put(connection, 'pages', {'batch_id': batch['id'], 'side': 'front',
                    'status': 'recognized', 'selections': {question: [choice]}})
                confirm(connection, batch, template, [[page]], None)
                response, = db.find(connection, 'statistics-responses', batch_id=batch['id'])
                assert response.get('statistics_grade_id') == selected_grade
                if selected_grade == second:
                    response.pop('statistics_grade_id')
                    db.put(connection, 'statistics-responses', response)

        root = f"/api/v1/projects/{project['id']}/statistics"
        lookup = {'group_id': card['id']}
        combined = client.get(root + '/results', params=lookup).raise_for_status().json()
        assert combined['uses_candidate'] is False and combined['total'] == 3
        assert combined['rows'][0]['counts'] == {'A': 2, 'B': 1}
        assert {g['id'] for g in combined['grades']} == {first, second}
        assert sorted(r['grade_name'] for r in combined['records']) == ['', '高一', '高二']

        for grade, answer in ((first, 'A'), (second, 'B'), (f'{first},{second}', None)):
            scoped = client.get(root + '/results', params={**lookup, 'grade_ids': grade}).raise_for_status().json()
            total = 1 if answer else 2
            assert scoped['total'] == total and scoped['unfiltered_total'] == combined['total']
            overview = client.get(root + '/overview', params={'grade_ids': grade}).raise_for_status().json()
            assert overview['total_received'] == total and overview['cards'][0]['received'] == total
            if answer:
                assert scoped['rows'][0]['counts'][answer] == 1

        csv = client.get(root + '/export', params={**lookup, 'grade_ids': second,
                         'view': 'records', 'format': 'csv'}).raise_for_status().content.decode('utf-8-sig')
        assert '年级' in csv and '高二' in csv and '高一' not in csv
