"""Direct upload lifecycle, using a private database schema and an in-memory object store."""
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from threading import Event
import time
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import HTTPException
from PIL import Image

from server import db, jobs, review_images, ros_review_images, scan_image_access, scanner_pipeline as pipeline, storage, workflow
from server.review import save_review_score


class Store:
    kind = 'ros'
    supports_direct_upload = True
    connection_id = 'fake'

    def __init__(self):
        self.blobs = {}

    def location(self):
        return 'fake-bucket'

    def presigned_put_url(self, key, **kwargs):
        return 'memory://' + key

    def read_bytes(self, key):
        return self.blobs[key]

    def put_bytes(self, key, data, content_type=None, **kwargs):
        self.blobs[key] = data

    def delete_object(self, key):
        self.blobs.pop(key, None)

    delete = delete_object

    def signed_url(self, key, expires):
        assert key in self.blobs
        return 'https://ros.example.test/' + key


@pytest.fixture
def scan(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    db.initialize()
    store = Store()
    monkeypatch.setattr(pipeline, 'Storage', lambda project_id: store)

    def locate(ref):
        assert (ref['backend'], ref['location'], ref['connection_id']) == ('ros', 'fake-bucket', 'fake')
        return store

    monkeypatch.setattr(pipeline, 'for_reference', locate)
    monkeypatch.setattr(ros_review_images, 'for_reference', locate)
    monkeypatch.setattr(scan_image_access, 'for_reference', locate)
    now = SimpleNamespace(value=time.time())
    monkeypatch.setattr(pipeline, 'time', SimpleNamespace(time=lambda: now.value, monotonic=time.monotonic))
    actor = {'id': str(uuid4()), 'role': 'scanner'}
    with db.connect() as cx:
        project = db.put(cx, 'projects', {'name': 'test'})
        subject = db.put(cx, 'subjects', {'project_id': project['id']})
        group = db.put(cx, 'groups', {'subject_id': subject['id']})
        template = db.put(cx, 'templates', {'group_id': group['id'], 'name': 'sample', 'paper': 'A4',
                                           'sides': 2, 'revision': 1, 'questions': []})
        db.put(cx, 'groups', {**group, 'template_id': template['id']})
        batch = db.put(cx, 'scan-batches', {'group_id': group['id'], 'template_id': template['id'],
                                            'scanner_device_id': actor['id'], 'template_revision': 1, 'status': 'front'})
    picture = BytesIO()
    Image.new('L', (840, 1188), 255).save(picture, format='JPEG')
    data = picture.getvalue()
    digest = pipeline.checksum(data)
    manifest = {'upload_format': 'jpeg-sheet-1', 'normalized_sha256': digest, 'source_sha256': digest,
                'engine_version': pipeline.ENGINE_VERSION, 'config_sha256': pipeline.config_hash(template),
                'template_id': template['id'], 'template_revision': 1, 'absent_mark': False, 'selections': {},
                'candidate_number': None}
    capture = str(uuid4())
    body = {'capture_id': capture, 'sequence': 1, 'side': 'back', 'size': len(data), 'sha256': digest,
            'manifest': manifest}

    def register():
        ticket = pipeline.register_page_upload(batch['id'], body, actor)
        store.blobs[ticket['object_key']] = data
        return ticket

    def commit(ticket):
        return pipeline.commit_page_upload(batch['id'], {**body, 'registration_id': ticket['registration_id']}, actor)

    def records(kind='scanner-upload-intents'):
        with db.connect() as cx:
            return db.objects(cx, kind)

    return SimpleNamespace(store=store, now=now, register=register, commit=commit, records=records,
                           capture=capture, data=data, project=project, batch=batch)


def test_ros_admission_keeps_only_remote_jpeg_and_delivers_masked_crop(scan, monkeypatch, tmp_path):
    with db.connect() as cx:
        db.put(cx, 'projects', {**scan.project, 'storage_connection_id': 'fake', 'ros_scan_only': True})
    ticket = scan.register()
    page = scan.commit(ticket)
    assert page['ros_scan_only']
    assert scan.commit(ticket)['id'] == page['id']
    with db.connect() as cx:
        assert 'ros_admitted_sha256' not in workflow.batch_progress(cx, scan.batch, include_receipts=True)
    recognized = {**page, 'status': 'recognized', 'linked_submission_id': str(uuid4())}
    receipt = workflow._page_progress([recognized], set(), True)
    assert receipt['ros_admitted_sha256'] == {page['id']: page['normalized_sha256']}
    assert 'ros_admitted_sha256' not in workflow._page_progress([{**recognized, 'excluded': True}], set(), True)
    asset, = scan.records('storage-assets')
    assert not (tmp_path / asset['relative']).exists()
    row = {'relative': asset['relative'], 'sha256': asset['sha256'], 'project_id': scan.project['id'],
           'ros_scan_only': True, 'width': 840, 'height': 1188, 'rect': [100, 200, 30, 40],
           'masks': [[105, 206, 10, 11]]}
    picture = BytesIO()
    Image.new('RGB', (840, 1188), 'black').save(picture, format='JPEG')
    with db.connect() as cx:
        data = picture.getvalue()
        row['sha256'] = pipeline.checksum(data)
        db.put(cx, 'storage-assets', {**asset, 'sha256': row['sha256']})
    scan.store.blobs[asset['key']] = data
    delivered = review_images.manifest_for('direct', [row], '/tasks/test')
    direct, = delivered['pages']
    assert direct['direct_url'].startswith('https://ros.example.test/') and '/review-cache/' in direct['direct_url']
    assert delivered['regions'] == [{'page': 0, 'rect': None}]
    cached, = scan.records(ros_review_images.KIND)
    rendered = scan.store.blobs[cached['key']]
    with Image.open(BytesIO(rendered)) as crop:
        assert crop.size == (30, 40)
        assert crop.getpixel((5, 6)) == (255, 255, 255)
        assert crop.getpixel((4, 6)) == (0, 0, 0)
    assert review_images.proxy_for([row], 0, direct['key']).body == rendered
    refreshed = review_images.manifest_for('direct', [row], '/tasks/test')
    assert {k: v for k, v in refreshed.items() if k != 'pages'} == {k: v for k, v in delivered.items() if k != 'pages'}
    assert len(refreshed['pages']) == len(delivered['pages'])
    for r_page, d_page in zip(refreshed['pages'], delivered['pages']):
        assert {k: v for k, v in r_page.items() if k != 'expires_in'} == {k: v for k, v in d_page.items() if k != 'expires_in'}
        assert 1 <= r_page['expires_in'] <= d_page['expires_in']
    monkeypatch.setattr(ros_review_images, 'time', SimpleNamespace(time=lambda: cached['expires_at'] + 1))
    ros_review_images.sweep()
    assert cached['key'] not in scan.store.blobs
    assert asset['key'] in scan.store.blobs
    assert not scan.records(ros_review_images.KIND)


def test_ros_recognition_releases_database_write_lock_before_omr(scan, monkeypatch):
    original = pipeline._cloud_read
    calls = []

    def read(template, side, data):
        with db.connect() as cx:
            can_write, = cx.execute(
                'SELECT pg_try_advisory_xact_lock(1330466817, hashtext(current_schema()::text))'
            ).fetchone()
        assert can_write
        calls.append(side)
        return original(template, side, data)

    monkeypatch.setattr(pipeline, '_cloud_read', read)
    ticket = scan.register()
    page = scan.commit(ticket)
    assert page['status'] == 'recognized'
    assert scan.commit(ticket)['id'] == page['id']
    assert calls == ['back']


def test_ros_reuses_client_until_connection_credentials_change(monkeypatch):
    settings = {'kind': 'ros', 'bucket': 'fake', 'endpoint': 'https://ros.example.test',
                'access_key': 'fake-key', 'secret_key': 'fake-secret'}
    monkeypatch.setattr(storage, '_make_s3_client', lambda *args, **kwargs: object())
    storage._ros_client.cache_clear()
    try:
        with ThreadPoolExecutor(max_workers=4) as pool:
            clients = list(pool.map(lambda _: storage.Storage(settings=settings).s3(), range(8)))
        assert all(client is clients[0] for client in clients)
        assert storage.Storage(settings={**settings, 'secret_key': 'changed'}).s3() is not clients[0]
    finally:
        storage._ros_client.cache_clear()


@pytest.mark.parametrize('written', [False, True])
def test_put_failure_tracks_unacknowledged_object(scan, monkeypatch, written):
    ticket = scan.register()

    def interrupted(key, data, **kwargs):
        if written:
            scan.store.blobs[key] = data
        raise TimeoutError('lost response')

    monkeypatch.setattr(scan.store, 'put_bytes', interrupted)
    with pytest.raises(TimeoutError):
        scan.commit(ticket)
    intent, = scan.records()
    assert intent['status'] == 'cleanup_pending' and intent['pending_final_keys'] == [intent['object_key']]
    assert (intent['object_key'] in scan.store.blobs) == written
    assert not scan.records('pages') and not scan.records('storage-assets')
    scan.now.value += 4200
    jobs.cleanup_scanner_uploads()
    assert not scan.records() and not scan.store.blobs


def test_legacy_lost_put_recovered_from_expired_lease(scan):
    scan.register()
    intent, = scan.records()
    key = intent['object_key']
    scan.store.blobs[key] = scan.data
    with db.connect() as cx:
        db.put(cx, 'scanner-upload-intents', {**intent, 'active_commits': [
            {'token': 'interrupted', 'final_key': key, 'started_at': scan.now.value}]})
    scan.now.value += 4200
    jobs.cleanup_scanner_uploads()
    assert not scan.records() and not scan.store.blobs


def test_slow_cleanup_does_not_lock_writes_or_delete_re_registered_page(scan, monkeypatch):
    old = scan.register()
    before, = scan.records()
    scan.store.blobs[before['object_key']] = scan.data
    with db.connect() as cx:
        db.put(cx, 'scanner-upload-intents', {**before, 'pending_final_keys': [before['object_key']]})
    scan.now.value += 4200
    deleting, resume = Event(), Event()
    delete = scan.store.delete_object

    def slow_delete(key):
        if key == before['object_key']:
            deleting.set()
            assert resume.wait(10)
        delete(key)

    def grade_other_project():
        with db.connect() as cx:
            p = db.put(cx, 'projects', {'name': 'independent'})
            subject = db.put(cx, 'subjects', {'project_id': p['id']})
            group = db.put(cx, 'groups', {'subject_id': subject['id']})
            question = {'id': str(uuid4()), 'type': 'subjective', 'points': 10, 'review_mode': 'single'}
            template = db.put(cx, 'templates', {'group_id': group['id'], 'questions': [question]})
            sub = db.put(cx, 'submissions', {'group_id': group['id'], 'template_id': template['id'], 'status': 'ready'})
            task = db.put(cx, 'tasks', {'template_id': template['id'], 'question_id': question['id'],
                                        'submission_id': sub['id'], 'user_id': str(uuid4()), 'status': 'claimed'})
            save_review_score(cx, task, sub, question, task['user_id'], str(uuid4()), 700, 700,
                              previous_final=None, round_number=1)
        with db.connect() as cx:
            return db.get(cx, task['id'], 'tasks')['final_score']

    monkeypatch.setattr(scan.store, 'delete_object', slow_delete)
    with ThreadPoolExecutor(2) as executor:
        worker = executor.submit(jobs.cleanup_scanner_uploads)
        try:
            assert deleting.wait(5)
            assert executor.submit(grade_other_project).result(timeout=3) == 7
            ticket = scan.register()
            assert ticket['object_key'] != old['object_key']
            with pytest.raises(HTTPException) as stale:
                scan.commit(old)
            assert stale.value.status_code == 409
            assert scan.commit(ticket)['id'] == scan.capture
        finally:
            resume.set()
        worker.result(timeout=5)
    asset, = scan.records('storage-assets')
    assert asset['key'] != before['object_key']
    assert scan.store.blobs == {asset['key']: scan.data}
    scan.now.value += 4200
    jobs.cleanup_scanner_uploads()
    assert not scan.records() and scan.store.blobs == {asset['key']: scan.data}


def test_superseded_in_flight_put_is_deferred_then_reclaimed(scan, monkeypatch):
    old = scan.register()
    started, resume = Event(), Event()
    put = scan.store.put_bytes

    def slow_put(key, data, **kwargs):
        put(key, data)
        if not started.is_set():
            started.set()
            assert resume.wait(10)

    monkeypatch.setattr(scan.store, 'put_bytes', slow_put)
    with ThreadPoolExecutor(1) as executor:
        first = executor.submit(scan.commit, old)
        try:
            assert started.wait(5)
            prior, = scan.records()
            assert prior['pending_final_keys'] == [prior['object_key']]
            new = scan.register()
            scan.now.value += 325
            jobs.cleanup_scanner_uploads()
            assert prior['object_key'] in scan.store.blobs
        finally:
            resume.set()
        with pytest.raises(HTTPException) as stale:
            first.result(timeout=5)
        assert stale.value.status_code == 409
    assert scan.commit(new)['id'] == scan.capture
    scan.now.value += 4200
    jobs.cleanup_scanner_uploads()
    asset, = scan.records('storage-assets')
    assert scan.store.blobs == {asset['key']: scan.data} and not scan.records()
