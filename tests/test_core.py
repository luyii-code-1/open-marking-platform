from server.scoring import objective_score,final_score


def test_scoring_boundaries():
    assert objective_score(['A'],['A'],3)==300
    assert objective_score(['A','B'],['A'],3)==0
    assert objective_score(['A'],['A','B'],4,{'mode':'partial','partial_points':2})==200
    assert objective_score(['A','C'],['A','B'],4,{'mode':'per_option','correct_points':1,'wrong_penalty':2})==0
    # 6分3答案按比例给分：选A得2分，选AB得4分，全对得6分，含错选或空白得0分
    assert objective_score(['A'],['A','B','C'],6,{'mode':'proportional'})==200
    assert objective_score(['A','B'],['A','B','C'],6,{'mode':'proportional'})==400
    assert objective_score(['A','B','C'],['A','B','C'],6,{'mode':'proportional'})==600
    assert objective_score(['A','D'],['A','B','C'],6,{'mode':'proportional'})==0
    assert objective_score([],['A','B','C'],6,{'mode':'proportional'})==0
    # 同卷2答案/4答案在proportional模式下自动按比例适配
    assert objective_score(['A'],['A','B'],6,{'mode':'proportional'})==300
    assert objective_score(['A'],['A','B','C','D'],6,{'mode':'proportional'})==150
    # 5分3答案的各类取整方式
    assert objective_score(['A'],['A','B','C'],5,{'mode':'proportional','rounding':'exact'})==167
    assert objective_score(['A'],['A','B','C'],5,{'mode':'proportional','rounding':'floor_half'})==150
    assert objective_score(['A'],['A','B','C'],5,{'mode':'proportional','rounding':'floor_int'})==100
    assert objective_score(['A'],['A','B','C'],5,{'mode':'proportional','rounding':'round_half'})==150
    assert objective_score(['A'],['A','B','C'],5,{'mode':'proportional','rounding':'round_int'})==200
    assert objective_score(['A','B'],['A','B','C'],5,{'mode':'proportional','rounding':'floor_int'})==300
    assert objective_score(['A','B','C'],['A','B','C'],5,{'mode':'proportional','rounding':'floor_int'})==500
    # 按选对个数分档给分
    tiered={'mode':'tiered','scores':{'1':2,'2':4}}
    assert objective_score(['A'],['A','B','C'],6,tiered)==200
    assert objective_score(['A','C'],['A','B','C'],6,tiered)==400
    assert objective_score(['A','B','C'],['A','B','C'],6,tiered)==600
    assert objective_score(['A','D'],['A','B','C'],6,tiered)==0
    assert objective_score(['A','B'],['A','B','C'],6,{'mode':'tiered','scores':{'1':1}})==0
    assert objective_score(['A'],['A','B','C'],6,{'mode':'tiered','scores':{'1':9}})==600
    assert final_score([1000,1200],'double',2)==1100
    assert final_score([1000,1201],'double',2) is None
    assert final_score([1000,1300,1250],'double',2)==1250


def test_auth_and_persistence(tmp_path,monkeypatch,bootstrap_token):
    from server import db
    from server.main import app
    from fastapi.testclient import TestClient
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        assert client.get('/api/v1/projects').status_code==401
        account={'username':'admin','password':'test-password-123','name':'管理员'}
        assert client.get('/api/v1/auth/bootstrap-status').json()=={'available':True}
        assert client.post('/api/v1/auth/bootstrap',json=account,headers={}).status_code==403
        monkeypatch.delenv('OMP_BOOTSTRAP_TOKEN')
        assert client.post('/api/v1/auth/bootstrap',json=account).status_code==403
        monkeypatch.setenv('OMP_BOOTSTRAP_TOKEN',bootstrap_token)
        assert client.post('/api/v1/auth/bootstrap',json=account).status_code==200
        assert client.get('/api/v1/auth/bootstrap-status').json()=={'available':False}
        assert client.post('/api/v1/auth/bootstrap',json=account).status_code==409
        token=client.post('/api/v1/auth/login',json=account).json()['token']
        headers={'Authorization':'Bearer '+token}
        project=client.post('/api/v1/projects',json={'name':'考试'},headers=headers).json()
        assert client.get('/api/v1/projects',headers=headers).json()[0]['id']==project['id']
        assert client.post('/api/v1/subjects',json={'project_id':'missing','name':'数学'},headers=headers).status_code==404
        teacher={'username':'teacher','password':'teacher-password-123','name':'教师','role':'teacher'}
        assert client.post('/api/v1/users',json=teacher,headers=headers).status_code==200
        teacher_token=client.post('/api/v1/auth/login',json=teacher).json()['token']
        assert client.get('/api/v1/users',headers={'Authorization':'Bearer '+teacher_token}).status_code==403


def test_password_login_enforces_shared_limits(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from server import db, rate_limit
    from server.main import app
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    monkeypatch.setattr(rate_limit, 'PASSWORD_ACCOUNT_LIMIT', 1)
    with TestClient(app) as first, TestClient(app) as second:
        account = {'username': 'admin', 'password': 'test-password-123', 'name': '管理员'}
        first.post('/api/v1/auth/bootstrap', json=account).raise_for_status()
        first.post('/api/v1/auth/login', json=account).raise_for_status()
        assert first.post('/api/v1/auth/login', json={**account, 'password': 'incorrect'}).status_code == 401
        limited = second.post('/api/v1/auth/login', json=account)
        assert limited.status_code == 429 and int(limited.headers['Retry-After']) > 0
