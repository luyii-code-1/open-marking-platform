from pathlib import Path
from fastapi.testclient import TestClient
from server import db
from server.main import app
from tools.publish_scanner_distribution import publish


def test_independent_webview_and_electron_downloads(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path/'data')
    monkeypatch.delenv('OMP_SCANNER_DISTRIBUTION',raising=False)
    source=tmp_path/'source';source.mkdir()
    original=source/'scanner-webview2.exe';original.write_bytes(b'webview2-installer')
    compatible=source/'scanner-electron.exe';compatible.write_bytes(b'electron-installer')
    distribution=tmp_path/'data/scanner-distribution'
    publish(original,distribution,'test-webview2');publish(compatible,distribution/'electron','test-electron')
    with TestClient(app) as client:
        account={'username':'admin','name':'管理员','password':'administrator-test-password'}
        client.post('/api/v1/auth/bootstrap',json=account)
        headers={'Authorization':'Bearer '+client.post('/api/v1/auth/login',json=account).json()['token']}
        urls={}
        for variant,path in (('webview2',original),('electron',compatible)):
            info=client.get('/api/v1/scanner/distribution',params={'variant':variant},headers=headers)
            assert info.status_code==200 and info.json()['file']==path.name and info.json()['available']
            response=client.post('/api/v1/scanner/download-link',json={'variant':variant},headers=headers)
            assert response.status_code==200
            urls[variant]=response.json()['url']
            download=client.get(urls[variant]);assert download.status_code==200 and download.content==path.read_bytes()
        # Publishing either installer only invalidates tickets for that installer.
        next_file=source/'scanner-webview2-next.exe';next_file.write_bytes(b'next-webview2')
        publish(next_file,distribution,'next-webview2')
        assert client.get(urls['webview2']).status_code==409
        assert client.get(urls['electron']).content==compatible.read_bytes()
        legacy=client.post('/api/v1/scanner/download-link',headers=headers)
        assert legacy.status_code==200 and client.get(legacy.json()['url']).content==next_file.read_bytes()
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
    compatible=source/'scanner-electron.exe';compatible.write_bytes(b'electron-installer')
    distribution=tmp_path/'data/scanner-distribution'
    publish(original,distribution,'0.1.19')
    publish(compatible,distribution/'electron','0.1.17')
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
        el=client.get('/api/v1/scanner/release',params={'variant':'electron'},headers=scanner_headers)
        assert el.status_code==200 and el.json()['available'] is True and el.json()['version']=='0.1.17' and el.json()['variant']=='electron'

        # Legacy manifest missing version field should return available=True with version=None (not 500).
        manifest=json.loads((distribution/'release.json').read_text(encoding='utf-8'))
        manifest.pop('version',None)
        (distribution/'release.json').write_text(json.dumps(manifest),encoding='utf-8')
        legacy_wv=client.get('/api/v1/scanner/release?variant=webview2',headers=scanner_headers)
        assert legacy_wv.status_code==200 and legacy_wv.json()['available'] is True and legacy_wv.json()['version'] is None

        # Unpublished variant returns 200 available=False.
        (distribution/'electron/release.json').unlink()
        missing_el=client.get('/api/v1/scanner/release?variant=electron',headers=scanner_headers)
        assert missing_el.status_code==200 and missing_el.json()=={'available':False,'variant':'electron','version':None}
