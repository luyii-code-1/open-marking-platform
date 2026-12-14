"""Hierarchical decimal question numbers, natural ordering, grouping, and unpublished card migration."""
import json
import re
from unicodedata import normalize as _unicode_normalize

_DOTTED_RE = re.compile(r'^\s*(\d+(?:\.\d+){0,3})\s*$')
_FLEX_PAREN_RE = re.compile(r'^\s*(?:第\s*)?(\d{1,4})\s*题?\s*((?:\s*[\(（]\s*\d{1,3}\s*[\)）])+)\s*$')
_PAREN_SEG_RE = re.compile(r'[\(（]\s*(\d{1,3})\s*[\)）]')
_EMBED_PAREN_RE = re.compile(r'^(?:第\s*)?(\d{1,4})\s*题?\s*((?:\s*[\(（]\s*\d{1,3}\s*[\)）])+)(?:[\s.．、:：]*([\s\S]*))?$')
_EMBED_DOTTED_RE = re.compile(r'^(?:第\s*)?(\d{1,4}(?:\.\d{1,3}){1,3})\s*(?:题)?(?:[\s、:：]+([\s\S]*)|[.．]\s+([\s\S]*)|$)$')
_EMBED_INT_RE = re.compile(r'^(?:第\s*)?(\d{1,4})\s*(?:题)?(?:\s+([\s\S]*)|$)$')
_UNIT_FOLLOW_RE = re.compile(r'^\s*(?:分|页|行|字|个|次|倍|%|毫米|mm|pt)\b', re.I)


def normalize_question_number(value):
    """Return canonical int (>=1) or dotted string ('1.1', '2.1.2'), else None."""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int):
        return value if 1 <= value <= 999999 else None
    if isinstance(value, str):
        text = _unicode_normalize('NFKC', value).strip()
        match = _DOTTED_RE.match(text)
        if not match:
            return None
        parts = match.group(1).split('.')
        nums = [int(part) for part in parts]
        if any(n < 1 or n > 999999 for n in nums):
            return None
        if len(nums) == 1:
            return nums[0]
        return '.'.join(str(n) for n in nums)
    return None


def parse_flexible_question_number(value):
    """Accept integers, dotted strings ('1.1'), and parenthesized forms ('26(1)' -> '26.1')."""
    direct = normalize_question_number(value)
    if direct is not None:
        return direct
    if not isinstance(value, str):
        return None
    text = _unicode_normalize('NFKC', value).strip()
    match = _FLEX_PAREN_RE.match(text)
    if not match:
        return None
    major = int(match.group(1))
    subs = [int(s) for s in _PAREN_SEG_RE.findall(match.group(2))]
    if major < 1 or not subs or any(s < 1 for s in subs) or 1 + len(subs) > 4:
        return None
    return '.'.join([str(major), *(str(s) for s in subs)])


def is_valid_question_number(value):
    """Validate stored question number: int >= 1 or canonical dotted str like '1.1'."""
    if isinstance(value, bool):
        return False
    if type(value) is int:
        return 1 <= value <= 999999
    if isinstance(value, str) and '.' in value:
        return normalize_question_number(value) == value
    return False


def question_number_str(value):
    return '' if value is None else str(value)


def question_sort_key(value):
    """Natural tuple sort key: 1 < 1.1 < 1.2 < 1.10 < 2 < 2.1."""
    if isinstance(value, bool) or value is None:
        return (0,)
    if isinstance(value, int):
        return (value,)
    if isinstance(value, float):
        parts = [int(p) for p in re.findall(r'\d+', str(value))]
        return tuple(parts) or (0,)
    text = _unicode_normalize('NFKC', str(value)).strip()
    head = re.split(r'[～~—–\-、,，\s]+', text, maxsplit=1)[0]
    nums = [int(tok) for tok in re.findall(r'\d+', head)]
    if nums:
        return tuple(nums)
    fallback = [int(tok) for tok in re.findall(r'\d+', text)]
    return tuple(fallback) or (0,)


def _same_decimal_step(prev, curr):
    if isinstance(prev, int) and isinstance(curr, int):
        return curr == prev + 1
    if isinstance(prev, str) and isinstance(curr, str):
        p_parts = prev.split('.')
        c_parts = curr.split('.')
        if len(p_parts) == len(c_parts) and p_parts[:-1] == c_parts[:-1]:
            return int(c_parts[-1]) == int(p_parts[-1]) + 1
    return False


def format_number_ranges(numbers, range_sep='–'):
    """Sort naturally and collapse consecutive runs like 1–10 or 26.1–26.3."""
    dedup = {}
    for raw in numbers or ():
        norm = normalize_question_number(raw)
        if norm is not None:
            dedup[str(norm)] = norm
    ordered = sorted(dedup.values(), key=question_sort_key)
    if not ordered:
        return ''
    parts = []
    start = end = ordered[0]
    for item in ordered[1:]:
        if _same_decimal_step(end, item):
            end = item
        else:
            parts.append(str(start) if str(start) == str(end) else f'{start}{range_sep}{end}')
            start = end = item
    parts.append(str(start) if str(start) == str(end) else f'{start}{range_sep}{end}')
    return '、'.join(parts)


def parse_question_number_ranges(text):
    """Parse inputs like '1-10', '1.1-1.5', '2.1, 2.2', '26(1)' into sorted unique numbers."""
    normalized = _unicode_normalize('NFKC', str(text or ''))
    normalized = re.sub(r'\s*([\(（])', r'\1', normalized)
    normalized = re.sub(r'[，、；;]+', ',', normalized)
    normalized = re.sub(r'[–—~～]+', '-', normalized)
    tokens = [tok.strip() for tok in re.split(r'[\s,]+', normalized) if tok.strip()]
    seen = {}
    for tok in tokens:
        if '-' in tok:
            bounds = tok.split('-')
            if len(bounds) != 2:
                raise ValueError(f'无法识别的题号区间：{tok}')
            start = parse_flexible_question_number(bounds[0])
            end = parse_flexible_question_number(bounds[1])
            if start is None or end is None:
                raise ValueError(f'无法识别的题号区间：{tok}')
            if isinstance(start, int) and isinstance(end, int):
                if start > end or end - start + 1 > 500:
                    raise ValueError(f'题号区间无效或单次超过 500 题：{tok}')
                seq = range(start, end + 1)
                for item in seq:
                    seen[str(item)] = item
            elif isinstance(start, str) and isinstance(end, str):
                sp = start.split('.')
                ep = end.split('.')
                if len(sp) != len(ep) or sp[:-1] != ep[:-1]:
                    raise ValueError(f'小数题号区间需保持相同父题号前缀：{tok}')
                s_last, e_last = int(sp[-1]), int(ep[-1])
                if s_last > e_last or e_last - s_last + 1 > 500:
                    raise ValueError(f'题号区间无效或单次超过 500 题：{tok}')
                prefix = '.'.join(sp[:-1])
                for idx in range(s_last, e_last + 1):
                    item = f'{prefix}.{idx}'
                    seen[item] = item
            else:
                raise ValueError(f'题号区间类型不一致：{tok}')
        else:
            item = parse_flexible_question_number(tok)
            if item is None:
                raise ValueError(f'无法识别的题号：{tok}')
            seen[str(item)] = item
        if len(seen) > 500:
            raise ValueError('单次最多添加 500 道题')
    return sorted(seen.values(), key=question_sort_key)


def extract_embedded_number(text):
    """Extract embedded question numbers like '26 (1)', '26(1)', '1.1', '24' from label/note text."""
    if not isinstance(text, str):
        return None, ''
    raw = text.strip()
    if not raw:
        return None, ''
    nfkc = _unicode_normalize('NFKC', raw)
    m = _EMBED_PAREN_RE.match(nfkc)
    if m:
        major = int(m.group(1))
        subs = [int(s) for s in _PAREN_SEG_RE.findall(m.group(2))]
        if 1 <= major <= 9999 and subs and all(1 <= s <= 999 for s in subs) and 1 + len(subs) <= 4:
            num = '.'.join([str(major), *(str(s) for s in subs)])
            rest = (m.group(3) or '').strip()
            return num, rest
    m = _EMBED_DOTTED_RE.match(nfkc)
    if m:
        num = normalize_question_number(m.group(1))
        if num is not None:
            rest = (m.group(2) if m.group(2) is not None else m.group(3) or '').strip()
            return num, rest
    m = _EMBED_INT_RE.match(nfkc)
    if m:
        num = int(m.group(1))
        rest = (m.group(2) or '').strip()
        if 1 <= num <= 9999 and not _UNIT_FOLLOW_RE.match(rest):
            return num, rest
    return None, raw


def question_all_numbers(question):
    """Return ordered list of numbers represented by one question object."""
    if not isinstance(question, dict):
        return []
    if isinstance(question.get('group_items'), list) and question['group_items']:
        return [item.get('number') for item in question['group_items'] if isinstance(item, dict) and item.get('number') is not None]
    if isinstance(question.get('parts'), list) and question['parts']:
        return [part.get('number') for part in question['parts'] if isinstance(part, dict) and part.get('number') is not None]
    num = question.get('number')
    return [num] if num is not None else []


def major_question_key(question):
    """Determine parent major question group `(int_major, label_str)` for grouping across editor/pools/analysis."""
    if not isinstance(question, dict):
        return None, ''
    nums = question_all_numbers(question)
    first = normalize_question_number(nums[0] if nums else question.get('number'))
    if isinstance(first, str) and '.' in first:
        major = int(first.split('.')[0])
        return major, str(major)
    # Fallback for published legacy cards whose note/print_label embeds e.g. '26 (1)'.
    for field in ('print_label', 'note'):
        extracted, _ = extract_embedded_number(question.get(field) or '')
        if isinstance(extracted, str) and '.' in extracted:
            major = int(extracted.split('.')[0])
            return major, str(major)
    if isinstance(first, int):
        return first, str(first)
    return None, str(question.get('number') or '')


def normalize_definition_numbers(definition):
    """Normalize cleanly convertible number strings like '2' -> 2 or '01.02' -> '1.2' in memory."""
    if not isinstance(definition, dict):
        return
    for q in definition.get('questions') or ():
        if not isinstance(q, dict):
            continue
        norm = normalize_question_number(q.get('number'))
        if norm is not None:
            q['number'] = norm
        for key in ('parts', 'group_items'):
            items = q.get(key)
            if isinstance(items, list):
                for item in items:
                    if isinstance(item, dict):
                        pnorm = normalize_question_number(item.get('number'))
                        if pnorm is not None:
                            item['number'] = pnorm


def _migrate_definition(definition):
    """Migrate an unpublished template definition in place. Returns True if changed."""
    if not isinstance(definition, dict):
        return False
    if definition.get('statistics_sheet') or definition.get('statistics_mode'):
        return False
    if definition.get('subjective_number_migrated') == 1:
        return False

    questions = definition.get('questions')
    if not isinstance(questions, list):
        definition['subjective_number_migrated'] = 1
        return True

    fixed_used = set()
    candidates = {}
    for idx, q in enumerate(questions):
        if not isinstance(q, dict):
            continue
        if q.get('type') == 'subjective' and 'show_number' not in q:
            q['show_number'] = False
        if q.get('type') != 'subjective' or q.get('parts') or q.get('print_parts') or q.get('group_items'):
            for n in question_all_numbers(q):
                fixed_used.add(str(n))
            continue
        extracted = None
        for field in ('print_label', 'note'):
            cand, _ = extract_embedded_number(q.get(field) or '')
            if cand is not None:
                extracted = cand
                break
        if extracted is not None:
            candidates[idx] = extracted
        else:
            fixed_used.add(str(q.get('number')))

    # Apply extracted embedded numbers only when they introduce zero collisions on this sheet.
    proposed_counts = {}
    for cand in candidates.values():
        key = str(cand)
        proposed_counts[key] = proposed_counts.get(key, 0) + 1

    for idx, cand in candidates.items():
        key = str(cand)
        q = questions[idx]
        if key not in fixed_used and proposed_counts.get(key, 0) == 1:
            q['number'] = cand
            fixed_used.add(key)
        else:
            fixed_used.add(str(q.get('number')))

    definition['subjective_number_migrated'] = 1
    return True


def migrate_subjective_numbers(db=None):
    """Normalize subjective numbers and hide system box numbers across unpublished cards."""
    from .db import connect

    def _run(conn):
        rows = conn.execute(
            "SELECT id, kind, body FROM objects WHERE deleted=0 AND kind IN ('templates', 'teacher-templates', 'template-library')"
        ).fetchall()
        for row in rows:
            body = json.loads(row['body'])
            kind = row['kind']
            changed = False
            if kind == 'templates':
                # A1: migrate only unpublished drafts; leave published/superseded untouched.
                if body.get('status') == 'draft':
                    changed = _migrate_definition(body)
            elif kind == 'teacher-templates':
                if body.get('status') in ('draft', 'submitted', 'reviewing', 'rejected'):
                    definition = body.get('definition')
                    if isinstance(definition, dict):
                        changed = _migrate_definition(definition)
            elif kind == 'template-library':
                definition = body.get('definition')
                if isinstance(definition, dict):
                    changed = _migrate_definition(definition)
            if changed:
                conn.execute('UPDATE objects SET body=? WHERE id=?', (json.dumps(body, ensure_ascii=False), row['id']))

    if db is not None:
        _run(db)
        return
    with connect() as conn:
        conn.execute('BEGIN IMMEDIATE')
        _run(conn)
