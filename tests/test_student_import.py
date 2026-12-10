import io
import json
from fastapi.testclient import TestClient
from server import db
from server.main import app
from tests.test_templates import setup


def test_bulk_student_import_conflict_policies(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        headers=setup(client)
        with db.connect() as c:
            grade=db.put(c,'grades',{'name':'高一','archived':False})
        options={'sheets':['CSV'],'mapping':{'candidate_number':'考号','name':'姓名','class_name':'班级'},'grade_id':grade['id'],'conflicts':'block'}
        def post(action,data,auth=headers):
            return client.post('/api/v1/student-import/'+action,headers=auth,files={'file':('class.csv',('考号,姓名,班级\n'+data).encode())},data={'options':json.dumps(options)})
        first='000000001,甲,01\n000000002,乙,1班\n000000001,甲,01'
        assert post('preview',first,{}).status_code==401
        info=post('preview',first).json()
        assert (info['new'],info['classes'],info['duplicates'])==(2,1,1)
        with db.connect() as c: assert not db.objects(c,'classes')
        assert post('commit',first).json()['new']==2
        changed='000000001,丙,02\n000000003,丁,03'
        assert post('commit',changed).status_code==409
        with db.connect() as c:
            assert len(db.objects(c,'classes'))==1 and len(db.objects(c,'students'))==2
            student_id=next(s['id'] for s in db.objects(c,'students') if s['candidate_number']=='000000001')
        options['conflicts']='skip'
        assert post('commit',changed).json()['skipped']==1
        options['conflicts']='update'
        assert post('commit',changed).json()['updated']==1
        assert post('commit',changed).json()['skipped']==2
        with db.connect() as c:assert db.get(c,student_id)['name']=='丙'
        assert post('commit','001,甲,4\n001,乙,4').status_code==409


def test_school_column_resolves_same_named_classes(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        headers = setup(client)
        with db.connect() as connection:
            grade = db.put(connection, 'grades', {'name': '高一'})
            db.put(connection, 'tags', {'category': 'school', 'name': '甲校'})
            first_class = db.put(connection, 'classes', {'name': '1班', 'grade_id': grade['id'], 'tags': ['甲校']})
        options = {'sheets': ['CSV'], 'grade_id': grade['id'], 'mapping': {
            'candidate_number': '考号', 'name': '姓名', 'class_name': '班级', 'school': '学校',
        }}

        def upload(action, row):
            return client.post('/api/v1/student-import/' + action, headers=headers, data={'options': json.dumps(options)},
                               files={'file': ('students.csv', ('考号,姓名,班级,学校\n' + row).encode('utf-8'))})

        preview = upload('preview', '001,学生,高一01班,乙校').raise_for_status().json()
        assert preview['can_import'] and preview['classes'] == 1
        upload('commit', '001,学生,高一01班,乙校').raise_for_status()
        assert upload('preview', '002,学生,1班,甲校').raise_for_status().json()['classes'] == 0
        assert not upload('preview', '003,学生,1班,').raise_for_status().json()['can_import']
        with db.connect() as connection:
            pupil = db.find(connection, 'students', candidate_number='001')[0]
            new_class = db.get(connection, pupil['class_id'], 'classes')
            assert new_class['id'] != first_class['id'] and new_class['tags'] == ['乙校']
