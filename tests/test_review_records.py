import time
from uuid import uuid4

from fastapi.testclient import TestClient

from server import db
from server.main import app
from tests.test_archive_release import seed


def account(client, admin, role):
    credentials = {'username': role, 'name': role, 'password': 'isolated-test-password', 'role': role}
    user = client.post('/api/v1/users', headers=admin, json=credentials).raise_for_status().json()
    token = client.post('/api/v1/auth/login', json=credentials).raise_for_status().json()['token']
    return user, {'Authorization': 'Bearer ' + token}


def test_admin_review_batches_preserve_round_scores_and_audit(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin, _, _, first, template, _, _ = seed(client, tmp_path)
        teacher, grader = account(client, admin, 'teacher')
        manager, manager_headers = account(client, admin, 'manager')
        template_id = template['id']
        question = template['questions'][0]
        submission_id = first['submission_id']
        with db.connect() as conn:
            group = db.get(conn, template['group_id'])
            db.put(conn, 'groups', {**group, 'frozen': False})
            question.update(review_mode='double', threshold=2)
            db.put(conn, 'templates', template)
            first = db.put(conn, 'tasks', {**first, 'user_id': teacher['id'], 'review_round': 1})
            second = db.put(conn, 'tasks', {**first, 'id': str(uuid4()), 'user_id': manager['id'], 'review_round': 2,
                                               'score_cents': 700, 'created_at': time.time() + 1})
            db.put(conn, 'assignments', {'template_id': template_id, 'question_id': question['id'],
                                         'user_ids': [teacher['id'], manager['id']]})

        base = f'/api/v1/templates/{template_id}/review-records'
        teacher_score = f'/api/v1/tasks/{first["id"]}/score'
        assert client.get(base).status_code == 401
        assert client.get(base, headers=manager_headers).status_code == 200
        assert client.get(base, headers=grader).status_code == 403
        assert client.get(base + '/' + first['id'] + '/history', headers=grader).status_code == 403

        def score(value):
            return client.post(teacher_score, headers=grader, json={'score': value, 'idempotency_key': str(uuid4())}).raise_for_status().json()

        assert score(5)['final_score'] == 6
        listing = client.get(base, headers=admin, params={'round': 1, 'q': '001'}).raise_for_status().json()
        assert listing['total'] == 1 and listing['items'][0]['score'] == 5 and listing['items'][0]['final_score'] == 6
        history_url = base + '/' + first['id'] + '/history'
        source = client.get(history_url, headers=admin).raise_for_status().json()['items'][0]
        assert client.get(history_url, headers=manager_headers).status_code == 200
        change = {'action': 'change', 'reason': '复核两份评分',
                  'items': [{'task_id': first['id'], 'score': 9}, {'task_id': second['id'], 'score': 9}]}

        def preview(payload):
            result = client.post(base + '/preview', headers=admin, json=payload).raise_for_status().json()
            return result['items'], {**payload, 'operation_id': result['operation_id'], 'preview_token': result['preview_token']}

        proposed, apply = preview(change)
        assert [row['final_after'] for row in proposed] == [9, 9]
        for headers in (manager_headers, grader):
            assert client.post(base + '/preview', headers=headers, json=change).status_code == 403
            assert client.post(base + '/apply', headers=headers, json=apply).status_code == 403
            for action in ('force', 'restore', 'reset_round', 'reset_answer', 'regrade'):
                body = {'action': action, 'items': [{'task_id': first['id']}]}
                assert client.post(base + '/preview', headers=headers, json=body).status_code == 403
        score(6)
        assert client.post(base + '/apply', headers=admin, json=apply).status_code == 409
        _, apply = preview(change)
        applied = client.post(base + '/apply', headers=admin, json=apply).raise_for_status().json()
        assert applied['affected'] == 2
        assert client.post(base + '/apply', headers=admin, json=apply).raise_for_status().json() == applied

        restore = {'action': 'restore', 'reason': '恢复原阅卷评分', 'items': [{'task_id': first['id'], 'history_id': source['id']}]}
        proposed, apply = preview(restore)
        assert proposed[0]['score_after'] == 5 and proposed[0]['final_after'] is None
        client.post(base + '/apply', headers=admin, json=apply).raise_for_status()

        regrade = {'action': 'regrade', 'reason': '原教师重新评阅', 'items': [{'task_id': first['id']}]}
        _, apply = preview(regrade)
        client.post(base + '/apply', headers=admin, json=apply).raise_for_status()
        with db.connect() as conn:
            assert conn.execute('SELECT user_id FROM regrade_queue WHERE task_id=?', (first['id'],)).fetchone()[0] == teacher['id']
            assert db.get(conn, first['id'])['score_revision'] == 4
            assert conn.execute('SELECT final_cents FROM review_results WHERE submission_id=?', (submission_id,)).fetchone()[0] is None
            db.put(conn, 'groups', {**db.get(conn, template['group_id']), 'frozen': True})
        history = client.get(history_url, headers=admin).raise_for_status().json()['items']
        assert [(row['action'], row['score']) for row in history[:3]] == [('regrade', 5), ('restore', 5), ('change', 9)]
        audits = client.get('/api/v1/system/audit', headers=admin, params={'review': True, 'object_id': first['id']}).raise_for_status().json()['items']
        assert [(row['action'], row['body']['review_event']['reason']) for row in audits[:2]] == [
            ('review.regrade', regrade['reason']), ('review.restore', restore['reason'])]
        assert client.post(base + '/preview', headers=admin, json=change).status_code == 409
        assert client.get(base, headers=admin).raise_for_status().json()['frozen'] is True
