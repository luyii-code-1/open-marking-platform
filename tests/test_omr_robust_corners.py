"""Regression tests for multi-pass corner detection, 3-corner refinement, diagnostics, and color preservation."""
import cv2
import numpy as np

from scan_core import omr


def _make_template(paper='A3'):
    return {
        'id': 'tpl-history',
        'revision': 3,
        'paper': paper,
        'sides': 2,
        'layout_version': 3,
        'questions': [],
    }


def _render_sheet(template, ppm=10, color=False):
    width, height = omr.dimensions(template)
    w, h = int(width * ppm), int(height * ppm)
    if color:
        img = np.full((h, w, 3), 253, dtype=np.uint8)
    else:
        img = np.full((h, w), 253, dtype=np.uint8)
    corners_mm = [(7.0, 7.0), (width - 7.0, 7.0), (width - 7.0, height - 7.0), (7.0, height - 7.0)]
    half = int(round(2.0 * ppm))
    for cx_mm, cy_mm in corners_mm:
        cx, cy = int(round(cx_mm * ppm)), int(round(cy_mm * ppm))
        val = (18, 18, 18) if color else 18
        img[cy - half:cy + half, cx - half:cx + half] = val
    # Draw a red reference mark in the center to check alignment accuracy & color preservation.
    mx, my = int(round((width / 2.0) * ppm)), int(round((height / 2.0) * ppm))
    if color:
        cv2.circle(img, (mx, my), max(3, ppm // 2), (20, 20, 220), -1)  # Red in BGR
    else:
        cv2.circle(img, (mx, my), max(3, ppm // 2), 20, -1)
    return img, corners_mm


def _center_error_mm(aligned, template):
    width, height = omr.dimensions(template)
    expected = np.array([width * 2.0, height * 2.0])  # at 4 px/mm
    gray = omr._ensure_gray(aligned)
    ys, xs = np.where(gray < 180)
    # Focus near center (away from the 4 corners)
    h, w = gray.shape
    mask = (xs > w * 0.35) & (xs < w * 0.65) & (ys > h * 0.35) & (ys < h * 0.65)
    assert np.any(mask), 'Center reference dot missing after alignment'
    actual = np.array([xs[mask].mean(), ys[mask].mean()])
    return float(np.linalg.norm(actual - expected) / 4.0)


def test_clean_sheet_fast_path_unchanged():
    tpl = _make_template('A3')
    img, _ = _render_sheet(tpl, ppm=8, color=False)
    aligned = omr.align(img, tpl)
    assert aligned.shape == (297 * 4, 420 * 4)
    assert _center_error_mm(aligned, tpl) < 0.3


def test_faded_and_pinholed_corner_passes_within_half_mm():
    tpl = _make_template('A3')
    ppm = 8
    img, corners_mm = _render_sheet(tpl, ppm=ppm, color=False)
    # Degrade TL corner to faded gray (128) with internal paper-white pinholes (~60% solidity).
    cx, cy = int(round(corners_mm[0][0] * ppm)), int(round(corners_mm[0][1] * ppm))
    half = int(round(2.0 * ppm))
    patch = np.full((2 * half, 2 * half), 128, dtype=np.uint8)
    rng = np.random.default_rng(42)
    pinholes = rng.random(patch.shape) < 0.38
    patch[pinholes] = 252
    img[cy - half:cy + half, cx - half:cx + half] = patch

    aligned = omr.align(img, tpl)
    assert aligned.shape == (297 * 4, 420 * 4)
    assert _center_error_mm(aligned, tpl) < 0.5


def test_severe_faded_corner_recovered_by_three_corner_refinement():
    tpl = _make_template('A3')
    ppm = 8
    img, corners_mm = _render_sheet(tpl, ppm=ppm, color=False)
    # Make TL very faded (gray ~162, above Pass 2 stage 2 = 155) so 3-corner parallelogram refinement rescues it.
    cx, cy = int(round(corners_mm[0][0] * ppm)), int(round(corners_mm[0][1] * ppm))
    half = int(round(2.0 * ppm))
    img[cy - half:cy + half, cx - half:cx + half] = 162

    aligned = omr.align(img, tpl)
    assert aligned.shape == (297 * 4, 420 * 4)
    assert _center_error_mm(aligned, tpl) < 0.5


def test_slight_outer_edge_shift_passes():
    tpl = _make_template('A3')
    ppm = 8
    width, height = omr.dimensions(tpl)
    img = np.full((int(height * ppm), int(width * ppm)), 253, dtype=np.uint8)
    half = int(round(2.0 * ppm))
    # Shift TL corner so it touches outer paper edge (x=0, y=0) while still a 4x4mm square.
    img[0:2 * half, 0:2 * half] = 25
    # Other 3 corners shifted slightly identically so geometry remains rectangular.
    for cx_mm, cy_mm in [(width - 12.0, 2.0), (width - 12.0, height - 12.0), (2.0, height - 12.0)]:
        cx, cy = int(round(cx_mm * ppm)), int(round(cy_mm * ppm))
        x0, y0 = max(0, cx - half), max(0, cy - half)
        img[y0:y0 + 2 * half, x0:x0 + 2 * half] = 25

    aligned = omr.align(img, tpl)
    assert aligned.shape == (297 * 4, 420 * 4)


def test_truly_missing_corner_is_reliably_rejected_with_diagnostics():
    tpl = _make_template('A3')
    ppm = 8
    img, corners_mm = _render_sheet(tpl, ppm=ppm, color=False)
    # Completely erase TR corner to paper white.
    cx, cy = int(round(corners_mm[1][0] * ppm)), int(round(corners_mm[1][1] * ppm))
    half = int(round(3.0 * ppm))
    img[cy - half:cy + half, cx - half:cx + half] = 253

    try:
        omr.align(img, tpl)
    except ValueError as exc:
        msg = str(exc)
        assert 'TR' in msg
        assert '四角定位标记不完整' in msg
    else:
        raise AssertionError('Expected ValueError for missing corner')


def test_color_preservation_through_decode_and_align():
    tpl = _make_template('A4')
    img_bgr, _ = _render_sheet(tpl, ppm=8, color=True)
    ok, png_bytes = cv2.imencode('.png', img_bgr)
    assert ok
    decoded, _ = omr.decode(png_bytes.tobytes(), template=tpl, keep_color=True)
    assert decoded.ndim == 3 and decoded.shape[2] == 3
    aligned = omr.align(decoded, tpl)
    assert aligned.ndim == 3 and aligned.shape == (297 * 4, 210 * 4, 3)
    # Center red mark should still be clearly red (peak R - B > 150, mean R - B > 35) after anti-aliased warp.
    cy, cx = (297 * 4) // 2, (210 * 4) // 2
    center_patch = aligned[cy - 3:cy + 4, cx - 3:cx + 4]
    rb_diff = center_patch[:, :, 2].astype(np.int16) - center_patch[:, :, 0].astype(np.int16)
    assert float(rb_diff.max()) > 150.0 and float(rb_diff.mean()) > 35.0
    # OMR recognition helpers accept 3-channel color seamlessly.
    assert omr.absent_mark(aligned, 'front', tpl) is False
    cand, sels = omr.recognize_normalized(aligned, tpl, 'front')
    assert sels == {}


def test_16bit_grayscale_png_decode_align_and_jpeg():
    """16-bit grayscale A3 PNG decodes to 8-bit for OMR & JPEG without altering original file bytes."""
    from scanner_engine import main as worker_main

    tpl = _make_template('A3')
    base8, _ = _render_sheet(tpl, ppm=6, color=False)
    img16 = base8.astype(np.uint16) * 257
    ok, encoded = cv2.imencode('.png', img16)
    assert ok
    raw_bytes = encoded.tobytes()

    # Original PNG remains true 16-bit on disk / bytes.
    verify_raw = cv2.imdecode(np.frombuffer(raw_bytes, np.uint8), cv2.IMREAD_UNCHANGED)
    assert verify_raw.dtype == np.uint16

    decoded, _ = omr.decode(raw_bytes, keep_color=True)
    assert decoded.dtype == np.uint8 and decoded.ndim == 2
    aligned = omr.align(decoded, tpl)
    assert aligned.dtype == np.uint8 and aligned.shape == (297 * 4, 420 * 4)
    assert _center_error_mm(aligned, tpl) < 0.5
    jpg = worker_main._jpeg(aligned, 90)
    assert len(jpg) > 1000 and jpg[:2] == b'\xff\xd8'


def test_16bit_color_png_decode_align_and_jpeg():
    """16-bit color A3 PNG preserves RGB color as 8-bit uint8, aligns accurately, and encodes JPEG cleanly."""
    from scanner_engine import main as worker_main

    tpl = _make_template('A3')
    color8, _ = _render_sheet(tpl, ppm=10, color=True)
    color16 = color8.astype(np.uint16) * 257
    ok, encoded = cv2.imencode('.png', color16)
    assert ok
    raw_bytes = encoded.tobytes()

    verify_raw = cv2.imdecode(np.frombuffer(raw_bytes, np.uint8), cv2.IMREAD_UNCHANGED)
    assert verify_raw.dtype == np.uint16 and verify_raw.ndim == 3

    decoded, _ = omr.decode(raw_bytes, keep_color=True)
    assert decoded.dtype == np.uint8 and decoded.ndim == 3 and decoded.shape[2] == 3
    aligned = omr.align(decoded, tpl)
    assert aligned.dtype == np.uint8 and aligned.shape == (297 * 4, 420 * 4, 3)
    assert _center_error_mm(aligned, tpl) < 0.5
    cy, cx = (297 * 4) // 2, (420 * 4) // 2
    patch = aligned[cy - 3:cy + 4, cx - 3:cx + 4]
    rb_diff = patch[:, :, 2].astype(np.int16) - patch[:, :, 0].astype(np.int16)
    assert float(rb_diff.max()) > 150.0 and float(rb_diff.mean()) > 35.0
    jpg = worker_main._jpeg(aligned, 90)
    assert len(jpg) > 1000 and jpg[:2] == b'\xff\xd8'


def test_16bit_direct_ndarray_align():
    """Direct uint16 grayscale and color ndarrays passed to omr.align also normalize cleanly to uint8."""
    tpl = _make_template('A3')
    base8, _ = _render_sheet(tpl, ppm=6, color=False)
    aligned_g = omr.align(base8.astype(np.uint16) * 257, tpl)
    assert aligned_g.dtype == np.uint8 and _center_error_mm(aligned_g, tpl) < 0.5
    color8, _ = _render_sheet(tpl, ppm=6, color=True)
    aligned_c = omr.align(color8.astype(np.uint16) * 257, tpl)
    assert aligned_c.dtype == np.uint8 and aligned_c.ndim == 3 and _center_error_mm(aligned_c, tpl) < 0.5
