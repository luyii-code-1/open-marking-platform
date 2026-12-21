"""Pure-Python/OpenCV unit tests for V4 20-bit optical coding, multi-point RANSAC alignment, and guards."""
import cv2
import numpy as np
import pytest

from scan_core import omr, omr_v4


def _synth_v4(template: dict, page: int, scale: float = 5.0) -> np.ndarray:
    w_mm, h_mm = (420, 297) if template['paper'] == 'A3' else (210, 297)
    img = np.full((int(h_mm * scale), int(w_mm * scale)), 255, dtype=np.uint8)
    sides = template['sides']
    cols = template.get('sheet_columns', 2 if template['paper'] == 'A3' else 1)
    fp = omr_v4.template_fingerprint(template)
    bits = omr_v4.encode_page_bits(template['paper'], sides, page, cols, fp)
    for _id, fx, fy in omr_v4.fiducials_mm(template):
        cv2.rectangle(img, (int((fx - 2.25) * scale), int((fy - 2.25) * scale)), (int((fx + 2.25) * scale), int((fy + 2.25) * scale)), 0, -1)
    for sx, sy, role in omr_v4.top_timing_track_mm(template):
        if role == 'orient_gap':
            continue
        bit = bits[int(role.split('_')[1])] if role.startswith('code_') else 1
        if bit:
            cv2.rectangle(img, (int((sx - 1.8) * scale), int((sy - 1.3) * scale)), (int((sx + 1.8) * scale), int((sy + 1.3) * scale)), 0, -1)
        else:
            cv2.rectangle(img, (int((sx - 1.8) * scale), int((sy - 1.3) * scale)), (int((sx + 1.8) * scale), int((sy + 1.3) * scale)), 195, 1)
    for bx, by, bi in omr_v4.bottom_code_bar_mm(template):
        bit = 1 if bi is None else bits[bi]
        if bit:
            cv2.rectangle(img, (int((bx - 1.15) * scale), int((by - 1.0) * scale)), (int((bx + 1.15) * scale), int((by + 1.0) * scale)), 0, -1)
        else:
            cv2.rectangle(img, (int((bx - 1.15) * scale), int((by - 1.0) * scale)), (int((bx + 1.15) * scale), int((by + 1.0) * scale)), 195, 1)
    return img


def test_v4_20bit_encode_decode_roundtrip():
    for paper, cols in (('A4', 1), ('A3', 2), ('A3', 3)):
        for sides in (1, 2):
            for page in range(1, sides + 1):
                for fp in (0, 42, 173, 255):
                    bits = omr_v4.encode_page_bits(paper, sides, page, cols, fp)
                    assert len(bits) == 20
                    decoded = omr_v4.decode_page_bits(bits)
                    assert decoded == {
                        'version': 4,
                        'paper': paper,
                        'sides': sides,
                        'page': page,
                        'side': 'front' if page == 1 else 'back',
                        'columns': cols,
                        'fingerprint': fp,
                    }
                    # Single-bit flip must fail CRC-4
                    corrupted = list(bits)
                    corrupted[5] ^= 1
                    assert omr_v4.decode_page_bits(corrupted) is None


def test_v4_occlusion_fallback_rotation_and_guards():
    tpl_a4 = {'id': 'tpl-a4-1', 'revision': 3, 'paper': 'A4', 'sides': 2, 'layout_version': 4, 'sheet_columns': 1, 'questions': []}
    tpl_other = {'id': 'tpl-a4-2', 'revision': 1, 'paper': 'A4', 'sides': 2, 'layout_version': 4, 'sheet_columns': 1, 'questions': []}
    tpl_v3 = {'id': 'tpl-v3', 'revision': 1, 'paper': 'A4', 'sides': 2, 'layout_version': 3, 'sheet_columns': 1, 'questions': []}

    img = _synth_v4(tpl_a4, 1, scale=5.0)
    _, osd = omr_v4.normalize_v4_scan(img, tpl_a4, 'front')
    assert osd['fiducials_detected'] == 9
    assert osd['code_bar']['crc_ok'] is True
    assert osd['code_bar']['source'] == 'top'

    # Occlude 4 fiducials + rotate 1.5 deg
    occluded = img.copy()
    for fid, fx, fy in omr_v4.fiducials_mm(tpl_a4):
        if fid in ('M1', 'M2', 'M5', 'M9'):
            cv2.circle(occluded, (int(fx * 5), int(fy * 5)), 30, 240, -1)
    mat = cv2.getRotationMatrix2D((occluded.shape[1] / 2, occluded.shape[0] / 2), 1.5, 1.0)
    occluded = cv2.warpAffine(occluded, mat, (occluded.shape[1], occluded.shape[0]), borderValue=255)
    _, osd2 = omr_v4.normalize_v4_scan(occluded, tpl_a4, 'front')
    assert osd2['fiducials_detected'] == 5
    assert osd2['code_bar']['crc_ok'] is True

    # Top code bar occluded -> fallback to bottom redundant bar
    no_top = img.copy()
    cv2.rectangle(no_top, (int(15 * 5), int(2 * 5)), (int(192 * 5), int(12 * 5)), 255, -1)
    _, osd3 = omr_v4.normalize_v4_scan(no_top, tpl_a4, 'front')
    assert osd3['code_bar']['crc_ok'] is True
    assert osd3['code_bar']['source'] == 'bottom'

    # Upside down 180 deg -> auto-corrected
    _, osd4 = omr_v4.normalize_v4_scan(cv2.rotate(img, cv2.ROTATE_180), tpl_a4, 'front')
    assert osd4['rotated_180'] is True
    assert osd4['code_bar']['crc_ok'] is True

    # A4 printed on A3 landscape -> rejected
    img_a3 = _synth_v4({'id': 'tpl-a3', 'revision': 1, 'paper': 'A3', 'sides': 1, 'layout_version': 4, 'sheet_columns': 2}, 1, scale=4.0)
    with pytest.raises(ValueError, match='A3'):
        omr_v4.normalize_v4_scan(img_a3, tpl_a4, 'front')

    # Back scanned as front -> rejected
    img_back = _synth_v4(tpl_a4, 2, scale=5.0)
    with pytest.raises(ValueError, match='正反面不符'):
        omr_v4.normalize_v4_scan(img_back, tpl_a4, 'front')

    # Wrong template fingerprint -> rejected
    with pytest.raises(ValueError, match='指纹'):
        omr_v4.normalize_v4_scan(img, tpl_other, 'front')

    # Legacy V3 rejected
    with pytest.raises(ValueError, match='V3'):
        omr.normalize_scan(img, tpl_v3, 'front')
