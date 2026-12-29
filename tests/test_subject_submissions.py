"""Official percentile samples and ordinary scan admission share the same identities."""
from uuid import uuid4

import pytest

from server import db
from server.analysis import analyze
from server.main import pair
from server.review import publish_results, results_for


@pytest.fixture
def exam(tmp_path):
    db.initialize(tmp_path)
    with db.connect() as conn:
        scheme = db.put(conn, 'score-conversions', {
            'mode': 'percentile', 'name': '百分位',
            'segments': [{'min': 0, 'max': 100, 'target_min': 40, 'target_max': 100}],
        })
        project = db.put(conn, 'projects', {'name': '考试', 'conversion_id': scheme['id']})
        subject = db.put(conn, 'subjects', {'name': '数学', 'project_id': project['id']})
        grade = db.put(conn, 'grades', {'name': '高一'})
        cls = db.put(conn, 'classes', {'name': '一班', 'grade_id': grade['id']})
        students = [db.put(conn, 'students', {
            'name': name, 'candidate_number': str(i).zfill(9), 'class_id': cls['id'],
        }) for i, name in enumerate(('甲', '乙'), 1)]
        groups = []
        for name in ('A', 'B'):
            group = db.put(conn, 'groups', {
                'subject_id': subject['id'], 'name': name, 'grade_id': grade['id'],
                'roster_mode': 'grade', 'conversion_mode': 'inherit',
            })
            template = db.put(conn, 'templates', {
                'group_id': group['id'], 'sides': 1, 'status': 'published',
                'questions': [{'id': str(uuid4()), 'number': 1, 'type': 'subjective', 'points': 100}],
            })
            groups.append(db.put(conn, 'groups', {**group, 'template_id': template['id']}))
    return groups, students, {'role': 'admin', 'id': str(uuid4())}


def add_record(conn, group, student, score):
    question = db.get(conn, group['template_id'], 'templates')['questions'][0]
    return db.put(conn, 'submissions', {
        'group_id': group['id'], 'template_id': group['template_id'], 'student_id': student['id'],
        'candidate_number': student['candidate_number'], 'pages': [], 'status': 'ready',
        'subjective_overrides': {question['id']: score * 100},
    })


@pytest.mark.parametrize('other_card', [True, False], ids=['cross-card', 'same-card'])
def test_duplicate_excluded_before_percentile_and_publish(exam, other_card):
    (a, b), (first, second), actor = exam
    with db.connect() as conn:
        add_record(conn, a, first, 80)
        if other_card:
            add_record(conn, b, second, 95)
        baseline = {r['student_id']: r for r in results_for(conn, a['id'], actor)}
        assert baseline[first['id']]['converted_score'] == 70
        assert baseline[second['id']]['status'] == 'unscanned'
        if not other_card:
            add_record(conn, a, second, 95)
        add_record(conn, a, second, 60)
        rows = results_for(conn, a['id'], actor)
        assert rows[0]['converted_score'] == 70
        assert all(r['status'] == 'duplicate_subject' and r['converted_score'] is None for r in rows[1:])
        if other_card:
            sibling = {r['student_id']: r for r in results_for(conn, b['id'], actor)}
            assert sibling[second['id']]['status'] == 'duplicate_subject'
    published = publish_results({'group_id': a['id']}, actor)
    with db.connect() as conn:
        saved = db.get(conn, published['result_snapshot_id'], 'result-snapshots')['rows']
        assert saved[0]['converted_score'] == 70
        assert all(r['status'] == 'duplicate_subject' and r['total'] is None
                   and r['converted_score'] is None and r['scores'] == {'1': None} for r in saved[1:])
        report = analyze(conn, a['id'], actor, metric='converted')
        assert report['summary']['average'] == 70 and report['summary']['analyzed'] == 1
        assert report['students'][0]['scope_rank'] == 1
        assert all(r['scope_rank'] is None and r['class_rank'] is None for r in report['students'][1:])


def test_standard_pair_rejects_conflict_before_enrollment_and_preserves_frozen_card(exam):
    (a, b), (first, second), actor = exam
    with db.connect() as conn:
        add_record(conn, a, first, 80)
    frozen = publish_results({'group_id': a['id']}, actor)
    with db.connect() as conn:
        snapshot = db.get(conn, frozen['result_snapshot_id'], 'result-snapshots')
        batch = db.put(conn, 'scan-batches', {
            'group_id': b['id'], 'template_id': b['template_id'], 'status': 'front',
        })
        for i, student in enumerate((second, first), 1):
            db.put(conn, 'pages', {
                'batch_id': batch['id'], 'side': 'front', 'status': 'recognized',
                'sequence': i, 'candidate_number': student['candidate_number'], 'selections': {},
            })
    paired = pair(batch['id'], None, actor)
    assert paired['status'] == 'paired' and paired['identity_review_count'] == 1
    with db.connect() as conn:
        assert db.get(conn, frozen['result_snapshot_id'], 'result-snapshots') == snapshot
        assert results_for(conn, a['id'], actor)[0]['converted_score'] == 70
        subs = {s['student_id']: s for s in db.find(conn, 'submissions', group_id=b['id'])}
        assert set(subs) == {first['id'], second['id']}
        assert subs[second['id']]['status'] == 'ready' and not subs[second['id']].get('identity_review')
        assert subs[first['id']]['status'] == 'identity_review'
        assert 'duplicate_subject' in subs[first['id']].get('identity_issues', [])
        assert db.get(conn, batch['id'], 'scan-batches')['status'] == 'paired'
