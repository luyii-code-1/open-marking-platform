from workflow_helpers import close_scanning
import json
import zipfile
from uuid import uuid4
import pytest
from fastapi.testclient import TestClient
from server import archive, db
from server.main import app
from server.conversion import apply,convert,import_table,validate_conversion


def test_csv_encoding_precision_numeric_duplicates_and_40_point_floor():
    config=import_table('原始分,赋分\r\n0,40\r\n50.00,72.555\r\n100,100'.encode('utf-8-sig'),'外表')
    assert config['table']['50']=='72.555' and convert(50,config)==72.56
    assert import_table('原始分\t赋分\n0\t40\n50\t70'.encode('gb18030'),'粘贴')['table']['50']=='70'
    for source in ('原始分,赋分\n50,70\n50.0,71','原始分,赋分\n0,39','原始分,赋分\n0,50\n50,40','原始分,赋分\n1e-200,40','原始分,赋分\nNaN,40','原始分,赋分\n10,70,extra'):
        with pytest.raises(ValueError):import_table(source.encode(),'错误表')
    with pytest.raises(ValueError):validate_conversion({'mode':'table','table':{'1':50,'1.0':51}})


def test_percentile_ties_absence_null_and_boundary_policy():
    config={'mode':'percentile','precision':0,'segments':[{'min':0,'max':100,'target_min':40,'target_max':100}]}
    rows=[{'total':50,'status':'completed'},{'total':50,'status':'completed'},{'total':100,'status':'completed'},{'total':0,'status':'absent'},{'total':None,'status':'unscanned'}]
    apply(rows,config)
    assert [r.get('converted_score') for r in rows]==[60,60,90,0,None]
    segmented={'mode':'segments','segments':[{'min':0,'max':50,'target_min':40,'target_max':70},{'min':50,'max':100,'target_min':80,'target_max':100}]}
    assert convert(50,segmented)==70 and convert(50,{**segmented,'boundary':'upper'})==80
    for invalid in ({'precision':3},{'precision':True},{'boundary':'unknown'}):
        with pytest.raises(ValueError):validate_conversion({**config,**invalid})


def test_conversion_import_edit_coverage_publish_snapshot_and_revision_guard(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        account={'username':'admin','password':'administrator-password','name':'管理员'}
        client.post('/api/v1/auth/bootstrap',json=account)
        headers={'Authorization':'Bearer '+client.post('/api/v1/auth/login',json=account).json()['token']}
        with db.connect() as connection:
            project=db.put(connection,'projects',{'name':'考试'})
            subject=db.put(connection,'subjects',{'project_id':project['id'],'name':'化学'})
            group=db.put(connection,'groups',{'subject_id':subject['id'],'name':'组'})
            q={'id':str(uuid4()),'number':1,'type':'single','points':50,'answer':['A']}
            template=db.put(connection,'templates',{'group_id':group['id'],'questions':[q]})
            students=[db.put(connection,'students',{'name':f'学生{i}','candidate_number':str(i),'class_id':'class'}) for i in range(3)]
            roster=db.put(connection,'rosters',{'group_id':group['id'],'students':students})
            group.update(template_id=template['id'],roster_id=roster['id']);db.put(connection,'groups',group)
            for index,status in enumerate(('ready','absent')):
                student=students[index];db.put(connection,'submissions',{'group_id':group['id'],'template_id':template['id'],'student_id':student['id'],'student_snapshot':student,'candidate_number':student['candidate_number'],'pages':[],'objective_overrides':{q['id']:['A']},'status':status})
        config={'name':'对照表','mode':'table','precision':2,'table':{'0':40}}
        incomplete=client.post('/api/v1/score-conversions',json=config,headers=headers).json()
        binding=f"/api/v1/groups/{group['id']}/conversion"
        assert client.put(binding,json={'conversion_id':incomplete['id']},headers=headers).status_code==422
        csv='原始分,赋分\n0,40\n50,72.555\n'
        with db.connect() as connection:before=len(db.objects(connection,'score-conversions'))
        preview=client.post('/api/v1/score-conversions/import-preview',data={'name':'外部表','precision':'2'},files={'file':('table.csv',csv.encode('utf-8-sig'),'text/csv')},headers=headers)
        assert preview.status_code==200,preview.text
        assert preview.json()['row_count']==2
        with db.connect() as connection:assert len(db.objects(connection,'score-conversions'))==before
        saved=client.post('/api/v1/score-conversions',json=preview.json()['config'],headers=headers).json()
        assert saved['revision']==1
        assert client.put(binding,json={'conversion_id':saved['id']},headers=headers).status_code==200
        edit={**preview.json()['config'],'table':{'0':40,'50':75},'base_revision':1,'reason':'校方修订'}
        changed=client.put(f"/api/v1/score-conversions/{saved['id']}",json=edit,headers=headers)
        assert changed.status_code==200 and changed.json()['revision']==2
        assert client.put(f"/api/v1/score-conversions/{saved['id']}",json=edit,headers=headers).status_code==409
        rows=client.get('/api/v1/results',params={'group_id':group['id']},headers=headers).json()
        assert [r.get('converted_score') for r in rows]==[75,0,None]
        close_scanning(client,group['id'],headers)
        published=client.post('/api/v1/results/publish',json={'group_id':group['id'],'force_unscanned':True,'reason':'先发布已完成成绩'},headers=headers)
        assert published.status_code==200,published.text
        assert published.json()['conversion_snapshot']['revision']==2
        assert client.put(f"/api/v1/score-conversions/{saved['id']}",json={**edit,'base_revision':2},headers=headers).status_code==409
        # The published definition stays fixed even if the live record is externally changed.
        with db.connect() as connection:
            live=db.get(connection,saved['id']);live['table']['50']=90;db.put(connection,'score-conversions',live)
        assert client.get('/api/v1/results',params={'group_id':group['id']},headers=headers).json()[0]['converted_score']==75
        analysis=client.get('/api/v1/analysis/group',params={'group_id':group['id'],'metric':'converted'},headers=headers).json()
        assert analysis['full_score']==75 and analysis['summary']['average']==75
        archived=client.post(f"/api/v1/projects/{project['id']}/archive",headers=headers)
        assert archived.status_code==200,archived.text
        with zipfile.ZipFile(tmp_path/'archives'/(archived.json()['id']+'.zip')) as package:
            assert json.loads(package.read('data.json'))=={'format':'omp-project-files-1','project_id':project['id']}
        with db.connect() as connection:
            _,_,full=archive.collect(connection,project['id'],include_business=True)
            records=full['records']
            assert any(r['kind']=='score-conversions' and r['data']['id']==saved['id'] for r in records)
            frozen=next(r['data'] for r in records if r['data']['id']==group['id'])
            assert frozen['conversion_snapshot']['table']['50']==75
        teacher={'username':'teacher','password':'teacher-password','name':'教师'}
        client.post('/api/v1/users',json=teacher,headers=headers)
        token=client.post('/api/v1/auth/login',json=teacher).json()['token']
        assert client.post('/api/v1/score-conversions/import-preview',files={'file':('table.csv',csv.encode())},headers={'Authorization':'Bearer '+token}).status_code==403


def test_conversion_references_and_safe_soft_deletion(tmp_path, monkeypatch):
    from server.dependencies import require

    monkeypatch.setattr(db, 'ROOT', tmp_path / 'data')
    with TestClient(app) as client:
        account = {'username': 'admin', 'name': '管理员', 'password': 'admin-password'}
        client.post('/api/v1/auth/bootstrap', json=account)
        headers = {'Authorization': 'Bearer ' + client.post('/api/v1/auth/login', json=account).json()['token']}
        manager = {'username': 'manager1', 'name': '管理教师', 'role': 'manager', 'password': 'manager-password'}
        client.post('/api/v1/users', json=manager, headers=headers)
        manager_headers = {'Authorization': 'Bearer ' + client.post('/api/v1/auth/login', json=manager).json()['token']}

        scheme_body = {'name': '可删分段方案', 'mode': 'segments', 'precision': 2, 'boundary': 'lower',
                       'segments': [{'min': 0, 'max': 100, 'target_min': 40, 'target_max': 100}]}
        scheme = client.post('/api/v1/score-conversions', json=scheme_body, headers=headers).json()
        sid = scheme['id']

        # Manager cannot list score-conversions, query references, or delete.
        assert client.get('/api/v1/score-conversions', headers=manager_headers).status_code == 403
        assert client.get(f'/api/v1/score-conversions/{sid}/references', headers=manager_headers).status_code == 403
        assert client.delete(f'/api/v1/score-conversions/{sid}?base_revision=1', headers=manager_headers).status_code == 403

        project = client.post('/api/v1/projects', json={'name': '月考'}, headers=headers).json()
        subject = client.post('/api/v1/subjects', json={'project_id': project['id'], 'name': '数学'}, headers=headers).json()
        grade = client.post('/api/v1/grades', json={'name': '高一'}, headers=headers).json()
        group = client.post('/api/v1/groups', json={'subject_id': subject['id'], 'name': 'A卷', 'grade_id': grade['id']}, headers=headers).json()

        assert client.put('/api/v1/conversion-bindings', json={'kind': 'groups', 'id': group['id'], 'mode': 'inherit'}, headers=headers).status_code == 200

        # 1. Project-level binding (inherited by group) blocks deletion and reports project + group.
        assert client.put('/api/v1/conversion-bindings', json={'kind': 'projects', 'id': project['id'], 'mode': 'override', 'conversion_id': sid}, headers=headers).status_code == 200
        refs = client.get(f'/api/v1/score-conversions/{sid}/references', headers=headers).json()
        assert refs['in_use'] and not refs['deletable']
        assert {r['kind'] for r in refs['references']} >= {'project', 'group'}
        inherited = next(r for r in refs['references'] if r.get('group_id') == group['id'])
        assert (inherited['target_kind'], inherited['target_section'], inherited['project_id']) == ('project', 'conversions', project['id'])
        assert client.delete(f'/api/v1/score-conversions/{sid}?base_revision=1', headers=headers).status_code == 409

        # 2. Unbind project, bind subject.grade_conversions -> still blocked.
        assert client.put('/api/v1/conversion-bindings', json={'kind': 'projects', 'id': project['id'], 'mode': 'none'}, headers=headers).status_code == 200
        assert client.put('/api/v1/conversion-bindings', json={'kind': 'subjects', 'id': subject['id'], 'grade_id': grade['id'], 'mode': 'override', 'conversion_id': sid}, headers=headers).status_code == 200
        refs = client.get(f'/api/v1/score-conversions/{sid}/references', headers=headers).json()
        grade_ref = next(r for r in refs['references'] if r['kind'] == 'grade')
        assert (grade_ref['target_kind'], grade_ref['target_section'], grade_ref['subject_id'], grade_ref['grade_id']) == ('grade', 'conversions', subject['id'], grade['id'])
        assert client.delete(f'/api/v1/score-conversions/{sid}?base_revision=1', headers=headers).status_code == 409
        from uuid import uuid4
        removed_grade_id = str(uuid4())
        with db.connect() as conn:
            saved_subject = require(conn, subject['id'], 'subjects')
            saved_subject['grade_conversions'][removed_grade_id] = sid
            db.put(conn, 'subjects', saved_subject)
        refs = client.get(f'/api/v1/score-conversions/{sid}/references', headers=headers).json()
        assert any(r.get('grade_id') == removed_grade_id and r['target_kind'] == 'grade' for r in refs['references'])
        assert client.put('/api/v1/conversion-bindings', json={
            'kind': 'subjects', 'id': subject['id'], 'grade_id': removed_grade_id, 'mode': 'inherit',
        }, headers=headers).status_code == 200

        # 3. Unbind grade, bind legacy group directly (conversion_mode=None, conversion_id=sid) -> still blocked.
        assert client.put('/api/v1/conversion-bindings', json={'kind': 'subjects', 'id': subject['id'], 'grade_id': grade['id'], 'mode': 'inherit'}, headers=headers).status_code == 200
        with db.connect() as conn:
            legacy_group = require(conn, group['id'], 'groups')
            legacy_group['conversion_mode'] = None
            legacy_group['conversion_id'] = sid
            db.put(conn, 'groups', legacy_group)
        refs = client.get(f'/api/v1/score-conversions/{sid}/references', headers=headers).json()
        assert any(r['kind'] == 'group' for r in refs['references'])
        assert client.delete(f'/api/v1/score-conversions/{sid}?base_revision=1', headers=headers).status_code == 409

        # 4. Frozen group with anomalous conversion_mode='none' but conversion_id=sid -> still blocked!
        with db.connect() as conn:
            frozen_group = require(conn, group['id'], 'groups')
            frozen_group['frozen'] = True
            frozen_group['conversion_mode'] = 'none'
            frozen_group['conversion_id'] = sid
            db.put(conn, 'groups', frozen_group)
        refs = client.get(f'/api/v1/score-conversions/{sid}/references', headers=headers).json()
        frozen_ref = next(r for r in refs['references'] if r.get('group_id') == group['id'])
        assert frozen_ref['frozen'] and (frozen_ref['target_kind'], frozen_ref['target_section']) == ('group', 'results')
        assert client.delete(f'/api/v1/score-conversions/{sid}?base_revision=1', headers=headers).status_code == 409

        # 5. Unfreeze and unbind group -> now unreferenced; missing/stale revision rejected, current revision soft-deletes.
        with db.connect() as conn:
            clean_group = require(conn, group['id'], 'groups')
            clean_group['frozen'] = False
            db.put(conn, 'groups', clean_group)
        assert client.put('/api/v1/conversion-bindings', json={'kind': 'groups', 'id': group['id'], 'mode': 'none'}, headers=headers).status_code == 200
        refs = client.get(f'/api/v1/score-conversions/{sid}/references', headers=headers).json()
        assert not refs['in_use'] and refs['deletable']
        assert client.delete(f'/api/v1/score-conversions/{sid}', headers=headers).status_code == 422
        assert client.delete(f'/api/v1/score-conversions/{sid}?base_revision=999', headers=headers).status_code == 409
        deleted = client.delete(f"/api/v1/score-conversions/{sid}?base_revision={refs['revision']}", headers=headers)
        assert deleted.status_code == 200 and deleted.json()['status'] == 'deleted'
        assert all(item['id'] != sid for item in client.get('/api/v1/score-conversions', headers=headers).json())
        assert client.delete(f'/api/v1/score-conversions/{sid}?base_revision=1', headers=headers).status_code == 404
        with db.connect() as conn:
            audit_row = conn.execute("SELECT action FROM audit WHERE object_id=? ORDER BY rowid DESC LIMIT 1", (sid,)).fetchone()
            assert audit_row and audit_row['action'] == 'delete'
            from server.identifiers import IdentifierConflict
            with pytest.raises(IdentifierConflict):
                db.put(conn, 'score-conversions', {'id': sid, 'name': '复用编号'})
