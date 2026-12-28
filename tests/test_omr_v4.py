"""Pure-Python/OpenCV unit tests for V4 20-bit optical coding, multi-point RANSAC alignment, and guards."""
import cv2
import numpy as np
import pytest

from scan_core import compatible_omr, omr, omr_v4
from server import compatible_ai_layout, osd as server_osd, paper as server_paper, paper_ai_layout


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

    # code_bar exposes 20-bit top_bits, bottom_bits, and fused_bits
    assert osd['positioning_mode'] == 'v4'
    assert len(osd['code_bar']['top_bits']) == 20
    assert len(osd['code_bar']['bottom_bits']) == 20
    assert len(osd['code_bar']['fused_bits']) == 20
    assert all(b in (0, 1) for b in osd['code_bar']['fused_bits'])


def _synth_5pt(template: dict, page: int = 1, scale: float = 4.0) -> np.ndarray:
    w_mm, h_mm = (420, 297) if template['paper'] == 'A3' else (210, 297)
    img = np.full((int(h_mm * scale), int(w_mm * scale)), 255, dtype=np.uint8)
    for m in omr_v4.simple_5pt_markers_mm(template, page=page):
        half = float(m.get('size_mm', 4.5)) / 2.0
        cv2.rectangle(
            img,
            (int(round((m['x_mm'] - half) * scale)), int(round((m['y_mm'] - half) * scale))),
            (int(round((m['x_mm'] + half) * scale)), int(round((m['y_mm'] + half) * scale))),
            0,
            -1,
        )
    return img


def test_resolve_fiducial_mode_and_simple_5pt_markers():
    assert omr_v4.resolve_fiducial_mode({'paper': 'A4'}) == 'v4'
    assert omr_v4.resolve_fiducial_mode({'paper': 'A4', 'external_sheet': {'version': 1, 'mode': 'blank', 'pages': {}}}) == 'anchors'
    assert omr_v4.resolve_fiducial_mode({
        'paper': 'A4',
        'external_sheet': {'version': 1, 'mode': 'blank', 'positioning_mode': 'simple_5pt', 'pages': {}},
    }) == 'simple_5pt'
    assert omr_v4.resolve_fiducial_mode({'paper': 'A4', 'fiducial_mode': 'simple_5pt'}) == 'simple_5pt'
    assert omr.resolve_fiducial_mode({'paper': 'A4', 'fiducial_mode': 'simple_5pt'}) == 'simple_5pt'

    defaults = omr_v4.simple_5pt_markers_mm({'paper': 'A4', 'fiducial_mode': 'simple_5pt'})
    assert [m['id'] for m in defaults] == ['TL', 'TR', 'BR', 'BL', 'OR']
    assert defaults[0]['x_mm'] == 7.0 and defaults[0]['y_mm'] == 7.0
    assert defaults[4]['x_mm'] == 203.0 and defaults[4]['y_mm'] == 42.0

    custom = [
        {'id': 'TL', 'x_mm': 12.0, 'y_mm': 10.0, 'role': 'corner', 'size_mm': 5.0},
        {'id': 'TR', 'x_mm': 198.0, 'y_mm': 10.0, 'role': 'corner', 'size_mm': 5.0},
        {'id': 'BR', 'x_mm': 198.0, 'y_mm': 285.0, 'role': 'corner', 'size_mm': 5.0},
        {'id': 'BL', 'x_mm': 12.0, 'y_mm': 285.0, 'role': 'corner', 'size_mm': 5.0},
        {'id': 'OR', 'x_mm': 198.0, 'y_mm': 60.0, 'role': 'orientation', 'size_mm': 5.0},
    ]
    resolved = omr.simple_5pt_markers_mm({
        'paper': 'A4',
        'fiducial_mode': 'simple_5pt',
        'positioning_markers': custom,
    })
    assert resolved == custom


def test_simple_5pt_upright_rotated_occlusion_and_custom_coords():
    tpl = {
        'id': 'tpl-5pt-a4',
        'revision': 1,
        'paper': 'A4',
        'sides': 1,
        'layout_version': 4,
        'fiducial_mode': 'simple_5pt',
        'candidate_length': 2,
        'questions': [],
    }
    img = _synth_5pt(tpl, scale=4.0)
    # Upright
    norm, osd = omr.normalize_5pt_scan(img, tpl, 'front')
    assert norm.shape == (297 * 4, 210 * 4)
    assert osd['positioning_mode'] == 'simple_5pt'
    assert osd['fiducials_detected'] == 5
    assert osd['fiducials_total'] == 5
    assert osd['rotated_180'] is False

    # 180° inverted -> auto-corrected via OR marker
    img_180 = cv2.rotate(img, cv2.ROTATE_180)
    norm_180, osd_180 = omr.normalize_5pt_scan(img_180, tpl, 'front')
    assert norm_180.shape == (297 * 4, 210 * 4)
    assert osd_180['rotated_180'] is True
    assert osd_180['fiducials_detected'] == 5

    # Single corner occluded with white sticker -> parallelogram + OR verification recovers it
    occluded = img.copy()
    cv2.circle(occluded, (int(7 * 4), int(7 * 4)), 24, 255, -1)
    _, osd_occ = omr.normalize_5pt_scan(occluded, tpl, 'front')
    assert osd_occ['fiducials_detected'] == 4
    by_id = {f['id']: f for f in osd_occ['fiducials']}
    assert by_id['TL']['status'] == 'recovered'
    assert by_id['OR']['status'] == 'detected'

    # Multiple corners missing -> clear ValueError
    broken = img.copy()
    cv2.circle(broken, (int(7 * 4), int(7 * 4)), 24, 255, -1)
    cv2.circle(broken, (int(203 * 4), int(7 * 4)), 24, 255, -1)
    with pytest.raises(ValueError, match='角点不完整'):
        omr.normalize_5pt_scan(broken, tpl, 'front')

    # Custom 5pt coordinates
    custom = [
        {'id': 'TL', 'x_mm': 14.0, 'y_mm': 12.0, 'role': 'corner', 'size_mm': 5.0},
        {'id': 'TR', 'x_mm': 195.0, 'y_mm': 12.0, 'role': 'corner', 'size_mm': 5.0},
        {'id': 'BR', 'x_mm': 195.0, 'y_mm': 282.0, 'role': 'corner', 'size_mm': 5.0},
        {'id': 'BL', 'x_mm': 14.0, 'y_mm': 282.0, 'role': 'corner', 'size_mm': 5.0},
        {'id': 'OR', 'x_mm': 195.0, 'y_mm': 65.0, 'role': 'orientation', 'size_mm': 5.0},
    ]
    tpl_custom = {**tpl, 'positioning_markers': custom}
    img_custom = _synth_5pt(tpl_custom, scale=4.0)
    _, osd_custom = omr.normalize_5pt_scan(cv2.rotate(img_custom, cv2.ROTATE_180), tpl_custom, 'front')
    assert osd_custom['rotated_180'] is True
    assert osd_custom['fiducials_detected'] == 5

    # External A3 simple_5pt hybrid recognition (5pt alignment + external free-coordinate OMR)
    cand_cols = [
        [{'x': 40.0 + c * 8.0, 'y': 60.0 + d * 6.0, 'width': 5.0, 'height': 4.0} for d in range(10)]
        for c in range(2)
    ]
    opt_cells = [{'x': 40.0 + i * 10.0, 'y': 140.0, 'width': 6.0, 'height': 4.0} for i in range(4)]
    absent_box = {'x': 120.0, 'y': 60.0, 'width': 6.0, 'height': 4.0}
    tpl_ext_5pt = {
        'id': 'tpl-ext-5pt',
        'revision': 2,
        'paper': 'A3',
        'sides': 1,
        'layout_version': 4,
        'fiducial_mode': 'simple_5pt',
        'candidate_length': 2,
        'external_sheet': {
            'version': 1,
            'mode': 'completed',
            'fiducial_mode': 'simple_5pt',
            'pages': {
                '1': {
                    'anchors': [],
                    'candidate': cand_cols,
                    'absent': absent_box,
                },
            },
        },
        'questions': [
            {
                'id': '11111111-1111-1111-1111-111111111111',
                'number': 1,
                'type': 'single',
                'options': 4,
                'points': 3,
                'external_options': opt_cells,
                'regions': [{'page': 1, 'x': 38.0, 'y': 138.0, 'width': 42.0, 'height': 8.0}],
            },
        ],
    }
    compatible_omr.validate(tpl_ext_5pt)
    ext_img = _synth_5pt(tpl_ext_5pt, scale=4.0)
    # Fill candidate "37" and option "C" and absent box
    for col_i, digit in enumerate((3, 7)):
        box = cand_cols[col_i][digit]
        cv2.rectangle(ext_img, (int(box['x'] * 4), int(box['y'] * 4)), (int((box['x'] + box['width']) * 4), int((box['y'] + box['height']) * 4)), 20, -1)
    opt_c = opt_cells[2]
    cv2.rectangle(ext_img, (int(opt_c['x'] * 4), int(opt_c['y'] * 4)), (int((opt_c['x'] + opt_c['width']) * 4), int((opt_c['y'] + opt_c['height']) * 4)), 20, -1)
    cv2.rectangle(ext_img, (int(absent_box['x'] * 4), int(absent_box['y'] * 4)), (int((absent_box['x'] + absent_box['width']) * 4), int((absent_box['y'] + absent_box['height']) * 4)), 20, -1)

    _, cand, sels, rec_osd = omr.recognize_with_osd(ext_img, tpl_ext_5pt, 'front')
    assert cand == '37'
    assert sels['11111111-1111-1111-1111-111111111111'] == ['C']
    assert rec_osd['positioning_mode'] == 'simple_5pt'
    assert rec_osd['fiducials_detected'] == 5
    assert rec_osd['candidate_osd']['value'] == '37'
    assert rec_osd['absent_osd']['marked'] is True
    assert rec_osd['objective_osd']['11111111-1111-1111-1111-111111111111']['status'] == 'ok'
    assert rec_osd['objective_osd']['11111111-1111-1111-1111-111111111111']['bubbles'][2]['hit'] is True


def test_build_osd_geometry_and_detailed_recognition_osd():
    q_obj = {
        'id': 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        'number': 1,
        'type': 'single',
        'points': 3,
        'options': 4,
        'choice_style': 'compact',
        'regions': [{'page': 1, 'x': 15, 'y': 110, 'width': 60, 'height': 4.4}],
    }
    q_subj = {
        'id': 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
        'number': 16,
        'type': 'subjective',
        'points': 12,
        'regions': [{'page': 1, 'x': 15, 'y': 130, 'width': 180, 'height': 60}],
        'scoring_points': [
            {'id': 'sp-1', 'label': '(1)', 'max_points': 5, 'step': 0.5},
            {'id': 'sp-2', 'label': '(2)', 'max_points': 7, 'step': 0.5},
        ],
    }
    tpl_v4 = {
        'id': 'tpl-osd-v4',
        'revision': 2,
        'paper': 'A4',
        'sides': 2,
        'layout_version': 4,
        'sheet_columns': 1,
        'candidate_length': 4,
        'notice_template': 'standard-v1',
        'notice_layout': 2,
        'questions': [q_obj, q_subj],
    }
    geom = server_osd.build_osd_geometry(tpl_v4)
    assert geom['fiducial_mode'] == 'v4'
    assert geom['width_mm'] == 210.0 and geom['height_mm'] == 297.0
    assert len(geom['fiducials']) == 9
    assert len(geom['top_code_slots']) > 20
    assert len(geom['bottom_code_slots']) == 22
    assert len(geom['gray_strip']) == 5
    assert geom['candidate_grid']['digit_x0_mm'] == 18.0
    assert geom['candidate_grid']['digit_dx_mm'] == 6.0
    assert geom['candidate_grid']['digit_y0_mm'] == 57.0
    assert geom['candidate_grid']['digit_dy_mm'] == 3.5
    assert geom['absent_box']['width_mm'] == 4.0
    assert geom['absent_box']['height_mm'] == 3.0
    assert len(geom['questions'][0]['bubbles']) == 4
    assert geom['questions'][0]['bubbles'][0]['label'] == 'A'
    assert geom['questions'][1]['scoring_points'] == [
        {'id': 'sp-1', 'label': '(1)', 'max_points': 5},
        {'id': 'sp-2', 'label': '(2)', 'max_points': 7},
    ]

    # Synthesize V4 sheet with candidate "2049", Q1='B', absent marked
    img = _synth_v4(tpl_v4, 1, scale=4.0)
    for col, digit in enumerate((2, 0, 4, 9)):
        cx = 18.0 + col * 6.0
        cy = 57.0 + digit * 3.5
        cv2.rectangle(img, (int((cx - 1.3) * 4), int((cy - 0.9) * 4)), (int((cx + 1.3) * 4), int((cy + 0.9) * 4)), 20, -1)
    bx, by = omr.bubbles(q_obj, q_obj['regions'][0])[1][1:]
    cv2.rectangle(img, (int((bx - 1.6) * 4), int((by - 0.9) * 4)), (int((bx + 1.6) * 4), int((by + 0.9) * 4)), 20, -1)
    ax, ay = omr.absent_position(tpl_v4)
    cv2.rectangle(img, (int((ax - 1.5) * 4), int((ay - 1.0) * 4)), (int((ax + 1.5) * 4), int((ay + 1.0) * 4)), 20, -1)

    _, cand, sels, rec_osd = omr.recognize_with_osd(img, tpl_v4, 'front')
    assert cand == '2049'
    assert sels[q_obj['id']] == ['B']
    assert rec_osd['gray_strip_osd']['paper_level'] >= 200.0
    assert rec_osd['candidate_osd']['value'] == '2049'
    assert len(rec_osd['candidate_osd']['columns']) == 4
    assert rec_osd['candidate_osd']['columns'][0]['status'] == 'ok'
    assert rec_osd['absent_osd']['marked'] is True
    q_osd = rec_osd['objective_osd'][q_obj['id']]
    assert q_osd['status'] == 'ok'
    assert q_osd['selected'] == ['B']
    assert q_osd['bubbles'][1]['hit'] is True

    # External anchors geometry strips base64 pattern
    tpl_ext_anchor = {
        'id': 'tpl-ext-a',
        'paper': 'A4',
        'sides': 1,
        'layout_version': 3,
        'candidate_length': 2,
        'external_sheet': {
            'version': 1,
            'mode': 'completed',
            'pages': {
                '1': {
                    'anchors': [{'x': 10.0, 'y': 10.0, 'width': 8.0, 'height': 8.0, 'pattern': 'A' * 172}],
                },
            },
        },
        'questions': [],
    }
    ext_geom = server_osd.build_osd_geometry(tpl_ext_anchor)
    assert ext_geom['fiducial_mode'] == 'anchors'
    assert 'pattern' not in ext_geom['external_sheet']['pages']['1']['anchors'][0]


def test_ai_layouts_and_pdf_5pt_v4_support(tmp_path, monkeypatch):
    # Paper AI spec supports fiducial_mode, positioning_markers, and scoring_points
    spec = paper_ai_layout.validate_paper_spec({
        'paper': 'A4',
        'sides': 1,
        'candidate_length': 10,
        'fiducial_mode': 'simple_5pt',
        'positioning_markers': omr_v4.default_simple_5pt_markers_mm({'paper': 'A4'}),
        'questions': [
            {
                'number': 1,
                'type': 'subjective',
                'points': 10,
                'writing': 'lines',
                'lines': 4,
                'scoring_points': [
                    {'label': '(1)', 'max_points': 4, 'step': 0.5},
                    {'label': '(2)', 'max_points': 6, 'step': 0.5},
                ],
            },
        ],
    })
    assert spec['fiducial_mode'] == 'simple_5pt'
    assert len(spec['questions'][0]['scoring_points']) == 2

    # Compatible AI layout accepts fiducial_mode, positioning_markers, scoring_points
    layout = compatible_ai_layout.validate_page_layout({
        'coord_unit': 'norm1000',
        'fiducial_mode': 'simple_5pt',
        'positioning_markers': omr_v4.default_simple_5pt_markers_mm({'paper': 'A4'}),
        'choices': [],
        'subjective': [
            {
                'number': 16,
                'label': '16',
                'points': 12,
                'regions': [{'x': 50, 'y': 200, 'width': 800, 'height': 300}],
                'scoring_points': [
                    {'label': '步骤1', 'max_points': 5},
                    {'label': '步骤2', 'max_points': 7},
                ],
            },
        ],
    }, 'A4', 1)
    assert layout['fiducial_mode'] == 'simple_5pt'
    assert len(layout['positioning_markers']) == 5
    assert len(layout['subjective'][0]['scoring_points']) == 2

    # PDF smoke test for external blank card in simple_5pt and v4 modes
    blank_path = tmp_path / 'blank.png'
    cv2.imwrite(str(blank_path), np.full((297 * 2, 210 * 2), 255, dtype=np.uint8))
    from server import storage
    monkeypatch.setattr(storage, 'materialize', lambda _rel: blank_path)

    for fid_mode in ('simple_5pt', 'v4', 'anchors'):
        tpl = {
            'id': f'tpl-pdf-{fid_mode}',
            'name': '测试外部卡',
            'revision': 1,
            'paper': 'A4',
            'sides': 1,
            'layout_version': 4 if fid_mode != 'anchors' else 3,
            'fiducial_mode': fid_mode,
            'candidate_enabled': False,
            'statistics_mode': True,
            'background_assets': {'1': 'blank-1'},
            'external_sheet': {
                'version': 1,
                'mode': 'blank',
                'fiducial_mode': fid_mode,
                'pages': {'1': {'anchors': []}},
            },
            'questions': [],
        }
        pdf_bytes = server_paper.pdf(tpl, strict=False, export_stamp='TEST-STAMP')
        assert pdf_bytes.startswith(b'%PDF-')
        assert len(pdf_bytes) > 500
