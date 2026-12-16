"""Regression tests for multi-zone contrast/entropy/adaptive OMR:
- Partial / circled / half-filled strokes (e.g., unfinished bubble)
- Very light writer sheets vs blank sheets (zero false positives)
- Oversized stroke spilling into an adjacent option (while preserving true double marks)
- Writer-adaptive eraser smudge rejection (both heavy and light writers)
- Candidate number light fill & eraser rejection
- JPEG compression consistency
"""
import cv2
import numpy as np
from scan_core import omr


def _make_blank_compact_sheet(questions, paper='A3', candidate_length=0):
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
    if candidate_length > 0:
        for col in range(candidate_length):
            for d in range(10):
                cx, cy = round((18 + col * 6) * 4), round((57 + d * 3.5) * 4)
                page[cy - 2:cy + 2, cx - 1:cx + 1] = 70
    return page


def _fill_option(page, bx, by, gray_value, *, jitter=0):
    cx, cy = round(bx * 4), round(by * 4)
    page[cy - 3:cy + 3, cx - 6 + jitter:cx + 6 + jitter] = gray_value


def _compact_questions(count=10, multi_from=9):
    return [
        {
            'id': f'q{i}',
            'number': i,
            'type': 'single' if i < multi_from else 'multiple',
            'options': 4,
            'choice_style': 'compact',
            'regions': [
                {
                    'page': 1,
                    'x': 12.0 if i <= 5 else 75.0,
                    'y': 100.0 + ((i - 1) % 5) * 4.8,
                    'width': 60.0,
                    'height': 4.6,
                }
            ],
        }
        for i in range(1, count + 1)
    ]


def test_eraser_smudge_rejected_while_double_mark_preserved():
    questions = _compact_questions(10, multi_from=9)
    template = {'paper': 'A3', 'sides': 2, 'layout_version': 3, 'candidate_length': 0, 'statistics_sheet': True, 'questions': questions}
    page = _make_blank_compact_sheet(questions)
    expected = {
        'q1': ['A'], 'q2': ['B'], 'q3': ['C'], 'q4': ['D'], 'q5': ['A'],
        'q6': ['B'], 'q7': ['C'], 'q8': ['A', 'D'],  # Q8 is genuinely double-marked
        'q9': ['B', 'C'], 'q10': ['A', 'D'],
    }
    for q in questions:
        opts = dict((lbl, (bx, by)) for lbl, bx, by in omr.bubbles(q, q['regions'][0]))
        for lbl in expected[q['id']]:
            _fill_option(page, *opts[lbl], 45)
    # Realistic heavy-writer eraser smudges (gray ~142-150) on Q1(B), Q6(A), Q9(A)
    for qid, smudge_lbl, g in [('q1', 'B', 142), ('q6', 'A', 148), ('q9', 'A', 148)]:
        q = next(x for x in questions if x['id'] == qid)
        opts = dict((lbl, (bx, by)) for lbl, bx, by in omr.bubbles(q, q['regions'][0]))
        _fill_option(page, *opts[smudge_lbl], g)

    _, selections = omr.recognize_normalized(page, template, 'front', bitonal=False)
    for qid, want in expected.items():
        assert selections[qid] == want, f'{qid}: got {selections[qid]}, want {want}'


def test_light_fill_sheet_recovered_and_blank_sheet_stays_blank():
    questions = _compact_questions(10, multi_from=11)
    template = {'paper': 'A3', 'sides': 2, 'layout_version': 3, 'candidate_length': 0, 'statistics_sheet': True, 'questions': questions}

    # 1. Completely blank sheet must remain 100% blank
    blank_page = _make_blank_compact_sheet(questions)
    _, blank_sel = omr.recognize_normalized(blank_page, template, 'front', bitonal=False)
    assert all(v == [] for v in blank_sel.values()), f'Blank sheet misread: {blank_sel}'

    # 2. Moderately light sheet (gray ~148) and very faint sheet (gray ~178)
    answers = ['A', 'B', 'C', 'D', 'A', 'B', 'C', 'D', 'B', 'C']
    for gray in (148, 178):
        light_page = _make_blank_compact_sheet(questions)
        for q, ans in zip(questions, answers):
            opts = dict((lbl, (bx, by)) for lbl, bx, by in omr.bubbles(q, q['regions'][0]))
            _fill_option(light_page, *opts[ans], gray)
        # Light writer's erased mark is nearly white (~215)
        q1_opts = dict((lbl, (bx, by)) for lbl, bx, by in omr.bubbles(questions[0], questions[0]['regions'][0]))
        _fill_option(light_page, *q1_opts['B'], 215)
        _, light_sel = omr.recognize_normalized(light_page, template, 'front', bitonal=False)
        for q, ans in zip(questions, answers):
            assert light_sel[q['id']] == [ans], f"Light({gray}) Q{q['number']}: got {light_sel[q['id']]}, want {[ans]}"


def test_partial_circled_and_half_filled_marks_recovered():
    questions = _compact_questions(10, multi_from=11)
    template = {'paper': 'A3', 'sides': 2, 'layout_version': 3, 'candidate_length': 0, 'statistics_sheet': True, 'questions': questions}
    page = _make_blank_compact_sheet(questions)
    expected = {
        'q1': ['A'], 'q2': ['B'], 'q3': ['C'], 'q4': ['D'], 'q5': ['A'],
        'q6': ['D'], 'q7': ['C'], 'q8': ['B'], 'q9': ['C'], 'q10': ['D'],
    }
    # Normal marks on Q1..Q5
    for i in range(5):
        q = questions[i]
        opts = dict((lbl, (bx, by)) for lbl, bx, by in omr.bubbles(q, q['regions'][0]))
        _fill_option(page, *opts[expected[q['id']][0]], 48)

    # Q6 (D): circled / hollow ring (like user fig 2 Q11)
    opts6 = dict((lbl, (bx, by)) for lbl, bx, by in omr.bubbles(questions[5], questions[5]['regions'][0]))
    cx, cy = round(opts6['D'][0] * 4), round(opts6['D'][1] * 4)
    cv2.ellipse(page, (cx, cy), (4, 3), 0, 0, 360, 42, 1)
    page[cy - 1:cy + 2, cx - 3:cx] = 55

    # Q7 (C): top-half partial horizontal stroke (like user fig 2 Q12)
    opts7 = dict((lbl, (bx, by)) for lbl, bx, by in omr.bubbles(questions[6], questions[6]['regions'][0]))
    cx, cy = round(opts7['C'][0] * 4), round(opts7['C'][1] * 4)
    page[cy - 3:cy, cx - 4:cx + 4] = 50

    # Q8 (B): left-half squiggle (like user fig 2 Q13)
    opts8 = dict((lbl, (bx, by)) for lbl, bx, by in omr.bubbles(questions[7], questions[7]['regions'][0]))
    cx, cy = round(opts8['B'][0] * 4), round(opts8['B'][1] * 4)
    page[cy - 2:cy + 2, cx - 5:cx + 2] = 48

    # Q9 (C): narrow central stroke ~35% area
    opts9 = dict((lbl, (bx, by)) for lbl, bx, by in omr.bubbles(questions[8], questions[8]['regions'][0]))
    cx, cy = round(opts9['C'][0] * 4), round(opts9['C'][1] * 4)
    page[cy - 2:cy + 2, cx - 3:cx + 4] = 55

    # Q10 (D): checkmark inside box (like user fig 2 Q15)
    opts10 = dict((lbl, (bx, by)) for lbl, bx, by in omr.bubbles(questions[9], questions[9]['regions'][0]))
    cx, cy = round(opts10['D'][0] * 4), round(opts10['D'][1] * 4)
    cv2.line(page, (cx - 4, cy), (cx - 1, cy + 2), 45, 2)
    cv2.line(page, (cx - 1, cy + 2), (cx + 4, cy - 2), 45, 2)

    _, selections = omr.recognize_normalized(page, template, 'front', bitonal=False)
    for qid, want in expected.items():
        assert selections[qid] == want, f'Partial {qid}: got {selections[qid]}, want {want}'

    # Also verify JPEG Q85 re-recognition matches lossless
    ok, buf = cv2.imencode('.jpg', page, [cv2.IMWRITE_JPEG_QUALITY, 85])
    assert ok
    decoded = cv2.imdecode(buf, cv2.IMREAD_GRAYSCALE)
    _, jpeg_sel = omr.recognize_normalized(decoded, template, 'front', bitonal=False)
    assert jpeg_sel == selections, f'JPEG mismatch: {jpeg_sel} vs {selections}'


def test_neighbor_spillover_suppressed_while_true_adjacent_double_preserved():
    questions = _compact_questions(6, multi_from=7)
    template = {'paper': 'A3', 'sides': 2, 'layout_version': 3, 'candidate_length': 0, 'statistics_sheet': True, 'questions': questions}
    page = _make_blank_compact_sheet(questions)

    # Normal anchors Q1..Q3
    for q, ans in zip(questions[:3], ['A', 'B', 'C']):
        opts = dict((lbl, (bx, by)) for lbl, bx, by in omr.bubbles(q, q['regions'][0]))
        _fill_option(page, *opts[ans], 40)

    # Q4: Student fills B heavily and overshoots rightward into C's left edge (~5px of C's 12px width)
    opts4 = dict((lbl, (bx, by)) for lbl, bx, by in omr.bubbles(questions[3], questions[3]['regions'][0]))
    bx_b, by_b = opts4['B']
    bx_c, by_c = opts4['C']
    _fill_option(page, bx_b, by_b, 35)
    cx_b, cy_b = round(bx_b * 4), round(by_b * 4)
    cx_c, cy_c = round(bx_c * 4), round(by_c * 4)
    page[cy_b - 3:cy_b + 3, cx_b + 5:cx_c - 1] = 45  # Continuous bleed into C's left edge

    # Q5: Student fills C heavily and overshoots leftward into B's right edge
    opts5 = dict((lbl, (bx, by)) for lbl, bx, by in omr.bubbles(questions[4], questions[4]['regions'][0]))
    bx_b5, by_b5 = opts5['B']
    bx_c5, by_c5 = opts5['C']
    _fill_option(page, bx_c5, by_c5, 35)
    cx_b5, cy_b5 = round(bx_b5 * 4), round(by_b5 * 4)
    cx_c5, cy_c5 = round(bx_c5 * 4), round(by_c5 * 4)
    page[cy_c5 - 3:cy_c5 + 3, cx_b5 + 2:cx_c5 - 5] = 45  # Continuous bleed into B's right edge

    # Q6: Student genuinely double-marks BOTH B and C (both cores filled)
    opts6 = dict((lbl, (bx, by)) for lbl, bx, by in omr.bubbles(questions[5], questions[5]['regions'][0]))
    _fill_option(page, *opts6['B'], 45)
    _fill_option(page, *opts6['C'], 55)

    _, selections = omr.recognize_normalized(page, template, 'front', bitonal=False)
    assert selections['q4'] == ['B'], f"Rightward spillover misread: {selections['q4']}"
    assert selections['q5'] == ['C'], f"Leftward spillover misread: {selections['q5']}"
    assert selections['q6'] == ['B', 'C'], f"True adjacent double-mark lost: {selections['q6']}"


def test_candidate_number_light_fill_and_eraser_rejection():
    questions = _compact_questions(4, multi_from=5)
    template = {'paper': 'A3', 'sides': 2, 'layout_version': 3, 'candidate_length': 8, 'statistics_sheet': False, 'questions': questions}
    page = _make_blank_compact_sheet(questions, candidate_length=8)
    target = '27090427'
    for col, ch in enumerate(target):
        d = int(ch)
        cx, cy = round((18 + col * 6) * 4), round((57 + d * 3.5) * 4)
        page[cy - 3:cy + 3, cx - 4:cx + 4] = 50
    # Add eraser smudge on col 1 digit 4 (the common 7 vs 4 error)
    cx, cy = round((18 + 1 * 6) * 4), round((57 + 4 * 3.5) * 4)
    page[cy - 3:cy + 3, cx - 4:cx + 4] = 148
    # Make col 5 partially filled
    cx, cy = round((18 + 5 * 6) * 4), round((57 + 4 * 3.5) * 4)
    page[cy - 3:cy + 3, cx - 4:cx + 4] = 248  # clear full
    page[cy - 2:cy + 2, cx - 1:cx + 1] = 70   # printed digit
    page[cy - 2:cy + 2, cx - 3:cx + 2] = 55   # partial fill

    cand, _ = omr.recognize_normalized(page, template, 'front', bitonal=False)
    assert cand == target, f'Candidate number mismatch: got {cand}, want {target}'


def test_bracket_right_edge_spillover_and_uniform_same_letter_sheet():
    questions = _compact_questions(10, multi_from=11)
    template = {'paper': 'A3', 'sides': 2, 'layout_version': 3, 'candidate_length': 0, 'statistics_sheet': True, 'questions': questions}

    # 1. Realistic compact print with left-shifted printed letter + right bracket ']' on rightmost column
    #    and over-bright calibration strip (paper=253, strip patch1=195 -> would previously push cal>220).
    page = _make_blank_compact_sheet(questions)
    page[:, :] = 253
    w, _ = omr.dimensions(template)
    for i, val in enumerate((248, 200, 145, 90, 35)):
        page[25:29, round((w - 43 + i * 5) * 4):round((w - 41 + i * 5) * 4)] = val
    for q in questions:
        for _, bx, by in omr.bubbles(q, q['regions'][0]):
            cx, cy = round(bx * 4), round(by * 4)
            # Left-shifted printed letter + rightmost bracket '|'
            page[cy - 2:cy + 3, cx - 4:cx - 2] = 40
            page[cy - 3:cy + 4, cx + 5:cx + 6] = 45

    expected = {f'q{i}': ['C' if i % 2 == 0 else 'A'] for i in range(1, 11)}
    for q in questions:
        opts = dict((lbl, (bx, by)) for lbl, bx, by in omr.bubbles(q, q['regions'][0]))
        _fill_option(page, *opts[expected[q['id']][0]], 38)

    # On Q4 (answer C), bleed heavily from C leftward into B's right edge (cols cx_b+2..cx_b+6)
    opts4 = dict((lbl, (bx, by)) for lbl, bx, by in omr.bubbles(questions[3], questions[3]['regions'][0]))
    cx_b, cy_b = round(opts4['B'][0] * 4), round(opts4['B'][1] * 4)
    page[cy_b - 2:cy_b + 3, cx_b + 2:cx_b + 6] = 50

    _, sel = omr.recognize_normalized(page, template, 'front', bitonal=False)
    for qid, want in expected.items():
        assert sel[qid] == want, f'Bracket spillover {qid}: got {sel[qid]}, want {want}'

    # 2. Extreme uniform-answer sheet (student picked 'C' on EVERY single question) must not break blank template fallback
    uniform_page = _make_blank_compact_sheet(questions)
    for q in questions:
        opts = dict((lbl, (bx, by)) for lbl, bx, by in omr.bubbles(q, q['regions'][0]))
        _fill_option(uniform_page, *opts['C'], 45)
    _, uni_sel = omr.recognize_normalized(uniform_page, template, 'front', bitonal=False)
    for q in questions:
        assert uni_sel[q['id']] == ['C'], f"Uniform-C {q['id']}: got {uni_sel[q['id']]}"

