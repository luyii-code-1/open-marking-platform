"""Unit tests for free-mode marking allocation & superseded page workflow filtering."""
import pytest
from fastapi import HTTPException
from server import allocation, workflow


def test_allocation_mode_validation_and_signature():
    q_single = {'id': 'q1', 'review_mode': 'single', 'question_ids': ['q1']}
    q_double = {'id': 'q2', 'review_mode': 'double', 'question_ids': ['q2']}

    a_equal = {'user_ids': ['u1', 'u2'], 'weights': {'u1': 1, 'u2': 1}, 'allocation_mode': 'equal'}
    a_free = {'user_ids': ['u1', 'u2'], 'weights': {'u1': 1, 'u2': 1}, 'allocation_mode': 'free'}
    a_bad = {'user_ids': ['u1'], 'weights': {'u1': 1}, 'allocation_mode': 'invalid'}

    assert allocation.allocation_mode(a_equal) == 'equal'
    assert not allocation.is_free_mode(a_equal)
    assert allocation.allocation_mode(a_free) == 'free'
    assert allocation.is_free_mode(a_free)

    allocation.validate(a_equal, q_single)
    allocation.validate(a_free, q_single)
    assert allocation.config_signature(q_single, a_equal) != allocation.config_signature(q_single, a_free)

    with pytest.raises(HTTPException) as err:
        allocation.validate(a_bad, q_single)
    assert err.value.status_code == 422

    # Double review in free mode still enforces 2 graders + 1 distinct arbiter to avoid deadlock.
    a_double_ok = {
        'user_ids': ['u1', 'u2'],
        'weights': {'u1': 1, 'u2': 1},
        'arbitration_mode': 'weighted',
        'arbitrator_ids': ['u3'],
        'arbitrator_weights': {'u3': 1},
        'allocation_mode': 'free',
    }
    allocation.validate(a_double_ok, q_double)

    a_double_bad = {
        'user_ids': ['u1', 'u2'],
        'weights': {'u1': 1, 'u2': 1},
        'arbitration_mode': 'weighted',
        'arbitrator_ids': ['u1'],
        'arbitrator_weights': {'u1': 1},
        'allocation_mode': 'free',
    }
    with pytest.raises(HTTPException) as err2:
        allocation.validate(a_double_bad, q_double)
    assert err2.value.status_code == 422


def test_workflow_page_progress_ignores_superseded_pages():
    rows = [
        {'id': 'p1', 'side': 'front', 'status': 'recognized', 'excluded': False, 'superseded': True, 'linked_submission_id': None},
        {'id': 'p2', 'side': 'back', 'status': 'recognized', 'excluded': False, 'superseded': True, 'linked_submission_id': None},
        {'id': 'p3', 'side': 'front', 'status': 'recognized', 'excluded': False, 'superseded': False, 'linked_submission_id': 'sub1'},
        {'id': 'p4', 'side': 'back', 'status': 'recognized', 'excluded': False, 'superseded': False, 'linked_submission_id': 'sub1'},
    ]
    prog = workflow._page_progress(rows, {'p3', 'p4'}, include_receipts=True)
    assert prog['received_pages'] == 2
    assert prog['linked_pages'] == 2
    assert prog['exception_pages'] == 0
    assert set(prog['admitted_page_ids']) == {'p3', 'p4'}
    assert set(prog['excluded_page_ids']) == {'p1', 'p2'}


def test_scoring_point_source_preserves_legacy_and_supports_off_template_and_custom():
    from server.review_pools import pool_effective_config
    template = {'id': 't', 'questions': [{
        'id': 'q', 'number': 1, 'type': 'subjective', 'points': 2,
        'scoring_points': [{'id': 'sp', 'label': '步骤', 'max_points': 2, 'step': .5}],
    }]}
    assignment = {'id': 'a', 'question_id': 'q', 'template_id': 't'}
    assert pool_effective_config(template, assignment)['scoring_mode'] == 'split'
    off = pool_effective_config(template, {**assignment, 'scoring_point_source': 'off'})
    assert off['scoring_mode'] == 'unified' and off['split_items'] == []
    inherited = pool_effective_config(template, {**assignment, 'scoring_point_source': 'template'})
    assert inherited['split_items'][0]['label'] == '步骤'
    items = [{'id': 'first', 'label': '第一步', 'max_points': 1, 'step': .5},
             {'id': 'second', 'label': '第二步', 'max_points': 1, 'step': .5}]
    customized = pool_effective_config(template, {**assignment, 'scoring_point_source': 'custom',
                                                   'scoring_mode': 'split', 'split_items': items})
    assert customized['split_items'] == items


def test_free_progress_separates_active_claims_from_finished_reviews(monkeypatch):
    class Connection:
        def execute(self, *_):
            return self

        def fetchall(self):
            return [('active', False, False), ('finished', False, True), ('expired', False, False)]

    monkeypatch.setattr(allocation.time, 'time', lambda: 100)
    monkeypatch.setattr(allocation, 'find', lambda *_args, **_kwargs: [
        {'submission_id': 'active', 'user_id': 'a', 'status': 'claimed', 'expires_at': 120},
        {'submission_id': 'finished', 'user_id': 'a', 'status': 'completed'},
        {'submission_id': 'expired', 'user_id': 'b', 'status': 'claimed', 'expires_at': 80},
    ])
    assignment = {'allocation_mode': 'free', 'user_ids': ['a', 'b']}
    rows = allocation._free_mode_progress(Connection(), 'template', 'question', assignment)
    assert {(row['pool_total'], row['pool_completed'], row['pool_in_progress']) for row in rows} == {(3, 1, 1)}
