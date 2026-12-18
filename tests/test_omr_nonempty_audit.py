"""Offline audit must flag wrong nonempty marks without replacing human choices."""
from hashlib import sha256

import cv2
import numpy as np

from tools.omr_nonempty_audit import audit_page, probe_votes


def fixture(tmp_path):
    image = np.full((1188, 1680), 248, np.uint8)
    questions = []
    from scan_core import omr
    for i in range(5):
        q = {'id': str(i), 'number': i+1, 'type': 'single', 'options': 4,
             'choice_style': 'compact', 'regions': [
                 {'page': 1, 'x': 12, 'y': 100+i*4.4, 'width': 45, 'height': 4.4}]}
        for label, x, y in omr.bubbles(q, q['regions'][0]):
            cx, cy = round(x*4), round(y*4)
            cv2.putText(image, label, (cx-2, cy+2), cv2.FONT_HERSHEY_SIMPLEX, .18, 65, 1)
            if label == 'ABCD'[i % 4]:
                image[cy-3:cy+4, cx-5:cx+6] = 65
        questions.append(q)
    template = {'id': 'fixture', 'paper': 'A3', 'candidate_length': 0, 'questions': questions}
    data = cv2.imencode('.jpg', image)[1].tobytes()
    folder = tmp_path/'pages'
    folder.mkdir()
    (folder/'test.jpg').write_bytes(data)
    page = {'id': 'test', 'upload_format': 'jpeg-sheet-1', 'side': 'front',
            'normalized_sha256': sha256(data).hexdigest(),
            'selections': {str(i): ['ABCD'[i % 4]] for i in range(5)}}
    return page, template, data


def test_nonempty_wrong_label_is_flagged_without_image_or_selection_write(tmp_path):
    page, template, data = fixture(tmp_path)
    page['selections']['0'] = ['B']
    result = audit_page(page, template, {}, tmp_path)
    flag = next(x for x in result['flags'] if x['question_id'] == '0')
    assert flag['current'] == ['B'] and flag['alternate'] == ['A']
    assert 'unrestricted_recognition_diff' in flag['reasons']
    assert flag['probe_votes'] == {'A': 7}
    assert page['selections']['0'] == ['B']
    assert (tmp_path/'pages/test.jpg').read_bytes() == data


def test_manual_override_is_reported_separately_and_preserved(tmp_path):
    page, template, _ = fixture(tmp_path)
    owner = {'id': 'submission', 'objective_overrides': {'0': ['C']}}
    result = audit_page(page, template, {'test': [owner]}, tmp_path)
    flag = next(x for x in result['flags'] if x['question_id'] == '0')
    assert flag['stored'] == ['A'] and flag['current'] == ['C']
    assert flag['manual_override'] and 'manual_override' in flag['reasons']
    assert owner['objective_overrides']['0'] == ['C']


def test_hash_mismatch_is_not_treated_as_valid_audit(tmp_path):
    page, template, _ = fixture(tmp_path)
    page['normalized_sha256'] = '0'*64
    result = audit_page(page, template, {}, tmp_path)
    assert 'hash mismatch' in result['error']
    assert not result['items']


def test_blank_letter_free_crops_have_no_forced_winner():
    page = np.full((120, 200), 248, np.uint8)
    votes, _ = probe_votes(page, [('A', 12, 15), ('B', 17, 15), ('C', 22, 15)])
    assert votes == {'?': 7}
