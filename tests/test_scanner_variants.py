import hashlib
import time

from fastapi.testclient import TestClient
from deploy.scanner_distribution import prune
from server import db
from server.main import app
from tools.publish_scanner_distribution import publish


def test_webview_distribution_and_retired_downloads(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path/'data')
    monkeypatch.delenv('OMP_SCANNER_DISTRIBUTION',raising=False)
    source=tmp_path/'source';source.mkdir()
    original=source/'OMP-Scanner-0.1.31-win-x64-Setup.exe';original.write_bytes(b'webview2-installer')
    distribution=tmp_path/'data/scanner-distribution'
    publish(original,distribution,'0.1.31')
    with TestClient(app) as client:
        account={'username':'admin','name':'管理员','password':'administrator-test-password'}
        client.post('/api/v1/auth/bootstrap',json=account)
        login=client.post('/api/v1/auth/login',json=account).json()
        headers={'Authorization':'Bearer '+login['token']}
        info=client.get('/api/v1/scanner/distribution',headers=headers)
        assert info.status_code==200 and info.json()['file']==original.name and info.json()['available']
        response=client.post('/api/v1/scanner/download-link',headers=headers)
        url=response.json()['url']
        assert response.status_code==200 and client.get(url).content==original.read_bytes()

        for variant in ('plugin','electron'):
            installer=source/f'OMP-Scanner-{variant.capitalize()}-0.1.31-win-x64-Setup.exe'
            installer.write_bytes(variant.encode())
            retired=publish(installer,distribution/variant,'0.1.31')
            with db.connect() as conn:
                db.put(conn,'scanner-downloads',{'owner_id':login['user']['id'],'variant':variant,
                    'token_hash':hashlib.sha256(variant.encode()).hexdigest(),
                    'sha256':retired['sha256'],'expires_at':time.time()+120})
            assert client.get('/api/v1/scanner/download/'+variant).status_code==410
            assert client.get('/api/v1/scanner/distribution',params={'variant':variant},headers=headers).status_code==410
            response=client.post('/api/v1/scanner/download-link',json={'variant':variant},headers=headers)
            assert response.status_code==410
        next_file=source/'OMP-Scanner-0.1.32-win-x64-Setup.exe';next_file.write_bytes(b'next-webview2')
        publish(next_file,distribution,'0.1.32')
        assert client.get(url).status_code==409
        report=prune(distribution)
        assert report['kept']==[next_file.name] and len(report['removed'])==4
        assert prune(distribution)['removed']==[]
        latest=client.post('/api/v1/scanner/download-link',headers=headers)
        assert latest.status_code==200 and client.get(latest.json()['url']).content==next_file.read_bytes()
        assert client.get('/api/v1/scanner/distribution?variant=other',headers=headers).status_code==422
        assert client.post('/api/v1/scanner/download-link',json={'variant':'../other'},headers=headers).status_code==422


def test_scanner_release_readonly_endpoint_permissions_and_manifests(tmp_path,monkeypatch):
    import base64
    import json
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec

    monkeypatch.setattr(db,'ROOT',tmp_path/'data')
    monkeypatch.delenv('OMP_SCANNER_DISTRIBUTION',raising=False)
    source=tmp_path/'source';source.mkdir()
    original=source/'scanner-webview2.exe';original.write_bytes(b'webview2-installer')
    distribution=tmp_path/'data/scanner-distribution'
    publish(original,distribution,'0.1.19')
    with TestClient(app) as client:
        account={'username':'admin','name':'管理员','password':'administrator-test-password'}
        client.post('/api/v1/auth/bootstrap',json=account)
        admin_headers={'Authorization':'Bearer '+client.post('/api/v1/auth/login',json=account).json()['token']}
        client.post('/api/v1/users',json={'username':'teacher1','name':'普通教师','role':'teacher','password':'teacher-test-password'},headers=admin_headers)
        teacher_token=client.post('/api/v1/auth/login',json={'username':'teacher1','password':'teacher-test-password'}).json()['token']
        teacher_headers={'Authorization':'Bearer '+teacher_token}

        pairing=client.post('/api/v1/scanner/pairings',headers=admin_headers).json()
        key=ec.generate_private_key(ec.SECP256R1())
        pub=base64.urlsafe_b64encode(key.public_key().public_bytes(serialization.Encoding.DER,serialization.PublicFormat.SubjectPublicKeyInfo)).decode().rstrip('=')
        device=client.post('/api/v1/scanner/pair',json={'code':pairing['code'],'public_key':pub,'label':'扫描机A'}).json()['device']
        challenge=client.post('/api/v1/scanner/challenge',json={'device_id':device['id']}).json()
        msg=('OMP-SCANNER-1\n'+challenge['id']+'\n'+challenge['nonce']+'\n'+challenge['device_id']).encode('utf-8')
        sig=base64.urlsafe_b64encode(key.sign(msg,ec.ECDSA(hashes.SHA256()))).decode().rstrip('=')
        scanner_token=client.post('/api/v1/scanner/authenticate',json={'challenge_id':challenge['id'],'signature':sig}).json()['token']
        scanner_headers={'Authorization':'Bearer '+scanner_token}

        assert client.get('/api/v1/scanner/release').status_code==401
        assert client.get('/api/v1/scanner/release',headers=teacher_headers).status_code==403
        assert client.get('/api/v1/scanner/release?variant=invalid',headers=scanner_headers).status_code==422

        wv=client.get('/api/v1/scanner/release',params={'variant':'webview2'},headers=scanner_headers)
        assert wv.status_code==200 and wv.json()=={'available':True,'variant':'webview2','version':'0.1.19'}
        assert wv.headers['Cache-Control']=='private, no-store'
        assert client.get('/api/v1/scanner/release?variant=plugin',headers=scanner_headers).status_code==410

        # Legacy manifest missing version field should return available=True with version=None (not 500).
        manifest=json.loads((distribution/'release.json').read_text(encoding='utf-8'))
        manifest.pop('version',None)
        (distribution/'release.json').write_text(json.dumps(manifest),encoding='utf-8')
        legacy_wv=client.get('/api/v1/scanner/release?variant=webview2',headers=scanner_headers)
        assert legacy_wv.status_code==200 and legacy_wv.json()['available'] is True and legacy_wv.json()['version'] is None

        (distribution/'release.json').unlink()
        missing=client.get('/api/v1/scanner/release',headers=scanner_headers)
        assert missing.status_code==200 and missing.json()=={'available':False,'variant':'webview2','version':None}
