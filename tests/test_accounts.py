import base64
import hashlib
import json
import os
import cbor2
import pytest
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives import hashes
from fastapi.testclient import TestClient
from server import db, passkeys
from server.main import app


def login_admin(client):
    account={'username':'admin','name':'管理员','password':'administrator-password'}
    client.post('/api/v1/auth/bootstrap',json=account)
    token=client.post('/api/v1/auth/login',json=account).json()['token']
    return {'Authorization':'Bearer '+token}


def test_recovery_codes_are_single_use_and_change_password_revokes_sessions(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        headers=login_admin(client)
        codes=client.post('/api/v1/auth/recovery-codes',json={'password':'administrator-password'},headers=headers)
        assert codes.status_code==200
        code=codes.json()['codes'][0]
        with db.connect() as connection:
            assert all(code not in row['body'] for row in connection.execute('SELECT body FROM objects'))
        payload={'username':'admin','code':code,'new_password':'changed-password-123'}
        assert client.post('/api/v1/auth/recovery-reset',json={**payload,'new_password':'short'}).status_code==422
        assert client.post('/api/v1/auth/recovery-reset',json={**payload,'code':'incorrect-code'}).status_code==401
        assert client.get('/api/v1/auth/me',headers=headers).status_code==200
        reset=client.post('/api/v1/auth/recovery-reset',json=payload)
        assert reset.status_code==200 and 'token' not in reset.json()
        assert client.post('/api/v1/auth/recovery-reset',json=payload).status_code==401
        assert client.get('/api/v1/auth/me',headers=headers).status_code==401
        assert client.post('/api/v1/auth/login',json={'username':'admin','password':'administrator-password'}).status_code==401
        login=client.post('/api/v1/auth/login',json={'username':'admin','password':'changed-password-123'})
        assert login.status_code==200
        headers={'Authorization':'Bearer '+login.json()['token']}
        assert client.post('/api/v1/auth/password',json={'password':'changed-password-123','new_password':'another-password-123'},headers=headers).status_code==200
        assert client.get('/api/v1/auth/me',headers=headers).status_code==401
        with db.connect() as connection:
            assert all(payload['new_password'] not in row['body'] and code not in row['body'] for row in connection.execute('SELECT body FROM objects'))


def test_login_portal_permissions_do_not_issue_admin_session_to_teacher(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        headers=login_admin(client)
        teacher={'username':'teacher','name':'教师','password':'teacher-password-123','role':'teacher'}
        assert client.post('/api/v1/users',json=teacher,headers=headers).status_code==200
        with db.connect() as connection:before=connection.execute('SELECT COUNT(*) FROM sessions').fetchone()[0]
        assert client.post('/api/v1/auth/login',json={**teacher,'portal':'admin'}).status_code==403
        assert client.post('/api/v1/auth/login',json={**teacher,'portal':'system_admin'}).status_code==403
        assert client.post('/api/v1/auth/login',json={**teacher,'portal':'invalid'}).status_code==422
        assert client.post('/api/v1/auth/passkeys/login/options',headers={'Host':'localhost'},
                           json={'username':'teacher','portal':'admin'}).status_code==403
        with db.connect() as connection:assert connection.execute('SELECT COUNT(*) FROM sessions').fetchone()[0]==before
        response=client.post('/api/v1/auth/login',json={**teacher,'portal':'marking'})
        assert response.status_code==200 and response.json()['user']['role']=='teacher'
        assert client.get('/api/v1/users',headers={'Authorization':'Bearer '+response.json()['token']}).status_code==403
        for portal in ('admin','marking','system_admin'):
            assert client.post('/api/v1/auth/login',json={'username':'admin','password':'administrator-password','portal':portal}).status_code==200


def test_first_login_advice_is_optional_once_per_account(tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor

    monkeypatch.setattr(db, 'ROOT', tmp_path)
    monkeypatch.setenv('OMP_DOMAIN', 'exam.example')
    monkeypatch.setenv('OMP_RP_ID', 'exam.example')
    monkeypatch.setenv('OMP_WEBAUTHN_ORIGINS', 'https://exam.example')
    account = {'username': 'admin', 'name': '管理员', 'password': 'administrator-password'}
    with TestClient(app, base_url='https://exam.example') as client:
        client.post('/api/v1/auth/bootstrap', json=account).raise_for_status()
        failed = client.post('/api/v1/auth/login', json={**account, 'password': 'incorrect'})
        assert failed.status_code == 401 and 'login_advice' not in failed.json()
        with ThreadPoolExecutor(max_workers=2) as pool:
            sessions = list(pool.map(
                lambda _: client.post('/api/v1/auth/login', json=account).raise_for_status().json(),
                range(2),
            ))
        assert sorted(session['login_advice']['change_password'] for session in sessions) == [False, True]
        assert all(session['login_advice']['enable_passkey'] for session in sessions)
        headers = {'Authorization': 'Bearer ' + sessions[0]['token']}
        assert client.get('/api/v1/auth/me', headers=headers).status_code == 200
        assert 'login_advice' not in client.get('/api/v1/auth/session', headers=headers).raise_for_status().json()

        teacher = {'username': 'teacher', 'name': '教师', 'password': 'teacher-password-123'}
        client.post('/api/v1/users', json=teacher, headers=headers).raise_for_status()
        unsupported = client.post('https://unlisted.example/api/v1/auth/login', json=teacher).raise_for_status().json()
        assert unsupported['login_advice'] == {'change_password': True, 'enable_passkey': False}


def test_recovery_reset_code_cannot_be_used_twice_concurrently(tmp_path,monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        headers=login_admin(client)
        code=client.post('/api/v1/auth/recovery-codes',json={'password':'administrator-password'},headers=headers).json()['codes'][0]
        def reset(index):
            password=f'recovered-password-{index}'
            response=client.post('/api/v1/auth/recovery-reset',json={'username':'admin','code':code,'new_password':password})
            return response.status_code,password
        with ThreadPoolExecutor(max_workers=2) as pool:responses=list(pool.map(reset,range(2)))
        assert sorted(status for status,_ in responses)==[200,401]
        for status,password in responses:
            assert client.post('/api/v1/auth/login',json={'username':'admin','password':password}).status_code==(200 if status==200 else 401)


@pytest.mark.parametrize('role', ['admin', 'manager', 'teacher'])
def test_real_webauthn_signature_origin_and_replay_validation(tmp_path,monkeypatch,role):
    monkeypatch.setattr(db,'ROOT',tmp_path);monkeypatch.setenv('OMP_DOMAIN','localhost');monkeypatch.setenv('OMP_RP_ID','localhost');monkeypatch.setenv('OMP_WEBAUTHN_ORIGINS','https://localhost')
    def encoded(value):return base64.urlsafe_b64encode(value).rstrip(b'=').decode()
    key=ec.generate_private_key(ec.SECP256R1());public=key.public_key().public_numbers();credential_id=os.urandom(32)
    cose=cbor2.dumps({1:2,3:-7,-1:1,-2:public.x.to_bytes(32,'big'),-3:public.y.to_bytes(32,'big')})
    rp_hash=hashlib.sha256(b'localhost').digest()
    with TestClient(app,base_url='https://localhost') as client:
        credentials = {'username': role, 'password': os.urandom(16).hex()}
        account = {**credentials, 'name': role}
        if role == 'admin':
            client.post('/api/v1/auth/bootstrap', json=account).raise_for_status()
        else:
            client.post('/api/v1/users', json={**account, 'role': role}, headers=login_admin(client)).raise_for_status()

        def check_login(response):
            session = response.raise_for_status().json()
            assert session['user']['role'] == role
            headers = {'Authorization': 'Bearer ' + session['token']}
            assert client.get('/api/v1/auth/me', headers=headers).raise_for_status().json()['role'] == role
            assert client.get('/api/v1/users', headers=headers).status_code == (200 if role == 'admin' else 403)
            return headers

        password_login = client.post('/api/v1/auth/login', json=credentials)
        headers = check_login(password_login)
        assert password_login.json()['login_advice'] == {'change_password': True, 'enable_passkey': True}
        options=client.post('/api/v1/auth/passkeys/register/options',json={'password':credentials['password']},headers=headers).raise_for_status().json()
        client_data=json.dumps({'type':'webauthn.create','challenge':options['options']['challenge'],'origin':'https://localhost'}).encode()
        auth_data=rp_hash+b'\x45'+bytes(4)+bytes(16)+len(credential_id).to_bytes(2,'big')+credential_id+cose
        credential={'id':encoded(credential_id),'rawId':encoded(credential_id),'type':'public-key','response':{'clientDataJSON':encoded(client_data),'attestationObject':encoded(cbor2.dumps({'fmt':'none','attStmt':{},'authData':auth_data}))}}
        registered=client.post('/api/v1/auth/passkeys/register/verify',json={'challenge_id':options['challenge_id'],'credential':credential,'name':'测试密钥'},headers=headers)
        assert registered.status_code==200,registered.text
        password_login = client.post('/api/v1/auth/login', json=credentials)
        check_login(password_login)
        assert password_login.json()['login_advice'] == {'change_password': False, 'enable_passkey': False}
        login_options = '/api/v1/auth/passkeys/login/options'
        legacy = client.post(login_options, json={'username': role, 'portal': 'admin'})
        assert legacy.status_code == (200 if role == 'admin' else 403)
        options = client.post(login_options, json={'username': role}).raise_for_status().json()
        auth_data=rp_hash+b'\x05'+(1).to_bytes(4,'big')
        def assertion(origin):
            data=json.dumps({'type':'webauthn.get','challenge':options['options']['challenge'],'origin':origin}).encode()
            signature=key.sign(auth_data+hashlib.sha256(data).digest(),ec.ECDSA(hashes.SHA256()))
            return {'id':encoded(credential_id),'rawId':encoded(credential_id),'type':'public-key','response':{'clientDataJSON':encoded(data),'authenticatorData':encoded(auth_data),'signature':encoded(signature)}}
        path='/api/v1/auth/passkeys/login/verify'
        assert client.post(path,json={'challenge_id':options['challenge_id'],'credential':assertion('https://other.example')}).status_code==401
        payload={'challenge_id':options['challenge_id'],'credential':assertion('https://localhost')}
        passkey_login = client.post(path, json=payload)
        check_login(passkey_login)
        assert passkey_login.json()['login_advice'] == {'change_password': False, 'enable_passkey': False}
        assert client.post(path,json=payload).status_code==401


def test_passkey_domains_scope_legacy_credentials_and_bind_challenges(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    primary = 'original.exam.example'
    sibling = 'shared.exam.example'
    secondary = 'new.example.net'
    edge = 'int.marking.example.net'
    monkeypatch.setenv('OMP_DOMAIN', primary)
    monkeypatch.setenv('OMP_DOMAIN_ALIASES', f'{sibling},{secondary}')
    monkeypatch.setenv('OMP_CDN_DOMAIN', edge)
    monkeypatch.setenv('OMP_RP_ID', 'exam.example')
    monkeypatch.setenv('OMP_WEBAUTHN_ORIGINS', f'https://{primary},https://{sibling}')
    passkey_path = '/api/v1/auth/passkeys'
    login_path = passkey_path + '/login/options'
    with TestClient(app, base_url='https://' + primary) as client:
        headers = login_admin(client)
        account = client.get('/api/v1/auth/me', headers=headers).raise_for_status().json()
        with db.connect() as connection:
            legacy = db.put(connection, 'passkey', {
                'user_id': account['id'], 'credential_id': 'aWQ', 'public_key': 'cHVibGlj',
                'sign_count': 0, 'name': '原有通行密钥', 'created_at': 1,
            })
        passkeys.migrate_legacy_credentials()
        with db.connect() as connection:
            assert db.get(connection, legacy['id'], 'passkey')['rp_id'] == 'exam.example'

        original = client.post(login_path, json={'username': 'admin'}).raise_for_status().json()
        assert original['options']['rpId'] == 'exam.example'
        shared = client.post('https://' + sibling + login_path, json={'username': 'admin'}).raise_for_status().json()
        assert shared['options']['rpId'] == 'exam.example'
        assert client.post('https://' + sibling + passkey_path + '/login/verify',
                           json={'challenge_id': original['challenge_id'], 'credential': {}}).status_code == 401
        assert client.post(login_path, headers={'Origin': 'https://' + sibling},
                           json={'username': 'admin'}).status_code == 403
        assert client.post('https://unlisted.example' + login_path,
                           headers={'X-Forwarded-Host': primary}, json={'username': 'admin'}).status_code == 403

        new_site = 'https://' + secondary + passkey_path
        assert client.get(new_site, headers=headers).raise_for_status().json() == []
        assert client.post(new_site + '/login/options', json={'username': 'admin'}).status_code == 401
        assert client.post(new_site + '/' + legacy['id'] + '/revoke', headers=headers,
                           json={'password': 'administrator-password'}).status_code == 403
        registration = client.post(new_site + '/register/options',
                                   headers={**headers, 'Origin': 'https://' + secondary},
                                   json={'password': 'administrator-password'}).raise_for_status().json()
        assert registration['options']['rp']['id'] == secondary
        assert registration['options']['excludeCredentials'] == []
        edge_path = 'https://' + edge + passkey_path
        assert client.get(edge_path, headers=headers).raise_for_status().json() == []
        registration = client.post(edge_path + '/register/options', headers={**headers, 'Origin': 'https://' + edge},
                                   json={'password': 'administrator-password'}).raise_for_status().json()
        assert registration['options']['rp']['id'] == edge
