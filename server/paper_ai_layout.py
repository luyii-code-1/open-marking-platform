"""Build a printable system card from a structured reading of an exam paper."""
from copy import deepcopy
from math import ceil, floor
from uuid import uuid4

from . import sheet_style
from .omr import dimensions, panels
from .subjective_layout import required_height
from .template_checks import issues


_MAX_QUESTIONS = 150
_BOTTOM = 270
_GRID_CELL = 8
_LINE_STEP = 8
_CHOICE_ROWS = 5
_CHOICE_HEIGHT = 4.6
_CHOICE_ROW_PITCH = 4.8
_CHOICE_GROUP_PITCH = 27
_CHOICE_COLUMN_GAP = 3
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


def validate_paper_spec(body, *, statistics=False):
    """Keep only recognised exam facts and layout hints from the request."""
    questions = body.get('questions')
    if not isinstance(questions, list) or not 1 <= len(questions) <= _MAX_QUESTIONS:
        raise ValueError(f'请提供 1 至 {_MAX_QUESTIONS} 道已确认题号的试题')
    result = []
    numbers = set()
    for question in questions:
        if not isinstance(question, dict):
            raise ValueError('每道试题应为一个对象')
        number = _integer(question.get('number'), 1, 9999, '题号')
        if number in numbers:
            raise ValueError(f'第 {number} 题重复，请合并同题的小问或续页')
        numbers.add(number)
        label = f'第 {number} 题'
        kind = question.get('type')
        if statistics:
            if kind not in ('single', 'multiple'):
                raise ValueError(f'{label}须为单选或多选，请将非选择项写入待核对事项')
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
            writing = question.get('writing', 'blank')
            if writing not in ('blank', 'blanks', 'lines', 'essay'):
                raise ValueError(f'{label}作答样式应为 blank、blanks、lines 或 essay')
            item['writing'] = writing
            if writing == 'essay':
                item['characters'] = _integer(question.get('characters', 600), 1, 2000, label + '字数')
            elif writing == 'blanks':
                widths = question.get('blank_widths')
                if not isinstance(widths, list) or not 1 <= len(widths) <= 100:
                    raise ValueError(f'{label}须提供 1 至 100 段短横线的宽度')
                item['blank_widths'] = [_integer(width, 12, 100, label + '短横线宽度（毫米）') for width in widths]
            else:
                item['lines'] = _integer(question.get('lines', 4 if writing == 'lines' else 3), 1, 32, label + '作答行数')
        else:
            options = question.get('options')
            item['options'] = None if options is None else _integer(options, 2, 26, label + '选项数')
        result.append(item)
    notes = body.get('notes', [])
    if not isinstance(notes, list) or len(notes) > 12:
        raise ValueError('待核对事项应为不超过 12 项的列表')
    spec = dict(questions=sorted(result, key=lambda q: q['number']),
                notes=list(dict.fromkeys(_plain(note, 120, '待核对事项') for note in notes)))
    if 'paper' in body:
        if body['paper'] not in ('A3', 'A4'):
            raise ValueError('纸型应为 A3 或 A4')
        spec['paper'] = body['paper']
    if 'sides' in body:
        spec['sides'] = _integer(body['sides'], 1, 2, '题卡面数')
    if body.get('title') is not None:
        spec['title'] = _plain(body['title'], 64, '试卷标题')
    return spec


def _number_text(numbers):
    groups = []
    start = end = numbers[0]
    for number in numbers[1:]:
        if number == end + 1:
            end = number
        else:
            groups.append(str(start) if start == end else f'{start}–{end}')
            start = end = number
    groups.append(str(start) if start == end else f'{start}–{end}')
    return '、'.join(groups)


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
        elif data.get('writing') == 'essay':
            question.update(style='grid', cell_size=_GRID_CELL)
        elif data.get('writing') == 'lines':
            question.update(style='line', lines=data['lines'])
        elif data.get('writing') == 'blanks':
            question['style'] = 'rich'
        else:
            question['style'] = 'none'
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


def _place_choices(choices, slots, panel_width):
    if not choices:
        return 0, slots[0][2]
    gap = _CHOICE_COLUMN_GAP
    widest = max(12 + (question['options'] - 1) * 5 for question in choices)
    columns = min(4, max(1, floor((panel_width + gap) / (widest + gap + 6))))
    width = floor((panel_width - (columns - 1) * gap) / columns * 10) / 10
    if width < widest:
        return None
    per_band = columns * _CHOICE_ROWS
    slot, y = 0, slots[0][2]
    for start in range(0, len(choices), per_band):
        band = choices[start:start+per_band]
        height = (min(len(band), _CHOICE_ROWS) - 1) * _CHOICE_ROW_PITCH + _CHOICE_HEIGHT
        if y + height > _BOTTOM:
            slot += 1
            if slot == len(slots):
                return None
            y = slots[slot][2]
        page, left, _ = slots[slot]
        for index, question in enumerate(band):
            column, row = divmod(index, _CHOICE_ROWS)
            question['choice_group'] = band[column * _CHOICE_ROWS]['id']
            question['regions'] = [dict(page=page, x=round(left + column * (width + gap), 3),
                                        y=round(y + row * _CHOICE_ROW_PITCH, 3), width=width, height=_CHOICE_HEIGHT)]
        if start + len(band) == len(choices):
            return slot, y + height + 4
        y += _CHOICE_GROUP_PITCH


def _blank_content(widths, available):
    rows, row, used = [], [], 0
    for width in widths:
        gap = _BLANK_GAP if row else 0
        if row and used + gap + width > available:
            rows.append(row)
            row, used, gap = [], 0, 0
        row.append(f'<span data-answer-line="{width}">&nbsp;</span>')
        used += gap + width
    rows.append(row)
    space = '<span style="font-size:12pt">&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;</span>'
    return ''.join(f'<div data-line-leading="22.68">{space.join(row)}</div>' for row in rows)


def _subjective_region(page, left, top, width, height):
    return dict(page=page, x=left, y=top, width=width, height=height, min_height=height,
                anchor_page=page, anchor_x=left, anchor_y=top)


def _place(template, proposed):
    paper_width, _ = dimensions(template)
    count = panels(template)
    panel_width = (paper_width - 24 - (count - 1) * 8) / count
    width = floor((panel_width + 1e-8) * 10) / 10
    slots = [(page, ceil((12 + panel * (panel_width + 8) - 1e-8) * 1000) / 1000,
              sheet_style.body_top(template, page, panel))
             for page in range(1, template['sides'] + 1) for panel in range(count)]
    position = _place_choices([q for q, _ in proposed if q['type'] != 'subjective'], slots, panel_width)
    if position is None:
        return False
    slot, y = position

    for question, spec in ((q, spec) for q, spec in proposed if q['type'] == 'subjective'):
        style = question['style']
        if style == 'rich':
            # The rich text renderer paints one set of independent answer lines per question.
            question['content_html'] = _blank_content(spec['blank_widths'], width - 6)
            height = required_height(question, width, template)
            while slot < len(slots) and y + height > _BOTTOM:
                slot += 1
                if slot < len(slots):
                    y = slots[slot][2]
            if slot == len(slots):
                return False
            page, left, _ = slots[slot]
            question['regions'] = [_subjective_region(page, left, y, width, height)]
            y += height + 2
            continue
        if style == 'grid':
            units = ceil(spec['characters'] / floor((width - 6) / _GRID_CELL))
            base = 13
        else:
            units = spec.get('lines', 1)
            base = 14 if style == 'line' else 15
        if style == 'line':
            required = required_height(question, width, template)
            whole_height = max(required, base + units * _LINE_STEP)
        else:
            whole_height = base + units * _LINE_STEP
        position = next((
            index for index in range(slot, len(slots))
            if (y if index == slot else slots[index][2]) + whole_height <= _BOTTOM
        ), None)
        if position is not None and position != slot:
            slot, y = position, slots[position][2]
        pieces = []
        while slot < len(slots) and units:
            # An essay continuation keeps the same scoring item as the first area.
            available = floor((_BOTTOM - y - base) / _LINE_STEP)
            if available >= min(units, 3):
                placed = min(units, available)
                page, left, _ = slots[slot]
                height = base + placed * _LINE_STEP
                pieces.append(_subjective_region(page, left, y, width, height))
                y += height + 2
                units -= placed
            if units:
                slot += 1
                if slot < len(slots):
                    y = slots[slot][2]
        if units:
            return False
        if style == 'line' and len(pieces) > 1:
            # The printable default derives each continuation's line count from its height.
            question.pop('lines', None)
            template['auto_subjective_layout'] = False
        question['regions'] = pieces
    return True


def build_paper_draft(template, spec):
    """Create geometry in standard paper coordinates and validate the whole draft."""
    statistics = bool(template.get('statistics_mode'))
    spec = validate_paper_spec(spec, statistics=statistics)
    proposed, warnings = _new_questions(template, spec, statistics)
    chosen_paper = spec.get('paper', template['paper'])
    columns = panels(template) if chosen_paper == template['paper'] else (2 if chosen_paper == 'A3' else 1)
    preferred = chosen_paper, spec.get('sides', template['sides']), columns
    fallback = [(chosen_paper, 2, columns), ('A3', 2, 2), ('A3', 2, 3)]
    if chosen_paper == 'A4' and preferred[1] == 1:
        fallback.insert(1, ('A3', 1, 2))
    validation = []
    for size, sides, columns in dict.fromkeys([preferred, *fallback]):
        draft = {**template, 'paper': size, 'sides': sides, 'sheet_columns': columns,
                 'print_notes': [], 'forbidden_regions': [], 'uniform_subjective': not statistics,
                 'layout_version': 3, 'auto_subjective_layout': not statistics}
        placed = deepcopy(proposed)
        if not _place(draft, placed):
            continue
        draft['questions'] = [question for question, _ in placed]
        if title := spec.get('title'):
            draft['name'] = title if title.endswith('答题卡') else title + '答题卡'
        validation = issues(draft, complete=True, require_answers=False)
        if validation:
            continue
        if (size, sides, columns) != preferred:
            direction = '双面' if sides == 2 else '单面'
            warnings.append(f'已用 {size} {direction}保留完整作答空间')
        draft['auto_subjective_layout'] = False
        return draft, [*warnings, *spec['notes']]
    if validation:
        raise ValueError('；'.join(validation[:8]))
    raise ValueError('原卷题量或作答空间超出最大题卡版面，请核对重复题号和作答空间估计')
