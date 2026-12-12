from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from server import corrections, db, objective_reprocess, objective_review, review
from server.main import app
from test_allocation import seed, setup


@pytest.mark.parametrize('case', [
    'single-edit', 'batch-queued-edit', 'batch-replace', 'batch-same-value',
    'single-clean', 'batch-clean', 'batch-partial',
])
def test_clear_only_corrections_present_at_request_time(tmp_path, monkeypatch, case):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        setup(client, count=0)
        scope = seed(1)
        with db.connect() as conn:
            actor = {'id': conn.execute("SELECT id FROM users WHERE role='admin'").fetchone()[0], 'role': 'admin'}
            template = db.get(conn, scope['template_id'])
            gid, tid = template['group_id'], template['id']
            qid = str(uuid4())
            question = {'id': qid, 'number': 2, 'type': 'single', 'points': 2, 'answer': ['B'],
                        'regions': [{'page': 2, 'x': 10, 'y': 110, 'width': 80, 'height': 20}]}
            template['questions'].append(question)
            db.put(conn, 'templates', {**template, 'sides': 2})
            batch = db.put(conn, 'scan-batches', {'group_id': gid, 'template_id': tid, 'status': 'paired'})
            pages = [db.put(conn, 'pages', {'batch_id': batch['id'], 'side': side, 'status': 'recognized',
                     'selections': {qid: ['C']} if side == 'back' else {}}) for side in ('front', 'back')]
            new_batch = db.put(conn, 'scan-batches', {'group_id': gid, 'template_id': tid, 'status': 'front'})
            new_page = db.put(conn, 'pages', {**pages[1], 'id': str(uuid4()), 'batch_id': new_batch['id']})
            sub = db.find(conn, 'submissions', template_id=tid)[0]
            sid = sub['id']
            original = {} if case == 'batch-queued-edit' else {qid: ['A' if case == 'single-edit' else 'B']}
            sub.update(pages=[page['id'] for page in pages], objective_overrides=original)
            db.put(conn, 'submissions', sub)
            job = db.put(conn, 'jobs', {'kind': 'objective-reprocess', 'status': 'running', 'run_token': 'run',
                         'actor': actor['id'], 'payload': {'group_id': gid, 'submission_ids': [sid], 'clear_overrides': True}})

        def edit():
            corrections.correct_objective(sid, {'selections': {qid: ['A']}}, actor)
            corrections.correct_objective(sid, {'selections': {qid: ['B']}}, actor)

        def read(page, *_):
            if page['side'] == 'front':
                return {}
            if case == 'batch-partial':
                raise FileNotFoundError()
            if case == 'batch-replace':
                corrections.replace_page(sid, {'page': 2, 'page_id': new_page['id']}, actor)
            if case in ('batch-replace', 'single-edit', 'batch-same-value'):
                edit()
            return {qid: ['A']}

        monkeypatch.setattr(objective_reprocess, 'reprocess_page_omr', read)
        if case == 'batch-queued-edit':
            edit()
        if case.startswith('single'):
            result = objective_review.reprocess_submission_objective(sid, {'clear_overrides': True}, actor)
        else:
            result = objective_reprocess.perform(job, lambda *_: None)

        with db.connect() as conn:
            latest = db.get(conn, sid)
            if case.endswith('clean'):
                assert result['updated_pages'] == 2 and not result['failed_pages']
                assert latest['objective_overrides'] == {}
                assert db.get(conn, pages[1]['id'])['selections'][qid] == ['A']
                assert review.result_for(conn, latest, question) == 0
            else:
                if case == 'batch-partial':
                    assert result['updated_pages'] == 1 and len(result['failed_pages']) == 1
                else:
                    assert result['updated_pages'] == 0 and len(result['failed_pages']) == 2
                    assert all(page['conflict'] for page in result['failed_pages'])
                if case == 'batch-replace':
                    assert latest['pages'][1] == new_page['id']
                assert latest['objective_overrides'] == {qid: ['B']}
                assert review.result_for(conn, latest, question) == 200
