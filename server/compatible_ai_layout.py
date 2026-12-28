"""Validate external AI proposals and assemble compatible answer-card drafts."""
from copy import deepcopy
from math import isfinite
from uuid import uuid4

import cv2
import numpy as np

from . import compatible_omr as omr
from scan_core import omr_v4
from .ai_question_units import check_subjective_unit_overlap, major_subjective_label, subjective_unit_range
from .compatible_templates import (
    _anchor_exclusions, _boxes_overlap, ensure_distinctive_anchor, prep_dimensions,
    suggest_anchors, suggest_regions,
)
from .statistics_sheet import uses_candidate_number
from .template_checks import issues

BOX_FIELDS = ('x', 'y', 'width', 'height')
ROTATIONS = (0, 90, 180, 270)
MAX_REGIONS = 1000


def _number(value, minimum, maximum, label):
    if type(value) not in (int, float) or not minimum <= value <= maximum or not isfinite(value):
        raise ValueError(label)
    return value


def _image(content):
    if not content:
        raise ValueError('找不到校准图片')
    image = cv2.imdecode(np.frombuffer(content, np.uint8), cv2.IMREAD_GRAYSCALE)
    if image is None or min(image.shape) < 2:
        raise ValueError('无法解码校准图片')
    return image


def _png(image):
    success, content = cv2.imencode('.png', image)
    if not success:
        raise ValueError('无法生成校正图')
    return content.tobytes()


def calibrate_sample(source: bytes, paper, corners, rotation, grayscale) -> bytes:
    """Warp the exact downloaded image from clockwise, top-left-first unit coordinates."""
    if type(rotation) is not int or rotation not in ROTATIONS:
        raise ValueError('请选择明确的顺时针方向：0、90、180 或 270 度')
    if not isinstance(corners, list) or len(corners) != 4:
        raise ValueError('请提交左上、右上、右下、左下四个纸角')
    image = _image(source)
    height, width = image.shape
    raw_points = []
    for point in corners:
        if not isinstance(point, list) or len(point) != 2:
            raise ValueError('四角坐标须为 [x,y]')
        x, y = (_number(v, 0, 1000, '四角坐标须位于 0 至 1000') for v in point)
        raw_points.append([x * (width - 1) / 1000, y * (height - 1) / 1000])
    top_left, top_right, bottom_right, bottom_left = raw_points
    if (top_left[0] + bottom_left[0] >= top_right[0] + bottom_right[0]
            or top_left[1] + top_right[1] >= bottom_left[1] + bottom_right[1]):
        raise ValueError('请按原图左上、右上、右下、左下顺序提交纸角')
    first = (-rotation // 90) % 4
    points = raw_points[first:] + raw_points[:first]
    page = omr.warp(image, points, *prep_dimensions(paper))
    return _png(omr.grayscale(page) if grayscale else page)


def merge_calibrated(images: list[bytes], paper) -> tuple[bytes, int]:
    """Combine matched samples of one face using the existing calibration references."""
    if not 1 <= len(images) <= 5:
        raise ValueError('同面须包含 1 至 5 张校正样张')
    width, height = prep_dimensions(paper)
    pages = [_image(image) for image in images]
    if any(page.shape != (height, width) for page in pages):
        raise ValueError('校正样张尺寸与纸型不符')
    if len(pages) == 1:
        return images[0], 1
    reference = omr.grayscale(pages[0])
    anchors = suggest_anchors(reference, _anchor_exclusions(suggest_regions(reference), reference))
    aligned = [pages[0]]
    for page in pages[1:]:
        match = omr.registration(omr.grayscale(page), anchors) if len(anchors) >= 4 else None
        if match and match[0] >= .54:
            aligned.append(omr.warp_match(page, match[1], width, height))
    if len(aligned) == 1:
        return images[0], 1
    return _png(np.quantile(aligned, .70, axis=0).astype(np.uint8)), len(aligned)


def _norm_box(raw, label):
    if not isinstance(raw, dict):
        raise ValueError(f'{label}须用 x、y、width、height 表示')
    x, y, w, h = (_number(raw.get(key), 0, 1000, f'{label}坐标须位于 0 至 1000') for key in BOX_FIELDS)
    if w <= 0 or h <= 0 or x + w > 1000 + 1e-8 or y + h > 1000 + 1e-8:
        raise ValueError(f'{label}宽高须为正且位于整张纸面内')
    return dict(zip(BOX_FIELDS, (x, y, w, h)))


def _mm_box(box, dimensions, label, min_size=1):
    width, height = dimensions
    value = {key: box[key] * axis / 1000 for key, axis in zip(BOX_FIELDS, (width, height, width, height))}
    if not omr.valid_box(value, width, height, min_size):
        raise ValueError(f'{label}尺寸太小或超出纸面')
    return value


def _points(value, label):
    if value is None:
        return None
    _number(value, .01, 9999.99, f'{label}满分须为 0.01 至 9999.99')
    if round(value, 2) != value:
        raise ValueError(f'{label}满分最多两位小数')
    return value


def _parse_scoring_points(raw, total_points, label):
    if raw is None:
        return None
    if not isinstance(raw, list) or not 1 <= len(raw) <= 50:
        raise ValueError(f'{label}得分点须为 1 至 50 项')
    cleaned = []
    seen_ids = set()
    seen_labels = set()
    total_cents = 0
    for idx, sp in enumerate(raw, 1):
        if not isinstance(sp, dict):
            raise ValueError(f'{label}第 {idx} 个得分点配置无效')
        sp_id = str(sp.get('id') or '').strip() or str(uuid4())
        sp_label = str(sp.get('label') or '').strip()
        if not 1 <= len(sp_id) <= 64 or sp_id in seen_ids:
            raise ValueError(f'{label}第 {idx} 个得分点编号无效或重复')
        if not 1 <= len(sp_label) <= 64 or any(ord(c) < 32 for c in sp_label) or sp_label in seen_labels:
            raise ValueError(f'{label}得分点名称无效或重复')
        max_pts = _points(sp.get('max_points'), f'{label}得分点「{sp_label}」')
        if max_pts is None:
            raise ValueError(f'{label}得分点「{sp_label}」须填写满分')
        step_val = sp.get('step', 0.5)
        _number(step_val, 0.01, 100.0, f'{label}得分点「{sp_label}」步长须为 0.01 至 100')
        if round(step_val, 2) != step_val or round(max_pts * 100) % round(step_val * 100) != 0:
            raise ValueError(f'{label}得分点「{sp_label}」满分须能被步长整除')
        seen_ids.add(sp_id)
        seen_labels.add(sp_label)
        total_cents += round(max_pts * 100)
        entry = {'id': sp_id, 'label': sp_label, 'max_points': max_pts}
        if 'step' in sp:
            entry['step'] = step_val
        cleaned.append(entry)
    if total_points is not None and total_cents != round(total_points * 100):
        raise ValueError(f'{label}各得分点满分之和（{total_cents / 100:g}）须等于整题满分（{total_points:g}）')
    return cleaned


def _parse_positioning_markers(raw, dimensions):
    width, height = dimensions
    if not isinstance(raw, list) or len(raw) != 5:
        raise ValueError('positioning_markers 须包含 TL、TR、BR、BL、OR 五个定位点')
    converted = []
    for item in raw:
        if not isinstance(item, dict):
            raise ValueError('定位点格式无效')
        mid = str(item.get('id') or '').strip().upper()
        if 'x_mm' in item and 'y_mm' in item:
            x_mm, y_mm = item['x_mm'], item['y_mm']
        elif 'x' in item and 'y' in item:
            x_norm = _number(item['x'], 0, 1000, '定位点 x 须位于 0 至 1000')
            y_norm = _number(item['y'], 0, 1000, '定位点 y 须位于 0 至 1000')
            x_mm = round(x_norm * width / 1000.0, 2)
            y_mm = round(y_norm * height / 1000.0, 2)
        else:
            raise ValueError('定位点须提供 x_mm/y_mm 或 norm1000 的 x/y')
        converted.append({
            'id': mid,
            'x_mm': x_mm,
            'y_mm': y_mm,
            'role': 'orientation' if mid == 'OR' else 'corner',
            **({'size_mm': item['size_mm']} if 'size_mm' in item else {}),
        })
    normalized = omr_v4.normalize_positioning_markers(converted, width, height)
    if normalized is None:
        raise ValueError('positioning_markers 须包含不重复的 TL/TR/BR/BL/OR 且位于纸面内')
    return normalized


def _boxes(raw, dimensions, label, *, minimum=0, maximum=MAX_REGIONS, size=1):
    if not isinstance(raw, list) or not minimum <= len(raw) <= maximum:
        raise ValueError(f'{label}数量须为 {minimum} 至 {maximum}')
    result = [_norm_box(item, label) for item in raw]
    for box in result:
        _mm_box(box, dimensions, label, size)
    return result


def _grid(candidate_box, count, direction, reverse):
    horizontal = direction == 'horizontal'
    cols, rows = (10, count) if horizontal else (count, 10)
    w, h = candidate_box['width'] / cols, candidate_box['height'] / rows
    digits = list(range(9, -1, -1)) if reverse else list(range(10))
    return [[dict(x=candidate_box['x'] + (digit if horizontal else position) * w,
                  y=candidate_box['y'] + (position if horizontal else digit) * h,
                  width=w, height=h)
             for digit in digits] for position in range(count)]


def _enclosing(boxes):
    x, y = min(b['x'] for b in boxes), min(b['y'] for b in boxes)
    right = max(b['x'] + b['width'] for b in boxes)
    bottom = max(b['y'] + b['height'] for b in boxes)
    return dict(x=x, y=y, width=right - x, height=bottom - y)


def _check_regions(regions):
    occupied = []
    for label, box in regions:
        # Use the same pixel rounding as the scanner's compatibility checks.
        x, y, right, bottom = omr.bounds(box)
        for other, left, top, r, b in occupied:
            if x < r and right > left and y < b and bottom > top:
                if label == other:
                    raise ValueError(f'{label}的框相互重叠')
                raise ValueError(f'{label}和{other}的区域重叠')
        occupied.append((label, x, y, right, bottom))


def _dimensions(paper):
    return tuple(size / omr.SCALE for size in prep_dimensions(paper))


def validate_page_layout(layout, paper, page, *, statistics=False, candidate_enabled=True,
                         require_major_labels=False, force=False):
    """Return only supported, bounded fields in the normalized public request format."""
    if type(page) is not int or page not in (1, 2):
        raise ValueError('请指定正面或背面')
    if not isinstance(layout, dict) or layout.get('coord_unit') != 'norm1000':
        raise ValueError('请将 coord_unit 设为 norm1000')
    if 'force' in layout and type(layout['force']) is not bool:
        raise ValueError('force 应为布尔值')
    forced = bool(force or layout.get('force', False))
    if 'page' in layout and (type(layout['page']) is not int or layout['page'] != page):
        raise ValueError(f'题区 JSON 应对应第 {page} 面')
    dimensions = _dimensions(paper)
    value = {'coord_unit': 'norm1000'}
    if forced:
        value['force'] = True
    if 'anchors' in layout:
        value['anchors'] = _boxes(layout['anchors'], dimensions, '定位区域', maximum=8)
    if 'fiducial_mode' in layout and layout['fiducial_mode'] is not None:
        raw_fm = str(layout['fiducial_mode']).strip().lower()
        if raw_fm not in omr_v4.FIDUCIAL_MODES:
            raise ValueError('fiducial_mode 须为 anchors、simple_5pt 或 v4')
        value['fiducial_mode'] = raw_fm
    if 'positioning_markers' in layout and layout['positioning_markers'] is not None:
        value['positioning_markers'] = _parse_positioning_markers(layout['positioning_markers'], dimensions)
    raw_redact = layout.get('redact_regions')
    if raw_redact is None and 'identity_regions' in layout:
        raw_redact = layout.get('identity_regions')
    if 'redact_regions' in layout or 'identity_regions' in layout:
        if raw_redact is None:
            value['redact_regions'] = []
        else:
            value['redact_regions'] = _boxes(raw_redact, dimensions, '身份遮挡区', maximum=16)
    if statistics and layout.get('absent') is not None:
        raise ValueError('统计题卡不设缺考格')
    if statistics and not candidate_enabled and layout.get('candidate') is not None:
        raise ValueError('匿名统计题卡不设考号区')
    if page != 1 and (layout.get('candidate') is not None or layout.get('absent') is not None):
        raise ValueError('准考证号和缺考格设在正面')
    if page == 1 and (not statistics or candidate_enabled):
        if candidate := layout.get('candidate'):
            if (not isinstance(candidate, dict) or type(candidate.get('length')) is not int
                    or not 1 <= candidate['length'] <= 20):
                raise ValueError('考号位数须为 1 至 20')
            direction, reverse = candidate.get('direction'), candidate.get('reverse', False)
            if direction not in ('horizontal', 'vertical') or type(reverse) is not bool:
                raise ValueError('请确认考号数字横排或竖排以及数字顺序')
            box = _norm_box(candidate.get('box'), '考号区')
            grid = _grid(_mm_box(box, dimensions, '考号区'), candidate['length'], direction, reverse)
            if min(grid[0][0]['width'], grid[0][0]['height']) < 1:
                raise ValueError('考号填涂格尺寸太小，请核对考号区域和位数')
            value['candidate'] = dict(length=candidate['length'], direction=direction, reverse=reverse, box=box)
        elif 'candidate' in layout:
            if layout['candidate'] is not None:
                raise ValueError('考号区须提供位数、排列方向和坐标')
            value['candidate'] = None
        if 'absent' in layout and not statistics:
            value['absent'] = None if layout['absent'] is None else _norm_box(layout['absent'], '缺考格')
            if value['absent'] is not None:
                _mm_box(value['absent'], dimensions, '缺考格')

    seen, regions = set(), []
    if value.get('candidate'):
        regions.append(('考号区', _mm_box(value['candidate']['box'], dimensions, '考号区')))
    if value.get('absent'):
        regions.append(('缺考格', _mm_box(value['absent'], dimensions, '缺考格')))
    count = 0
    for kind in ('choices', 'subjective'):
        questions = layout.get(kind, [] if statistics and kind == 'subjective' else None)
        if not isinstance(questions, list) or len(questions) > MAX_REGIONS:
            raise ValueError('题目须使用 choices 和 subjective 数组提交')
        value[kind] = []
        if statistics and kind == 'subjective':
            if questions:
                raise ValueError('统计题卡仅设置单选或多选题')
            continue
        for question in questions:
            from .question_numbers import parse_flexible_question_number, question_number_str
            number = parse_flexible_question_number(question.get('number')) if isinstance(question, dict) else None
            if number is None:
                raise ValueError('题号须为正整数或小数形式（如 1.1）')
            num_key = question_number_str(number)
            if num_key in seen:
                raise ValueError(f'第 {number} 题在同一面重复，请将同一主观题的作答区放在一条记录中')
            seen.add(num_key)
            label = f'第 {number} 题'
            row = dict(number=number)
            if not statistics:
                row['points'] = _points(question.get('points'), label)
            if kind == 'choices':
                if question.get('type') not in ('single', 'multiple'):
                    raise ValueError(f'{label}须标为单选或多选')
                minimum, maximum = (2, 26) if statistics else (3, 7)
                cells = _boxes(question.get('cells'), dimensions, label + '填涂格',
                               minimum=minimum, maximum=maximum)
                if statistics and question.get('title') is not None:
                    title = question['title']
                    if not isinstance(title, str) or len(title) > 64 or any(ord(char) < 32 for char in title):
                        raise ValueError(f'{label}说明应为 64 字以内的文字')
                    row['title'] = title.strip()
                mm_cells = [_mm_box(cell, dimensions, label) for cell in cells]
                _check_regions([(label + '填涂格', cell) for cell in mm_cells])
                regions.append((label, _enclosing(mm_cells)))
                row.update(type=question['type'], cells=cells)
                count += len(cells)
            else:
                if 'parent_number' in question:
                    raise ValueError(f'{label}属于另一道大题，请将作答区并入所属大题')
                if (require_major_labels and not forced) or 'label' in question or 'range' in question:
                    row['label'] = major_subjective_label(question.get('label'), number, allow_split=forced)
                    if span := subjective_unit_range(number, row['label'], question.get('range')):
                        row['range'] = span
                boxes = _boxes(question.get('regions'), dimensions, label + '作答区', minimum=1)
                row['regions'] = boxes
                if question.get('scoring_points') is not None:
                    row['scoring_points'] = _parse_scoring_points(question.get('scoring_points'), row['points'], label)
                regions.extend((label, _mm_box(box, dimensions, label)) for box in boxes)
                count += len(boxes)
            if count > MAX_REGIONS:
                raise ValueError(f'每面最多支持 {MAX_REGIONS} 个答题区域或填涂格')
            value[kind].append(row)
    if not forced:
        for row in value['subjective']:
            if span := row.get('range'):
                check_subjective_unit_overlap(span, seen)
    _check_regions(regions)
    return value


def _anchor_spread(anchors, dimensions):
    if len(anchors) < 4:
        return False
    centers = [(a['x'] + a['width'] / 2, a['y'] + a['height'] / 2) for a in anchors]
    return cv2.contourArea(cv2.convexHull(np.float32(centers))) >= dimensions[0] * dimensions[1] * .13


def _anchors(page_image, requested, avoid, dimensions):
    page = omr.grayscale(_image(page_image))
    expected_shape = tuple(round(size * omr.SCALE) for size in reversed(dimensions))
    if page.shape != expected_shape:
        raise ValueError('校正图尺寸与所选纸型不符')
    anchors = []

    def add(box):
        if len(anchors) < 8 and not any(_boxes_overlap(box, other, pad=1) for other in (*avoid, *anchors)):
            anchors.append(box)

    for raw in requested:
        box = _mm_box(raw, dimensions, '定位区域')
        try:
            anchor = omr.make_anchor(page, box, tighten=True, snap_nearby=True)
        except ValueError:
            continue
        add(anchor)
    if not _anchor_spread(anchors, dimensions):
        auto = suggest_anchors(page, avoid)
        if _anchor_spread(auto, dimensions):
            proposed = anchors
            anchors = []
            for anchor in (*auto, *proposed):
                add(anchor)
        else:
            for anchor in auto:
                add(anchor)
    return ensure_distinctive_anchor(page, anchors, avoid_boxes=avoid)[0]


def _incoming_questions(layouts, dimensions, statistics=False, *, force=False):
    any_forced = force or any(layout.get('force') for layout in layouts.values())
    proposed = {}
    spans = {}
    for page, layout in sorted(layouts.items()):
        for row in layout['choices']:
            number = row['number']
            if number in proposed:
                raise ValueError(f'第 {number} 题已在另一面出现或题型冲突')
            cells = [_mm_box(cell, dimensions, '填涂格') for cell in row['cells']]
            proposed[number] = dict(type=row['type'], points=0 if statistics else row['points'], external_options=cells,
                                    regions=[dict(_enclosing(cells), page=page)], options=len(cells))
            if statistics and 'title' in row:
                proposed[number]['title'] = row['title']
        for row in layout['subjective']:
            number = row['number']
            regions = [dict(_mm_box(box, dimensions, '作答区'), page=page) for box in row['regions']]
            entry = proposed.setdefault(number, dict(type='subjective', points=None, regions=[]))
            if entry['type'] != 'subjective':
                raise ValueError(f'第 {number} 题在两面题型冲突')
            if span := row.get('range'):
                if number in spans and spans[number] != span:
                    raise ValueError(f'第 {number} 题在两面的印刷题号范围不一致，请核对后重试')
                spans[number] = span
                entry['print_label'] = row['label']
            elif any_forced and row.get('label'):
                entry['print_label'] = row['label']
            points = row['points']
            if points is not None:
                if entry['points'] is not None and points != entry['points']:
                    raise ValueError(f'第 {number} 题在两面的满分不同，请核对后重试')
                entry['points'] = points
            if row.get('scoring_points'):
                entry['scoring_points'] = row['scoring_points']
            entry['regions'].extend(regions)
    if not any_forced:
        for span in spans.values():
            check_subjective_unit_overlap(span, proposed)
    return proposed


def _is_subjective(question):
    return question['type'] == 'subjective'


def _assemble_questions(questions, layouts, dimensions, revisable_question_ids, statistics=False, *, force=False):
    proposed = _incoming_questions(layouts, dimensions, statistics, force=force)
    existing = {q['number']: q for q in questions}
    result = []
    for number, old in existing.items():
        if number in proposed:
            continue
        if old.get('id') not in revisable_question_ids:
            result.append(old)
            continue
        regions = [r for r in old.get('regions', []) if r['page'] not in layouts]
        if regions:
            result.append({**old, 'regions': regions})
        elif old.get('answer'):
            raise ValueError(f'此次识别遗漏了已有标准答案的第 {number} 题，请核对题号')
    for number, proposal in proposed.items():
        old = existing.get(number)
        if old is None:
            result.append({
                'number': number, 'options': 4, 'answer': [], 'review_mode': 'single',
                'threshold': 0 if statistics else 2, 'threshold_inclusive': False, 'rule': {'mode': 'exact'},
                **proposal, 'points': proposal['points'] if proposal['points'] is not None else (
                    10 if _is_subjective(proposal) else 2
                ),
            })
            continue
        prior_regions = [r for r in old.get('regions', []) if r['page'] not in layouts]
        protected = old.get('id') not in revisable_question_ids
        if old.get('parts') or (_is_subjective(old) != _is_subjective(proposal) and (protected or prior_regions)):
            raise ValueError(f'第 {number} 题与已有题型或合并评分设置冲突，请核对题号')
        answer = old.get('answer', [])
        if answer and (_is_subjective(proposal) or proposal['type'] == 'single' and len(answer) != 1
                       or any(letter not in 'ABCDEFG'[:proposal['options']] for letter in answer)):
            raise ValueError(f'第 {number} 题已有标准答案，请先核对题型和选项数')
        regions = sorted(prior_regions + proposal['regions'], key=lambda r: r['page'])
        if not _is_subjective(proposal) and len(regions) != 1:
            raise ValueError(f'第 {number} 题的客观题区已在另一面，请核对题号')
        points = proposal['points'] if not protected and proposal['points'] is not None else old['points']
        revised = {**old, **proposal, 'points': points, 'regions': regions}
        if protected:
            revised['type'] = old['type']
            if statistics and old.get('title'):
                revised['title'] = old['title']
        if _is_subjective(proposal):
            revised.pop('external_options', None)
        result.append(revised)
    # Save endpoints supply IDs too; doing so here keeps a built result usable by callers directly.
    for question in result:
        if 'id' not in question:
            question['id'] = str(uuid4())
    from .question_numbers import question_sort_key
    return sorted(result, key=lambda q: question_sort_key(q['number']))


def draft_geometry_warnings(template):
    """Report conditions that can be completed in the ordinary draft editor."""
    pages = template['external_sheet']['pages']
    dimensions = _dimensions(template['paper'])
    fid_mode = omr_v4.resolve_fiducial_mode(template)
    warnings = []
    if not template.get('questions'):
        warnings.append('待确认答题区域')
    warnings.extend(f'第 {question["number"]} 题待标定答题区域'
                    for question in template.get('questions', []) if not question.get('regions'))
    for page in range(1, template['sides'] + 1):
        face = pages.get(str(page), {})
        label = '正面' if page == 1 else '背面'
        if fid_mode == 'anchors':
            anchors = face.get('anchors', [])
            if len(anchors) < 4:
                warnings.append(f'{label}定位参照不足四个，请补充固定印刷参照')
            elif not _anchor_spread(anchors, dimensions):
                warnings.append(f'{label}定位参照需要分布到纸面四周')
            elif not any(omr.distinctive(omr.patch_data(anchor)) for anchor in anchors):
                warnings.append(f'{label}需要一处可辨别版式和方向的固定印刷参照')
        elif fid_mode == 'simple_5pt':
            raw_markers = face.get('positioning_markers') or template['external_sheet'].get('positioning_markers') or template.get('positioning_markers')
            if raw_markers is not None and omr_v4.normalize_positioning_markers(raw_markers, dimensions[0], dimensions[1]) is None:
                warnings.append(f'{label}简单 5 点定位元数据无效，请核对 TL/TR/BR/BL/OR 坐标')
        if page == 1 and uses_candidate_number(template) and len(face.get('candidate', [])) != template.get('candidate_length', 9):
            warnings.append('正面考号区待标定')
        if template['external_sheet']['mode'] == 'blank' and str(page) not in template.get('background_assets', {}):
            warnings.append(f'{label}待保存空白原稿')
    return warnings


def build_draft(template, layouts: dict[int, dict], images: dict[int, bytes], *, revisable_question_ids=frozenset(),
                force=False):
    """Replace the proposed faces, preserving untouched geometry and protected scoring."""
    profile = template.get('external_sheet')
    if not isinstance(profile, dict) or profile.get('mode') not in ('blank', 'completed'):
        raise ValueError('请选择兼容题卡草稿')
    sides = template.get('sides')
    if type(sides) is not int or sides not in (1, 2) or not layouts or set(layouts) != set(images):
        raise ValueError('请选择要保存的已校正纸面')
    paper = template['paper']
    if any(type(page) is not int or not 1 <= page <= sides for page in layouts):
        raise ValueError('纸面超出题卡面数')
    statistics = bool(template.get('statistics_mode'))
    with_candidate = uses_candidate_number(template)
    validated = {page: validate_page_layout(layout, paper, page, statistics=statistics,
                                            candidate_enabled=with_candidate, force=force)
                 for page, layout in layouts.items()}
    dimensions = _dimensions(paper)
    result = deepcopy(template)
    declared_mode = next((layout.get('fiducial_mode') for layout in validated.values() if layout.get('fiducial_mode')), None)
    fid_mode = declared_mode or omr_v4.resolve_fiducial_mode(result)
    if declared_mode or 'fiducial_mode' in result or result['external_sheet'].get('fiducial_mode'):
        result['fiducial_mode'] = fid_mode
        result['external_sheet']['fiducial_mode'] = fid_mode
    if fid_mode in ('v4', 'simple_5pt') or int(result.get('layout_version', 4) or 4) >= 4:
        result['layout_version'] = max(4, int(result.get('layout_version', 4) or 4))
    result['notice_template'] = 'none'
    result['auto_subjective_layout'] = False
    result['questions'] = _assemble_questions(
        result.get('questions', []), validated, dimensions, revisable_question_ids, statistics, force=force,
    )
    pages = result['external_sheet'].setdefault('pages', {})
    if statistics:
        for face in pages.values():
            face.pop('absent', None)
            if not with_candidate:
                face.pop('candidate', None)
    for page, layout in validated.items():
        face = pages.setdefault(str(page), {})
        if page == 1:
            if 'candidate' in layout:
                candidate = layout['candidate']
                if candidate is None:
                    face.pop('candidate', None)
                else:
                    result['candidate_length'] = candidate['length']
                    face['candidate'] = _grid(_mm_box(candidate['box'], dimensions, '考号区'),
                                              candidate['length'], candidate['direction'], candidate['reverse'])
            if 'absent' in layout:
                if layout['absent'] is None:
                    face.pop('absent', None)
                else:
                    face['absent'] = _mm_box(layout['absent'], dimensions, '缺考格')
        if 'redact_regions' in layout:
            redact_boxes = [_mm_box(box, dimensions, '身份遮挡区') for box in layout['redact_regions']]
            face.pop('identity_regions', None)
            if redact_boxes:
                face['redact_regions'] = redact_boxes
            else:
                face.pop('redact_regions', None)
        if 'positioning_markers' in layout:
            face['positioning_markers'] = layout['positioning_markers']
            if page == 1 or 'positioning_markers' not in result:
                result['positioning_markers'] = layout['positioning_markers']
                result['external_sheet']['positioning_markers'] = layout['positioning_markers']
        elif fid_mode == 'simple_5pt' and not face.get('positioning_markers'):
            default_markers = omr_v4.simple_5pt_markers_mm(result, page)
            face['positioning_markers'] = default_markers
            if 'positioning_markers' not in result:
                result['positioning_markers'] = default_markers
                result['external_sheet']['positioning_markers'] = default_markers
        areas = [(f'第 {q["number"]} 题', box)
                 for q in result['questions'] for box in q.get('regions', []) if box['page'] == page]
        if face.get('candidate'):
            areas.append(('考号区', _enclosing([cell for column in face['candidate'] for cell in column])))
        if face.get('absent'):
            areas.append(('缺考格', face['absent']))
        _check_regions(areas)
        if fid_mode == 'anchors':
            face['anchors'] = _anchors(images[page], layout.get('anchors', ()), [box for _, box in areas], dimensions)
        elif layout.get('anchors'):
            face['anchors'] = _anchors(images[page], layout.get('anchors', ()), [box for _, box in areas], dimensions)
        else:
            face.setdefault('anchors', [])
    ready = not draft_geometry_warnings(result)
    errors = issues(result, complete=ready, require_answers=False)
    if not ready:
        deferred = {
            '请为每个纸面完成兼容标定', '每面需确认至少四个固定印刷参照',
            '请将定位参照分布在纸面的四周', '请增加一处能辨别当前版式和方向的固定印刷参照',
            '请按考号顺序配置每位数字的填涂格', '请导入每面的空白原稿',
        }
        deferred.update(f'第 {question["number"]} 题需配置每个选项的填涂格' for question in result['questions']
                        if not _is_subjective(question) and not question.get('regions'))
        errors = [err for err in errors if err not in deferred]
    if errors:
        raise ValueError('；'.join(errors[:8]))
    return result


def draft_review_warnings(template, layouts, *, revisable_question_ids=frozenset(), force=False):
    dimensions = _dimensions(template['paper'])
    statistics = bool(template.get('statistics_mode'))
    validated = {p: validate_page_layout(v, template['paper'], p, statistics=statistics,
                                         candidate_enabled=uses_candidate_number(template), force=force)
                 for p, v in layouts.items()}
    proposed = _incoming_questions(validated, dimensions, statistics, force=force)
    existing = {q['number']: q for q in template.get('questions', [])}
    warnings = []
    for number, old in sorted(existing.items()):
        if number not in proposed and old.get('id') not in revisable_question_ids and (
            not old.get('regions') or any(r['page'] in layouts for r in old['regions'])
        ):
            warnings.append(f'第 {number} 题本次未识别，请核对原题与题区')
    for number, proposal in sorted(proposed.items()):
        old, points = existing.get(number), proposal['points']
        if statistics:
            if old and old.get('id') not in revisable_question_ids and proposal['type'] != old['type']:
                warnings.append(f'第 {number} 题沿用原有题型')
            continue
        if old is None and points is None:
            points = 10 if _is_subjective(proposal) else 2
            warnings.append(f'第 {number} 题分值待核对，暂设 {points} 分')
        elif old and old.get('id') not in revisable_question_ids:
            if points is not None and points != old['points']:
                warnings.append(f'第 {number} 题沿用原有的 {old["points"]} 分')
            if proposal['type'] != old['type']:
                warnings.append(f'第 {number} 题沿用原有题型')
        elif old and points is None:
            warnings.append(f'第 {number} 题此次未确认分值，保留 {old["points"]} 分')
    return warnings
