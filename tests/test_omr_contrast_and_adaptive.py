"""Regression tests for contrast/mean-density OMR (eraser smudge rejection & light fill recovery)."""
import numpy as np
import cv2
from scan_core import omr


def _make_blank_compact_sheet(questions, paper='A3'):
    w, h = omr.dimensions({'paper': paper})
    page = np.full((h * 4, w * 4), 248, dtype=np.uint8)
    # Draw printed calibration strip (top-right, manual_binding layout_version=3)
    for i, val in enumerate((235, 190, 145, 95, 35)):
        page[25:29, round((w - 43 + i * 5) * 4):round((w - 41 + i * 5) * 4)] = val
    # Draw simulated printed letters inside each option box (dark center letter ~12% area)
    for q in questions:
        for r in q['regions']:
            for _, bx, by in omr.bubbles(q, r):
                cx, cy = round(bx * 4), round(by * 4)
                page[cy - 2:cy + 2, cx - 1:cx + 2] = 60
    return page


def _fill_option(page, bx, by, gray_value, *, jitter=0):
    cx, cy = round(bx * 4), round(by * 4)
    page[cy - 3:cy + 3, cx - 6 + jitter:cx + 6 + jitter] = gray_value


def test_eraser_smudge_rejected_while_double_mark_preserved():
    questions = [
        {'id': f'q{i}', 'number': i, 'type': 'single' if i <= 8 else 'multiple', 'options': 4, 'choice_style': 'compact',
         'regions': [{'page': 1, 'x': 12.0 if i <= 5 else 75.0, 'y': 100.0 + ((i - 1) % 5) * 4.8, 'width': 60.0, 'height': 4.6}]}
        for i in range(1, 11)
    ]
    template = {'paper': 'A3', 'sides': 2, 'layout_version': 3, 'candidate_length': 0, 'statistics_sheet': True, 'questions': questions}
    page = _make_blank_compact_sheet(questions)
    # Normal dark fills (~45 gray) on Q1..Q10
    expected = {
        'q1': ['A'], 'q2': ['B'], 'q3': ['C'], 'q4': ['D'], 'q5': ['A'],
        'q6': ['B'], 'q7': ['C'], 'q8': ['A', 'D'],  # Q8 is genuinely double-marked!
        'q9': ['B', 'C'], 'q10': ['A', 'D'],
    }
    for q in questions:
        opts = dict((lbl, (bx, by)) for lbl, bx, by in omr.bubbles(q, q['regions'][0]))
        for lbl in expected[q['id']]:
            _fill_option(page, *opts[lbl], 45)
    # Add realistic eraser smudges (gray ~148, light smeared charcoal) on Q1(B), Q6(A), Q9(A)
    for qid, smudge_lbl in [('q1', 'B'), ('q6', 'A'), ('q9', 'A')]:
        q = next(x for x in questions if x['id'] == qid)
        opts = dict((lbl, (bx, by)) for lbl, bx, by in omr.bubbles(q, q['regions'][0]))
        _fill_option(page, *opts[smudge_lbl], 148)

    _, selections = omr.recognize_normalized(page, template, 'front', bitonal=False)
    for qid, want in expected.items():
        assert selections[qid] == want, f'{qid}: got {selections[qid]}, want {want}'


def test_light_fill_sheet_recovered_and_blank_sheet_stays_blank():
    questions = [
        {'id': f'q{i}', 'number': i, 'type': 'single', 'options': 4, 'choice_style': 'compact',
         'regions': [{'page': 1, 'x': 12.0 if i <= 5 else 75.0, 'y': 100.0 + ((i - 1) % 5) * 4.8, 'width': 60.0, 'height': 4.6}]}
        for i in range(1, 11)
    ]
    template = {'paper': 'A3', 'sides': 2, 'layout_version': 3, 'candidate_length': 0, 'statistics_sheet': True, 'questions': questions}

    # 1. Completely blank sheet must remain 100% blank
    blank_page = _make_blank_compact_sheet(questions)
    _, blank_sel = omr.recognize_normalized(blank_page, template, 'front', bitonal=False)
    assert all(v == [] for v in blank_sel.values()), f'Blank sheet misread: {blank_sel}'

    # 2. Consistently lightly-filled sheet (gray ~150 — lighter than standard 135 cutoff, yet clearly darker than 248 paper!)
    light_page = _make_blank_compact_sheet(questions)
    answers = ['A', 'B', 'C', 'D', 'A', 'B', 'C', 'D', 'B', 'C']
    for q, ans in zip(questions, answers):
        opts = dict((lbl, (bx, by)) for lbl, bx, by in omr.bubbles(q, q['regions'][0]))
        _fill_option(light_page, *opts[ans], 142)

    _, light_sel = omr.recognize_normalized(light_page, template, 'front', bitonal=False)
    for q, ans in zip(questions, answers):
        assert light_sel[q['id']] == [ans], f"Light fill Q{q['number']}: got {light_sel[q['id']]}, want {[ans]}"
