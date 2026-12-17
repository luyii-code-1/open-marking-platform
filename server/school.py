"""Global school identities and current grade-based examination membership."""
from fastapi import APIRouter, Depends, HTTPException
from .lifecycle import RESULTS_REVIEW_GUIDE
from .db import connect, find, get, objects, put
from .dependencies import admin, require
from .identifiers import InvalidIdentifier, canonical

router=APIRouter(prefix='/api/v1')


def grade_by_name(db,name,actor=None):
    name=str(name).strip()
    if not 1<=len(name)<=60:raise HTTPException(422,'年级名称需1至60字')
    existing=next((g for g in objects(db,'grades') if g['name']==name),None)
    return existing or put(db,'grades',{'name':name,'archived':False},actor)


def clean_class_tags(raw):
    if raw is None:
        return []
    if isinstance(raw, str):
        import re
        raw = [part for part in re.split(r'[,，、;/|\s]+', raw.strip()) if part]
    if not isinstance(raw, list):
        raise HTTPException(422, '班级标签格式无效')
    tags = []
    for item in raw:
        text = str(item).strip()
        if not text:
            continue
        if len(text) > 30:
            raise HTTPException(422, '单个班级标签不能超过30字')
        if text not in tags:
            tags.append(text)
    if len(tags) > 12:
        raise HTTPException(422, '单个班级最多设置12个标签')
    return tags


def assign_class(db,value,body,actor=None):
    from .class_memberships import class_type, teaching_subjects
    previous_type = class_type(value)
    selected_type = body.get('class_type', previous_type)
    if selected_type not in ('administrative', 'teaching'):
        raise HTTPException(422, '班级属性无效')
    if value.get('id') and selected_type != previous_type:
        if any(s.get('class_id') == value['id'] or value['id'] in s.get('teaching_class_ids', []) for s in objects(db, 'students')):
            raise HTTPException(409, '班级仍有学生，请先调整学生归属再修改班级属性')
    value['class_type'] = selected_type
    if selected_type == 'teaching':
        subject = body.get('subject', value.get('subject', ''))
        if not isinstance(subject, str) or not 1 <= len(subject.strip()) <= 60:
            raise HTTPException(422, '请选择走班科目')
        value['subject'] = subject.strip()
        for relation in (value.get('teaching') or {}).values():
            teaching_subjects(value, relation.get('subjects', []), relation.get('homeroom', False))
    else:
        value.pop('subject', None)
    if 'grade_id' in body:
        grade=require(db,body['grade_id'],'grades')
        if grade.get('archived') and value.get('grade_id')!=grade['id']:raise HTTPException(422,'年级已停用')
        value.update(grade_id=grade['id'],grade=grade['name'])
    elif 'grade' in body and str(body['grade']).strip():
        grade=grade_by_name(db,body['grade'],actor)
        value.update(grade_id=grade['id'],grade=body['grade'])
    if 'tags' in body:
        value['tags']=clean_class_tags(body['tags'])
    elif 'tags' not in value:
        value['tags']=[]
    if value.get('id'):
        classes = {c['id']: c for c in objects(db, 'classes')}
        for student in objects(db, 'students'):
            if student.get('class_id') == value['id']:
                peers = [classes[cid] for cid in student.get('teaching_class_ids', []) if cid in classes]
            elif value['id'] in student.get('teaching_class_ids', []):
                peers = [classes.get(student.get('class_id'), {})]
            else:
                continue
            if any(c.get('grade_id') != value.get('grade_id') for c in peers):
                raise HTTPException(409, '请先调整学生的跨年级班级归属')
    return value


def migrate():
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        from .electives import subject_tag
        existing={tag['name'] for tag in objects(db,'subject-tags')}
        names={s['subject'].strip() for s in objects(db,'electives')} | {s['name'].strip() for s in objects(db,'subjects') if not s.get('subject_tag_id')}
        for name in sorted(names-existing):
            if name: subject_tag(db,name)
        for cls in objects(db,'classes'):
            if not cls.get('grade_id') and str(cls.get('grade','')).strip():
                assign_class(db,cls,{'grade':cls['grade']});put(db,'classes',cls)


def student_view(db,student):
    student=get(db,student['id'],'students') or student
    cls=get(db,student.get('class_id'),'classes') or {}
    grade=get(db,cls.get('grade_id'),'grades') or {}
    return _student_with_class(student,cls,grade)


def school_tag_names(db):
    return {t['name'] for t in objects(db, 'tags') if t.get('category') == 'school' and t.get('name')}


def clean_school_tags(db, raw, actor=None):
    if raw is None:
        return []
    if isinstance(raw, str):
        import re
        raw = [part for part in re.split(r'[,，、;/|\s]+', raw.strip()) if part]
    if not isinstance(raw, list):
        raise HTTPException(422, '学校标签格式无效')
    tags = []
    for item in raw:
        text = str(item).strip()
        if not text:
            continue
        if len(text) > 40:
            raise HTTPException(422, '单个学校名称不能超过40字')
        if text not in tags:
            tags.append(text)
    if len(tags) > 50:
        raise HTTPException(422, '单个项目最多绑定50所学校')
    if tags:
        existing = school_tag_names(db)
        for name in tags:
            if name not in existing:
                put(db, 'tags', {'name': name, 'category': 'school', 'color': 'blue'}, actor)
                existing.add(name)
    return tags


def entity_school_tags(tags, school_names):
    return [t for t in (tags or []) if t in school_names]


def class_name_key(name):
    import re
    value = re.sub(r'\s+', '', str(name or ''))
    numbered = re.sub(r'^(?:高[一二三]|初[一二三]|[一二三四五六七八九十]+年级)', '', value)
    match = re.fullmatch(r'[（(]?0*(\d+)[）)]?(?:班)?', numbered)
    return f'{int(match[1])}班' if match else value


def classes_at_school(classes, school_tag, school_names):
    if not school_tag:
        return list(classes)
    return [row for row in classes if school_tag in entity_school_tags(row.get('tags'), school_names)]


def _student_with_class(student, cls, grade):
    return {
        **student,
        'extra_candidate_numbers': list(student.get('extra_candidate_numbers') or []),
        'class_name': cls.get('name', student.get('class_name', '')),
        'class_tags': cls.get('tags', []),
        'grade_id': grade.get('id'),
        'grade': grade.get('name', cls.get('grade', student.get('grade'))),
    }


def group_grade_ids(group):
    primary = group.get('grade_id')
    grades = group.get('grade_ids')
    if isinstance(grades, list) and grades and grades[0] == primary:
        return grades
    return [primary] if primary else []


def group_students(db,group):
    mode = group.get('roster_mode') or ('grade' if group.get('grade_id') else None)
    roster = get(db, group.get('roster_id'), 'rosters')
    if mode not in ('open', 'grade', 'selected'):
        return roster.get('students', []) if roster else None

    roster = roster or {}
    students = {s['id']: s for s in objects(db, 'students')}
    classes = {c['id']: c for c in objects(db, 'classes')}
    grades = {g['id']: g for g in objects(db, 'grades')}
    if mode == 'grade':
        allowed_grades = set(group_grade_ids(group)) or {None}
        grade_classes = {cid for cid, cls in classes.items() if cls.get('grade_id') in allowed_grades}
        ids = [sid for sid, student in students.items() if student.get('class_id') in grade_classes]
        ids.extend(roster.get('supplemental_ids', []))
    else:
        ids = list(roster.get('student_ids', []))
        if roster.get('class_ids'):
            ids.extend(s.get('id') for s in roster.get('students', []))
    if mode in ('open', 'grade'):
        ids.extend(s.get('student_id') for s in find(db, 'submissions', group_id=group['id']))

    members = []
    for sid in dict.fromkeys(ids):
        if sid not in students:
            continue
        student = students[sid]
        cls = classes.get(student.get('class_id'), {})
        grade = grades.get(cls.get('grade_id'), {})
        members.append(_student_with_class(student, cls, grade))
    return members


def enroll_students_in_group(db, group, students_to_add, actor):
    """Record matched scan identities in the same transaction as the scan or correction."""
    db.execute('BEGIN IMMEDIATE')
    group = require(db, group['id'], 'groups')
    if group.get('frozen'):
        raise HTTPException(409, RESULTS_REVIEW_GUIDE)
    old = get(db, group.get('roster_id'), 'rosters') or {}
    mode = group.get('roster_mode') or ('grade' if group.get('grade_id') else None)
    if not mode and not old.get('students'):
        mode = 'open'
    allowed_grades = set(group_grade_ids(group)) or {None}
    supplemental = set(old.get('supplemental_ids', []))

    # Fast path: when every scanned student is already recorded in the current roster,
    # skip reloading all school students/submissions and rewriting the roster blob.
    if (
        old
        and group.get('roster_id') == old.get('id')
        and (not mode or group.get('roster_mode') == mode)
        and group.get('expected_students') == len(old.get('students') or ())
    ):
        existing_ids = set(old.get('student_ids') or ())
        if all(st['id'] in existing_ids for st in students_to_add):
            if mode != 'grade':
                return group
            classes_needed = {st.get('class_id') for st in students_to_add if st['id'] not in supplemental}
            grade_ok = True
            for cid in classes_needed:
                cls = get(db, cid, 'classes') if cid else None
                if (cls or {}).get('grade_id') not in allowed_grades:
                    grade_ok = False
                    break
            if grade_ok:
                return group

    members = {s['id']: s for s in group_students(db, {**group, 'roster_mode': mode}) or []}
    added = []
    for student in students_to_add:
        sid = student['id']
        if sid not in members:
            members[sid] = student_view(db, student)
            added.append(sid)
        if mode == 'grade' and members[sid].get('grade_id') not in allowed_grades:
            supplemental.add(sid)
    if mode == 'selected':
        supplemental.update(added)

    # Old custom rosters distinguish explicit student selections from class selections.
    member_ids = sorted(members) if mode == 'grade' else list(members)
    ids = member_ids if mode else list(dict.fromkeys([*old.get('student_ids', []), *added]))
    roster = {**old, 'group_id': group['id'], 'source': old.get('source', 'scan'),
              'class_ids': old.get('class_ids', []), 'students': [members[sid] for sid in member_ids],
              'student_ids': ids, 'supplemental_ids': sorted(supplemental)}
    if roster != old:
        roster = put(db, 'rosters', roster, actor)
    updated = {**group, 'roster_id': roster['id'], 'expected_students': len(members)}
    if mode:
        updated['roster_mode'] = mode
    return put(db, 'groups', updated, actor) if updated != group else group


@router.post('/subjects/{identifier}/grades')
def add_subject_grade(identifier:str,body:dict,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        subject=require(db,identifier,'subjects');grade=require(db,body.get('grade_id'),'grades')
        if grade.get('archived'):raise HTTPException(422,'年级已停用')
        subject['grade_ids']=list(dict.fromkeys([*subject.get('grade_ids',[]),grade['id']]))
        return put(db,'subjects',subject,current['id'])


@router.delete('/subjects/{identifier}/grades/{grade_id}')
def remove_subject_grade(identifier:str,grade_id:str,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        subject=require(db,identifier,'subjects');require(db,grade_id,'grades')
        if any(grade_id in group_grade_ids(group) for group in find(db, 'groups', subject_id=identifier)):
            raise HTTPException(409,'该年级下仍有题卡，请先调整题卡年级或删除题卡')
        subject['grade_ids']=[value for value in subject.get('grade_ids',[]) if value!=grade_id]
        return put(db,'subjects',subject,current['id'])


def bind_group(db,group,grade_id,actor):
    grade=require(db,grade_id,'grades')
    if grade.get('archived') and group.get('grade_id')!=grade_id:raise HTTPException(422,'年级已停用')
    if group.get('grade_id') and group['grade_id']!=grade_id and any(find(db,kind,group_id=group['id']) for kind in ('room-tags','scan-batches','submissions')):
        raise HTTPException(409,'本组已有考场或扫描记录，请新建题卡组使用其他年级')
    group['grade_id']=grade_id
    return put(db,'groups',group,actor)


def statistics_grade_assignment(db, group, body, *, retain=()):
    from .statistics_projects import is_statistics_group
    if group.get('statistics_group') or not is_statistics_group(db, group):
        raise HTTPException(422, '请在统计项目的题卡组设置多个适用年级')
    raw = body['grade_ids'] if 'grade_ids' in body else [body.get('grade_id')]
    if not isinstance(raw, list) or not raw:
        raise HTTPException(422, '请选择至少一个适用年级')
    try:
        grades = [canonical(grade_id) for grade_id in raw]
    except InvalidIdentifier as error:
        raise HTTPException(422, '适用年级编号无效') from error
    if len(grades) != len(set(grades)):
        raise HTTPException(422, '请选择互不重复的适用年级')
    if body.get('grade_id') not in (None, grades[0]):
        raise HTTPException(422, '主年级须与适用年级中的第一项一致')
    for identifier in grades:
        if require(db, identifier, 'grades').get('archived') and identifier not in retain:
            raise HTTPException(422, '年级已停用')
    return {'grade_id': grades[0], 'grade_ids': grades}


@router.get('/grades')
def grades(current=Depends(admin)):
    from .cache import cached_json

    def _compute():
        with connect() as db:
            return objects(db, 'grades')

    return cached_json('grades-list-v1', 'all', ('grades',), 300, _compute)


@router.post('/grades')
def create_grade(body:dict,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        name=str(body.get('name','')).strip()
        if any(g['name']==name for g in objects(db,'grades')):raise HTTPException(409,'已有同名年级')
        return grade_by_name(db,name,current['id'])


@router.put('/grades/{identifier}')
def edit_grade(identifier:str,body:dict,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE');value=require(db,identifier,'grades')
        name=str(body.get('name',value['name'])).strip();archived=body.get('archived',value.get('archived',False))
        if not 1<=len(name)<=60 or type(archived) is not bool:raise HTTPException(422,'年级名称或状态无效')
        if any(g['id']!=identifier and g['name']==name for g in objects(db,'grades')):raise HTTPException(409,'已有同名年级')
        value.update(name=name,archived=archived);put(db,'grades',value,current['id'])
        # Keep the legacy display field consistent for older consumers.
        for cls in find(db,'classes',grade_id=identifier):cls['grade']=name;put(db,'classes',cls,current['id'])
        return value


@router.put('/groups/{identifier}/grade')
def group_grade(identifier:str,body:dict,current=Depends(admin)):
    from .statistics_projects import is_statistics_group
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        group=require(db,identifier,'groups')
        if group.get('frozen'):raise HTTPException(409,RESULTS_REVIEW_GUIDE)
        if 'grade_ids' in body or (not group.get('statistics_group') and is_statistics_group(db, group)):
            previous = group_grade_ids(group)
            if 'grade_ids' not in body and previous and body.get('grade_id') == previous[0]:
                return group
            if 'grade_ids' not in body and len(previous) > 1:
                raise HTTPException(422, '请提交完整的适用年级列表')
            assignment = statistics_grade_assignment(db, group, body, retain=previous)
            if assignment['grade_ids'] == previous:
                return group if group.get('grade_ids') else put(db, 'groups', {**group, **assignment}, current['id'])
            from .templates import require_replaceable
            require_replaceable(db, identifier)
            if any(find(db, kind, group_id=identifier) for kind in ('room-tags', 'scan-batches', 'submissions', 'statistics-responses')):
                raise HTTPException(409, '本组已有扫描或收集记录，请新建题卡组使用其他适用年级')
            updated = {**group, **assignment}
            if updated.get('roster_mode') == 'grade':
                updated['expected_students'] = len(group_students(db, updated))
            return put(db, 'groups', updated, current['id'])
        return bind_group(db,group,body.get('grade_id'),current['id'])
