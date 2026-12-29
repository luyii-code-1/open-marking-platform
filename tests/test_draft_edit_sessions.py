from uuid import uuid4

from fastapi.testclient import TestClient

from server import db
from server.main import app
from test_compatible_ai_sessions import authorize_card, begin_card_authorization
from test_home_ai_sessions import _decide_device
from test_templates import setup


def make_group(connection, *, statistics=False):
    project = db.put(connection, 'projects', {'name': '考试', 'category': 'statistics' if statistics else 'exam'})
    subject = db.put(connection, 'subjects', {'project_id': project['id'], 'name': '数学'})
    return db.put(connection, 'groups', {'subject_id': subject['id'], 'name': '题卡组'})


def draft_for(group, **fields):
    return {'id': str(uuid4()), 'group_id': group['id'], 'name': '题卡', 'paper': 'A4', 'sides': 1,
            'candidate_length': 3, 'questions': [], **fields}


def save(client, path, admin, draft):
    return client.put(path + '/drafts/' + draft['id'], headers=admin, json={
        'value': draft, 'request_id': str(uuid4()), 'base_version': draft.get('draft_version', 0),
    }).raise_for_status().json()


def start_edit(client, path, admin, draft):
    session = client.post(path + '/compatible/ai-sessions/edit', headers=admin, json={
        'template_id': draft['id'], 'base_version': draft['draft_version'],
    }).raise_for_status().json()
    return session, '/api/v1/compatible-ai/' + session['id'] + '/draft', authorize_card(client, admin, session)


def change(client, url, headers, version, **changes):
    return client.put(url, headers=headers, json={'base_version': version, 'request_id': str(uuid4()), 'changes': changes})


def test_external_edit_follows_manual_versions_and_keeps_credentials_scoped(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin = setup(client)
        with db.connect() as connection:
            group = make_group(connection)
            another = make_group(connection)
        group_url = '/api/v1/groups/' + group['id']
        draft = save(client, group_url, admin, draft_for(group))
        source = client.post(group_url + '/paper-ai-sessions', headers=admin, json={
            'template_id': draft['id'], 'base_version': 1,
        }).raise_for_status().json()
        source_token = authorize_card(client, admin, source)
        assert client.get('/api/v1/compatible-ai/' + source['id'] + '/draft', headers=source_token).status_code == 404
        with db.connect() as connection:
            connection.execute('INSERT INTO scanned_groups(group_id) VALUES(?)', (group['id'],))
        edit_start = {'template_id': draft['id'], 'base_version': 1}
        assert client.post(group_url + '/compatible/ai-sessions/edit', json=edit_start).status_code == 401
        assert client.post('/api/v1/groups/' + another['id'] + '/compatible/ai-sessions/edit',
                           headers=admin, json=edit_start).status_code == 404
        session, url, token = start_edit(client, group_url, admin, draft)
        latest = group_url + '/compatible/ai-sessions'
        assert client.get(latest, headers=admin, params={'template_id': draft['id']}).json()['id'] == source['id']
        assert client.get(latest, headers=admin, params={'template_id': draft['id'], 'mode': 'edit'}).json()['id'] == session['id']
        manifest = client.get(url.removesuffix('/draft'), headers=token).raise_for_status().json()
        assert 'template' not in manifest
        assert {item['id'] for item in manifest['operations']} == {
            'status', 'draft', 'save_draft', 'reflow', 'answers', 'save_answers', 'progress',
        }
        assert client.get(url, headers=source_token).status_code == 401
        assert client.get('/api/v1/templates', headers=token).status_code == 401
        assert client.get('/api/v1/assistant/operations', headers=token).status_code == 401
        first = client.get(url, headers=token).raise_for_status().json()
        assert first['template_version'] == 1 and first['template']['id'] == draft['id']
        assert 'draft_signature' not in first['template']

        question = {'id': str(uuid4()), 'number': 1, 'type': 'single', 'options': 4, 'points': 2,
                    'answer': ['A'], 'regions': []}
        draft = save(client, group_url, admin, {**draft, 'name': '人工标题', 'questions': [question]})
        manual = client.get(url, headers=token).raise_for_status().json()
        assert manual['template_version'] == 2 and manual['template']['name'] == '人工标题'
        conflict = change(client, url, token, 1, name='迟到的 AI 编辑')
        assert conflict.status_code == 409 and conflict.json()['detail']['template_version'] == 2
        assert change(client, url, token, 2, status='published').status_code == 422
        assert change(client, url, token, 2, questions=[{**question, 'image_asset_id': str(uuid4())}]).status_code == 422

        body = {'request_id': str(uuid4()), 'base_version': 2, 'changes': {'subtitle': 'AI 添加说明'}}
        applied = client.put(url, headers=token, json=body).raise_for_status().json()
        assert applied['template_version'] == 3 and applied['template']['subtitle'] == 'AI 添加说明'
        assert applied['template']['questions'] == [question]
        assert client.put(url, headers=token, json=body).raise_for_status().json() == applied
        assert client.put(url, headers=token, json={**body, 'changes': {'subtitle': '重复编号'}}).status_code == 409
        current = client.get(latest, headers=admin, params={'template_id': draft['id'], 'mode': 'edit'}).json()
        assert current['status'] == 'applied' and current['template_version'] == 3
        assert current['template']['subtitle'] == 'AI 添加说明' and current['template']['questions'] == [question]

        answers = url.removesuffix('/draft') + '/answers'
        assert client.get(answers, headers=token).raise_for_status().json()['template_version'] == 3
        assert client.put(answers, headers=token, json={'request_id': str(uuid4()), 'base_version': 3,
                          'answers': [{'number': 1, 'answer': ['B']}], 'replace_existing': True}).is_success
        assert client.get(url, headers=token).raise_for_status().json()['template']['questions'][0]['answer'] == ['B']
        renewed_token = authorize_card(client, admin, session)
        assert client.get(url, headers=renewed_token).raise_for_status().json()['template_version'] == 4
        assert client.get(url, headers=token).status_code == 401
        stale_publish = client.post('/api/v1/templates/' + draft['id'] + '/publish',
                                    headers=admin, json={'draft_version': 3, 'replace_id': None})
        assert stale_publish.status_code == 409 and '草稿已更新' in stale_publish.json()['detail']
        with db.connect() as connection:
            current = db.get(connection, draft['id'], 'templates')
            db.put(connection, 'templates', {**current, 'status': 'published'})
        assert _decide_device(client, admin, begin_card_authorization(client, session)).status_code == 409
        assert client.get(url, headers=renewed_token).status_code == 409
        assert change(client, url, renewed_token, 4, name='AI 标题').status_code == 409
        assert client.delete(latest + '/' + session['id'], headers=admin).is_success
        assert client.get(url, headers=renewed_token).status_code == 401


def test_draft_edit_accepts_compatible_and_statistics_and_keeps_candidate_choice(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin = setup(client)
        with db.connect() as connection:
            groups = [make_group(connection), make_group(connection, statistics=True)]
        for group in groups:
            group_url = '/api/v1/groups/' + group['id']
            draft = save(client, group_url, admin, draft_for(group,
                external_sheet={'version': 1, 'mode': 'blank', 'pages': {}}, candidate_enabled=False))
            _, url, token = start_edit(client, group_url, admin, draft)
            updated = change(client, url, token, 1, name='修订版式').raise_for_status().json()['template']
            assert updated['external_sheet'] == draft['external_sheet'] and updated['name'] == '修订版式'
            assert change(client, url, token, 2, external_sheet=None).status_code == 422
            if updated.get('statistics_mode'):
                assert updated['candidate_enabled'] is False
                assert change(client, url, token, 2, candidate_enabled=True).status_code == 409
                assert client.get(url.removesuffix('/draft') + '/answers', headers=token).status_code == 404
