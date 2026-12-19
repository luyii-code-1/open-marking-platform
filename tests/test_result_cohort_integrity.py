"""Check class projections, anomaly exclusion and school attribution across exports."""
import csv
import io
from uuid import uuid4

import pytest
from openpyxl import load_workbook

from server import db
from test_exam_status import exam


@pytest.fixture
def published_card(exam):
    primary = exam['classroom']['id']
    project = exam['project']['id']
    with db.connect() as conn:
        db.put(conn, 'projects', {**db.get(conn, project), 'school_tags': ['甲校', '乙校']})
        walk = db.put(conn, 'classes', {'name': '数学走班', 'class_type': 'teaching', 'subject': '数学'})
        first = db.objects(conn, 'students')[0]
        db.put(conn, 'students', {**first, 'teaching_class_ids': [walk['id']]})
        second = db.put(conn, 'students', {'name': '乙', 'candidate_number': '124', 'class_id': primary})
        group = db.put(conn, 'groups', {'name': '数学卷', 'subject_id': exam['subject']['id'], 'frozen': True})
        choice, written = str(uuid4()), str(uuid4())
        template = db.put(conn, 'templates', {
            'name': '数学卷', 'group_id': group['id'],
            'questions': [{'id': choice, 'number': 1, 'type': 'single', 'points': 5, 'options': 4, 'answer': ['A']},
                          {'id': written, 'number': 2, 'type': 'subjective', 'points': 95, 'review_mode': 'single'}],
        })
        rows = []
        for student, answer, score, schools in [(first, 'B', 80, ['甲校']), (second, 'C', 60, ['甲校', '乙校'])]:
            sub = db.put(conn, 'submissions', {
                'group_id': group['id'], 'template_id': template['id'], 'student_id': student['id'],
                'candidate_number': student['candidate_number'], 'status': 'ready', 'pages': [],
                'objective_overrides': {choice: [answer]},
            })
            rows.append({
                'submission_id': sub['id'], 'student_id': student['id'], 'candidate_number': student['candidate_number'],
                'name': student['name'], 'class_id': primary, 'class_name': '一班', 'grade': '高二',
                'status': 'completed', 'school_tags': schools, 'class_tags': ['实验班'],
                'scores': {'1': 0, '2': score}, 'total': score, 'scored_total': score, 'converted_score': score,
            })
        snapshot = db.put(conn, 'result-snapshots', {'group_id': group['id'], 'rows': rows})
        db.put(conn, 'groups', {**group, 'template_id': template['id'], 'result_snapshot_id': snapshot['id']})

    def get(path, **params):
        return exam['client'].get('/api/v1/' + path, params=params, headers=exam['headers']).raise_for_status()

    return get, project, group['id'], primary, walk['id'], choice, written, snapshot


def add_published_card(conn, subject_id, rows, scores):
    group = db.put(conn, 'groups', {'name': '第二张卷', 'subject_id': subject_id, 'frozen': True})
    template = db.put(conn, 'templates', {
        'name': '第二张卷', 'group_id': group['id'],
        'questions': [{'id': str(uuid4()), 'number': 1, 'type': 'subjective', 'points': 100}],
    })
    copies = [{**row, 'submission_id': str(uuid4()), 'total': score, 'converted_score': score,
               'scored_total': score, 'scores': {'1': score}} for row, score in zip(rows, scores)]
    snapshot = db.put(conn, 'result-snapshots', {'group_id': group['id'], 'rows': copies})
    db.put(conn, 'groups', {**group, 'template_id': template['id'], 'result_snapshot_id': snapshot['id']})


def test_two_classes_share_one_paper_in_scope_ranking_and_report_aggregates(published_card):
    get, project, group, primary, walk, choice, written, _ = published_card
    for classes, display_count in [(primary, 2), (primary + ',' + walk, 3)]:
        params = {'project_id': project, 'class_ids': classes}
        preview = get('gradebook', **params).json()
        assert len(preview['rows']) == display_count
        assert [r['rank'] for r in preview['rows'] if r['candidate_number'] == '124'] == [2]
        exported = get('gradebook', **params, format='csv', preview_version=preview['version'])
        records = csv.DictReader(io.StringIO(exported.content.decode('utf-8-sig')))
        assert [r['范围排名'] for r in records if r['准考证号'] == '124'] == ['2']
        reports = get('analysis/reports', group_id=group, class_ids=classes).json()['reports']
        assert len(reports['items']['rows']) == display_count
        total = reports['averages']['rows'][-1]
        assert (total['records'], total[written]) == (2, 70)
        obj, subj = reports['questions']['rows']
        assert (obj['respondents'], obj['B-count'], subj['analyzed'], subj['average']) == (2, 1, 2, 70)
        for kind in ('ranks', 'bands'):
            row = next(r for r in reports[kind]['rows'] if r['band'] == '人数')
            assert row[str(display_count - 1) + '-count'] == 2
        detail = get(f'analysis/groups/{group}/questions/{choice}', class_ids=classes).json()
        assert detail['respondents'] == 2 and detail['counts']['B'] == 1


def test_combined_rank_breaks_ties_by_math_and_preserves_rank_on_search(published_card, exam):
    get, project, _, primary, walk, _, _, snapshot = published_card
    with db.connect() as conn:
        subject = db.put(conn, 'subjects', {'project_id': project, 'name': '语文'})
        add_published_card(conn, subject['id'], snapshot['rows'], [10, 30])
    rows = get('gradebook', project_id=project, class_ids=primary).json()['rows']
    assert [(row['candidate_number'], row['total'], row['rank']) for row in rows] == [
        (snapshot['rows'][0]['candidate_number'], 90, 1), ('124', 90, 2),
    ]
    rows = get('gradebook', project_id=project, class_ids=primary, q='124').json()['rows']
    assert [(row['total'], row['rank']) for row in rows] == [(90, 2)]
    walking = get('gradebook', project_id=project, class_ids=walk).json()
    assert [(row['total'], row['rank']) for row in walking['rows']] == [(80, 1)]
    assert '语文' not in [column['label'] for column in walking['columns']]
    request = exam['request']
    credentials = {'username': 'math-teacher', 'password': 'math-teacher-password', 'name': '教师'}
    teacher = request('POST', 'users', credentials)
    auth = {'Authorization': 'Bearer ' + request('POST', 'auth/login', credentials)['token']}
    relation = {'teacher_id': teacher['id'], 'class_id': primary, 'subjects': ['数学']}
    request('PUT', 'teaching/relation', relation)
    def teacher_totals():
        return request('GET', f'gradebook?project_id={project}&class_ids={primary}', auth=auth)
    limited = teacher_totals()
    assert [row['total'] for row in limited['rows']] == [80, 60]
    assert '语文' not in [column['label'] for column in limited['columns']]
    homeroom_credentials = {**credentials, 'username': 'homeroom-teacher'}
    homeroom = request('POST', 'users', homeroom_credentials)
    request('PUT', 'teaching/relation', {**relation, 'teacher_id': homeroom['id'], 'homeroom': True})
    homeroom_auth = {'Authorization': 'Bearer ' + request('POST', 'auth/login', homeroom_credentials)['token']}
    full = request('GET', f'gradebook?project_id={project}&class_ids={primary}', auth=homeroom_auth)
    assert [row['total'] for row in full['rows']] == [90, 90]



def test_walk_class_rank_is_not_mixed_with_two_subject_totals(published_card):
    get, project, _, primary, walk, _, _, snapshot = published_card
    with db.connect() as conn:
        subject = db.put(conn, 'subjects', {'project_id': project, 'name': '语文'})
        add_published_card(conn, subject['id'], snapshot['rows'], [30, 10])
    preview = get('gradebook', project_id=project, class_ids=primary + ',' + walk).json()
    assert {(r['class_id'], r['total'], r['rank']) for r in preview['rows']} == {
        (primary, 110, 1), (primary, 70, 2), (walk, 80, 1),
    }


@pytest.mark.parametrize('conflict', ['same-card', 'sibling', 'marked'])
def test_historical_anomaly_excluded_from_reports_without_rewriting_snapshot(published_card, conflict):
    get, project, group, _, _, choice, written, snapshot = published_card
    with db.connect() as conn:
        rows = snapshot['rows']
        if conflict == 'same-card':
            rows.append({**rows[1], 'submission_id': str(uuid4())})
        elif conflict == 'sibling':
            add_published_card(conn, db.get(conn, group)['subject_id'], rows[1:], [95])
        else:
            # A conflict in another card may project into the current card as only one row.
            rows[1]['status'] = 'duplicate_subject'
        db.put(conn, 'result-snapshots', snapshot)
    data = get('analysis/reports', group_id=group).json()
    reports = data['reports']
    assert data['summary']['analyzed'] == 1
    anomalies = [r for r in reports['items']['rows'] if r['candidate_number'] == '124']
    assert len(anomalies) == (2 if conflict == 'same-card' else 1)
    for row in anomalies:
        assert row['state'] == '同科答卷重复'
        assert all(row[key] is None for key in ['total', 'converted', 'subjective', choice, choice+'-answer', written])
    assert reports['averages']['rows'][-1][written] == 80
    obj, subj = reports['questions']['rows']
    assert (obj['respondents'], obj['C-count'], subj['analyzed'], subj['average']) == (1, 0, 1, 80)
    for kind in ('ranks', 'bands'):
        row = next(r for r in reports[kind]['rows'] if r['band'] == '人数')
        assert row['1-count'] == 1
    for report in ['workbook', *reports]:
        response = get('analysis/reports/export', group_id=group, report=report)
        with io.BytesIO(response.content) as stream:
            book = load_workbook(stream)
            assert len(book.sheetnames) == (5 if report == 'workbook' else 1)
    summary = get('analysis/project/class-summary', project_id=project).json()
    anomaly = next(r for r in summary['students'] if r['candidate_number'] == '124')
    assert anomaly['status'] == 'duplicate_subject' and anomaly['class_rank'] is None
    options = get('gradebook', project_id=project, group_id=group, view='options').json()
    assert options['rows'][0]['analyzed'] == 1
    grades = get('gradebook', project_id=project, group_id=group).json()
    anomaly = next(r for r in grades['rows'] if r['candidate_number'] == '124')
    assert anomaly['status'] == '同科答卷重复' and anomaly['rank'] is None
    with db.connect() as conn:
        assert db.get(conn, snapshot['id'], 'result-snapshots') == snapshot


def test_joint_school_uses_one_school_across_comparison_gradebook_and_exports(published_card):
    get, project, group, _, _, _, _, snapshot = published_card
    scopes = get('analysis/overview', project_id=project).json()['scopes']
    schools = [s for s in scopes if s['kind'] == 'school']
    assert [(s['label'], s['analyzed'], s['average']) for s in schools] == [('甲校', 1, 80)]
    card = next(s for s in scopes if s['kind'] == 'card')
    assert card['analyzed'] == 2 and card['average'] == 70
    comparison = get('comparison', scope_ids=card['id'], school_tag='甲校').json()['rows'][0]
    assert (comparison['analyzed'], comparison['average']) == (1, 80)
    for school, expected in [('甲校', 1), ('乙校', 0), ('甲校,乙校', 1), ('实验班', 0)]:
        for view in ('totals', 'items', 'options'):
            preview = get('gradebook', project_id=project, view=view, school_tags=school).json()
            assert (preview['rows'][0]['analyzed'] if view == 'options' else preview['total']) == expected
        response = get('results/export', group_id=group, school_tags=school)
        assert len(list(csv.reader(io.StringIO(response.content.decode('utf-8-sig'))))) == expected + 1
    with db.connect() as conn:
        snapshot['rows'][1].pop('school_tags')
        db.put(conn, 'result-snapshots', snapshot)
    assert get('gradebook', project_id=project, school_tags='甲校').json()['total'] == 1
    with db.connect() as conn:
        db.put(conn, 'projects', {**db.get(conn, project), 'school_tags': ['甲校']})
    assert get('gradebook', project_id=project, school_tags='甲校').json()['total'] == 2
    assert get('analysis/group', group_id=group, school_tags='甲校').json()['summary']['analyzed'] == 2
