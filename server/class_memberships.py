"""Administrative identities and subject-specific teaching-class score views."""
from fastapi import HTTPException
from .db import get, objects, put
from .dependencies import require
from .subject_scope import matches_teaching_class


def class_type(cls):
    return cls.get('class_type') or 'administrative'


def validate_student_classes(db, student, body):
    administrative = require(db, student.get('class_id'), 'classes')
    if class_type(administrative) != 'administrative':
        raise HTTPException(422, '行政班请选择行政班类型的班级')
    raw = body.get('teaching_class_ids', student.get('teaching_class_ids', []))
    if not isinstance(raw, list) or any(not isinstance(cid, str) for cid in raw):
        raise HTTPException(422, '走班班级列表无效')
    ids = list(dict.fromkeys(raw))
    active_ids = []
    for cid in ids:
        cls = get(db, cid, 'classes')
        if cls is None and cid in student.get('teaching_class_ids', []):
            continue
        if cls is None:
            raise HTTPException(422, '走班班级不存在')
        if class_type(cls) != 'teaching':
            raise HTTPException(422, '走班归属请选择走班类型的班级')
        if cls.get('grade_id') != administrative.get('grade_id'):
            raise HTTPException(422, '走班班级须与行政班属于同一年级')
        active_ids.append(cid)
    student['teaching_class_ids'] = active_ids


def set_teaching_members(db, cls, body, actor):
    if class_type(cls) != 'teaching':
        raise HTTPException(422, '请为走班设置走班学生')
    desired = body.get('student_ids')
    previous = body.get('previous_student_ids')
    for ids in (desired, previous):
        if not isinstance(ids, list) or any(not isinstance(sid, str) for sid in ids):
            raise HTTPException(422, '走班学生名单无效')
    students = {s['id']: s for s in objects(db, 'students')}
    cid = cls['id']
    current = {sid for sid, s in students.items() if cid in s.get('teaching_class_ids', [])}
    if set(previous) != current:
        raise HTTPException(409, '走班学生名单已更新，请刷新后再编辑')
    chosen = set(desired)
    for sid in chosen:
        student = students.get(sid)
        administrative = get(db, student.get('class_id'), 'classes') if student else None
        if not administrative or administrative.get('grade_id') != cls.get('grade_id'):
            raise HTTPException(422, '请选择同一年级的学生')
    for sid in sorted(current ^ chosen):
        student = students[sid]
        ids = [value for value in student.get('teaching_class_ids', []) if value != cid]
        if sid in chosen:
            ids.append(cid)
        put(db, 'students', {**student, 'teaching_class_ids': ids}, actor)


def teaching_subjects(cls, subjects, homeroom=False):
    if class_type(cls) == 'teaching':
        if homeroom or set(subjects) != {cls.get('subject')}:
            raise HTTPException(422, '走班任教科目须与班级科目一致')
    return subjects


def memberships(student, classes, subject):
    return [classes[cid] for cid in student.get('teaching_class_ids', [])
            if cid in classes and class_type(classes[cid]) == 'teaching'
            and matches_teaching_class(classes[cid], subject)
            and classes[cid].get('grade_id') == classes.get(student.get('class_id'), {}).get('grade_id')]


def score_rows(db, group, rows, allowed=None):
    """Attach only authorized memberships; never alter published score values."""
    subject = (get(db, group.get('subject_id'), 'subjects') or {}).get('name', '').strip()
    classes = {c['id']: c for c in objects(db, 'classes')}
    has_teaching = any(class_type(c) == 'teaching' and (allowed is None or c['id'] in allowed) for c in classes.values())
    students = {s['id']: s for s in objects(db, 'students')} if has_teaching else {}
    output = []
    for row in rows:
        student = students.get(row['student_id'], {})
        targets = []
        primary_id = row.get('class_id')
        if class_type(classes.get(primary_id, {})) == 'administrative' and (allowed is None or primary_id in allowed):
            targets.append({'id': row.get('class_id'), 'name': row.get('class_name'),
                            'class_type': 'administrative', 'grade': row.get('grade'),
                            'grade_id': row.get('grade_id'), 'tags': row.get('class_tags', [])})
        for cls in memberships(student, classes, subject):
            if allowed is None or cls['id'] in allowed:
                targets.append({'id': cls['id'], 'name': cls['name'], 'class_type': 'teaching',
                                'subject': subject, 'grade': cls.get('grade'),
                                'grade_id': cls.get('grade_id'), 'tags': cls.get('tags', [])})
        if targets:
            value = {**row, 'class_memberships': targets}
            output.append(in_class(value, targets[0]))
    return output


def in_class(row, cls):
    return {**row, 'class_id': cls['id'], 'class_name': cls['name'],
            'class_type': cls.get('class_type', 'administrative'),
            'grade': cls.get('grade', row.get('grade')), 'grade_id': cls.get('grade_id'),
            'class_tags': cls.get('tags', [])}


def class_rows(rows, class_ids=None, *, expand=False):
    if not class_ids and not expand:
        return rows
    output = []
    for row in rows:
        targets = row.get('class_memberships')
        if targets is None:
            if not class_ids or row.get('class_id') in class_ids:
                output.append(row)
            continue
        for cls in targets:
            if not class_ids or cls['id'] in class_ids:
                output.append(in_class(row, cls))
    return output
