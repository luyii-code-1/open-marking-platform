from uuid import uuid4
from fastapi.testclient import TestClient
from server import db
from server.main import app
from tests.test_archive_release import seed


def test_scanner_all_state_edit_and_unmarked_delete(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        headers, project, page, task, template, asset, content = seed(client, tmp_path)
        page['linked_submission_id'] = task['submission_id']
        group_id = template['group_id']
        with db.connect() as conn:
            pg_init = db.get(conn, page['id'])
            pg_init['linked_submission_id'] = task['submission_id']
            db.put(conn, 'pages', pg_init)
            group = db.get(conn, group_id)
            group['frozen'] = False
            db.put(conn, 'groups', group)
            # Ensure template has an objective question on page 1 so selections editing is tested too.
            q_obj = {
                'id': str(uuid4()), 'number': 1, 'type': 'single', 'score': 3.0, 'options': 4,
                'answer': ['B'], 'regions': [{'page': 1, 'x': 10, 'y': 50, 'width': 20, 'height': 10}],
            }
            tpl = db.get(conn, template['id'])
            tpl['questions'] = [q_obj, *(tpl.get('questions') or [])]
            tpl['candidate_length'] = 6
            db.put(conn, 'templates', tpl)
            # Add a second student in the school directory for candidate_number editing.
            stu2 = {'id': str(uuid4()), 'name': '重扫改号学生', 'candidate_number': '202602', 'grade_id': group.get('grade_id', '')}
            db.put(conn, 'students', stu2)
            # Refresh page & submission with valid 6-digit candidate number.
            stu1 = {'id': str(uuid4()), 'name': '原始学生', 'candidate_number': '202601', 'grade_id': group.get('grade_id', '')}
            db.put(conn, 'students', stu1)
            sub = db.get(conn, page['linked_submission_id'])
            sub['candidate_number'] = '202601'
            sub['student_id'] = stu1['id']
            sub['student_name'] = stu1['name']
            db.put(conn, 'submissions', sub)
            pg = db.get(conn, page['id'])
            pg['candidate_number'] = '202601'
            pg['selections'] = {q_obj['id']: ['A']}
            pg['absent_mark'] = False
            db.put(conn, 'pages', pg)

        # 1. Edit an already-admitted page (candidate_number + selections) via PUT /api/v1/pages/{id} without admin password
        snap = {'candidate_number': '202601', 'absent_mark': False, 'selections': {q_obj['id']: ['A']}}
        res = client.put(f"/api/v1/pages/{page['id']}", headers=headers, json={
            'batch_id': page['batch_id'],
            'group_id': group_id,
            'review_snapshot': snap,
            'candidate_number': '202602',
            'selections': {q_obj['id']: ['B']},
            'reason': '扫描池全状态免密修正',
        })
        assert res.status_code == 200, res.text
        with db.connect() as conn:
            updated_sub = db.get(conn, page['linked_submission_id'])
            assert updated_sub['candidate_number'] == '202602'
            assert updated_sub['student_name'] == '重扫改号学生'
            assert updated_sub['objective_overrides'][q_obj['id']] == ['B']

        # 2. Frozen group must reject scanner edit
        with db.connect() as conn:
            group = db.get(conn, group_id)
            group['frozen'] = True
            db.put(conn, 'groups', group)
        res_frozen = client.put(f"/api/v1/pages/{page['id']}", headers=headers, json={
            'batch_id': page['batch_id'],
            'group_id': group_id,
            'review_snapshot': {'candidate_number': '202602', 'absent_mark': False, 'selections': {q_obj['id']: ['B']}},
            'selections': {q_obj['id']: ['C']},
            'reason': '冻结应拦截',
        })
        assert res_frozen.status_code == 409

        # 3. Unfreeze -> delete unmarked admitted submission via scanner endpoint succeeds
        with db.connect() as conn:
            group = db.get(conn, group_id)
            group['frozen'] = False
            db.put(conn, 'groups', group)
            # Clear seeded review_results and completed tasks so submission is unmarked
            conn.execute('DELETE FROM review_results WHERE submission_id=?', (page['linked_submission_id'],))
            conn.execute(
                "DELETE FROM objects WHERE kind='tasks' AND json_extract(body,'$.submission_id')=?",
                (page['linked_submission_id'],),
            )
        del_res = client.post(
            f"/api/v1/scanner/groups/{group_id}/submissions/delete",
            headers=headers,
            json={'submission_ids': [page['linked_submission_id']], 'reason': '扫描台删除重扫'},
        )
        assert del_res.status_code == 200, del_res.text
        assert del_res.json()['deleted_count'] == 1
        with db.connect() as conn:
            assert db.get(conn, page['linked_submission_id']) is None
            p_after = db.get(conn, page['id'])
            assert p_after['excluded'] is True and p_after['superseded'] is True
