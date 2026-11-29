"""Match candidate numbers to one student while preserving explicit leading zeros."""
import json
from fastapi import HTTPException


def validate(db, number, student_id=None):
    if not isinstance(number,str) or not number.isascii() or not number.isdigit():
        raise HTTPException(422,'准考证号应为数字字符串')
    duplicate=db.execute("""SELECT 1 FROM objects WHERE kind='students' AND deleted=0
        AND CAST(json_extract(body,'$.candidate_number') AS TEXT)=? AND id IS NOT ? LIMIT 1""",(number,student_id)).fetchone()
    if duplicate:
        raise HTTPException(409,'准考证号已存在')


def by_number(students):
    """None denotes a number shared by different identities in a legacy dataset."""
    result={}
    for student in students:
        number=str(student['candidate_number'])
        if number in result and (result[number] is None or result[number]['id']!=student['id']):
            result[number]=None
        else:
            result[number]=student
    return result


def valid_scan_number(number, template):
    if not isinstance(number, str) or not number.isascii() or not number.isdigit():
        return False
    length = template.get('candidate_length')
    # Older saved templates have no length metadata; their original numbers vary in width.
    return len(number) == length if length is not None else 1 <= len(number) <= 20


def scanner_student_index(db, group):
    """All school identities plus the original exam snapshot for legacy custom lists."""
    from .db import get, objects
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


def check_scanned_numbers(db,numbers):
    duplicate=db.execute("""SELECT 1 FROM objects WHERE kind='students' AND deleted=0
        AND CAST(json_extract(body,'$.candidate_number') AS TEXT) IN (SELECT value FROM json_each(?))
        GROUP BY CAST(json_extract(body,'$.candidate_number') AS TEXT) HAVING count(*)>1 LIMIT 1""",
        (json.dumps(numbers),)).fetchone()
    if duplicate:
        raise HTTPException(409,'准考证号对应多个学生，请先核对学生资料')
