"""Shared image recognition used by server recovery and the desktop worker."""
import math
from io import BytesIO
from itertools import product
import cv2
import numpy as np
import zxingcpp
from PIL import Image
from . import compatible_omr, statistics_sheet
from .geometry import dimensions, manual_binding, notice_enabled, notice_geometry, panels

ABSENT_X, ABSENT_Y = 124, 45
ENGINE_VERSION = "omp-omr-3"
MAX_WORKING_PIXELS = 40_000_000
MAX_CAPTURE_PIXELS = 80_000_000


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


def decode(data,template=None):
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
    image=cv2.imdecode(array,cv2.IMREAD_GRAYSCALE)
    if image is None or image.size > MAX_CAPTURE_PIXELS:
        raise ValueError('图片无效或尺寸不受支持')
    if image.size > MAX_WORKING_PIXELS:
        scale = math.sqrt(MAX_WORKING_PIXELS / image.size)
        interpolation = cv2.INTER_NEAREST if _bitonal_image(image) else cv2.INTER_AREA
        image = cv2.resize(image, (int(image.shape[1] * scale), int(image.shape[0] * scale)), interpolation=interpolation)
    if template and compatible_omr.profile(template):
        return image, ''
    if template and manual_binding(template):
        width,height=dimensions(template)
        if (image.shape[1]>image.shape[0]) != (width>height):image=cv2.rotate(image,cv2.ROTATE_90_CLOCKWISE)
        return image,''
    barcodes=zxingcpp.read_barcodes(image,formats=zxingcpp.BarcodeFormat.QRCode)
    native={b.text:b for b in barcodes if b.text.startswith('OMP1:')}
    if len(native)>1:return image,'OMP1:AMBIGUOUS'
    if native:
        selected=next(iter(native.values()))
        turns=round(selected.orientation/90)
        return (np.ascontiguousarray(np.rot90(image,turns)) if turns else image),selected.text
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
        return (np.ascontiguousarray(np.rot90(image,turns)) if turns else image),value
    if barcodes:
        selected=barcodes[0];turns=round(selected.orientation/90)
        return (np.ascontiguousarray(np.rot90(image,turns)) if turns else image),selected.text
    return image,''


def align(image,template):
    width,height=dimensions(template)
    ih,iw=image.shape
    pixels_per_mm=np.array([iw/width,ih/height])
    rw,rh=np.ceil(np.minimum([width*.16,height*.16],40)*pixels_per_mm).astype(int)
    corners=[]
    for x,y in ((0,0),(iw-rw,0),(iw-rw,ih-rh),(0,ih-rh)):
        roi=image[y:y+rh,x:x+rw]
        _,_,stats,centres=cv2.connectedComponentsWithStats(np.uint8(roi<=90))
        candidates=[]
        for (left,top,w,h,area),centre in zip(stats[1:],centres[1:]):
            bw,bh=np.array([w,h])/pixels_per_mm
            if (left>0 and top>0 and left+w<rw and top+h<rh and
                    2.5<=bw<=6.5 and 2.5<=bh<=6.5 and .6<=bw/bh<=1.6 and area>=.7*w*h):
                candidates.append((centre+[x,y])/pixels_per_mm)
        if not candidates:raise ValueError('四角定位标记不完整')
        if len(candidates)>8:raise ValueError('角区方块过多，请核对原图')
        corners.append(candidates)

    # A reduced print may be offset on the glass. Match the shape of the
    # entire frame independently of that offset, including opposing edges.
    best_error=second_error=math.inf
    chosen=None
    for tl,tr,br,bl in product(*corners):
        across=((tr-tl)+(br-bl))/2
        down=((bl-tl)+(br-tr))/2
        sx,sy=across[0]/(width-14),down[1]/(height-14)
        if not (.76<sx<1.12 and .76<sy<1.12 and abs(sx-sy)<.1):continue
        if abs(across[1])>.15*across[0] or abs(down[0])>.15*down[1]:continue
        closure=np.linalg.norm(tl+br-tr-bl)
        if closure>min(width,height)*.025:continue
        skew=abs(np.dot(across,down))/(np.linalg.norm(across)*np.linalg.norm(down))
        if skew>.10:continue
        error=closure+min(width,height)*(abs(sx-sy)+skew)
        if error<best_error:
            chosen=np.float32(np.array([tl,tr,br,bl])*pixels_per_mm)
            second_error,best_error=best_error,error
        elif error<second_error:
            second_error=error
    if chosen is None:raise ValueError('四角标记与题卡定位框不一致，请核对原图')
    if second_error-best_error<1:raise ValueError('存在多组可能的四角标记，请核对原图')
    target=np.float32([[7,7],[width-7,7],[width-7,height-7],[7,height-7]])*4
    transform=cv2.getPerspectiveTransform(chosen,target)
    return cv2.warpPerspective(image,transform,(width*4,height*4),borderValue=255)


def manual_align(image,template,corners):
    if not isinstance(corners,list) or len(corners)!=4:raise ValueError('请按左上、右上、右下、左下顺序选择四点')
    ih,iw=image.shape
    try:points=np.array([[p['x'],p['y']] for p in corners],dtype=np.float32)
    except (KeyError,TypeError,ValueError):raise ValueError('定位点无效')
    if points.shape!=(4,2) or not np.isfinite(points).all() or (points<0).any() or (points[:,0]>=iw).any() or (points[:,1]>=ih).any():raise ValueError('定位点超出原图')
    contour=points.reshape(4,1,2)
    if not cv2.isContourConvex(contour) or cv2.contourArea(contour,oriented=True)<iw*ih*.15:raise ValueError('定位点顺序或范围无效，请依次选择四个定位方块中心')
    width,height=dimensions(template)
    target=np.array([[7,7],[width-7,7],[width-7,height-7],[7,height-7]],dtype=np.float32)*4
    transform=cv2.getPerspectiveTransform(points,target)
    if not np.isfinite(transform).all():raise ValueError('无法计算校正位置')
    return cv2.warpPerspective(image,transform,(width*4,height*4),borderValue=255)


def absent_mark(normalized,side,template=None):
    if template and not statistics_sheet.uses_absence_mark(template):return False
    if template and compatible_omr.profile(template):
        return compatible_omr.absent(normalized, template, side)
    if side!='front':return False
    if template is not None and template.get('layout_version',1)<2:return False
    x,y=absent_position(template)
    crop=normalized[round((y-.75)*4):round((y+.75)*4),round((x-1.1)*4):round((x+1.1)*4)]
    return bool(crop.size and np.mean(crop<135)>.45)


def normalize_scan(image, template, side):
    """Use printed fiducials and the calibration strip before interpreting answers."""
    if not manual_binding(template):
        return align(image, template)
    width, height = dimensions(template)
    if (image.shape[1] > image.shape[0]) != (width > height):
        image = cv2.rotate(image, cv2.ROTATE_90_CLOCKWISE)
    aligned = align(image, template)
    def has_strip(page):
        levels = [float(np.median(page[25:29, (width-43+i*5)*4:(width-41+i*5)*4])) for i in range(5)]
        return levels[0]-levels[-1] > 60 and all(a >= b-12 for a,b in zip(levels, levels[1:]))
    # Template coordinates are measured from the paper edges. Rotate about
    # the paper centre so x mm maps to (width-x) mm, even at 4 pixels/mm.
    h,w=aligned.shape
    reverse=cv2.warpAffine(aligned,np.float32([[-1,0,w],[0,-1,h]]),(w,h),
                           flags=cv2.INTER_NEAREST,borderValue=255)
    upright, inverted = has_strip(aligned), has_strip(reverse)
    if upright != inverted:
        return aligned if upright else reverse
    if side == 'front' and statistics_sheet.uses_candidate_number(template):
        # The ten preprinted digit boxes are present even on an unfilled card.
        def grid_score(page):
            return sum(np.count_nonzero(page[round((57+d*3.5)*4)-4:round((57+d*3.5)*4)+5,
                       (18+c*6)*4-8:(18+c*6)*4+9] < 150)
                       for c in range(template.get('candidate_length',8)) for d in range(10))
        a,b = grid_score(aligned),grid_score(reverse)
        if max(a,b)>100 and max(a,b)>2*min(a,b):
            return aligned if a>b else reverse
    raise ValueError('无法可靠确定纸面方向，请核对原图')


def _bitonal_image(image):
    """Inspect the source levels before alignment interpolates black and white pixels."""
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


def _ink_crop(page, x, y, radius):
    return page[round((y-.75)*4):round((y+.75)*4), round((x-radius)*4):round((x+radius)*4)]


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


def _bubble_metrics(crop, calibrated, paper_level=245.0):
    """Measure continuous ink darkness, calibrated fill ratio, soft fill, and dark core."""
    if not crop.size:
        return 0.0, 0.0, 0.0, 0.0
    bg = max(180.0, float(paper_level))
    fill = float(np.mean(crop < calibrated))
    soft_thresh = max(float(calibrated) + 25.0, min(200.0, bg - 45.0))
    soft_fill = float(np.mean(crop < soft_thresh))
    deep_fill = float(np.mean(crop < min(105.0, float(calibrated) - 20.0)))
    darkness = float(np.mean(np.clip((bg - crop.astype(np.float32)) / bg, 0.0, 1.0)))
    return fill, darkness, soft_fill, deep_fill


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
        if manual_binding(template):
            samples.append([float(np.median(normalized[25:29, round((width - 43 + i * 5) * 4):round((width - 41 + i * 5) * 4)])) for i in range(5)])
        samples.append([float(np.median(normalized[round((height - 33) * 4):round((height - 30) * 4), round((63 + i * 8) * 4):round((67 + i * 8) * 4)])) for i in range(5)])
        for levels in samples:
            if levels[0] - levels[4] > 60 and all(a >= b - 12 for a, b in zip(levels, levels[1:])):
                # Bitonal scans can preserve the strip's direction while merging its lightest patches.
                if levels[0] - levels[1] > 20:
                    calibrated = (levels[0] + levels[1]) / 2.0
                break
    return calibrated


def _select_contrast_marks(metrics_by_label, *, single, blank_base, filled_mean, bitonal):
    """Select filled options using relative contrast (eraser rejection) and adaptive mean density."""
    if not metrics_by_label:
        return []
    darknesses = [m[1] for m in metrics_by_label.values()]
    sorted_d = sorted(darknesses, reverse=True)
    q_max = sorted_d[0]
    q_second = sorted_d[1] if len(sorted_d) > 1 else 0.0
    q_bg = float(np.median(sorted_d[1:])) if len(sorted_d) > 1 else blank_base
    min_dark_floor = max(0.30, blank_base + 0.14)

    # 1. Primary candidates: clear marks under calibrated fill & darkness floor.
    selected = []
    for label, (fill, darkness, soft_fill, deep_fill) in metrics_by_label.items():
        if fill > 0.45 and (bitonal or darkness >= min_dark_floor):
            selected.append(label)

    # 2. Adaptive light-fill recovery using sheet-level mean filled density.
    if not bitonal and filled_mean is not None and filled_mean - blank_base >= 0.16:
        adaptive_thresh = max(blank_base + 0.15, blank_base + 0.58 * (filled_mean - blank_base))
        adaptive_thresh = min(adaptive_thresh, 0.46)
        if not selected:
            candidates = [
                (label, darkness)
                for label, (fill, darkness, soft_fill, deep_fill) in metrics_by_label.items()
                if darkness >= adaptive_thresh and darkness >= q_bg + 0.13 and soft_fill >= 0.36
            ]
            if single and len(candidates) == 1:
                if candidates[0][1] - q_second >= 0.10:
                    selected = [candidates[0][0]]
            elif not single and candidates:
                selected = [label for label, _ in candidates]
        elif not single:
            # Recover an additional light mark on a multiple-choice question if it matches sheet density.
            for label, (fill, darkness, soft_fill, deep_fill) in metrics_by_label.items():
                if label in selected:
                    continue
                if darkness >= max(adaptive_thresh, filled_mean - 0.14) and darkness >= q_bg + 0.14 and soft_fill >= 0.40:
                    selected.append(label)

    # 3. Contrast-based eraser-smudge rejection (keep real double-marks intact).
    if not bitonal and selected:
        ref_sheet = filled_mean if (filled_mean is not None and filled_mean >= max(0.55, blank_base + 0.32)) else None
        kept = []
        for label in selected:
            fill, darkness, soft_fill, deep_fill = metrics_by_label[label]
            # Compare against a clearly darker mark in the same question.
            if q_max >= max(0.50, blank_base + 0.30) and darkness < q_max:
                q_cut = blank_base + 0.56 * (q_max - blank_base)
                if (q_max - darkness >= 0.18) and darkness < q_cut and deep_fill < 0.42:
                    continue
            # Compare against the sheet's strong filled density (catches erased smudge on blank or alternate option).
            if ref_sheet is not None and darkness < ref_sheet:
                s_cut = blank_base + 0.48 * (ref_sheet - blank_base)
                if (ref_sheet - darkness >= 0.22) and darkness < s_cut and fill < 0.62 and deep_fill < 0.36:
                    continue
            kept.append(label)
        selected = kept

    return sorted(selected)


def recognize_normalized(normalized, template, side, *, bitonal=None):
    """Recognize candidate number and objective selections from an already-aligned 4 px/mm page."""
    if compatible_omr.profile(template):
        is_bitonal = _bitonal_image(normalized) if bitonal is None else bool(bitonal)
        return compatible_omr.read(normalized, template, side, bitonal=is_bitonal)
    is_bitonal = _bitonal_image(normalized) if bitonal is None else bool(bitonal)
    calibrated = _resolve_calibrated_threshold(normalized, template)
    paper_level = _estimate_paper_level(normalized)

    def option_metrics(x, y, style=None):
        radius = 2.6 if style == 'bracket' else 1.5 if style == 'compact' else 1.1
        crop = _ink_crop(normalized, x, y, radius)
        thresh = calibrated if style else 135.0
        return _bubble_metrics(crop, thresh, paper_level)

    candidate = None
    if side == 'front' and statistics_sheet.uses_candidate_number(template):
        cand_cols = []
        all_cand_d = []
        for column in range(int(template.get('candidate_length', 8))):
            col_m = {str(d): option_metrics(18 + column * 6, 57 + d * 3.5) for d in range(10)}
            cand_cols.append(col_m)
            all_cand_d.extend(m[1] for m in col_m.values())
        cand_blank = float(np.clip(np.percentile(all_cand_d, 40), 0.05, 0.26)) if all_cand_d else 0.14
        cand_peaks = []
        for col_m in cand_cols:
            ds = sorted((m[1] for m in col_m.values()), reverse=True)
            if ds and ds[0] >= max(0.32, cand_blank + 0.16) and (len(ds) == 1 or ds[0] - ds[1] >= 0.12):
                cand_peaks.append(ds[0])
        cand_mean = float(np.median(cand_peaks)) if len(cand_peaks) >= 3 else None
        digits = []
        for col_m in cand_cols:
            marked = _select_contrast_marks(col_m, single=True, blank_base=cand_blank, filled_mean=cand_mean, bitonal=is_bitonal)
            digits.append(marked[0] if len(marked) == 1 else '?')
        candidate = ''.join(digits)

    statistics_layout = template.get('statistics_mode') or (
        statistics_sheet.enabled(template) and template.get('candidate_length') == 0
    )
    page_number = 1 if side == 'front' else 2
    choice_entries = []
    all_choice_darkness = []
    for question in template.get('questions', []):
        if question['type'] == 'subjective':
            continue
        for region in question['regions']:
            if int(region['page']) != page_number:
                continue
            style = question.get('choice_style')
            options = bubbles(question, region)
            metrics = {label: option_metrics(x, y, style) for label, x, y in options}
            choice_entries.append((question, style, options, metrics))
            all_choice_darkness.extend(m[1] for m in metrics.values())

    blank_base = float(np.clip(np.percentile(all_choice_darkness, 35), 0.06, 0.25)) if all_choice_darkness else 0.14
    filled_samples = []
    for _, _, _, metrics in choice_entries:
        ds = sorted((m[1] for m in metrics.values()), reverse=True)
        if not ds:
            continue
        q_bg = float(np.median(ds[1:])) if len(ds) > 1 else blank_base
        if ds[0] >= max(0.32, blank_base + 0.16) and ds[0] - q_bg >= 0.14:
            filled_samples.append(ds[0])
    filled_mean = float(np.median(filled_samples)) if len(filled_samples) >= 3 else None

    selections = {}
    for question, style, options, metrics in choice_entries:
        selected = _select_contrast_marks(
            metrics,
            single=(question['type'] == 'single'),
            blank_base=blank_base,
            filled_mean=filled_mean,
            bitonal=is_bitonal,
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
    return candidate, selections


def recognize(image, template, side, corners=None):
    bitonal = _bitonal_image(image)
    if compatible_omr.profile(template):
        normalized = compatible_omr.normalize(image, template, side, corners)
        candidate, selections = compatible_omr.read(normalized, template, side, bitonal=bitonal)
        return normalized, candidate, selections
    normalized = manual_align(image, template, corners) if corners is not None else normalize_scan(image, template, side)
    candidate, selections = recognize_normalized(normalized, template, side, bitonal=bitonal)
    return normalized, candidate, selections
