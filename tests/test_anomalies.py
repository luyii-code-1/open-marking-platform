from uuid import uuid4

from fastapi.testclient import TestClient
from server import db
from server.main import app


def test_configurable_anomalies_pair_details_acknowledgement_and_bulk(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        account={'username':'admin','password':'administrator-password','name':'管理员'}
        client.post('/api/v1/auth/bootstrap',json=account)
        headers={'Authorization':'Bearer '+client.post('/api/v1/auth/login',json=account).json()['token']}
        with db.connect() as connection:
            project=db.put(connection,'projects',{'name':'期中考'})
            subject=db.put(connection,'subjects',{'name':'数学','project_id':project['id']})
            group=db.put(connection,'groups',{'name':'高一','subject_id':subject['id']})
            questions=[{'id':str(uuid4()),'number':i*2+1,'type':'single','points':3,'answer':['A']} for i in range(7)]
            template=db.put(connection,'templates',{'group_id':group['id'],'questions':questions,'sides':1,'status':'published'})
            group['template_id']=template['id'];db.put(connection,'groups',group)
            student=db.put(connection,'students',{'name':'张同学','candidate_number':'001','class_id':'class'})
            batch=db.put(connection,'scan-batches',{'group_id':group['id'],'template_id':template['id'],'status':'front','room':'考场1'})
            page=db.put(connection,'pages',{'batch_id':batch['id'],'side':'front','sequence':1,'status':'recognized','candidate_number':'001','selections':{q['id']:['A'] if i<5 else ['A','B'] if i==5 else [] for i,q in enumerate(questions)}})
        path=f"/api/v1/groups/{group['id']}/anomaly-rules"
        defaults=client.get(path,headers=headers).json()
        assert not any(r['enabled'] for r in defaults.values())
        rules={'blank_answers':{'enabled':True,'min_count':1},'same_answer_run':{'enabled':True,'min_run':5},'invalid_single':{'enabled':True}}
        assert client.put(path,json=rules,headers=headers).json()['checked_submissions']==0
        assert client.post(f"/api/v1/scan-batches/{batch['id']}/pair",headers=headers).status_code==200
        issues=client.get('/api/v1/exceptions',params={'group_id':group['id'],'status':'open'},headers=headers).json()
        # Automatic objective blank/overmark/run patterns no longer open system exceptions.
        assert issues==[]
        with db.connect() as connection:
            submission=db.objects(connection,'submissions')[0]
            manual_issue=db.put(connection,'exceptions',{'group_id':group['id'],'batch_id':batch['id'],'page_id':page['id'],'submission_id':submission['id'],'kind':'manual','source':'manual','status':'open','reason':'人工抽查待核对'})
        detail=client.get(f"/api/v1/exceptions/{manual_issue['id']}",headers=headers).json()
        assert detail['context']['room']=='考场1' and detail['context']['student_name']=='张同学'
        assert detail['context']['template_id'] == template['id']
        assert detail['context']['batch_id'] == batch['id'] and detail['context']['batch_status'] == 'paired'
        assert detail['context']['page_id'] == page['id'] and detail['context']['submission_id'] == submission['id']
        assert detail['context']['task_id'] is None and detail['context']['group_frozen'] is False
        assert detail['pages'][0]['selections']['11']==['A','B']
        objective_path = f"/api/v1/groups/{group['id']}/objective-review"
        objective_detail = client.get(objective_path, params={'submission_id': submission['id']}, headers=headers)
        assert objective_detail.status_code == 200
        objective_rows = objective_detail.json()['students']
        assert [row['submission_id'] for row in objective_rows] == [submission['id']]
        assert objective_rows[0]['page_ids'] == [page['id']]
        assert objective_rows[0]['original_selections'][questions[5]['id']] == ['A','B']
        assert client.get(objective_path, params={'submission_id': str(uuid4())}, headers=headers).status_code == 404
        # An invalid item prevents every change in an atomic bulk operation.
        assert client.post('/api/v1/exceptions/resolve',json={'ids':[manual_issue['id'],str(uuid4())],'resolution':'人工核对'},headers=headers).status_code==404
        assert client.get(f"/api/v1/exceptions/{manual_issue['id']}",headers=headers).json()['exception']['status']=='open'
        assert client.post('/api/v1/results/publish',json={'group_id':group['id']},headers=headers).status_code==409
        assert client.post('/api/v1/exceptions/resolve',json={'ids':[manual_issue['id']],'resolution':'确认原始填涂，无需更正'},headers=headers).json()['resolved']==1
        assert client.put(path,json=rules,headers=headers).status_code==200
        assert client.get('/api/v1/exceptions',params={'status':'open'},headers=headers).json()==[]
        correction_path=f"/api/v1/submissions/{submission['id']}/objective"
        correction=client.put(correction_path,json={'reason':'核查浅色填涂','selections':{questions[5]['id']:['A'],questions[6]['id']:['B']}},headers=headers)
        assert correction.status_code==200,correction.text
        answers=client.get(correction_path,headers=headers).json()
        assert answers[5]['original']==['A','B'] and answers[5]['selected']==['A']
        assert client.get('/api/v1/results',params={'group_id':group['id']},headers=headers).json()[0]['total']==18
        invalid=client.put(correction_path,json={'reason':'核对','selections':{questions[0]['id']:['E']}},headers=headers)
        assert invalid.status_code==422
        rules['same_answer_run']['min_run']=4
        assert client.put(path,json=rules,headers=headers).status_code==200
        assert client.get('/api/v1/exceptions',params={'status':'open'},headers=headers).json()==[]
        assert client.put(path,json={},headers=headers).status_code==200
        assert client.get('/api/v1/exceptions',params={'status':'open'},headers=headers).json()==[]
        assert client.post('/api/v1/results/publish',json={'group_id':group['id']},headers=headers).status_code==200
        published_detail=client.get(f"/api/v1/exceptions/{manual_issue['id']}",headers=headers).json()['context']
        assert published_detail['group_frozen'] is True and published_detail['scans_purged'] is False
        assert client.put(path,json=rules,headers=headers).status_code==409
        assert client.put(correction_path,json={'reason':'核对','selections':{questions[0]['id']:[]}},headers=headers).status_code==409


def test_candidate_correction_clears_missing_information_flag(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        account={'username':'admin','password':'administrator-password','name':'管理员'}
        client.post('/api/v1/auth/bootstrap',json=account)
        headers={'Authorization':'Bearer '+client.post('/api/v1/auth/login',json=account).json()['token']}
        from server.anomalies import check_candidate
        with db.connect() as connection:
            group=db.put(connection,'groups',{'name':'组'})
            template=db.put(connection,'templates',{'group_id':group['id'],'candidate_length':3,'sides':1,'questions':[]})
            batch=db.put(connection,'scan-batches',{'group_id':group['id'],'template_id':template['id'],'status':'front'})
            db.put(connection,'students',{'name':'学生','class_id':'class','candidate_number':'001'})
            page=db.put(connection,'pages',{'batch_id':batch['id'],'side':'front','sequence':1,'candidate_number':'0?1','status':'recognized'})
            check_candidate(connection,page)
        open_issues=client.get('/api/v1/exceptions',params={'status':'open'},headers=headers).json()
        assert len(open_issues)==2 and {i['source'] for i in open_issues}=={'automatic','scan_identity'}
        response=client.put(f"/api/v1/pages/{page['id']}",json={'reason':'核对原始卷面','candidate_number':'001'},headers=headers)
        assert response.status_code==200,response.text
        assert client.get('/api/v1/exceptions',params={'status':'open'},headers=headers).json()==[]
        for invalid in ({'blank_answers':False},{'same_answer_run':{'enabled':True,'min_run':1}},{'unknown':{}}):
            assert client.put(f"/api/v1/groups/{group['id']}/anomaly-rules",json=invalid,headers=headers).status_code==422
