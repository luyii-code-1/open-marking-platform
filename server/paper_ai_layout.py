"""Build a printable system card from a structured reading of an exam paper."""
from copy import deepcopy
from html import escape
from math import ceil, floor
from uuid import NAMESPACE_URL, UUID, uuid4, uuid5

from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics

from . import paper, sheet_style
from scan_core import omr_v4
from .ai_question_units import major_subjective_label, validate_subjective_units
from .omr import dimensions, panels
from .paper_fonts import FONT
from .question_numbers import format_number_ranges, parse_flexible_question_number, question_number_str, question_sort_key
from .richtext import layout as rich_layout
from .subjective_layout import required_height
from .template_checks import issues
from .template_errors import TemplateValidationError


_MAX_QUESTIONS = 150
_BOTTOM = sheet_style.BODY_BOTTOM
_GRID_CELL = 8
_LINE_STEP = 8
_CHOICE_ROWS = 5
_CHOICE_HEIGHT = 4.4
_CHOICE_ROW_PITCH = 4.4
_CHOICE_GROUP_PITCH = 22.8
_CHOICE_COLUMN_GAP = 1.8
_BLANK_GAP = 8


def _plain(value, maximum, label):
    if not isinstance(value, str):
        raise ValueError(f'{label}应为纯文本')
    value = ' '.join(value.split())
    if not 1 <= len(value) <= maximum or any(ord(char) < 32 for char in value):
        raise ValueError(f'{label}应为 1 至 {maximum} 个字符')
    return value


def _integer(value, minimum, maximum, label):
    if type(value) is not int or not minimum <= value <= maximum:
        raise ValueError(f'{label}应为 {minimum} 至 {maximum} 的整数')
    return value


def _number(value, minimum, maximum, label):
    if type(value) not in (int, float) or value != value or not minimum <= value <= maximum:
        raise ValueError(f'{label}应为 {minimum} 至 {maximum} 的数字')
    return value


def _html_text(value, maximum, label):
    if not isinstance(value, str):
        raise ValueError(f'{label}应为字符串')
    cleaned = value.strip()
    if not 1 <= len(cleaned) <= maximum:
        raise ValueError(f'{label}长度应为 1 至 {maximum} 个字符')
    return cleaned


def _answer_format(data, label):
    writing = data.get('writing', 'blank')
    if writing not in ('blank', 'blanks', 'lines', 'essay', 'rich'):
        raise ValueError(f'{label}作答样式应为 blank、blanks、lines、essay 或 rich')
    item = {'writing': writing}
    if writing == 'essay':
        item['characters'] = _integer(data.get('characters', 600), 1, 2000, label + '字数')
        if 'cell_size' in data:
            item['cell_size'] = round(_number(data['cell_size'], 4, 20, label + '作文格尺寸（毫米）'), 2)
    elif writing == 'blanks':
        widths = data.get('blank_widths')
        if not isinstance(widths, list) or not 1 <= len(widths) <= 100:
            raise ValueError(f'{label}须提供 1 至 100 段短横线的宽度')
        item['blank_widths'] = [_integer(width, 12, 100, label + '短横线宽度（毫米）') for width in widths]
        if 'blank_labels' in data:
            labels = data['blank_labels']
            if not isinstance(labels, list) or len(labels) != len(widths):
                raise ValueError(f'{label}短横线标签数量须与短横线一致')
            item['blank_labels'] = [_plain(value, 8, label + '短横线标签') for value in labels]
    elif writing == 'rich':
        item['content_html'] = _html_text(data.get('content_html'), 8000, label + '富文本内容')
    else:
        item['lines'] = _integer(data.get('lines', 4 if writing == 'lines' else 3), 1, 32, label + '作答行数')
    if writing != 'rich' and data.get('content_html') is not None:
        item['content_html'] = _html_text(data['content_html'], 8000, label + '题干文字')
    if 'figure_id' in data:
        identifier = data['figure_id']
        try:
            canonical = str(UUID(identifier)) if isinstance(identifier, str) else None
        except ValueError:
            canonical = None
        if canonical is None or canonical != identifier:
            raise ValueError(f'{label}请引用已上传的原卷插图')
        item['figure_id'] = canonical
    return item


def _validate_scoring_points(raw, total_points, label):
    if raw is None:
        return None
    if not isinstance(raw, list) or not 1 <= len(raw) <= 50:
        raise ValueError(f'{label}得分点应为 1 至 50 项')
    cleaned = []
    seen_ids = set()
    seen_labels = set()
    sp_cents = 0
    for idx, sp in enumerate(raw, 1):
        if not isinstance(sp, dict):
            raise ValueError(f'{label}第 {idx} 个得分点配置无效')
        sp_id = str(sp.get('id') or '').strip() or str(uuid4())
        sp_label = _plain(sp.get('label'), 64, f'{label}第 {idx} 个得分点名称')
        if not 1 <= len(sp_id) <= 64 or sp_id in seen_ids or sp_label in seen_labels:
            raise ValueError(f'{label}得分点编号或名称重复')
        max_pts = _number(sp.get('max_points'), 0.01, 1000.0, f'{label}得分点「{sp_label}」满分')
        if round(max_pts, 2) != max_pts:
            raise ValueError(f'{label}得分点「{sp_label}」满分最多两位小数')
        step_val = sp.get('step', 0.5)
        _number(step_val, 0.01, 100.0, f'{label}得分点「{sp_label}」步长')
        if round(step_val, 2) != step_val or round(max_pts * 100) % round(step_val * 100) != 0:
            raise ValueError(f'{label}得分点「{sp_label}」满分须能被步长整除')
        seen_ids.add(sp_id)
        seen_labels.add(sp_label)
        sp_cents += round(max_pts * 100)
        entry = {'id': sp_id, 'label': sp_label, 'max_points': max_pts}
        if 'step' in sp:
            entry['step'] = step_val
        cleaned.append(entry)
    if total_points is not None and sp_cents != round(total_points * 100):
        raise ValueError(f'{label}各得分点满分之和（{sp_cents / 100:g}）须等于本题满分（{total_points:g}）')
    return cleaned


def validate_paper_spec(body, *, statistics=False, require_subjective_units=False, force=False):
    """Keep only recognised exam facts and layout hints from the request."""
    if 'force' in body and type(body['force']) is not bool:
        raise ValueError('force 应为布尔值')
    forced = bool(force or body.get('force', False))
    questions = body.get('questions')
    if not isinstance(questions, list) or not 1 <= len(questions) <= _MAX_QUESTIONS:
        raise ValueError(f'请提供 1 至 {_MAX_QUESTIONS} 道已确认题号的试题')
    result = []
    numbers = set()
    for question in questions:
        if not isinstance(question, dict):
            raise ValueError('每道试题应为一个对象')
        number = parse_flexible_question_number(question.get('number'))
        if number is None:
            raise ValueError('题号应为正整数或小数形式（如 1.1）')
        num_key = question_number_str(number)
        if num_key in numbers:
            raise ValueError(f'第 {number} 题重复，请合并同题的小问或续页')
        numbers.add(num_key)
        label = f'第 {number} 题'
        kind = question.get('type')
        if statistics:
            if kind not in ('single', 'multiple'):
                raise ValueError(f'{label}须为单选或多选，请将非选择项写入待核对事项')
            if 'figure_id' in question or 'subitems' in question:
                raise ValueError(f'{label}统计题只需提供选项信息')
            item = dict(number=number, type=kind, options=_integer(question.get('options'), 2, 26, label + '选项数'))
            if question.get('title') is not None:
                item['title'] = _plain(question['title'], 64, label + '题目说明')
            result.append(item)
            continue
        if kind not in ('single', 'multiple', 'subjective'):
            raise ValueError(f'{label}题型应为 single、multiple 或 subjective')
        points = question.get('points')
        if points is not None and (type(points) not in (int, float)
                                   or not .01 <= points <= 1000 or round(points, 2) != points):
            raise ValueError(f'{label}满分应为 0.01 至 1000 的分值，未知时用 null')
        item = dict(number=number, type=kind, points=points)
        if kind == 'subjective':
            if 'parent_number' in question:
                raise ValueError(f'{label}属于另一道大题，请放入所属大题的 subitems')
            if 'label' in question:
                item['label'] = major_subjective_label(question['label'], number, allow_split=forced)
            if question.get('section_title') is not None:
                item['section_title'] = _html_text(question['section_title'], 400, label + '节标题')
            if 'subitems' in question:
                subitems = question['subitems']
                if (not isinstance(subitems, list) or not 1 <= len(subitems) <= 32
                        or any(not isinstance(subitem, dict) for subitem in subitems)):
                    raise ValueError(f'{label}须提供 1 至 32 个作答分项')
                if 'figure_id' in question:
                    raise ValueError(f'{label}请把插图关联到对应作答分项')
                item['subitems'] = []
                for subitem in subitems:
                    if {'number', 'type', 'points'} & subitem.keys():
                        raise ValueError(f'{label}的小问只配置标签和作答区域，请在大题上统一设分')
                    marker = _plain(subitem.get('label'), 20, label + '小题标记')
                    item['subitems'].append({'label': marker, **_answer_format(subitem, f'{label} {marker}')})
                markers = [subitem['label'] for subitem in item['subitems']]
                if len(set(markers)) != len(markers):
                    raise ValueError(f'{label}的小题标记请保持唯一')
            else:
                item.update(_answer_format(question, label))
            if question.get('scoring_points') is not None:
                item['scoring_points'] = _validate_scoring_points(question.get('scoring_points'), points, label)
        else:
            options = question.get('options')
            item['options'] = None if options is None else _integer(options, 2, 26, label + '选项数')
        result.append(item)
    notes = body.get('notes', [])
    if not isinstance(notes, list) or len(notes) > 12:
        raise ValueError('待核对事项应为不超过 12 项的列表')
    spec = dict(questions=sorted(result, key=lambda q: question_sort_key(q['number'])),
                notes=list(dict.fromkeys(_plain(note, 120, '待核对事项') for note in notes)))
    if not statistics and ('subjective_units' in body or (require_subjective_units and not forced)
                           and any(question['type'] == 'subjective' for question in result)):
        spec['subjective_units'] = validate_subjective_units(body.get('subjective_units'), result, allow_split=forced)
    if forced:
        spec['force'] = True
    if 'paper' in body:
        if body['paper'] not in ('A3', 'A4'):
            raise ValueError('纸型应为 A3 或 A4')
        spec['paper'] = body['paper']
    if 'sides' in body:
        spec['sides'] = _integer(body['sides'], 1, 2, '题卡面数')
    if 'lock_format' in body:
        if type(body['lock_format']) is not bool:
            raise ValueError('lock_format 应为布尔值')
        if body['lock_format'] and ('paper' not in spec or 'sides' not in spec):
            raise ValueError('请先确认 A3 或 A4，以及单面或双面')
        spec['lock_format'] = body['lock_format']
    if body.get('title') is not None:
        spec['title'] = _plain(body['title'], 64, '试卷标题')
    if body.get('subtitle') is not None:
        spec['subtitle'] = _plain(body['subtitle'], 80, '试卷副标题')
    if body.get('font_size') is not None:
        spec['font_size'] = round(_number(body['font_size'], 6, 36, '默认字号'), 2)
    if body.get('leading') is not None:
        min_leading = spec.get('font_size', 6)
        spec['leading'] = round(_number(body['leading'], min_leading, 72, '默认行距'), 2)
    if body.get('sheet_columns') is not None:
        spec['sheet_columns'] = _integer(body['sheet_columns'], 1, 3, '分栏数')
    if 'column_frame' in body:
        if type(body['column_frame']) is not bool:
            raise ValueError('column_frame 应为布尔值')
        spec['column_frame'] = body['column_frame']
    if body.get('notice_template') is not None:
        if body['notice_template'] not in ('none', 'standard-v1'):
            raise ValueError('notice_template 应为 none 或 standard-v1')
        spec['notice_template'] = body['notice_template']
    if body.get('candidate_length') is not None:
        spec['candidate_length'] = _integer(body['candidate_length'], 1, 10, '准考证号位数')
    if body.get('fiducial_mode') is not None:
        raw_fm = str(body['fiducial_mode']).strip().lower()
        if raw_fm not in ('v4', 'simple_5pt'):
            raise ValueError('fiducial_mode 应为 v4 或 simple_5pt')
        spec['fiducial_mode'] = raw_fm
    if body.get('positioning_markers') is not None:
        w_mm, h_mm = dimensions({'paper': spec.get('paper', 'A4')})
        normalized_markers = omr_v4.normalize_positioning_markers(body['positioning_markers'], w_mm, h_mm)
        if normalized_markers is None:
            raise ValueError('positioning_markers 须包含纸面内的 TL/TR/BR/BL/OR 五个定位点')
        spec['positioning_markers'] = normalized_markers
    if 'compact' in body:
        if type(body['compact']) is not bool:
            raise ValueError('compact 应为布尔值')
        spec['compact'] = body['compact']
    if 'print_notes' in body:
        raw_notes = body['print_notes']
        if not isinstance(raw_notes, list) or len(raw_notes) > 100:
            raise ValueError('print_notes 最多支持 100 项版面文字')
        cleaned_notes = []
        for index, note in enumerate(raw_notes, 1):
            if not isinstance(note, dict):
                raise ValueError(f'第 {index} 条版面文字应为对象')
            raw_id = note.get('id')
            overlay = bool(note['overlay']) if 'overlay' in note else True
            if 'overlay' in note and type(note['overlay']) is not bool:
                raise ValueError(f'第 {index} 条版面文字 overlay 应为布尔值')
            page = _integer(note.get('page'), 1, 2, f'第 {index} 条版面文字页码')
            x = round(_number(note.get('x'), 0 if overlay else 12, 410, f'第 {index} 条版面文字 x'), 3)
            y = round(_number(note.get('y'), 0 if overlay else 35, 297 if overlay else _BOTTOM, f'第 {index} 条版面文字 y'), 3)
            width = round(_number(note.get('width'), 4, 420 if overlay else 396, f'第 {index} 条版面文字宽度'), 3)
            height = round(_number(note.get('height'), 4, 297 if overlay else 247, f'第 {index} 条版面文字高度'), 3)
            html = _html_text(note.get('html'), 4000, f'第 {index} 条版面文字内容')
            note_id = str(UUID(raw_id)) if isinstance(raw_id, str) and raw_id else str(
                uuid5(NAMESPACE_URL, f'omp:print-note:{index}:{page}:{x}:{y}:{width}:{height}:{html}')
            )
            cleaned_notes.append({
                'id': note_id,
                'page': page,
                'x': x,
                'y': y,
                'width': width,
                'height': height,
                'html': html,
                'overlay': overlay,
            })
        spec['print_notes'] = cleaned_notes
    if 'forbidden_regions' in body:
        raw_areas = body['forbidden_regions']
        if not isinstance(raw_areas, list) or len(raw_areas) > 100:
            raise ValueError('forbidden_regions 最多支持 100 项禁答区')
        cleaned_areas = []
        for index, area in enumerate(raw_areas, 1):
            if not isinstance(area, dict):
                raise ValueError(f'第 {index} 项禁答区应为对象')
            cleaned_areas.append({
                'page': _integer(area.get('page'), 1, 2, f'第 {index} 项禁答区页码'),
                'x': round(_number(area.get('x'), 12, 408, f'第 {index} 项禁答区 x'), 3),
                'y': round(_number(area.get('y'), 35, _BOTTOM, f'第 {index} 项禁答区 y'), 3),
                'width': round(_number(area.get('width'), 10, 396, f'第 {index} 项禁答区宽度'), 3),
                'height': round(_number(area.get('height'), 8, 247, f'第 {index} 项禁答区高度'), 3),
            })
        spec['forbidden_regions'] = cleaned_areas
    return spec


def _number_text(numbers):
    return format_number_ranges(numbers)


def _print_style(data):
    writing = data.get('writing', 'blank')
    if writing == 'essay':
        result = {'style': 'grid', 'cell_size': data.get('cell_size', _GRID_CELL)}
    elif writing == 'lines':
        result = {'style': 'line', 'lines': data['lines']}
    elif writing == 'rich':
        result = {'style': 'rich'}
    else:
        result = {'style': 'rich' if writing == 'blanks' else 'none'}
    if data.get('content_html') and writing != 'blanks':
        result['content_html'] = data['content_html']
    return result


def _new_questions(template, spec, statistics):
    existing = {question['number']: question for question in template.get('questions', [])}
    provisional = {}
    unsupported = {}
    result = []
    for data in spec['questions']:
        number, kind = data['number'], data['type']
        old = existing.get(number, {})
        options = data.get('options')
        identifier = old.get('id') or str(uuid4())
        if statistics:
            question = dict(id=identifier, number=number, type=kind, options=options,
                            title=data.get('title', old.get('title', '')), points=0, answer=[],
                            rule={'mode': 'exact'}, review_mode='single', threshold=0, regions=[],
                            choice_style='compact')
            result.append((question, data))
            continue
        points = data['points']
        source_objective = kind != 'subjective'
        if source_objective and options not in range(3, 8):
            unsupported.setdefault(options, []).append(number)
            kind = 'subjective'
        if points is None:
            points = old.get('points') or (2 if source_objective else 10)
            provisional.setdefault(points, []).append(number)
        answer = old.get('answer', [])
        if answer and (kind == 'subjective' or kind == 'single' and len(answer) != 1
                       or any(option not in 'ABCDEFG'[:options] for option in answer)):
            raise ValueError(f'第 {number} 题已有标准答案，请先核对题型和选项数')
        question = dict(id=identifier, number=number, type=kind, points=points,
                        options=4, answer=answer, rule={'mode': 'exact'}, review_mode='single',
                        threshold=2, threshold_inclusive=False, regions=[])
        if old.get('type') == kind:
            for key in ('rule', 'review_mode', 'threshold', 'threshold_inclusive', 'step'):
                if key in old:
                    question[key] = old[key]
        if kind != 'subjective':
            question.update(options=options, choice_style='compact')
        else:
            question.update(_print_style(data))
            question['show_number'] = old.get('show_number', False)
            if 'label' in data:
                question['print_label'] = data['label']
            if data.get('scoring_points'):
                question['scoring_points'] = deepcopy(data['scoring_points'])
        result.append((question, data))
    submitted = {item['number'] for item in spec['questions']}
    if any(q.get('answer') and q['number'] not in submitted for q in existing.values()):
        raise ValueError('此次识别遗漏了已设置标准答案的题目，请核对原卷题号')
    warnings = [f'第 {_number_text(numbers)} 题分值待核对，草稿显示 {points:g} 分'
                for points, numbers in provisional.items()]
    for options, numbers in unsupported.items():
        count = '选项数待核对' if options is None else f'卷面为 {options} 个选项'
        warnings.append(f'第 {_number_text(numbers)} 题{count}，已预留书写作答区，请核对题型')
    return result, warnings


def _place_choices(choices, slots, panel_width, obstacles=()):
    if not choices:
        return 0, slots[0][2]
    groups = [choices[start:start + _CHOICE_ROWS] for start in range(0, len(choices), _CHOICE_ROWS)]
    min_widths = [12 + (max(question['options'] for question in group) - 1) * 5 for group in groups]
    if any(width > panel_width for width in min_widths):
        return None
    full_width = floor((panel_width + 1e-8) * 1000) / 1000
    slot, y = 0, slots[0][2]
    slot_columns = {}
    band_height = 0
    index = 0
    while index < len(groups):
        band = []
        used = 0.0
        while index < len(groups):
            min_w = min_widths[index]
            needed = min_w if not band else used + _CHOICE_COLUMN_GAP + min_w
            if needed > full_width + 1e-8:
                break
            band.append((groups[index], min_w))
            used = needed
            index += 1
        band_height = max((len(group) - 1) * _CHOICE_ROW_PITCH + _CHOICE_HEIGHT for group, _ in band)
        next_slot, next_y = _advance_past_obstacles(slot, y, full_width, band_height, slots, obstacles)
        if next_slot is None:
            return None
        slot, y = next_slot, next_y
        page, left, _ = slots[slot]
        prev = slot_columns.get(slot)
        is_trailing = index == len(groups)
        if prev and is_trailing and len(band) < len(prev) and all(min_w <= prev[i][1] + 1e-8 for i, (_, min_w) in enumerate(band)):
            placements = [(prev[i][0], prev[i][1]) for i in range(len(band))]
        else:
            extra = max(0.0, full_width - used)
            add = extra / len(band)
            placements = []
            cursor = 0.0
            for i, (_, min_w) in enumerate(band):
                width = round(full_width - cursor, 3) if i == len(band) - 1 else round(min_w + add, 3)
                placements.append((round(left + cursor, 3), width))
                cursor += width + _CHOICE_COLUMN_GAP
            slot_columns[slot] = placements
        for (group, _), (col_x, col_width) in zip(band, placements):
            for row, question in enumerate(group):
                question['choice_group'] = group[0]['id']
                question['shared_choice_frame'] = True
                question['regions'] = [dict(page=page, x=col_x,
                                            y=round(y + row * _CHOICE_ROW_PITCH, 3), width=col_width, height=_CHOICE_HEIGHT)]
        if index < len(groups):
            y += _CHOICE_GROUP_PITCH
    return slot, y + band_height + 4


def _blank_content(widths, available, labels=None):
    rows, row, used = [], [], 0
    for index, width in enumerate(widths):
        marker = labels[index] if labels is not None else ''
        prefix = f'<span style="font-size:9pt">{escape(marker)}&nbsp;</span>' if marker else ''
        occupied = width + (pdfmetrics.stringWidth(marker + '\u00a0', FONT, 9) / mm if marker else 0)
        if occupied > available:
            return None
        gap = _BLANK_GAP if row else 0
        if row and used + gap + occupied > available:
            rows.append(row)
            row, used, gap = [], 0, 0
        row.append(f'{prefix}<span data-answer-line="{width}">&nbsp;</span>')
        used += gap + occupied
    rows.append(row)
    space = '<span style="font-size:12pt">&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;</span>'
    return ''.join(f'<div data-line-leading="22.68">{space.join(row)}</div>' for row in rows)


def _subjective_region(page, left, top, width, height):
    return dict(page=page, x=left, y=top, width=width, height=height, min_height=height,
                anchor_page=page, anchor_x=left, anchor_y=top)


def _measure_block(block, spec, width, template, figures):
    style = block['style']
    figure_height = 0
    if figure_id := spec.get('figure_id'):
        if figure_id not in figures:
            raise ValueError('请先上传题目所引用的原卷插图')
        figure = figures[figure_id]
        figure_height = round(min(108, (width - 6) * figure['height'] / figure['width']), 3)
        block.update(image_asset_id=figure['asset_id'], image_height=figure_height)
    if style == 'rich':
        if spec.get('writing') == 'rich':
            block['content_html'] = spec['content_html']
            return max(18.0, required_height(block, width, template))
        content = _blank_content(spec['blank_widths'], width - 6, spec.get('blank_labels'))
        if content is None:
            return None
        block['content_html'] = content
        return required_height(block, width, template)
    text_height = 0.0
    if block.get('content_html'):
        try:
            text_height = rich_layout(
                block['content_html'], (width - 6) * mm, 10000 * mm, **paper.text_layout_options(template),
            ) / mm
        except TemplateValidationError as exc:
            raise ValueError(exc.public_message) from exc
    if style == 'grid':
        cell = float(block.get('cell_size', _GRID_CELL))
        row_count = ceil(spec['characters'] / floor((width - 6) / cell))
        return round(13 + text_height + row_count * cell + figure_height, 3)
    line_count = spec.get('lines', 1)
    base = 7 if style == 'line' else 10
    height = round(base + text_height + line_count * _LINE_STEP + figure_height, 3)
    return max(height, required_height(block, width, template)) if style == 'line' else height


def _find_column(slots, start, y, height):
    return next((index for index in range(start, len(slots))
                 if (y if index == start else slots[index][2]) + height <= _BOTTOM), None)


def _place_major(question, spec, slots, start, y, width, template, figures, *, allow_split=False, obstacles=()):
    heading = spec.get('label', str(question['number']))
    blocks, heights = [], []
    for index, subitem in enumerate(spec['subitems']):
        marker = subitem['label']
        block = {**_print_style(subitem), 'print_label': f'{heading} {marker}' if index == 0 else marker}
        height = _measure_block(block, subitem, width, template, figures)
        if height is None:
            return None
        blocks.append(block)
        heights.append(height)
    if not allow_split:
        slot, top_y = _advance_past_obstacles(start, y, width, sum(heights), slots, obstacles)
        if slot is not None:
            page, left, _ = slots[slot]
            position = top_y
            regions = []
            for index, height in enumerate(heights, 1):
                regions.append({**_subjective_region(page, left, position, width, height), 'print_part': index})
                position += height
            question.update(print_parts=blocks, regions=regions, review_layout='paper')
            return slot, position + 2
        if sum(heights) <= max(_BOTTOM - top for _, _, top in slots):
            return None
    slot = start
    position = y
    regions = []
    for index, height in enumerate(heights, 1):
        next_slot, next_pos = _advance_past_obstacles(slot, position, width, height, slots, obstacles)
        if next_slot is None:
            return None
        slot, position = next_slot, next_pos
        page, left, _ = slots[slot]
        regions.append({**_subjective_region(page, left, position, width, height), 'print_part': index})
        position += height
    same_column = len({(r['page'], r['x']) for r in regions}) == 1
    question.update(print_parts=blocks, regions=regions, review_layout='paper' if same_column else 'stack')
    return slot, position + 2


def _advance_past_obstacles(slot, y, width, height, slots, obstacles):
    while slot < len(slots):
        page, left, top = slots[slot]
        y = max(y, top)
        col_obs = sorted(
            [item for item in obstacles if item['page'] == page and item['x'] < left + width and item['x'] + item['width'] > left],
            key=lambda item: item['y'],
        )
        for item in col_obs:
            if item['y'] < y + height and item['y'] + item['height'] > y:
                y = item['y'] + item['height'] + 1.5
        if y + height <= _BOTTOM:
            return slot, y
        slot += 1
        if slot < len(slots):
            y = slots[slot][2]
    return None, y


def _place_section_title(title, slot, y, width, template, slots, obstacles, min_follow_height):
    html = title if '<' in title and '>' in title else f'<p><b>{escape(title)}</b></p>'
    try:
        measured = rich_layout(html, width * mm, 10000 * mm, **paper.text_layout_options(template)) / mm
    except TemplateValidationError as exc:
        raise ValueError(exc.public_message) from exc
    note_height = round(max(6.0, measured + 1.5), 2)
    next_slot, next_y = _advance_past_obstacles(slot, y, width, note_height + min_follow_height + 1.5, slots, obstacles)
    if next_slot is None:
        return None
    page, left, _ = slots[next_slot]
    note = {'id': str(uuid4()), 'page': page, 'x': left, 'y': round(next_y, 3), 'width': width, 'height': note_height, 'html': html}
    template.setdefault('print_notes', []).append(note)
    obstacles.append(note)
    return next_slot, next_y + note_height + 1.5


def _place(template, proposed, figures, *, compact=False):
    paper_width, _ = dimensions(template)
    count = panels(template)
    panel_width = (paper_width - 24 - (count - 1) * 8) / count
    width = floor((panel_width + 1e-8) * 10) / 10
    slots = [(page, ceil((12 + panel * (panel_width + 8) - 1e-8) * 1000) / 1000,
              sheet_style.body_top(template, page, panel))
             for page in range(1, template['sides'] + 1) for panel in range(count)]
    obstacles = [
        *[item for item in template.get('print_notes', []) if item['page'] <= template['sides'] and item.get('overlay') is False],
        *[item for item in template.get('forbidden_regions', []) if item['page'] <= template['sides']],
    ]
    choices = [q for q, _ in proposed if q['type'] != 'subjective']
    position = _place_choices(choices, slots, panel_width, obstacles=obstacles)
    if position is None:
        return False
    slot, y = position
    template['objective_groups'] = []
    template['questions'] = choices
    from .objective_groups import ensure_objective_groups
    ensure_objective_groups(template, repack=False)
    for grp in template.get('objective_groups', []):
        if round(float(grp.get('y', 0)) + float(grp.get('height', 0)), 3) > _BOTTOM:
            return False
    if template.get('objective_groups'):
        last_grp = template['objective_groups'][-1]
        last_page = int(last_grp.get('page', 1) or 1)
        last_panel = int(last_grp.get('panel', 0) or 0)
        grp_bottom = round(float(last_grp.get('y', 0)) + float(last_grp.get('height', 0)), 3)
        last_slot = (last_page - 1) * count + last_panel
        if 0 <= last_slot < len(slots) and (last_slot > slot or (last_slot == slot and grp_bottom + 2 > y)):
            slot, y = last_slot, grp_bottom + 2
            if y >= _BOTTOM:
                slot += 1
                if slot < len(slots):
                    y = slots[slot][2]

    for question, spec in ((q, spec) for q, spec in proposed if q['type'] == 'subjective'):
        if 'subitems' in spec:
            if spec.get('section_title'):
                first_h = _measure_block({**_print_style(spec['subitems'][0])}, spec['subitems'][0], width, template, figures) or 18
                placed_title = _place_section_title(spec['section_title'], slot, y, width, template, slots, obstacles, min(first_h, 24))
                if placed_title is None:
                    return False
                slot, y = placed_title
            position = _place_major(question, spec, slots, slot, y, width, template, figures, allow_split=compact, obstacles=obstacles)
            if position is None:
                return False
            slot, y = position
            continue
        style = question['style']
        whole_height = _measure_block(question, spec, width, template, figures)
        if whole_height is None:
            return False
        if spec.get('section_title'):
            is_fixed_block = style == 'rich' or 'figure_id' in spec or question.get('content_html')
            if is_fixed_block or not compact:
                need_after_title = whole_height
            elif style == 'grid':
                cell_tmp = float(question.get('cell_size', _GRID_CELL))
                units_tmp = ceil(spec['characters'] / floor((width - 6) / cell_tmp))
                need_after_title = 13 + min(units_tmp, 3) * cell_tmp
            else:
                units_tmp = spec.get('lines', 1)
                base_tmp = 7 if style == 'line' else 10
                need_after_title = base_tmp + min(units_tmp, 3) * _LINE_STEP
            placed_title = _place_section_title(spec['section_title'], slot, y, width, template, slots, obstacles, need_after_title)
            if placed_title is None:
                return False
            slot, y = placed_title
        if style == 'rich' or 'figure_id' in spec or question.get('content_html'):
            next_slot, next_y = _advance_past_obstacles(slot, y, width, whole_height, slots, obstacles)
            if next_slot is None:
                return False
            slot, y = next_slot, next_y
            page, left, _ = slots[slot]
            question['regions'] = [_subjective_region(page, left, y, width, whole_height)]
            y += whole_height + 2
            continue
        if style == 'grid':
            cell = float(question.get('cell_size', _GRID_CELL))
            units = ceil(spec['characters'] / floor((width - 6) / cell))
            base = 13
            step = cell
        else:
            units = spec.get('lines', 1)
            base = 7 if style == 'line' else 10
            step = _LINE_STEP
        if not compact or floor((_BOTTOM - y - base) / step) < min(units, 3):
            next_slot, next_y = _advance_past_obstacles(slot, y, width, whole_height, slots, obstacles)
            if next_slot is not None:
                slot, y = next_slot, next_y
        pieces = []
        while slot < len(slots) and units:
            # An essay continuation keeps the same scoring item as the first area.
            next_slot, next_y = _advance_past_obstacles(slot, y, width, base + min(units, 3) * step, slots, obstacles)
            if next_slot is None:
                return False
            slot, y = next_slot, next_y
            page, left, _ = slots[slot]
            blocking = [
                item for item in obstacles
                if item['page'] == page and item['x'] < left + width and item['x'] + item['width'] > left and item['y'] + item['height'] > y
            ]
            next_obs = min(blocking, key=lambda item: item['y'], default=None)
            next_obs_top = (next_obs['y'] - 1.5) if next_obs is not None else _BOTTOM
            limit_y = min(_BOTTOM, next_obs_top)
            available = floor((limit_y - y - base) / step)
            if available >= min(units, 3):
                placed = min(units, available)
                height = round(base + placed * step, 3)
                piece = _subjective_region(page, left, y, width, height)
                if style == 'line':
                    piece['lines'] = placed
                pieces.append(piece)
                y += height + 2
                units -= placed
                if units and limit_y < _BOTTOM:
                    continue
            elif next_obs is not None and next_obs['y'] + next_obs['height'] + 2 < _BOTTOM:
                y = next_obs['y'] + next_obs['height'] + 2
                continue
            if units:
                slot += 1
                if slot < len(slots):
                    y = slots[slot][2]
        if units:
            return False
        if style == 'line' and len(pieces) == 1:
            pieces[0].pop('lines', None)
        elif style == 'line' and len(pieces) > 1:
            question['lines'] = sum(p.get('lines', 0) for p in pieces)
            template['auto_subjective_layout'] = False
        question['regions'] = pieces
    return True


def build_paper_draft(template, spec, *, figures=None):
    """Create geometry in standard paper coordinates and validate the whole draft."""
    statistics = bool(template.get('statistics_mode'))
    spec = validate_paper_spec(spec, statistics=statistics)
    proposed, warnings = _new_questions(template, spec, statistics)
    figures = figures or {}
    chosen_paper = spec.get('paper', template['paper'])
    requested_columns = spec.get('sheet_columns')
    if requested_columns is not None:
        if chosen_paper == 'A4' and requested_columns != 1:
            raise ValueError('A4 纸型仅支持单栏（sheet_columns=1）')
        if chosen_paper == 'A3' and requested_columns not in (2, 3):
            raise ValueError('A3 纸型支持 2 栏或 3 栏')
        columns = requested_columns
    else:
        columns = panels(template) if chosen_paper == template['paper'] else (2 if chosen_paper == 'A3' else 1)
    preferred = chosen_paper, spec.get('sides', template['sides']), columns
    if spec.get('lock_format'):
        fallback = [('A3', preferred[1], count) for count in (2, 3)] if chosen_paper == 'A3' and requested_columns is None else []
    else:
        fallback = [(chosen_paper, 2, columns), ('A3', 2, 2), ('A3', 2, 3)]
        if chosen_paper == 'A4' and preferred[1] == 1:
            fallback.insert(1, ('A3', 1, 2))
    validation = []
    best = None
    compact_sequence = (True,) if spec.get('compact') else (False, True)
    for size, sides, columns in dict.fromkeys([preferred, *fallback]):
        for compact in compact_sequence:
            draft = {**template, 'paper': size, 'sides': sides, 'sheet_columns': columns,
                     'objective_groups': [], 'questions': [],
                     'print_notes': deepcopy(spec.get('print_notes', [])),
                     'forbidden_regions': deepcopy(spec.get('forbidden_regions', [])),
                     'uniform_subjective': not statistics,
                     'layout_version': 4, 'auto_subjective_layout': not statistics}
            for key in ('subtitle', 'font_size', 'leading', 'column_frame', 'notice_template', 'candidate_length', 'fiducial_mode', 'positioning_markers'):
                if key in spec:
                    draft[key] = deepcopy(spec[key])
            placed = deepcopy(proposed)
            if not _place(draft, placed, figures, compact=compact):
                continue
            draft['questions'] = [question for question, _ in placed]
            if title := spec.get('title'):
                draft['name'] = title if title.endswith('答题卡') else title + '答题卡'
            validation = issues(draft, complete=True, require_answers=False)
            if validation:
                continue
            draft['auto_subjective_layout'] = False
            choices_on_back = sum(question['type'] != 'subjective' and question['regions'][0]['page'] == 2
                                  for question in draft['questions'])
            if best is None or choices_on_back < best[0]:
                best = choices_on_back, (size, sides, columns), draft
            if not choices_on_back:
                break
        if best is not None and not best[0]:
            break
    if best is not None:
        _, (size, sides, columns), draft = best
        if (size, sides, columns) != preferred:
            direction = '双面' if sides == 2 else '单面'
            warnings.append(f'已用 {size} {direction}集中排布选择题并预留作答空间')
        return draft, [*warnings, *spec['notes']]
    if spec.get('lock_format'):
        direction = '双面' if preferred[1] == 2 else '单面'
        message = f'{chosen_paper} {direction}排不下全部题目，请调整作答空间或确认新的纸型和面数。'
        raise ValueError(message + '；'.join(validation[:8]))
    if validation:
        raise ValueError('；'.join(validation[:8]))
    raise ValueError('题卡版面不足，请核对题量、插图裁切和作答空间。同一道大题的小题需要排在同一栏。')
