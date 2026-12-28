from contextlib import nullcontext
from types import SimpleNamespace

import pytest

from server import analysis, gradebook


@pytest.fixture(autouse=True)
def database_environment(monkeypatch):
    # Exercise the route's aggregation with already authorized rows, without a database or cache.
    monkeypatch.setattr(analysis, 'connect', lambda: nullcontext(SimpleNamespace(execute=lambda sql: None)))
    monkeypatch.setattr(analysis, 'cached_json', lambda name, key, domains, ttl, compute, **kwargs: compute())


def paper(student, school, score=None, status='completed'):
    return {
        'student_id': student, 'class_id': school + '一班', 'school_tags': [school],
        'submission_id': None if status == 'unscanned' else 'paper-' + student, 'status': status,
        'total': score if status == 'completed' else None,
        'scored_total': score if status == 'pending' else None,
    }


@pytest.fixture
def overview(monkeypatch):
    project = {'id': 'exam', 'name': '联考', 'school_tags': ['甲校', '乙校']}
    subjects = {key: {'id': key, 'name': name} for key, name in [('math', '数学'), ('physics', '物理')]}
    grades = [{'id': 'g1', 'name': '高一'}, {'id': 'g2', 'name': '高二'}]
    full_scores = {'math': 150, 'physics': 100}
    cards = [
        {'id': 'm', 'name': '数学卷', 'grade_id': 'g1', 'subject_id': 'math', 'template_id': 'math'},
        {'id': 'p', 'name': '物理卷', 'grade_id': 'g1', 'subject_id': 'physics', 'template_id': 'physics'},
        {'id': 'm2', 'name': '数学乙卷', 'grade_id': 'g2', 'subject_id': 'math', 'template_id': 'math', 'frozen': True},
    ]
    rows = {
        'm': [paper('a', '甲校', 120), paper('b', '乙校', 0, 'pending'), paper('c', '甲校', status='absent'),
              paper('d', '乙校', status='unscanned'), paper('e', '乙校', status='pending')],
        'p': [paper('a', '甲校', 30, 'pending'), paper('f', '乙校', 65)],
        'm2': [],
    }
    monkeypatch.setattr(analysis, 'project_result_groups', lambda db, pid, user: (project, subjects, cards))
    monkeypatch.setattr(analysis, 'objects', lambda db, kind: grades)
    monkeypatch.setattr(analysis, 'require', lambda db, key, kind: {'questions': [{'points': full_scores[key]}]})
    monkeypatch.setattr(analysis, 'results_for', lambda db, gid, user: rows[gid])
    monkeypatch.setattr(gradebook, 'published_rows', lambda db, group, user: rows[group['id']])

    def load(**filters):
        return analysis.project_overview('exam', current={'id': 'owner', 'role': 'admin'}, **filters)

    return load, rows


def test_project_counts_pupils_and_papers_but_keeps_marks_per_card_and_school(overview):
    load, _ = overview
    data = load()
    assert data['total_summary'] == {
        'records': 6, 'papers': 7, 'completed': 2, 'pending': 3, 'unscanned': 1, 'absent': 1,
        'duplicate': 0, 'analyzed': 4, 'partial_count': 2,
    }
    cards = {c['group_id']: c for c in data['subjects']}
    # The pending zero is scored. A pending paper with no mark is outside the sample.
    assert (cards['m']['records'], cards['m']['analyzed'], cards['m']['partial_count']) == (5, 2, 1)
    assert (cards['m']['full_score'], cards['m']['average'], cards['m']['score_rate']) == (150, 60, 40)
    assert (cards['p']['full_score'], cards['p']['average'], cards['p']['score_rate']) == (100, 47.5, 47.5)
    assert cards['m2']['analyzed'] == 0 and cards['m2']['average'] is None
    by_school = {(r['group_id'], r['school']): (r['records'], r['analyzed'], r['partial_count'],
                                                r['average'], r['score_rate']) for r in data['schools']}
    assert by_school == {
        ('m', '甲校'): (2, 1, 0, 120, 80), ('m', '乙校'): (3, 1, 1, 0, 0),
        ('p', '甲校'): (1, 1, 1, 30, 30), ('p', '乙校'): (1, 1, 0, 65, 65),
    }


def test_overview_filters_and_absence_policy_apply_to_both_tables(overview):
    load, _ = overview
    data = load(grade_id='g1', school_tag='甲校', include_absent=True)
    total = data['total_summary']
    assert (total['records'], total['papers'], total['analyzed'], total['absent']) == (2, 3, 3, 1)
    assert {row['school'] for row in data['schools']} == {'甲校'}
    for table in ('subjects', 'schools'):
        assert {r['group_id']: (r['analyzed'], r['average']) for r in data[table]} == {'m': (2, 60), 'p': (1, 30)}
    empty = load(class_id='无匹配班级')
    assert empty['total_summary']['records'] == empty['total_summary']['papers'] == 0
    assert not empty['schools']
    assert all(r['average'] is None and r['score_rate'] is None for r in empty['subjects'])


def test_duplicate_subject_is_excluded_before_filtering_without_losing_other_subjects(overview):
    load, rows = overview
    # m is unfrozen (unpublished), m2 is frozen (published): unfrozen m flags the duplicate while frozen m2 preserves its published mark.
    rows['m2'] = [dict(paper('a', '甲校', 90), submission_id='second-a'), paper('b', '乙校', status='unscanned')]
    data = load()
    assert data['total_summary']['duplicate'] == 1
    cards = {r['group_id']: r for r in data['subjects']}
    assert cards['m']['duplicate'] == 1 and cards['m']['analyzed'] == 1 and cards['m']['average'] == 0
    assert cards['m2']['duplicate'] == 0 and cards['m2']['analyzed'] == 1 and cards['m2']['average'] == 90
    assert cards['p']['analyzed'] == 2 and cards['p']['average'] == 47.5
    filtered = load(grade_id='g1', class_id='甲校一班')
    assert filtered['total_summary']['duplicate'] == 1
    for table in ('subjects', 'schools'):
        assert {r['group_id']: r['average'] for r in filtered[table]} == {'m': None, 'p': 30}


def test_dual_published_cards_duplicate_remains_stable_across_reopen(monkeypatch):
    project = {'id': 'exam', 'name': '联考', 'school_tags': ['甲校']}
    subjects = {'math': {'id': 'math', 'name': '数学'}}
    grades = [{'id': 'g1', 'name': '高一'}, {'id': 'g2', 'name': '高二'}]
    cards = [
        {'id': 'm1', 'name': '数学甲卷', 'grade_id': 'g1', 'subject_id': 'math', 'template_id': 'math', 'frozen': True, 'result_snapshot_id': 'snap-1'},
        {'id': 'm2', 'name': '数学乙卷', 'grade_id': 'g2', 'subject_id': 'math', 'template_id': 'math', 'frozen': True, 'result_snapshot_id': 'snap-2'},
    ]
    rows = {
        'm1': [paper('a', '甲校', 80)],
        'm2': [dict(paper('a', '甲校', 90), submission_id='second-a')],
    }
    snapshots = {
        'snap-1': {'id': 'snap-1', 'rows': [paper('a', '甲校', 80)]},
        'snap-2': {'id': 'snap-2', 'rows': [dict(paper('a', '甲校', 90), submission_id='second-a')]},
        'snap-2-clean': {'id': 'snap-2-clean', 'rows': [paper('b', '甲校', 75)]},
    }
    monkeypatch.setattr(analysis, 'project_result_groups', lambda db, pid, user: (project, subjects, cards))
    monkeypatch.setattr(analysis, 'objects', lambda db, kind: grades)
    monkeypatch.setattr(analysis, 'find', lambda db, kind, **kw: cards if kind == 'groups' else [])
    monkeypatch.setattr(analysis, 'require', lambda db, key, kind: {'questions': [{'points': 100}]})
    monkeypatch.setattr(analysis, 'get', lambda db, key, kind=None: snapshots.get(key) if kind == 'result-snapshots' else None)
    monkeypatch.setattr(analysis, 'results_for', lambda db, gid, user, convert_scores=True: rows[gid])
    monkeypatch.setattr(gradebook, 'published_rows', lambda db, group, user: rows[group['id']])

    admin = {'id': 'owner', 'role': 'admin'}
    before_reopen = analysis.project_overview('exam', current=admin)
    assert before_reopen['total_summary']['duplicate'] == 2
    assert {c['group_id']: c['average'] for c in before_reopen['subjects']} == {'m1': None, 'm2': None}
    # Single-card drill-down agrees with project overview on dual published conflict.
    assert analysis._mark_other_card_duplicates(None, cards[0], admin, [dict(rows['m1'][0])])[0]['status'] == 'duplicate_subject'

    # Reopening m2 (or editing m2 live rows before republish) keeps both single-card and overview duplicate state stable until republish.
    cards[1]['frozen'] = False
    after_reopen = analysis.project_overview('exam', current=admin)
    assert after_reopen['total_summary']['duplicate'] == 2
    assert {c['group_id']: c['average'] for c in after_reopen['subjects']} == {'m1': None, 'm2': None}
    assert analysis._mark_other_card_duplicates(None, cards[0], admin, [dict(rows['m1'][0])])[0]['status'] == 'duplicate_subject'

    rows['m2'] = [paper('a', '甲校', status='unscanned')]
    mid_edit = analysis.project_overview('exam', current=admin)
    assert {c['group_id']: c['duplicate'] for c in mid_edit['subjects']} == {'m1': 1, 'm2': 0}
    assert analysis._mark_other_card_duplicates(None, cards[0], admin, [dict(rows['m1'][0])])[0]['status'] == 'duplicate_subject'

    # Once m2 republishes without student 'a', m1 cleanly reflects 80 across single-card and overview.
    cards[1]['result_snapshot_id'] = 'snap-2-clean'
    cards[1]['frozen'] = True
    rows['m2'] = [paper('b', '甲校', 75)]
    after_republish = analysis.project_overview('exam', current=admin)
    assert {c['group_id']: c['average'] for c in after_republish['subjects']} == {'m1': 80, 'm2': 75}
    assert analysis._mark_other_card_duplicates(None, cards[0], admin, [dict(rows['m1'][0])])[0]['total'] == 80

    # If m2 later reopens and receives a stray unpublished scan for 'a', frozen m1 stays 80 while m2 flags duplicate.
    cards[1]['frozen'] = False
    rows['m2'] = [dict(paper('a', '甲校', 60), submission_id='stray-a'), paper('b', '甲校', 75)]
    after_stray = analysis.project_overview('exam', current=admin)
    assert {c['group_id']: (c['duplicate'], c['average']) for c in after_stray['subjects']} == {'m1': (0, 80), 'm2': (1, 75)}
    assert analysis._mark_other_card_duplicates(None, cards[0], admin, [dict(rows['m1'][0])])[0]['total'] == 80


def test_project_with_subjects_but_no_card_has_no_publication_or_scoring_progress(overview, monkeypatch):
    load, _ = overview
    project, subjects, _ = analysis.project_result_groups(None, 'exam', None)
    monkeypatch.setattr(analysis, 'project_result_groups', lambda *_: (project, subjects, []))
    data = load()
    assert (data['subject_count'], data['card_count']) == (2, 0)
    assert not data['in_progress'] and not data['all_published'] and not data['unpublished_count']
    assert not data['subjects'] and not data['schools']
    assert not any(data['total_summary'].values())


def test_joint_exam_without_unique_school_stays_in_card_only(overview):
    load, rows = overview
    for schools in ([], ['甲校', '乙校']):
        rows['m'].append(dict(paper('extra' + str(len(schools)), '联考', 130), school_tags=schools))
    data = load()
    assert data['total_summary']['analyzed'] == 6
    assert sum(r['analyzed'] for r in data['schools']) == 4
    assert load(school_tag='甲校')['total_summary']['analyzed'] == 2
    assert load(school_tag='乙校')['total_summary']['analyzed'] == 2


def test_reopened_snapshot_respects_teacher_class_scope_and_class_transfer(monkeypatch):
    from server import class_memberships, visibility

    classes = [
        {'id': 'c1', 'name': '一班', 'grade': '高一', 'grade_id': 'g1', 'class_type': 'administrative', 'tags': []},
        {'id': 'c2', 'name': '二班', 'grade': '高一', 'grade_id': 'g1', 'class_type': 'administrative', 'tags': []},
    ]
    # Case 1: Student 'a' currently belongs to visible c1, while historical m2 snapshot recorded 'a' in invisible c2.
    students = [
        {'id': 'a', 'name': '学生a', 'class_id': 'c1', 'teaching_class_ids': []},
        {'id': 'b', 'name': '学生b', 'class_id': 'c1', 'teaching_class_ids': []},
    ]
    m1 = {'id': 'm1', 'name': '甲卷', 'subject_id': 'math', 'template_id': 'math', 'frozen': True, 'result_snapshot_id': 'snap-1'}
    m2 = {'id': 'm2', 'name': '乙卷', 'subject_id': 'math', 'template_id': 'math', 'frozen': True, 'result_snapshot_id': 'snap-2'}
    snap1_row_a = dict(paper('a', '甲校', 80), class_id='c1', class_name='一班', grade='高一', grade_id='g1')
    snap2_row_a_in_c2 = dict(paper('a', '甲校', 70), submission_id='second-a', class_id='c2', class_name='二班', grade='高一', grade_id='g1')
    snap2_row_a_in_c1 = dict(paper('a', '甲校', 70), submission_id='second-a', class_id='c1', class_name='一班', grade='高一', grade_id='g1')
    snap2_row_b_in_c1 = dict(paper('b', '甲校', 90), submission_id='sub-b', class_id='c1', class_name='一班', grade='高一', grade_id='g1')
    snapshots = {
        'snap-1': {'id': 'snap-1', 'rows': [snap1_row_a]},
        'snap-2': {'id': 'snap-2', 'rows': [snap2_row_a_in_c2, snap2_row_b_in_c1]},
    }
    teacher = {'id': 't1', 'role': 'teacher'}
    live_visible_groups = {'m1', 'm2'}

    monkeypatch.setattr(analysis, 'get', lambda db, key, kind=None: snapshots.get(key) if kind == 'result-snapshots' else None)
    monkeypatch.setattr(analysis, 'find', lambda db, kind, **kw: [m1, m2] if kind == 'groups' else [])
    monkeypatch.setattr(visibility, 'result_groups', lambda db, uid: set(live_visible_groups))
    monkeypatch.setattr(visibility, 'class_scope', lambda db, uid, sid=None: {'c1'})
    monkeypatch.setattr(class_memberships, 'get', lambda db, key, kind=None: {'id': 'math', 'name': '数学'} if kind == 'subjects' else None)
    monkeypatch.setattr(class_memberships, 'objects', lambda db, kind: classes if kind == 'classes' else students)

    # Invisible-class c2 row in snap-2 is excluded identically before and after m2 reopens -> m1 keeps 80.
    assert analysis._snapshot_actual_counts(None, m2, current=teacher) == {'b': 1}
    assert analysis._mark_other_card_duplicates(None, m1, teacher, [dict(snap1_row_a)])[0]['total'] == 80
    m2['frozen'] = False
    assert analysis._snapshot_actual_counts(None, m2, current=teacher) == {'b': 1}
    assert analysis._mark_other_card_duplicates(None, m1, teacher, [dict(snap1_row_a)])[0]['total'] == 80

    # Case 2: Student 'a' was in visible c1 in BOTH snap-1 and snap-2, then transferred to invisible c2;
    # when m2 reopens and drops out of live result_groups, m1 MUST remain duplicate_subject (not flip back to 80).
    students[0]['class_id'] = 'c2'
    snapshots['snap-2'] = {'id': 'snap-2', 'rows': [snap2_row_a_in_c1]}
    m2['frozen'] = True
    assert analysis._mark_other_card_duplicates(None, m1, teacher, [dict(snap1_row_a)])[0]['status'] == 'duplicate_subject'
    m2['frozen'] = False
    live_visible_groups.discard('m2')
    assert analysis._mark_other_card_duplicates(None, m1, teacher, [dict(snap1_row_a)])[0]['status'] == 'duplicate_subject'


def test_shared_grade_averages_agree_across_teachers_and_reuse_preloaded_snapshots(monkeypatch):
    from server import class_memberships

    classes = [
        {'id': 'c1', 'name': '甲班', 'grade': '高一', 'grade_id': 'g1', 'class_type': 'administrative', 'tags': []},
        {'id': 'c2', 'name': '乙班', 'grade': '高一', 'grade_id': 'g1', 'class_type': 'administrative', 'tags': []},
    ]
    m1 = {'id': 'm1', 'name': '甲卷', 'subject_id': 'math', 'template_id': 'math', 'frozen': True, 'result_snapshot_id': 'snap-1'}
    m2 = {'id': 'm2', 'name': '乙卷', 'subject_id': 'math', 'template_id': 'math', 'frozen': True, 'result_snapshot_id': 'snap-2'}
    row_c1 = dict(paper('a', '甲校', 80), class_id='c1', class_name='甲班', grade='高一', grade_id='g1')
    row_c2 = dict(paper('b', '甲校', 60), submission_id='sub-b1', class_id='c2', class_name='乙班', grade='高一', grade_id='g1')
    row_c2_dup = dict(paper('b', '甲校', 70), submission_id='sub-b2', class_id='c2', class_name='乙班', grade='高一', grade_id='g1')
    snapshots = {
        'snap-1': {'id': 'snap-1', 'rows': [row_c1, row_c2]},
        'snap-2': {'id': 'snap-2', 'rows': [row_c2_dup]},
    }
    snapshot_reads = []

    def counting_get(db, key, kind=None):
        if kind == 'result-snapshots':
            snapshot_reads.append(key)
            return snapshots.get(key)
        return None

    monkeypatch.setattr(analysis, 'objects', lambda db, kind: classes if kind == 'classes' else [])
    monkeypatch.setattr(analysis, 'find', lambda db, kind, **kw: [m1, m2] if kind == 'groups' else [])
    monkeypatch.setattr(analysis, 'get', counting_get)
    monkeypatch.setattr(analysis, 'card_result_rows', lambda db, grp, convert_scores=False: [dict(r) for r in snapshots[grp['result_snapshot_id']]['rows']])
    monkeypatch.setattr(class_memberships, 'get', lambda db, key, kind=None: {'id': 'math', 'name': '数学'} if kind == 'subjects' else None)
    monkeypatch.setattr(class_memberships, 'objects', lambda db, kind: classes if kind == 'classes' else [])

    # Both Class 1 teacher and Class 2 teacher MUST see the exact same shared grade/class averages (80 / 甲班 80 / 乙班 None).
    avg_teacher_a = analysis._grade_class_averages(None, m1, [dict(row_c1)])
    avg_teacher_b = analysis._grade_class_averages(None, m1, [dict(row_c2)])
    assert avg_teacher_a == avg_teacher_b
    assert avg_teacher_a[0]['average'] == 80
    assert sorted(avg_teacher_a[0]['classes'], key=lambda c: c['name']) == [
        {'name': '乙班', 'average': None},
        {'name': '甲班', 'average': 80},
    ]

    # Preloaded frozen rows must be reused directly without re-reading result-snapshots from DB.
    snapshot_reads.clear()
    totals, per_group = analysis._subject_snapshot_counts(
        None, {'math'}, current={'id': 't1', 'role': 'teacher'},
        loaded_groups=[m1, m2],
        preloaded_rows={'m1': [row_c1], 'm2': [row_c2_dup]},
    )
    assert snapshot_reads == []
    assert totals == {('math', 'a'): 1, ('math', 'b'): 1}
    assert per_group == {'m1': {'a': 1}, 'm2': {'b': 1}}


def test_grade_averages_merge_comparable_split_cards_and_mark_incomparable_scope(monkeypatch):
    from server import class_memberships

    classes = [
        {'id': 'c1', 'name': '甲班', 'grade': '高一', 'grade_id': 'g1', 'class_type': 'administrative', 'tags': []},
        {'id': 'c2', 'name': '乙班', 'grade': '高一', 'grade_id': 'g1', 'class_type': 'administrative', 'tags': []},
    ]
    m1 = {'id': 'm1', 'name': '甲卷', 'subject_id': 'math', 'template_id': 't100', 'frozen': True, 'result_snapshot_id': 'snap-1'}
    m2 = {'id': 'm2', 'name': '乙卷', 'subject_id': 'math', 'template_id': 't100', 'frozen': True, 'result_snapshot_id': 'snap-2'}
    templates = {
        't100': {'id': 't100', 'questions': [{'id': 'q1', 'points': 100}]},
        't150': {'id': 't150', 'questions': [{'id': 'q2', 'points': 150}]},
    }
    row_c1 = dict(paper('a', '甲校', 80), class_id='c1', class_name='甲班', grade='高一', grade_id='g1')
    row_c2 = dict(paper('b', '甲校', 60), submission_id='sub-b', class_id='c2', class_name='乙班', grade='高一', grade_id='g1')
    snapshots = {
        'snap-1': {'id': 'snap-1', 'rows': [row_c1]},
        'snap-2': {'id': 'snap-2', 'rows': [row_c2]},
    }

    def fake_get(db, key, kind=None):
        if kind == 'result-snapshots':
            return snapshots.get(key)
        if kind == 'templates':
            return templates.get(key)
        return None

    monkeypatch.setattr(analysis, 'objects', lambda db, kind: classes if kind == 'classes' else [])
    monkeypatch.setattr(analysis, 'find', lambda db, kind, **kw: [m1, m2] if kind == 'groups' else [])
    monkeypatch.setattr(analysis, 'get', fake_get)
    monkeypatch.setattr(analysis, '_subject_groups', lambda db, sid, fallback=(): [m1, m2] if sid == 'math' else [])
    monkeypatch.setattr(analysis, 'card_result_rows', lambda db, grp, convert_scores=False: [dict(r) for r in snapshots[grp['result_snapshot_id']]['rows']])
    monkeypatch.setattr(class_memberships, 'get', lambda db, key, kind=None: {'id': 'math', 'name': '数学'} if kind == 'subjects' else None)
    monkeypatch.setattr(class_memberships, 'objects', lambda db, kind: classes if kind == 'classes' else [])

    # Two comparable 100-pt cards in the same subject+grade: both teachers see unified 70.0 grade average + both classes.
    avg_a = analysis._grade_class_averages(None, m1, [dict(row_c1)])
    avg_b = analysis._grade_class_averages(None, m2, [dict(row_c2)])
    assert avg_a == avg_b
    assert avg_a[0]['average'] == 70.0 and avg_a[0]['scope'] == 'grade'
    assert sorted(avg_a[0]['classes'], key=lambda c: c['name']) == [
        {'name': '乙班', 'average': 60.0},
        {'name': '甲班', 'average': 80.0},
    ]

    # When m2 uses an incomparable full score (150 vs 100) in the same grade, keep them separate and mark scope='card'.
    m2['template_id'] = 't150'
    avg_incomp = analysis._grade_class_averages(None, m1, [dict(row_c1)])
    assert avg_incomp[0]['average'] == 80.0 and avg_incomp[0]['scope'] == 'card'
    assert avg_incomp[0]['classes'] == [{'name': '甲班', 'average': 80.0}]


def test_single_card_checks_only_visible_siblings(overview, monkeypatch):
    from server import visibility
    _, rows = overview
    monkeypatch.setattr(analysis, 'find', lambda *args, **kw: [{'id': 'other', 'template_id': 'math'}])
    monkeypatch.setattr(analysis, 'results_for', lambda *args, **kw: [paper('a', '甲校', 85)])
    visible = set()
    monkeypatch.setattr(visibility, 'result_groups', lambda *_: visible)
    group = {'id': 'm', 'subject_id': 'math'}
    user = {'id': 't', 'role': 'teacher'}
    assert analysis._mark_other_card_duplicates(None, group, user, rows['m'])[0]['total'] == 120
    visible.add('other')
    marked = analysis._mark_other_card_duplicates(None, group, user, rows['m'])
    assert marked[0]['status'] == 'duplicate_subject' and marked[0]['total'] is None
    assert rows['m'][0]['total'] == 120
