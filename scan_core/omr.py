"""Shared image recognition used by server recovery and the desktop worker."""
import math
from io import BytesIO
from itertools import product
import cv2
import numpy as np
import zxingcpp
from PIL import Image
from . import compatible_omr, omr_v4, statistics_sheet
from .geometry import dimensions, manual_binding, notice_enabled, notice_geometry, panels

ABSENT_X, ABSENT_Y = 124, 45
ENGINE_VERSION = "omp-omr-3"
MAX_WORKING_PIXELS = 40_000_000
MAX_CAPTURE_PIXELS = 80_000_000

resolve_fiducial_mode = omr_v4.resolve_fiducial_mode
simple_5pt_markers_mm = omr_v4.simple_5pt_markers_mm


def absent_position(template=None):
    if template and manual_binding(template):
        if notice_enabled(template) and template.get('notice_layout',1)==2:
            left,width=notice_geometry(template)
            return left+width*.275,88
        width,_=dimensions(template)
        return min(124, (width-24-(panels(template)-1)*8)/panels(template)-8),45
    return ABSENT_X,ABSENT_Y


def code(template,side):
    return f"OMP1:{template['id']}:{template['revision']}:{side}"


def bubbles(question,region):
    if question.get('choice_style')=='statistics':return statistics_sheet.bubbles(question,region)
    count=int(question.get('options',4))
    if question.get('choice_style')=='compact':return [(chr(65+i),region['x']+9+i*5,region['y']+2.4) for i in range(count)]
    if question.get('choice_style')=='bracket':return [(chr(65+i),region['x']+14+i*9.5,region['y']+3) for i in range(count)]
    spacing=min(12,(region['width']-12)/count)
    return [(chr(65+i),region['x']+12+i*spacing,region['y']+7) for i in range(count)]


def _to_uint8(image):
    """Normalize 16-bit/float decoded scan arrays to 8-bit uint8 for OMR and JPEG export without altering source files."""
    if image is None or image.dtype == np.uint8:
        return image
    if image.dtype == np.uint16:
        return (image >> 8).astype(np.uint8)
    if np.issubdtype(image.dtype, np.floating):
        finite = image[np.isfinite(image)]
        scale = 255.0 if finite.size and float(finite.max()) <= 1.0 else 1.0
        return np.clip(np.rint(np.nan_to_num(image, nan=255.0) * scale), 0, 255).astype(np.uint8)
    return np.clip(image, 0, 255).astype(np.uint8)


def _ensure_gray(image):
    image = _to_uint8(image)
    if image is not None and image.ndim == 3:
        if image.shape[2] == 4:
            return cv2.cvtColor(image, cv2.COLOR_BGRA2GRAY)
        return cv2.cvtColor(image[:, :, :3], cv2.COLOR_BGR2GRAY)
    return image


def _is_color_image(image):
    if image is None or image.ndim != 3 or image.shape[2] < 3:
        return False
    step = max(1, min(image.shape[:2]) // 800)
    sample = image[::step, ::step, :3]
    return bool(
        np.any(np.abs(sample[:, :, 0].astype(np.int16) - sample[:, :, 1].astype(np.int16)) > 3)
        or np.any(np.abs(sample[:, :, 1].astype(np.int16) - sample[:, :, 2].astype(np.int16)) > 3)
    )


def _warp_antialiased(image, transform, dsize, *, bitonal=False):
    """Perspective warp with proportional anti-aliasing pre-blur when downscaling scans."""
    out_w, out_h = int(dsize[0]), int(dsize[1])
    src = image
    if not bitonal and src.shape[1] > 0 and src.shape[0] > 0 and out_w > 0 and out_h > 0:
        scale_ratio = min(src.shape[1] / float(out_w), src.shape[0] / float(out_h))
        if scale_ratio > 1.35:
            sigma = min(1.8, max(0.35, 0.42 * math.sqrt(scale_ratio * scale_ratio - 1.0)))
            src = cv2.GaussianBlur(src, (0, 0), sigmaX=sigma, sigmaY=sigma)
    border = (255, 255, 255) if src.ndim == 3 else 255
    flags = cv2.INTER_NEAREST if bitonal else cv2.INTER_LINEAR
    return cv2.warpPerspective(src, transform, (out_w, out_h), flags=flags, borderValue=border)


def decode(data,template=None,*,keep_color=False):
    # Keep 600 DPI A3 originals intact on disk and cap the recognition buffer.
    # Inspect dimensions before OpenCV can allocate the decoded source.
    try:
        with Image.open(BytesIO(data)) as source:
            pixels = source.width * source.height
    except (OSError, Image.DecompressionBombError) as error:
        raise ValueError('图片无效或尺寸不受支持') from error
    if pixels > MAX_CAPTURE_PIXELS:
        raise ValueError('图片超过8000万像素')
    array=np.frombuffer(data,dtype=np.uint8)
    raw=cv2.imdecode(array,cv2.IMREAD_UNCHANGED if keep_color else cv2.IMREAD_GRAYSCALE)
    if raw is None or (raw.shape[0] * raw.shape[1]) > MAX_CAPTURE_PIXELS:
        raise ValueError('图片无效或尺寸不受支持')
    raw = _to_uint8(raw)
    if keep_color and raw.ndim == 3:
        if raw.shape[2] == 4:
            raw = cv2.cvtColor(raw, cv2.COLOR_BGRA2BGR)
        elif raw.shape[2] > 4:
            raw = raw[:, :, :3]
        if not _is_color_image(raw):
            raw = cv2.cvtColor(raw, cv2.COLOR_BGR2GRAY)
    image = _ensure_gray(raw)
    if image.size > MAX_WORKING_PIXELS:
        scale = math.sqrt(MAX_WORKING_PIXELS / image.size)
        is_bit = _bitonal_image(image)
        interpolation = cv2.INTER_NEAREST if is_bit else cv2.INTER_AREA
        target_size = (int(image.shape[1] * scale), int(image.shape[0] * scale))
        image = cv2.resize(image, target_size, interpolation=interpolation)
        raw = cv2.resize(raw, target_size, interpolation=interpolation) if raw.ndim == 3 else image
    out = raw if keep_color and raw.ndim == 3 else image
    if template and (compatible_omr.profile(template) or resolve_fiducial_mode(template) == 'simple_5pt'):
        if manual_binding(template):
            width, height = dimensions(template)
            if (image.shape[1] > image.shape[0]) != (width > height):
                out = cv2.rotate(out, cv2.ROTATE_90_CLOCKWISE)
        return out, ''
    if template and manual_binding(template):
        width,height=dimensions(template)
        if (image.shape[1]>image.shape[0]) != (width>height):
            out=cv2.rotate(out,cv2.ROTATE_90_CLOCKWISE)
        return out,''
    barcodes=zxingcpp.read_barcodes(image,formats=zxingcpp.BarcodeFormat.QRCode)
    native={b.text:b for b in barcodes if b.text.startswith('OMP1:')}
    if len(native)>1:return out,'OMP1:AMBIGUOUS'
    if native:
        selected=next(iter(native.values()))
        turns=round(selected.orientation/90)
        return (np.ascontiguousarray(np.rot90(out,turns)) if turns else out),selected.text
    detector=cv2.QRCodeDetector();value,points,_=detector.detectAndDecode(image)
    if not value:
        for scale in (.75,1.5):
            scale=min(scale,3500/max(image.shape))
            probe=cv2.resize(image,None,fx=scale,fy=scale,interpolation=cv2.INTER_CUBIC)
            value,points,_=detector.detectAndDecode(probe)
            if value:break
    if value and points is not None:
        direction=points[0][1]-points[0][0]
        turns=round(math.atan2(float(direction[1]),float(direction[0]))/(math.pi/2))
        return (np.ascontiguousarray(np.rot90(out,turns)) if turns else out),value
    if barcodes:
        selected=barcodes[0];turns=round(selected.orientation/90)
        return (np.ascontiguousarray(np.rot90(out,turns)) if turns else out),selected.text
    return out,''


_CORNER_META = (
    ('TL', '左上', False, False),  # inner_right=True, inner_bottom=True
    ('TR', '右上', True, False),   # inner_left=True, inner_bottom=True
    ('BR', '右下', True, True),    # inner_left=True, inner_top=True
    ('BL', '左下', False, True),   # inner_right=True, inner_top=True
)
_MORPH_CLOSE_KERNEL = np.ones((3, 3), np.uint8)


def _extract_corner_candidates_pass1(roi, x, y, pixels_per_mm, size_scale=1.0):
    rh, rw = roi.shape
    _, _, stats, centres = cv2.connectedComponentsWithStats(np.uint8(roi <= 90))
    min_mm = 2.5 * size_scale
    max_mm = 6.5 * size_scale
    candidates = []
    for (left, top, w, h, area), centre in zip(stats[1:], centres[1:]):
        bw, bh = np.array([w, h]) / pixels_per_mm
        if (left > 0 and top > 0 and left + w < rw and top + h < rh and
                min_mm <= bw <= max_mm and min_mm <= bh <= max_mm and .6 <= bw / bh <= 1.6 and area >= .7 * w * h):
            candidates.append((centre + [x, y]) / pixels_per_mm)
    return candidates


def _extract_corner_candidates_pass2(roi, x, y, pixels_per_mm, corner_idx, size_scale=1.0):
    """On-demand robust fallback for faded/pinholed/slightly outer-edge-shifted fiducials."""
    rh, rw = roi.shape
    bg = float(np.percentile(roi, 85)) if roi.size else 255.0
    t1 = min(130, max(105, int(round(bg - 90.0))))
    t2 = min(155, max(120, int(round(bg - 65.0))))
    thresholds = [t1] if t2 <= t1 else [t1, t2]
    _, _, is_right, is_bottom = _CORNER_META[corner_idx]
    min_mm = 2.3 * size_scale
    max_mm = 6.8 * size_scale

    for thr in thresholds:
        mask = np.uint8(roi <= thr)
        closed = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, _MORPH_CLOSE_KERNEL)
        _, _, stats, centres = cv2.connectedComponentsWithStats(closed)
        candidates = []
        for (left, top, w, h, area), centre in zip(stats[1:], centres[1:]):
            # Reject only components touching inner ROI borders; allow slight outer paper-edge shift.
            touches_inner_x = (left == 0) if is_right else (left + w >= rw)
            touches_inner_y = (top == 0) if is_bottom else (top + h >= rh)
            if touches_inner_x or touches_inner_y:
                continue
            bw, bh = np.array([w, h]) / pixels_per_mm
            if not (min_mm <= bw <= max_mm and min_mm <= bh <= max_mm and .55 <= bw / bh <= 1.75):
                continue
            if area < .55 * w * h:
                continue
            patch = roi[top:top + h, left:left + w]
            # Require genuine dark ink contrast against local corner paper white.
            if patch.size == 0 or (bg - float(np.percentile(patch, 25))) < 40.0:
                continue
            candidates.append((centre + [x, y]) / pixels_per_mm)
        if candidates:
            return candidates, bg
    return [], bg


def _match_quad_candidates(corners, width, height, pixels_per_mm, target_corners=None):
    if target_corners is not None:
        exp_tl, exp_tr, exp_br, exp_bl = [np.asarray(p, dtype=np.float64) for p in target_corners]
        exp_w = max(20.0, float(((exp_tr[0] - exp_tl[0]) + (exp_br[0] - exp_bl[0])) / 2.0))
        exp_h = max(20.0, float(((exp_bl[1] - exp_tl[1]) + (exp_br[1] - exp_tr[1])) / 2.0))
    else:
        exp_w = float(width - 14)
        exp_h = float(height - 14)
    best_error = second_error = math.inf
    chosen = None
    for tl, tr, br, bl in product(*corners):
        across = ((tr - tl) + (br - bl)) / 2
        down = ((bl - tl) + (br - tr)) / 2
        sx, sy = across[0] / exp_w, down[1] / exp_h
        if not (.76 < sx < 1.16 and .76 < sy < 1.16 and abs(sx - sy) < .1):
            continue
        if abs(across[1]) > .15 * across[0] or abs(down[0]) > .15 * down[1]:
            continue
        closure = np.linalg.norm(tl + br - tr - bl)
        if closure > min(width, height) * .03:
            continue
        skew = abs(np.dot(across, down)) / (np.linalg.norm(across) * np.linalg.norm(down))
        if skew > .12:
            continue
        pos_penalty = 0.0
        if target_corners is not None:
            pos_penalty = 0.08 * sum(float(np.linalg.norm(pt - exp)) for pt, exp in zip((tl, tr, br, bl), (exp_tl, exp_tr, exp_br, exp_bl)))
        error = closure + min(width, height) * (abs(sx - sy) + skew) + pos_penalty
        if error < best_error:
            chosen = np.float32(np.array([tl, tr, br, bl]) * pixels_per_mm)
            second_error, best_error = best_error, error
        elif error < second_error:
            second_error = error
    return chosen, best_error, second_error


def _refine_missing_fourth_corner(gray, corners, missing_idx, width, height, pixels_per_mm, target_corners=None, size_scale=1.0):
    """When 3 corners have high-confidence matches, predict the 4th by parallelogram and search +/-6mm."""
    ih, iw = gray.shape
    other_indices = [i for i in range(4) if i != missing_idx]
    if any(not corners[i] for i in other_indices):
        return []
    if target_corners is not None:
        exp_tl, exp_tr, exp_br, exp_bl = [np.asarray(p, dtype=np.float64) for p in target_corners]
        exp_w = max(20.0, float(((exp_tr[0] - exp_tl[0]) + (exp_br[0] - exp_bl[0])) / 2.0))
        exp_h = max(20.0, float(((exp_bl[1] - exp_tl[1]) + (exp_br[1] - exp_tr[1])) / 2.0))
    else:
        exp_w = float(width - 14)
        exp_h = float(height - 14)
    win_x = max(8, int(round(6.0 * pixels_per_mm[0])))
    win_y = max(8, int(round(6.0 * pixels_per_mm[1])))
    min_mm = 2.0 * size_scale
    max_mm = 7.2 * size_scale
    found = []
    for triple in product(*(corners[i] for i in other_indices)):
        pts = [None, None, None, None]
        for idx, pt in zip(other_indices, triple):
            pts[idx] = pt
        if missing_idx == 0:
            pred = pts[1] + pts[3] - pts[2]
        elif missing_idx == 1:
            pred = pts[0] + pts[2] - pts[3]
        elif missing_idx == 2:
            pred = pts[1] + pts[3] - pts[0]
        else:
            pred = pts[0] + pts[2] - pts[1]
        pts[missing_idx] = pred
        tl, tr, br, bl = pts
        across = ((tr - tl) + (br - bl)) / 2
        down = ((bl - tl) + (br - tr)) / 2
        sx, sy = across[0] / exp_w, down[1] / exp_h
        if not (.76 < sx < 1.16 and .76 < sy < 1.16 and abs(sx - sy) < .1):
            continue
        if abs(across[1]) > .15 * across[0] or abs(down[0]) > .15 * down[1]:
            continue
        skew = abs(np.dot(across, down)) / (np.linalg.norm(across) * np.linalg.norm(down))
        if skew > .12:
            continue
        px, py = pred * pixels_per_mm
        if not (-2 * pixels_per_mm[0] <= px <= iw + 2 * pixels_per_mm[0] and -2 * pixels_per_mm[1] <= py <= ih + 2 * pixels_per_mm[1]):
            continue
        x0 = max(0, int(round(px)) - win_x)
        x1 = min(iw, int(round(px)) + win_x + 1)
        y0 = max(0, int(round(py)) - win_y)
        y1 = min(ih, int(round(py)) + win_y + 1)
        patch = gray[y0:y1, x0:x1]
        if patch.size < 25:
            continue
        local_bg = float(np.percentile(patch, 85))
        local_p10 = float(np.percentile(patch, 10))
        # Enforce real dark-block contrast so genuinely missing/white/cut corners are reliably rejected.
        if (local_bg - local_p10) < 45.0 or local_p10 > 185.0:
            continue
        thr = min(175, max(110, int(round(local_bg - max(35.0, (local_bg - local_p10) * 0.45)))))
        closed = cv2.morphologyEx(np.uint8(patch <= thr), cv2.MORPH_CLOSE, _MORPH_CLOSE_KERNEL)
        _, _, stats, centres = cv2.connectedComponentsWithStats(closed)
        best_pt = None
        best_dist = math.inf
        for (left, top, w, h, area), centre in zip(stats[1:], centres[1:]):
            bw, bh = np.array([w, h]) / pixels_per_mm
            if not (min_mm <= bw <= max_mm and min_mm <= bh <= max_mm and .50 <= bw / bh <= 1.90):
                continue
            if area < .50 * w * h:
                continue
            sub = patch[top:top + h, left:left + w]
            if sub.size == 0 or (local_bg - float(np.mean(sub))) < 35.0:
                continue
            cand_mm = (centre + [x0, y0]) / pixels_per_mm
            dist = float(np.linalg.norm(cand_mm - pred))
            if dist <= 5.5 and dist < best_dist:
                best_dist = dist
                best_pt = cand_mm
        if best_pt is not None:
            if not any(float(np.linalg.norm(best_pt - prev)) < 1.0 for prev in found):
                found.append(best_pt)
    return found


def align(image,template):
    image = _to_uint8(image)
    gray = _ensure_gray(image)
    bitonal = _bitonal_image(gray)
    width,height=dimensions(template)
    ih,iw=gray.shape
    pixels_per_mm=np.array([iw/width,ih/height])
    rw,rh=np.ceil(np.minimum([width*.16,height*.16],40)*pixels_per_mm).astype(int)
    roi_boxes = ((0,0),(iw-rw,0),(iw-rw,ih-rh),(0,ih-rh))
    corners=[]
    diags=[]
    used_pass2=False
    for idx, (x, y) in enumerate(roi_boxes):
        roi=gray[y:y+rh,x:x+rw]
        p1 = _extract_corner_candidates_pass1(roi, x, y, pixels_per_mm)
        p2 = []
        bg = float(np.percentile(roi, 85)) if roi.size else 255.0
        candidates = p1
        if not candidates:
            used_pass2 = True
            p2, bg = _extract_corner_candidates_pass2(roi, x, y, pixels_per_mm, idx)
            candidates = p2
        diags.append({
            'corner': _CORNER_META[idx][0],
            'label': _CORNER_META[idx][1],
            'min_gray': int(roi.min()) if roi.size else 255,
            'p85': round(bg, 1),
            'pass1': len(p1),
            'pass2': len(p2),
            'candidates': len(candidates),
        })
        if len(candidates) > 8:
            raise ValueError(f'角区方块过多（{_CORNER_META[idx][0]} 候选 {len(candidates)}），请核对原图')
        corners.append(candidates)

    missing_indices = [i for i, c in enumerate(corners) if not c]
    if len(missing_indices) == 1:
        miss_idx = missing_indices[0]
        refined = _refine_missing_fourth_corner(gray, corners, miss_idx, width, height, pixels_per_mm)
        if refined:
            corners[miss_idx] = refined
            diags[miss_idx]['refined'] = len(refined)
            diags[miss_idx]['candidates'] = len(refined)
            missing_indices = []

    if missing_indices:
        detail = '、'.join(f"{diags[i]['corner']}(最小灰度{diags[i]['min_gray']}/候选0)" for i in missing_indices)
        raise ValueError(f'四角定位标记不完整（缺失：{detail}）')

    chosen, best_error, second_error = _match_quad_candidates(corners, width, height, pixels_per_mm)
    # If Pass 1 had noise candidates in one corner that broke quad matching, retry Pass 2 for each corner and re-match.
    if chosen is None and not used_pass2:
        expanded = []
        for idx, (x, y) in enumerate(roi_boxes):
            roi = gray[y:y+rh, x:x+rw]
            p2, _ = _extract_corner_candidates_pass2(roi, x, y, pixels_per_mm, idx)
            merged = list(corners[idx])
            for pt in p2:
                if not any(float(np.linalg.norm(pt - prev)) < 1.0 for prev in merged):
                    merged.append(pt)
            if len(merged) <= 8:
                expanded.append(merged)
            else:
                expanded.append(corners[idx])
        chosen, best_error, second_error = _match_quad_candidates(expanded, width, height, pixels_per_mm)

    if chosen is None:
        detail = '、'.join(f"{d['corner']}(min={d['min_gray']},n={d['candidates']})" for d in diags)
        raise ValueError(f'四角标记与题卡定位框不一致，请核对原图（{detail}）')
    if second_error - best_error < 1:
        raise ValueError('存在多组可能的四角标记，请核对原图')
    target=np.float32([[7,7],[width-7,7],[width-7,height-7],[7,height-7]])*4
    transform=cv2.getPerspectiveTransform(chosen,target)
    return _warp_antialiased(image, transform, (width*4, height*4), bitonal=bitonal)


def manual_align(image,template,corners):
    image = _to_uint8(image)
    if not isinstance(corners,list) or len(corners)!=4:raise ValueError('请按左上、右上、右下、左下顺序选择四点')
    ih,iw=image.shape[:2]
    try:points=np.array([[p['x'],p['y']] for p in corners],dtype=np.float32)
    except (KeyError,TypeError,ValueError):raise ValueError('定位点无效')
    if points.shape!=(4,2) or not np.isfinite(points).all() or (points<0).any() or (points[:,0]>=iw).any() or (points[:,1]>=ih).any():raise ValueError('定位点超出原图')
    contour=points.reshape(4,1,2)
    if not cv2.isContourConvex(contour) or cv2.contourArea(contour,oriented=True)<iw*ih*.15:raise ValueError('定位点顺序或范围无效，请依次选择四个定位方块中心')
    width,height=dimensions(template)
    target=np.array([[7,7],[width-7,7],[width-7,height-7],[7,height-7]],dtype=np.float32)*4
    transform=cv2.getPerspectiveTransform(points,target)
    if not np.isfinite(transform).all():raise ValueError('无法计算校正位置')
    return _warp_antialiased(image, transform, (width*4, height*4), bitonal=_bitonal_image(image))


def absent_mark(normalized,side,template=None):
    normalized = _ensure_gray(normalized)
    if template and not statistics_sheet.uses_absence_mark(template):return False
    if template and compatible_omr.profile(template):
        return compatible_omr.absent(normalized, template, side)
    if side!='front':return False
    if template is not None and template.get('layout_version',1)<2:return False
    x,y=absent_position(template)
    crop=normalized[round((y-.75)*4):round((y+.75)*4),round((x-1.1)*4):round((x+1.1)*4)]
    return bool(crop.size and np.mean(crop<135)>.45)


def _sample_5pt_marker(gray_norm, x_mm, y_mm, size_mm=4.5, search_mm=2.5):
    """Score a solid 5-point positioning marker around (x_mm, y_mm) on a 4 px/mm image."""
    h, w = gray_norm.shape[:2]
    half = max(1.0, float(size_mm) * 0.40)
    outer = max(half + 1.5, float(size_mm) * 0.90)
    best = (False, 0.0, None)
    offsets = (0.0, -1.0, 1.0, -search_mm, search_mm) if search_mm > 0 else (0.0,)
    for dy in offsets:
        for dx in offsets:
            cx, cy = x_mm + dx, y_mm + dy
            x1 = max(0, int(round((cx - half) * 4.0)))
            x2 = min(w, int(round((cx + half) * 4.0)))
            y1 = max(0, int(round((cy - half) * 4.0)))
            y2 = min(h, int(round((cy + half) * 4.0)))
            patch = gray_norm[y1:y2, x1:x2]
            if patch.size < 16:
                continue
            rx1 = max(0, int(round((cx - outer) * 4.0)))
            rx2 = min(w, int(round((cx + outer) * 4.0)))
            ry1 = max(0, int(round((cy - outer) * 4.0)))
            ry2 = min(h, int(round((cy + outer) * 4.0)))
            ring = gray_norm[ry1:ry2, rx1:rx2]
            ring_bg = float(np.percentile(ring, 85)) if ring.size else 245.0
            dark_ratio = float(np.mean(patch < min(155.0, ring_bg - 50.0)))
            contrast = max(0.0, ring_bg - float(np.mean(patch))) / 255.0
            score = 0.65 * dark_ratio + 0.35 * contrast
            # Reject overly dark solid blobs covering the entire outer ring (e.g. thick black border / shadow).
            ring_dark = float(np.mean(ring < min(155.0, ring_bg - 50.0))) if ring.size else 1.0
            hit = dark_ratio >= 0.48 and contrast >= 0.25 and ring_dark <= 0.65
            err = round(math.hypot(dx, dy), 2)
            if score > best[1] or (hit and not best[0]):
                best = (hit, score, err if hit else None)
    return best


def _match_5pt_corners(gray, corner_markers, or_marker, width, height):
    """Extract 4 corner candidates around metadata positions, tolerating 1 missing/occluded corner."""
    ih, iw = gray.shape
    pixels_per_mm = np.array([iw / width, ih / height])
    target_corners = [(m['x_mm'], m['y_mm']) for m in corner_markers]
    or_pos = np.array([or_marker['x_mm'], or_marker['y_mm']], dtype=np.float64)

    corners = []
    diags = []
    used_pass2 = False
    for idx, marker in enumerate(corner_markers):
        fx, fy = marker['x_mm'], marker['y_mm']
        size_scale = float(marker.get('size_mm', 4.5)) / 4.5
        dist_or = float(np.linalg.norm(np.array([fx, fy]) - or_pos))
        radius = min(24.0, max(12.0, dist_or * 0.70)) if dist_or > 6.0 else 22.0
        x0 = max(0, int(math.floor((fx - radius) * pixels_per_mm[0])))
        x1 = min(iw, int(math.ceil((fx + radius) * pixels_per_mm[0])))
        y0 = max(0, int(math.floor((fy - radius) * pixels_per_mm[1])))
        y1 = min(ih, int(math.ceil((fy + radius) * pixels_per_mm[1])))
        roi = gray[y0:y1, x0:x1]
        p1 = _extract_corner_candidates_pass1(roi, x0, y0, pixels_per_mm, size_scale=size_scale)
        p2 = []
        candidates = p1
        if not candidates:
            used_pass2 = True
            p2, _ = _extract_corner_candidates_pass2(roi, x0, y0, pixels_per_mm, idx, size_scale=size_scale)
            candidates = p2
        # Keep the 8 candidates closest to the expected metadata corner center to avoid combinatorial blowup.
        if len(candidates) > 8:
            candidates = sorted(candidates, key=lambda pt: math.hypot(pt[0] - fx, pt[1] - fy))[:8]
        corners.append(candidates)
        diags.append({'id': marker['id'], 'count': len(candidates), 'min_gray': int(roi.min()) if roi.size else 255})

    recovered_idx = None
    missing_indices = [i for i, c in enumerate(corners) if not c]
    if len(missing_indices) == 1:
        miss_idx = missing_indices[0]
        size_scale = float(corner_markers[miss_idx].get('size_mm', 4.5)) / 4.5
        refined = _refine_missing_fourth_corner(
            gray, corners, miss_idx, width, height, pixels_per_mm,
            target_corners=target_corners, size_scale=size_scale,
        )
        if refined:
            corners[miss_idx] = refined
            missing_indices = []
            recovered_idx = miss_idx
        else:
            # Predict missing 4th corner purely from parallelogram so OR marker can verify the homography.
            others = [i for i in range(4) if i != miss_idx]
            if all(corners[i] for i in others):
                best_pred = None
                best_dist = math.inf
                for triple in product(*(corners[i] for i in others)):
                    pts = [None, None, None, None]
                    for idx_o, pt in zip(others, triple):
                        pts[idx_o] = pt
                    if miss_idx == 0:
                        pred = pts[1] + pts[3] - pts[2]
                    elif miss_idx == 1:
                        pred = pts[0] + pts[2] - pts[3]
                    elif miss_idx == 2:
                        pred = pts[1] + pts[3] - pts[0]
                    else:
                        pred = pts[0] + pts[2] - pts[1]
                    d = float(np.linalg.norm(pred - np.array(target_corners[miss_idx])))
                    if d < best_dist and d <= 22.0:
                        best_dist = d
                        best_pred = pred
                if best_pred is not None:
                    corners[miss_idx] = [best_pred]
                    missing_indices = []
                    recovered_idx = miss_idx

    if missing_indices:
        detail = '、'.join(f"{diags[i]['id']}(候选{diags[i]['count']})" for i in missing_indices)
        raise ValueError(f'简单 5 点定位角点不完整（缺失：{detail}）')

    chosen, best_error, _second_error = _match_quad_candidates(
        corners, width, height, pixels_per_mm, target_corners=target_corners
    )
    if chosen is None and not used_pass2:
        expanded = []
        for idx, marker in enumerate(corner_markers):
            fx, fy = marker['x_mm'], marker['y_mm']
            size_scale = float(marker.get('size_mm', 4.5)) / 4.5
            dist_or = float(np.linalg.norm(np.array([fx, fy]) - or_pos))
            radius = min(24.0, max(12.0, dist_or * 0.70)) if dist_or > 6.0 else 22.0
            x0 = max(0, int(math.floor((fx - radius) * pixels_per_mm[0])))
            x1 = min(iw, int(math.ceil((fx + radius) * pixels_per_mm[0])))
            y0 = max(0, int(math.floor((fy - radius) * pixels_per_mm[1])))
            y1 = min(ih, int(math.ceil((fy + radius) * pixels_per_mm[1])))
            roi = gray[y0:y1, x0:x1]
            p2, _ = _extract_corner_candidates_pass2(roi, x0, y0, pixels_per_mm, idx, size_scale=size_scale)
            merged = list(corners[idx])
            for pt in p2:
                if not any(float(np.linalg.norm(pt - prev)) < 1.0 for prev in merged):
                    merged.append(pt)
            if len(merged) > 8:
                merged = sorted(merged, key=lambda pt: math.hypot(pt[0] - fx, pt[1] - fy))[:8]
            expanded.append(merged)
        chosen, best_error, _second_error = _match_quad_candidates(
            expanded, width, height, pixels_per_mm, target_corners=target_corners
        )

    if chosen is None:
        raise ValueError('简单 5 点定位角点与题卡元数据坐标不符，请核对原图')
    return chosen, recovered_idx, round(float(best_error), 2)


def _orientation_by_candidate_grid(gray_norm, template):
    """Compare upright vs 180-deg flipped candidate grid darkness as secondary orientation check."""
    rev = cv2.rotate(gray_norm, cv2.ROTATE_180)
    ext = compatible_omr.profile(template)
    if ext:
        cand_cols = ext.get('pages', {}).get('1', {}).get('candidate') or []
        if not cand_cols:
            return None
        def ext_score(page):
            total = 0.0
            for col in cand_cols:
                for box in col:
                    x1, y1, x2, y2 = compatible_omr.bounds(box)
                    crop = page[max(0, y1):min(page.shape[0], y2), max(0, x1):min(page.shape[1], x2)]
                    if crop.size:
                        total += float(np.count_nonzero(crop < 150))
            return total
        a, b = ext_score(gray_norm), ext_score(rev)
    else:
        clen = int(template.get('candidate_length', 9) or 9)
        if clen <= 0:
            return None
        def nat_score(page):
            return float(sum(
                np.count_nonzero(page[round((57 + d * 3.5) * 4) - 4:round((57 + d * 3.5) * 4) + 5,
                                      (18 + c * 6) * 4 - 8:(18 + c * 6) * 4 + 9] < 150)
                for c in range(clen) for d in range(10)
            ))
        a, b = nat_score(gray_norm), nat_score(rev)
    if max(a, b) > 100 and max(a, b) > 1.8 * min(a, b):
        return b > a
    return None


def normalize_5pt_scan(image, template, expected_side='front'):
    """Align and validate a scan using flexible 5-point metadata (4 corners + 1 orientation point).
    Returns (normalized_4px_per_mm_image, recognition_osd).
    """
    image = _to_uint8(image)
    gray = _ensure_gray(image)
    ih, iw = gray.shape[:2]
    if ih <= 0 or iw <= 0:
        raise ValueError('图像尺寸无效')

    paper = template.get('paper', 'A4')
    sides = max(1, int(template.get('sides', 1) or 1))
    width_mm, height_mm = dimensions(template)
    aspect = iw / float(ih)
    if paper == 'A4' and aspect > 1.12:
        raise ValueError('检测到扫描件为横向大尺寸（疑似将 A4 错印或拼版成 A3），与当前题卡「A4」不符')
    if paper == 'A3' and aspect < 0.88:
        raise ValueError('检测到扫描件为竖向小尺寸（疑似将 A3 缩印或错印为 A4），与当前题卡「A3」不符')

    page_num = 1 if expected_side == 'front' else 2
    markers = simple_5pt_markers_mm(template, page=page_num)
    by_id = {m['id']: m for m in markers}
    corner_markers = [by_id['TL'], by_id['TR'], by_id['BR'], by_id['BL']]
    or_marker = by_id['OR']
    or_size = float(or_marker.get('size_mm', 4.5))
    bitonal = _bitonal_image(gray)
    out_size = (int(width_mm * 4), int(height_mm * 4))
    target_pts = np.float32([[m['x_mm'], m['y_mm']] for m in corner_markers]) * 4.0

    chosen = None
    recovered_idx = None
    rotated_180 = False
    try:
        chosen, recovered_idx, _ = _match_5pt_corners(gray, corner_markers, or_marker, width_mm, height_mm)
        work_img = image
    except ValueError as upright_error:
        # Handle asymmetric custom 5-point layouts scanned 180 degrees upside down.
        img_180 = cv2.rotate(image, cv2.ROTATE_180)
        try:
            chosen, recovered_idx, _ = _match_5pt_corners(_ensure_gray(img_180), corner_markers, or_marker, width_mm, height_mm)
            work_img = img_180
            rotated_180 = True
        except ValueError:
            raise upright_error

    transform = cv2.getPerspectiveTransform(chosen, target_pts)
    if not np.isfinite(transform).all():
        raise ValueError('无法根据简单 5 点定位计算透视校正矩阵')
    normalized = _warp_antialiased(work_img, transform, out_size, bitonal=bitonal)
    norm_gray = _ensure_gray(normalized)

    or_x, or_y = or_marker['x_mm'], or_marker['y_mm']
    mir_x, mir_y = width_mm - or_x, height_mm - or_y
    up_hit, up_score, up_err = _sample_5pt_marker(norm_gray, or_x, or_y, size_mm=or_size)
    mir_hit, mir_score, mir_err = _sample_5pt_marker(norm_gray, mir_x, mir_y, size_mm=or_size)

    or_status = 'detected' if up_hit else 'recovered'
    or_err = up_err
    swapped_180 = False
    if mir_hit and (not up_hit or mir_score > up_score + 0.12):
        normalized = cv2.rotate(normalized, cv2.ROTATE_180)
        rotated_180 = not rotated_180
        swapped_180 = True
        or_status = 'detected'
        or_err = mir_err
    elif not up_hit and not mir_hit:
        # If one corner was predicted without a dark ink block, require OR confirmation to avoid accepting blank/wrong pages.
        if recovered_idx is not None:
            raise ValueError('简单 5 点定位缺角且方向定位点未命中，请确认使用的是 5 点定位题卡且未严重污损')
        if expected_side == 'front' and statistics_sheet.uses_candidate_number(template):
            flip = _orientation_by_candidate_grid(norm_gray, template)
            if flip is True:
                normalized = cv2.rotate(normalized, cv2.ROTATE_180)
                rotated_180 = not rotated_180
                swapped_180 = True

    try:
        skew_deg = round(-math.degrees(math.atan2(float(transform[1, 0]), float(transform[0, 0]))), 2)
    except Exception:
        skew_deg = 0.0

    # If the warped sheet was rotated 180 deg, swap corner recovery attribution (TL<->BR, TR<->BL).
    eff_recovered = None
    if recovered_idx is not None:
        eff_recovered = (recovered_idx + 2) % 4 if swapped_180 else recovered_idx

    projected = cv2.perspectiveTransform(chosen.reshape(-1, 1, 2), transform).reshape(-1, 2)
    fids_osd = []
    for idx, marker in enumerate(corner_markers):
        if idx == eff_recovered:
            fids_osd.append({
                'id': marker['id'],
                'x_mm': marker['x_mm'],
                'y_mm': marker['y_mm'],
                'role': 'corner',
                'status': 'recovered',
                'error_mm': None,
            })
        else:
            src_idx = (idx + 2) % 4 if swapped_180 else idx
            err_mm = round(float(np.linalg.norm(projected[src_idx] - target_pts[src_idx]) / 4.0), 2)
            fids_osd.append({
                'id': marker['id'],
                'x_mm': marker['x_mm'],
                'y_mm': marker['y_mm'],
                'role': 'corner',
                'status': 'detected',
                'error_mm': err_mm,
            })
    fids_osd.append({
        'id': or_marker['id'],
        'x_mm': or_marker['x_mm'],
        'y_mm': or_marker['y_mm'],
        'role': 'orientation',
        'status': or_status,
        'error_mm': or_err,
    })

    # Verify front/back side only when duplex pages define distinct orientation marker coordinates.
    side_verified = False
    detected_side = None
    detected_page = None
    if sides >= 2:
        other_page = 2 if page_num == 1 else 1
        other_markers = simple_5pt_markers_mm(template, page=other_page)
        other_or = next((m for m in other_markers if m['id'] == 'OR'), None)
        if other_or is not None:
            dist_same = math.hypot(other_or['x_mm'] - or_x, other_or['y_mm'] - or_y)
            dist_mir = math.hypot(other_or['x_mm'] - mir_x, other_or['y_mm'] - mir_y)
            if dist_same >= 6.0 and dist_mir >= 6.0:
                norm_final_gray = _ensure_gray(normalized)
                exp_hit, exp_score, _ = _sample_5pt_marker(norm_final_gray, or_x, or_y, size_mm=or_size)
                oth_size = float(other_or.get('size_mm', 4.5))
                oth_hit, oth_score, _ = _sample_5pt_marker(norm_final_gray, other_or['x_mm'], other_or['y_mm'], size_mm=oth_size)
                oth_mir_hit, oth_mir_score, _ = _sample_5pt_marker(
                    norm_final_gray, width_mm - other_or['x_mm'], height_mm - other_or['y_mm'], size_mm=oth_size
                )
                best_other_hit = oth_hit or oth_mir_hit
                best_other_score = max(oth_score, oth_mir_score)
                if best_other_hit and (not exp_hit or best_other_score > exp_score + 0.12):
                    other_label = '背面' if other_page == 2 else '正面'
                    exp_label = '正面' if page_num == 1 else '背面'
                    raise ValueError(f'检测到当前扫描件为第{other_page}面（{other_label}），与预期第{page_num}面（{exp_label}）不符，请检查正反面顺序')
                if exp_hit:
                    side_verified = True
                    detected_side = expected_side
                    detected_page = page_num

    osd = {
        'version': int(template.get('layout_version', 4) or 4),
        'positioning_mode': 'simple_5pt',
        'paper': paper,
        'sides': sides,
        'expected_side': expected_side,
        'detected_side': detected_side,
        'detected_page': detected_page,
        'side_verified': side_verified,
        'rotated_180': rotated_180,
        'skew_deg': skew_deg,
        'fiducials_detected': sum(1 for f in fids_osd if f['status'] == 'detected'),
        'fiducials_total': 5,
        'fiducials': fids_osd,
    }
    return normalized, osd


def normalize_scan(image, template, side):
    """Dispatch normalization by card fiducial metadata: 'v4' | 'simple_5pt' | 'anchors'."""
    normalized, _osd = normalize_scan_with_osd(image, template, side)
    return normalized


def normalize_scan_with_osd(image, template, side):
    """Align scan according to card positioning mode and return (normalized_image, osd_diagnostics)."""
    mode = resolve_fiducial_mode(template)
    if mode == 'simple_5pt':
        return normalize_5pt_scan(image, template, expected_side=side)
    if mode == 'anchors' and compatible_omr.profile(template):
        return compatible_omr.normalize_with_osd(image, template, side)
    if not omr_v4.is_v4(template):
        raise ValueError('旧版 V3 题卡已停止支持扫描，请将题卡升级为新版 V4 并重新打印')
    return omr_v4.normalize_v4_scan(image, template, expected_side=side)


def _bitonal_image(image):
    """Inspect the source levels before alignment interpolates black and white pixels."""
    image = _to_uint8(image)
    step = max(1, min(image.shape[:2]) // 600)
    sample = np.ascontiguousarray(image[::step, ::step])
    # Compatible sheets can also supply a color image.
    if sample.ndim == 3:
        sample = compatible_omr.grayscale(sample)
    levels = cv2.calcHist([sample], [0], None, [256], [0, 256]).ravel()
    dark, light = levels[:9].sum(), levels[247:].sum()
    if dark < sample.size * .001:
        return False
    if dark + light >= sample.size * .997:
        return True
    # JPEG rings around black text introduce intermediate levels, while
    # the underlying black and white peaks still dominate both ends.
    near_extremes = levels[:29].sum() + levels[227:].sum()
    return near_extremes >= sample.size * .997 and dark + light >= sample.size * .985


def _ink_crop(page, x, y, radius, half_height=0.75):
    """Extract a fixed-dimension pixel crop centered at (x, y) mm so all same-style bubbles share identical shape."""
    cy, cx = round(y * 4), round(x * 4)
    hh = max(2, round(half_height * 4))
    hw = max(2, round(radius * 4))
    h, w = page.shape[:2]
    y0, y1 = max(0, cy - hh), min(h, cy + hh + 1)
    x0, x1 = max(0, cx - hw), min(w, cx + hw)
    return page[y0:y1, x0:x1]


def _registered_choice_bubbles(page, question, region):
    """Locate compact rows from printed brackets, independently of pencil darkness.

    Historical printouts can have a different row pitch from the saved layout.
    Require several intact brackets to agree; uncertain rows retain their layout.
    The search is shorter than half a compact row so it cannot jump to a neighbour.
    """
    options = bubbles(question, region)
    if question.get('choice_style') != 'compact' or len(options) < 3:
        return options
    offsets = []
    labels = set()
    height, width = page.shape[:2]
    for label, x, y in options:
        cy = round(y * 4)
        for direction in (-1, 1):
            cx = round((x + direction * 2) * 4)
            x0, x1 = max(0, cx - 2), min(width, cx + 3)
            y0, y1 = max(0, cy - 14), min(height, cy + 15)
            roi = page[y0:y1, x0:x1]
            if not roi.size:
                continue
            count, _, stats, _ = cv2.connectedComponentsWithStats((roi < 160).astype(np.uint8), 8)
            candidates = []
            for left, top, w, h, area in stats[1:count]:
                delta = y0 + top + (h - 1) / 2 - cy
                if 7 <= h <= 13 and area >= 7 and top > 0 and top + h < roi.shape[0] and abs(delta) <= 7:
                    candidates.append(float(delta))
            if len(candidates) == 1:
                offsets.append(candidates[0])
                labels.add(label)
    if len(offsets) < 3 or len(labels) < 3:
        return options
    shift = float(np.median(offsets))
    agreed = [delta for delta in offsets if abs(delta - shift) <= 1.5]
    if len(agreed) < 3 or len(agreed) < len(offsets) * .75:
        return options
    shift = float(np.median(agreed)) / 4
    if abs(shift) < .5:
        return options
    return [(label, x, y + shift) for label, x, y in options]


def _crop_entropy(dark_map):
    """Compute 8-bin Shannon entropy of normalized pixel darkness (0..1)."""
    if not dark_map.size:
        return 0.0
    bins = np.clip((dark_map * 8.0).astype(np.int32), 0, 7)
    counts = np.bincount(bins.ravel(), minlength=8).astype(np.float64)
    probs = counts[counts > 0] / float(dark_map.size)
    return float(-np.sum(probs * np.log2(probs)))


def _weak_choice(crop, printed_letter, *, bridge_gap=False):
    """Look for a coherent residual stroke inside the printed option boundary."""
    dark = np.uint8(crop < 150)
    minimum_area = 18 if printed_letter else 15
    if not dark.size or cv2.countNonZero(dark) < minimum_area:
        return False
    original = dark
    if bridge_gap:
        # At 4 pixels/mm accept one depleted column only when the stroke
        # continues on both sides of the gap in at least two rows.
        middle = dark[:, 1:-1]
        track = dark[:, :-2] & dark[:, 2:] & (middle == 0)
        gaps = (middle.sum(axis=0) <= 1) & (track.sum(axis=0) >= 2)
        if np.count_nonzero(gaps) == 1:
            dark = dark.copy()
            dark[:, 1:-1] |= track * gaps
    _, labels, stats, _ = cv2.connectedComponentsWithStats(dark)
    center = dark.shape[1] // 2
    for index, (_, _, width, height, area) in enumerate(stats[1:], 1):
        if area < minimum_area:
            continue
        if dark is not original and np.count_nonzero(original[labels == index]) < minimum_area:
            continue
        if not printed_letter:
            if width >= 7 or (width >= 4 and height >= 5):
                return True
        elif width >= 9:
            # Printed labels sit in the center. Ink must reach beyond
            # both sides of the letter in the same connected component.
            # Lower-area 150 DPI strokes require stronger ink on both sides.
            left = np.count_nonzero(labels[:, :center-2] == index)
            right = np.count_nonzero(labels[:, center+3:] == index)
            if min(left, right) >= (2 if area >= 23 else 3):
                return True
    return False


def _bubble_metrics(crop, calibrated, paper_level=245.0, blank_tmpl=None):
    """Measure multi-zone darkness, fill ratios, peak stroke depth, entropy, and template-subtracted pure pencil ink.

    When `blank_tmpl` (the sheet's self-calibrated blank print template for this option slot) is provided,
    printed letters and brackets are subtracted out cleanly so spillover, faint fills, and partial marks
    stand out with dramatically higher SNR.
    """
    if not crop.size:
        return {
            'fill': 0.0, 'darkness': 0.0, 'soft_fill': 0.0, 'faint_fill': 0.0, 'deep_fill': 0.0,
            'core_darkness': 0.0, 'core_fill': 0.0, 'peak_darkness': 0.0, 'entropy': 0.0,
            'left_darkness': 0.0, 'right_darkness': 0.0,
            'has_tmpl': False, 'ink_mean': 0.0, 'ink_core': 0.0, 'ink_left': 0.0,
            'ink_right': 0.0, 'ink_peak': 0.0, 'ink_area': 0.0, 'ink_entropy': 0.0,
        }
    bg = max(180.0, float(paper_level))
    cal = float(np.clip(calibrated, 110.0, min(175.0, bg - 45.0)))
    crop_f = crop.astype(np.float32)
    dark_map = np.clip((bg - crop_f) / bg, 0.0, 1.0)
    fill = float(np.mean(crop < cal))
    soft_thresh = min(206.0, bg - 36.0, max(cal + 24.0, bg - 65.0))
    soft_fill = float(np.mean(crop < soft_thresh))
    faint_thresh = min(224.0, bg - 24.0)
    faint_fill = float(np.mean(crop < faint_thresh))
    deep_fill = float(np.mean(crop < min(105.0, cal - 20.0)))
    darkness = float(np.mean(dark_map))

    w = crop.shape[1]
    left_w = max(2, int(round(w * 0.30)))
    right_start = max(left_w, w - left_w)
    core_l = max(1, int(round(w * 0.20)))
    core_r = max(core_l + 2, w - core_l)
    core_crop = crop[:, core_l:core_r]
    core_map = dark_map[:, core_l:core_r]
    core_darkness = float(np.mean(core_map)) if core_map.size else darkness
    core_fill = float(np.mean(core_crop < soft_thresh)) if core_crop.size else soft_fill
    left_darkness = float(np.mean(dark_map[:, :left_w])) if left_w > 0 else darkness
    right_darkness = float(np.mean(dark_map[:, right_start:])) if right_start < w else darkness

    flat = np.sort(dark_map.ravel())
    k = max(4, int(round(flat.size * 0.22)))
    peak_darkness = float(np.mean(flat[-k:]))
    entropy = _crop_entropy(dark_map)

    has_tmpl = blank_tmpl is not None and blank_tmpl.shape == crop.shape
    if has_tmpl:
        ink_map = np.clip((blank_tmpl - crop_f) / bg, 0.0, 1.0)
        ink_mean = float(np.mean(ink_map))
        ink_core_map = ink_map[:, core_l:core_r]
        ink_core = float(np.mean(ink_core_map)) if ink_core_map.size else ink_mean
        ink_left = float(np.mean(ink_map[:, :left_w])) if left_w > 0 else ink_mean
        ink_right = float(np.mean(ink_map[:, right_start:])) if right_start < w else ink_mean
        ink_flat = np.sort(ink_map.ravel())
        ink_peak = float(np.mean(ink_flat[-k:]))
        ink_area = float(np.mean(ink_map >= 0.14))
        ink_entropy = _crop_entropy(ink_map)
    else:
        ink_mean = darkness
        ink_core = core_darkness
        ink_left = left_darkness
        ink_right = right_darkness
        ink_peak = peak_darkness
        ink_area = soft_fill
        ink_entropy = entropy

    return {
        'fill': fill,
        'darkness': darkness,
        'soft_fill': soft_fill,
        'faint_fill': faint_fill,
        'deep_fill': deep_fill,
        'core_darkness': core_darkness,
        'core_fill': core_fill,
        'peak_darkness': peak_darkness,
        'entropy': entropy,
        'left_darkness': left_darkness,
        'right_darkness': right_darkness,
        'has_tmpl': has_tmpl,
        'ink_mean': ink_mean,
        'ink_core': ink_core,
        'ink_left': ink_left,
        'ink_right': ink_right,
        'ink_peak': ink_peak,
        'ink_area': ink_area,
        'ink_entropy': ink_entropy,
    }


def _estimate_paper_level(normalized):
    step = max(1, min(normalized.shape[:2]) // 300)
    sample = normalized[::step, ::step]
    if not sample.size:
        return 245.0
    return float(np.clip(np.percentile(sample, 85), 200.0, 255.0))


def _resolve_calibrated_threshold(normalized, template):
    calibrated = 135.0
    if any(q.get('choice_style') in ('bracket', 'compact') for q in template.get('questions', [])):
        width, height = dimensions(template)
        samples = []
        ext_v4 = bool(compatible_omr.profile(template) and omr_v4.resolve_fiducial_mode(template) == 'v4')
        if omr_v4.is_v4(template) or ext_v4:
            y0, y1 = round((height - 5.85) * 4), round((height - 4.85) * 4)
            samples.append([float(np.median(normalized[y0:y1, round((width - 43 + i * 5) * 4):round((width - 41 + i * 5) * 4)])) for i in range(5)])
        elif manual_binding(template):
            samples.append([float(np.median(normalized[25:29, round((width - 43 + i * 5) * 4):round((width - 41 + i * 5) * 4)])) for i in range(5)])
        samples.append([float(np.median(normalized[round((height - 33) * 4):round((height - 30) * 4), round((63 + i * 8) * 4):round((67 + i * 8) * 4)])) for i in range(5)])
        for levels in samples:
            if levels[0] - levels[4] > 60 and all(a >= b - 12 for a, b in zip(levels, levels[1:])):
                # Bitonal scans can preserve the strip's direction while merging its lightest patches.
                if levels[0] - levels[1] > 20:
                    calibrated = (levels[0] + levels[1]) / 2.0
                break
    return float(np.clip(calibrated, 115.0, 175.0))


def _build_blank_templates(crop_groups, paper_level):
    """Build per-slot self-calibrated blank print templates from crops across the sheet.

    Each slot (e.g. ('compact', 'B') or ('cand', '3')) collects its crops across all questions/columns.
    The 75th-percentile pixel stack recovers the true printed letter + bracket background at the sheet's
    exact print registration, with a safety fallback if a candidate marked the same letter on most items.
    """
    templates = {}
    bright_floor = max(150.0, float(paper_level) * 0.72)
    kernel_h = np.ones((1, 3), dtype=np.uint8)
    for key, crops in crop_groups.items():
        if len(crops) < 4:
            continue
        # Ensure uniform shape (take the most common shape).
        shapes = {}
        for c in crops:
            if c.size:
                shapes[c.shape] = shapes.get(c.shape, 0) + 1
        if not shapes:
            continue
        target_shape = max(shapes.items(), key=lambda kv: kv[1])[0]
        aligned = [c for c in crops if c.shape == target_shape]
        if len(aligned) < 4:
            continue
        stack = np.stack(aligned, axis=0)
        tmpl = np.percentile(stack, 75, axis=0).astype(np.float32)
        if float(np.mean(tmpl)) < bright_floor:
            tmpl = np.percentile(stack, 90, axis=0).astype(np.float32)
        if float(np.mean(tmpl)) < bright_floor:
            # Candidate filled this slot on nearly every question; skip subtraction for this slot.
            continue
        # Soft ±1px horizontal jitter cushion so slight print/warp drift on printed strokes doesn't leak as ink.
        eroded_h = cv2.erode(tmpl.astype(np.uint8), kernel_h).astype(np.float32)
        templates[key] = np.minimum(tmpl, 0.55 * tmpl + 0.45 * eroded_h)
    return templates


def _build_sheet_profile(metric_groups):
    """Estimate blank baselines and writer-level filled density/peak across a set of questions or columns."""
    all_d = [m['darkness'] for grp in metric_groups for m in grp.values()]
    all_core = [m['core_darkness'] for grp in metric_groups for m in grp.values()]
    all_peak = [m['peak_darkness'] for grp in metric_groups for m in grp.values()]
    all_ink = [m['ink_mean'] for grp in metric_groups for m in grp.values() if m['has_tmpl']]
    blank_base = float(np.clip(np.percentile(all_d, 35), 0.05, 0.45)) if all_d else 0.14
    core_blank = float(np.clip(np.percentile(all_core, 35), 0.05, 0.48)) if all_core else 0.14
    peak_blank = float(np.clip(np.percentile(all_peak, 35), 0.12, 0.72)) if all_peak else 0.30
    ink_blank = float(np.clip(np.percentile(all_ink, 35), 0.0, 0.18)) if all_ink else 0.02

    filled_d, filled_core, filled_peak, filled_ink = [], [], [], []
    for grp in metric_groups:
        items = list(grp.values())
        if not items:
            continue
        ordered = sorted(
            items,
            key=lambda m: (m['ink_core'], m['ink_mean']) if m['has_tmpl'] else (m['core_darkness'], m['darkness']),
            reverse=True,
        )
        top = ordered[0]
        rest = ordered[1:]
        q_bg_d = float(np.median([m['darkness'] for m in rest])) if rest else blank_base
        q_bg_c = float(np.median([m['core_darkness'] for m in rest])) if rest else core_blank
        q_bg_ink = float(np.median([m['ink_mean'] for m in rest])) if rest else ink_blank
        strong_normal = top['darkness'] >= max(0.30, blank_base + 0.15) and (top['darkness'] - q_bg_d >= 0.12)
        consistent_light = (
            top['darkness'] >= blank_base + 0.07
            and top['core_darkness'] >= core_blank + 0.065
            and (top['darkness'] - q_bg_d >= 0.07)
            and (top['core_darkness'] - q_bg_c >= 0.06)
            and (top['soft_fill'] >= 0.30 or top['faint_fill'] >= 0.42)
        )
        tmpl_light = (
            top['has_tmpl']
            and top['ink_mean'] >= ink_blank + 0.08
            and (top['ink_mean'] - q_bg_ink >= 0.075)
            and top['ink_core'] >= ink_blank + 0.075
            and top['ink_area'] >= 0.22
        )
        if strong_normal or consistent_light or tmpl_light:
            filled_d.append(top['darkness'])
            filled_core.append(top['core_darkness'])
            filled_peak.append(top['peak_darkness'])
            if top['has_tmpl']:
                filled_ink.append(top['ink_mean'])

    min_samples = 3
    return {
        'blank_base': blank_base,
        'core_blank': core_blank,
        'peak_blank': peak_blank,
        'ink_blank': ink_blank,
        'filled_mean': float(np.median(filled_d)) if len(filled_d) >= min_samples else None,
        'filled_core_mean': float(np.median(filled_core)) if len(filled_core) >= min_samples else None,
        'filled_peak_mean': float(np.median(filled_peak)) if len(filled_peak) >= min_samples else None,
        'filled_ink_mean': float(np.median(filled_ink)) if len(filled_ink) >= min_samples else None,
    }


def _select_contrast_marks(metrics_by_label, *, single, profile, bitonal, ordered_labels=None):
    """Select filled options using blank-template-subtracted ink, multi-zone contrast,
    entropy/peak partial-fill recovery, neighbor spillover suppression, and writer-adaptive eraser rejection.
    """
    if not metrics_by_label:
        return []
    labels_order = list(ordered_labels) if ordered_labels else list(metrics_by_label.keys())
    blank_base = profile['blank_base']
    core_blank = profile['core_blank']
    peak_blank = profile['peak_blank']
    ink_blank = profile.get('ink_blank', 0.02)
    filled_mean = profile['filled_mean']
    filled_core_mean = profile['filled_core_mean']
    filled_peak_mean = profile['filled_peak_mean']
    filled_ink_mean = profile.get('filled_ink_mean')

    darknesses = [m['darkness'] for m in metrics_by_label.values()]
    cores = [m['core_darkness'] for m in metrics_by_label.values()]
    peaks = [m['peak_darkness'] for m in metrics_by_label.values()]
    inks = [m['ink_mean'] for m in metrics_by_label.values()]
    ink_cores = [m['ink_core'] for m in metrics_by_label.values()]
    sorted_d = sorted(darknesses, reverse=True)
    sorted_c = sorted(cores, reverse=True)
    sorted_p = sorted(peaks, reverse=True)
    sorted_ink = sorted(inks, reverse=True)
    sorted_ic = sorted(ink_cores, reverse=True)

    q_max = sorted_d[0]
    q_second = sorted_d[1] if len(sorted_d) > 1 else 0.0
    q_bg = float(np.median(sorted_d[1:])) if len(sorted_d) > 1 else blank_base
    q_core_max = sorted_c[0]
    q_core_second = sorted_c[1] if len(sorted_c) > 1 else 0.0
    q_core_bg = float(np.median(sorted_c[1:])) if len(sorted_c) > 1 else core_blank
    q_peak_max = sorted_p[0]
    q_peak_bg = float(np.median(sorted_p[1:])) if len(sorted_p) > 1 else peak_blank
    q_ink_max = sorted_ink[0]
    q_ink_second = sorted_ink[1] if len(sorted_ink) > 1 else 0.0
    q_ink_bg = float(np.median(sorted_ink[1:])) if len(sorted_ink) > 1 else ink_blank
    q_ic_max = sorted_ic[0]
    q_ic_second = sorted_ic[1] if len(sorted_ic) > 1 else 0.0
    q_ic_bg = float(np.median(sorted_ic[1:])) if len(sorted_ic) > 1 else ink_blank

    min_dark_floor = max(0.28, blank_base + 0.13)

    # 1. Primary candidates: clear marks under calibrated fill & relative darkness floor.
    selected = []
    for label in labels_order:
        m = metrics_by_label[label]
        if m['fill'] > 0.45 and (
            bitonal
            or (
                m['darkness'] >= max(min_dark_floor, q_bg + 0.11)
                and (not m['has_tmpl'] or (m['ink_mean'] >= ink_blank + 0.08 and m['ink_mean'] >= q_ink_bg + 0.07))
            )
        ):
            selected.append(label)

    # 2. Partial / circled / half-filled / slightly-shifted stroke recovery (grayscale):
    if not bitonal:
        partial_candidates = []
        for label in labels_order:
            if label in selected:
                continue
            m = metrics_by_label[label]
            if m['has_tmpl']:
                # Pure template-subtracted ink detection: immune to printed letters & brackets.
                ink_lift = m['ink_mean'] - max(ink_blank, q_ink_bg)
                ic_lift = m['ink_core'] - max(ink_blank, q_ic_bg)
                strong_partial_ink = (
                    ink_lift >= 0.065
                    and m['ink_mean'] >= ink_blank + 0.075
                    and m['ink_peak'] >= 0.30
                    and m['ink_area'] >= 0.14
                    and (ic_lift >= 0.055 or m['ink_peak'] >= 0.42)
                    and (m['ink_entropy'] >= 0.85 or m['deep_fill'] >= 0.15)
                )
                if strong_partial_ink:
                    partial_candidates.append((label, m))
                    continue
            core_lift = m['core_darkness'] - max(core_blank, q_core_bg)
            whole_lift = m['darkness'] - max(blank_base, q_bg)
            peak_lift = m['peak_darkness'] - max(peak_blank, q_peak_bg)
            has_stroke_contrast = (m['entropy'] >= 1.10 or m['deep_fill'] >= 0.15)
            has_area = (m['soft_fill'] >= 0.27 or (m['fill'] >= 0.22 and m['core_fill'] >= 0.28))
            if (
                core_lift >= 0.13
                and whole_lift >= 0.095
                and m['peak_darkness'] >= max(0.48, peak_blank + 0.16)
                and peak_lift >= 0.12
                and has_stroke_contrast
                and has_area
            ):
                partial_candidates.append((label, m))

        if not selected and partial_candidates:
            if single and len(partial_candidates) == 1:
                lbl, m = partial_candidates[0]
                distinct = (
                    (m['has_tmpl'] and (m['ink_mean'] - q_ink_second >= 0.055) and (m['ink_core'] - q_ic_second >= 0.04 or m['ink_peak'] >= 0.40))
                    or (m['core_darkness'] - q_core_second >= 0.09)
                    or (m['darkness'] - q_second >= 0.08)
                )
                if distinct:
                    selected.append(lbl)
            elif not single:
                selected.extend(lbl for lbl, _ in partial_candidates)
        elif not single and partial_candidates:
            for lbl, m in partial_candidates:
                if m['has_tmpl']:
                    if m['ink_peak'] >= max(0.36, q_ink_max * 0.55) and m['ink_core'] >= max(ink_blank + 0.10, q_ic_bg + 0.10):
                        selected.append(lbl)
                elif m['peak_darkness'] >= max(0.55, q_peak_max - 0.18) and m['core_darkness'] >= max(core_blank + 0.16, q_core_bg + 0.15):
                    selected.append(lbl)

    # 3. Adaptive light-fill recovery using sheet-level writer density profile.
    if not bitonal and filled_mean is not None and filled_mean - blank_base >= 0.07:
        adaptive_d = min(0.45, max(blank_base + 0.07, blank_base + 0.52 * (filled_mean - blank_base)))
        adaptive_c = min(
            0.46,
            max(core_blank + 0.06, core_blank + 0.50 * ((filled_core_mean or filled_mean) - core_blank)),
        )
        adaptive_ink = (
            min(0.35, max(ink_blank + 0.065, ink_blank + 0.50 * (filled_ink_mean - ink_blank)))
            if filled_ink_mean is not None and filled_ink_mean - ink_blank >= 0.07
            else None
        )
        if not selected:
            light_cands = []
            for label in labels_order:
                m = metrics_by_label[label]
                by_tmpl = (
                    m['has_tmpl']
                    and adaptive_ink is not None
                    and m['ink_mean'] >= adaptive_ink
                    and m['ink_mean'] >= q_ink_bg + 0.06
                    and m['ink_core'] >= max(ink_blank + 0.06, q_ic_bg + 0.055)
                    and m['ink_area'] >= 0.22
                )
                by_raw = (
                    m['darkness'] >= adaptive_d
                    and m['darkness'] >= q_bg + 0.07
                    and m['core_darkness'] >= adaptive_c
                    and m['core_darkness'] >= q_core_bg + 0.055
                    and (m['soft_fill'] >= 0.30 or m['faint_fill'] >= 0.42)
                )
                if by_tmpl or by_raw:
                    light_cands.append((label, m))
            if single and len(light_cands) == 1:
                lbl, m = light_cands[0]
                if (
                    (m['has_tmpl'] and (m['ink_mean'] - q_ink_second >= 0.05) and (m['ink_core'] - q_ic_second >= 0.045))
                    or ((m['darkness'] - q_second >= 0.06) and (m['core_darkness'] - q_core_second >= 0.05))
                ):
                    selected = [lbl]
            elif not single and light_cands:
                selected = [lbl for lbl, _ in light_cands]
        elif not single:
            for label in labels_order:
                if label in selected:
                    continue
                m = metrics_by_label[label]
                if (
                    m['darkness'] >= max(adaptive_d, filled_mean - 0.14)
                    and m['darkness'] >= q_bg + 0.11
                    and m['core_darkness'] >= max(adaptive_c, (filled_core_mean or filled_mean) - 0.14)
                    and (m['soft_fill'] >= 0.36 or m['faint_fill'] >= 0.48)
                ):
                    selected.append(label)

    # 4a. Neighbor spillover suppression (oversized stroke bleeding into adjacent option edge).
    if len(selected) >= 2 and len(labels_order) >= 2:
        selected_set = set(selected)
        spillover_drop = set()
        for idx, lbl in enumerate(labels_order):
            if lbl not in selected_set:
                continue
            m = metrics_by_label[lbl]
            # Check left neighbor bleeding into this option's left edge.
            if idx > 0 and labels_order[idx - 1] in selected_set:
                nb = metrics_by_label[labels_order[idx - 1]]
                if m['has_tmpl'] and nb['has_tmpl']:
                    pure_spill = (
                        nb['ink_core'] >= m['ink_core'] + 0.16
                        and nb['ink_right'] >= 0.18
                        and (m['ink_left'] - m['ink_right'] >= 0.12)
                        and m['ink_right'] <= 0.12
                        and m['ink_core'] < 0.50 * nb['ink_core']
                    )
                    compound_spill_smudge = (
                        nb['fill'] >= 0.85
                        and nb['deep_fill'] >= 0.58
                        and nb['ink_right'] >= 0.38
                        and (nb['ink_mean'] - m['ink_mean'] >= 0.20)
                        and (nb['deep_fill'] - m['deep_fill'] >= 0.25)
                        and (m['ink_left'] - m['ink_right'] >= 0.18)
                        and m['ink_core'] <= 0.65 * nb['ink_core']
                    )
                    if pure_spill or compound_spill_smudge:
                        spillover_drop.add(lbl)
                        continue
                if (
                    nb['core_darkness'] >= m['core_darkness'] + 0.14
                    and nb['darkness'] >= m['darkness'] + 0.10
                    and nb['right_darkness'] >= blank_base + 0.16
                    and (m['left_darkness'] - m['right_darkness'] >= 0.14)
                    and m['right_darkness'] <= blank_base + 0.14
                    and m['core_darkness'] < core_blank + 0.52 * max(0.0, nb['core_darkness'] - core_blank)
                ):
                    spillover_drop.add(lbl)
                    continue
            # Check right neighbor bleeding into this option's right edge.
            if idx + 1 < len(labels_order) and labels_order[idx + 1] in selected_set:
                nb = metrics_by_label[labels_order[idx + 1]]
                if m['has_tmpl'] and nb['has_tmpl']:
                    pure_spill = (
                        nb['ink_core'] >= m['ink_core'] + 0.16
                        and nb['ink_left'] >= 0.18
                        and (m['ink_right'] - m['ink_left'] >= 0.12)
                        and m['ink_left'] <= 0.12
                        and m['ink_core'] < 0.50 * nb['ink_core']
                    )
                    compound_spill_smudge = (
                        nb['fill'] >= 0.85
                        and nb['deep_fill'] >= 0.58
                        and nb['ink_left'] >= 0.38
                        and (nb['ink_mean'] - m['ink_mean'] >= 0.20)
                        and (nb['deep_fill'] - m['deep_fill'] >= 0.25)
                        and (m['ink_right'] - m['ink_left'] >= 0.18)
                        and m['ink_core'] <= 0.65 * nb['ink_core']
                    )
                    if pure_spill or compound_spill_smudge:
                        spillover_drop.add(lbl)
                        continue
                if (
                    nb['core_darkness'] >= m['core_darkness'] + 0.14
                    and nb['darkness'] >= m['darkness'] + 0.10
                    and nb['left_darkness'] >= blank_base + 0.16
                    and (m['right_darkness'] - m['left_darkness'] >= 0.14)
                    and m['left_darkness'] <= blank_base + 0.14
                    and m['core_darkness'] < core_blank + 0.52 * max(0.0, nb['core_darkness'] - core_blank)
                ):
                    spillover_drop.add(lbl)
        if spillover_drop and len(spillover_drop) < len(selected):
            selected = [lbl for lbl in selected if lbl not in spillover_drop]

    # 4b. Writer-adaptive contrast-based eraser-smudge rejection (preserves real double marks).
    if not bitonal and selected:
        heavy_sheet = filled_mean is not None and filled_mean >= max(0.54, blank_base + 0.32)
        kept = []
        for label in selected:
            m = metrics_by_label[label]
            darkness = m['darkness']
            core_d = m['core_darkness']
            peak_d = m['peak_darkness']
            deep_fill = m['deep_fill']
            fill = m['fill']

            # Compare against a clearly darker mark in the same question (heavy or moderate/light writer).
            if darkness < q_max:
                if q_max >= max(0.48, blank_base + 0.28):
                    q_cut = blank_base + 0.56 * (q_max - blank_base)
                    c_cut = core_blank + 0.62 * max(0.0, q_core_max - core_blank)
                    if (
                        (q_max - darkness >= 0.16)
                        and darkness < q_cut
                        and core_d < c_cut
                        and deep_fill < 0.42
                        and (q_peak_max - peak_d >= 0.12 or deep_fill < 0.25)
                    ):
                        continue
                    # Also reject weak template-subtracted residue when same-question peak is heavily filled.
                    if (
                        m['has_tmpl']
                        and q_ink_max >= 0.45
                        and (q_ink_max - m['ink_mean'] >= 0.28)
                        and m['ink_core'] < 0.42 * q_ic_max
                        and deep_fill < 0.40
                    ):
                        continue
                elif q_max >= max(0.28, blank_base + 0.14):
                    q_cut = blank_base + 0.52 * (q_max - blank_base)
                    if (
                        (q_max - darkness >= 0.11)
                        and darkness < q_cut
                        and deep_fill < 0.12
                        and (q_peak_max - peak_d >= 0.10)
                    ):
                        continue

            # Compare against a heavy writer's sheet-wide density (catches erased smudge left on an unanswered question).
            # Guard: never drop a genuine partial/half-filled mark that has a solid dark core (deep_fill >= 0.22).
            if heavy_sheet and filled_mean is not None and darkness < filled_mean:
                s_cut = blank_base + 0.48 * (filled_mean - blank_base)
                peak_gap = (filled_peak_mean - peak_d) if filled_peak_mean is not None else 0.0
                if (
                    (filled_mean - darkness >= 0.22)
                    and darkness < s_cut
                    and fill < 0.62
                    and deep_fill < 0.22
                    and (peak_gap >= 0.18 or peak_d < 0.75)
                ):
                    continue
            kept.append(label)
        selected = kept

    return sorted(selected)


def _read_normalized(normalized, template, side, *, bitonal=None, register_rows=False, collect_osd=False):
    """Recognize candidate number and objective selections from an already-aligned 4 px/mm page."""
    normalized = _ensure_gray(normalized)
    if compatible_omr.profile(template):
        is_bitonal = _bitonal_image(normalized) if bitonal is None else bool(bitonal)
        if collect_osd:
            return compatible_omr.read_with_osd(normalized, template, side, bitonal=is_bitonal)
        return compatible_omr.read(normalized, template, side, bitonal=is_bitonal)
    is_bitonal = _bitonal_image(normalized) if bitonal is None else bool(bitonal)
    calibrated = _resolve_calibrated_threshold(normalized, template)
    paper_level = _estimate_paper_level(normalized)

    candidate = None
    candidate_cols_osd = []
    if side == 'front' and statistics_sheet.uses_candidate_number(template):
        clen = int(template.get('candidate_length', 8))
        cand_crops_by_col = []
        cand_slot_stacks = {str(d): [] for d in range(10)}
        for column in range(clen):
            col_crops = {}
            for d in range(10):
                crop = _ink_crop(normalized, 18 + column * 6, 57 + d * 3.5, 1.1, half_height=0.75)
                col_crops[str(d)] = crop
                cand_slot_stacks[str(d)].append(crop)
            cand_crops_by_col.append(col_crops)
        cand_tmpls = {} if is_bitonal else _build_blank_templates(cand_slot_stacks, paper_level)
        cand_cols = [
            {d: _bubble_metrics(crop, 135.0, paper_level, cand_tmpls.get(d)) for d, crop in col_crops.items()}
            for col_crops in cand_crops_by_col
        ]
        cand_profile = _build_sheet_profile(cand_cols)
        digits = []
        digit_order = [str(d) for d in range(10)]
        cand_tmpls_tall = None
        for col_idx, col_m in enumerate(cand_cols):
            active_metrics = col_m
            marked = _select_contrast_marks(
                col_m,
                single=True,
                profile=cand_profile,
                bitonal=is_bitonal,
                ordered_labels=digit_order,
            )
            # If the student clearly filled the candidate grid but one single column came up blank
            # (e.g., stroke shifted slightly upward/downward near the digit box top), re-probe with
            # a slightly taller crop (0.88mm) using template subtraction.
            if not marked and not is_bitonal and cand_profile['filled_mean'] is not None:
                if cand_tmpls_tall is None:
                    tall_stacks = {str(d): [] for d in range(10)}
                    for c in range(clen):
                        for d in range(10):
                            tall_stacks[str(d)].append(_ink_crop(normalized, 18 + c * 6, 57 + d * 3.5, 1.1, half_height=0.88))
                    cand_tmpls_tall = _build_blank_templates(tall_stacks, paper_level)
                tall_col = {
                    str(d): _bubble_metrics(
                        _ink_crop(normalized, 18 + col_idx * 6, 57 + d * 3.5, 1.1, half_height=0.88),
                        135.0,
                        paper_level,
                        cand_tmpls_tall.get(str(d)),
                    )
                    for d in range(10)
                }
                marked = _select_contrast_marks(
                    tall_col,
                    single=True,
                    profile=cand_profile,
                    bitonal=False,
                    ordered_labels=digit_order,
                )
                if marked:
                    active_metrics = tall_col
            digits.append(marked[0] if len(marked) == 1 else '?')
            if collect_osd:
                col_status = 'ok' if len(marked) == 1 else ('blank' if not marked else 'multi')
                candidate_cols_osd.append({
                    'col': col_idx,
                    'hit': marked[0] if len(marked) == 1 else None,
                    'selected': marked,
                    'status': col_status,
                    'fills': [round(active_metrics[str(d)]['fill'], 2) for d in range(10)],
                })
        candidate = ''.join(digits)

    statistics_layout = template.get('statistics_mode') or (
        statistics_sheet.enabled(template) and template.get('candidate_length') == 0
    )
    page_number = 1 if side == 'front' else 2
    raw_entries = []
    choice_slot_stacks = {}
    for question in template.get('questions', []):
        if question['type'] == 'subjective':
            continue
        for region in question['regions']:
            if int(region['page']) != page_number:
                continue
            style = question.get('choice_style')
            radius = 2.6 if style == 'bracket' else 1.5 if style == 'compact' else 1.1
            half_h = 0.85 if style in ('compact', 'bracket') else 0.75
            nominal = bubbles(question, region)
            options = _registered_choice_bubbles(normalized, question, region) if register_rows else nominal
            shift_mm = round(float(options[0][2] - nominal[0][2]), 2) if (options and nominal) else 0.0
            crops = {}
            for label, x, y in options:
                crop = _ink_crop(normalized, x, y, radius, half_height=half_h)
                crops[label] = crop
                choice_slot_stacks.setdefault((style or 'default', label), []).append(crop)
            raw_entries.append((question, style, options, crops, shift_mm))

    choice_tmpls = {} if is_bitonal else _build_blank_templates(choice_slot_stacks, paper_level)
    choice_entries = []
    for question, style, options, crops, shift_mm in raw_entries:
        thresh = calibrated if style else 135.0
        metrics = {
            label: _bubble_metrics(crop, thresh, paper_level, choice_tmpls.get((style or 'default', label)))
            for label, crop in crops.items()
        }
        choice_entries.append((question, style, options, metrics, shift_mm))

    choice_profile = _build_sheet_profile([metrics for _, _, _, metrics, _ in choice_entries])

    selections = {}
    objective_osd = {}
    for question, style, options, metrics, shift_mm in choice_entries:
        ordered_labels = [label for label, _, _ in options]
        selected = _select_contrast_marks(
            metrics,
            single=(question['type'] == 'single'),
            profile=choice_profile,
            bitonal=is_bitonal,
            ordered_labels=ordered_labels,
        )
        if is_bitonal and (question['type'] == 'multiple' or not selected):
            printed_letter = style != 'statistics' and not (
                statistics_layout and style in ('compact', 'bracket')
            )
            radius = 2.6 if style == 'bracket' else 1.1 if style == 'statistics' else 1.5
            crops = [(label, _ink_crop(normalized, x, y, radius)) for label, x, y in options if label not in selected]
            weak = [label for label, crop in crops if _weak_choice(crop, printed_letter)]
            if question['type'] == 'multiple' and not printed_letter:
                recovered = [label for label, crop in crops if label not in weak and
                             _weak_choice(crop, printed_letter, bridge_gap=True)]
                if selected or len(weak) + len(recovered) >= 2:
                    weak.extend(recovered)
            if question['type'] == 'multiple' or len(weak) == 1:
                selected = sorted(selected + weak)
        selections[question['id']] = selected
        if collect_osd:
            if not selected:
                q_status = 'blank'
            elif question['type'] == 'single' and len(selected) > 1:
                q_status = 'overmark'
            elif len(selected) > 1:
                q_status = 'multi'
            else:
                q_status = 'ok'
            objective_osd[question['id']] = {
                'number': question.get('number'),
                'selected': selected,
                'shift_mm': shift_mm,
                'status': q_status,
                'bubbles': [
                    {
                        'label': lbl,
                        'x_mm': round(float(bx), 2),
                        'y_mm': round(float(by), 2),
                        'fill': round(float(metrics[lbl]['fill']), 3),
                        'hit': lbl in selected,
                    }
                    for lbl, bx, by in options
                ],
            }
    if not collect_osd:
        return candidate, selections

    read_osd = {
        'gray_strip_osd': {
            'paper_level': round(float(paper_level), 1),
            'calibrated': round(float(calibrated), 1),
        },
        'objective_osd': objective_osd,
    }
    if side == 'front' and statistics_sheet.uses_candidate_number(template):
        read_osd['candidate_osd'] = {
            'value': candidate,
            'columns': candidate_cols_osd,
        }
    if side == 'front' and statistics_sheet.uses_absence_mark(template) and template.get('layout_version', 1) >= 2:
        ax, ay = absent_position(template)
        crop = normalized[round((ay - .75) * 4):round((ay + .75) * 4), round((ax - 1.1) * 4):round((ax + 1.1) * 4)]
        abs_fill = float(np.mean(crop < 135)) if crop.size else 0.0
        read_osd['absent_osd'] = {
            'marked': bool(abs_fill > 0.45),
            'fill': round(abs_fill, 3),
            'x_mm': round(float(ax), 2),
            'y_mm': round(float(ay), 2),
        }
    return candidate, selections, read_osd


def read_with_osd(normalized, template, side, *, bitonal=None, base_osd=None):
    """Read marks and attach compact detailed OSD blocks (candidate/absent/objective/gray_strip)."""
    if compatible_omr.profile(template):
        is_bitonal = _bitonal_image(normalized) if bitonal is None else bool(bitonal)
        return compatible_omr.read_with_osd(normalized, template, side, bitonal=is_bitonal, base_osd=base_osd)
    candidate, selections, read_osd = _read_normalized(normalized, template, side, bitonal=bitonal, collect_osd=True)
    is_bitonal = _bitonal_image(normalized) if bitonal is None else bool(bitonal)
    recoverable = {
        q['id'] for q in template.get('questions', [])
        if q.get('choice_style') == 'compact' and selections.get(q['id']) == []
    }
    if not is_bitonal and recoverable:
        gray = _ensure_gray(normalized)
        page_number = 1 if side == 'front' else 2
        anchored = {
            q['id'] for q in template['questions'] if q['id'] in recoverable
            for region in q['regions'] if int(region['page']) == page_number
            and _registered_choice_bubbles(gray, q, region) != bubbles(q, region)
        }
        if anchored:
            _, recovered, rec_osd = _read_normalized(gray, template, side, bitonal=False, register_rows=True, collect_osd=True)
            for identifier in anchored:
                selections[identifier] = recovered[identifier]
                if identifier in rec_osd.get('objective_osd', {}):
                    read_osd['objective_osd'][identifier] = rec_osd['objective_osd'][identifier]
    merged_osd = {**(base_osd or {}), **read_osd}
    return candidate, selections, merged_osd


def recognize_normalized(normalized, template, side, *, bitonal=None):
    """Read the saved geometry, then recover blank compact rows from print anchors.

    Registration only supplies missing selections. Existing marks, candidate IDs,
    bitonal recovery and non-compact layouts retain their original interpretation.
    """
    candidate, selections = _read_normalized(normalized, template, side, bitonal=bitonal)
    is_bitonal = _bitonal_image(normalized) if bitonal is None else bool(bitonal)
    recoverable = {
        q['id'] for q in template.get('questions', [])
        if q.get('choice_style') == 'compact' and selections.get(q['id']) == []
    }
    if is_bitonal or not recoverable or compatible_omr.profile(template):
        return candidate, selections
    gray = _ensure_gray(normalized)
    page_number = 1 if side == 'front' else 2
    anchored = {
        q['id'] for q in template['questions'] if q['id'] in recoverable
        for region in q['regions'] if int(region['page']) == page_number
        and _registered_choice_bubbles(gray, q, region) != bubbles(q, region)
    }
    if anchored:
        _, recovered = _read_normalized(gray, template, side, bitonal=False, register_rows=True)
        for identifier in anchored:
            selections[identifier] = recovered[identifier]
    return candidate, selections


def recognize_with_osd(image, template, side, corners=None):
    image = _to_uint8(image)
    bitonal = _bitonal_image(image)
    mode = resolve_fiducial_mode(template)
    is_ext = bool(compatible_omr.profile(template))
    if corners is not None:
        if is_ext:
            normalized = compatible_omr.normalize(image, template, side, corners)
            base_osd = {
                'version': int(template.get('layout_version', 4) or 4),
                'positioning_mode': mode,
                'paper': template.get('paper', 'A4'),
                'sides': int(template.get('sides', 1) or 1),
                'expected_side': side,
                'detected_side': side,
                'detected_page': 1 if side == 'front' else 2,
                'rotated_180': False,
                'skew_deg': 0.0,
            }
            return (normalized, *compatible_omr.read_with_osd(normalized, template, side, bitonal=bitonal, base_osd=base_osd))
        normalized = manual_align(image, template, corners)
        base_osd = {
            'version': int(template.get('layout_version', 4) or 4),
            'positioning_mode': mode,
            'paper': template.get('paper', 'A4'),
            'sides': int(template.get('sides', 1) or 1),
            'expected_side': side,
            'detected_side': side,
            'detected_page': 1 if side == 'front' else 2,
            'rotated_180': False,
            'skew_deg': 0.0,
        }
        candidate, selections, osd = read_with_osd(normalized, template, side, bitonal=bitonal, base_osd=base_osd)
        return normalized, candidate, selections, osd
    if mode == 'simple_5pt':
        normalized, base_osd = normalize_5pt_scan(image, template, expected_side=side)
        if is_ext:
            candidate, selections, osd = compatible_omr.read_with_osd(normalized, template, side, bitonal=bitonal, base_osd=base_osd)
        else:
            candidate, selections, osd = read_with_osd(normalized, template, side, bitonal=bitonal, base_osd=base_osd)
        return normalized, candidate, selections, osd
    if is_ext and mode == 'anchors':
        normalized, base_osd = compatible_omr.normalize_with_osd(image, template, side)
        candidate, selections, osd = compatible_omr.read_with_osd(normalized, template, side, bitonal=bitonal, base_osd=base_osd)
        return normalized, candidate, selections, osd
    if is_ext and mode == 'v4' and not omr_v4.is_v4(template):
        normalized, base_osd = compatible_omr.normalize_with_osd(image, template, side)
        candidate, selections, osd = compatible_omr.read_with_osd(normalized, template, side, bitonal=bitonal, base_osd=base_osd)
        return normalized, candidate, selections, osd
    normalized, base_osd = normalize_scan_with_osd(image, template, side)
    if is_ext:
        candidate, selections, osd = compatible_omr.read_with_osd(normalized, template, side, bitonal=bitonal, base_osd=base_osd)
    else:
        candidate, selections, osd = read_with_osd(normalized, template, side, bitonal=bitonal, base_osd=base_osd)
    return normalized, candidate, selections, osd


def recognize(image, template, side, corners=None):
    normalized, candidate, selections, _osd = recognize_with_osd(image, template, side, corners=corners)
    return normalized, candidate, selections
