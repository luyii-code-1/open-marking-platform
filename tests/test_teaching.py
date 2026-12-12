from test_grade_rooms import school
from server import db, realtime
from server.visibility import class_scope
from server.teaching_matrix import matrix_import


def test_workspace_matches_authorized_positions_to_class_enrolment(school):
    request = school['request']
    post = school['post']
    grade = school['grade']['id']
    selected_class = school['cls']['id']
    student = school['students'][0]['id']
    other = post('classes', {'grade_id': grade, 'name': '三班'})['id']
    post('students', {'name': '其他选科', 'candidate_number': '000000005', 'class_id': other})
    credentials = {'username': 'leader', 'password': 'leader-password-long', 'name': '组长'}
    teacher = post('users', credentials)
    auth = {'Authorization': 'Bearer ' + post('auth/login', credentials)['token']}
    walking = post('classes', {'name': '技术走班', 'grade_id': grade, 'class_type': 'teaching', 'subject': '技术'})['id']
    geography = post('classes', {'name': '地理走班', 'grade_id': grade, 'class_type': 'teaching', 'subject': '地理'})['id']
    request('PUT', 'students/' + student, {'teaching_class_ids': [walking, geography]})
    profile = {
        'tags': ['学科组长'], 'grade_ids': [grade], 'subjects': ['信息技术', '技术'],
        'assignments': [{'class_id': school['other_cls']['id'], 'subjects': ['数学']}],
        'permission_scopes': {'subject_leader': {'grade_ids': [grade], 'subjects': ['信息技术', '技术']}},
    }
    request('PUT', 'teaching/teacher/' + teacher['id'], profile)

    def workspace():
        return request('GET', 'teaching/my-workspace', auth=auth)

    def roster(cid, status=200):
        return request('GET', f'teaching/my-workspace/classes/{cid}/students', status=status, auth=auth)

    assert {c['id'] for c in workspace()['scoped_classes']} == {selected_class, other, walking}
    request('PUT', 'electives', {'grade_id': grade, 'subject': '技术', 'student_ids': [student]})
    data = workspace()
    assert [c['id'] for c in data['classes']] == [school['other_cls']['id']]
    assert data['summary']['scoped_class_count'] == 2
    assert {c['id'] for c in data['scoped_classes']} == {selected_class, walking}
    assert data['summary']['scoped_student_count'] == 1
    assert data['permission_tags'][0]['titles'] == ['高一-信息-学科组长']
    for cls in data['scoped_classes']:
        assert cls['subjects'] == ['技术']
        assert cls['student_count'] == 1
        assert cls['subject_labels'] == ['技术/信息技术']
        assert cls['authorization_titles'] == ['高一-信息-学科组长']
        assert cls['exam_count'] == 0
        assert [s['id'] for s in roster(cls['id'])] == [student]
    roster(other, 403)
    roster(geography, 403)

    second = school['students'][1]['id']
    request('PUT', 'electives', {'grade_id': grade, 'subject': '信息技术', 'student_ids': [student, second]})
    data = workspace()
    assert {c['id']: c['student_count'] for c in data['scoped_classes']} == {selected_class: 2, walking: 1}
    assert data['summary']['scoped_student_count'] == 2
    assert [s['id'] for s in roster(selected_class)] == [student, second]
    assert [s['id'] for s in roster(walking)] == [student]
    request('PUT', 'electives', {'grade_id': grade, 'subject': '技术', 'student_ids': []})
    assert [c['id'] for c in workspace()['scoped_classes']] == [selected_class]
    roster(walking, 403)
    request('PUT', 'electives', {'grade_id': grade, 'subject': '信息技术', 'student_ids': []})
    data = workspace()
    assert data['scoped_classes'] == []
    assert data['summary']['scoped_student_count'] == 0
    request('PUT', 'electives', {'grade_id': grade, 'subject': '语文', 'kind': 'required', 'student_ids': []})
    profile['tags'].append('年级段长')
    profile['permission_scopes']['grade_leader'] = {'grade_ids': [grade], 'subjects': ['语文']}
    request('PUT', 'teaching/teacher/' + teacher['id'], profile)
    data = workspace()
    assert {c['id'] for c in data['scoped_classes']} == {selected_class, other}
    assert {c['id']: c['student_count'] for c in data['scoped_classes']} == {selected_class: 3, other: 1}
    assert data['summary']['scoped_student_count'] == 4
    assert all(c['authorization_titles'] == ['高一-语文-年级段长'] for c in data['scoped_classes'])
    assert all(c['subjects'] == ['语文'] for c in data['scoped_classes'])
    assert len(roster(selected_class)) == 3
    request('PUT', 'teaching/teacher/' + teacher['id'], {**profile, 'tags': [], 'permission_scopes': {}})
    roster(selected_class, 403)
    for kind in ('students', 'electives'):
        assert 'teaching' in realtime.topics(teacher, {}, {}, kind, {})


def test_workspace_students_require_active_assignment_and_follow_walking_membership(school):
    request, post = school['request'], school['post']
    primary = school['cls']['id']
    student = school['students'][0]
    walk = post('classes', {'name': '技术走班', 'grade_id': school['grade']['id'],
                            'class_type': 'teaching', 'subject': '技术'})['id']
    account = {'username': 'class-teacher', 'name': '任教教师', 'password': 'teacher-password-long'}
    teacher = post('users', account)
    auth = {'Authorization': 'Bearer ' + post('auth/login', account)['token']}
    path = 'teaching/teacher/' + teacher['id']
    base = 'teaching/my-workspace'
    students = f'{base}/classes/{walk}/students'
    request('GET', students, status=403, auth=auth)
    request('PUT', 'classes/' + primary, {'teacher_ids': [teacher['id']]})
    request('GET', f'{base}/classes/{primary}/students', status=403, auth=auth)
    request('PUT', path, {'assignments': [
        {'class_id': primary, 'homeroom': True}, {'class_id': walk, 'subjects': ['技术']},
    ]})
    assert request('GET', students, auth=auth) == []
    request('PUT', 'students/' + student['id'], {'teaching_class_ids': [walk]})
    data = request('GET', base, auth=auth)
    assert {c['class_type']: c['student_count'] for c in data['classes']} == {'administrative': 3, 'teaching': 1}
    assert data['summary']['student_count'] == 3
    assert all('students' not in c for c in data['classes'])
    assert len(request('GET', f'{base}/classes/{primary}/students', auth=auth)) == 3
    assert request('GET', students, auth=auth) == [{
        'id': student['id'], 'name': student['name'], 'candidate_number': '000000001',
        'class_name': school['cls']['name'],
    }]
    request('PUT', 'students/' + student['id'], {'teaching_class_ids': []})
    assert request('GET', students, auth=auth) == []
    request('PUT', path, {'assignments': []})
    request('GET', students, status=403, auth=auth)


def test_legacy_teacher_profile_preserves_class_subjects(school):
    request, post = school['request'], school['post']
    uid = post('users', {'username': 'teacher', 'password': 'teacher-password-long', 'name': '教师'})['id']
    path = 'teaching/teacher/' + uid
    first, second = school['cls']['id'], school['other_cls']['id']
    walking = post('classes', {'name': '物理走班', 'grade_id': school['grade']['id'],
                               'class_type': 'teaching', 'subject': '物理'})['id']
    request('PUT', path, {'class_ids': [first], 'subjects': ['数学']})
    profile = {'class_ids': [first, second], 'subjects': ['数学', '语文']}
    request('PUT', path, profile, 422)
    with db.connect() as conn:
        assert db.get(conn, first)['teaching'][uid]['subjects'] == ['数学']
        assert uid not in db.get(conn, second).get('teacher_ids', [])

    request('PUT', path, {'assignments': [{'class_id': first, 'subjects': ['数学']},
                                          {'class_id': second, 'subjects': ['语文']}]})
    request('PUT', path, {**profile, 'class_ids': [first, second, walking]})
    with db.connect() as conn:
        for cid, subject in [(first, '数学'), (second, '语文'), (walking, '物理')]:
            assert db.get(conn, cid)['teaching'][uid]['subjects'] == [subject]


def test_teacher_profile_rejects_stale_and_duplicate_assignments(school):
    request = school['request']
    uid = school['post']('users', {'username': 'teacher', 'password': 'teacher-password-long', 'name': '教师'})['id']
    path = 'teaching/teacher/' + uid
    cid = school['cls']['id']
    original = {'class_id': cid, 'subjects': ['数学'], 'homeroom': False}
    current = {**original, 'homeroom': True}
    request('PUT', path, {'assignments': [original], 'previous_assignments': []})
    request('PUT', path, {'subjects': ['数学'], 'assignments': [current], 'previous_assignments': [original]})
    request('PUT', path, {'subjects': ['语文'], 'assignments': [], 'previous_assignments': [original]}, 409)
    request('PUT', path, {'assignments': [original, current]}, 422)
    with db.connect() as conn:
        assert db.get(conn, uid, 'teacher-profiles')['subjects'] == ['数学']
        assert db.get(conn, cid)['teaching'][uid] == {'subjects': ['数学'], 'homeroom': True}
    request('PUT', path, {'assignments': [], 'previous_assignments': [current]})
    with db.connect() as conn:
        cls = db.get(conn, cid)
        assert uid not in cls['teaching'] and uid not in cls['teacher_ids']


def test_elective_and_class_subject_scope(school):
    f=school
    r=f['request']
    teacher=f['post']('users',{'username':'teacher','password':'teacher-password-long','name':'教师'})
    auth={'Authorization':'Bearer '+f['client'].post('/api/v1/auth/login',json={'username':'teacher','password':'teacher-password-long'}).json()['token']}
    rel={'teacher_id':teacher['id'],'class_id':f['cls']['id'],'subjects':['数学'],'homeroom':False}
    r('PUT','teaching/relation',rel,403,auth)
    r('PUT','teaching/relation',rel)
    r('PUT','teaching/relation',{**rel,'class_id':f['other_cls']['id'],'homeroom':True})
    with db.connect() as c:
        assert class_scope(c,teacher['id'],f['subject']['id'])=={f['other_cls']['id']}
        other=db.put(c,'subjects',{'name':'数学','project_id':f['project']['id']})
        assert class_scope(c,teacher['id'],other['id'])=={f['cls']['id'],f['other_cls']['id']}
    assert len(r('GET','teaching/mine',auth=auth))==2
    ids=[f['students'][0]['id']]
    r('PUT','electives',{'grade_id':f['grade']['id'],'subject':'语文','student_ids':ids})
    group=f['groups'][0]['id']
    assert r('POST','groups/'+group+'/roster/elective')['count']==1
    assert r('GET','groups/'+group+'/roster')['student_ids']==ids


def test_teacher_import(school):
    f=school
    teacher=f['post']('users',{'username':'teacher','password':'teacher-password-long','name':'教师'})
    cls=f['post']('classes',{'name':'1班','grade_id':f['grade']['id']})
    table={'任课任职表':([],[(3,['级段','数学','']), (4,['','姓名','班级']), (5,['高一','教师','1、卓实走班、2+4'])])}
    with db.connect() as c:
        report=matrix_import(c,table,True,'admin')
        assert report['count']==1 and len(report['skipped'])==2
        role=db.get(c,cls['id'])['teaching'][teacher['id']]
        assert role=={'subjects':['数学'],'homeroom':None}
    file={'file':('关系.csv','教师账号,年级,班级,任教学科,是否班主任\nteacher,高一,1班,物理,是'.encode())}
    client=f['client']
    for commit in ('false','true'):
        response=client.post('/api/v1/teaching/import?commit='+commit,files=file,headers=f['headers'])
        assert response.status_code==200 and response.json()['count']==1
    with db.connect() as c:
        assert db.get(c,cls['id'])['teaching'][teacher['id']]=={'subjects':['物理'],'homeroom':True}

def test_new_accounts_and_duplicate_confirmation(school):
    f=school
    table={'任课任职表':([],[(3,['级段','数学','']), (4,['','姓名','班级']), (5,['高一','教师甲','1']), (6,['','教师乙','1']), (7,['','教师乙','2'])])}
    f['post']('classes',{'name':'1班','grade_id':f['grade']['id']})
    with db.connect() as c:
        preview=matrix_import(c,table,False,'admin')
        assert len(preview['pending'])==2 and len(preview['planned'])==1
        assert not c.execute("SELECT id FROM users WHERE role='teacher'").fetchone()
        result=matrix_import(c,table,True,'admin',{'6:1':'new','7:1':'new'})
        assert len(result['created'])==2 and result['count']==2
        uid=c.execute("SELECT id FROM users WHERE name='教师乙'").fetchone()[0]
        again=matrix_import(c,table,True,'admin',{'6:1':uid,'7:1':uid})
        assert not again['created'] and not again['pending']

def test_class_editor_saves_memberships_atomically(school):
    f=school
    r=f['request']
    teacher=f['post']('users',{'username':'class-editor','password':'teacher-password-long','name':'教师'})
    uid=teacher['id']
    cls=f['cls']['id']
    payload={'previous_teaching':{},'previous_teacher_ids':[], 'teacher_ids':[uid],'teaching':{uid:{'subjects':['数学'],'homeroom':True}}}
    saved=r('PUT','classes/'+cls,payload)
    assert saved['teaching'][uid]['subjects']==['数学']
    r('PUT','classes/'+cls,{**payload,'name':'过时修改'},409)
    saved=r('PUT','classes/'+cls,{'previous_teaching':saved['teaching'],'previous_teacher_ids':[uid],'teacher_ids':[],'teaching':{}})
    assert saved['teaching']=={} and saved['teacher_ids']==[]
