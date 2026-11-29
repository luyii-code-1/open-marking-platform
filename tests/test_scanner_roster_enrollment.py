from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4

import pytest
from fastapi import HTTPException

from server import db
from server.candidate_numbers import resolve_scanned_students
from server.school import enroll_students_in_group, group_students
from test_grade_rooms import school


def test_grade_roster_tracks_supplements_submissions_and_current_grade(school):
    f = school
    group = f['groups'][0]
    base = 'groups/' + group['id'] + '/roster'
    f['request']('PUT', base, {'mode': 'grade'})
    outside, submitted, other = [
        f['post']('students', {'name': '学生' + str(i), 'candidate_number': str(i).zfill(9), 'class_id': f['other_cls']['id']})
        for i in (7, 8, 9)
    ]
    with db.connect() as conn:
        db.put(conn, 'submissions', {'group_id': group['id'], 'student_id': submitted['id'], 'status': 'ready'})
        updated = enroll_students_in_group(conn, group, [outside, outside], None)
        roster = db.get(conn, updated['roster_id'], 'rosters')
        assert updated['roster_mode'] == 'grade' and updated['expected_students'] == 5
        assert roster['supplemental_ids'] == [outside['id']]
        assert len(set(roster['student_ids'])) == len(roster['students']) == 5
    candidates = f['request']('GET', base + '/candidates')
    members = {s['id'] for s in candidates['students'] if s['in_roster']}
    assert outside['id'] in members and submitted['id'] in members and len(members) == 5
    assert other['id'] not in {s['id'] for s in candidates['students']}
    f['request']('POST', base + '/remove-students', {'student_ids': [outside['id']]})
    assert f['request']('GET', base)['mode'] == 'grade'
    f['request']('POST', base + '/remove-students', {'student_ids': [submitted['id']]}, status=409)
    f['request']('POST', base + '/remove-students', {'student_ids': [submitted['id']], 'confirm_retained': True})
    remaining = f['request']('GET', base)
    assert remaining['mode'] == 'selected' and {s['id'] for s in remaining['students']} == {s['id'] for s in f['students']}
    with db.connect() as conn:
        assert db.find(conn, 'submissions', group_id=group['id'])[0]['student_id'] == submitted['id']


def test_selected_elective_resync_and_concurrent_enrollment(school):
    f = school
    group = f['groups'][0]
    base = 'groups/' + group['id'] + '/roster'
    f['request']('PUT', 'electives', {'grade_id': f['grade']['id'], 'subject': f['subject']['name'],
                                     'student_ids': [f['students'][0]['id']]})
    f['post'](base + '/elective')
    outside = f['post']('students', {'name': '跨年级', 'candidate_number': '000000007', 'class_id': f['other_cls']['id']})
    new_members = [outside, f['students'][1]]
    barrier = Barrier(2)

    def enroll(student):
        with db.connect() as conn:
            barrier.wait(timeout=10)
            return enroll_students_in_group(conn, group, [student], None)

    with ThreadPoolExecutor(2) as pool:
        list(pool.map(enroll, new_members))
    with db.connect() as conn:
        updated = enroll_students_in_group(conn, group, new_members, None)
        roster = db.get(conn, updated['roster_id'], 'rosters')
        assert updated['roster_mode'] == 'selected' and updated['expected_students'] == 3
        assert roster['source'] == 'elective' and set(roster['supplemental_ids']) == {s['id'] for s in new_members}
    assert f['post'](base + '/elective')['count'] == 3
    assert {s['id'] for s in f['request']('GET', base)['students']} == {outside['id'], *(s['id'] for s in f['students'][:2])}


def test_open_removal_of_last_submission_member_and_legacy_snapshot_lookup(school):
    f = school
    student = f['students'][0]
    group = f['groups'][0]
    with db.connect() as conn:
        db.put(conn, 'groups', {**group, 'roster_mode': 'open'})
        latest = enroll_students_in_group(conn, group, [student], None)
        db.put(conn, 'submissions', {'group_id': group['id'], 'student_id': student['id'], 'status': 'ready'})
        assert latest['roster_mode'] == 'open' and latest['expected_students'] == 1
        assert [s['id'] for s in group_students(conn, latest)] == [student['id']]
    base = 'groups/' + group['id'] + '/roster'
    assert f['request']('POST', base + '/remove-students', {'student_ids': [student['id']], 'confirm_retained': True})['count'] == 0
    assert f['request']('GET', base)['students'] == []

    legacy = {'id': str(uuid4()), 'candidate_number': '00123', 'name': '历史学生', 'class_id': f['cls']['id']}
    with db.connect() as conn:
        stale = {**f['students'][1], 'candidate_number': '09876'}
        old = db.put(conn, 'rosters', {'class_ids': [f['cls']['id']], 'students': [legacy, stale], 'student_ids': []})
        custom = db.put(conn, 'groups', {'name': '历史名单', 'subject_id': f['subject']['id'], 'roster_id': old['id']})
        resolved = resolve_scanned_students(conn, custom, ['00123', student['candidate_number']])
        assert resolved['00123']['id'] == legacy['id'] and resolved[student['candidate_number']]['id'] == student['id']
        updated = enroll_students_in_group(conn, custom, [student], None)
        reported = db.get(conn, updated['roster_id'], 'rosters')
        assert reported['class_ids'] == old['class_ids'] and reported['students'][0] == legacy
        assert updated['expected_students'] == 3 and not updated.get('roster_mode')
        with pytest.raises(HTTPException) as stale_number:
            resolve_scanned_students(conn, custom, ['09876'], missing_status=422)
        assert stale_number.value.status_code == 422
        db.put(conn, 'rosters', {**reported, 'students': [{**legacy, 'candidate_number': student['candidate_number']}]})
        with pytest.raises(HTTPException) as duplicate:
            resolve_scanned_students(conn, custom, [student['candidate_number']])
        assert duplicate.value.status_code == 409 and '多个学生' in duplicate.value.detail
        with pytest.raises(HTTPException) as missing:
            resolve_scanned_students(conn, custom, ['123'], missing_status=422)
        assert missing.value.status_code == 422


@pytest.mark.parametrize('mode', ['open', 'selected'])
def test_class_selected_snapshot_members_survive_enrollment(school, mode):
    f = school
    with db.connect() as conn:
        roster = db.put(conn, 'rosters', {'class_ids': [f['cls']['id']], 'student_ids': [], 'students': f['students'][:2]})
        group = db.put(conn, 'groups', {'name': '指定班级', 'subject_id': f['subject']['id'], 'roster_mode': mode,
                                       'roster_id': roster['id']})
        updated = enroll_students_in_group(conn, group, [f['students'][2]], None)
        assert updated['expected_students'] == 3 and updated['roster_mode'] == mode
        assert {s['id'] for s in group_students(conn, updated)} == {s['id'] for s in f['students']}
