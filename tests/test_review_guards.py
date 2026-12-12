"""Regression coverage for regrade delivery, arbitration and administrative writes."""
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from server import db
from server.main import app
from tests.test_allocation import seed, setup


@pytest.fixture
def exam(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin, teachers = setup(client)
        yield client, admin, teachers


def claim(client, scope, auth):
    return client.post('/api/v1/tasks/claim', headers=auth, json=scope).raise_for_status().json()


def operation(task, score):
    return {'score': score, 'offline_protocol': 1, 'base_score_revision': task.get('score_revision', 0),
            'idempotency_key': str(uuid4())}


def preview(client, admin, base, action, task, score=None):
    item = {'task_id': task['id']}
    if score is not None:
        item['score'] = score
    if action == 'force':
        item['answer_slice_id'] = task.get('answer_slice_id')
    body = {'action': action, 'reason': '核查作答', 'items': [item]}
    result = client.post(base + '/preview', headers=admin, json=body).raise_for_status().json()
    return result['items'][0], {**body, 'operation_id': result['operation_id'], 'preview_token': result['preview_token']}


def test_regrade_requires_its_own_claim_and_preserves_old_receipt(exam):
    client, admin, teachers = exam
    teacher, auth = teachers[0]
    scope = seed(1)
    client.post('/api/v1/assignments', headers=admin, json={**scope, 'user_ids': [teacher]}).raise_for_status()
    task = claim(client, scope, auth)
    url = f"/api/v1/tasks/{task['id']}"
    base = f"/api/v1/templates/{scope['template_id']}/review-records"
    accepted = operation(task, 4)
    marked = client.post(url + '/score', headers=auth, json=accepted).raise_for_status().json()
    delayed = operation(marked, 7)
    _, request = preview(client, admin, base, 'regrade', marked)
    client.post(base + '/apply', headers=admin, json=request).raise_for_status()
    assert client.post(url + '/score', headers=auth, json=delayed).status_code == 409
    retry = client.post(url + '/score', headers=auth, json=accepted).raise_for_status().json()
    assert retry['accepted_operation'] == {'id': accepted['idempotency_key'], 'score': 4}
    first = claim(client, scope, auth)
    assert first['regrading'] and first['score_revision'] > marked['score_revision']
    assert claim(client, scope, auth)['score_revision'] == first['score_revision']
    assert client.post(url + '/score', headers=auth, json=delayed).status_code == 409
    assert client.post(url + '/score', headers=auth, json={'idempotency_key': str(uuid4()), 'score': 7}).status_code == 409
    client.post(url + '/skip', headers=auth).raise_for_status()
    skipped = operation(first, 8)
    assert client.post(url + '/score', headers=auth, json=skipped).status_code == 409
    second = claim(client, scope, auth)
    assert second['score_revision'] > first['score_revision']
    client.post(url + '/regrade-from', headers=auth, json={'reason': '重新核查'}).raise_for_status()
    assert client.post(url + '/score', headers=auth, json=operation(second, 8)).status_code == 409
    with db.connect() as conn:
        assert conn.execute('SELECT COUNT(*) FROM regrade_queue').fetchone()[0] == 1
        assert conn.execute('SELECT final_cents FROM review_results').fetchone()[0] == 400
        assert conn.execute('SELECT COUNT(*) FROM scores').fetchone()[0] == 1
    fresh = claim(client, scope, auth)
    assert fresh['score_revision'] > second['score_revision']
    scored = client.post(url + '/score', headers=auth, json=operation(fresh, 9)).raise_for_status().json()
    assert scored['final_score'] == 9
    with db.connect() as conn:
        assert conn.execute('SELECT COUNT(*) FROM regrade_queue').fetchone()[0] == 0
        assert conn.execute('SELECT COUNT(*) FROM scores').fetchone()[0] == 2


def test_withdrawn_arbiter_cannot_replace_reset_ordinary_round(exam):
    client, admin, teachers = exam
    scope = seed(1, 'double')
    base = f"/api/v1/templates/{scope['template_id']}/review-records"
    assignment = {**scope, 'user_ids': [t[0] for t in teachers[:2]],
                  'arbitrator_ids': [teachers[2][0]], 'arbitration_mode': 'fixed'}
    client.post('/api/v1/assignments', headers=admin, json=assignment).raise_for_status()

    def score(index, task, value):
        return client.post(f"/api/v1/tasks/{task['id']}/score", headers=teachers[index][1], json=operation(task, value))

    # The second reviewer claimed first. A quota rebuild must retain that seat.
    second = claim(client, scope, teachers[1][1])
    assert second['review_round'] == 2
    client.post('/api/v1/assignments', headers=admin, json={**assignment, 'weights': {teachers[0][0]: 1}}).raise_for_status()
    first = claim(client, scope, teachers[0][1])
    assert first['review_round'] == 1
    first = score(0, first, 8).raise_for_status().json()
    score(1, second, 4).raise_for_status()
    judge = claim(client, scope, teachers[2][1])
    assert judge['review_round'] == 3
    assert score(0, first, 4).raise_for_status().json()['final_score'] == 4
    _, reset = preview(client, admin, base, 'reset_round', first)
    client.post(base + '/apply', headers=admin, json=reset).raise_for_status()
    assert score(2, judge, 4).status_code == 409
    with db.connect() as conn:
        assert db.get(conn, judge['id'])['status'] == 'invalidated'
        assert conn.execute('SELECT final_cents FROM review_results').fetchone()[0] is None
    replacement = claim(client, scope, teachers[0][1])
    assert replacement['review_round'] == 1 and replacement['id'] != first['id']
    assert score(0, replacement, 6).raise_for_status().json()['final_score'] == 5


def test_equal_value_override_invalidates_changed_score_preview(exam):
    client, admin, teachers = exam
    teacher, auth = teachers[0]
    scope = seed(1)
    client.post('/api/v1/assignments', headers=admin, json={**scope, 'user_ids': [teacher]}).raise_for_status()
    task = claim(client, scope, auth)
    client.post(f"/api/v1/tasks/{task['id']}/score", headers=auth, json=operation(task, 8)).raise_for_status()
    base = f"/api/v1/templates/{scope['template_id']}/review-records"
    item, stale = preview(client, admin, base, 'change', task, 6)
    assert item['final_after'] == 6
    _, force = preview(client, admin, base, 'force', task, 8)
    client.post(base + '/apply', headers=admin, json=force).raise_for_status()
    assert client.post(base + '/apply', headers=admin, json=stale).status_code == 409
    updated, fresh = preview(client, admin, base, 'change', task, 6)
    assert (updated['score_before'], updated['score_after'], updated['final_after']) == (8, 6, 8)
    client.post(base + '/apply', headers=admin, json=fresh).raise_for_status()
    with db.connect() as conn:
        assert db.get(conn, task['id'])['score'] == 6
        assert conn.execute('SELECT final_cents FROM review_results').fetchone()[0] == 800


def test_manual_assignment_rechecks_frozen_group_and_current_card(exam):
    client, admin, teachers = exam
    scope = seed(1)
    url = '/api/v1/assignments'
    client.post(url, headers=admin, json={**scope, 'user_ids': [teachers[0][0]]}).raise_for_status()
    saved = client.get(url, headers=admin).raise_for_status().json()
    change = {**scope, 'user_ids': [teachers[1][0]]}
    with db.connect() as conn:
        group = db.get(conn, db.get(conn, scope['template_id'])['group_id'])
        db.put(conn, 'groups', {**group, 'frozen': True})
    assert client.post(url, headers=admin, json=change).status_code == 409
    with db.connect() as conn:
        newer = db.put(conn, 'templates', {'group_id': group['id'], 'questions': []})
        db.put(conn, 'groups', {**group, 'template_id': newer['id'], 'frozen': False})
    assert client.post(url, headers=admin, json=change).status_code == 409
    assert client.get(url, headers=admin).raise_for_status().json() == saved
