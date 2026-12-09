"""Shared geometry for anonymous optical response cards."""
from string import ascii_uppercase

CAPABILITY = 'statistics-sheet-1'
EXTERNAL_CAPABILITY = 'statistics-external-1'
ENGINE_VERSION = 'omp-statistics-1'
PER_LINE = 13
STEP_X = 13.5
STEP_Y = 7


def enabled(template):
    return bool(template.get('statistics_sheet'))


def uses_candidate_number(template):
    return not enabled(template) and not (template.get('statistics_mode') and template.get('candidate_enabled') is False)


def uses_absence_mark(template):
    return not (enabled(template) or template.get('statistics_mode'))


def bubbles(question, region):
    return [(letter, region['x'] + 9 + i % PER_LINE * STEP_X, region['y'] + 10 + i // PER_LINE * STEP_Y)
            for i, letter in enumerate(ascii_uppercase[:question['options']])]


def layout(questions):
    """Fit one anonymous card on at most two sides of A4."""
    output = []
    page, top = 1, 43
    for question in questions:
        height = 15 + STEP_Y * ((question['options'] - 1) // PER_LINE)
        if top + height > 283:
            page, top = page + 1, 43
        if page > 2:
            raise ValueError('题目超过一张双面 A4 题卡容量，请减少题目或选项')
        output.append({**question, 'regions': [{'page': page, 'x': 14, 'y': top, 'width': 183, 'height': height}]})
        top += height
    return output, page
