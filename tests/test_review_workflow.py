import time
from uuid import uuid4
import numpy as np
import pytest
from fastapi.testclient import TestClient
from server import db
from server.main import app
from test_allocation import setup,seed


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
