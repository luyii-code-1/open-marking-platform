import io
import json
from uuid import uuid4
from PIL import Image
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from server import db, jobs, paper
from server.main import app
from server.scan_quality import parse


def report(issues=('blur',)):
    return {'issues': list(issues), 'dpi': 300, 'sharpness': 12.5, 'corners': 4,
            'options': {'checkQr': True, 'checkCorners': True, 'checkSharpness': True, 'minDpi': 150, 'minSharpness': 35}}


@pytest.mark.parametrize('invalid', ['null', '[]', '{', 'x' * 4097,
    json.dumps({**report(), 'sharpness': float('nan')}),
    json.dumps({**report(), 'issues': ['unknown']}),
    json.dumps({**report(), 'options': {**report()['options'], 'checkQr': 1}})])
def test_invalid_quality_report_is_rejected(invalid):
    with pytest.raises(HTTPException) as caught: parse(invalid)
    assert caught.value.status_code == 422
    assert parse('{}') is None


def test_quality_evidence_freezes_until_admin_review_and_preserves_idempotency(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    monkeypatch.setattr(jobs, 'dispatch', lambda *args, **kwargs: None)
    output = io.BytesIO(); Image.new('L', (1000, 1400), 255).save(output, format='PNG')
    with TestClient(app) as client:
        account = {'username': 'admin', 'password': 'administrator-password', 'name': '管理员'}
        client.post('/api/v1/auth/bootstrap', json=account)
        headers = {'Authorization': 'Bearer ' + client.post('/api/v1/auth/login', json=account).json()['token']}
        with db.connect() as connection:
            project = db.put(connection, 'projects', {'name': '质量检查'})
            subject = db.put(connection, 'subjects', {'project_id': project['id'], 'name': '数学'})
            group = db.put(connection, 'groups', {'subject_id': subject['id'], 'name': '组'})
            template = db.put(connection, 'templates', {'group_id': group['id'], 'revision': 1, 'sides': 1})
            db.put(connection,'groups',{**group,'template_id':template['id']})
            batch = db.put(connection, 'scan-batches', {'group_id': group['id'], 'template_id': template['id'], 'status': 'front'})
        monkeypatch.setattr(paper, 'decode', lambda data,template=None: (None, paper.code(template, 'front')))
        blur_report = report(['blur'])
        fatal_report = report(['missing_markers'])
        blur_capture = str(uuid4())
        capture = str(uuid4())
        url = f"/api/v1/scan-batches/{batch['id']}"
        def upload(form):
            return client.post(url + '/pages', data=form, files={'file': ('page.png', output.getvalue(), 'image/png')}, headers=headers)
        data = {'capture_id': capture, 'side': 'front', 'sequence': '1', 'quality_report': json.dumps(fatal_report)}
        rejected = upload({**data, 'quality_report': 'null'})
        assert rejected.status_code == 422 and not (tmp_path / 'pages' / (capture + '.image')).exists()
        with monkeypatch.context() as patch:
            def unavailable(*args,**kwargs):raise RuntimeError('injected job registration failure')
            patch.setattr(jobs,'create_job',unavailable)
            with pytest.raises(RuntimeError,match='job registration failure'):upload(data)
        with db.connect() as connection:
            assert db.get(connection,capture,'pages') is None and not db.objects(connection,'exceptions')
        assert not (tmp_path/'pages'/(capture+'.image')).exists()
        # Non-fatal blur records a scanner exception without freezing the batch.
        blur_response = upload({'capture_id': blur_capture, 'side': 'front', 'sequence': '2', 'quality_report': json.dumps(blur_report)})
        assert blur_response.status_code == 200 and blur_response.json()['quality_review_required'] is True
        assert blur_response.json()['scanner_quality'] == blur_report
        assert client.get(url, headers=headers).json()['status'] == 'front'
        blur_exceptions = client.get('/api/v1/exceptions', params={'group_id': group['id']}, headers=headers).json()
        assert len(blur_exceptions) == 1 and blur_exceptions[0]['source'] == 'scanner'
        assert blur_exceptions[0]['evidence'] == blur_report
        blur_exception = blur_exceptions[0]
        # Fatal quality key freezes the batch until admin resolves the exception.
        response = upload(data)
        assert response.status_code == 200 and response.json()['quality_review_required'] is True
        assert response.json()['scanner_quality'] == fatal_report
        assert upload(data).status_code == 200
        with db.connect() as connection:
            tasks=[j for j in db.objects(connection,'jobs') if j['kind']=='process-page' and j['payload']['page_id']==capture]
            assert len(tasks)==1
        assert client.get(url, headers=headers).json()['status'] == 'frozen'
        exceptions = client.get('/api/v1/exceptions', params={'group_id': group['id']}, headers=headers).json()
        fatal_exception = next(item for item in exceptions if item['page_id'] == capture)
        assert len(exceptions) == 2 and fatal_exception['source'] == 'scanner'
        assert fatal_exception['evidence'] == fatal_report
        assert client.post(url + '/resume', json={'reason': '继续扫描'}, headers=headers).status_code == 409
        resolved = client.post(f"/api/v1/exceptions/{fatal_exception['id']}/resolve", json={'resolution': '核对整页及原图，可用于阅卷'}, headers=headers)
        assert resolved.status_code == 200
        assert client.post(url + '/resume', json={'reason': '仅解除致命异常'}, headers=headers).status_code == 409
        assert client.post(f"/api/v1/exceptions/{blur_exception['id']}/resolve", json={'resolution': '核对模糊原图，可用于阅卷'}, headers=headers).status_code == 200
        assert client.post(url + '/resume', json={'reason': '质量已核查'}, headers=headers).status_code == 200
        pages = {p['id']: p for p in client.get(url + '/pages', headers=headers).json()}
        assert pages[blur_capture]['scanner_quality'] == blur_report
        assert pages[capture]['scanner_quality'] == fatal_report
        assert (tmp_path / 'pages' / (capture + '.image')).read_bytes() == output.getvalue()


def test_explicit_cloud_review_accepts_multiple_faces_and_preserves_block(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    monkeypatch.setattr(jobs, 'dispatch', lambda *args, **kwargs: None)
    image = io.BytesIO()
    Image.new('L', (1000, 1400), 255).save(image, format='PNG')
    with TestClient(app) as client:
        account = {'username': 'admin', 'password': 'administrator-password', 'name': '管理员'}
        client.post('/api/v1/auth/bootstrap', json=account).raise_for_status()
        client.headers['Authorization'] = 'Bearer ' + client.post('/api/v1/auth/login', json=account).json()['token']
        with db.connect() as connection:
            project = db.put(connection, 'projects', {'name': '异常题卡'})
            subject = db.put(connection, 'subjects', {'project_id': project['id'], 'name': '数学'})
            group = db.put(connection, 'groups', {'subject_id': subject['id'], 'name': '组'})
            template = db.put(connection, 'templates', {'group_id': group['id'], 'revision': 1, 'sides': 2, 'layout_version': 3, 'paper': 'A4'})
            db.put(connection, 'groups', {**group, 'template_id': template['id']})
            batch = db.put(connection, 'scan-batches', {'group_id': group['id'], 'template_id': template['id'], 'status': 'front'})
        url = f"/api/v1/scan-batches/{batch['id']}"
        front, back, duplicate = (str(uuid4()) for _ in range(3))

        def upload(capture_id, side, pending=True, quality=None):
            form = {'capture_id': capture_id, 'side': side, 'sequence': '1',
                    'pending_review': str(pending).lower()}
            if quality is not None:
                form['quality_report'] = json.dumps(quality)
            return client.post(url + '/pages', data=form, files={'file': ('page.png', image.getvalue(), 'image/png')})

        assert upload(front, 'front', quality=report(['missing_markers'])).raise_for_status().json()['quality_review_required'] is True
        assert upload(back, 'back', pending=False).status_code == 409
        assert upload(back, 'back').raise_for_status().json()['quality_review_required'] is True
        assert upload(duplicate, 'front').raise_for_status().json()['status'] == 'quarantined'
        assert upload(duplicate, 'front').raise_for_status().json()['id'] == duplicate
        pages = client.get(url + '/pages').raise_for_status().json()
        assert len(pages) == 3 and all(page['cloud_review_pending'] for page in pages)
        assert all((tmp_path / 'pages' / (page['id'] + '.image')).read_bytes() == image.getvalue() for page in pages)
        exceptions = client.get('/api/v1/exceptions', params={'group_id': group['id']}).raise_for_status().json()
        scanner_exceptions = [item for item in exceptions if item['source'] == 'scanner']
        identity_exceptions = [item for item in exceptions if item['source'] == 'scan_identity']
        assert len(scanner_exceptions) == 3 and len(identity_exceptions) == 1 and len(exceptions) == 4
        assert client.post(url + '/resume', json={'reason': '尝试继续'}).status_code == 409
        assert client.post(url + '/pair').status_code == 409
        with db.connect() as connection:
            db.put(connection, 'scan-batches', {**batch, 'status': 'paired'})
        assert upload(str(uuid4()), 'back').status_code == 409
        with db.connect() as connection:
            db.put(connection, 'scan-batches', batch)
            db.put(connection, 'groups', {**group, 'template_id': template['id'], 'frozen': True})
        assert upload(str(uuid4()), 'back').status_code == 409
