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
    assert 'can_duplicate' not in original
    assert client.post(f"{CARDS}/{original['id']}/duplicate", headers=bob).status_code in (404, 405)
    for actor in (alice, bob, claire):
        change(client, actor, original, name='锁定后修改', error=409)
    revision = change(client, bob, original, 'revise')
    assert revision['id'] == original['id'] and revision['status'] == 'draft' and revision['confirmed_ids'] == []
    # Stale version cannot branch a second time after in-place branch transition.
    change(client, claire, original, 'revise', error=409)
    snaps = client.get(f"{CARDS}/{original['id']}/snapshots", headers=alice).raise_for_status().json()
    assert any(s['trigger'] == 'fork' and s['branch'] == 'draft' for s in snaps)
    assert not any(s['trigger'] == 'restore_backup' for s in snaps)
    revision = change(client, alice, revision, name='技术修订')
    replacement = push(revision)
    assert replacement['id'] == original['id'] and replacement['status'] == 'submitted'
    pending = notices(client, admin)
    assert set(pending) == {replacement['id']} and '更新' in pending[replacement['id']]['title']

    locked = change(client, admin, replacement, 'view', confirm_lock=True)
    approved = change(client, admin, locked, 'adopt', group_id=group)['teacher_template']
    assert approved['status'] == 'approved' and approved['name'] == '技术修订'
    next_draft = change(client, alice, approved, 'revise')
    assert next_draft['id'] == approved['id'] and next_draft['status'] == 'draft'
    independent = push(change(client, bob, next_draft, name='技术第二次修订'))
    assert independent['id'] == approved['id'] and independent['status'] == 'submitted'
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
    pending = {'definition': {**approved['definition'], 'name': '本地标题'}, 'description': '本地说明'}
    revision = change(client, alice, approved, 'revise', pending=pending)
    assert revision['id'] == approved['id'] and revision['status'] == 'draft'
    assert revision['name'] == '本地标题' and revision['description'] == pending['description']
    change(client, alice, approved, 'revise', pending={'description': '另一次修改'}, error=409)
    newer = change(client, alice, revision, name='下次使用')
    sent_again = change(client, alice, newer, 'submit')
    assert sent_again['id'] == approved['id'] and sent_again['id'] in notices(client, admin)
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


def test_dual_line_version_model_and_inplace_transitions(workspace):
    client, admin, teacher, group = workspace
    _, alice = teacher('alice')
    row = client.post(CARDS, headers=alice, json={'definition': DEFINITION}).raise_for_status().json()
    snaps0 = client.get(f"{CARDS}/{row['id']}/snapshots", headers=alice).raise_for_status().json()
    assert len(snaps0) == 1 and snaps0[0]['branch'] == 'draft'

    # Push to release -> creates exactly 1 replacement merge commit labeled 待审查
    sent = change(client, alice, row, 'submit')
    snaps1 = client.get(f"{CARDS}/{row['id']}/snapshots", headers=alice).raise_for_status().json()
    assert len(snaps1) == 2
    rel1 = next(s for s in snaps1 if s['branch'] == 'release')
    assert rel1['trigger'] == 'merge_release'
    assert rel1['merged_from_id'] == snaps0[0]['id']
    assert rel1['release_state']['review_status'] == 'pending_review'
    assert rel1['release_state']['status_label'] == '待审查'

    # Approve -> mutates release commit in place, zero new commits
    locked = change(client, admin, sent, 'view', confirm_lock=True)
    approved = change(client, admin, locked, 'approve')
    snaps2 = client.get(f"{CARDS}/{row['id']}/snapshots", headers=alice).raise_for_status().json()
    assert len(snaps2) == 2
    rel2 = next(s for s in snaps2 if s['id'] == rel1['id'])
    assert rel2['release_state']['review_status'] == 'approved'
    assert rel2['release_state']['status_label'] == '审查通过'
    assert rel2['release_state']['reviewed_at'] is not None

    # Adopt & publish -> mutates teacher release commit in place, creates linked exam release commit
    adopted = change(client, admin, approved, 'adopt', group_id=group, publish=True)
    tpl_id = adopted['template']['id']
    snaps3 = client.get(f"{CARDS}/{row['id']}/snapshots", headers=alice).raise_for_status().json()
    assert len(snaps3) == 2
    rel3 = next(s for s in snaps3 if s['id'] == rel1['id'])
    assert rel3['release_state']['review_status'] == 'published'
    assert rel3['release_state']['status_label'] == '已发布'
    assert rel3['release_state']['adopted_template_id'] == tpl_id
    assert rel3['release_state']['adopted_group_id'] == group
    assert rel3['release_state']['revision'] == 1

    exam_snaps0 = client.get(f'/api/v1/templates/{tpl_id}/snapshots', headers=admin).raise_for_status().json()
    assert len(exam_snaps0) == 1
    assert exam_snaps0[0]['branch'] == 'release'
    assert exam_snaps0[0]['source_teacher_template_id'] == row['id']
    assert exam_snaps0[0]['source_commit_id'] == rel1['id']
    assert exam_snaps0[0]['export_count'] == 0

    # Inline preview does not create a commit or increment export_count
    preview_res = client.get(f'/api/v1/templates/{tpl_id}/pdf', params={'inline': True}, headers=admin)
    assert preview_res.status_code == 200
    assert int(preview_res.headers['X-OMP-Export-Count']) == 0
    exam_snaps_preview = client.get(f'/api/v1/templates/{tpl_id}/snapshots', headers=admin).raise_for_status().json()
    assert len(exam_snaps_preview) == 1 and exam_snaps_preview[0]['export_count'] == 0

    # Formal PDF download increments export_count in place, zero new export_pdf commits
    dl_res = client.get(f'/api/v1/templates/{tpl_id}/pdf', headers=admin)
    assert dl_res.status_code == 200
    assert 'attachment' in dl_res.headers['Content-Disposition']
    assert int(dl_res.headers['X-OMP-Export-Count']) == 1
    exam_snaps_dl = client.get(f'/api/v1/templates/{tpl_id}/snapshots', headers=admin).raise_for_status().json()
    assert len(exam_snaps_dl) == 1
    assert exam_snaps_dl[0]['export_count'] == 1
    assert exam_snaps_dl[0]['release_state']['last_exported_by_name']

    # Revise after publish -> exactly 1 fork commit on draft, no restore_backup
    revised = change(client, alice, adopted['teacher_template'], 'revise')
    snaps4 = client.get(f"{CARDS}/{row['id']}/snapshots", headers=alice).raise_for_status().json()
    assert len(snaps4) == 3
    fork_snap = snaps4[0]
    assert fork_snap['branch'] == 'draft' and fork_snap['trigger'] == 'fork'
    assert fork_snap['parent_id'] == rel1['id'] and fork_snap['forked_from_id'] == rel1['id']

    # Edit draft & submit again -> replacement merge supersedes prior release commit
    edited = change(client, alice, revised, name='技术二版')
    change(client, alice, edited, 'submit')
    snaps5 = client.get(f"{CARDS}/{row['id']}/snapshots", headers=alice).raise_for_status().json()
    new_rel = next(s for s in snaps5 if s['branch'] == 'release' and s['is_branch_head'])
    old_rel = next(s for s in snaps5 if s['id'] == rel1['id'])
    assert new_rel['release_state']['review_status'] == 'pending_review'
    assert new_rel['parent_id'] == rel1['id']
    assert old_rel['release_state']['review_status'] == 'superseded'
    assert old_rel['release_state']['status_label'] == '已替代'


def test_options_archive_filter_and_teacher_self_publish_and_pdf_auth(workspace):
    client, admin, teacher, empty_group = workspace
    alice_id, alice = teacher('alice')
    outsider_id, outsider = teacher('outsider')

    with db.connect() as connection:
        grade1 = db.put(connection, 'grades', {'name': '高一'})
        grade2 = db.put(connection, 'grades', {'name': '高二'})
        empty_grp_obj = db.get(connection, empty_group, 'groups')
        empty_subj = db.get(connection, empty_grp_obj['subject_id'], 'subjects')
        db.put(connection, 'groups', {**empty_grp_obj, 'grade_id': grade1['id']})
        # Grant alice teaching scope for empty_group's subject + grade1, and also chemical/physics in grade1 for 409 tests
        db.put(connection, 'classes', {
            'name': '高一1班',
            'grade_id': grade1['id'],
            'teaching': {alice_id: {'subjects': [empty_subj['name'], '物理', '化学']}},
        })

        archived_proj = db.put(connection, 'projects', {'name': '已归档考试', 'category': 'exam', 'exam_status_mode': 'archived'})
        archived_sub = db.put(connection, 'subjects', {'name': '物理', 'project_id': archived_proj['id'], 'grade_ids': [grade1['id']]})
        archived_grp = db.put(connection, 'groups', {'name': '归档卷', 'subject_id': archived_sub['id'], 'grade_id': grade1['id']})

        active_proj = db.put(connection, 'projects', {'name': '期末考试', 'category': 'exam'})
        active_sub = db.put(connection, 'subjects', {'name': '化学', 'project_id': active_proj['id'], 'grade_ids': [grade1['id']]})
        frozen_grp = db.put(connection, 'groups', {'name': '冻结卷', 'subject_id': active_sub['id'], 'grade_id': grade1['id'], 'frozen': True})
        scanned_grp = db.put(connection, 'groups', {'name': '已扫卷', 'subject_id': active_sub['id'], 'grade_id': grade1['id']})
        connection.execute('INSERT INTO scanned_groups(group_id) VALUES(?)', (scanned_grp['id'],))

        other_sub = db.put(connection, 'subjects', {'name': '生物', 'project_id': active_proj['id'], 'grade_ids': [grade2['id']]})
        unauthorized_grp = db.put(connection, 'groups', {'name': '生物卷', 'subject_id': other_sub['id'], 'grade_id': grade2['id']})

    # Outsider has no teaching scope -> sees no publishable groups and gets 403 on publish
    outsider_opts = client.get(CARDS + '/options', params={'for_publish': True}, headers=outsider).raise_for_status().json()
    assert empty_group not in {g['id'] for g in outsider_opts['groups']}
    assert outsider_opts['publish_permissions']['can_create_project'] is False

    opts_default = client.get(CARDS + '/options', headers=alice).raise_for_status().json()
    assert all(p['exam_status'] in ('in_progress', 'completed') for p in opts_default['projects'])
    assert all(p['id'] != archived_proj['id'] for p in opts_default['projects'])
    grp_map = {g['id']: g for g in opts_default['groups']}
    assert grp_map[empty_group]['can_replace'] is True
    assert grp_map[frozen_grp['id']]['frozen'] is True and grp_map[frozen_grp['id']]['can_replace'] is False
    assert grp_map[scanned_grp['id']]['has_scans'] is True and grp_map[scanned_grp['id']]['can_replace'] is False
    assert unauthorized_grp['id'] not in grp_map

    opts_all = client.get(CARDS + '/options', params={'include_archived': True}, headers=alice).raise_for_status().json()
    assert any(p['id'] == archived_proj['id'] and p['exam_status'] == 'archived' for p in opts_all['projects'])
    assert any(g['id'] == archived_grp['id'] and g['can_replace'] is False for g in opts_all['groups'])

    # Confirmation, ownership, and unauthorized target checks
    card = client.post(CARDS, headers=alice, json={'definition': DEFINITION, 'subject_name': '技术'}).raise_for_status().json()
    assert client.post(f"{CARDS}/{card['id']}/publish-to-card", headers=alice, json={'group_id': empty_group}).status_code == 400
    assert client.post(f"{CARDS}/{card['id']}/publish-to-card", headers=outsider, json={'group_id': empty_group, 'confirmed': True}).status_code == 403
    assert client.post(f"{CARDS}/{card['id']}/publish-to-card", headers=alice, json={'group_id': unauthorized_grp['id'], 'confirmed': True}).status_code == 403
    assert client.post(f"{CARDS}/{card['id']}/publish-to-card", headers=alice, json={
        'project_name': '普通教师不可建考试', 'subject_name': '化学', 'grade_name': '高一', 'confirmed': True,
    }).status_code == 403

    # Admin-assigned card: populate valid questions first so authorization (403) is exercised rather than empty-card 422,
    # and verify editing teacher display metadata never expands publish scope.
    assigned_card = client.post(CARDS + '/assign', headers=admin, json={
        'teacher_id': outsider_id,
        'group_id': empty_group,
    }).raise_for_status().json()
    edited_assigned = change(
        client, outsider, assigned_card,
        definition=DEFINITION, subject_name='生物', grade_name='高二', target_project_id=active_proj['id'],
    )
    # Editing subject_name/grade_name must NOT grant publish access to unauthorized_grp or creating a new group
    assert client.post(f"{CARDS}/{edited_assigned['id']}/publish-to-card", headers=outsider, json={
        'group_id': unauthorized_grp['id'], 'confirmed': True,
    }).status_code == 403
    assert client.post(f"{CARDS}/{edited_assigned['id']}/publish-to-card", headers=outsider, json={
        'project_id': active_proj['id'], 'subject_name': '生物', 'grade_name': '高二', 'confirmed': True,
    }).status_code == 403
    outsider_assigned_opts = client.get(
        CARDS + '/options',
        params={'template_id': edited_assigned['id'], 'for_publish': True},
        headers=outsider,
    ).raise_for_status().json()
    outsider_gids = {g['id'] for g in outsider_assigned_opts['groups']}
    assert empty_group in outsider_gids and unauthorized_grp['id'] not in outsider_gids

    # Block archived, frozen, and scanned targets with 409 (for authorized teacher)
    for blocked_gid in (archived_grp['id'], frozen_grp['id'], scanned_grp['id']):
        res = client.post(f"{CARDS}/{card['id']}/publish-to-card", headers=alice, json={'group_id': blocked_gid, 'confirmed': True})
        assert res.status_code == 409, res.text

    # Invalid card returns 422 with structured issues list and leaves no orphan project
    invalid_card = client.post(CARDS, headers=alice, json={'name': '空卡'}).raise_for_status().json()
    bad_res = client.post(f"{CARDS}/{invalid_card['id']}/publish-to-card", headers=alice, json={
        'project_id': active_proj['id'], 'subject_name': '化学', 'grade_name': '高一', 'group_name': '一卷', 'confirmed': True,
    })
    assert bad_res.status_code == 422
    assert isinstance(bad_res.json().get('issues'), list) and bad_res.json()['issues']

    # Publish to existing empty group -> revision 1
    pub1 = client.post(f"{CARDS}/{card['id']}/publish-to-card", headers=alice, json={
        'group_id': empty_group, 'confirmed': True,
    }).raise_for_status().json()
    assert pub1['revision'] == 1 and pub1['pdf_url'] == f"/templates/{pub1['template_id']}/pdf"

    # Authorized teacher downloads official published PDF; outsider gets 403
    pdf_alice = client.get('/api/v1' + pub1['pdf_url'], headers=alice)
    assert pdf_alice.status_code == 200 and 'attachment' in pdf_alice.headers['Content-Disposition']
    assert int(pdf_alice.headers['X-OMP-Export-Count']) == 1
    assert client.get('/api/v1' + pub1['pdf_url'], headers=outsider).status_code == 403

    # Revise and replace unscanned old published version -> revision 2
    rev = change(client, alice, pub1['teacher_template'], 'revise')
    rev = change(client, alice, rev, name='技术修订版')
    pub2 = client.post(f"{CARDS}/{rev['id']}/publish-to-card", headers=alice, json={
        'group_id': empty_group, 'confirmed': True,
    }).raise_for_status().json()
    assert pub2['revision'] == 2
    with db.connect() as connection:
        assert db.get(connection, pub1['template_id'], 'templates')['status'] == 'superseded'

    # Authorized teacher can create a new group inside an existing exam for their taught subject+grade
    rev2 = change(client, alice, pub2['teacher_template'], 'revise')
    pub_teacher_new_grp = client.post(f"{CARDS}/{rev2['id']}/publish-to-card", headers=alice, json={
        'project_id': active_proj['id'], 'subject_name': '化学', 'grade_name': '高一', 'group_name': '化学B卷', 'confirmed': True,
    }).raise_for_status().json()
    assert pub_teacher_new_grp['project_id'] == active_proj['id'] and pub_teacher_new_grp['revision'] == 1

    # Creating a brand-new exam project is restricted to admin (teachers receive 403)
    rev3 = change(client, alice, pub_teacher_new_grp['teacher_template'], 'revise')
    assert client.post(f"{CARDS}/{rev3['id']}/publish-to-card", headers=alice, json={
        'project_name': '月考新建', 'subject_name': '化学', 'grade_name': '高一', 'group_name': 'A卷', 'confirmed': True,
    }).status_code == 403
    pub3 = client.post(f"{CARDS}/{rev3['id']}/publish-to-card", headers=admin, json={
        'project_name': '月考新建', 'subject_name': '信息', 'grade_name': '高三', 'group_name': 'A卷', 'confirmed': True,
    }).raise_for_status().json()
    assert pub3['project_id'] and pub3['group_id'] and pub3['revision'] == 1
