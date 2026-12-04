import json
import multiprocessing
from uuid import uuid4
import pytest
from fastapi.testclient import TestClient
from server import db
from server.main import app
from server.identifiers import IdentifierConflict


def start_database(root,barrier,api):
    db.ROOT=root
    barrier.wait(timeout=45)
    db.initialize()
    if api:
        from server.school import migrate
        migrate()


@pytest.mark.parametrize('populated',[False,True],ids=['empty','existing'])
def test_simultaneous_api_and_worker_startup(tmp_path,populated):
    if populated:
        db.initialize(tmp_path)
        question=str(uuid4())
        with db.connect(tmp_path) as con:
            cls=db.put(con,'classes',{'name':'保留的班级','grade':'高一'})
            template=db.put(con,'templates',{'questions':[{'id':question}]})
            db.put(con,'templates',{**template,'questions':[]})
    context=multiprocessing.get_context('spawn');barrier=context.Barrier(3)
    processes=[context.Process(target=start_database,args=(tmp_path,barrier,api)) for api in (True,True,False)]
    try:
        for process in processes:process.start()
        for process in processes:
            process.join(75)
            assert process.exitcode==0
    finally:
        for process in processes:
            if process.is_alive():process.terminate();process.join()
    with db.connect(tmp_path) as con:
        assert con.execute("SELECT COUNT(*) FROM schema_migrations WHERE name='postgres-v1'").fetchone()[0]==1
        assert con.execute("SELECT COUNT(*) FROM schema_migrations WHERE name='drop-identifiers-v1'").fetchone()[0]==1
        assert con.execute('SELECT COUNT(*) FROM scanned_groups').fetchone()[0]==0
        if populated:
            assert con.execute("SELECT to_regclass(current_schema()||'.identifiers')").fetchone()[0] is None
            assert db.get(con,template['id'])['questions']==[]
            grades=db.objects(con,'grades')
            assert len(grades)==1 and db.get(con,cls['id'])['grade_id']==grades[0]['id']


def test_template_scoped_question_ids_and_transactional_edits(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        account={'username':'admin','password':'administrator-password','name':'管理员'}
        client.post('/api/v1/auth/bootstrap',json=account)
        login=client.post('/api/v1/auth/login',json=account).json()
        headers={'Authorization':'Bearer '+login['token']}
        with db.connect() as connection:
            project=db.put(connection,'projects',{'name':'考试'})
            subject=db.put(connection,'subjects',{'name':'语文','project_id':project['id']})
            group=db.put(connection,'groups',{'name':'组','subject_id':subject['id']})
        question={'id':str(uuid4()),'number':1,'type':'subjective','points':10,'regions':[]}
        body={'name':'草稿','group_id':group['id'],'paper':'A4','sides':1,'questions':[question]}
        def create(value):return client.post('/api/v1/templates',json=value,headers=headers)
        saved=create(body);assert saved.status_code==200,saved.text
        tid=saved.json()['id'];url='/api/v1/templates/'+tid
        copied=create(body)
        assert copied.status_code==200 and copied.json()['id']!=tid
        assert copied.json()['questions'][0]['id']==question['id']
        assert create({**body,'questions':[question,question]}).status_code==409
        assert create({**body,'questions':[None]}).status_code==422
        assert create({**body,'questions':[{**question,'id':'invalid'}]}).status_code==422
        edited=client.put(url,json={'questions':[question],'name':'编辑原题'},headers=headers)
        assert edited.status_code==200
        version=edited.json()['draft_version']
        unused=str(uuid4())
        failed=client.put(url,json={'draft_version':version,'questions':[{**question,'id':unused},{**question,'id':unused,'number':2}]},headers=headers)
        assert failed.status_code==409
        with db.connect() as connection:
            assert db.get(connection,tid)['questions']==[question]
        copied=create({**body,'name':'副本','questions':[{**question,'id':str(uuid4())}]})
        assert copied.status_code==200
        removed=client.put(url,json={'draft_version':version,'questions':[]},headers=headers)
        assert removed.status_code==200
        restored=client.put(url,json={'draft_version':removed.json()['draft_version'],'questions':[question]},headers=headers)
        assert restored.status_code==200
    db.initialize()
    with db.connect() as connection:
        assert db.get(connection,tid)['questions'][0]['id']==question['id']


def test_deleted_business_record_keeps_object_id_reserved(tmp_path,monkeypatch):
    from server.identifiers import InvalidIdentifier
    monkeypatch.setattr(db,'ROOT',tmp_path)
    db.initialize()
    with db.connect() as connection:
        obj=db.put(connection,'groups',{'name':'组'})
    for invalid in ('invalid',str(uuid4()).upper()):
        with pytest.raises(InvalidIdentifier), db.connect() as connection:
            db.put(connection,'groups',{'id':invalid})
    with pytest.raises(IdentifierConflict), db.connect() as connection:
        db.put(connection,'subjects',{'id':obj['id']})
    with db.connect() as connection:
        connection.execute('UPDATE objects SET deleted=1 WHERE id=?',(obj['id'],))
    with pytest.raises(IdentifierConflict), db.connect() as connection:
        db.put(connection,'groups',obj)


def test_legacy_identifier_registry_migration_preserves_template_history(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path)
    db.initialize()
    question=str(uuid4())
    with db.connect() as connection:
        template=db.put(connection,'templates',{'questions':[{'id':question}]})
        db.put(connection,'templates',{**template,'questions':[]})
        connection.execute('CREATE TABLE identifiers(id text PRIMARY KEY, retired integer)')
        connection.execute('INSERT INTO identifiers VALUES(?,1)',(question,))
        connection.execute("DELETE FROM schema_migrations WHERE name='drop-identifiers-v1'")
    db.initialize()
    db.initialize()
    with db.connect() as connection:
        assert connection.execute("SELECT to_regclass(current_schema()||'.identifiers')").fetchone()[0] is None
        entries=[json.loads(row[0]) for row in connection.execute('SELECT body FROM audit WHERE object_id=? ORDER BY rowid',(template['id'],))]
        assert [entry['questions'] for entry in entries]==[[{'id':question}],[]]


def test_account_events_record_actor_without_password_or_token(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        account={'username':'admin','password':'administrator-password','name':'管理员'}
        client.post('/api/v1/auth/bootstrap',json=account)
        login=client.post('/api/v1/auth/login',json=account).json()
        headers={'Authorization':'Bearer '+login['token']}
        user=client.post('/api/v1/users',json={'username':'teacher','password':'teacher-password','name':'教师'},headers=headers).json()
        assert client.post('/api/v1/auth/logout',headers=headers).status_code==200
        with db.connect() as connection:
            events=db.objects(connection,'account-events')
            assert {e['action'] for e in events}=={'bootstrap','login','created','logout'}
            created=next(e for e in events if e['action']=='created')
            audit=connection.execute('SELECT actor,body FROM audit WHERE object_id=?',(created['id'],)).fetchone()
            assert audit['actor']==login['user']['id'] and created['user_id']==user['id']
            serialized=json.dumps([dict(r) for r in connection.execute('SELECT * FROM audit')])
            for secret in (account['password'],'teacher-password',login['token']):assert secret not in serialized
