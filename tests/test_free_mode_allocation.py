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
