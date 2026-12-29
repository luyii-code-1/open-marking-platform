import cv2
import numpy as np
import pytest
from scan_core import omr_v4
from server.omr import align, recognize


def _render_v4_sheet(template, side, width):
    page = np.full((1188, width * 4), 255, np.uint8)
    page_num = 1 if side == 'front' else 2
    cols = template['sheet_columns']
    bits = omr_v4.encode_page_bits(template['paper'], template['sides'], page_num, cols, omr_v4.template_fingerprint(template))
    for _id, fx, fy in omr_v4.fiducials_mm(template):
        cv2.rectangle(page, (round((fx - 2.25) * 4), round((fy - 2.25) * 4)),
                      (round((fx + 2.25) * 4), round((fy + 2.25) * 4)), 0, -1)
    for sx, sy, role in omr_v4.top_timing_track_mm(template):
        if role == 'orient_gap':
            continue
        bit = bits[int(role.split('_')[1])] if role.startswith('code_') else 1
        color, thickness = (0, -1) if bit else (195, 1)
        cv2.rectangle(page, (round((sx - 1.8) * 4), round((sy - 1.3) * 4)),
                      (round((sx + 1.8) * 4), round((sy + 1.3) * 4)), color, thickness)
    for bx, by, bi in omr_v4.bottom_code_bar_mm(template):
        bit = 1 if bi is None else bits[bi]
        color, thickness = (0, -1) if bit else (195, 1)
        cv2.rectangle(page, (round((bx - 1.15) * 4), round((by - 1.0) * 4)),
                      (round((bx + 1.15) * 4), round((by + 1.0) * 4)), color, thickness)
    # Match server/paper.py V4 gray strip placement (gray_y = 4.6 mm from bottom).
    y_top, y_bot = round((297 - 4.6 - 1.5) * 4), round((297 - 4.6) * 4)
    for i, gray in enumerate([255, 192, 128, 64, 0]):
        x = (width - 44 + i * 5) * 4
        page[y_top:y_bot, x:x + 16] = gray
    if side == 'front':
        for c, d in enumerate([0, 1, 2]):
            x = (18 + c * 6) * 4
            y = int((57 + d * 3.5) * 4)
            page[y - 4:y + 5, x - 6:x + 7] = 0
    return page


@pytest.mark.parametrize("turns", [0, 1, 2, 3])
@pytest.mark.parametrize("side", ["front", "back"])
@pytest.mark.parametrize("paper,width", [("A4", 210), ("A3", 420)])
def test_scan_direction_and_number(turns, side, paper, width):
    template = {
        'id': f'tpl-orient-{paper.lower()}',
        'revision': 1,
        'layout_version': 4,
        'paper': paper,
        'sides': 2,
        'sheet_columns': 2 if paper == 'A3' else 1,
        'candidate_length': 3,
        'questions': [],
    }
    page = _render_v4_sheet(template, side, width)
    # A print shrunk to fit, placed off-centre and slightly skewed on a flatbed.
    transform = np.float32([[.92, -.009, 51], [.009, .92, 48], [.000002, 0, 1]])
    skewed = cv2.warpPerspective(page, transform, (width * 4, 1188), borderValue=255)
    result, number, _ = recognize(np.ascontiguousarray(np.rot90(skewed, turns)), template, side)
    assert number == ('012' if side == 'front' else None)
    assert result.shape == page.shape
    y_mid_top, y_mid_bot = round((297 - 4.6 - 1.25) * 4), round((297 - 4.6 - 0.25) * 4)
    assert np.median(result[y_mid_top:y_mid_bot, (width - 23) * 4:(width - 21) * 4]) < 60


@pytest.mark.parametrize("damage",["missing","inconsistent","ambiguous"])
def test_registration_rejects_incomplete_or_conflicting_frames(damage):
    page=np.full((1188,840),255,np.uint8)
    marks=[(75,76),(795,83),(785,1126),(65,1119)]
    if damage=="missing":marks.pop()
    elif damage=="inconsistent":marks[-1]=(130,1080)
    else:marks += [(x+8,y+20) for x,y in marks]
    for x,y in marks:cv2.rectangle(page,(x-7,y-7),(x+7,y+7),0,-1)
    with pytest.raises(ValueError,match='四角'):
        align(page,{'paper':'A4'})
