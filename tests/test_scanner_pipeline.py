from workflow_helpers import close_scanning
import copy
import csv
import hashlib
import json
import shutil
import subprocess
from uuid import uuid4
import cv2
import pytest
from fastapi.testclient import TestClient
from scanner_engine.main import process, prepare_upload
from server import db, jobs, paper, storage
from server.main import app
from server.scanner_pipeline import configuration
from test_templates import setup


def test_staging_cleanup_retries_when_object_storage_delete_fails(tmp_path, monkeypatch):
    from server import scanner_pipeline
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    db.initialize()
    received = []

    class ObjectStore:
        def delete_object(self, *, Bucket, Key):
            received.append((Bucket, Key))
            if len(received) == 1:
                raise OSError('暂时无法删除')

    monkeypatch.setattr(storage.Storage, 's3', lambda self: ObjectStore())
    provider = storage.Storage(settings={'kind': 's3', 'bucket': 'tests', 'prefix': 'scans'})
    monkeypatch.setattr(scanner_pipeline, 'for_reference', lambda record: provider)
    monkeypatch.setattr(scanner_pipeline, 'batch_context', lambda *args: ({}, {}, {}))
    manifest = {'upload_format': 'jpeg-sheet-1', 'normalized_sha256': 'a' * 64}
    with db.connect() as connection:
        page = db.put(connection, 'pages', {**manifest, 'batch_id': 'batch', 'side': 'front', 'sequence': 1})
        intent = db.put(connection, 'scanner-upload-intents', {
            'capture_id': page['id'], 'batch_id': 'batch', 'status': 'cleanup_pending',
            'staging_key': 'pending/test.jpg', 'reclaim_after': 0,
        })
        scanner_pipeline._sweep_expired_staging_intents(connection, None)
        pending = db.get(connection, intent['id'], 'scanner-upload-intents')
        assert pending['status'] == 'cleanup_pending' and pending['cleanup_error']
    assert scanner_pipeline.commit_page_upload('batch', {
        'capture_id': page['id'], 'side': 'front', 'sequence': 1, 'manifest': manifest,
    }, {'id': 'scanner', 'role': 'scanner'})['id'] == page['id']
    with db.connect() as connection:
        assert db.get(connection, intent['id'], 'scanner-upload-intents') == pending
        db.put(connection, 'scanner-upload-intents', {**pending, 'reclaim_after': 0})
        scanner_pipeline._sweep_expired_staging_intents(connection, None)
        assert db.get(connection, intent['id'], 'scanner-upload-intents') is None
    assert received == [('tests', 'scans/pending/test.jpg')] * 2


@pytest.fixture
def pipeline(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path/'server');monkeypatch.setenv('OMP_TASK_MODE','celery');monkeypatch.setattr(jobs.run,'apply_async',lambda **kw:None)
    with TestClient(app) as client:
        def post(path,body=None,status=200):
            response=client.post('/api/v1/'+path,json=body,headers=headers)
            assert response.status_code==status,response.text
            return response.json()
        account={'username':'admin','password':'administrator-password','name':'管理员'}
        client.post('/api/v1/auth/bootstrap',json=account);logged=client.post('/api/v1/auth/login',json=account).json();headers={'Authorization':'Bearer '+logged['token']}
        project=post('projects',{'name':'本地识读考试'});subject=post('subjects',{'project_id':project['id'],'name':'语文','group_mode':'default'});group_id=subject['default_group_id']
        cls=post('classes',{'name':'一班','grade':'10'});student=post('students',{'name':'学生','candidate_number':'123','class_id':cls['id']})
        questions=[{'number':1,'type':'single','options':4,'points':3,'answer':['B'],'regions':[{'page':1,'x':15,'y':110,'width':90,'height':20}]},
                   {'number':2,'type':'subjective','points':2,'review_mode':'single','regions':[{'page':1,'x':15,'y':150,'width':80,'height':30},{'page':2,'x':15,'y':110,'width':100,'height':30}]}]
        template=post('templates',{'group_id':group_id,'name':'双面题卡','paper':'A4','sides':2,'candidate_length':3,'questions':questions});template=post(f"templates/{template['id']}/publish")
        post('assignments',{'template_id':template['id'],'question_id':template['questions'][1]['id'],'user_ids':[logged['user']['id']]})
        response=client.put('/api/v1/groups/'+group_id+'/roster',json={'class_ids':[cls['id']],'student_ids':[]},headers=headers);assert response.status_code==200
        package=client.get(f"/api/v1/scanner/projects/{project['id']}/package",headers=headers).json();config=package['groups'][0];batch_id=str(uuid4())
        registration={'group_id':group_id,'template_id':template['id'],'template_revision':template['revision'],'config_sha256':config['config_sha256'],'capture_mode':'duplex','back_order':'same','room':'本机'}
        post('scanner/batches/'+batch_id,registration)
        renderer=shutil.which('pdftoppm')
        if not renderer:pytest.skip('Poppler required')
        pdf=tmp_path/'sheet.pdf';pdf.write_bytes(paper.pdf(template));subprocess.run([renderer,'-r','150','-png',str(pdf),str(tmp_path/'sheet')],check=True,capture_output=True)
        root=tmp_path/'client';folder=root/'pages'/batch_id;folder.mkdir(parents=True);pages=[]
        for index,side in enumerate(('front','back')):
            image=cv2.imread(str(tmp_path/f'sheet-{index+1}.png'),cv2.IMREAD_GRAYSCALE);sx=image.shape[1]/210;sy=image.shape[0]/297
            if side=='front':
                def fill(x,y):cv2.rectangle(image,(round((x-1.5)*sx),round((y-1)*sy)),(round((x+1.5)*sx),round((y+1)*sy)),0,-1)
                for col,digit in enumerate('123'):fill(18+col*6,57+int(digit)*3.5)
                _,x,y=paper.bubbles(template['questions'][0],template['questions'][0]['regions'][0])[1];fill(x,y)
            capture_id=str(uuid4());content=cv2.imencode('.jpg',image)[1].tobytes();(folder/(capture_id+'.jpg')).write_bytes(content)
            result=process(root,{'batch_id':batch_id,'capture_id':capture_id,'side':side,'template':config['template'],'config_sha256':config['config_sha256'],'source_sha256':hashlib.sha256(content).hexdigest()})
            pages.append({'id':capture_id,'side':side,'original':content,'result':result})
        def upload(page,result=None):
            derived=root/'processed'/page['id']
            return client.post('/api/v1/scanner/batches/'+batch_id+'/pages',headers=headers,
                               data={'capture_id':page['id'],'side':page['side'],'sequence':'1','manifest':json.dumps(result or page['result'])},
                               files={'file':('raw.jpg',page['original'],'image/jpeg'),'normalized':('normalized.png',(derived/'normalized.png').read_bytes(),'image/png'),'cuts':('cuts.zip',(derived/'cuts.zip').read_bytes(),'application/zip')})
        yield dict(locals())


def test_scanner_admin_review_and_cloud_conflicts(pipeline):
    f = pipeline
    page = f['pages'][0]
    original = page['result']
    qid = f['template']['questions'][0]['id']
    changes = {'selections': {qid: ['C']}}
    before = {k: original[k] for k in ('candidate_number', 'absent_mark', 'selections')}
    body = {'group_id': f['group_id'], 'batch_id': f['batch_id'], 'page_id': page['id'], 'side': page['side'],
            'template_id': f['template']['id'], 'revision': f['template']['revision'], 'sha256': original['source_sha256'],
            'before': before, 'changes': changes, 'reason': '核对原图'}
    path = '/api/v1/scanner/recognition-reviews'
    assert f['client'].post(path,json=body).status_code == 401
    manager = {'username':'review-manager','name':'管理教师','password':'manager-password-fixture','role':'manager'}
    f['post']('users',manager)
    manager_token = f['client'].post('/api/v1/auth/login',json=manager).json()['token']
    manager_headers = {'Authorization':'Bearer '+manager_token}
    assert f['client'].post('/api/v1/auth/login',json={**manager,'portal':'system_admin'}).status_code == 403
    assert f['client'].post(path,headers=manager_headers,json=body).status_code == 403
    assert f['client'].post(path,headers=f['headers'],json={**body,'changes':{'selections':{qid:['A','C']}}}).status_code == 422
    approved = f['client'].post(path,headers=f['headers'],json=body)
    assert approved.status_code == 200, approved.text
    result = {**original, **changes, 'recognition_review_id':approved.json()['receipt']}
    assert f['upload'](page, {**result,'selections':{qid:['A']}}).status_code == 409
    saved = f['upload'](page,result)
    assert saved.status_code == 200, saved.text
    assert saved.json()['reviewed_by'] == f['logged']['user']['id'] and saved.json()['selections'][qid] == ['C']
    preview = '/api/v1/scanner/batches/'+f['batch_id']+'/pages/'+page['id']+'/preview'
    assert f['client'].get(preview).status_code == 401
    image = f['client'].get(preview,headers=f['headers'])
    assert image.status_code == 200 and image.content.startswith(b'\x89PNG') and image.headers['X-OMP-Corrected']=='1'
    assert f['client'].get(preview.replace(f['batch_id'],str(uuid4())),headers=f['headers']).status_code == 404
    assert f['upload'](page,result).json()['id'] == page['id']
    assert f['client'].post(path,headers=f['headers'],json=body).status_code == 409
    remote = '/api/v1/pages/' + page['id']
    def correct(snapshot):
        return f['client'].put(remote,headers=f['headers'],json={'review_snapshot':snapshot,'batch_id':f['batch_id'],
            'group_id':f['group_id'],'reason':'再次核对','selections':{qid:['A']}})
    snapshot = {k:saved.json()[k] for k in before}
    assert correct(snapshot).status_code == 409
    with db.connect() as conn:
        db.put(conn,'exceptions',{'batch_id':f['batch_id'],'page_id':page['id'],'kind':'scan_quality','source':'scanner','status':'open'})
    assert correct(snapshot).json()['selections'][qid] == ['A']
    assert correct(snapshot).status_code == 409
    with db.connect() as conn:
        row = db.get(conn,page['id'],'pages')
        row['linked_submission_id'] = str(uuid4())
        db.put(conn,'pages',row)
        second_batch = db.put(conn,'scan-batches',{**db.get(conn,f['batch_id'],'scan-batches'),
            'id':str(uuid4()),'scanner_device_id':'another-scanner'})
        db.put(conn,'pages',{**row,'id':str(uuid4()),'batch_id':second_batch['id'],'linked_submission_id':None})
    assert correct({**snapshot,'selections':{qid:['A']}}).status_code == 409
    package = f['client'].get('/api/v1/scanner/projects/'+f['project']['id']+'/package?capability=recognition-review-1',headers=f['headers'])
    assert package.status_code == 200, package.text
    flags = package.json()['subject_candidate_flags'][f['subject']['id']]
    assert flags['duplicates'] == [original['candidate_number']] and flags['other_pending'] == flags['duplicates']


def test_local_pipeline_grading_cuts_archive_release_and_deletion(pipeline,monkeypatch):
    f=pipeline;client=f['client'];headers=f['headers'];post=f['post'];pages=f['pages']
    assert 'answer' not in f['config']['template']['questions'][0] and 'points' not in f['config']['template']['questions'][0]
    for page in pages:
        response=f['upload'](page);assert response.status_code==200,response.text
        assert response.json()['recognition_source']=='device'
        assert f['upload'](page).json()['id']==page['id']
    with db.connect() as connection:assert not any(j['kind']=='process-page' for j in db.objects(connection,'jobs'))
    local=[{'candidate_number':'123','pages':[p['id'] for p in pages]}]
    post('scan-batches/'+f['batch_id']+'/pair',{'local_pairs':list(reversed(local[0]['pages']))},status=409)
    post('scan-batches/'+f['batch_id']+'/pair',{'local_pairs':local})
    question=f['template']['questions'][1];task=post('tasks/claim',{'template_id':f['template']['id'],'question_id':question['id']})
    original=storage.materialize
    def require_local_cut(relative):
        assert not relative.endswith('.png'),'server should use uploaded cuts'
        return original(relative)
    with monkeypatch.context() as patch:
        patch.setattr(storage,'materialize',require_local_cut)
        response=client.get('/api/v1/tasks/'+task['id']+'/image',headers=headers)
        assert response.status_code==200,response.text
        import numpy as np
        image=cv2.imdecode(np.frombuffer(response.content,np.uint8),cv2.IMREAD_GRAYSCALE)
        assert image.shape==(252,400)
    post('tasks/'+task['id']+'/score',{'score':2,'idempotency_key':'local-graded'})
    result=client.get('/api/v1/results',params={'group_id':f['group_id']},headers=headers).json();assert result[0]['total']==5
    close_scanning(client,f['group_id'],headers)
    post('results/publish',{'group_id':f['group_id']})
    archived=post('projects/'+f['project']['id']+'/archive')
    from server.archive import verify
    _,manifest,_=verify(archived['id']);assert sum(e['path'].endswith('.cuts.zip') for e in manifest)==2
    release=post('projects/'+f['project']['id']+'/release-preview',{'archive_id':archived['id'],'mode':'local'});assert release['file_count']==6
    post('projects/'+f['project']['id']+'/release',{'plan_id':release['id'],'confirm':True})
    with monkeypatch.context() as patch:
        patch.setattr(storage,'materialize',require_local_cut)
        assert client.get('/api/v1/tasks/'+task['id']+'/image',headers=headers).status_code==200
    plan=post('projects/'+f['project']['id']+'/deletion-preview')
    queued=post('deletion-plans/'+plan['id']+'/confirm',{'confirm':True,'reason':'本地识读链路验收'},status=202);jobs.execute(queued['job_id'])
    with db.connect() as connection:assert db.get(connection,plan['id'])['status']=='completed'
    assert not any((db.ROOT/'pages'/(p['id']+suffix)).exists() for p in pages for suffix in ('.image','.png','.cuts.zip'))


def test_local_pipeline_rejects_changed_config_and_malformed_result(pipeline):
    f=pipeline;post=f['post'];page=f['pages'][0]
    changed={**f['registration'],'config_sha256':'changed'}
    post('scanner/batches/'+str(uuid4()),changed,status=409)
    for key,value in (('source_sha256','0'*64),('candidate_number','x'),('engine_version','unknown'),('selections',{})):
        result=copy.deepcopy(page['result']);result[key]=value;response=f['upload'](page,result)
        assert response.status_code in (409,422),response.text
    with db.connect() as connection:assert not db.objects(connection,'pages')
    response=f['upload'](page);assert response.status_code==200,response.text


def test_statistics_scanner_preserves_explicit_batch_grade(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        client.headers.update(setup(client))

        def post(path, data):
            response = client.post('/api/v1/' + path, json=data)
            assert response.is_success, response.text
            return response.json()

        first, second, unrelated = [post('grades', {'name': name})['id'] for name in ('高一', '高二', '高三')]
        project = post('projects', {'name': '两年级问卷', 'category': 'statistics'})
        subject = post('subjects', {'project_id': project['id'], 'name': '统计'})
        group = post('groups', {'subject_id': subject['id'], 'name': '共用题卡', 'grade_ids': [first, second]})
        template = post('templates', {'group_id': group['id'], 'name': '统计题卡', 'paper': 'A4', 'sides': 1,
                                      'layout_version': 3, 'candidate_enabled': False, 'candidate_length': 3,
                                      'questions': [{'number': 1, 'type': 'single', 'options': 4, 'choice_style': 'compact',
                                                     'regions': [{'page': 1, 'x': 15, 'y': 60, 'width': 40, 'height': 6}]}]})
        template = post(f"templates/{template['id']}/publish", {})
        catalog = client.get('/api/v1/scanner/catalog').raise_for_status().json()
        package = client.get(f"/api/v1/scanner/projects/{project['id']}/package",
                             params={'capability': 'statistics-sheet-1'}).raise_for_status().json()
        for collection in (catalog['groups'], package['groups']):
            card = next(entry for entry in collection if entry['id'] == group['id'])
            assert card['statistics_mode'] and card['grade_id'] == first and card['grade_name'] == '高一'
            assert card['grade_ids'] == [first, second]
            assert card['grades'] == [{'id': first, 'name': '高一'}, {'id': second, 'name': '高二'}]
        config = package['groups'][0]
        registration = {'group_id': group['id'], 'template_id': template['id'],
                        'template_revision': template['revision'], 'config_sha256': config['config_sha256'],
                        'capture_mode': 'separate', 'back_order': 'same'}
        endpoint = 'scanner/batches/' + str(uuid4())
        batch = post(endpoint, {**registration, 'statistics_grade_id': second})
        assert batch['grade_id'] == first and batch['statistics_grade_id'] == second
        assert post(endpoint, {**registration, 'statistics_grade_id': second}) == batch
        for grade in (first, None):
            assert client.post('/api/v1/' + endpoint, json={**registration, 'statistics_grade_id': grade}).status_code == 409
        assert client.post('/api/v1/scanner/batches/' + str(uuid4()), json={
            **registration, 'statistics_grade_id': unrelated,
        }).status_code == 422
        browser = post('scan-batches', {'group_id': group['id'], 'statistics_grade_id': first})
        assert browser['statistics_grade_id'] == first
        assert client.post('/api/v1/scan-batches', json={
            'group_id': group['id'], 'statistics_grade_id': unrelated,
        }).status_code == 422
        legacy = post('scanner/batches/' + str(uuid4()), registration)
        assert 'statistics_grade_id' not in legacy
        batches = client.get('/api/v1/scan-batches', params={'group_id': group['id']}).raise_for_status().json()
        assert {value['id']: value.get('statistics_grade_id') for value in batches} == {
            batch['id']: second, browser['id']: first, legacy['id']: None,
        }
        for grade_id, expected in ((second, {batch['id']: '高二'}),
                                   (None, {batch['id']: '高二', browser['id']: '高一', legacy['id']: ''})):
            params = {'group_id': group['id']}
            if grade_id is not None:
                params['statistics_grade_id'] = grade_id
            exported = client.get('/api/v1/exports/scans', params=params).raise_for_status()
            rows = csv.DictReader(exported.content.decode('utf-8-sig').splitlines())
            assert {row['批次编号']: row['年级'] for row in rows} == expected


def test_normal_upload_rejects_a_student_already_confirmed_on_another_card(pipeline):
    f = pipeline
    for page in f['pages']:
        response = f['upload'](page)
        assert response.status_code == 200, response.text
    with db.connect() as connection:
        sibling = db.put(connection, 'groups', {'subject_id': f['subject']['id'], 'name': '备用题卡'})
        db.put(connection, 'submissions', {
            'group_id': sibling['id'], 'student_id': f['student']['id'],
            'candidate_number': '123', 'pages': [], 'status': 'absent',
        })

    local_pairs = [{'candidate_number': '123', 'pages': [page['id'] for page in f['pages']]}]
    error = f['post']('scan-batches/' + f['batch_id'] + '/pair', {
        'local_pairs': local_pairs, 'normal_only': True,
    }, status=409)
    assert '本科目已有答卷' in error['detail']
    with db.connect() as connection:
        assert not db.find(connection, 'submissions', group_id=f['group_id'])
        assert len(db.find(connection, 'pages', batch_id=f['batch_id'])) == 2


def test_replacing_template_before_first_capture_rejects_old_batch_uploads(pipeline):
    f=pipeline;old=f['template'];post=f['post']
    new=post('templates',{'name':'新版','group_id':f['group_id'],'paper':'A4','sides':2,
        'questions':[{**q,'id':str(uuid4())} for q in old['questions']]})
    post('templates/'+new['id']+'/publish',{'replace_id':old['id']})
    page=f['pages'][0]
    assert f['upload'](page).status_code==409
    response=f['client'].post('/api/v1/scan-batches/'+f['batch_id']+'/pages',headers=f['headers'],
        data={'side':'front','capture_id':str(uuid4()),'sequence':1},files={'file':('page.jpg',page['original'])})
    assert response.status_code==409
    with db.connect() as connection:assert not db.objects(connection,'pages')


def test_project_storage_schedules_all_local_recognition_outputs(pipeline,monkeypatch):
    from pathlib import Path
    f=pipeline;monkeypatch.setenv('OMP_STORAGE','local')
    remote={}
    class S3:
        def upload_file(self,source,bucket,key):remote[(bucket,key)]=Path(source).read_bytes()
    monkeypatch.setattr(storage.Storage,'s3',lambda self:S3())
    connection=f['post']('storage-connections',{'name':'考试专用桶','kind':'ros','endpoint':'https://s3.example.test','bucket':'exam-bucket','prefix':'exam','access_key':'fake-access','secret_key':'fake-secret'},status=201)
    response=f['client'].put('/api/v1/projects/'+f['project']['id']+'/storage',json={'connection_id':connection['id']},headers=f['headers']);assert response.status_code==200
    page=f['pages'][0];response=f['upload'](page);assert response.status_code==200,response.text
    with db.connect() as conn:queued=db.find(conn,'jobs',project_id=f['project']['id'])
    assert len(queued)==3 and {j['payload']['relative'] for j in queued}=={'pages/'+page['id']+suffix for suffix in ('.image','.png','.cuts.zip')}
    for job in queued:jobs.execute(job['id'])
    assert len(remote)==3 and all(bucket=='exam-bucket' for bucket,key in remote)
    with db.connect() as conn:
        refs=db.objects(conn,'storage-assets');assert len(refs)==3 and all(r['connection_id']==connection['id'] for r in refs)
    assert f['upload'](page).status_code==200
    with db.connect() as conn:assert len(db.find(conn,'jobs',project_id=f['project']['id']))==3
    bad=copy.deepcopy(page['result']);bad['cuts'][0]['region']['x']+=1
    assert f['upload'](page,bad).status_code==422


def test_local_pipeline_batch_ownership_and_project_freeze(pipeline):
    f=pipeline;client=f['client'];headers=f['headers']
    # Existing identifier cannot be reassigned to another metadata snapshot.
    changed={**f['registration'],'template_revision':99}
    f['post']('scanner/batches/'+f['batch_id'],changed,status=409)
    with db.connect() as connection:
        group=db.get(connection,f['group_id']);group['frozen']=True;db.put(connection,'groups',group)
    assert f['upload'](f['pages'][0]).status_code==409
    with db.connect() as connection:assert not db.objects(connection,'pages')



@pytest.mark.parametrize('mode', ['open', 'grade', 'selected'])
@pytest.mark.parametrize('operator_corrected', [False, True])
def test_schoolwide_scan_enrollment(pipeline, mode, operator_corrected):
    f = pipeline
    client, headers, post = f['client'], f['headers'], f['post']
    group_id = f['group_id']
    outside_class = post('classes', {'name': '跨年级班', 'grade': '11'})
    numbers = ['456', '654', '789']
    outside = [post('students', {'name': '学生' + n, 'candidate_number': n, 'class_id': outside_class['id']}) for n in numbers]
    with db.connect() as conn:
        group = db.get(conn, group_id, 'groups')
        roster = db.get(conn, group['roster_id'], 'rosters')
        db.put(conn, 'rosters', {**roster, 'source': 'manual', 'student_ids': [f['student']['id']]})
        db.put(conn, 'groups', {**group, 'grade_id': f['cls']['grade_id'], 'roster_mode': mode})

    def package():
        response = client.get('/api/v1/scanner/projects/' + f['project']['id'] + '/package', headers=headers)
        response.raise_for_status()
        return next(g for g in response.json()['groups'] if g['id'] == group_id)

    config = package()
    flags = {s['candidate_number']: s['in_roster'] for s in config['roster']}
    assert config['roster_mode'] == mode and flags == {'123': True, **dict.fromkeys(numbers, False)}
    assert config['confirmed_candidates'] == [] and config['confirmed_sheets'] == 0

    front, back = f['pages']
    def corrected_upload(number):
        return f['upload'](front, {**front['result'], 'candidate_number': number,
            'operator_correction': {'original_number': '?23', 'original_absent': False}})

    unknown = corrected_upload('999')
    assert unknown.status_code == 422 and '全校学生库' in unknown.json()['detail']
    def set_legacy_duplicate(enabled):
        # Recreate a historical number collision in this test's private database schema.
        with db.connect() as conn:
            conn.execute('ALTER TABLE objects DISABLE TRIGGER student_candidate_update')
            db.put(conn, 'students', {**outside[2], 'candidate_number': '456' if enabled else '789'})
            conn.execute('ALTER TABLE objects ENABLE TRIGGER student_candidate_update')

    set_legacy_duplicate(True)
    ambiguous = corrected_upload('456')
    assert ambiguous.status_code == 409 and '多个学生' in ambiguous.json()['detail']
    set_legacy_duplicate(False)
    with db.connect() as conn:
        assert not db.find(conn, 'pages', batch_id=f['batch_id'])

    uploaded = corrected_upload('456') if operator_corrected else f['upload'](front, {**front['result'], 'candidate_number': '456'})
    assert uploaded.status_code == 200, uploaded.text
    after_upload = package()
    assert next(s for s in after_upload['roster'] if s['candidate_number'] == '456')['in_roster']
    assert after_upload['confirmed_students'] == 0
    f['upload'](back).raise_for_status()

    correction_url = '/api/v1/pages/' + front['id']
    def correct(number):
        return client.put(correction_url, headers=headers, json={'candidate_number': number, 'reason': '核对纸面考号'})

    set_legacy_duplicate(True)
    assert correct('456').status_code == 409
    set_legacy_duplicate(False)
    assert correct('999').status_code == 422
    assert correct('45').status_code == 422
    correct('654').raise_for_status()
    assert next(s for s in package()['roster'] if s['candidate_number'] == '654')['in_roster']

    # Pairing can receive pages captured before the package or membership was refreshed.
    def set_pending_number(number):
        with db.connect() as conn:
            page = db.get(conn, front['id'], 'pages')
            db.put(conn, 'pages', {**page, 'candidate_number': number})

    pair_path = 'scan-batches/' + f['batch_id'] + '/pair'
    set_pending_number('999')
    assert '全校学生库' in post(pair_path, status=409)['detail']
    set_legacy_duplicate(True)
    set_pending_number('456')
    assert '多个学生' in post(pair_path, status=409)['detail']
    set_legacy_duplicate(False)
    set_pending_number('789')
    post(pair_path)
    post(pair_path)  # idempotent receipt
    confirmed = package()
    assert confirmed['confirmed_students'] == confirmed['confirmed_sheets'] == 1
    assert confirmed['confirmed_candidates'] == ['789'] and all(s['in_roster'] for s in confirmed['roster'])
    roster_response = client.get('/api/v1/groups/' + group_id + '/roster', headers=headers).json()
    assert roster_response['mode'] == mode
    assert {s['candidate_number']: s['status'] for s in roster_response['students']} == {
        '123': 'unscanned', '456': 'unscanned', '654': 'unscanned', '789': 'scanned'}
    with db.connect() as conn:
        assert len(db.objects(conn, 'students')) == 4
        assert db.get(conn, group_id, 'groups')['expected_students'] == 4


def test_server_recognition_enrolls_before_pairing(pipeline):
    f = pipeline
    grade = f['post']('grades', {'name': '其他年级'})
    with db.connect() as conn:
        group = db.get(conn, f['group_id'], 'groups')
        db.put(conn, 'groups', {**group, 'grade_id': grade['id'], 'roster_mode': 'grade', 'roster_id': None})
    page = f['pages'][0]
    response = f['client'].post('/api/v1/scan-batches/' + f['batch_id'] + '/pages', headers=f['headers'],
        data={'capture_id': page['id'], 'sequence': 1, 'side': 'front'},
        files={'file': ('sheet.jpg', page['original'], 'image/jpeg')})
    response.raise_for_status()
    jobs.process_page(page['id'])
    roster = f['client'].get('/api/v1/groups/' + f['group_id'] + '/roster', headers=f['headers']).json()
    assert roster['mode'] == 'grade'
    assert [(s['id'], s['status']) for s in roster['students']] == [(f['student']['id'], 'unscanned')]


def test_reviewed_absence_and_replayed_upload(pipeline):
    f=pipeline
    page=f['pages'][0]
    f['client'].put('/api/v1/groups/'+f['group_id']+'/grade',headers=f['headers'],json={'grade_id':f['cls']['grade_id']}).raise_for_status()
    correction={'original_number':'?23','original_absent':False}
    result={**page['result'],'absent_mark':True,'operator_correction':correction}
    response=f['upload'](page,result)
    assert response.status_code==200,response.text
    assert response.json()['absent_mark'] and response.json()['operator_correction']==correction
    assert f['upload'](page,result).status_code==200
    assert f['upload'](page,{**result,'absent_mark':False}).status_code==409


def test_single_jpeg_upload_review_archive_and_cleanup(pipeline,monkeypatch,pg_database_url):
    import io
    from pathlib import Path
    from PIL import Image
    from server.archive import verify
    f=pipeline;client=f['client'];headers=f['headers'];post=f['post'];remote={}
    class S3:
        def upload_file(self,source,bucket,key):remote[(bucket,key)]=Path(source).read_bytes()
        def download_file(self,bucket,key,target):Path(target).write_bytes(remote[(bucket,key)])
        def delete_object(self,Bucket,Key):remote.pop((Bucket,Key),None)
        def generate_presigned_url(self,*args,**kwargs):return 'https://media.example.test/full-sheet.jpg'
    monkeypatch.setattr(storage.Storage,'s3',lambda self:S3())
    connection=post('storage-connections',{'name':'整页JPEG','kind':'ros','endpoint':'https://s3.example.test','bucket':'exam-bucket','prefix':'exam','access_key':'fake-access','secret_key':'fake-secret'},status=201)
    client.put('/api/v1/projects/'+f['project']['id']+'/storage',headers=headers,json={'connection_id':connection['id'],'review_image_delivery':'direct'}).raise_for_status()
    contents={}
    for page in f['pages']:
        quality = 60 if page['side'] == 'front' else 90
        prepared=prepare_upload(f['root'],{'capture_id':page['id'],'normalized_sha256':page['result']['normalized_sha256'],
                                          'jpeg_quality': quality})
        content=(f['root']/'processed'/page['id']/'sheet.jpg').read_bytes();contents[page['id']]=content
        assert prepared['quality'] == quality and prepared['size'] == len(content)
        with Image.open(io.BytesIO(content)) as image:assert image.format=='JPEG' and image.mode=='L' and image.size==(840,1188)
        result={k:v for k,v in page['result'].items() if k not in ('cuts','local_cuts_sha256')}
        result.update(upload_format='jpeg-sheet-1',normalized_sha256=prepared['sha256'])
        def upload(value=result,picture=content):
            return client.post('/api/v1/scanner/batches/'+f['batch_id']+'/pages',headers=headers,
                data={'capture_id':page['id'],'side':page['side'],'sequence':1,'manifest':json.dumps(value)},files={'normalized':('sheet.jpg',picture,'image/jpeg')})
        assert upload({**result,'normalized_sha256':'0'*64}).status_code==422
        assert upload(picture=(f['root']/'processed'/page['id']/'normalized.png').read_bytes()).status_code==422
        uploaded=upload();assert uploaded.status_code==200,uploaded.text
        assert uploaded.json()['upload_format']=='jpeg-sheet-1' and 'local_cuts' not in uploaded.json()
        assert upload().status_code==200
        assert list((db.ROOT/'pages').glob(page['id']+'.*'))==[db.ROOT/'pages'/(page['id']+'.jpg')]
    with db.connect() as conn:queued=db.find(conn,'jobs',project_id=f['project']['id'])
    assert len(queued)==2
    for job in queued:jobs.execute(job['id'])
    assert len(remote)==2 and all(key.endswith('.jpg') for bucket,key in remote)
    post('scan-batches/'+f['batch_id']+'/pair',{'local_pairs':[{'candidate_number':'123','pages':[p['id'] for p in f['pages']]}]})
    q=f['template']['questions'][1];task=post('tasks/claim',{'template_id':f['template']['id'],'question_id':q['id']})
    base='/api/v1/tasks/'+task['id']
    def no_crop(*args,**kwargs):raise AssertionError('整页清单与图片代理不需要服务端裁切')
    with monkeypatch.context() as patch:
        patch.setattr(Image.Image,'crop',no_crop)
        manifest=client.get(base+'/image-manifest',headers=headers).json()
        assert len(manifest['pages'])==2 and len(manifest['regions'])==2
        for source in manifest['pages']:
            assert source['direct_url'].endswith('full-sheet.jpg')
            response=client.get('/api/v1'+source['proxy_url'],headers=headers)
            assert response.status_code==200 and response.headers['content-type']=='image/jpeg'
            assert response.content in contents.values()
    crop=client.get(base+'/image',headers=headers)
    assert crop.status_code==200 and crop.headers['content-type']=='image/jpeg'
    post('tasks/'+task['id']+'/score',{'score':2,'idempotency_key':'jpeg-graded'})
    close_scanning(client,f['group_id'],headers);post('results/publish',{'group_id':f['group_id']})
    with db.connect() as conn:sub=db.find(conn,'submissions',group_id=f['group_id'])[0]
    analysis=f"/api/v1/analysis/groups/{f['group_id']}/answers/{sub['id']}/{q['id']}"
    with monkeypatch.context() as patch:
        patch.setattr(Image.Image,'crop',no_crop)
        response=client.get(analysis+'/image-manifest',headers=headers);assert response.status_code==200,response.text
        for source in response.json()['pages']:
            assert client.get('/api/v1'+source['proxy_url'],headers=headers).content in contents.values()
        assert client.get(analysis+'/image-manifest').status_code==401
    archived=post('projects/'+f['project']['id']+'/archive');_,manifest,_=verify(archived['id'])
    assert {e['path'] for e in manifest if e['path'].startswith('pages/')}=={'pages/'+p['id']+'.jpg' for p in f['pages']}
    from server.recovery import restore
    backup=post('system/backup');target=f['tmp_path']/'restored'
    restore(db.ROOT/'backups'/backup['filename'],target,db.ROOT,backup['sha256'],database_url=pg_database_url())
    assert {path.name for path in (target/'pages').iterdir()}=={p['id']+'.jpg' for p in f['pages']}
    for page in f['pages']:assert (target/'pages'/(page['id']+'.jpg')).read_bytes()==contents[page['id']]
    release=post('projects/'+f['project']['id']+'/release-preview',{'archive_id':archived['id'],'mode':'local'});assert release['file_count']==2
    post('projects/'+f['project']['id']+'/release',{'plan_id':release['id'],'confirm':True})
    for page in f['pages']:
        assert not (db.ROOT/'pages'/(page['id']+'.jpg')).exists()
        assert storage.materialize('pages/'+page['id']+'.jpg').read_bytes()==contents[page['id']]
    plan=post('projects/'+f['project']['id']+'/deletion-preview')
    job=post('deletion-plans/'+plan['id']+'/confirm',{'confirm':True,'reason':'整页JPEG验证'},status=202);jobs.execute(job['job_id'])
    with db.connect() as conn:assert db.get(conn,plan['id'])['status']=='completed'
    assert not remote and not list((db.ROOT/'pages').glob('*.jpg'))


def test_jpeg_preparation_preserves_local_scans_and_rejects_changed_image(pipeline):
    f=pipeline;page=f['pages'][0];folder=f['root']/'processed'/page['id']
    prepared=prepare_upload(f['root'],{'capture_id':page['id'],'normalized_sha256':page['result']['normalized_sha256']})
    assert prepared['quality']==80 and (folder/'normalized.png').is_file() and (folder/'cuts.zip').is_file()
    assert (f['root']/'pages'/f['batch_id']/(page['id']+'.jpg')).read_bytes()==page['original']
    with pytest.raises(ValueError,match='校正图校验失败'):
        prepare_upload(f['root'],{'capture_id':page['id'],'normalized_sha256':'0'*64})
