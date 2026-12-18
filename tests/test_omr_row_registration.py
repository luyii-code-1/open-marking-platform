"""Printed row pitch may differ from the historical saved template."""
import cv2
import numpy as np
import pytest

from scan_core import omr


def sheet(shift, *, marked=True, style='compact'):
    questions = [
        {'id': str(i), 'number': i + 1, 'type': 'single', 'options': 4,
         'choice_style': style,
         'regions': [{'page': 1, 'x': 12, 'y': 100 + i * 4.4, 'width': 45, 'height': 4.4}]}
        for i in range(5)
    ]
    image = np.full((1188, 1680), 255, np.uint8)
    for i, question in enumerate(questions):
        for label, x, y in omr.bubbles(question, question['regions'][0]):
            cx, cy = round(x * 4), round(y * 4) + round(shift * i / 4)
            for direction in (-1, 1):
                edge = cx + direction * 8
                cv2.line(image, (edge, cy - 4), (edge, cy + 4), 50, 1)
                cv2.line(image, (edge, cy - 4), (edge - direction * 2, cy - 4), 50, 1)
                cv2.line(image, (edge, cy + 4), (edge - direction * 2, cy + 4), 50, 1)
            cv2.putText(image, label, (cx - 2, cy + 2), cv2.FONT_HERSHEY_SIMPLEX, .18, 65, 1)
            if marked and label == 'ABCD'[i % 4]:
                image[cy - 3:cy + 4, cx - 5:cx + 6] = 70
    return image, {'paper': 'A3', 'candidate_length': 0, 'questions': questions}


@pytest.mark.parametrize('shift', [-6, 0, 6])
@pytest.mark.parametrize('marked', [False, True])
def test_drifted_rows_use_brackets_and_keep_blank_rows_blank(shift, marked):
    image, template = sheet(shift, marked=marked)
    _, selections = omr.recognize_normalized(image, template, 'front')
    assert selections == {str(i): ['ABCD'[i % 4]] if marked else [] for i in range(5)}


def test_no_brackets_or_other_styles_keep_original_coordinates():
    image, template = sheet(0)
    question = template['questions'][0]
    region = question['regions'][0]
    blank = np.full_like(image, 255)
    assert omr._registered_choice_bubbles(blank, question, region) == omr.bubbles(question, region)
    question = {**question, 'choice_style': 'bracket'}
    assert omr._registered_choice_bubbles(image, question, region) == omr.bubbles(question, region)


def test_filled_neighbour_row_does_not_pull_blank_row():
    image, template = sheet(6, marked=False)
    question = template['questions'][2]
    for _, x, y in omr.bubbles(question, question['regions'][0]):
        cx, cy = round(x * 4), round(y * 4) + 3
        image[cy - 3:cy + 4, cx - 5:cx + 6] = 20
    _, selections = omr.recognize_normalized(image, template, 'front')
    assert selections['1'] == []
    assert selections['3'] == []
    registered = omr._registered_choice_bubbles(image, question, question['regions'][0])
    assert registered[0][2] == omr.bubbles(question, question['regions'][0])[0][2] + .75
