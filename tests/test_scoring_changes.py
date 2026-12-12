from uuid import uuid4

import pytest

from server import db
from test_grade_rooms import school


@pytest.fixture
def two_questions(school):
    template = school['templates'][0]
    first = template['questions'][0]
    second = {**first, 'id': str(uuid4()), 'number': 2,
              'regions': [{**first['regions'][0], 'y': 130}]}
    with db.connect() as conn:
        template = db.put(conn, 'templates', {**template, 'questions': [first, second]})
    _, page, _ = school['pair'](school['students'][0], template=template)
    with db.connect() as conn:
        db.put(conn, 'pages', {**page, 'selections': {first['id']: ['B'], second['id']: ['B']}})
    return school['request'], 'templates/' + template['id'] + '/scoring', first['id'], second['id']


def test_old_window_cannot_replace_another_answer_or_rule(two_questions):
    request, url, first, second = two_questions
    edit = {'expected_scoring_revision': 1, 'questions': [{'id': first, 'answer': ['B']}]}
    other = {'expected_scoring_revision': 1, 'questions': [{'id': second, 'answer': ['B']}]}
    preview = request('POST', url + '-preview', edit)
    late = request('POST', url + '-preview', other)
    assert request('PUT', url, {**edit, 'confirm': True, 'preview_sha': preview['preview_sha']})['scoring_revision'] == 2

    # An operation previewed earlier and a window that has not yet previewed must both refresh.
    request('PUT', url, {**other, 'confirm': True, 'preview_sha': late['preview_sha']}, 409)
    request('POST', url + '-preview', other, 409)
    request('POST', url + '-preview', {**edit, 'questions': [{'id': first, 'answer': ['C']}]}, 409)
    request('POST', url + '-preview', {'questions': [{'id': first, 'answer': ['A']}, *other['questions']]}, 409)
    current = {**other, 'expected_scoring_revision': 2}
    new = request('POST', url + '-preview', current)
    assert new['questions'] == [second]
    request('PUT', url, {**current, 'confirm': True, 'preview_sha': new['preview_sha']})
    with db.connect() as conn:
        saved = db.get(conn, url.split('/')[1], 'templates')
        assert [q['answer'] for q in saved['questions']] == [['B'], ['B']]
        assert saved['scoring_revision'] == 3


def test_preview_exposes_offsetting_item_scores_and_binds_them_to_confirmation(two_questions):
    request, url, first, second = two_questions
    edit = {'expected_scoring_revision': 1, 'questions': [{'id': first, 'answer': ['B']}]}
    preview = request('POST', url + '-preview', edit)
    request('PUT', url, {**edit, 'confirm': True, 'preview_sha': preview['preview_sha']})

    swap = {'expected_scoring_revision': 2, 'questions': [
        {'id': first, 'answer': ['A']},
        {'id': second, 'answer': ['B'], 'rule': {'mode': 'per_option', 'correct_points': 2}},
    ]}
    preview = request('POST', url + '-preview', swap)
    assert preview['changed_scores'] == 1 and preview['changed_totals'] == 0
    a, b = preview['question_changes']
    assert a['number'] == 1 and a['before']['answer'] == ['B'] and a['after']['answer'] == ['A']
    assert b['number'] == 2 and b['after']['rule'] == swap['questions'][1]['rule']
    row, = preview['rows']
    assert row['before'] == row['after'] == 2
    assert row['score_changes'] == [{'number': 1, 'before': 2, 'after': 0}, {'number': 2, 'before': 0, 'after': 2}]

    # Switching both selections reverses the deltas without changing either subtotal.
    with db.connect() as conn:
        sub = db.get(conn, row['id'], 'submissions')
        db.put(conn, 'submissions', {**sub, 'objective_overrides': {first: ['A'], second: ['A']}})
    request('PUT', url, {**swap, 'confirm': True, 'preview_sha': preview['preview_sha']}, 409)
    refreshed = request('POST', url + '-preview', swap)
    assert refreshed['rows'][0]['before'] == refreshed['rows'][0]['after'] == 2
    assert refreshed['preview_sha'] != preview['preview_sha']
    assert request('PUT', url, {**swap, 'confirm': True, 'preview_sha': refreshed['preview_sha']})['changed_scores'] == 1
