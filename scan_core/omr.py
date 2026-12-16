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


def _ink_crop(page, x, y, radius, half_height=0.75):
    return page[round((y - half_height) * 4):round((y + half_height) * 4), round((x - radius) * 4):round((x + radius) * 4)]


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


def _bubble_metrics(crop, calibrated, paper_level=245.0):
    """Measure multi-zone darkness, fill ratios, peak stroke depth, and pixel entropy.

    Returns a dict with:
      fill: fraction < calibrated
      darkness: whole-box mean normalized darkness
      soft_fill: fraction < soft threshold (captures light fills)
      faint_fill: fraction meaningfully darker than paper (captures very faint fills)
      deep_fill: fraction < deep threshold (dense pencil core)
      core_darkness: central 60% width mean darkness (immune to neighbor spillover)
      core_fill: central 60% width soft-fill fraction
      peak_darkness: mean darkness of darkest 22% pixels (captures partial/circled marks)
      entropy: 8-bin Shannon entropy of normalized darkness
      left_darkness: left 30% edge mean darkness (for neighbor spillover detection)
      right_darkness: right 30% edge mean darkness (for neighbor spillover detection)
    """
    if not crop.size:
        return {
            'fill': 0.0, 'darkness': 0.0, 'soft_fill': 0.0, 'faint_fill': 0.0, 'deep_fill': 0.0,
            'core_darkness': 0.0, 'core_fill': 0.0, 'peak_darkness': 0.0, 'entropy': 0.0,
            'left_darkness': 0.0, 'right_darkness': 0.0,
        }
    bg = max(180.0, float(paper_level))
    crop_f = crop.astype(np.float32)
    dark_map = np.clip((bg - crop_f) / bg, 0.0, 1.0)
    fill = float(np.mean(crop < calibrated))
    soft_thresh = max(float(calibrated) + 28.0, min(208.0, bg - 38.0))
    soft_fill = float(np.mean(crop < soft_thresh))
    faint_thresh = min(226.0, bg - 24.0)
    faint_fill = float(np.mean(crop < faint_thresh))
    deep_fill = float(np.mean(crop < min(105.0, float(calibrated) - 20.0)))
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


def _build_sheet_profile(metric_groups):
    """Estimate blank baselines and writer-level filled density/peak across a set of questions or columns."""
    all_d = [m['darkness'] for grp in metric_groups for m in grp.values()]
    all_core = [m['core_darkness'] for grp in metric_groups for m in grp.values()]
    all_peak = [m['peak_darkness'] for grp in metric_groups for m in grp.values()]
    blank_base = float(np.clip(np.percentile(all_d, 35), 0.05, 0.25)) if all_d else 0.14
    core_blank = float(np.clip(np.percentile(all_core, 35), 0.05, 0.28)) if all_core else 0.14
    peak_blank = float(np.clip(np.percentile(all_peak, 35), 0.12, 0.58)) if all_peak else 0.30

    filled_d, filled_core, filled_peak = [], [], []
    for grp in metric_groups:
        items = list(grp.values())
        if not items:
            continue
        ordered = sorted(items, key=lambda m: (m['core_darkness'], m['darkness']), reverse=True)
        top = ordered[0]
        rest = ordered[1:]
        q_bg_d = float(np.median([m['darkness'] for m in rest])) if rest else blank_base
        q_bg_c = float(np.median([m['core_darkness'] for m in rest])) if rest else core_blank
        # Accept both standard fills and consistently light fills that clearly stand out within the question.
        strong_normal = top['darkness'] >= max(0.30, blank_base + 0.15) and (top['darkness'] - q_bg_d >= 0.12)
        consistent_light = (
            top['darkness'] >= blank_base + 0.07
            and top['core_darkness'] >= core_blank + 0.065
            and (top['darkness'] - q_bg_d >= 0.07)
            and (top['core_darkness'] - q_bg_c >= 0.06)
            and (top['soft_fill'] >= 0.30 or top['faint_fill'] >= 0.42)
        )
        if strong_normal or consistent_light:
            filled_d.append(top['darkness'])
            filled_core.append(top['core_darkness'])
            filled_peak.append(top['peak_darkness'])

    min_samples = 3
    filled_mean = float(np.median(filled_d)) if len(filled_d) >= min_samples else None
    filled_core_mean = float(np.median(filled_core)) if len(filled_core) >= min_samples else None
    filled_peak_mean = float(np.median(filled_peak)) if len(filled_peak) >= min_samples else None
    return {
        'blank_base': blank_base,
        'core_blank': core_blank,
        'peak_blank': peak_blank,
        'filled_mean': filled_mean,
        'filled_core_mean': filled_core_mean,
        'filled_peak_mean': filled_peak_mean,
    }


def _select_contrast_marks(metrics_by_label, *, single, profile, bitonal, ordered_labels=None):
    """Select filled options using multi-zone contrast, entropy/peak partial-fill recovery,
    neighbor spillover suppression, and writer-adaptive eraser-smudge rejection.
    """
    if not metrics_by_label:
        return []
    labels_order = list(ordered_labels) if ordered_labels else list(metrics_by_label.keys())
    blank_base = profile['blank_base']
    core_blank = profile['core_blank']
    peak_blank = profile['peak_blank']
    filled_mean = profile['filled_mean']
    filled_core_mean = profile['filled_core_mean']
    filled_peak_mean = profile['filled_peak_mean']

    darknesses = [m['darkness'] for m in metrics_by_label.values()]
    cores = [m['core_darkness'] for m in metrics_by_label.values()]
    peaks = [m['peak_darkness'] for m in metrics_by_label.values()]
    sorted_d = sorted(darknesses, reverse=True)
    sorted_c = sorted(cores, reverse=True)
    sorted_p = sorted(peaks, reverse=True)
    q_max = sorted_d[0]
    q_second = sorted_d[1] if len(sorted_d) > 1 else 0.0
    q_bg = float(np.median(sorted_d[1:])) if len(sorted_d) > 1 else blank_base
    q_core_max = sorted_c[0]
    q_core_second = sorted_c[1] if len(sorted_c) > 1 else 0.0
    q_core_bg = float(np.median(sorted_c[1:])) if len(sorted_c) > 1 else core_blank
    q_peak_max = sorted_p[0]
    q_peak_bg = float(np.median(sorted_p[1:])) if len(sorted_p) > 1 else peak_blank

    min_dark_floor = max(0.28, blank_base + 0.13)

    # 1. Primary candidates: clear marks under calibrated fill & darkness floor.
    selected = []
    for label in labels_order:
        m = metrics_by_label[label]
        if m['fill'] > 0.45 and (bitonal or m['darkness'] >= min_dark_floor):
            selected.append(label)

    # 2. Partial / circled / half-filled stroke recovery (grayscale):
    #    Catches marks that cover only part of the bracket (fill 0.22..0.45) but have dense
    #    localized ink (high peak_darkness + strong core contrast + non-uniform stroke entropy).
    if not bitonal:
        partial_candidates = []
        for label in labels_order:
            if label in selected:
                continue
            m = metrics_by_label[label]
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
                # Reject if this option looks purely like spillover from an already-stronger neighbor.
                partial_candidates.append((label, m))

        if not selected and partial_candidates:
            if single and len(partial_candidates) == 1:
                lbl, m = partial_candidates[0]
                if (m['core_darkness'] - q_core_second >= 0.09) or (m['darkness'] - q_second >= 0.08):
                    selected.append(lbl)
            elif not single:
                selected.extend(lbl for lbl, _ in partial_candidates)
        elif not single and partial_candidates:
            # In multi-choice, also recover a genuinely partial mark that rivals the sheet/question peak.
            for lbl, m in partial_candidates:
                if m['peak_darkness'] >= max(0.55, q_peak_max - 0.18) and m['core_darkness'] >= max(core_blank + 0.16, q_core_bg + 0.15):
                    selected.append(lbl)

    # 3. Adaptive light-fill recovery using sheet-level writer density profile.
    if not bitonal and filled_mean is not None and filled_mean - blank_base >= 0.07:
        adaptive_d = min(0.45, max(blank_base + 0.07, blank_base + 0.52 * (filled_mean - blank_base)))
        adaptive_c = min(
            0.46,
            max(core_blank + 0.06, core_blank + 0.50 * ((filled_core_mean or filled_mean) - core_blank)),
        )
        if not selected:
            light_cands = []
            for label in labels_order:
                m = metrics_by_label[label]
                if (
                    m['darkness'] >= adaptive_d
                    and m['darkness'] >= q_bg + 0.07
                    and m['core_darkness'] >= adaptive_c
                    and m['core_darkness'] >= q_core_bg + 0.055
                    and (m['soft_fill'] >= 0.30 or m['faint_fill'] >= 0.42)
                ):
                    light_cands.append((label, m))
            if single and len(light_cands) == 1:
                lbl, m = light_cands[0]
                if (m['darkness'] - q_second >= 0.06) and (m['core_darkness'] - q_core_second >= 0.05):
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
                elif q_max >= max(0.28, blank_base + 0.14):
                    # Light writer: eraser residue is much fainter than the writer's light stroke.
                    q_cut = blank_base + 0.52 * (q_max - blank_base)
                    if (
                        (q_max - darkness >= 0.11)
                        and darkness < q_cut
                        and deep_fill < 0.12
                        and (q_peak_max - peak_d >= 0.10)
                    ):
                        continue

            # Compare against a heavy writer's sheet-wide density (catches erased smudge left on an unanswered question).
            if heavy_sheet and filled_mean is not None and darkness < filled_mean:
                s_cut = blank_base + 0.48 * (filled_mean - blank_base)
                peak_gap = (filled_peak_mean - peak_d) if filled_peak_mean is not None else 0.0
                if (
                    (filled_mean - darkness >= 0.22)
                    and darkness < s_cut
                    and fill < 0.62
                    and deep_fill < 0.34
                    and (peak_gap >= 0.16 or deep_fill < 0.20)
                ):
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
        half_h = 0.85 if style in ('compact', 'bracket') else 0.75
        crop = _ink_crop(normalized, x, y, radius, half_height=half_h)
        thresh = calibrated if style else 135.0
        return _bubble_metrics(crop, thresh, paper_level)

    candidate = None
    if side == 'front' and statistics_sheet.uses_candidate_number(template):
        cand_cols = []
        for column in range(int(template.get('candidate_length', 8))):
            col_m = {str(d): option_metrics(18 + column * 6, 57 + d * 3.5) for d in range(10)}
            cand_cols.append(col_m)
        cand_profile = _build_sheet_profile(cand_cols)
        digits = []
        digit_order = [str(d) for d in range(10)]
        for col_m in cand_cols:
            marked = _select_contrast_marks(
                col_m,
                single=True,
                profile=cand_profile,
                bitonal=is_bitonal,
                ordered_labels=digit_order,
            )
            digits.append(marked[0] if len(marked) == 1 else '?')
        candidate = ''.join(digits)

    statistics_layout = template.get('statistics_mode') or (
        statistics_sheet.enabled(template) and template.get('candidate_length') == 0
    )
    page_number = 1 if side == 'front' else 2
    choice_entries = []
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

    choice_profile = _build_sheet_profile([metrics for _, _, _, metrics in choice_entries])

    selections = {}
    for question, style, options, metrics in choice_entries:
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
