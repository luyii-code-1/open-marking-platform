import io
import json
import zipfile
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from server import db
from server.main import app
from server.conversion import convert,validate_conversion


def test_conversion_rounding_and_boundaries():
    config={'mode':'segments','segments':[{'min':0,'max':100,'target_min':40,'target_max':100}]}
    assert convert(0,config)==40
    assert convert(100,config)==100
    assert convert(33.33,config)==60
    assert convert(50,{'mode':'table','table':{'50':72.5}})==72.5
    with pytest.raises(ValueError): convert(51,{'mode':'table','table':{'50':72.5}})
    with pytest.raises(ValueError): validate_conversion({'segments':[]})
    with pytest.raises(ValueError): validate_conversion({'segments':[{'min':0,'max':10,'target_min':40,'target_max':50},{'min':9,'max':20,'target_min':50,'target_max':60}]})


def test_archive_scopes_project_and_backup_is_readable(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        account={'username':'admin','password':'long-admin-password','name':'管理员'}
        client.post('/api/v1/auth/bootstrap',json=account)
        headers={'Authorization':'Bearer '+client.post('/api/v1/auth/login',json=account).json()['token']}
        with db.connect() as connection:
            first=db.put(connection,'projects',{'name':'考试一'})
            db.put(connection,'projects',{'name':'考试二'})
            subject=db.put(connection,'subjects',{'project_id':first['id'],'name':'语文'})
            group=db.put(connection,'groups',{'subject_id':subject['id'],'name':'组'})
            batch=db.put(connection,'scan-batches',{'group_id':group['id']})
            page_id = str(uuid4())
            connection.executemany('INSERT INTO objects(id,kind,body) VALUES(?,?,?)', [
                (page_id, 'pages', json.dumps({'batch_id': batch['id']})),
                (str(uuid4()), 'api-docs-sessions', json.dumps({
                    'token_hash': 'docs-token', 'browser_hash': 'browser', 'expires_at': 0,
                })),
                (str(uuid4()), 'session-revocations', json.dumps({
                    'token_hash': 'revoked-token', 'reason': 'logout', 'expires_at': 0,
                })),
            ])
            directory=tmp_path/'pages'; directory.mkdir()
            (directory/(page_id+'.image')).write_bytes(b'image evidence')
        response=client.post('/api/v1/projects/'+first['id']+'/archive',headers=headers)
        assert response.status_code==200,response.text
        archive=response.json()
        download=client.get(archive['download_url'],headers=headers)
        assert download.status_code==200
        with zipfile.ZipFile(io.BytesIO(download.content)) as package:
            data=json.loads(package.read('data.json'))
            assert data == {'format': 'omp-project-files-1', 'project_id': first['id']}
            assert package.read('pages/'+page_id+'.image')==b'image evidence'
            assert {entry['path'] for entry in json.loads(package.read('manifest.json'))}=={'data.json','pages/'+page_id+'.image'}
        from server.archive import collect
        with db.connect() as connection:
            _, records, full_data = collect(connection, first['id'], include_business=True)
            ids = {r['data']['id'] for r in records}
            assert ids == {first['id'], subject['id'], group['id'], batch['id'], page_id}
            assert full_data['format'] == 'omp-project-2'
        backup=client.post('/api/v1/system/backup',headers=headers)
        assert backup.status_code==200
        from server.backups import inspect
        assert inspect(tmp_path/'backups'/backup.json()['filename'])['scores'] == backup.json()['counts']['scores']


def test_edit_student_updates_elective_tags_and_grade_transfer(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        account = {'username': 'admin', 'password': 'long-admin-password', 'name': '管理员'}
        assert client.post('/api/v1/auth/bootstrap', json=account).status_code in (200, 201)
        headers = {'Authorization': 'Bearer ' + client.post('/api/v1/auth/login', json=account).json()['token']}

        g1 = client.post('/api/v1/grades', json={'name': '高一'}, headers=headers).json()
        g2 = client.post('/api/v1/grades', json={'name': '高二'}, headers=headers).json()
        c1 = client.post('/api/v1/classes', json={'name': '1班', 'grade_id': g1['id']}, headers=headers).json()
        c2 = client.post('/api/v1/classes', json={'name': '1班', 'grade_id': g2['id']}, headers=headers).json()

        s1 = client.post('/api/v1/students', json={'name': '张三', 'candidate_number': '10001', 'class_id': c1['id']}, headers=headers).json()
        s2 = client.post('/api/v1/students', json={'name': '李四', 'candidate_number': '10002', 'class_id': c1['id']}, headers=headers).json()

        # 高一语文为必考，物理为选考（含张三、李四）
        assert client.put('/api/v1/electives', json={'grade_id': g1['id'], 'subject': '语文', 'kind': 'required', 'student_ids': []}, headers=headers).status_code == 200
        assert client.put('/api/v1/electives', json={'grade_id': g1['id'], 'subject': '物理', 'kind': 'elective', 'student_ids': [s1['id'], s2['id']]}, headers=headers).status_code == 200

        # 编辑张三：去掉物理，新增化学与技术（新科目自动建 subject-tags 和 electives），必考语文不受影响
        res = client.put(
            f"/api/v1/students/{s1['id']}",
            json={
                'name': '张三',
                'candidate_number': '10001',
                'class_id': c1['id'],
                'tags': ['走班'],
                'elective_subjects': ['化学', '技术'],
            },
            headers=headers,
        )
        assert res.status_code == 200, res.text

        electives = client.get('/api/v1/electives', headers=headers).json()
        by_key = {(e['grade_id'], e['subject']): e for e in electives}
        assert by_key[(g1['id'], '语文')]['kind_of_subject'] == 'required'
        assert by_key[(g1['id'], '物理')]['student_ids'] == [s2['id']]
        assert by_key[(g1['id'], '化学')]['student_ids'] == [s1['id']]
        assert by_key[(g1['id'], '技术')]['student_ids'] == [s1['id']]

        tag_map = client.get('/api/v1/tags/student-map', headers=headers).json()
        s1_tags = set(tag_map['by_student'].get(s1['id'], []))
        assert {'高一', '语文', '化学', '技术', '走班'} <= s1_tags
        assert '物理' not in s1_tags

        # 跨年级调班到高二，并修改选课为生物；高一的化学/技术应自动移除张三
        res2 = client.put(
            f"/api/v1/students/{s1['id']}",
            json={
                'name': '张三',
                'candidate_number': '10001',
                'class_id': c2['id'],
                'tags': ['走班'],
                'elective_subjects': ['生物'],
            },
            headers=headers,
        )
        assert res2.status_code == 200, res2.text

        electives2 = client.get('/api/v1/electives', headers=headers).json()
        by_key2 = {(e['grade_id'], e['subject']): e for e in electives2}
        assert by_key2[(g1['id'], '化学')]['student_ids'] == []
        assert by_key2[(g1['id'], '技术')]['student_ids'] == []
        assert by_key2[(g2['id'], '生物')]['student_ids'] == [s1['id']]

        tag_map2 = client.get('/api/v1/tags/student-map', headers=headers).json()
        s1_tags2 = set(tag_map2['by_student'].get(s1['id'], []))
        assert {'高二', '生物', '走班'} <= s1_tags2
        assert '化学' not in s1_tags2 and '技术' not in s1_tags2 and '语文' not in s1_tags2
