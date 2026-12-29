import time
import uuid

from fastapi.testclient import TestClient
from server import db
from server.main import app


def setup(client, count=3):
    credentials={'username':'admin','password':'administrator-password','name':'管理员'}
    client.post('/api/v1/auth/bootstrap',json=credentials)
    admin={'Authorization':'Bearer '+client.post('/api/v1/auth/login',json=credentials).json()['token']}
    teachers=[]
    for i in range(count):
        account={'username':f't{i}','password':'teacher-password','name':f'教师{i}'}
        person=client.post('/api/v1/users',json=account,headers=admin).json()
        teachers.append((person['id'],{'Authorization':'Bearer '+client.post('/api/v1/auth/login',json=account).json()['token']}))
    return admin,teachers


def seed(count, mode='single'):
    with db.connect() as connection:
        group=db.put(connection,'groups',{'name':'组'})
        question={'id':str(uuid.uuid4()),'number':1,'type':'subjective','points':20,'review_mode':mode,'threshold':2,'regions':[{'page':1,'x':10,'y':110,'width':100,'height':60}]}
        template=db.put(connection,'templates',{'group_id':group['id'],'questions':[question]})
        group['template_id']=template['id'];db.put(connection,'groups',group)
        for i in range(count):
            student=db.put(connection,'students',{'name':f'学生{i}','class_id':'class','candidate_number':str(i)})
            db.put(connection,'submissions',{'group_id':group['id'],'template_id':template['id'],'student_id':student['id'],'candidate_number':str(i),'pages':[],'status':'ready'})
    return {'template_id':template['id'],'question_id':question['id']}


def test_automatic_assignment_commits_only_pending_questions(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin, teachers = setup(client)
        a, b, c = [teacher[0] for teacher in teachers]
        scope = seed(2)
        template_id = scope['template_id']
        double_id = str(uuid.uuid4())
        with db.connect() as conn:
            template = db.get(conn, template_id, 'templates')
            template['questions'].append({**template['questions'][0], 'id': double_id, 'number': 2, 'review_mode': 'double'})
            db.put(conn, 'templates', template)
        single = {'question_id': scope['question_id'], 'user_ids': [a]}
        double = {'question_id': double_id, 'user_ids': [a, b], 'arbitrator_ids': [c]}
        plan = {'template_id': template_id, 'assignments': [single, double]}
        url = '/api/v1/assignments/auto'
        assert client.post(url, json=plan, headers=teachers[0][1]).status_code == 403

        invalid = {**plan, 'assignments': [single, {**double, 'arbitrator_ids': [a]}]}
        assert client.post(url, json=invalid, headers=admin).status_code == 422
        assert client.get('/api/v1/assignments', headers=admin).json() == []

        response = client.post(url, json=plan, headers=admin)
        assert response.status_code == 200, response.text
        assert response.json() == {'count': 2, 'unassigned': 0}
        saved = client.get('/api/v1/assignments', headers=admin).json()
        assert [(row['user_ids'], row['arbitrator_ids']) for row in saved] == [([a], []), ([a, b], [c])]
        assert client.post(url, json={**plan, 'allow_overwrite': False}, headers=admin).status_code == 409
        assert client.get('/api/v1/assignments', headers=admin).json() == saved
        with db.connect() as conn:
            assert conn.execute('SELECT COUNT(*) FROM review_allocations').fetchone()[0] == 6
            group = db.get(conn, template['group_id'], 'groups')
            db.put(conn, 'groups', {**group, 'frozen': True})
        response = client.post(url, json=plan, headers=admin)
        assert response.status_code == 409 and '成绩已锁定' in response.json()['detail']


def test_personal_review_projects_and_scoped_progress(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin, teachers = setup(client, 4)
        reviewer, second, arbiter, unassigned = teachers

        def add_project(ordinary, arbitration, papers=0):
            scope = seed(papers, 'double')
            with db.connect() as conn:
                project = db.put(conn, 'projects', {'name': '期中考试'})
                subject = db.put(conn, 'subjects', {'name': '数学', 'project_id': project['id']})
                group = db.get(conn, db.get(conn, scope['template_id'])['group_id'])
                db.put(conn, 'groups', {**group, 'subject_id': subject['id']})
            client.post('/api/v1/assignments', headers=admin, json={
                **scope, 'user_ids': [t[0] for t in ordinary], 'arbitrator_ids': [arbitration[0]],
                'arbitration_mode': 'designated_random',
            }).raise_for_status()
            return project['id'], group['id'], scope

        first, group_id, first_scope = add_project([reviewer, second], arbiter, papers=2)
        other, _, other_scope = add_project([second, arbiter], reviewer)
        def catalog(headers):
            response = client.get('/api/v1/review-projects', headers=headers)
            response.raise_for_status()
            return {p['id']: p for p in response.json()}

        mine = catalog(reviewer[1])
        assert set(mine) == {first, other}
        assert mine[first]['question_count'] == mine[other]['question_count'] == 1
        assert mine[first]['template_ids'] == [first_scope['template_id']]
        assert not catalog(admin)
        assert not catalog(unassigned[1])
        for project, scope, can_arbitrate in [(first, first_scope, False), (other, other_scope, True)]:
            response = client.get('/api/v1/review-task-progress', headers=reviewer[1], params={'project_id':project})
            response.raise_for_status()
            row, = response.json()
            assert (row['project_id'], row['template_id'], row['question_id']) == (project, scope['template_id'], scope['question_id'])
            assert row['subject_name'] == '数学' and row['question_label'] == '1'
            assert row['can_arbitrate'] == can_arbitrate
        assert client.get('/api/v1/review-task-progress', headers=unassigned[1], params={'project_id':first}).json() == []

        with db.connect() as conn:
            submission = db.find(conn, 'submissions', template_id=first_scope['template_id'])[0]
            db.put(conn, 'tasks', {**first_scope, 'submission_id': submission['id'],
                                  'user_id': second[0], 'status': 'claimed', 'expires_at': time.time() + 120})
        progress = client.get('/api/v1/review-progress', headers=reviewer[1], params=first_scope).raise_for_status().json()
        assert progress['question_in_progress'] == 1 and progress['my_in_progress'] == 0

        with db.connect() as conn:
            db.put(conn, 'groups', {**db.get(conn, group_id), 'frozen': True})
            hidden_subject = db.put(conn, 'subjects', {'name':'语文', 'project_id':first})
        # The teacher's own card is published, but a subject outside their pool is still open.
        assert catalog(reviewer[1])[first]['exam_status'] == 'in_progress'
        with db.connect() as conn:
            db.put(conn, 'groups', {'subject_id':hidden_subject['id'], 'frozen':True})
        assert catalog(reviewer[1])[first]['exam_status'] == 'completed'
        for mode, expected in [('archived','archived'), ('auto','completed')]:
            client.put(f'/api/v1/projects/{first}/exam-status', headers=admin, json={'mode':mode}).raise_for_status()
            assert catalog(reviewer[1])[first]['exam_status'] == expected
        client.put(f'/api/v1/projects/{other}/exam-status', headers=admin, json={'mode':'archived'}).raise_for_status()
        assert catalog(reviewer[1])[other]['exam_status'] == 'archived'


def test_hot_progress_reads_and_equal_size_roster_change(tmp_path, monkeypatch):
    from server.observability.requests import Journal
    # Suppress the independent log writer and background recovery in this SQL trace.
    monkeypatch.setattr(Journal, 'write', lambda self, batch: True)
    monkeypatch.setenv('OMP_TASK_MODE', 'test')
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin, teachers = setup(client, 1)
        scope = seed(3)
        with db.connect() as conn:
            ids = [r[0] for r in conn.execute("SELECT id FROM objects WHERE kind='submissions' ORDER BY rowid")]
            first, second = [db.get(conn, key) for key in ids[:2]]
            db.put(conn, 'submissions', {**first, 'status': 'absent'})
        client.post('/api/v1/assignments', json={**scope, 'user_ids': [teachers[0][0]]}, headers=admin).raise_for_status()
        verbs = []
        # db.Connection is a typing protocol. Trace the adapter used by this test.
        connection_type = type(conn)
        original = connection_type.execute
        def trace(conn, sql, *args, **kwargs):
            if sql.startswith('BEGIN'):
                verbs.append(sql)
            return original(conn, sql, *args, **kwargs)
        monkeypatch.setattr(connection_type, 'execute', trace)
        for path, params, headers in (
            ('/review-progress', scope, teachers[0][1]),
            ('/review-task-progress', {}, teachers[0][1]),
            ('/review-allocation-progress', {'template_id': scope['template_id']}, admin)):
            verbs.clear()
            client.get('/api/v1'+path, params=params, headers=headers).raise_for_status()
            assert verbs == ['BEGIN']

        with db.connect() as conn:
            db.put(conn, 'submissions', {**first, 'status': 'ready'})
            db.put(conn, 'submissions', {**second, 'status': 'absent'})
        verbs.clear()
        client.get('/api/v1/review-progress', params=scope, headers=teachers[0][1]).raise_for_status()
        assert verbs == ['BEGIN', 'BEGIN IMMEDIATE']
        with db.connect() as conn:
            actual = {r[0] for r in conn.execute('SELECT submission_id FROM review_allocations WHERE question_id=?', (scope['question_id'],))}
            assert actual == {ids[0], ids[2]}
        db.initialize()
        verbs.clear()
        client.get('/api/v1/review-progress', params=scope, headers=teachers[0][1]).raise_for_status()
        assert verbs == ['BEGIN']


def test_claim_ahead_during_upload_and_regrading(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        admin,teachers=setup(client,3)
        scope=seed(2,mode='double')
        client.post('/api/v1/assignments',json={**scope,'user_ids':[t[0] for t in teachers[:2]],'arbitrator_ids':[teachers[2][0]],'arbitration_mode':'designated_random'},headers=admin).raise_for_status()
        actor=teachers[0][1]
        def claim(held=()):
            response=client.post('/api/v1/tasks/claim',json={**scope,'pending_task_ids':list(held)},headers=actor)
            response.raise_for_status()
            return response.json()
        first=claim()
        assert claim()['id']==first['id']
        second=claim([first['id']])
        assert second and second['submission_id']!=first['submission_id']
        assert claim([first['id']])['id']==second['id']
        assert claim([first['id'],second['id']]) is None
        for task in (second,first):
            payload={'score':7,'idempotency_key':str(uuid.uuid4()),'base_score_revision':0,'offline_protocol':1}
            client.post('/api/v1/tasks/'+task['id']+'/score',json=payload,headers=actor).raise_for_status()
        client.post('/api/v1/tasks/'+first['id']+'/regrade-from',json={'reason':'复核'},headers=actor).raise_for_status()
        assert claim()['id']==first['id'] and claim([first['id']])['id']==second['id']


def test_weighted_quotas_skip_and_reallocation(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        admin,teachers=setup(client)
        scope=seed(12)
        assignment={**scope,'user_ids':[u for u,_ in teachers],'weights':{teachers[0][0]:3,teachers[1][0]:1,teachers[2][0]:0}}
        response=client.post('/api/v1/assignments',json=assignment,headers=admin)
        assert response.status_code==200,response.text
        for teacher,expected in zip(teachers,(6,6,0)):
            progress=client.get('/api/v1/review-progress',params=scope,headers=teacher[1]).json()
            assert progress['my_total']==expected
        completed=[]
        for _ in range(3):
            task=client.post('/api/v1/tasks/claim',json=scope,headers=teachers[1][1]).json()
            completed.append(task)
            assert client.post('/api/v1/tasks/'+task['id']+'/score',json={'score':10,'idempotency_key':str(uuid.uuid4())},headers=teachers[1][1]).status_code==200
        def regrade_progress():
            progress=client.get('/api/v1/review-progress',params=scope,headers=teachers[1][1]).raise_for_status().json()
            return tuple(progress[key] for key in ('my_completed','my_total','my_progress','my_regrade_pending','my_scored_count','my_average'))

        assert regrade_progress()==(3,6,50,0,3,10)
        response=client.post('/api/v1/tasks/'+completed[1]['id']+'/regrade-from',json={'reason':'统一调整评分尺度'},headers=teachers[1][1])
        assert response.json()['queued']==2
        assert regrade_progress()==(1,6,16.7,2,3,10)
        assert client.post('/api/v1/tasks/'+completed[1]['id']+'/regrade-from',json={'reason':'重新核对'},headers=teachers[0][1]).status_code==403
        revisited=client.post('/api/v1/tasks/claim',json=scope,headers=teachers[1][1]).json()
        assert revisited['id']==completed[1]['id'] and revisited['regrading'] and revisited['score']==10
        assert client.post('/api/v1/tasks/'+revisited['id']+'/skip',headers=teachers[1][1]).status_code==200
        assert regrade_progress()==(1,6,16.7,2,3,10)
        last=client.post('/api/v1/tasks/claim',json=scope,headers=teachers[1][1]).json()
        assert last['id']==completed[2]['id']
        for previous, expected in ((last,(2,6,33.3,1,3,10.67)), (revisited,(3,6,50,0,3,11.33))):
            task=client.post('/api/v1/tasks/claim',json=scope,headers=teachers[1][1]).raise_for_status().json()
            assert task['id']==previous['id']
            payload={'score':12,'idempotency_key':str(uuid.uuid4()),'offline_protocol':1,'base_score_revision':task['score_revision']}
            assert client.post('/api/v1/tasks/'+task['id']+'/score',json=payload,headers=teachers[1][1]).status_code==200
            assert regrade_progress()==expected
        with db.connect() as connection:
            assert connection.execute('SELECT COUNT(*) FROM scores WHERE user_id=?',(teachers[1][0],)).fetchone()[0]==5
        first=client.post('/api/v1/tasks/claim',json=scope,headers=teachers[0][1]).json()
        client.post('/api/v1/tasks/'+first['id']+'/skip',headers=teachers[0][1])
        second=client.post('/api/v1/tasks/claim',json=scope,headers=teachers[0][1]).json()
        assert first['submission_id']!=second['submission_id']
        # Rebalancing retains the already claimed task and permits its completion.
        assignment['weights']={teachers[0][0]:1,teachers[1][0]:3,teachers[2][0]:0}
        assert client.post('/api/v1/assignments',json=assignment,headers=admin).status_code==200
        assert client.post('/api/v1/tasks/claim',json=scope,headers=teachers[0][1]).json()['id']==second['id']
        scored=client.post('/api/v1/tasks/'+second['id']+'/score',json={'score':10,'idempotency_key':str(uuid.uuid4())},headers=teachers[0][1])
        assert scored.status_code==200
        progress=client.get('/api/v1/review-progress',params=scope,headers=teachers[0][1]).json()
        assert progress['my_total']==6 and progress['my_completed']==1 and progress['my_progress']==16.7
        assert client.post('/api/v1/tasks/claim',json=scope,headers=teachers[2][1]).json() is None


def test_fixed_arbiter_has_access_and_cannot_mark_first(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        admin,teachers=setup(client,4)
        scope=seed(1,'double')
        assignment={**scope,'user_ids':[teachers[0][0],teachers[1][0]],'arbitration_mode':'fixed','arbitrator_ids':[teachers[2][0]]}
        invalid={**assignment,'arbitrator_ids':[teachers[0][0]]}
        assert client.post('/api/v1/assignments',json=invalid,headers=admin).status_code==422
        response=client.post('/api/v1/assignments',json=assignment,headers=admin)
        assert response.status_code==200,response.text
        assert client.get('/api/v1/templates',headers=teachers[2][1]).json()[0]['id']==scope['template_id']
        assert client.post('/api/v1/tasks/claim',json=scope,headers=teachers[2][1]).json() is None
        for i,value in enumerate((10,16)):
            task=client.post('/api/v1/tasks/claim',json=scope,headers=teachers[i][1]).json()
            assert client.post('/api/v1/tasks/'+task['id']+'/score',json={'score':value,'idempotency_key':str(uuid.uuid4())},headers=teachers[i][1]).status_code==200
        assert client.post('/api/v1/tasks/claim',json=scope,headers=teachers[3][1]).status_code==403
        for i in range(2):
            assert client.post('/api/v1/tasks/claim',json=scope,headers=teachers[i][1]).json() is None
        task=client.post('/api/v1/tasks/claim',json=scope,headers=teachers[2][1]).json()
        assert 'score_cents' not in task and task['score'] is None
        scored=client.post('/api/v1/tasks/'+task['id']+'/score',json={'score':13,'idempotency_key':str(uuid.uuid4())},headers=teachers[2][1])
        assert scored.json()['final_score']==13
        for i in range(2):
            assert client.get('/api/v1/tasks/history',params=scope,headers=teachers[i][1]).json()[0]['final_score']==13
        first=client.get('/api/v1/tasks/history',params=scope,headers=teachers[0][1]).json()[0]
        with db.connect() as connection:
            group_id=db.get(connection,scope['template_id'])['group_id']
        assert client.post('/api/v1/tasks/'+first['id']+'/regrade-from',json={'reason':'核对尺度'},headers=teachers[0][1]).status_code==200
        progress=client.get('/api/v1/review-progress',params=scope,headers=teachers[0][1]).raise_for_status().json()
        assert progress['my_completed']==0 and progress['my_total']==1 and progress['my_progress']==0
        assert progress['my_regrade_pending']==1 and progress['my_average']==10 and progress['question_progress']==100
        blocked=client.post('/api/v1/results/publish',json={'group_id':group_id},headers=admin)
        assert blocked.status_code==409 and '重阅' in blocked.text
        regrade=client.post('/api/v1/tasks/claim',json=scope,headers=teachers[0][1]).raise_for_status().json()
        assert regrade['id']==first['id'] and regrade['regrading']
        payload={'score':11,'idempotency_key':str(uuid.uuid4()),'offline_protocol':1,'base_score_revision':regrade['score_revision']}
        assert client.post('/api/v1/tasks/'+first['id']+'/score',json=payload,headers=teachers[0][1]).status_code==200
        progress=client.get('/api/v1/review-progress',params=scope,headers=teachers[0][1]).raise_for_status().json()
        assert progress['my_completed']==1 and progress['my_progress']==100 and progress['my_regrade_pending']==0
        assert client.post('/api/v1/results/publish',json={'group_id':group_id},headers=admin).status_code==200
        assert client.post('/api/v1/tasks/'+first['id']+'/regrade-from',json={'reason':'再次检查'},headers=teachers[0][1]).status_code==409
        assert client.post('/api/v1/assignments',json=assignment,headers=admin).status_code==409

def test_weighted_arbitration_pool(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        admin,teachers=setup(client,4)
        scope=seed(8,'double')
        ids=[u for u,_ in teachers]
        assignment={**scope,'user_ids':ids[:2],'arbitration_mode':'weighted',
                    'arbitrator_ids':ids,'arbitrator_weights':dict(zip(ids,[10,10,3,1]))}
        response=client.post('/api/v1/assignments',json=assignment,headers=admin)
        assert response.status_code==200,response.text
        for teacher,score in zip(teachers[:2],[5,15]):
            for _ in range(8):
                task=client.post('/api/v1/tasks/claim',json=scope,headers=teacher[1]).json()
                result=client.post('/api/v1/tasks/'+task['id']+'/score',json={'score':score,'idempotency_key':str(uuid.uuid4())},headers=teacher[1])
                assert result.status_code==200,result.text
        for teacher,expected in zip(teachers[2:],[4,4]):
            progress=client.get('/api/v1/review-progress',params=scope,headers=teacher[1]).json()
            assert progress['my_total']==expected
