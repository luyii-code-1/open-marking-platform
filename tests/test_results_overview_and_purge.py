import io
from fastapi.testclient import TestClient
from openpyxl import load_workbook
from server import db,jobs,storage
from server.main import app
from test_archive_release import seed


def test_file_management_rejects_direct_purge_without_browser_archive(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        headers, project, page, task, *_ = seed(client, tmp_path)
        base = f"/api/v1/projects/{project['id']}"
        for endpoint in ('release-preview', 'release-preview-jobs'):
            response = client.post(f'{base}/{endpoint}', json={'action': 'purge', 'mode': 'all'}, headers=headers)
            assert response.status_code == 422, response.text
        assert (tmp_path / 'pages' / (page['id'] + '.image')).exists()
        with db.connect() as connection:
            assert db.get(connection, task['id'], 'tasks')['score_cents'] == 800


def test_result_overview_uses_completed_papers_and_preserves_visibility(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        headers,project,page,task,template,*_=seed(client,tmp_path)
        with db.connect() as connection:
            group=db.get(connection,template['group_id'],'groups')
            student=db.put(connection,'students',{'name':'待评学生','candidate_number':'002','class_id':'class'})
            db.put(connection,'submissions',{'group_id':group['id'],'template_id':template['id'],'student_id':student['id'],'candidate_number':'002','pages':[page['id']],'status':'ready'})
        rows=client.get('/api/v1/analysis/overview',headers=headers).json()['scopes']
        subject=next(row for row in rows if row['kind']=='subject')
        assert subject['average']==8 and subject['analyzed']==1 and subject['pending']==1 and subject['records']==2
        assert subject['score_rate']==80 and {row['kind'] for row in rows}=={'card','subject','grade','class'}
        response=client.get('/api/v1/analysis/overview/export',params={'scope_ids':subject['id'],'format':'xlsx'},headers=headers)
        assert response.status_code==200 and load_workbook(io.BytesIO(response.content)).active.max_row==2
        detail_params={'project_id':project['id'],'scope_id':subject['id'],'group_id':group['id']}
        detail=client.get('/api/v1/analysis/overview/detail',params=detail_params,headers=headers)
        assert detail.status_code==200 and len(detail.json()['students'])==2
        assert {r['status'] for r in detail.json()['students']}=={'pending','completed'}
        assert {r['group_id'] for r in detail.json()['students']}=={group['id']}
        assert client.get('/api/v1/analysis/overview',params={'group_id':'other'},headers=headers).json()['scopes']==[]
        person={'username':'teacher','password':'teacher-password','name':'教师'}
        client.post('/api/v1/users',headers=headers,json=person)
        teacher={'Authorization':'Bearer '+client.post('/api/v1/auth/login',json=person).json()['token']}
        assert client.get('/api/v1/analysis/overview/detail',params=detail_params,headers=teacher).status_code==404
        assert client.get('/api/v1/analysis/overview',headers=teacher).json()['scopes']==[]
        assert client.get('/api/v1/analysis/overview/export',params={'scope_ids':subject['id']},headers=teacher).status_code==403
