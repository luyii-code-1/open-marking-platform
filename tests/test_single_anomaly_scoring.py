"""Unit tests for single-choice anomaly multi-answer scoring (mode='any_of') and template checks."""
from server.scoring import objective_is_correct, objective_score
from server.template_checks import issues


def _base_template(q):
    return {
        'id': 'tpl-any-of',
        'name': '单选异常模式校验',
        'paper': 'A4',
        'sides': 1,
        'questions': [q],
    }


def test_any_of_scoring_and_correctness():
    rule = {'mode': 'any_of'}
    ans = ['A', 'C']
    assert objective_score(['A'], ans, 3, rule) == 300
    assert objective_score(['C'], ans, 3, rule) == 300
    assert objective_score(['B'], ans, 3, rule) == 0
    assert objective_score([], ans, 3, rule) == 0
    # Multi-bubbling on a single-choice question still scores 0.
    assert objective_score(['A', 'C'], ans, 3, rule) == 0
    assert objective_score(['A', 'B'], ans, 3, rule) == 0

    assert objective_is_correct(['A'], ans, rule) is True
    assert objective_is_correct(['C'], ans, rule) is True
    assert objective_is_correct(['A', 'C'], ans, rule) is False
    assert objective_is_correct(['B'], ans, rule) is False
    assert objective_is_correct([], ans, rule) is False


def test_any_of_template_validation():
    region = {'page': 1, 'x': 12, 'y': 100, 'width': 60, 'height': 14}
    valid_single = {
        'id': 'q1',
        'number': 1,
        'type': 'single',
        'options': 4,
        'points': 3,
        'answer': ['A', 'C'],
        'rule': {'mode': 'any_of'},
        'regions': [region],
    }
    assert issues(_base_template(valid_single), complete=True, require_answers=True) == []

    # Without anomaly mode, multiple answers on single-choice must be rejected.
    invalid_exact = {**valid_single, 'rule': {'mode': 'exact'}}
    errs = issues(_base_template(invalid_exact), complete=True, require_answers=True)
    assert any('异常模式' in e for e in errs), errs

    # any_of on multiple-choice must be rejected.
    invalid_multi = {**valid_single, 'type': 'multiple'}
    errs_m = issues(_base_template(invalid_multi), complete=True, require_answers=True)
    assert any('仅适用于单选题' in e for e in errs_m), errs_m

    # Complete template with require_answers still requires at least 1 answer.
    empty_ans = {**valid_single, 'answer': []}
    errs_e = issues(_base_template(empty_ans), complete=True, require_answers=True)
    assert any('请设置标准答案' in e for e in errs_e), errs_e
