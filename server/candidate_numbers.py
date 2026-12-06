"""Match candidate numbers to one student while preserving explicit leading zeros."""
import re
from fastapi import HTTPException
from .db import objects

MAX_EXTRA_NUMBERS = 20


def all_numbers(student):
    """Return primary candidate number followed by deduplicated extra numbers."""
    primary = str(student.get('candidate_number') or '').strip()
    seen = []
    if primary:
        seen.append(primary)
    for item in student.get('extra_candidate_numbers') or []:
        text = str(item or '').strip()
        if text and text not in seen:
            seen.append(text)
    return seen


def clean_extra_numbers(raw, primary=None):
    """Normalize and validate extra candidate numbers as a deduplicated list."""
    if raw is None or raw == '':
        return []
    if isinstance(raw, str):
        items = [part for part in re.split(r'[,，、;/|\s]+', raw.strip()) if part]
    elif isinstance(raw, list):
        items = raw
    else:
        raise HTTPException(422, '附加准考证号格式无效')
    primary_text = str(primary).strip() if primary is not None else None
    cleaned = []
    for item in items:
        if not isinstance(item, str):
            text = str(item).strip()
        else:
            text = item.strip()
        if not text:
            continue
        if not text.isascii() or not text.isdigit() or not 1 <= len(text) <= 32:
            raise HTTPException(422, '附加准考证号应为 1 至 32 位数字字符串')
        if primary_text and text == primary_text:
            continue
        if text not in cleaned:
            cleaned.append(text)
    if len(cleaned) > MAX_EXTRA_NUMBERS:
        raise HTTPException(422, f'单名学生最多设置 {MAX_EXTRA_NUMBERS} 个附加准考证号')
    return cleaned


def validate(db, number, student_id=None, extra_numbers=None):
    if not isinstance(number, str) or not number.isascii() or not number.isdigit() or not 1 <= len(number) <= 32:
        raise HTTPException(422, '准考证号应为数字字符串')
    extras = clean_extra_numbers(extra_numbers, primary=number)
    targets = {number, *extras}
    for student in objects(db, 'students'):
        if student_id is not None and student.get('id') == student_id:
            continue
        overlap = targets & set(all_numbers(student))
        if overlap:
            raise HTTPException(409, f'准考证号已存在：{sorted(overlap)[0]}')
    return extras


def by_number(students):
    """None denotes a number shared by different identities in a legacy dataset."""
    result = {}
    for student in students:
        for number in all_numbers(student):
            if number in result and (result[number] is None or result[number]['id'] != student['id']):
                result[number] = None
            else:
                result[number] = student
    return result


def valid_scan_number(number, template):
    if not isinstance(number, str) or not number.isascii() or not number.isdigit():
        return False
    length = template.get('candidate_length')
    # Older saved templates have no length metadata; their original numbers vary in width.
    return len(number) == length if length is not None else 1 <= len(number) <= 20


def scanner_student_index(db, group):
    """All school identities plus the original exam snapshot for legacy custom lists."""
    from .db import get
    students = objects(db, 'students')
    if not group.get('grade_id') and group.get('roster_mode') not in ('open', 'grade', 'selected'):
        roster = get(db, group.get('roster_id'), 'rosters') or {}
        by_id = {s['id']: s for s in roster.get('students', [])}
        by_id.update((s['id'], s) for s in students)
        students = by_id.values()
    return by_number(students)


def resolve_scanned_students(db, group, numbers, *, missing_status=409,
                             missing_detail='准考证号未在全校学生库中匹配到，请核对考号或先维护学生档案'):
    numbers = list(dict.fromkeys(numbers))
    check_scanned_numbers(db, numbers)
    students = scanner_student_index(db, group)
    resolved = {}
    for number in numbers:
        if number not in students:
            raise HTTPException(missing_status, missing_detail)
        if students[number] is None:
            raise HTTPException(409, '准考证号对应多个学生，请先核对学生资料')
        resolved[number] = students[number]
    return resolved


def check_scanned_numbers(db, numbers):
    target = {str(n) for n in numbers if n}
    if not target:
        return
    owners = {}
    for student in objects(db, 'students'):
        sid = student.get('id')
        for num in all_numbers(student):
            if num in target:
                owner = owners.get(num)
                if owner is not None and owner != sid:
                    raise HTTPException(409, '准考证号对应多个学生，请先核对学生资料')
                owners[num] = sid
