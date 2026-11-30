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
_CHOICE_HEIGHT = 6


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
            if writing not in ('blank', 'lines', 'essay'):
                raise ValueError(f'{label}作答样式应为 blank、lines 或 essay')
            item['writing'] = writing
            if writing == 'essay':
                item['characters'] = _integer(question.get('characters', 600), 1, 2000, label + '字数')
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
                            choice_style='compact', choice_group='paper-ai-choices')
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
            question.update(options=options, choice_style='compact', choice_group='paper-ai-choices')
        elif data.get('writing') == 'essay':
            question.update(style='grid', cell_size=_GRID_CELL)
        elif data.get('writing') == 'lines':
            question.update(style='line', lines=data['lines'])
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


def _place(template, proposed):
    paper_width, _ = dimensions(template)
    count = panels(template)
    panel_width = (paper_width - 24 - (count - 1) * 8) / count
    width = floor((panel_width + 1e-8) * 10) / 10
    slots = [(page, ceil((12 + panel * (panel_width + 8) - 1e-8) * 1000) / 1000,
              sheet_style.body_top(template, page, panel))
             for page in range(1, template['sides'] + 1) for panel in range(count)]
    choices = [q for q, _ in proposed if q['type'] != 'subjective']
    subjective = [(q, spec) for q, spec in proposed if q['type'] == 'subjective']
    slot, offset, y = 0, 0, slots[0][2]
    for question in choices:
        choice_width = 16 + (question['options'] - 1) * 5
        if choice_width > width:
            return False
        if offset + choice_width > width:
            y += _CHOICE_HEIGHT
            offset = 0
        if y + _CHOICE_HEIGHT > _BOTTOM:
            slot += 1
            if slot == len(slots):
                return False
            y = slots[slot][2]
            offset = 0
        page, left, _ = slots[slot]
        question['regions'] = [dict(page=page, x=left+offset, y=y, width=choice_width, height=_CHOICE_HEIGHT)]
        offset += choice_width + 2
    if choices:
        y += _CHOICE_HEIGHT + 4

    for question, spec in subjective:
        style = question['style']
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
                pieces.append(dict(page=page, x=left, y=y, width=width, height=height,
                                   min_height=height, anchor_page=page, anchor_x=left, anchor_y=y))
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
    current = template['paper'], template['sides'], panels(template)
    fallback = [(current[0], 2, current[2]), ('A3', 2, 2), ('A3', 2, 3)]
    validation = []
    for size, sides, columns in dict.fromkeys([current, *fallback]):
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
        if (size, sides, columns) != current:
            direction = '双面' if sides == 2 else '单面'
            warnings.append(f'已用 {size} {direction}保留完整作答空间')
        draft['auto_subjective_layout'] = False
        return draft, [*warnings, *spec['notes']]
    if validation:
        raise ValueError('；'.join(validation[:8]))
    raise ValueError('原卷题量或作答空间超出最大题卡版面，请核对重复题号和作答空间估计')
