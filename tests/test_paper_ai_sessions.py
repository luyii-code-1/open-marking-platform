from uuid import uuid4

from fastapi.testclient import TestClient

from server import db, paper
from server.main import app
from test_templates import setup


def test_original_paper_session_generates_printable_draft_and_revises(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin = setup(client)
        with db.connect() as connection:
            project = db.put(connection, 'projects', {'name': '普通考试'})
            subject = db.put(connection, 'subjects', {'project_id': project['id'], 'name': '语文'})
            group = db.put(connection, 'groups', {'subject_id': subject['id'], 'name': '题卡组'})
        group_path = f"/api/v1/groups/{group['id']}"
        start = group_path + '/paper-ai-sessions'
        status = group_path + '/compatible/ai-sessions'
        draft_id = str(uuid4())
        draft_path = group_path + '/drafts/' + draft_id
        draft = {'id': draft_id, 'group_id': group['id'], 'name': '题卡', 'paper': 'A4', 'sides': 2,
                 'candidate_length': 9, 'questions': []}
        created = client.put(draft_path, headers=admin,
                             json={'value': draft, 'request_id': str(uuid4()), 'base_version': 0})
        assert created.is_success, created.text
        start_payload = {'template_id': draft_id, 'base_version': created.json()['draft_version']}
        assert client.post(start, json=start_payload).status_code == 401
        prepared = client.post(start, json=start_payload, headers=admin)
        assert prepared.is_success, prepared.text[:250] if not prepared.is_success else ''
        session = prepared.json()
        assert session['mode'] == 'paper' and session['status'] == 'awaiting_paper'
        external = {'Authorization': 'Bearer ' + session['token']}
        external_path = '/api/v1/compatible-ai/' + session['id']
        proposal_path = external_path + '/paper'
        assert client.get(proposal_path).status_code == 401
        assert client.get(proposal_path, headers=external).json() is None
        assert client.get('/api/v1/templates', headers=external).status_code == 401
        assert not client.get(external_path + '/pages/1', headers=external).is_success

        proposal = {
            'request_id': str(uuid4()),
            'questions': [
                {'number': 1, 'type': 'single', 'points': 3, 'options': 4},
                {'number': 2, 'type': 'multiple', 'points': 4, 'options': 5},
                {'number': 5, 'type': 'subjective', 'points': None, 'writing': 'blank', 'lines': 3},
                {'number': 7, 'type': 'subjective', 'points': 14, 'writing': 'lines', 'lines': 8},
            ],
        }
        duplicate = {**proposal, 'questions': [proposal['questions'][0]] * 2}
        assert client.put(proposal_path, json=duplicate, headers=external).status_code == 422
        finished = client.put(proposal_path, headers=external, json=proposal)
        assert finished.is_success, finished.text
        result = finished.json()
        assert result['status'] == 'applied' and 'template' not in result
        assert (client.put(proposal_path, headers=external, json=proposal).json()['template_version']
                == result['template_version'])
        state = client.get(status, headers=admin, params={'template_id': draft_id}).json()
        assert '分值' in state['message']
        first = state['template']
        assert first['status'] == 'draft' and first['id'] == draft_id and 'external_sheet' not in first
        assert [q['number'] for q in first['questions']] == [1, 2, 5, 7]
        assert [(q['options'], q['answer']) for q in first['questions'][:2]] == [(4, []), (5, [])]
        short, long = first['questions'][2:]
        assert short['points'] > 0 and long['points'] == 14
        assert sum(r['height'] for r in long['regions']) > sum(r['height'] for r in short['regions'])
        printable = client.get(f'/api/v1/templates/{draft_id}/pdf', headers=admin)
        assert printable.is_success and printable.content.startswith(b'%PDF')
        preview = client.post('/api/v1/templates/preview?page=1', headers=admin, json=first)
        assert preview.is_success and preview.headers['content-type'].startswith('image/'), preview.status_code

        existing = client.get(proposal_path, headers=external).json()
        assert 'request_id' not in existing
        existing['questions'][-1]['points'] = 16
        revision = {**existing, 'request_id': str(uuid4())}
        changed = client.put(proposal_path, headers=external, json=revision)
        assert changed.is_success, changed.text
        assert changed.json()['revision'] > result['revision']
        current = client.get(status, headers=admin, params={'template_id': draft_id}).json()['template']
        assert current['questions'][-1]['id'] == long['id'] and current['questions'][-1]['points'] == 16
        human = client.put(draft_path, headers=admin, json={'value': {**current, 'name': '人工核对'},
            'request_id': str(uuid4()), 'base_version': current['draft_version']})
        assert human.is_success
        assert client.put(proposal_path, headers=external,
                          json={**revision, 'request_id': str(uuid4())}).status_code == 409


def test_statistics_ai_generates_native_and_compatible_questionnaires(tmp_path, monkeypatch):
    from test_compatible_ai_sessions import norm_box, sample

    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin = setup(client)
        project = client.post('/api/v1/projects', headers=admin,
                              json={'name': '调查', 'category': 'statistics'}).json()
        with db.connect() as connection:
            subject = db.put(connection, 'subjects', {'project_id': project['id'], 'name': '调查'})
            group = db.put(connection, 'groups', {'subject_id': subject['id'], 'name': '统计题卡'})
        base = f"/api/v1/groups/{group['id']}"
        for compatible in (False, True):
            template_id = str(uuid4())
            draft = {'id': template_id, 'group_id': group['id'], 'name': '问卷', 'paper': 'A4', 'sides': 1,
                     'candidate_length': 9, 'candidate_enabled': False, 'questions': []}
            if compatible:
                draft['external_sheet'] = {'version': 1, 'mode': 'blank', 'pages': {}}
            saved = client.put(f'{base}/drafts/{template_id}', headers=admin,
                               json={'value': draft, 'request_id': str(uuid4()), 'base_version': 0})
            assert saved.is_success, saved.text
            version = saved.json()['draft_version']
            if compatible:
                image, front = sample(1)
                created = client.post(f'{base}/compatible/ai-sessions', headers=admin,
                    data={'template_id': template_id, 'base_version': str(version), 'targets': '[1]'},
                    files=[('files', ('sample.jpg', image, 'image/jpeg'))])
            else:
                created = client.post(f'{base}/paper-ai-sessions', headers=admin,
                                      json={'template_id': template_id, 'base_version': version})
            assert created.is_success, created.text[:250] if not created.is_success else ''
            session = created.json()
            assert session['statistics'] is True and session['candidate_enabled'] is False
            token = {'Authorization': 'Bearer ' + session['token']}
            public = '/api/v1/compatible-ai/' + session['id']
            if compatible:
                source = public + '/samples/' + session['samples'][0]['id']
                corrected = client.put(source + '/corners', headers=token,
                    json={'corners': [[0, 0], [1000, 0], [1000, 1000], [0, 1000]], 'rotation': 0})
                assert corrected.is_success, corrected.text
                image_revision = corrected.json()['pages'][0]['image_revision']
                imported = client.put(public + '/pages/1/layout', headers=token,
                    json={'coord_unit': 'norm1000', 'image_revision': image_revision, 'anchors': front['anchors'],
                          'choices': [{'number': 1, 'type': 'multiple',
                                       'cells': [norm_box(110 + 30 * i, 330, 15, 12) for i in range(10)]}]})
                assert imported.is_success, imported.text
                final = client.post(public + '/finish', headers=token, json={'request_id': str(uuid4())})
            else:
                final = client.put(public + '/paper', headers=token,
                    json={'request_id': str(uuid4()), 'questions': [{'number': 1, 'type': 'multiple', 'options': 10}]})
            assert final.is_success, final.text
            result = client.get(f'{base}/compatible/ai-sessions', headers=admin,
                                params={'template_id': template_id}).json()['template']
            assert result['statistics_mode'] and result['candidate_enabled'] is False
            question, = result['questions']
            assert (question['type'], question['options'], question['answer'], question['points']) == ('multiple', 10, [], 0)
            assert paper.pdf(result).startswith(b'%PDF')
