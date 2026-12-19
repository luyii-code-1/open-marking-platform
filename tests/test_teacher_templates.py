from concurrent.futures import ThreadPoolExecutor
from threading import Event

import pytest
from fastapi.testclient import TestClient

from server import db, realtime
from server.main import app
from test_scanner_auth import initialize


CARDS = '/api/card/v1/teacher-templates'
DEFINITION = {
    'name': '技术',
    'questions': [{'number': 1, 'type': 'single', 'points': 5, 'options': 4, 'answer': ['A'],
                   'regions': [{'x': 15, 'y': 115, 'width': 90, 'height': 20, 'page': 1}]}],
}


@pytest.fixture
def websocket_finished():
    return Event()


@pytest.fixture
def workspace(tmp_path, monkeypatch, websocket_finished):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    async def observed(scope, receive, send):
        await app(scope, receive, send)
        if scope['type'] == 'websocket':
            websocket_finished.set()

    with TestClient(observed) as client:
        admin, _ = initialize(client)

        def teacher(name):
            account = {'name': name, 'username': name, 'role': 'teacher', 'password': 'a-long-test-password'}
            person = client.post('/api/v1/users', headers=admin, json=account).raise_for_status().json()
            token = client.post('/api/v1/auth/login', json=account).raise_for_status().json()['token']
            return person['id'], {'Authorization': 'Bearer ' + token}

        with db.connect() as connection:
            project = db.put(connection, 'projects', {'name': '期中考试'})
            subject = db.put(connection, 'subjects', {'name': '技术', 'project_id': project['id']})
            group = db.put(connection, 'groups', {'name': '高二', 'subject_id': subject['id']})
        yield client, admin, teacher, group['id']


def change(client, actor, row, action='', *, error=None, **fields):
    url = f"{CARDS}/{row['id']}"
    version = {'expected_version': row['version']}
    if action == 'delete':
        response = client.delete(url, headers=actor, params=version)
    elif action:
        response = client.post(f'{url}/{action}', headers=actor, json={**version, **fields})
    else:
        response = client.put(url, headers=actor, json={**version, **fields})
    if error:
        assert response.status_code == error, response.text
        return
    return response.raise_for_status().json()


def notices(client, actor):
    rows = client.get(CARDS + '/notifications', headers=actor).raise_for_status().json()
    return {row['id']: row for row in rows}


def test_invitation_visibility_and_deletion_before_joining(workspace):
    client, admin, teacher, group = workspace
    owner, alice = teacher('alice')
    partner, bob = teacher('bob')
    _, outsider = teacher('other')
    candidates = client.get(CARDS + '/teachers', headers=alice).raise_for_status().json()
    assert {row['username'] for row in candidates} == {'bob', 'other'}
    for invalid in ([owner], [partner, partner]):
        assert client.post(CARDS, headers=alice, json={'collaborator_ids': invalid}).status_code == 422

    invitation = {'collaborator_ids': [partner]}
    row = client.post(CARDS, headers=alice, json=invitation).raise_for_status().json()
    assert row['can_delete']
    assert row['id'] in notices(client, bob)
    assert client.get(CARDS, headers=bob).json()[0]['id'] == row['id']
    assert client.get(CARDS, headers=outsider).json() == []
    assert client.get(f"{CARDS}/{row['id']}", headers=outsider).status_code == 403
    change(client, outsider, row, name='越权', error=403)
    change(client, bob, row, 'delete', error=403)
    change(client, alice, row, 'delete')

    row = client.post(CARDS, headers=alice, json=invitation).raise_for_status().json()
    opened = change(client, bob, row, 'view')
    change(client, alice, opened, 'delete', error=403)
    change(client, admin, opened, 'delete')

    task = client.post(CARDS + '/assign', headers=admin, json={
        **invitation, 'teacher_id': owner, 'group_id': group,
    }).raise_for_status().json()
    for actor in (alice, bob):
        assert task['id'] in notices(client, actor)
        change(client, actor, task, 'delete', error=403)
    change(client, admin, task, 'delete')


def test_concurrent_writes_and_collaborator_refresh(workspace, monkeypatch, websocket_finished):
    client, _, teacher, _ = workspace
    _, alice = teacher('alice')
    partner, bob = teacher('bob')
    monkeypatch.setenv('OMP_WS_ORIGINS', 'http://testserver')
    monkeypatch.setattr(realtime, 'POLL_SECONDS', .02)
    with client.websocket_connect('/api/v1/events', headers={'origin': 'http://testserver'}) as socket:
        socket.send_json({'type': 'auth', 'token': bob['Authorization'].split()[1]})
        assert socket.receive_json() == {'type': 'ready'}
        row = client.post(CARDS, headers=alice, json={
            'definition': DEFINITION, 'collaborator_ids': [partner],
        }).raise_for_status().json()
        assert 'teacher-templates' in socket.receive_json()['roots']
        url = f"{CARDS}/{row['id']}"
        with ThreadPoolExecutor(2) as pool:
            writes = [pool.submit(client.put, url, headers=actor, json={
                'expected_version': row['version'], 'description': text,
            }) for actor, text in [(alice, '信息'), (bob, '通用')]]
            results = [task.result() for task in writes]
        assert sorted(response.status_code for response in results) == [200, 409]
        assert 'teacher-templates' in socket.receive_json()['roots']
        latest = client.get(url, headers=bob).raise_for_status().json()
        winner = next(response.json() for response in results if response.status_code == 200)
        assert latest['description'] == winner['description']
        assert latest['version'] == row['version'] + 1
        # ExitStack cancels the ASGI task immediately after sending disconnect.
        # Wait for the endpoint to finish joining its sender and receiver first.
        socket.close()
        assert websocket_finished.wait(5), 'WebSocket handler did not shut down'
        assert not app.state.event_hub.clients


def test_shared_card_requires_current_agreement_then_explicit_submission(workspace):
    client, admin, teacher, group = workspace
    owner, alice = teacher('alice')
    partner, bob = teacher('bob')
    third, claire = teacher('claire')
    row = client.post(CARDS, headers=alice, json={
        'definition': DEFINITION, 'collaborator_ids': [partner, third],
    }).raise_for_status().json()
    draft_key = notices(client, bob)[row['id']]['notice_key']
    change(client, admin, row, 'adopt', group_id=group, error=409)
    first = change(client, alice, row, 'confirm')
    second = change(client, bob, first, 'confirm')
    change(client, bob, second, 'submit', error=409)
    updated = change(client, claire, second, description='复核分值')
    assert updated['confirmed_ids'] == []
    assert notices(client, bob)[row['id']]['notice_key'] == draft_key
    change(client, alice, second, name='过期草稿', error=409)
    change(client, bob, second, 'confirm', error=409)
    change(client, alice, updated, 'delete', error=403)

    def push(draft):
        for person in (claire, alice, bob):
            draft = change(client, person, draft, 'confirm')
        assert set(draft['confirmed_ids']) == {owner, partner, third}
        assert draft['status'] == 'draft' and draft['id'] not in notices(client, admin)
        return change(client, claire, draft, 'submit')

    original = push(updated)
    assert original['status'] == 'submitted' and original['id'] in notices(client, admin)
    for actor in (alice, bob, claire):
        change(client, actor, original, name='锁定后修改', error=409)
    revision = change(client, bob, original, 'revise')
    assert revision['id'] != original['id'] and revision['confirmed_ids'] == []
    shared = change(client, claire, original, 'revise')
    assert shared['id'] == revision['id']
    revision = change(client, alice, shared, name='技术修订')
    source_url = f"{CARDS}/{original['id']}"
    assert client.get(source_url, headers=admin).json()['name'] == '技术'
    assert set(notices(client, admin)) == {original['id']}
    replacement = push(revision)
    assert client.get(source_url, headers=alice).json()['status'] == 'superseded'
    change(client, admin, original, 'adopt', group_id=group, error=409)
    pending = notices(client, admin)
    assert set(pending) == {replacement['id']} and '更新' in pending[replacement['id']]['title']

    # An administrator may adopt the pending version while its revision is in progress.
    next_draft = change(client, alice, replacement, 'revise')
    locked = change(client, admin, replacement, 'view', confirm_lock=True)
    approved = change(client, admin, locked, 'adopt', group_id=group)['teacher_template']
    independent = push(change(client, bob, next_draft, name='技术第二次修订'))
    previous = client.get(f"{CARDS}/{approved['id']}", headers=alice).json()
    assert previous['status'] == 'approved' and previous['name'] == '技术修订'
    assert set(notices(client, admin)) == {independent['id']}


def test_ordinary_updates_until_review_and_independent_copies(workspace):
    client, admin, teacher, group = workspace
    _, alice = teacher('alice')
    row = client.post(CARDS, headers=alice, json={'definition': DEFINITION}).raise_for_status().json()
    saved_draft = change(client, alice, row, description='普通题卡保存')
    admin_listing = client.get(CARDS, headers=admin).raise_for_status().json()
    assert [(card['version'], card['description']) for card in admin_listing] == [
        (saved_draft['version'], '普通题卡保存'),
    ]
    assert saved_draft['id'] not in notices(client, admin)
    assert not admin_listing[0]['can_edit'] and not admin_listing[0]['can_adopt']
    change(client, admin, saved_draft, name='管理员预览时编辑', error=409)
    change(client, admin, saved_draft, 'adopt', group_id=group, error=409)
    sent = change(client, alice, saved_draft, 'submit')
    first_key = notices(client, admin)[sent['id']]['notice_key']
    url = f"{CARDS}/{sent['id']}"
    assert client.get(url, headers=admin).json()['status'] == 'submitted'
    by_link = client.get(CARDS + '/by-link', headers=admin, params={'link': sent['internal_link']}).raise_for_status().json()
    assert by_link['status'] == 'submitted' and by_link['version'] == sent['version']
    change(client, admin, sent, 'view', error=409)
    change(client, admin, sent, 'adopt', group_id=group, error=409)
    change(client, admin, sent, 'reject', error=409)
    assert notices(client, admin)[sent['id']]['notice_key'] == first_key
    updated = change(client, alice, sent, name='新标题')
    assert updated['id'] == sent['id'] and updated['status'] == 'submitted'
    updated_notice = notices(client, admin)[sent['id']]
    assert '更新' in updated_notice['title'] and updated_notice['notice_key'] != first_key
    change(client, admin, sent, 'view', confirm_lock=True, error=409)
    reviewed = change(client, admin, updated, 'view', confirm_lock=True)
    assert reviewed['status'] == 'reviewing' and reviewed['name'] == '新标题'
    assert notices(client, admin)[sent['id']]['notice_key'] != updated_notice['notice_key']
    change(client, alice, reviewed, name='锁定后修改', error=409)
    pending = {'definition': {**reviewed['definition'], 'name': '本地标题'}, 'description': '本地说明'}
    copy = change(client, alice, reviewed, 'revise', pending=pending)
    assert copy['id'] != reviewed['id'] and copy['status'] == 'draft'
    assert '本地标题' in copy['name'] and copy['description'] == pending['description']
    assert client.get(url, headers=admin).json()['name'] == '新标题'
    change(client, alice, reviewed, 'revise', pending={'description': '另一次修改'}, error=409)
    returned = change(client, admin, reviewed, 'reject', reason='核对答案')
    returned_key = notices(client, alice)[returned['id']]['notice_key']
    corrected = change(client, alice, returned, name='定稿')
    assert notices(client, alice)[returned['id']]['notice_key'] == returned_key
    submitted = change(client, alice, corrected, 'submit')
    assert notices(client, admin)[submitted['id']]['notice_key'] not in (first_key, updated_notice['notice_key'])
    locked = change(client, admin, submitted, 'view', confirm_lock=True)
    adopted = change(client, admin, locked, 'adopt', group_id=group)
    approved = adopted['teacher_template']
    assert approved['status'] == 'approved'
    change(client, alice, approved, name='锁定后修改', error=409)
    revision = change(client, alice, approved, 'revise')
    assert revision['id'] != copy['id'] and '定稿' in revision['definition']['name']
    newer = change(client, alice, revision, name='下次使用')
    sent_again = change(client, alice, newer, 'submit')
    assert sent_again['id'] != approved['id'] and sent_again['id'] in notices(client, admin)
    assert client.get(url, headers=admin).json()['status'] == 'approved'
    with db.connect() as connection:
        assert db.get(connection, adopted['template']['id'], 'templates')['name'] == '定稿'


def test_project_archive_filter_keeps_standalone_cards_and_account_scope(workspace):
    client, admin, make_teacher, _ = workspace
    owner, auth = make_teacher('template-owner')
    other, other_auth = make_teacher('another-owner')
    with db.connect() as connection:
        archived = db.put(connection, 'projects', {'name': '归档考试', 'exam_status_mode': 'archived'})
        current = db.put(connection, 'projects', {'name': '当前考试'})
        draft = {'owner_id': owner, 'status': 'draft', 'definition': DEFINITION, 'name': '题卡', 'share_token': 'test'}
        own_current = db.put(connection, 'teacher-templates', {**draft, 'target_project_id': current['id']})
        own_archived = db.put(connection, 'teacher-templates', {**draft, 'target_project_id': archived['id']})
        standalone = db.put(connection, 'teacher-templates', draft)
        adopted = db.put(connection, 'teacher-templates', {
            **draft, 'target_project_id': archived['id'], 'adopted_project_id': current['id'],
        })
        foreign = db.put(connection, 'teacher-templates', {
            **draft, 'owner_id': other, 'target_project_id': archived['id'],
        })
    path = '/api/v1/teacher-templates'
    default = client.get(path, headers=auth).raise_for_status().json()
    assert {card['id'] for card in default} == {own_current['id'], standalone['id'], adopted['id']}
    all_cards = client.get(path, params={'include_archived': True}, headers=auth).raise_for_status().json()
    assert {card['id'] for card in all_cards if card['project_archived']} == {own_archived['id']}
    assert len(all_cards) == 4
    other_cards = client.get(path, params={'include_archived': True}, headers=other_auth).raise_for_status().json()
    assert [card['id'] for card in other_cards] == [foreign['id']]
