import hashlib
import json
from uuid import uuid4

import cv2
import numpy as np
from fastapi.testclient import TestClient

from server import db, jobs
from server.main import app
from test_home_ai_sessions import CLIENT_ID, OAUTH_ROOT, _decide_device, _token


def begin_card_authorization(client, session):
    return client.post(OAUTH_ROOT + '/device-authorization', data={
        'client_id': CLIENT_ID, 'scope': 'answer-sheet:' + session.get('mode', 'compatible'),
        'resource_id': session['id'],
    }).raise_for_status().json()


def authorize_card(client, browser, session, *, label=None):
    assert 'token' not in session
    device = begin_card_authorization(client, session)
    decision = _decide_device(client, browser, device).raise_for_status().json()
    if label:
        assert decision['resource_label'] == label
    access = _token(client, device).raise_for_status().json()
    assert access['operations_url'] == '/api/v1/compatible-ai/' + session['id']
    return {'Authorization': 'Bearer ' + access['access_token']}


def norm_box(x, y, w, h):
    return {'x': x / 840 * 1000, 'y': y / 1188 * 1000,
            'width': w / 840 * 1000, 'height': h / 1188 * 1000}


def sample(page):
    image = np.full((1188, 840), 245, np.uint8)
    markers = [(40, 40), (788, 40), (788, 1136), (40, 1136)]
    for x, y in markers:
        cv2.rectangle(image, (x, y), (x + 11, y + 11), 15, -1)
    cv2.putText(image, 'FRONT 01' if page == 1 else 'BACK 02', (120, 90),
                cv2.FONT_HERSHEY_SIMPLEX, .9, 20, 2)
    layout = {
        'coord_unit': 'norm1000',
        'anchors': [norm_box(x - 4, y - 4, 20, 20) for x, y in markers] + [norm_box(113, 66, 150, 34)],
        'choices': [],
        'subjective': [{'number': 8, 'label': '8.', 'points': 8, 'regions': [norm_box(205, 590, 380, 175)]}],
    }
    if page == 1:
        layout['candidate'] = {'length': 3, 'direction': 'vertical', 'box': norm_box(120, 160, 95, 200)}
        layout['choices'] = [{'number': 1, 'type': 'single', 'points': 4,
                              'cells': [norm_box(120 + 38 * i, 460, 20, 14) for i in range(4)]}]
    return cv2.imencode('.jpg', image)[1].tobytes(), layout


def test_compatible_ai_session_applies_revises_and_revokes(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    monkeypatch.setattr(jobs, 'dispatch', lambda *_args, **_kwargs: None)
    with TestClient(app) as client:
        account = {'username': 'admin', 'password': 'administrator-password', 'name': '管理员'}
        assert client.post('/api/v1/auth/bootstrap', json=account).is_success
        login = client.post('/api/v1/auth/login', json=account)
        assert login.is_success
        admin = {'Authorization': 'Bearer ' + login.json()['token']}
        with db.connect() as connection:
            project = db.put(connection, 'projects', {'name': 'AI 制版验证', 'status': 'draft'})
            subject = db.put(connection, 'subjects', {'project_id': project['id'], 'name': '数学'})
            group = db.put(connection, 'groups', {'subject_id': subject['id'], 'name': '题卡组'})
            other = db.put(connection, 'groups', {'subject_id': subject['id'], 'name': '另一题卡组'})
        group_url = f"/api/v1/groups/{group['id']}"
        session_url = group_url + '/compatible/ai-sessions'
        draft_id, question_id = str(uuid4()), str(uuid4())
        draft_url = group_url + '/drafts/' + draft_id
        draft = {
            'id': draft_id, 'group_id': group['id'], 'name': '兼容题卡', 'paper': 'A4', 'sides': 2,
            'candidate_length': 3, 'external_sheet': {'version': 1, 'mode': 'blank', 'pages': {}},
            'questions': [{'id': question_id, 'type': 'single', 'number': 1, 'points': 2,
                           'options': 4, 'answer': ['A'], 'regions': []}],
        }
        saved = client.put(draft_url, json={'value': draft, 'base_version': 0, 'request_id': str(uuid4())},
                           headers=admin)
        assert saved.is_success

        images, layouts = zip(*(sample(page) for page in (1, 2)))
        layouts[0]['choices'].append({'number': 3, 'type': 'multiple', 'points': 3,
                                      'cells': [norm_box(120 + 38 * i, 505, 20, 14) for i in range(4)]})
        ready = client.post(session_url,
                            data={'template_id': draft_id, 'base_version': saved.json()['draft_version'],
                                  'targets': json.dumps([1, 2])},
                            files=[('files', (f'sample-{i}.jpg', data, 'image/jpeg'))
                                   for i, data in enumerate(images, start=1)], headers=admin)
        assert ready.is_success, ready.text[:250] if not ready.is_success else ''
        state = ready.json()
        assert state['major_subjective_units'] is True
        assert state['authorization_expires_at'] is None
        external = authorize_card(client, admin, state, label='AI 制版验证 / 数学 / 题卡组 / 兼容题卡')
        ext_url = '/api/v1/compatible-ai/' + state['id']
        authorize_url = session_url + '/' + state['id'] + '/authorization'
        answers_url = ext_url + '/answers'
        assert client.get(ext_url, headers=admin).status_code in (401, 403, 404)
        assert client.get('/api/v1/templates', headers=external).status_code == 401
        other_status = client.get(f"/api/v1/groups/{other['id']}/compatible/ai-sessions",
                                  params={'template_id': draft_id}, headers=admin)
        assert other_status.status_code == 404 or (other_status.is_success and other_status.json() is None)
        public = client.get(ext_url, headers=external)
        assert public.is_success and 'template' not in public.json() and 'token' not in public.json()
        assert public.json()['scope'] == 'answer-sheet:compatible'
        assert {'calibrate', 'save_layout', 'finish', 'save_answers'} <= {
            item['id'] for item in public.json()['operations']
        }
        assert public.headers['cache-control'] == 'private, no-store'
        assert client.get(ext_url + '/samples/' + str(uuid4()), headers=external).status_code == 404
        old_credential = 'omp_ai_' + 'a' * 43
        with db.connect() as connection:
            record = db.get(connection, state['id'], 'compatible-ai-sessions')
            assert 'token_hash' not in record
            db.put(connection, 'compatible-ai-sessions', {
                **record, 'token_hash': hashlib.sha256(old_credential.encode()).hexdigest(),
                'expires_at': record['retention_until'],
            })
        assert client.get(ext_url, headers={'Authorization': 'Bearer ' + old_credential}).status_code == 401
        approval = begin_card_authorization(client, state)
        _decide_device(client, admin, approval).raise_for_status()
        revoked = client.delete(authorize_url, headers=admin).raise_for_status().json()
        assert revoked['id'] == state['id'] and revoked['status'] == 'awaiting_corners'
        assert revoked['authorization_expires_at'] is None
        assert _token(client, approval).json()['error'] == 'access_denied'
        assert client.get(ext_url, headers=external).status_code == 401
        external = authorize_card(client, admin, state)
        browser_status = client.get(session_url, params={'template_id': draft_id}, headers=admin).raise_for_status().json()
        assert browser_status['id'] == state['id'] and browser_status['authorization_expires_at'] > 0

        for sample_info in public.json()['samples']:
            url = ext_url + '/samples/' + str(sample_info['id'])
            raw = client.get(url, headers=external)
            assert raw.is_success and raw.headers['content-type'].startswith('image/')
            corners = [[0, 0], [1000, 0], [1000, 1000], [0, 1000]]
            calibrated = client.put(url + '/corners', json={'corners': corners, 'rotation': 0}, headers=external)
            assert calibrated.is_success, calibrated.text[:250] if not calibrated.is_success else ''
        manifest = client.get(ext_url, headers=external).json()
        image_revisions = {item['page']: item['image_revision'] for item in manifest['pages']}
        for page, layout in enumerate(layouts, start=1):
            url = ext_url + f'/pages/{page}'
            assert client.get(url, headers=external).is_success
            assert client.put(url + '/layout', json=layout, headers=external).status_code == 422
            response = client.put(url + '/layout', json={**layout, 'image_revision': 0}, headers=external)
            assert response.status_code == 409
            nested = {**layout, 'image_revision': image_revisions[page],
                      'subjective': [{**layout['subjective'][0], 'label': '8（1）'}]}
            assert client.put(url + '/layout', json=nested, headers=external).status_code == 422
            submitted = client.put(url + '/layout', json={**layout, 'image_revision': image_revisions[page]},
                                   headers=external)
            assert submitted.is_success, submitted.text[:250] if not submitted.is_success else ''

        request_id = str(uuid4())
        finished = client.post(ext_url + '/finish', json={'request_id': request_id}, headers=external)
        assert finished.is_success, finished.text[:250] if not finished.is_success else ''
        assert 'template' not in finished.json()
        status = client.get(session_url, params={'template_id': draft_id}, headers=admin).json()
        assert status['status'] == 'applied'
        first = status['template']
        assert first['id'] == draft_id and first['status'] == 'draft'
        objective, added, written = sorted(first['questions'], key=lambda q: q['number'])
        assert (objective['id'], objective['points'], objective['answer']) == (question_id, 2, ['A'])
        assert written['points'] == 8 and [r['page'] for r in written['regions']] == [1, 2]
        assert set(first['background_assets']) == {'1', '2'}
        repeated = client.post(ext_url + '/finish', json={'request_id': request_id}, headers=external)
        assert repeated.is_success and repeated.json()['template_version'] == first['draft_version']
        entry = {'request_id': str(uuid4()), 'base_version': first['draft_version'],
                 'answers': [{'number': 3, 'answer': ['B', 'D']}]}
        filled = client.put(answers_url, json=entry, headers=external).raise_for_status().json()
        assert filled['answered_count'] == 2 and filled['missing_numbers'] == []
        with_answers = client.get(session_url, params={'template_id': draft_id}, headers=admin).json()['template']
        assert with_answers['questions'] == [objective, {**added, 'answer': ['B', 'D']}, written]

        renewed = authorize_card(client, admin, state)
        assert client.get(ext_url, headers=external).status_code == 401
        external = renewed
        omitted = {**layouts[0], 'image_revision': image_revisions[1], 'choices': layouts[0]['choices'][:1]}
        assert client.put(ext_url + '/pages/1/layout', json=omitted, headers=external).is_success
        incomplete = client.post(ext_url + '/finish', json={'request_id': str(uuid4())}, headers=external)
        assert incomplete.status_code == 422 and '第 3 题' in incomplete.text
        for page, layout in enumerate(layouts, start=1):
            revised = {**layout, 'image_revision': image_revisions[page],
                       'subjective': [{**layout['subjective'][0], 'points': 12}]}
            assert client.put(ext_url + f'/pages/{page}/layout', json=revised, headers=external).is_success
        assert client.post(ext_url + '/finish', json={'request_id': str(uuid4())}, headers=external).is_success
        current = client.get(session_url, params={'template_id': draft_id}, headers=admin).json()['template']
        assert current['draft_version'] > filled['template_version']
        assert current['background_assets'] == first['background_assets']
        assert next(q for q in current['questions'] if q['number'] == 3)['answer'] == ['B', 'D']
        revised = next(q for q in current['questions'] if q['number'] == 8)
        assert (revised['id'], revised['points']) == (written['id'], 12)

        saved = client.put(draft_url, json={'value': {**current, 'name': '人工编辑'},
                                          'base_version': current['draft_version'], 'request_id': str(uuid4())},
                           headers=admin)
        assert saved.is_success
        conflict = client.put(ext_url + '/pages/1/layout',
                              json={**layouts[0], 'image_revision': image_revisions[1]}, headers=external)
        assert conflict.status_code == 409
        assert client.delete(session_url + '/' + state['id'], headers=admin).is_success
        assert client.get(answers_url, headers=external).status_code == 401
        assert client.get(ext_url + '/pages/1', headers=external).status_code in (401, 403, 404, 410)
