import time
from uuid import uuid4
import numpy as np
import pytest
from fastapi.testclient import TestClient
from server import db
from server.main import app
from test_allocation import setup,seed


def test_reset_two_overrides_on_one_answer_preserves_the_other_question(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin, teachers = setup(client)
        scope = seed(1)
        tid = scope['template_id']
        with db.connect() as connection:
            template = db.get(connection, tid, 'templates')
            original = template['questions'][0]
            template['questions'] += [{**original, 'id': str(uuid4()), 'number': number} for number in (2, 3)]
            db.put(connection, 'templates', template)
        reviewer = teachers[0][1]
        base = f'/api/v1/templates/{tid}/review-records'

        def apply(action, items):
            payload = {'action': action, 'reason': '核对多题评分', 'items': items}
            preview = client.post(base + '/preview', json=payload, headers=admin).raise_for_status().json()
            client.post(base + '/apply', json={**payload, 'operation_id': preview['operation_id'],
                        'preview_token': preview['preview_token']}, headers=admin).raise_for_status()

        targets = []
        for number, question in enumerate(template['questions'], 1):
            spec = {'template_id': tid, 'question_id': question['id']}
            client.post('/api/v1/assignments', json={**spec, 'user_ids': [teachers[0][0]]}, headers=admin).raise_for_status()
            task = client.post('/api/v1/tasks/claim', json=spec, headers=reviewer).raise_for_status().json()
            client.post(f"/api/v1/tasks/{task['id']}/score", json={'score': 5, 'idempotency_key': str(uuid4())},
                        headers=reviewer).raise_for_status()
            apply('force', [{'task_id': task['id'], 'score': 6 + number, 'answer_slice_id': task.get('answer_slice_id')}])
            targets.append({'task_id': task['id']})
        apply('reset_answer', targets[:2])
        rows = client.get('/api/v1/results', params={'group_id': template['group_id']}, headers=admin).raise_for_status().json()
        assert rows[0]['scores'] == {'1': None, '2': None, '3': 9.0}
        task = client.post('/api/v1/tasks/claim', json=scope, headers=reviewer).raise_for_status().json()
        assert task['id'] != targets[0]['task_id']
        client.post(f"/api/v1/tasks/{task['id']}/score", json={'score': 4, 'idempotency_key': str(uuid4())},
                    headers=reviewer).raise_for_status()


def test_revoked_reviewer_can_finish_live_claim_and_cannot_change_completed_score(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin, teachers = setup(client)
        scope = seed(2)
        first_id, reviewer = teachers[0]
        client.post('/api/v1/assignments', json={**scope, 'user_ids': [first_id]}, headers=admin).raise_for_status()
        scored = client.post('/api/v1/tasks/claim', json=scope, headers=reviewer).raise_for_status().json()
        first_score = {'score': 8, 'idempotency_key': str(uuid4())}
        path = f"/api/v1/tasks/{scored['id']}/score"
        client.post(path, json=first_score, headers=reviewer).raise_for_status()
        still_held = client.post('/api/v1/tasks/claim', json=scope, headers=reviewer).raise_for_status().json()
        client.post(f"/api/v1/tasks/{scored['id']}/regrade-from", json={'reason': '核对分数'},
                    headers=reviewer).raise_for_status()
        client.post('/api/v1/assignments', json={**scope, 'user_ids': [teachers[1][0]]}, headers=admin).raise_for_status()
        denied = client.post(path, json={'score': 9, 'idempotency_key': str(uuid4())}, headers=reviewer)
        assert denied.status_code == 403
        assert client.post(path, json=first_score, headers=reviewer).raise_for_status().json()['score'] == 8
        client.post(f"/api/v1/tasks/{still_held['id']}/score", json={'score': 7, 'idempotency_key': str(uuid4())},
                    headers=reviewer).raise_for_status()
        with db.connect() as connection:
            assert connection.execute('SELECT 1 FROM regrade_queue WHERE task_id=?', (scored['id'],)).fetchone() is None


def test_publication_retains_teacher_score_and_exam_identity(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin, teachers = setup(client)
        scope = seed(1)
        tid = scope['template_id']
        with db.connect() as connection:
            template = db.get(connection, tid, 'templates')
            gid = template['group_id']
            group = db.get(connection, gid, 'groups')
            project = db.put(connection, 'projects', {'name': '期末考试'})
            subject = db.put(connection, 'subjects', {'project_id': project['id'], 'name': '数学'})
            grade = db.put(connection, 'grades', {'name': '高三'})
            classroom = db.put(connection, 'classes', {'name': '1班', 'grade_id': grade['id']})
            moved_class = db.put(connection, 'classes', {'name': '2班', 'grade_id': grade['id']})
            student = db.objects(connection, 'students')[0]
            db.put(connection, 'students', {**student, 'class_id': classroom['id']})
            db.put(connection, 'groups', {**group, 'subject_id': subject['id'], 'grade_id': grade['id']})
        uid, reviewer = teachers[0]
        client.post('/api/v1/assignments', json={**scope, 'user_ids': [uid]}, headers=admin).raise_for_status()
        task = client.post('/api/v1/tasks/claim', json=scope, headers=reviewer).raise_for_status().json()
        client.post(f"/api/v1/tasks/{task['id']}/score", json={'score': 8, 'idempotency_key': str(uuid4())},
                    headers=reviewer).raise_for_status()
        client.post('/api/v1/results/publish', json={'group_id': gid}, headers=admin).raise_for_status()
        with db.connect() as connection:
            db.put(connection, 'students', {**student, 'name': '转班学生', 'candidate_number': '002', 'class_id': moved_class['id']})
        client.delete(f'/api/v1/records/users/{uid}', params={'force': True}, headers=admin).raise_for_status()
        row = client.get('/api/v1/results', params={'group_id': gid}, headers=admin).raise_for_status().json()[0]
        assert (row['name'], row['candidate_number'], row['class_id'], row['total']) == (student['name'], '0', classroom['id'], 8)
        records = client.get(f'/api/v1/templates/{tid}/review-records', headers=admin).raise_for_status().json()['items']
        assert (records[0]['reviewer_name'], records[0]['score'], records[0]['status']) == ('教师0', 8, 'completed')
        with db.connect() as connection:
            assert db.get(connection, task['id'], 'tasks')['status'] == 'completed'
            assert connection.execute('SELECT 1 FROM users WHERE id=?', (uid,)).fetchone() is None


def test_removed_teacher_completed_work_is_retained_but_expired_claim_is_reassigned(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        admin,teachers=setup(client)
        scope=seed(4)
        assignment={**scope,'user_ids':[t[0] for t in teachers[:2]]}
        client.post('/api/v1/assignments',json=assignment,headers=admin).raise_for_status()
        first=client.post('/api/v1/tasks/claim',json=scope,headers=teachers[0][1]).json()
        client.post('/api/v1/tasks/'+first['id']+'/score',json={'score':10,'idempotency_key':str(uuid4())},headers=teachers[0][1]).raise_for_status()
        held=client.post('/api/v1/tasks/claim',json=scope,headers=teachers[0][1]).json()
        assignment['user_ids']=[teachers[1][0]]
        client.post('/api/v1/assignments',json=assignment,headers=admin).raise_for_status()
        with db.connect() as connection:
            task=db.get(connection,held['id']);task['expires_at']=time.time()-1;db.put(connection,'tasks',task)
        rows=client.get('/api/v1/review-allocation-progress',params={'template_id':scope['template_id']},headers=admin).json()[0]['teachers']
        old=next(r for r in rows if r['user_id']==teachers[0][0])
        new=next(r for r in rows if r['user_id']==teachers[1][0])
        assert (old['ordinary_total'],old['ordinary_completed'])==(1,1)
        assert new['ordinary_total']==3


def test_arbitration_is_claimed_before_held_ordinary_work_and_reported_separately(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        admin,teachers=setup(client)
        scope=seed(3,'double');ids=[t[0] for t in teachers]
        client.post('/api/v1/assignments',json={**scope,'user_ids':ids,'arbitrator_ids':ids,'arbitration_mode':'weighted'},headers=admin).raise_for_status()
        ordinary=client.post('/api/v1/tasks/claim',json=scope,headers=teachers[0][1]).json()
        with db.connect() as connection:
            submission=next(s for s in db.find(connection,'submissions',template_id=scope['template_id']) if s['id']!=ordinary['submission_id'])
            connection.execute('DELETE FROM review_allocations WHERE submission_id=?',(submission['id'],))
            for index,(uid,score) in enumerate(zip(ids[1:],[5,15]),1):
                connection.execute('INSERT INTO review_allocations VALUES(?,?,?,?,?)',(scope['template_id'],scope['question_id'],submission['id'],index,uid))
                db.put(connection,'tasks',{**scope,'submission_id':submission['id'],'user_id':uid,'created_at':time.time()+index,'status':'completed','score_cents':score*100,'score':score})
            connection.execute('INSERT INTO review_allocations VALUES(?,?,?,?,?)',(scope['template_id'],scope['question_id'],submission['id'],3,ids[0]))
            connection.execute('INSERT INTO review_results VALUES(?,?,NULL)',(submission['id'],scope['question_id']))
        progress=client.get('/api/v1/review-task-progress',headers=teachers[0][1]).json()[0]
        assert progress['arbitration_pending']==1 and progress['ordinary_pending']>=1
        claimed=client.post('/api/v1/tasks/claim',json=scope,headers=teachers[0][1])
        claimed.raise_for_status()
        assert claimed.json()['submission_id']==submission['id'] and claimed.json()['review_role']=='arbitration'
        state=client.get('/api/v1/groups/'+submission['group_id']+'/workflow',headers=admin).json()
        assert state['subjective']['arbitration']==1


@pytest.mark.parametrize('second_score,expected', [(5, 4.5), (8, None)])
def test_changed_answer_slice_can_complete_after_old_arbitration_is_void(tmp_path, monkeypatch, second_score, expected):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin, teachers = setup(client)
        scope = seed(1, 'double')
        template_id, question_id = scope['template_id'], scope['question_id']
        assignment = {**scope, 'user_ids': [t[0] for t in teachers[:2]],
                      'arbitration_mode': 'fixed', 'arbitrator_ids': [teachers[2][0]]}
        client.post('/api/v1/assignments', json=assignment, headers=admin).raise_for_status()

        def claim(index):
            return client.post('/api/v1/tasks/claim', json=scope, headers=teachers[index][1]).raise_for_status().json()

        def score(index, task, value):
            return client.post(f"/api/v1/tasks/{task['id']}/score", headers=teachers[index][1],
                               json={'score': value, 'idempotency_key': str(uuid4())}).raise_for_status().json()['final_score']

        assert score(0, claim(0), 8) is None
        assert score(1, claim(1), 5) is None
        old_arbiter = claim(2)
        assert score(2, old_arbiter, 8) == 8

        def archived_record():
            path = f'/api/v1/templates/{template_id}/review-records'
            return client.get(path, headers=admin, params={'q': old_arbiter['id']}).raise_for_status().json()['items'][0]

        with db.connect() as connection:
            image = db.put(connection, 'assets', {'purpose': 'answer_image'})
        path = f"/api/v1/submissions/{old_arbiter['submission_id']}/regions/{question_id}"
        response = client.put(path, json={'asset_id': image['id'], 'reason': '更正切片'}, headers=admin).raise_for_status()
        slice_id = response.json()['answer_slice_ids'][question_id]
        assert archived_record()['pending_round'] == 1
        assert archived_record()['status'] == 'invalidated' and archived_record()['final_score'] is None
        first = claim(0)
        assert first['answer_slice_id'] == slice_id and score(0, first, 4) is None
        assert archived_record()['pending_round'] == 2 and claim(2) is None
        second = claim(1)
        assert second['answer_slice_id'] == slice_id and score(1, second, second_score) == expected
        if expected is None:
            assert archived_record()['pending_round'] == 3
            renewed_arbiter = claim(2)
            assert renewed_arbiter['id'] != old_arbiter['id'] and renewed_arbiter['answer_slice_id'] == slice_id
            assert score(2, renewed_arbiter, 6) == 6
            expected = 6
        record = archived_record()
        assert record['pending_round'] is None and record['final_score'] == expected
        assert record['status'] == 'invalidated' and record['score'] == 8


@pytest.mark.parametrize('sheet_only',[False,True])
def test_objective_reprocess_preserves_identity_overrides_and_subjective_scores(tmp_path,monkeypatch,sheet_only):
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        admin,teachers=setup(client)
        scope=seed(1)
        with db.connect() as connection:
            template=db.get(connection,scope['template_id']);objective={'id':str(uuid4()),'number':2,'type':'single','points':2,'answer':['A'],'regions':[]}
            template['questions'].append(objective);db.put(connection,'templates',template)
            batch=db.put(connection,'scan-batches',{'group_id':template['group_id'],'template_id':template['id'],'status':'paired'})
            page=db.put(connection,'pages',{'batch_id':batch['id'],'side':'front','status':'recognized','candidate_number':'111','selections':{objective['id']:['B']},**({'upload_format':'jpeg-sheet-1'} if sheet_only else {})})
            submission=db.find(connection,'submissions',template_id=template['id'])[0]
            submission.update(pages=[page['id']],objective_overrides={objective['id']:['C']});db.put(connection,'submissions',submission)
            task=db.put(connection,'tasks',{**scope,'submission_id':submission['id'],'user_id':teachers[0][0],'created_at':time.time(),'status':'completed','score_cents':1000})
            job=db.put(connection,'jobs',{'kind':'objective-reprocess','payload':{'group_id':template['group_id']},'actor':admin and teachers[0][0],'status':'running','run_token':'run'})
            job['actor']=connection.execute("SELECT id FROM users WHERE role='admin'").fetchone()[0];db.put(connection,'jobs',job)
        source=tmp_path/'source.image';source.write_bytes(b'image')
        requested=[]
        def materialize(relative):requested.append(relative);return source
        monkeypatch.setattr('server.storage.materialize',materialize)
        monkeypatch.setattr('server.paper.decode',lambda *args:(np.zeros((4,4),dtype=np.uint8),'code'))
        monkeypatch.setattr('server.paper.recognize',lambda *args:(np.zeros((4,4),dtype=np.uint8),'999',{objective['id']:['A']}))
        from server.objective_reprocess import perform
        result=perform(job,lambda *args:None)
        assert result['updated_pages']==1
        assert requested==['pages/'+page['id']+('.jpg' if sheet_only else '.image')]
        with db.connect() as connection:
            updated=db.get(connection,page['id'])
            assert updated['candidate_number']=='111' and updated['selections'][objective['id']]==['A']
            assert db.get(connection,submission['id'])['objective_overrides']=={objective['id']:['C']}
            assert db.get(connection,task['id'])['score_cents']==1000


def test_admin_can_override_adopted_score_and_reset_rounds_or_answers(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin, teachers = setup(client)
        scope = seed(2, 'double')
        tid, qid = scope['template_id'], scope['question_id']
        base = f'/api/v1/templates/{tid}/review-records'
        with db.connect() as conn:
            group_id = db.get(conn, tid, 'templates')['group_id']
            for submission in db.find(conn, 'submissions', template_id=tid):
                page = db.put(conn, 'pages', {'status': 'recognized', 'side': 'front', 'selections': {}})
                db.put(conn, 'submissions', {**submission, 'pages': [page['id']]})
        assignment = {**scope, 'user_ids': [t[0] for t in teachers[:2]],
                      'arbitration_mode': 'fixed', 'arbitrator_ids': [teachers[2][0]]}
        client.post('/api/v1/assignments', json=assignment, headers=admin).raise_for_status()

        def claim(index):
            return client.post('/api/v1/tasks/claim', json=scope, headers=teachers[index][1]).raise_for_status().json()

        def submit(index, task, score):
            return client.post(f"/api/v1/tasks/{task['id']}/score", headers=teachers[index][1],
                               json={'score': score, 'idempotency_key': str(uuid4())})

        def preview(action, items):
            body = {'action': action, 'reason': '核查作答', 'items': items}
            result = client.post(base + '/preview', json=body, headers=admin).raise_for_status().json()
            return result['items'], {**body, 'operation_id': result['operation_id'], 'preview_token': result['preview_token']}

        def apply(payload):
            return client.post(base + '/apply', json=payload, headers=admin)

        def record(task):
            data = client.get(base, headers=admin, params={'q': task['id']}).raise_for_status().json()
            return data['items'][0]

        assessed = [{}, {}, {}]
        for index, score in enumerate((8, 5, 7)):
            for _ in range(2):
                task = claim(index)
                submit(index, task, score).raise_for_status()
                assessed[index][task['submission_id']] = task
        selected, other = list(assessed[0])
        first, second, old_arbiter = (round_tasks[selected] for round_tasks in assessed)
        with db.connect() as conn:
            assert conn.execute('SELECT COUNT(*) FROM review_allocations WHERE template_id=? AND round=3', (tid,)).fetchone()[0] == 2
            conn.execute('DELETE FROM review_allocations WHERE submission_id=? AND question_id=? AND round=3', (other, qid))

        resetting = [{'task_id': first['id']}]
        items, reset = preview('reset_round', resetting)
        assert items[0]['invalidated_scores'] == 2 and items[0]['final_before'] == 7 and items[0]['final_after'] is None
        submit(0, first, 9).raise_for_status()
        assert apply(reset).status_code == 409
        _, reset = preview('reset_round', resetting)
        assert apply(reset).raise_for_status().json()['affected'] == 1
        assert record(first)['status'] == record(old_arbiter)['status'] == 'invalidated'
        assert record(second)['status'] == 'completed' and record(second)['pending_round'] == 1
        assert record(assessed[2][other])['final_score'] == 7

        outstanding = claim(0)
        assert outstanding['submission_id'] == selected
        approval = [{'task_id': old_arbiter['id'], 'score': 6, 'answer_slice_id': outstanding['answer_slice_id']}]
        rejected = client.post(base + '/preview', json={'action': 'force', 'items': approval, 'reason': '核查作答'}, headers=teachers[0][1])
        assert rejected.status_code == 403
        invalid_crop = [{**approval[0], 'answer_slice_id': str(uuid4())}]
        assert client.post(base + '/preview', json={'action': 'force', 'items': invalid_crop, 'reason': '核查作答'}, headers=admin).status_code == 409
        items, override = preview('force', approval)
        assert items[0]['final_before'] is None and items[0]['final_after'] == 6
        done = apply(override).raise_for_status().json()
        assert apply(override).raise_for_status().json() == done
        assert record(second)['score'] == 5 and record(second)['final_score'] == 6 and record(second)['manual_final']
        blocked = submit(0, outstanding, 8)
        assert blocked.status_code == 409 and blocked.json()['detail'] == '本题已核定采用分'
        records = client.get('/api/v1/review-allocation-progress', params={'template_id': tid}, headers=admin).raise_for_status().json()
        arbiter = next(row for row in records[0]['teachers'] if row['user_id'] == teachers[2][0])
        assert arbiter['arbitration_total'] == arbiter['arbitration_completed'] == 1
        assert client.post(base + '/preview', headers=admin, json={
            'action': 'reset_round', 'items': [{'task_id': second['id']}], 'reason': '核查作答',
        }).status_code == 409

        old_other_arbiter = assessed[2][other]
        items, reset_arbiter = preview('reset_round', [{'task_id': old_other_arbiter['id']}])
        assert items[0]['invalidated_scores'] == 1
        apply(reset_arbiter).raise_for_status()
        assert record(old_other_arbiter)['pending_round'] == 3
        assert record(old_arbiter)['status'] == 'invalidated' and record(old_arbiter)['final_score'] == 6
        assert record(assessed[0][other])['status'] == record(assessed[1][other])['status'] == 'completed'
        workflow = f'/api/v1/groups/{group_id}/workflow'
        state = client.get(workflow, headers=admin).raise_for_status().json()
        assert state['results']['completed'] == state['results']['pending'] == 1
        assert state['publication_blockers'] == ['1 份答卷待结分，其中 1 题次待仲裁']
        new_other_arbiter = claim(2)
        assert new_other_arbiter['submission_id'] == other and new_other_arbiter['id'] != old_other_arbiter['id']
        assert submit(2, new_other_arbiter, 7).raise_for_status().json()['final_score'] == 7
        state = client.get(workflow, headers=admin).raise_for_status().json()
        assert state['results']['completed'] == 2 and state['publication_blockers'] == []

        targets = [{'task_id': task['id']} for task in (first, second, assessed[2][other])]
        items, reset = preview('reset_answer', targets)
        assert len(items) == 2 and sum(item['invalidated_scores'] for item in items) == 4
        assert apply(reset).raise_for_status().json()['affected'] == 2
        for task in (second, assessed[0][other], assessed[1][other], new_other_arbiter):
            result = record(task)
            assert result['status'] == 'invalidated' and result['final_score'] is None and not result['manual_final']
        assert claim(0)['id'] not in {task['id'] for task in assessed[0].values()}

        with db.connect() as conn:
            group = db.get(conn, group_id, 'groups')
            db.put(conn, 'groups', {**group, 'frozen': True})
        assert client.post(base + '/preview', json={'action': 'force', 'items': approval, 'reason': '核查作答'}, headers=admin).status_code == 409
