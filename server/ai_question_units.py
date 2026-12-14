"""Validate the source numbering of subjective items submitted by external AI."""
import re
from unicodedata import normalize
from .question_numbers import is_valid_question_number, question_number_str, question_sort_key


# Only standalone part markers count here. Section titles may end in a
# parenthesized number range or a score.
_NESTED = re.compile(
    r'^(?:第\s*)?(?:\d+(?:\s*[.、:_-])?\s*)?'
    r'(?:\(\s*(?:[0-9]{1,4}|[a-z]|[ivxlcdm]{1,8}|[一二三四五六七八九十甲乙丙丁]{1,4})\s*\)'
    r'|第\s*(?:[0-9]{1,4}|[一二三四五六七八九十]{1,4})\s*(?:小?问|小题))',
    re.IGNORECASE,
)
_SUB_DECIMAL = re.compile(r'^(?:第\s*)?\d+\s*(?:[.．_-]\s*\d+|题\s*(?:\(\s*[0-9一二三四五六七八九十a-z]+\s*\)|第\s*[0-9一二三四五六七八九十]+\s*小?问|问\s*\d+))', re.IGNORECASE)
_CIRCLED = re.compile(r'^(?:(?:第\s*)?\d+(?:\s*[.．、:：])?\s*)?[①-⑳㉑-㉟㊱-㊿❶-❿]')
_PRINTED_NUMBER = re.compile(r'(?:第\s*)?(\d{1,6})(?=\s*[.、:题]|\s|$)')
_NUMBER_ONLY = re.compile(r'(?:第\s*)?\d{1,6}\s*[.、:题]?')
_RANGE = re.compile(r'(\d{1,4})\s*[-–—~〜至]\s*(\d{1,4})\s*\)?$')


def major_subjective_label(value, number, *, allow_split=False):
    if not isinstance(value, str) or any(ord(character) < 32 for character in value):
        raise ValueError(f'第 {number} 题须提交原卷上的主编号或独立节名称')
    text = ' '.join(value.split())
    if not 1 <= len(text) <= 40:
        raise ValueError(f'第 {number} 题的主编号或独立节名称须为 1 至 40 个字符')
    if allow_split:
        return text
    normalized = normalize('NFKC', text)
    if _NESTED.match(normalized) or _SUB_DECIMAL.match(normalized) or _CIRCLED.match(text):
        raise ValueError(f'“{text}”是题内小问，请归入所属大题的作答区并在大题上统一设分（若用户已明确确认需单独拆题或保留该编号，可传 force=true 重新提交）')
    printed = _PRINTED_NUMBER.match(normalized)
    major = int(str(number).split('.')[0]) if isinstance(number, str) and '.' in number else number
    if printed and int(printed[1]) != major:
        raise ValueError(f'第 {number} 题须沿用原卷主编号 {printed[1]}（若用户已明确确认需保留该编号，可传 force=true 重新提交）')
    return text


def validate_draft_subjective_labels(questions, previous_questions=None, *, allow_split=False):
    """Reject split sub-question labels newly introduced or modified by external AI unless forced."""
    previous = {
        item.get('id'): item.get('print_label')
        for item in (previous_questions or [])
        if isinstance(item, dict) and item.get('id')
    }
    for question in questions:
        if not isinstance(question, dict) or question.get('type') != 'subjective':
            continue
        label = question.get('print_label')
        if isinstance(label, str) and label.strip():
            qid = question.get('id')
            if qid in previous and previous[qid] == label:
                continue
            number = question.get('number')
            if is_valid_question_number(number):
                major_subjective_label(label, number, allow_split=allow_split)


def _part_label(value):
    if not isinstance(value, str) or not 1 <= len(value.strip()) <= 20:
        raise ValueError('每个小问标签须为 1 至 20 个字符')
    return normalize('NFKC', value.strip())


def subjective_unit_range(number, printed, span=None):
    raw = _RANGE.search(normalize('NFKC', printed))
    printed_span = [int(raw[1]), int(raw[2])] if raw else None
    if span is None and printed_span is None:
        return None
    if (not isinstance(span, list) or len(span) != 2 or any(type(item) is not int for item in span)
            or not number == span[0] < span[1] <= 9999 or printed_span and printed_span != span):
        raise ValueError(f'第 {number} 题的独立大节须提交实际印刷题号范围，number 取首个小题号')
    return span


def check_subjective_unit_overlap(span, all_numbers):
    if any(span[0] < number <= span[1] for number in all_numbers):
        raise ValueError(f'第 {span[0]}–{span[1]} 题属于同一大节，请合并为一个主观阅卷项（若用户已明确确认需单独拆题评分，可传 force=true 重新提交）')


def validate_subjective_units(raw, questions, *, allow_split=False):
    """Match one scoring item to each source unit and all its named answer parts."""
    written = {question_number_str(question['number']): question for question in questions if question['type'] == 'subjective'}
    if not isinstance(raw, list) or len(raw) != len(written):
        raise ValueError('subjective_units 须逐一对应原卷的主观大题或独立大节，每个单位仅提交一条主观题（若用户已明确确认需单独拆题评分，可传 force=true 重新提交）')
    all_numbers = [question['number'] for question in questions if isinstance(question.get('number'), int)]
    units = {}
    for unit in raw:
        number = unit.get('number') if isinstance(unit, dict) else None
        num_key = question_number_str(number)
        if not is_valid_question_number(number) or num_key not in written or num_key in units:
            raise ValueError('subjective_units 的主编号须与主观题一一对应，请合并题内小问（若用户已明确确认需单独拆题评分，可传 force=true 重新提交）')
        printed = major_subjective_label(unit.get('printed'), number, allow_split=allow_split)
        parts = unit.get('parts')
        if not isinstance(parts, list) or len(parts) > 100:
            raise ValueError(f'第 {number} 题须列出原卷的小问标签，无小问时填空数组')
        question = written[num_key]
        layout_parts = [part['label'] for part in question.get('subitems', [])] or question.get('blank_labels', [])
        if [_part_label(part) for part in parts] != [_part_label(part) for part in layout_parts]:
            raise ValueError(f'第 {number} 题的小问须按原卷顺序完整放入同一大题的 subitems 或 blank_labels')
        clean = {'number': number, 'printed': printed, 'parts': list(parts)}
        if isinstance(number, int) and (span := subjective_unit_range(number, printed, unit.get('range'))):
            if not allow_split:
                check_subjective_unit_overlap(span, all_numbers)
            if len(parts) < span[1] - span[0] + 1:
                raise ValueError(f'第 {span[0]}–{span[1]} 题须为每个印刷小题保留作答区与标签')
            clean['range'] = span
        if 'label' not in question and not _NUMBER_ONLY.fullmatch(normalize('NFKC', printed)):
            question['label'] = printed
        units[num_key] = clean
    return [units[k] for k in sorted(units, key=lambda key: question_sort_key(units[key]['number']))]
