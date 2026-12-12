from server import db, realtime
from server.visibility import resolve_teacher_permissions
from test_exam_status import exam


def staff(request, login):
    account = {'name': login, 'username': login, 'password': 'test-staff-password'}
    uid = request('POST', 'users', account)['id']
    return uid, {'Authorization': 'Bearer ' + request('POST', 'auth/login', account)['token']}


def test_independent_scopes_transfer_and_immediate_revocation(exam):
    r = exam['request']
    old, old_auth = staff(r, 'former')
    new, new_auth = staff(r, 'successor')
    first = exam['classroom']['id']
    year1 = r('POST', 'grades', {'name': '高一'})['id']
    year2 = r('POST', 'grades', {'name': '高二'})['id']
    school = r('POST', 'tags', {'name': '一中', 'category': 'school'}, 201)
    key = r('POST', 'tags', {'name': '重点'}, 201)
    r('PUT', 'classes/' + first, {'grade_id': year1, 'tags': ['一中', '重点']})
    second = r('POST', 'classes', {'name': '二班', 'grade_id': year2, 'tags': ['一中']})['id']
    r('POST', 'classes', {'name': '三班', 'grade_id': year1, 'tags': ['重点']})
    math, _ = exam['card']()
    physics = r('POST', 'subjects', {'project_id': exam['project']['id'], 'name': '物理'})
    phys, _ = exam['card'](physics['id'])
    access = f'teaching/teachers/{old}/result-access'
    rules = [
        {'school_mode': 'teacher', 'grade_mode': 'selected', 'grade_ids': [year1],
         'class_mode': 'tags', 'class_tags': ['重点'], 'subject_mode': 'selected', 'subjects': ['数学']},
        {'school_mode': 'selected', 'school_tags': ['一中'], 'grade_mode': 'selected', 'grade_ids': [year2],
         'class_mode': 'selected', 'class_ids': [second], 'subject_mode': 'selected', 'subjects': ['物理']},
    ]
    def tag_body(scopes):
        return {'name': '跨年级教研', 'teacher_ids': [old], 'permissions': {'enabled': True, 'rules': scopes}}

    for bad in ([], [{}], [rules[0]] * 31, [{**rules[0], 'grade_ids': []}], [{**rules[1], 'class_ids': [year2]}]):
        r('POST', 'tags', tag_body(bad), 422)
    tag = r('POST', 'tags', tag_body(rules), 201)
    path = 'tags/' + tag['id']
    def catalog():
        return next(t for t in r('GET', 'tags') if t['id'] == tag['id'])

    r('GET', access, status=403, auth=old_auth)
    assert r('GET', access)['rules'][0]['class_ids'] == []
    before = catalog()
    r('PUT', 'tags/' + school['id'], {'teacher_ids': [old, new]})
    r('PUT', 'tags/' + key['id'], {'name': '实验班'})
    r('PUT', 'tags/' + school['id'], {'name': '新校名'})
    r('PUT', path, {'previous_revision': before['revision'], 'teacher_ids': []}, 409)
    current = catalog()
    assert current['permissions']['rules'][0]['class_tags'] == ['实验班']
    assert current['permissions']['rules'][1]['school_tags'] == ['新校名']
    assert [(item['class_ids'], item['subjects']) for item in r('GET', access)['rules']] == [
        ([first], ['数学']), ([second], ['物理'])]
    with db.connect() as conn:
        ctx = resolve_teacher_permissions(conn, old)
        assert ctx.allowed_classes('数学') == {first}
        assert ctx.allowed_classes('物理') == {second}
        assert not ctx.allowed_classes('英语')
    query = 'results?group_id=' + math['id']
    for published in (False, True):
        if published:
            r('POST', 'results/publish', {'group_id': math['id']})
        assert r('GET', query, auth=old_auth)[0]['class_id'] == first
        r('GET', 'results?group_id=' + phys['id'], status=403, auth=old_auth)
        r('GET', query, status=403, auth=new_auth)
    roster_path = f'teaching/my-workspace/classes/{first}/students'
    roster = r('GET', roster_path, auth=old_auth)
    assert roster
    r('GET', roster_path, status=403, auth=new_auth)
    r('PUT', path, {'previous_revision': current['revision'], 'teacher_ids': [new]})
    r('GET', roster_path, status=403, auth=old_auth)
    assert r('GET', roster_path, auth=new_auth) == roster
    r('GET', query, status=403, auth=old_auth)
    assert r('GET', query, auth=new_auth)[0]['class_id'] == first
    assert r('GET', access)['rules'] == []
    r('PUT', path, {'previous_revision': current['revision'], 'teacher_ids': [old]}, 409)
    assert 'analysis' in realtime.topics({'id': old, 'role': 'teacher'}, {}, {}, 'teacher-profiles', {'id': old})
    assert 'teaching' in realtime.topics({'id': new, 'role': 'teacher'}, {}, {}, 'tags', tag)
    r('DELETE', 'records/tags/' + key['id'] + '?mode=unlink')
    assert len(catalog()['permissions']['rules']) == 1
    r('GET', query, status=403, auth=new_auth)
    with db.connect() as conn:
        assert resolve_teacher_permissions(conn, new).allowed_classes('物理') == {second}


def test_role_and_profile_commit_together_and_overlapping_sources_survive(exam):
    r = exam['request']
    uid, auth = staff(r, 'overlap')
    group, _ = exam['card']()
    cid = exam['classroom']['id']
    profile = 'teaching/teacher/' + uid
    access = f'teaching/teachers/{uid}/result-access'
    r('PUT', profile, {'assignments': [{'class_id': cid, 'subjects': ['数学']}]})
    tag = r('POST', 'tags', {'name': '年级巡视', 'teacher_ids': [uid], 'permissions': {
        'enabled': True, 'school_mode': 'all', 'grade_mode': 'all', 'class_mode': 'all',
        'subject_mode': 'all', 'include_unpublished': False}}, 201)
    assert len(r('GET', access)['rules']) == 2
    update = {'previous_role': 'teacher', 'name': '新任管理教师', 'role': 'manager',
              'teaching': {'previous_tags': [], 'tags': []}}
    r('PUT', 'users/' + uid, update, 409)
    assert r('GET', access)['role'] == 'teacher' and r('GET', access)['name'] == 'overlap'
    r('PUT', 'tags/' + tag['id'], {'teacher_ids': []})
    assert [item['source'] for item in r('GET', access)['rules']] == ['任教']
    assert r('GET', 'results?group_id=' + group['id'], auth=auth)
    r('PUT', 'users/' + uid, update)
    assert r('GET', access)['role'] == 'manager'
    r('PUT', 'users/' + uid, update, 409)
    r('PUT', 'users/' + uid, {'role': 'teacher', 'previous_role': 'manager', 'teaching': {'assignments': []}})
    r('GET', 'results?group_id=' + group['id'], status=403, auth=auth)
