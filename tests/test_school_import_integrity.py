import io
import json

from openpyxl import Workbook

from server import db
from server.candidate_numbers import resolve_scanned_students
from test_grade_rooms import school


def _xlsx(sheets):
    book = Workbook()
    book.remove(book.active)
    for title, rows in sheets.items():
        sheet = book.create_sheet(title)
        for row in rows:
            sheet.append(row)
    data = io.BytesIO()
    book.save(data)
    book.close()
    return data.getvalue()


def _import(school, sheets, action='preview', grade=None, policy='block', status=200):
    options = {
        'sheets': list(sheets),
        'mapping': {'name': '姓名', 'class_name': '班级', 'candidate_number': '考号', 'extra_candidate_numbers': '附加考号'},
        'grade_id': grade or school['grade']['id'],
        'conflicts': policy,
    }
    columns = ['考号', '姓名', '班级', '附加考号']
    data = _xlsx({key: [columns, *rows] for key, rows in sheets.items()})
    response = school['client'].post(
        '/api/v1/student-import/' + action, headers=school['headers'],
        files={'file': ('students.xlsx', data)}, data={'options': json.dumps(options)},
    )
    assert response.status_code == status, response.text
    return response.json()


def test_import_combines_numbers_across_sheets_before_resolving_existing_owner(school):
    student = school['students'][0]
    first = ['0001', student['name'], '一班', '']
    second = [*first[:3], student['candidate_number']]
    sheets = {'甲': [first], '乙': [second]}
    for rows in (sheets, {'乙': [second], '甲': [first]}, {'甲': [first, second]}):
        preview = _import(school, rows)
        assert preview['can_import']
        assert (preview['new'], preview['updated'], preview['duplicates']) == (0, 1, 1)
    assert _import(school, sheets, 'commit')['updated'] == 1
    assert _import(school, sheets, 'commit')['skipped'] == 1
    with db.connect() as conn:
        assert len(db.objects(conn, 'students')) == 3
        saved = db.get(conn, student['id'], 'students')
        assert saved['candidate_number'] == student['candidate_number']
        assert saved['extra_candidate_numbers'] == ['0001']
        assert resolve_scanned_students(conn, school['groups'][0], ['0001'])['0001']['id'] == student['id']


def test_import_rejects_conflicting_owners_atomically_and_combines_new_identity(school):
    first, second = school['students'][:2]
    rows = [['0101', '新生', '三班', '0102'], ['0101', '新生', '三班', '0103']]
    collisions = [['0001', first['name'], '一班', s['candidate_number']] for s in (first, second)]
    sheets = {'甲': rows + collisions}
    assert not _import(school, sheets)['can_import']
    _import(school, sheets, 'commit', status=409)
    with db.connect() as conn:
        assert len(db.objects(conn, 'students')) == 3
        assert not db.find(conn, 'classes', name='三班')
    assert _import(school, {'甲': rows}, 'commit')['new'] == 1
    with db.connect() as conn:
        saved, = db.find(conn, 'students', candidate_number='0101')
        assert set(saved['extra_candidate_numbers']) == {'0102', '0103'}


def test_import_preserves_same_grade_walking_and_blocks_cross_grade_until_removed(school):
    student = school['students'][0]
    path = 'students/' + student['id']
    walk = school['post']('classes', {'name': '物理走班', 'grade_id': school['grade']['id'],
                                      'class_type': 'teaching', 'subject': '物理'})
    school['request']('PUT', path, {'teaching_class_ids': [walk['id']]})
    row = [student['candidate_number'], student['name'], '三班', '']
    _import(school, {'转班': [row]}, 'commit', policy='update')
    with db.connect() as conn:
        saved = db.get(conn, student['id'])
        assert saved['teaching_class_ids'] == [walk['id']]
        assert db.get(conn, saved['class_id'])['name'] == '三班'
    incoming = {'转班': [[*row[:2], '二班', '']]}
    options = {'grade': school['other_grade']['id'], 'policy': 'update'}
    report = _import(school, incoming, **options)
    assert not report['can_import']
    assert '物理走班' in report['errors'][0] and '移除' in report['errors'][0]
    _import(school, incoming, 'commit', **options, status=409)
    with db.connect() as conn:
        assert db.get(conn, student['id']) == saved
    school['request']('PUT', path, {'teaching_class_ids': []})
    assert _import(school, incoming, 'commit', **options)['updated'] == 1
    school['request']('PUT', 'classes/' + walk['id'], {'name': '原物理走班'})
    with db.connect() as conn:
        updated = db.get(conn, student['id'])
        assert updated['class_id'] == school['other_cls']['id'] and not updated['teaching_class_ids']


def test_elective_matching_distinguishes_mixed_matrices_empty_selection_language_and_roster(school):
    def match(sheets, subject='物理', status=200):
        response = school['client'].post(
            '/api/v1/electives/match', headers=school['headers'],
            params={'grade_id': school['grade']['id'], 'subject': subject},
            files={'file': ('list.xlsx', _xlsx(sheets))},
        )
        assert response.status_code == status, response.text
        return response.json()

    a, b, c = [s['candidate_number'] for s in school['students']]
    ids = [s['id'] for s in school['students']]
    mixed = {'甲': [['考号', '物理'], [a, '选'], [b, '']], '乙': [['考号', '历史'], [c, '选']]}
    assert '乙' in match(mixed, status=422)['detail']
    assert '乙' in match({'乙': mixed['乙']}, status=422)['detail']
    assert match({'甲': mixed['甲'], '乙': [['考号', '物理'], [c, '']]}) == ids[:1]
    assert match({'甲': [['考号', '物理'], [a, ''], [b, '']]}) == []
    languages = {'甲': [['考号', '外语'], [a, '日'], [b, '']], '乙': [['考号', '语种'], [c, '日语']]}
    assert match(languages, '日语') == [ids[0], ids[2]]
    assert match(languages, '英语') == [ids[1]]
    assert match({'甲': [['考号'], [a]], '乙': [['考号', '班级'], [b, '一班']]}) == ids[:2]
    assert match({**mixed, '应考名单': [['考号'], [b]]}) == [ids[1]]


def test_published_exam_count_uses_only_visible_cards_once_per_project(school):
    post, request = school['post'], school['request']
    credentials = {'username': 'work-teacher', 'password': 'teacher-password-long', 'name': '教师'}
    teacher = post('users', credentials)
    auth = {'Authorization': 'Bearer ' + post('auth/login', credentials)['token']}
    other = post('students', {'name': '高二学生', 'candidate_number': '000000004', 'class_id': school['other_cls']['id']})
    first, second = school['groups']

    def assign(*classes):
        request('PUT', 'teaching/teacher/' + teacher['id'], {
            'assignments': [{'class_id': cls['id'], 'subjects': ['语文']} for cls in classes],
        })

    def publish(group, student):
        with db.connect() as conn:
            snapshot = db.put(conn, 'result-snapshots', {
                'group_id': group['id'], 'rows': [{'student_id': student['id'], 'class_id': student['class_id']}],
            })
            db.put(conn, 'groups', {**db.get(conn, group['id']), 'frozen': True, 'result_snapshot_id': snapshot['id']})

    def check(count):
        data = request('GET', 'teaching/my-workspace', auth=auth)
        assert data['summary']['exam_count'] == 1
        assert data['summary']['published_exam_count'] == len(data['published_exams']) == count
        assert bool(count) == any(card['published'] for cls in data['classes'] for exam in cls['exams'] for card in exam['cards'])

    assign(school['cls'])
    publish(second, other)
    check(0)
    assign(school['cls'], school['other_cls'])
    check(1)
    publish(first, school['students'][0])
    check(1)
