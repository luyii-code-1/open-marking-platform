import csv
import io

import pytest

from server import db
from test_exam_status import exam


def test_technology_results_share_permissions_within_original_classes(exam):
    request = exam['request']
    grade = request('POST', 'grades', {'name': '高三'})['id']
    primary = exam['classroom']['id']
    request('PUT', 'classes/' + primary, {'grade_id': grade})
    other = request('POST', 'classes', {'name': '二班', 'grade_id': grade})['id']
    walk = request('POST', 'classes', {
        'name': '技术走班', 'grade_id': grade, 'class_type': 'teaching', 'subject': '技术',
    })['id']
    student = request('GET', 'students')[0]['id']
    request('PUT', 'students/' + student, {'teaching_class_ids': [walk]})
    names = ('技术', '信息技术', '通用技术')
    cards = {}
    for name in names:
        subject = request('POST', 'subjects', {'name': name, 'project_id': exam['project']['id']})
        card, _ = exam['card'](subject['id'])
        request('POST', 'results/publish', {'group_id': card['id']})
        cards[name] = card['id']
    credentials = {'username': 'tech', 'password': 'technology-password', 'name': '技术教师'}
    teacher = request('POST', 'users', credentials)
    auth = {'Authorization': 'Bearer ' + request('POST', 'auth/login', credentials)['token']}
    path = 'teaching/teacher/' + teacher['id']
    from server.visibility import resolve_teacher_permissions
    for assigned, cid in [('信息技术', primary), ('通用技术', primary), ('技术', walk)]:
        request('PUT', path, {'subjects': ['通用技术' if cid == walk else assigned],
                              'assignments': [{'class_id': cid, 'subjects': [assigned]}]})
        with db.connect() as connection:
            scope = resolve_teacher_permissions(connection, teacher['id'])
            for name in names:
                assert scope.allowed_classes(name) == {cid}
                assert scope.can_view(cid, name) and not scope.can_view(other, name)
            assert not scope.allowed_classes('数学')
            assert not scope.allowed_classes('技术基础')
        workspace = request('GET', 'teaching/my-workspace', auth=auth)
        cls, = workspace['classes']
        assert cls['subject_labels'] == ['技术（' + ('通用技术' if cid == walk else assigned) + '方向）']
        assert request('GET', 'teaching/mine', auth=auth)[0]['subject_labels'] == cls['subject_labels']
        assert {c['subject'] for c in cls['exams'][0]['cards']} == set(names)
        catalog = request('GET', 'analysis/class-catalog', auth=auth)['projects'][0]
        assert {c['id'] for c in catalog['classes']} == {cid}
        assert {c['subject'] for c in catalog['cards']} == set(names)
    query = f"group_id={cards['信息技术']}&class_id={walk}"
    request('GET', 'analysis/paper-lesson?' + query, auth=auth)
    request('GET', f"analysis/groups/{cards['通用技术']}/students/{student}/answer-sheet", auth=auth)
    request('PUT', 'students/' + student, {'teaching_class_ids': []})
    request('GET', f"analysis/groups/{cards['通用技术']}/students/{student}/answer-sheet", status=403, auth=auth)


def test_walking_class_membership_controls_subject_scores_and_rank(exam):
    request = exam['request']
    project = exam['project']['id']
    administrative = exam['classroom']['id']
    grade = request('POST', 'grades', {'name': '高三'})['id']
    request('PUT', 'classes/' + administrative, {'grade_id': grade})
    second_class = request('POST', 'classes', {'name': '二班', 'grade_id': grade})['id']
    math_class = request('POST', 'classes', {
        'name': '数学走班', 'grade_id': grade, 'class_type': 'teaching', 'subject': '数学',
    })['id']
    other_class = request('POST', 'classes', {
        'name': '技术走班', 'grade_id': grade, 'class_type': 'teaching', 'subject': '技术',
    })['id']
    student_one = next(s for s in request('GET', 'students') if s['candidate_number'] == '123')
    request('PUT', 'students/' + student_one['id'], {'teaching_class_ids': [math_class, other_class]})
    student_two = request('POST', 'students', {
        'name': '跨班学生', 'candidate_number': '124', 'class_id': second_class,
    })
    student_three = request('POST', 'students', {
        'name': '未选课学生', 'candidate_number': '125', 'class_id': administrative,
    })
    selected = [student_one['id'], student_two['id']]
    request('PUT', 'classes/' + math_class, {'student_ids': selected, 'previous_student_ids': [student_one['id']]})
    request('PUT', 'classes/' + math_class, {'student_ids': [], 'previous_student_ids': []}, 409)
    request('PUT', 'students/' + student_three['id'], {'class_id': math_class}, 422)

    credentials = {'username': 'walk-math', 'password': 'walk-math-password', 'name': '走班教师', 'role': 'teacher'}
    teacher = request('POST', 'users', credentials)
    auth = {'Authorization': 'Bearer ' + request('POST', 'auth/login', credentials)['token']}
    relation = {'teacher_id': teacher['id'], 'class_id': math_class, 'subjects': ['数学']}
    request('PUT', 'teaching/relation', {**relation, 'subjects': ['技术']}, 422)
    request('PUT', 'teaching/relation', relation)

    math, template = exam['card']()
    tech_subject = request('POST', 'subjects', {'name': '技术', 'project_id': project})
    tech, _ = exam['card'](tech_subject['id'])
    with db.connect() as connection:
        initial = db.find(connection, 'submissions', group_id=math['id'])[0]
        question = template['questions'][0]['id']
        base = {'group_id': math['id'], 'template_id': template['id'], 'pages': [], 'status': 'ready'}
        for student, answer in [(student_one, 'B'), (student_two, 'A'), (student_three, 'A')]:
            db.put(connection, 'submissions', {
                **base, **({'id': initial['id']} if student is student_one else {}),
                'student_id': student['id'], 'candidate_number': student['candidate_number'],
                'objective_overrides': {question: [answer]},
            }, exam['actor'])
    query = f"group_id={math['id']}"
    assert len(request('GET', 'analysis/group?' + query, auth=auth)['students']) == 2
    for g in (math, tech):
        request('POST', 'results/publish', {'group_id': g['id']})

    def ranks(path, headers=None):
        return {s['student_id']: s['class_rank'] for s in request('GET', path, auth=headers)['students']}

    assert ranks(f'analysis/group?{query}&class_ids={administrative}') == {student_three['id']: 1, student_one['id']: 2}
    assert ranks(f'analysis/group?{query}&class_ids={math_class}') == {student_two['id']: 1, student_one['id']: 2}
    assert ranks(f'analysis/group?{query}&class_ids={math_class}', auth) == {student_two['id']: 1, student_one['id']: 2}
    summary = f'analysis/project/class-summary?project_id={project}&class_ids={math_class}'
    assert ranks(summary, auth) == {student_two['id']: 1, student_one['id']: 2}
    assert [c['subject'] for c in request('GET', summary, auth=auth)['columns']] == ['数学']
    request('GET', 'analysis/group?group_id=' + tech['id'], status=403, auth=auth)
    assert request('GET', f'analysis/group?{query}&class_ids={administrative}', auth=auth)['students'] == []
    catalog = request('GET', 'analysis/class-catalog', auth=auth)['projects'][0]
    assert [(c['id'], c['class_type']) for c in catalog['classes']] == [(math_class, 'teaching')]
    assert [c['subject'] for c in catalog['cards']] == ['数学']
    request('GET', f'analysis/paper-lesson?{query}&class_id={math_class}', auth=auth)
    request('GET', f'analysis/paper-lesson?{query}&class_id={administrative}', status=403, auth=auth)

    sheet = f"analysis/groups/{math['id']}/students"
    request('GET', f"{sheet}/{student_one['id']}/answer-sheet", auth=auth)
    request('GET', f"{sheet}/{student_three['id']}/answer-sheet", status=403, auth=auth)

    export = exam['client'].get(f'/api/v1/results/export?{query}&class_ids={math_class}', headers=auth)
    assert export.status_code == 200, export.text
    rows = list(csv.reader(io.StringIO(export.content.decode('utf-8-sig'))))
    assert {row[0] for row in rows[1:]} == {'123', '124'}
    request('PUT', 'classes/' + math_class, {'student_ids': [student_two['id']], 'previous_student_ids': selected})
    assert ranks(f'analysis/group?{query}&class_ids={math_class}', auth) == {student_two['id']: 1}
    remaining = request('GET', 'students')
    assert next(s for s in remaining if s['id'] == student_one['id'])['teaching_class_ids'] == [other_class]


@pytest.mark.parametrize('role', ['manager', 'teacher'])
def test_only_admin_can_manage_scores(exam, role):
    request = exam['request']
    group, template = exam['card']()
    credentials = {'username': 'score-' + role, 'password': 'score-reader-password', 'name': '教师', 'role': role}
    person = request('POST', 'users', credentials)
    auth = {'Authorization': 'Bearer ' + request('POST', 'auth/login', credentials)['token']}
    request('POST', 'projects', {'name': '未授权'}, 403, auth=auth)
    request('GET', 'users', status=403, auth=auth)
    gid, tid = group['id'], template['id']
    qid = template['questions'][0]['id']
    sid = request('GET', f'submissions?group_id={gid}')[0]['id']
    if role == 'manager':
        request('GET', f'groups/{gid}/scoring-template', auth=auth)
        request('GET', f'submissions/{sid}/objective', auth=auth)
        request('GET', f'results?group_id={gid}', auth=auth)

    changes = {'questions': [{'id': qid, 'answer': ['B']}]}
    for method, path, body in [
        ('PUT', f'submissions/{sid}/objective', {'selections': {qid: ['B']}}),
        ('POST', f'submissions/{sid}/objective/reprocess', {'clear_overrides': True}),
        ('POST', f'groups/{gid}/objective/reprocess', {}),
        ('POST', f'groups/{gid}/objective/batch-override', {'mode': 'clear_overrides', 'submission_ids': [sid]}),
        ('PUT', f'templates/{tid}/answer-key', {'answers': {qid: ['B']}}),
        ('POST', f'templates/{tid}/scoring-preview', changes),
        ('PUT', f'templates/{tid}/scoring', {**changes, 'confirm': True}),
        ('POST', 'results/publish', {'group_id': gid}),
    ]:
        request(method, path, body, 403, auth=auth)

    request('POST', 'results/publish', {'group_id': gid})
    workflow = request('GET', f'groups/{gid}/workflow', auth=auth if role == 'manager' else None)
    reopen = {'expected_published_at': workflow['published_at']}
    request('POST', f'groups/{gid}/reopen', reopen, 403, auth=auth)
    request('POST', f'groups/{gid}/reopen', reopen)
    assert request('GET', 'dashboard', auth=auth)['pending_tasks'] == 0

    # A queued recognition job must recheck the current role before writing.
    from fastapi import HTTPException
    from server.objective_reprocess import perform
    with db.connect() as connection:
        job = db.put(connection, 'jobs', {'kind': 'objective-reprocess', 'payload': {'group_id': gid},
            'actor': person['id'], 'status': 'running', 'run_token': 'test'})
    with pytest.raises(HTTPException) as denied:
        perform(job, lambda *args: None)
    assert denied.value.status_code == 403
