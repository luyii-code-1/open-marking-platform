import hashlib
import io
import json
import time
import zipfile
from uuid import uuid4
import pytest
from PIL import Image
from fastapi import HTTPException
from fastapi.testclient import TestClient
from server import db,storage,jobs
from server.main import app


def seed(client,tmp_path):
    account={'username':'admin','password':'administrator-password','name':'管理员'}
    client.post('/api/v1/auth/bootstrap',json=account)
    logged=client.post('/api/v1/auth/login',json=account).json()
    headers={'Authorization':'Bearer '+logged['token']}
    buffer=io.BytesIO();Image.new('L',(840,1188),255).save(buffer,format='PNG');content=buffer.getvalue()
    (tmp_path/'pages').mkdir();(tmp_path/'assets').mkdir()
    with db.connect() as connection:
        project=db.put(connection,'projects',{'name':'考试'})
        subject=db.put(connection,'subjects',{'project_id':project['id'],'name':'语文'})
        group=db.put(connection,'groups',{'subject_id':subject['id'],'name':'组','frozen':True})
        asset=db.put(connection,'assets',{})
        (tmp_path/'assets'/(asset['id']+'.png')).write_bytes(content)
        q={'id':str(uuid4()),'number':1,'type':'subjective','points':10,'review_mode':'single','regions':[{'page':1,'x':10,'y':110,'width':100,'height':30}]}
        template=db.put(connection,'templates',{'name':'语文卷','group_id':group['id'],'paper':'A4','sides':1,'revision':1,'status':'published','questions':[q],'background_assets':{'1':asset['id']}})
        group['template_id']=template['id'];db.put(connection,'groups',group)
        student=db.put(connection,'students',{'name':'学生','candidate_number':'001','class_id':'class'})
        batch=db.put(connection,'scan-batches',{'group_id':group['id'],'template_id':template['id'],'status':'paired'})
        page=db.put(connection,'pages',{'batch_id':batch['id'],'side':'front','sequence':1,'status':'recognized','candidate_number':'001','sha256':hashlib.sha256(content).hexdigest()})
        for suffix in ('.image','.png'):(tmp_path/'pages'/(page['id']+suffix)).write_bytes(content)
        submission=db.put(connection,'submissions',{'template_id':template['id'],'group_id':group['id'],'student_id':student['id'],'candidate_number':'001','pages':[page['id']],'status':'ready'})
        task=db.put(connection,'tasks',{'template_id':template['id'],'question_id':q['id'],'submission_id':submission['id'],'user_id':logged['user']['id'],'status':'completed','score_cents':800,'created_at':time.time()})
    return headers,project,page,task,template,asset,content


def test_archive_pdf_assets_release_guards_lazy_access_and_restore(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        headers,project,page,task,template,asset,content=seed(client,tmp_path)
        other=tmp_path/'pages'/(str(uuid4())+'.image');other.write_bytes(b'unrelated')
        archive=client.post(f"/api/v1/projects/{project['id']}/archive",headers=headers)
        assert archive.status_code==200,archive.text
        archive=archive.json();path=tmp_path/'archives'/(archive['id']+'.zip');original_zip=path.read_bytes()
        # The browser receives a short-lived streaming URL, not a giant JS blob.
        link=client.post(f"/api/v1/archives/{archive['id']}/download-link",headers=headers).json()['url']
        streamed=client.get(link)
        assert streamed.status_code==200 and streamed.content==original_zip and streamed.headers['cache-control']=='private, no-store'
        assert client.get('/api/v1/archive-download/invalid-ticket').status_code==403
        with db.connect() as connection:
            ticket=db.objects(connection,'download-tickets')[0]
            assert 'token' not in ticket and 'token_hash' in ticket
            ticket['expires_at']=0;db.put(connection,'download-tickets',ticket)
        assert client.get(link).status_code==403
        with zipfile.ZipFile(path) as package:
            names=set(package.namelist())
            assert {'templates/'+template['id']+'.pdf','templates/'+template['id']+'.json','assets/'+asset['id']+'.png','pages/'+page['id']+'.image','pages/'+page['id']+'.png','data.json'}<=names
            for item in json.loads(package.read('manifest.json')):assert hashlib.sha256(package.read(item['path'])).hexdigest()==item['sha256']
            meta = json.loads(package.read('data.json'))
            assert meta == {'format': 'omp-project-files-1', 'project_id': project['id']}
        base=f"/api/v1/projects/{project['id']}"
        preview=client.post(base+'/release-preview',json={'archive_id':archive['id'],'mode':'local'},headers=headers)
        assert preview.status_code==200,preview.text
        plan=preview.json();assert plan['file_count']==2 and plan['remote_files']==0
        body={'plan_id':plan['id'],'confirm':True}
        assert client.post(base+'/release',json={**body,'confirm':False},headers=headers).status_code==422
        # Corrupt archive or changed current bytes prevents deleting any scan.
        path.write_bytes(original_zip+b'corrupt')
        assert client.post(base+'/release',json=body,headers=headers).status_code==409
        path.write_bytes(original_zip)
        original=tmp_path/'pages'/(page['id']+'.image');original.write_bytes(b'changed')
        assert client.post(base+'/release',json=body,headers=headers).status_code==409
        assert (tmp_path/'pages'/(page['id']+'.png')).exists()
        original.write_bytes(content)
        released=client.post(base+'/release',json=body,headers=headers)
        assert released.status_code==200 and released.json()['status']=='completed'
        assert not original.exists() and not (tmp_path/'pages'/(page['id']+'.png')).exists() and other.read_bytes()==b'unrelated'
        # Cropping transparently retrieves the indexed archive entry.
        assert client.get(f"/api/v1/tasks/{task['id']}/image",headers=headers).status_code==200
        assert (tmp_path/'pages'/(page['id']+'.png')).exists() and not original.exists()
        restored=client.post(f"/api/v1/archives/{archive['id']}/restore",headers=headers)
        assert restored.status_code==200 and restored.json()['restored_files']==1
        assert original.read_bytes()==content
        assert client.post(base+'/release',json=body,headers=headers).json()['status']=='completed' and original.exists()
        with db.connect() as connection:assert db.get(connection,task['id'],'tasks')['score_cents']==800


@pytest.mark.parametrize(('backend', 'scope', 'planned_count'), [
    ('s3', 'all_objects', 2),
    ('ros', 'ros_originals', 1),
])
def test_browser_archive_requires_verified_objects_and_preserves_local_files(tmp_path, monkeypatch, backend, scope, planned_count):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    monkeypatch.setenv('OMP_STORAGE', backend)
    monkeypatch.setenv('OMP_S3_BUCKET', 'test')
    monkeypatch.setenv('OMP_TASK_MODE', 'celery')
    monkeypatch.setattr(jobs.run, 'apply_async', lambda *args, **kwargs: None)
    remote = {}
    failures = set()

    class S3:
        def upload_file(self, path, bucket, key):
            from pathlib import Path
            remote[key] = Path(path).read_bytes()

        def delete_object(self, **kwargs):
            key = kwargs['Key']
            if key in failures:
                failures.remove(key)
                raise OSError('temporary failure')
            remote.pop(key, None)

        def download_file(self, bucket, key, target):
            from pathlib import Path
            Path(target).write_bytes(remote[key])

    monkeypatch.setattr(storage.Storage, 's3', lambda self: S3())
    with TestClient(app) as client:
        headers, project, page, task, *_ = seed(client, tmp_path)
        for suffix in ('.image', '.png'):
            storage.mirror('pages/' + page['id'] + suffix, project['id'])
        assert len(remote) == 2
        project_url = f"/api/v1/projects/{project['id']}"
        url = project_url + '/browser-archive'
        response = client.post(url, params={'archive_scope': scope}, headers=headers)
        assert response.status_code == 200, response.text
        plan = response.json()
        assert plan['archive_scope'] == scope
        assert len(plan['files']) == planned_count
        if scope == 'ros_originals':
            assert all(entry['archive_path'].endswith('.image') for entry in plan['files'])
        body = {'plan_id': plan['id'], 'confirm': True}
        assert client.post(project_url + '/release-jobs', json=body, headers=headers).status_code == 409
        assert client.post(url + '/confirm', json={**body, 'files': {}}, headers=headers).status_code == 409
        assert len(remote) == 2
        files = {}
        for entry in plan['files']:
            asset = client.get(f"{url}/{plan['id']}/objects/{entry['remote_id']}", headers=headers)
            assert asset.status_code == 200, asset.text
            files[entry['remote_id']] = hashlib.sha256(asset.content).hexdigest()
            assert files[entry['remote_id']] == entry['sha256']
        failures.add(next(key for key in remote if key.endswith('.image')))
        queued = client.post(url + '/confirm', json={**body, 'files': files}, headers=headers)
        assert queued.status_code == 202, queued.text
        jobs.execute(queued.json()['id'])
        first = client.get('/api/v1/jobs/' + queued.json()['id'], headers=headers).json()
        assert first['result']['status'] == 'partial' and len(remote) == 2 - (planned_count - 1)
        retry = client.post(project_url + '/release-jobs', json=body, headers=headers)
        assert retry.status_code == 202, retry.text
        jobs.execute(retry.json()['id'])
        result = client.get('/api/v1/jobs/' + retry.json()['id'], headers=headers).json()
        assert result['result']['status'] == 'completed'
        assert len(remote) == 2 - planned_count
        if scope == 'ros_originals':
            assert all(key.endswith('.png') for key in remote)
        assert (tmp_path / 'pages' / (page['id'] + '.image')).is_file()
        assert (tmp_path / 'pages' / (page['id'] + '.png')).is_file()
        with db.connect() as connection:
            assert db.get(connection, task['id'], 'tasks')['score_cents'] == 800


def test_durable_storage_jobs_deduplicate_and_recover_without_duplicate_archive(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path);monkeypatch.setenv('OMP_TASK_MODE','celery')
    submitted=[]
    monkeypatch.setattr(jobs.run,'apply_async',lambda *args,**kwargs:submitted.append(kwargs))
    with TestClient(app) as client:
        headers,project,page,task,template,asset,content=seed(client,tmp_path)
        base=f"/api/v1/projects/{project['id']}"
        response=client.post(base+'/archive-jobs',headers=headers)
        assert response.status_code==202
        first=response.json()
        assert client.post(base+'/archive-jobs',headers=headers).json()['id']==first['id']
        assert len(submitted)==1
        jobs.execute(first['id'])
        completed=client.get(f"/api/v1/jobs/{first['id']}",headers=headers).json()
        assert completed['status']=='completed' and completed['phase']=='已完成'
        archive=completed['result'];assert archive['id']==first['payload']['new_archive_id']
        # Recover after the archive committed but before a task result was saved.
        with db.connect() as connection:
            interrupted=db.get(connection,first['id'],'jobs');interrupted.update(status='pending',result=None);db.put(connection,'jobs',interrupted)
        jobs.execute(first['id'])
        assert len(client.get('/api/v1/archives',headers=headers).json())==1
        preview=client.post(base+'/release-preview-jobs',json={'archive_id':archive['id'],'mode':'local'},headers=headers).json()
        jobs.execute(preview['id'])
        plan=client.get(f"/api/v1/jobs/{preview['id']}",headers=headers).json()['result']
        assert plan['file_count']==2
        assert client.post(base+'/release-jobs',json={'plan_id':plan['id'],'confirm':False},headers=headers).status_code==422
        release=client.post(base+'/release-jobs',json={'plan_id':plan['id'],'confirm':True},headers=headers).json()
        with db.connect() as connection:
            confirmed=db.get(connection,plan['id'],'release-plans');confirmed['expires_at']=0;db.put(connection,'release-plans',confirmed)
        jobs.execute(release['id'])
        result=client.get(f"/api/v1/jobs/{release['id']}",headers=headers).json()
        assert result['status']=='completed' and result['result']['released_files']==2
        restored=client.post(f"/api/v1/archives/{archive['id']}/restore-jobs",headers=headers).json()
        jobs.execute(restored['id'])
        assert client.get(f"/api/v1/jobs/{restored['id']}",headers=headers).json()['result']['restored_files']==2
        assert len(client.get('/api/v1/jobs',params={'project_id':project['id']},headers=headers).json())==4


def test_queued_storage_job_requires_current_admin_authority(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path);monkeypatch.setenv('OMP_TASK_MODE','celery')
    monkeypatch.setattr(jobs.run,'apply_async',lambda *args,**kwargs:None)
    with TestClient(app) as client:
        headers,project,*_=seed(client,tmp_path)
        job=client.post(f"/api/v1/projects/{project['id']}/archive-jobs",headers=headers).json()
        with db.connect() as connection:connection.execute("UPDATE users SET role='teacher' WHERE id=?",(job['actor'],))
        jobs.execute(job['id'])
        with db.connect() as connection:
            result=db.get(connection,job['id'],'jobs')
            assert result['status']=='failed' and '权限' in result['error_detail']
            assert db.objects(connection,'archives')==[]


def test_local_restart_recovers_a_persisted_file_job(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path);monkeypatch.setenv('OMP_TASK_MODE','celery')
    monkeypatch.setattr(jobs.run,'apply_async',lambda *args,**kwargs:None)
    with TestClient(app) as client:
        headers,project,*_=seed(client,tmp_path)
        queued=client.post(f"/api/v1/projects/{project['id']}/archive-jobs",headers=headers).json()
    monkeypatch.setenv('OMP_TASK_MODE','inline')
    with TestClient(app) as client:
        deadline=time.monotonic()+5;result=None
        while time.monotonic()<deadline:
            result=client.get(f"/api/v1/jobs/{queued['id']}",headers=headers).json()
            if result['status'] in ('completed','failed'):break
            time.sleep(.02)
        assert result['status']=='completed',result
        assert result['result']['id']==queued['payload']['new_archive_id']


def test_archive_commit_is_fenced_after_worker_ownership_changes(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path);monkeypatch.setenv('OMP_TASK_MODE','celery')
    monkeypatch.setattr(jobs.run,'apply_async',lambda *args,**kwargs:None)
    from server import archive
    original=archive.checksum
    with TestClient(app) as client:
        headers,project,*_=seed(client,tmp_path)
        queued=client.post(f"/api/v1/projects/{project['id']}/archive-jobs",headers=headers).json()
        def replace_owner(path):
            digest=original(path)
            if path.suffix=='.tmp':
                with db.connect() as connection:
                    job=db.get(connection,queued['id'],'jobs');job['run_token']='new-worker';db.put(connection,'jobs',job)
            return digest
        monkeypatch.setattr(archive,'checksum',replace_owner)
        jobs.execute(queued['id'])
        with db.connect() as connection:
            assert db.objects(connection,'archives')==[]
            assert db.get(connection,queued['id'],'jobs')['run_token']=='new-worker'
        assert not (tmp_path/'archives'/(queued['payload']['new_archive_id']+'.zip')).exists()


def test_sync_release_holds_project_file_lock_through_unlink(tmp_path, monkeypatch):
    from server import archive, release
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        _, project, page, task, _, _, content = seed(client, tmp_path)
        current = {'id':task['user_id']}
        saved = archive.create(project['id'], current['id'])
        plan = release.prepare(project['id'], {'archive_id':saved['id']}, current)
        verify = release.verify
        attempts = []

        def interleave(*args):
            result = verify(*args)
            with pytest.raises(HTTPException) as caught:
                with archive.file_operation(project['id']):
                    pytest.fail('release must hold the project file lock')
            attempts.append(caught.value.status_code)
            return result

        monkeypatch.setattr(release, 'verify', interleave)
        body = {'plan_id':plan['id'], 'confirm':True}
        assert release.execute_release(project['id'], body, current)['status'] == 'completed'
        assert attempts == [409]
        for suffix in ('.image','.png'):
            relative = 'pages/' + page['id'] + suffix
            assert not storage.local_path(relative).exists()
            assert storage.materialize(relative).read_bytes() == content
        assert archive.package_path(saved['id']).exists()
        assert release.execute_release(project['id'], body, current)['status'] == 'completed'
        assert all((tmp_path/'pages'/(page['id']+suffix)).is_file() for suffix in ('.image','.png'))


def test_late_release_preview_cannot_change_in_progress_deletion(tmp_path, monkeypatch):
    from server import archive, deletion, operations, release
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    monkeypatch.setattr(jobs, 'dispatch', lambda *a, **kw: None)
    with TestClient(app) as client:
        _, project, _, task, template, *_ = seed(client, tmp_path)
        current = {'id':task['user_id'], 'role':'admin'}
        saved = archive.create(project['id'], current['id'])
        plan = deletion.preview('groups', template['group_id'], current)
        checksum, progress = release.checksum, jobs.Execution.progress
        interrupted = []

        def stop_after_one(execution, done, total, phase):
            if phase == '清理本地及远端扫描图片' and done == 1:
                raise HTTPException(409,'模拟首项移除后中断')
            return progress(execution, done, total, phase)

        def delete_while_hashing(path):
            digest = checksum(path)
            if path.suffix == '.png':
                queued = deletion.confirm(plan['id'], {'confirm':True, 'skip_archive':True, 'reason':'移除测试组'}, current)
                jobs.execute(queued['job_id'])
                with db.connect() as con:
                    assert db.get(con,queued['job_id'],'jobs')['status'] == 'failed'
                    assert con.execute('SELECT COUNT(*) FROM deletion_files WHERE plan_id=? AND done=1',(plan['id'],)).fetchone()[0] == 1
                interrupted.append(queued['job_id'])
            return digest

        with monkeypatch.context() as patch:
            patch.setattr(jobs.Execution, 'progress', stop_after_one)
            patch.setattr(release, 'checksum', delete_while_hashing)
            with pytest.raises(HTTPException) as caught:
                release.prepare(project['id'], {'archive_id':saved['id']}, current)
        assert caught.value.status_code == 409 and len(interrupted) == 1
        operations.retry_job(interrupted[0], current)
        jobs.execute(interrupted[0])
        with db.connect() as con:
            assert not db.objects(con,'release-plans')
            assert db.get(con,plan['id'],'deletion-plans')['status'] == 'completed'


def test_restore_archive_only_repopulates_live_group_files(tmp_path, monkeypatch):
    from server import archive, deletion
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    monkeypatch.setattr(jobs, 'dispatch', lambda *a, **kw: None)
    with TestClient(app) as client:
        _, project, live, task, template, _, content = seed(client, tmp_path)
        current = {'id':task['user_id']}
        with db.connect() as con:
            group = db.get(con,template['group_id'],'groups')
            target = db.put(con,'groups',{'name':'移除组','subject_id':group['subject_id'],'frozen':True})
            batch = db.put(con,'scan-batches',{'group_id':target['id'],'status':'paired'})
            removed = db.put(con,'pages',{**live, 'id':str(uuid4()), 'batch_id':batch['id']})
        paths = lambda page: [tmp_path/'pages'/(page['id']+suffix) for suffix in ('.image','.png')]
        for path in paths(removed):
            path.write_bytes(content)
        saved = archive.create(project['id'], current['id'])
        plan = deletion.preview('groups',target['id'], current)
        queued = deletion.confirm(plan['id'],{'confirm':True,'reason':'移除测试组'}, current)
        jobs.execute(queued['job_id'])
        with db.connect() as con:
            assert db.get(con,plan['id'],'deletion-plans')['status'] == 'completed'
        assert not any(path.exists() for path in paths(removed))
        for path in paths(live):
            path.unlink()
        assert archive.restore(saved['id'], current['id'])['restored_files'] == 2
        assert all(path.read_bytes() == content for path in paths(live))
        assert not any(path.exists() for path in paths(removed))
        assert archive.restore(saved['id'], current['id'])['restored_files'] == 0
        relative = 'pages/' + removed['id'] + '.image'
        with pytest.raises(FileNotFoundError):
            storage.materialize(relative)
        # An already-started download can publish its temporary file after retirement.
        target = storage.local_path(relative)
        target.write_bytes(content)
        with pytest.raises(HTTPException) as caught:
            storage.ensure_scan_available(relative,target)
        assert caught.value.status_code == 410 and not target.exists()
