"""V4 high-tolerance OMR fiducials, 20-bit optical page/side/paper/template coding,
RANSAC multi-point alignment, misprint/side/template guards, and OSD diagnostics."""
import hashlib
import math
import cv2
import numpy as np
from .geometry import dimensions, panels

V4_LAYOUT_VERSION = 4
V4_ENGINE_VERSION = 'omp-omr-4'
FIDUCIAL_MODES = ('v4', 'simple_5pt', 'anchors')
SIMPLE_5PT_IDS = ('TL', 'TR', 'BR', 'BL', 'OR')
DEFAULT_MARKER_SIZE_MM = 4.5


def is_v4(template: dict | None) -> bool:
    return bool(template and int(template.get('layout_version', 2) or 2) >= V4_LAYOUT_VERSION)


def resolve_fiducial_mode(template: dict | None) -> str:
    """Resolve positioning mode from card metadata: 'v4' | 'simple_5pt' | 'anchors'."""
    if not isinstance(template, dict):
        return 'v4'
    external = template.get('external_sheet') if isinstance(template.get('external_sheet'), dict) else None
    candidates = [template.get('fiducial_mode')]
    if external is not None:
        candidates.extend([external.get('fiducial_mode'), external.get('positioning_mode')])
    for raw in candidates:
        if isinstance(raw, str):
            val = raw.strip().lower()
            if val in FIDUCIAL_MODES:
                return val
    if external is not None:
        return 'anchors'
    return 'v4'


def default_simple_5pt_markers_mm(template: dict | None) -> list[dict]:
    """Default 5-point positioning layout: 4 corners + 1 asymmetric right-upper orientation square."""
    w, h = dimensions(template or {'paper': 'A4'})
    return [
        {'id': 'TL', 'x_mm': 7.0, 'y_mm': 7.0, 'role': 'corner', 'size_mm': DEFAULT_MARKER_SIZE_MM},
        {'id': 'TR', 'x_mm': round(w - 7.0, 2), 'y_mm': 7.0, 'role': 'corner', 'size_mm': DEFAULT_MARKER_SIZE_MM},
        {'id': 'BR', 'x_mm': round(w - 7.0, 2), 'y_mm': round(h - 7.0, 2), 'role': 'corner', 'size_mm': DEFAULT_MARKER_SIZE_MM},
        {'id': 'BL', 'x_mm': 7.0, 'y_mm': round(h - 7.0, 2), 'role': 'corner', 'size_mm': DEFAULT_MARKER_SIZE_MM},
        {'id': 'OR', 'x_mm': round(w - 7.0, 2), 'y_mm': 42.0, 'role': 'orientation', 'size_mm': DEFAULT_MARKER_SIZE_MM},
    ]


def normalize_positioning_markers(raw_markers, width_mm: float, height_mm: float) -> list[dict] | None:
    """Validate and normalize a 5-point marker list in millimetres, ordered TL, TR, BR, BL, OR."""
    if not isinstance(raw_markers, list) or len(raw_markers) != 5:
        return None
    by_id: dict[str, dict] = {}
    for item in raw_markers:
        if not isinstance(item, dict):
            return None
        mid = str(item.get('id') or '').strip().upper()
        if mid not in SIMPLE_5PT_IDS or mid in by_id:
            return None
        x_val = item.get('x_mm')
        y_val = item.get('y_mm')
        if type(x_val) not in (int, float) or type(y_val) not in (int, float):
            return None
        x_mm, y_mm = float(x_val), float(y_val)
        if not (math.isfinite(x_mm) and math.isfinite(y_mm)):
            return None
        if not (0.5 <= x_mm <= width_mm - 0.5 and 0.5 <= y_mm <= height_mm - 0.5):
            return None
        size_raw = item.get('size_mm', DEFAULT_MARKER_SIZE_MM)
        if type(size_raw) not in (int, float) or not math.isfinite(float(size_raw)):
            size_mm = DEFAULT_MARKER_SIZE_MM
        else:
            size_mm = float(size_raw)
            if not (2.0 <= size_mm <= 12.0):
                return None
        role = 'orientation' if mid == 'OR' else 'corner'
        by_id[mid] = {
            'id': mid,
            'x_mm': round(x_mm, 2),
            'y_mm': round(y_mm, 2),
            'role': role,
            'size_mm': round(size_mm, 2),
        }
    if len(by_id) != 5:
        return None
    return [by_id[mid] for mid in SIMPLE_5PT_IDS]


def simple_5pt_markers_mm(template: dict | None, page: int = 1) -> list[dict]:
    """Return 5-point positioning markers in mm for the given page, falling back to the standard default."""
    tpl = template if isinstance(template, dict) else {'paper': 'A4'}
    w, h = dimensions(tpl)
    external = tpl.get('external_sheet') if isinstance(tpl.get('external_sheet'), dict) else None
    sources = []
    if external is not None:
        pages = external.get('pages') if isinstance(external.get('pages'), dict) else None
        page_def = pages.get(str(page)) if pages and isinstance(pages.get(str(page)), dict) else None
        if page_def is not None:
            sources.append(page_def.get('positioning_markers'))
        sources.append(external.get('positioning_markers'))
    sources.append(tpl.get('positioning_markers'))
    for raw in sources:
        normalized = normalize_positioning_markers(raw, w, h)
        if normalized is not None:
            return normalized
    return default_simple_5pt_markers_mm(tpl)


def draw_simple_5pt_marks(canvas, template: dict, page: int = 1):
    """Draw 5 solid positioning squares (default 4.5x4.5mm) at metadata coordinates."""
    from reportlab.lib.units import mm

    _, h = dimensions(template)
    canvas.saveState()
    canvas.setFillGray(0)
    canvas.setStrokeGray(0)
    for marker in simple_5pt_markers_mm(template, page):
        size = float(marker.get('size_mm', DEFAULT_MARKER_SIZE_MM))
        half = size / 2.0
        canvas.rect(
            (marker['x_mm'] - half) * mm,
            (h - marker['y_mm'] - half) * mm,
            size * mm,
            size * mm,
            fill=1,
            stroke=0,
        )
    canvas.restoreState()


def template_fingerprint(template: dict | None) -> int:
    """Deterministic 8-bit fingerprint from template id and revision to catch wrong-card / stale-print scans."""
    if not template:
        return 0
    tid = str(template.get('id') or '').strip()
    rev = str(template.get('revision', 0))
    digest = hashlib.sha256(f'{tid}:{rev}'.encode('utf-8')).digest()
    return int(digest[0])


def crc4(bits: list[int]) -> list[int]:
    """4-bit CRC with polynomial x^4 + x + 1 (0x13) over arbitrary payload length."""
    reg = 0
    for b in bits:
        reg = ((reg << 1) | (b & 1)) & 0x1F
        if reg & 0x10:
            reg ^= 0x13
    for _ in range(4):
        reg = (reg << 1) & 0x1F
        if reg & 0x10:
            reg ^= 0x13
    return [(reg >> (3 - i)) & 1 for i in range(4)]


def encode_page_bits(paper: str, sides: int, page: int, columns: int, fingerprint: int = 0) -> list[int]:
    """Encode 20 bits:
    - [0..1]   2b version (01 = V4)
    - [2]      1b paper (0=A4, 1=A3)
    - [3]      1b duplex (0=1side, 1=2sides)
    - [4..5]   2b page index (0..3 -> page 1..4)
    - [6..7]   2b columns (1..3)
    - [8..15]  8b template+revision fingerprint
    - [16..19] 4b CRC-4 over bits[0..15]
    """
    p_bit = 1 if paper == 'A3' else 0
    d_bit = 1 if int(sides or 1) >= 2 else 0
    pg = max(0, min(3, int(page or 1) - 1))
    cols = max(1, min(3, int(columns or 1)))
    fp = int(fingerprint or 0) & 0xFF
    payload = [
        0, 1,
        p_bit,
        d_bit,
        (pg >> 1) & 1, pg & 1,
        (cols >> 1) & 1, cols & 1,
        *((fp >> (7 - i)) & 1 for i in range(8)),
    ]
    return payload + crc4(payload)


def decode_page_bits(bits20: list[int]) -> dict | None:
    if len(bits20) != 20 or any(b not in (0, 1) for b in bits20):
        return None
    payload = bits20[:16]
    if crc4(payload) != bits20[16:]:
        return None
    version = (payload[0] << 1) | payload[1]
    if version != 1:
        return None
    paper = 'A3' if payload[2] == 1 else 'A4'
    sides = 2 if payload[3] == 1 else 1
    page = ((payload[4] << 1) | payload[5]) + 1
    columns = (payload[6] << 1) | payload[7]
    if columns not in (1, 2, 3):
        return None
    fp = 0
    for b in payload[8:16]:
        fp = (fp << 1) | b
    return {
        'version': V4_LAYOUT_VERSION,
        'paper': paper,
        'sides': sides,
        'page': page,
        'side': 'front' if page == 1 else 'back',
        'columns': columns,
        'fingerprint': fp,
    }


def fiducials_mm(template: dict) -> list[tuple[str, float, float]]:
    """Return primary (id, x_mm, y_mm) fiducial centers from top-left origin."""
    w, h = dimensions(template)
    y_top = 7.0
    y_bot = h - 5.5
    if w >= 350:  # A3 (420 x 297)
        return [
            ('M1', 7.0, y_top), ('M2', w / 2.0, y_top), ('M3', w - 7.0, y_top),
            ('M4', 7.0, 102.0), ('M5', w - 7.0, 102.0),
            ('M6', 7.0, 196.0), ('M7', w - 7.0, 196.0),
            ('M8', 7.0, y_bot), ('M9', 145.0, y_bot), ('M10', w / 2.0, y_bot), ('M11', 275.0, y_bot), ('M12', w - 7.0, y_bot),
        ]
    # A4 (210 x 297)
    return [
        ('M1', 7.0, y_top), ('M2', w - 7.0, y_top),
        ('M3', 7.0, 102.0), ('M4', w - 7.0, 102.0),
        ('M5', 7.0, 196.0), ('M6', w - 7.0, 196.0),
        ('M7', 7.0, y_bot), ('M8', w / 2.0, y_bot), ('M9', w - 7.0, y_bot),
    ]


def top_timing_track_mm(template: dict) -> list[tuple[float, float, str]]:
    """Return (x_mm, y_mm, role) along top margin (y=7.0mm).
    Role: 'code_0'..'code_19', 'orient_gap' (asymmetric empty slot), or 'sync'.
    """
    w, _ = dimensions(template)
    y = 7.0
    pitch = 6.2
    x = 17.5
    slots = []
    while x <= w - 17.5:
        if w >= 350 and abs(x - w / 2.0) < 7.0:
            x += pitch
            continue
        slots.append(x)
        x += pitch
    out = []
    for i, sx in enumerate(slots):
        if 1 <= i <= 20:
            out.append((sx, y, f'code_{i - 1}'))
        elif i == len(slots) - 2:
            out.append((sx, y, 'orient_gap'))
        else:
            out.append((sx, y, 'sync'))
    return out


def bottom_code_bar_mm(template: dict) -> list[tuple[float, float, int | None]]:
    """Return (x_mm, y_mm, bit_index_or_None) for redundant 20-bit bottom code bar (None = start/end sync '1')."""
    _, h = dimensions(template)
    y = h - 5.5
    x0 = 16.5
    pitch = 3.55
    out: list[tuple[float, float, int | None]] = [(x0, y, None)]
    for i in range(20):
        out.append((x0 + (i + 1) * pitch, y, i))
    out.append((x0 + 21 * pitch, y, None))
    return out


def draw_v4_omr_marks(canvas, template: dict, page: int):
    """Draw V4 multi-point fiducials, top 20-bit timing/optical-code track, and bottom redundant 20-bit code bar."""
    from reportlab.lib.units import mm

    w, h = dimensions(template)
    sides = max(1, int(template.get('sides', 1) or 1))
    cols = panels(template)
    fp = template_fingerprint(template)
    bits = encode_page_bits(template.get('paper', 'A4'), sides, page, cols, fp)

    canvas.saveState()
    canvas.setFillGray(0)
    canvas.setStrokeGray(0)

    # 1. Primary corner & side fiducials (4.5 x 4.5 mm)
    for _mid, fx, fy in fiducials_mm(template):
        canvas.rect((fx - 2.25) * mm, (h - fy - 2.25) * mm, 4.5 * mm, 4.5 * mm, fill=1, stroke=0)

    # 2. Top alliance-style full-width timing track + embedded 20-bit optical page code
    canvas.setLineWidth(0.18 * mm)
    for sx, sy, role in top_timing_track_mm(template):
        if role == 'orient_gap':
            continue
        if role.startswith('code_'):
            bit = bits[int(role.split('_')[1])]
            if bit:
                canvas.setFillGray(0)
                canvas.rect((sx - 1.8) * mm, (h - sy - 1.3) * mm, 3.6 * mm, 2.6 * mm, fill=1, stroke=0)
            else:
                canvas.setStrokeGray(0.72)
                canvas.rect((sx - 1.8) * mm, (h - sy - 1.3) * mm, 3.6 * mm, 2.6 * mm, fill=0, stroke=1)
        else:
            canvas.setFillGray(0)
            canvas.rect((sx - 1.8) * mm, (h - sy - 1.3) * mm, 3.6 * mm, 2.6 * mm, fill=1, stroke=0)

    # 3. Bottom redundant 20-bit optical code bar
    for bx, by, bit_idx in bottom_code_bar_mm(template):
        bit = 1 if bit_idx is None else bits[bit_idx]
        if bit:
            canvas.setFillGray(0)
            canvas.rect((bx - 1.15) * mm, (h - by - 1.0) * mm, 2.3 * mm, 2.0 * mm, fill=1, stroke=0)
        else:
            canvas.setStrokeGray(0.72)
            canvas.rect((bx - 1.15) * mm, (h - by - 1.0) * mm, 2.3 * mm, 2.0 * mm, fill=0, stroke=1)

    canvas.restoreState()


def _to_gray(image: np.ndarray) -> np.ndarray:
    if image.ndim == 3:
        if image.shape[2] == 4:
            return cv2.cvtColor(image, cv2.COLOR_BGRA2GRAY)
        return cv2.cvtColor(image[:, :, :3], cv2.COLOR_BGR2GRAY)
    return image


def _extract_fiducial_blobs(gray: np.ndarray, width_mm: float, height_mm: float, *, relaxed: bool = False) -> list[tuple[float, float]]:
    """Extract candidate dark square fiducial centers (x_px, y_px) across the whole page."""
    ih, iw = gray.shape[:2]
    px_x = iw / float(width_mm)
    px_y = ih / float(height_mm)
    expected_w = 4.5 * px_x
    expected_h = 4.5 * px_y
    expected_area = expected_w * expected_h

    # Local adaptive threshold handles uneven scanner illumination and shadows
    block = max(15, int(round(min(expected_w, expected_h) * 3.0)) | 1)
    blurred = cv2.GaussianBlur(gray, (3, 3), 0)
    mask = cv2.adaptiveThreshold(
        blurred, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY_INV, block, 12 if relaxed else 18
    )
    # Also combine with global dark threshold for crisp clean scans
    p85 = float(np.percentile(gray, 85)) if gray.size else 255.0
    dark_thresh = max(60, min(210 if relaxed else 175, int(p85 * (0.74 if relaxed else 0.62))))
    mask = cv2.bitwise_and(mask, (gray < dark_thresh).astype(np.uint8) * 255)

    n_labels, _labels, stats, centroids = cv2.connectedComponentsWithStats(mask, connectivity=8)
    candidates: list[tuple[float, float]] = []
    min_area = expected_area * (0.24 if relaxed else 0.35)
    max_area = expected_area * (3.0 if relaxed else 2.6)
    min_aspect = 0.48 if relaxed else 0.60
    max_aspect = 1.95 if relaxed else 1.65
    min_fill = 0.48 if relaxed else 0.62
    min_side = 0.50 if relaxed else 0.62
    max_side = 1.85 if relaxed else 1.65
    for i in range(1, n_labels):
        area = float(stats[i, cv2.CC_STAT_AREA])
        if area < min_area or area > max_area:
            continue
        bw = float(stats[i, cv2.CC_STAT_WIDTH])
        bh = float(stats[i, cv2.CC_STAT_HEIGHT])
        if bw <= 0 or bh <= 0:
            continue
        aspect = bw / bh
        if aspect < min_aspect or aspect > max_aspect:
            continue
        fill_ratio = area / (bw * bh)
        if fill_ratio < min_fill:
            continue
        # Size close to 4.5x4.5mm (exclude smaller 3.6x2.6 timing blocks via aspect/size check)
        if bw < expected_w * min_side or bh < expected_h * min_side:
            continue
        if bw > expected_w * max_side or bh > expected_h * max_side:
            continue
        cx, cy = float(centroids[i, 0]), float(centroids[i, 1])
        # Keep only blobs near page margins (where fiducials live)
        mx = cx / px_x
        my = cy / px_y
        if mx < 22.0 or mx > width_mm - 22.0 or my < 20.0 or my > height_mm - 20.0:
            candidates.append((cx, cy))
    return candidates


def _match_fiducials_ransac(
    blobs: list[tuple[float, float]],
    expected_fids: list[tuple[str, float, float]],
    width_mm: float,
    height_mm: float,
    iw: int,
    ih: int,
):
    """Match detected blobs to expected V4 fiducials and solve robust homography with RANSAC."""
    px_x = iw / float(width_mm)
    px_y = ih / float(height_mm)
    tol_x = 18.0 * px_x
    tol_y = 18.0 * px_y

    src_pts = []
    dst_pts = []
    matched_ids = []
    for fid_id, fx, fy in expected_fids:
        ex, ey = fx * px_x, fy * px_y
        best = None
        best_dist = float('inf')
        for bx, by in blobs:
            if abs(bx - ex) <= tol_x and abs(by - ey) <= tol_y:
                d = math.hypot((bx - ex) / px_x, (by - ey) / px_y)
                if d < best_dist:
                    best_dist = d
                    best = (bx, by)
        if best is not None:
            src_pts.append(best)
            dst_pts.append((fx * 4.0, fy * 4.0))
            matched_ids.append(fid_id)

    if len(src_pts) < 4:
        return None, {}

    src_arr = np.array(src_pts, dtype=np.float32)
    dst_arr = np.array(dst_pts, dtype=np.float32)
    # Check non-collinearity: require bounding box span on both axes
    if (np.ptp(dst_arr[:, 0]) < 80.0 * 4.0) or (np.ptp(dst_arr[:, 1]) < 60.0 * 4.0):
        return None, {}

    H, inliers = cv2.findHomography(src_arr, dst_arr, cv2.RANSAC, ransacReprojThreshold=6.0)
    if H is None or not np.isfinite(H).all():
        return None, {}

    inlier_mask = inliers.ravel().astype(bool) if inliers is not None else np.ones(len(src_pts), dtype=bool)
    inlier_count = int(inlier_mask.sum())
    if inlier_count < 4:
        return None, {}

    # Refit cleanly on all inliers for sub-pixel accuracy
    in_src = src_arr[inlier_mask]
    in_dst = dst_arr[inlier_mask]
    if (np.ptp(in_dst[:, 0]) < 80.0 * 4.0) or (np.ptp(in_dst[:, 1]) < 60.0 * 4.0):
        return None, {}
    H_ref, _ = cv2.findHomography(in_src, in_dst, 0)
    if H_ref is not None and np.isfinite(H_ref).all():
        H = H_ref

    # Compute per-fiducial status & reprojection error (mm)
    projected = cv2.perspectiveTransform(src_arr.reshape(-1, 1, 2), H).reshape(-1, 2)
    fid_status = {}
    for idx, fid_id in enumerate(matched_ids):
        err_mm = float(np.linalg.norm(projected[idx] - dst_arr[idx]) / 4.0)
        if inlier_mask[idx] and err_mm <= 2.2:
            fid_status[fid_id] = ('detected', round(err_mm, 2))
    if len(fid_status) < 4:
        return None, {}
    return H, fid_status


def _sample_bit(gray_norm: np.ndarray, x_mm: float, y_mm: float, half_w_mm: float, half_h_mm: float) -> tuple[int, float]:
    h, w = gray_norm.shape[:2]
    x1 = max(0, int(round((x_mm - half_w_mm) * 4.0)))
    x2 = min(w, int(round((x_mm + half_w_mm) * 4.0)))
    y1 = max(0, int(round((y_mm - half_h_mm) * 4.0)))
    y2 = min(h, int(round((y_mm + half_h_mm) * 4.0)))
    patch = gray_norm[y1:y2, x1:x2]
    if patch.size == 0:
        return 0, 0.0
    dark_ratio = float(np.mean(patch < 145))
    return (1 if dark_ratio >= 0.38 else 0), round(dark_ratio, 3)


def _sample_bit_series(
    gray_norm: np.ndarray,
    coords: list[tuple[float, float]],
    half_w_mm: float,
    half_h_mm: float,
    dx_mm: float = 0.0,
    dy_mm: float = 0.0,
) -> tuple[list[int], list[float]]:
    h, w = gray_norm.shape[:2]
    bits: list[int] = []
    confs: list[float] = []
    for sx, sy in coords:
        cx, cy = sx + dx_mm, sy + dy_mm
        bit, ratio = _sample_bit(gray_norm, cx, cy, half_w_mm, half_h_mm)
        x1 = max(0, int(round((cx - half_w_mm) * 4.0)))
        x2 = min(w, int(round((cx + half_w_mm) * 4.0)))
        y1 = max(0, int(round((cy - half_h_mm) * 4.0)))
        y2 = min(h, int(round((cy + half_h_mm) * 4.0)))
        patch = gray_norm[y1:y2, x1:x2]
        ratio_conf = ((ratio - 0.38) / 0.62) if ratio >= 0.38 else ((0.38 - ratio) / 0.38)
        gray_margin = abs(float(np.mean(patch)) - 145.0) / 145.0 if patch.size else 0.0
        bits.append(bit)
        confs.append(ratio_conf * min(1.0, gray_margin))
    return bits, confs


def _try_single_bit_repair(bits: list[int], confs: list[float]) -> tuple[list[int], dict] | None:
    """Attempt 1-bit flip repair ordered by lowest sampling confidence (handles small smudges/occlusions)."""
    if len(bits) != 20 or len(confs) != 20:
        return None
    order = sorted(range(20), key=lambda idx: confs[idx])
    for idx in order[:8]:
        trial = list(bits)
        trial[idx] = 1 - trial[idx]
        decoded = decode_page_bits(trial)
        if decoded is not None:
            return trial, decoded
    return None


def _decode_code_bars(gray_norm: np.ndarray, template: dict) -> dict:
    """Decode top/bottom 20-bit optical code bars with dual-bar confidence fusion, 1-bit ECC, and micro-shift."""
    top_coords = [(sx, sy) for sx, sy, role in top_timing_track_mm(template) if role.startswith('code_')]
    bot_coords = [(bx, by) for bx, by, bit_idx in bottom_code_bar_mm(template) if bit_idx is not None]

    # Sample both bars upfront so OSD always exposes lightweight top/bottom/fused 20-bit vectors.
    top_bits, top_confs = _sample_bit_series(gray_norm, top_coords, 1.35, 0.95)
    bot_bits, bot_confs = _sample_bit_series(gray_norm, bot_coords, 0.85, 0.72)
    if len(top_bits) == 20 and len(bot_bits) == 20:
        fused_bits = [top_bits[i] if top_confs[i] >= bot_confs[i] else bot_bits[i] for i in range(20)]
        fused_confs = [max(top_confs[i], bot_confs[i]) for i in range(20)]
    else:
        fused_bits = list(top_bits)
        fused_confs = list(top_confs)

    def _pack(source: str, crc_ok: bool, bits: list[int], decoded: dict | None,
              tb: list[int] = top_bits, bb: list[int] = bot_bits, fb: list[int] = fused_bits) -> dict:
        return {
            'source': source,
            'crc_ok': crc_ok,
            'bits': bits,
            'decoded': decoded,
            'top_bits': tb,
            'bottom_bits': bb,
            'fused_bits': fb,
        }

    # 1. Exact direct decode (top first, then bottom)
    top_decoded = decode_page_bits(top_bits)
    if top_decoded is not None:
        return _pack('top', True, top_bits, top_decoded)

    bot_decoded = decode_page_bits(bot_bits)
    if bot_decoded is not None:
        return _pack('bottom', True, bot_bits, bot_decoded)

    # 2. Per-bit soft-confidence fusion across top + bottom bars (handles disjoint partial occlusion on both bars)
    if len(top_bits) == 20 and len(bot_bits) == 20:
        fused_decoded = decode_page_bits(fused_bits)
        if fused_decoded is not None:
            return _pack('fused', True, fused_bits, fused_decoded)
        repaired_fused = _try_single_bit_repair(fused_bits, fused_confs)
        if repaired_fused is not None:
            return _pack('fused_ecc', True, repaired_fused[0], repaired_fused[1], fb=repaired_fused[0])

    # 3. Single-bit ECC on top or bottom individually
    repaired_top = _try_single_bit_repair(top_bits, top_confs)
    if repaired_top is not None:
        return _pack('top_ecc', True, repaired_top[0], repaired_top[1], tb=repaired_top[0])
    repaired_bot = _try_single_bit_repair(bot_bits, bot_confs)
    if repaired_bot is not None:
        return _pack('bottom_ecc', True, repaired_bot[0], repaired_bot[1], bb=repaired_bot[0])

    # 4. Micro-shift resampling to tolerate slight localized paper stretch/warp
    for dx, dy in ((0.5, 0.0), (-0.5, 0.0), (0.0, 0.45), (0.0, -0.45)):
        tb, tc = _sample_bit_series(gray_norm, top_coords, 1.35, 0.95, dx, dy)
        bb, bc = _sample_bit_series(gray_norm, bot_coords, 0.85, 0.72, dx, dy)
        fb = [tb[i] if tc[i] >= bc[i] else bb[i] for i in range(20)] if len(tb) == 20 and len(bb) == 20 else list(tb)
        td = decode_page_bits(tb)
        if td is not None:
            return _pack('top_shift', True, tb, td, tb=tb, bb=bb, fb=fb)
        bd = decode_page_bits(bb)
        if bd is not None:
            return _pack('bottom_shift', True, bb, bd, tb=tb, bb=bb, fb=fb)
        if len(tb) == 20 and len(bb) == 20:
            fd = decode_page_bits(fb)
            if fd is not None:
                return _pack('fused_shift', True, fb, fd, tb=tb, bb=bb, fb=fb)

    return _pack('none', False, top_bits, None)


def _estimate_skew_deg(H: np.ndarray) -> float:
    try:
        angle = math.degrees(math.atan2(float(H[1, 0]), float(H[0, 0])))
        return round(-angle, 2)
    except Exception:
        return 0.0


def normalize_v4_scan(image: np.ndarray, template: dict, expected_side: str | None = None):
    """Align and validate a V4 answer sheet scan.
    Returns (normalized_image, osd_diagnostics).
    Raises ValueError with specific Chinese guidance for A4/A3 misprints, wrong side, wrong card, or missing fiducials.
    """
    from .omr import _bitonal_image, _to_uint8, _warp_antialiased

    image = _to_uint8(image)
    gray = _to_gray(image)
    ih, iw = gray.shape[:2]
    if ih <= 0 or iw <= 0:
        raise ValueError('图像尺寸无效')

    paper = template.get('paper', 'A4')
    sides = max(1, int(template.get('sides', 1) or 1))
    width_mm, height_mm = dimensions(template)
    aspect = iw / float(ih)

    expected_fids = fiducials_mm(template)
    bitonal = _bitonal_image(gray)
    out_size = (int(width_mm * 4), int(height_mm * 4))

    def _try_align(candidate_img: np.ndarray):
        cand_gray = _to_gray(candidate_img)
        ch, cw = cand_gray.shape[:2]
        blobs = _extract_fiducial_blobs(cand_gray, width_mm, height_mm)
        H, status = _match_fiducials_ransac(blobs, expected_fids, width_mm, height_mm, cw, ch)
        if H is None:
            blobs_rel = _extract_fiducial_blobs(cand_gray, width_mm, height_mm, relaxed=True)
            if len(blobs_rel) > len(blobs):
                blobs = blobs_rel
            H, status = _match_fiducials_ransac(blobs, expected_fids, width_mm, height_mm, cw, ch)
        if H is None:
            return None, None, None, None, len(blobs)
        norm = _warp_antialiased(candidate_img, H, out_size, bitonal=bitonal)
        code = _decode_code_bars(_to_gray(norm), template)
        return norm, code, status, H, len(blobs)

    best_norm = None
    best_code = None
    best_status = None
    best_H = None
    rotated_180 = False
    rotation_deg = 0
    candidate_blobs = 0

    # 1. Physical aspect-ratio guard to catch A4-on-A3 / A3-on-A4 misprints while allowing
    #    90°/270° sideways feeds when CRC-verified V4 optical code confirms matching paper size.
    aspect_mismatch_err = None
    if paper == 'A4' and aspect > 1.12:
        aspect_mismatch_err = (
            '检测到扫描件为横向大尺寸（疑似将 A4 双面错印成 A3 单面或双页拼版），与当前题卡「A4」不符，请检查打印设置后重新打印'
        )
    elif paper == 'A3' and aspect < 0.88:
        aspect_mismatch_err = (
            '检测到扫描件为竖向小尺寸（疑似将 A3 题卡缩印或错印为 A4），与当前题卡「A3」不符，请检查打印设置后重新打印'
        )

    if aspect_mismatch_err is not None:
        for deg, rot_code in ((90, cv2.ROTATE_90_CLOCKWISE), (270, cv2.ROTATE_90_COUNTERCLOCKWISE)):
            norm_r, code_r, status_r, H_r, _ = _try_align(cv2.rotate(image, rot_code))
            if (
                norm_r is not None
                and code_r is not None
                and code_r['crc_ok']
                and code_r['decoded'] is not None
                and code_r['decoded']['paper'] == paper
            ):
                best_norm, best_code, best_status, best_H, rotation_deg = norm_r, code_r, status_r, H_r, deg
                break
        if best_norm is None:
            raise ValueError(aspect_mismatch_err)
    else:
        # 2. Try upright (0 deg) and inverted (180 deg) multi-point RANSAC alignment (with relaxed fallback on partial occlusion)
        norm_0, code_0, status_0, H_0, candidate_blobs = _try_align(image)
        if H_0 is not None:
            best_norm, best_code, best_status, best_H, rotated_180, rotation_deg = norm_0, code_0, status_0, H_0, False, 0

        if best_code is None or not best_code['crc_ok']:
            norm_180, code_180, status_180, H_180, _ = _try_align(cv2.rotate(image, cv2.ROTATE_180))
            if H_180 is not None:
                if code_180['crc_ok'] or best_norm is None or len(status_180) > len(best_status or {}):
                    best_norm, best_code, best_status, best_H, rotated_180, rotation_deg = norm_180, code_180, status_180, H_180, True, 180

    if best_norm is None or best_H is None or best_status is None:
        raise ValueError(
            f'未能识别足够的 V4 定位标记（需至少命中 4 个定位点，当前检出候选 {candidate_blobs} 个）。请确认使用的是新版 V4 题卡且纸张未严重折损'
        )

    # 3. Validate decoded 20-bit optical code (paper, sides, side, template fingerprint)
    decoded = best_code['decoded'] if best_code else None
    expected_fp = template_fingerprint(template)
    if decoded is not None:
        if decoded['paper'] != paper:
            raise ValueError(
                f"检测到答题卡光学码为 {decoded['paper']}，与当前题卡「{paper}」不符，疑似打印纸型错误或拿错试卷"
            )
        if decoded['sides'] != sides:
            got_duplex = '双面' if decoded['sides'] == 2 else '单面'
            exp_duplex = '双面' if sides == 2 else '单面'
            raise ValueError(
                f'检测到答题卡为{got_duplex}版式，与当前「{exp_duplex}」题卡不符，请检查打印或题卡设置'
            )
        if decoded['fingerprint'] != expected_fp:
            raise ValueError(
                '检测到该页属于其他科目题卡或旧版题卡（题卡指纹不匹配），请确认未放错试卷并使用了最新打印版本'
            )
        if expected_side in ('front', 'back') and decoded['side'] != expected_side:
            got_label = '第 1 面（正面）' if decoded['side'] == 'front' else '第 2 面（背面）'
            exp_label = '第 1 面（正面）' if expected_side == 'front' else '第 2 面（背面）'
            raise ValueError(
                f'正反面不符：检测到该页为{got_label}，当前需要{exp_label}，请检查放纸方向或切换扫描面'
            )

    # 4. Build OSD diagnostics payload
    fids_osd = []
    for fid_id, fx, fy in expected_fids:
        is_corner = fx in (7.0, width_mm - 7.0) and fy in (7.0, height_mm - 5.5)
        role = 'corner' if is_corner else 'side'
        if fid_id in best_status:
            st, err = best_status[fid_id]
            fids_osd.append({'id': fid_id, 'x_mm': fx, 'y_mm': fy, 'role': role, 'status': st, 'error_mm': err})
        else:
            fids_osd.append({'id': fid_id, 'x_mm': fx, 'y_mm': fy, 'role': role, 'status': 'recovered', 'error_mm': None})

    osd = {
        'version': V4_LAYOUT_VERSION,
        'positioning_mode': 'v4',
        'paper': paper,
        'sides': sides,
        'expected_side': expected_side,
        'detected_side': decoded['side'] if decoded else expected_side,
        'detected_page': decoded['page'] if decoded else (1 if expected_side == 'front' else 2),
        'rotated_180': rotated_180,
        'skew_deg': _estimate_skew_deg(best_H),
        'fiducials_detected': sum(1 for f in fids_osd if f['status'] == 'detected'),
        'fiducials_total': len(fids_osd),
        'fiducials': fids_osd,
        'code_bar': {
            'source': best_code['source'] if best_code else 'none',
            'crc_ok': bool(best_code and best_code['crc_ok']),
            'decoded': decoded,
            'expected_fingerprint': expected_fp,
            'top_bits': best_code.get('top_bits', []) if best_code else [],
            'bottom_bits': best_code.get('bottom_bits', []) if best_code else [],
            'fused_bits': best_code.get('fused_bits', []) if best_code else [],
        },
    }
    return best_norm, osd
