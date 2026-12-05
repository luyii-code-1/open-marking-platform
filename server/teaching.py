import json
from fastapi import Form, APIRouter, Depends, File, HTTPException, UploadFile
from pathlib import Path
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from .db import connect, get, objects, put
from .dependencies import admin, user
from .student_import import read_file

router = APIRouter(prefix='/api/v1/teaching')
HEADERS = ['教师账号', '年级', '班级', '任教学科', '是否班主任']


class Relation(BaseModel):
    teacher_id: str
    class_id: str
    subjects: list[str] = Field(max_length=100)
    homeroom: bool | None = None


class TeacherClassAssignment(BaseModel):
    class_id: str
    subjects: list[str] = Field(default_factory=list, max_length=100)
    homeroom: bool = False


class TeacherProfileConfig(BaseModel):
    subjects: list[str] = Field(default_factory=list, max_length=100)
    grade_ids: list[str] = Field(default_factory=list, max_length=20)
    tags: list[str] = Field(default_factory=list, max_length=20)
    class_ids: list[str] | None = None
    homeroom_class_ids: list[str] | None = None
    assignments: list[TeacherClassAssignment] | None = None


def save_teacher_profile(db, teacher_id: str, config: TeacherProfileConfig, actor: str) -> dict:
    row = db.execute("SELECT id, username, name, role FROM users WHERE id=?", (teacher_id,)).fetchone()
    if not row:
        raise HTTPException(404, '教师账号不存在')
    clean_subjects = sorted({s.strip() for s in config.subjects if s and s.strip()})
    valid_grades = {g['id'] for g in objects(db, 'grades')}
    clean_grade_ids = [gid for gid in dict.fromkeys(config.grade_ids) if gid in valid_grades]
    clean_tags = sorted({t.strip() for t in config.tags if t and t.strip()})[:20]

    profile = {
        'id': teacher_id,
        'subjects': clean_subjects,
        'grade_ids': clean_grade_ids,
        'tags': clean_tags,
    }
    put(db, 'teacher-profiles', profile, actor)

    updated_classes = 0
    if config.assignments is not None or config.class_ids is not None or config.homeroom_class_ids is not None:
        all_classes = objects(db, 'classes')
        class_by_id = {c['id']: c for c in all_classes}
        target: dict[str, dict] = {}
        if config.assignments is not None:
            for item in config.assignments:
                if item.class_id not in class_by_id:
                    raise HTTPException(422, f'班级不存在：{item.class_id}')
                subs = sorted({s.strip() for s in item.subjects if s and s.strip()})
                if not subs and not item.homeroom:
                    continue
                target[item.class_id] = {'subjects': subs, 'homeroom': bool(item.homeroom)}
        else:
            taught_set = set(config.class_ids or [])
            homeroom_set = set(config.homeroom_class_ids or [])
            for cid in taught_set | homeroom_set:
                if cid not in class_by_id:
                    raise HTTPException(422, f'班级不存在：{cid}')
                existing_role = (class_by_id[cid].get('teaching') or {}).get(teacher_id) or {}
                if cid in taught_set:
                    subs = clean_subjects or sorted({s.strip() for s in existing_role.get('subjects', []) if s and s.strip()})
                else:
                    subs = sorted({s.strip() for s in existing_role.get('subjects', []) if s and s.strip()})
                is_homeroom = cid in homeroom_set
                if not subs and not is_homeroom:
                    continue
                target[cid] = {'subjects': subs, 'homeroom': is_homeroom}

        for cls in all_classes:
            cid = cls['id']
            roles = dict(cls.get('teaching') or {})
            ids = set(cls.get('teacher_ids') or [])
            old_role = roles.get(teacher_id)
            old_in = teacher_id in ids
            if cid in target:
                new_role = target[cid]
                if old_role != new_role or not old_in:
                    roles[teacher_id] = new_role
                    ids.add(teacher_id)
                    cls['teaching'] = roles
                    cls['teacher_ids'] = sorted(ids)
                    put(db, 'classes', cls, actor)
                    updated_classes += 1
            else:
                if teacher_id in roles or old_in:
                    roles.pop(teacher_id, None)
                    ids.discard(teacher_id)
                    cls['teaching'] = roles
                    cls['teacher_ids'] = sorted(ids)
                    put(db, 'classes', cls, actor)
                    updated_classes += 1

    return {'teacher_id': teacher_id, 'profile': profile, 'updated_classes': updated_classes}


def save(db, relation, actor, remove=False):
    cls = get(db, relation.class_id, 'classes')
    if not cls or not db.execute("SELECT 1 FROM users WHERE id=? AND role='teacher'", (relation.teacher_id,)).fetchone():
        raise HTTPException(422, '班级或教师账号不存在')
    subjects = sorted({s.strip() for s in relation.subjects if s.strip()})
    if not remove and not subjects and not relation.homeroom:
        raise HTTPException(422, '请选择任教学科或班主任')
    uid = relation.teacher_id
    roles = cls.setdefault('teaching', {})
    ids = set(cls.get('teacher_ids', []))
    if remove:
        roles.pop(uid, None)
        ids.discard(uid)
    else:
        roles[uid] = {'subjects': subjects, 'homeroom': relation.homeroom}
        ids.add(uid)
    cls['teacher_ids'] = sorted(ids)
    put(db, 'classes', cls, actor)


@router.get('/mine')
def mine(current=Depends(user)):
    with connect() as db:
        grades = {g['id']: g['name'] for g in objects(db, 'grades')}
        return [dict(class_id=c['id'], class_name=c['name'], grade=grades.get(c.get('grade_id'), c.get('grade')), **c.get('teaching', {}).get(current['id'], {}))
                for c in objects(db, 'classes') if current['id'] in c.get('teacher_ids', [])]


@router.put('/relation')
def edit(relation: Relation, current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        save(db, relation, current['id'])
    return {'saved': True}


@router.put('/teacher/{teacher_id}')
def configure_teacher(teacher_id: str, body: TeacherProfileConfig, current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        result = save_teacher_profile(db, teacher_id, body, current['id'])
    return {'saved': True, **result}


class RelationRef(BaseModel):
    teacher_id: str
    class_id: str


class BatchRemoveRelations(BaseModel):
    items: list[RelationRef] = Field(min_length=1, max_length=500)


@router.delete('/relation')
def remove(relation: Relation, current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        save(db, relation, current['id'], remove=True)
    return {'removed': True}


@router.post('/relations/remove')
def remove_batch(body: BatchRemoveRelations, current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        for item in body.items:
            save(db, Relation(teacher_id=item.teacher_id, class_id=item.class_id, subjects=[]), current['id'], remove=True)
    return {'removed': len(body.items)}


@router.get('/template')
def template(current=Depends(admin)):
    return FileResponse(Path(__file__).parent/'assets'/'teaching-template.xlsx',filename='teaching-template.xlsx')


@router.post('/import')
def import_relations(file: UploadFile = File(), commit: bool = False, decisions:str=Form("{}"), current=Depends(admin)):
    sheets = read_file(file)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE' if commit else 'BEGIN')
        from .teaching_matrix import matrix_import
        try:
            choices=json.loads(decisions)
            if not isinstance(choices,dict) or not all(isinstance(v,str) for v in choices.values()):raise ValueError
        except ValueError:raise HTTPException(422,'教师匹配选项无效')
        matrix = matrix_import(db, sheets, commit, current["id"],choices)
        if matrix is not None:
            return matrix
        users = {u['username']:u['id'] for u in db.execute("SELECT id,username FROM users WHERE role='teacher'")}
        grades = {g['id']:g['name'] for g in objects(db, 'grades')}
        lookup = {}
        for cls in objects(db, 'classes'):
            key = (grades.get(cls.get('grade_id'), cls.get('grade')), cls['name'])
            lookup.setdefault(key, []).append(cls['id'])
        pairs = {}
        errors = []
        for sheet, (headers, rows) in sheets.items():
            if sheet == '填写说明':
                continue
            if any(headers.count(h) != 1 for h in HEADERS):
                raise HTTPException(422, f'{sheet} 缺少模板列或表头重复')
            columns = [headers.index(h) for h in HEADERS]
            for line, row in rows:
                account, grade, name, subject, flag = (row[i].strip() if i < len(row) else '' for i in columns)
                uid = users.get(account)
                matches = lookup.get((grade, name), [])
                prefix = f'{sheet} 第 {line} 行'
                if not uid or len(matches) != 1 or flag not in ('是','否') or (not subject and flag == '否'):
                    errors.append(prefix + '：请检查教师账号、年级班级、学科及班主任（是／否）')
                    continue
                key = (uid, matches[0])
                item = pairs.setdefault(key, Relation(teacher_id=uid, class_id=matches[0], subjects=[], homeroom=flag=='是'))
                if item.homeroom != (flag=='是'):
                    errors.append(prefix + '：同一教师与班级的班主任标记不一致')
                if subject and subject not in item.subjects:
                    item.subjects.append(subject)
        if not pairs and not errors:
            raise HTTPException(422, '没有任教记录')
        if commit and not errors:
            for item in pairs.values():
                save(db, item, current['id'])
        return {'relations':[r.model_dump() for r in pairs.values()], 'count': len(pairs), 'errors': errors, 'saved': commit and not errors}


def _natural_class_key(cls_row: dict):
    import re
    parts = [int(p) if p.isdigit() else p for p in re.split(r'(\d+)', str(cls_row.get('name') or ''))]
    return (str(cls_row.get('grade') or ''), parts)


def build_teacher_workspace(db, user_id: str) -> dict:
    """Build teaching classes, student counts, and published exam history for the signed-in teacher."""
    from .school import group_students
    from .visibility import permits, result_groups

    grades = {g['id']: g['name'] for g in objects(db, 'grades')}
    all_classes = objects(db, 'classes')
    taught_classes = []
    for cls in all_classes:
        teaching_map = cls.get('teaching') or {}
        if user_id in (cls.get('teacher_ids') or []) or user_id in teaching_map:
            taught_classes.append(cls)
    taught_by_id = {c['id']: c for c in taught_classes}

    students = objects(db, 'students')
    student_by_id = {s['id']: s for s in students}
    student_counts: dict[str, int] = {}
    for s in students:
        cid = s.get('class_id')
        if cid in taught_by_id:
            student_counts[cid] = student_counts.get(cid, 0) + 1

    visible_group_ids = result_groups(db, user_id) if taught_by_id else set()
    subjects_by_id = {s['id']: s for s in objects(db, 'subjects')}
    submissions = objects(db, 'submissions') if visible_group_ids else []
    subs_by_group: dict[str, list[dict]] = {}
    for sub in submissions:
        gid = sub.get('group_id')
        if gid in visible_group_ids:
            subs_by_group.setdefault(gid, []).append(sub)

    cards_by_project: dict[str, list[dict]] = {}
    for card in objects(db, 'groups'):
        if not card.get('template_id') or card['id'] not in visible_group_ids:
            continue
        subj = subjects_by_id.get(card.get('subject_id'))
        if not subj:
            continue
        subj_name = str(subj.get('name') or '').strip()
        members = group_students(db, card) or []
        cids = {s.get('class_id') for s in members if s.get('class_id') in taught_by_id}
        for sub in subs_by_group.get(card['id'], []):
            stu = student_by_id.get(sub.get('student_id'), {}) if card.get('grade_id') else sub.get('student_snapshot') or student_by_id.get(sub.get('student_id'), {})
            cid = stu.get('class_id')
            if cid in taught_by_id:
                cids.add(cid)
        allowed_cids = sorted(cid for cid in cids if permits(taught_by_id[cid], user_id, subj_name))
        if not allowed_cids:
            continue
        cards_by_project.setdefault(subj['project_id'], []).append({
            'id': card['id'],
            'name': card.get('name') or '',
            'subject': subj_name,
            'grade': grades.get(card.get('grade_id'), ''),
            'class_ids': allowed_cids,
            'published': bool(card.get('frozen')),
            'conversion_enabled': bool(card.get('conversion_id')),
        })

    exams_by_class: dict[str, list[dict]] = {cid: [] for cid in taught_by_id}
    recent_exams: list[dict] = []
    for project in reversed(objects(db, 'projects')):
        if project.get('category') == 'statistics':
            continue
        project_cards = cards_by_project.get(project['id'])
        if not project_cards:
            continue
        involved_cids: list[str] = []
        involved_subjects: list[str] = []
        for cid in taught_by_id:
            cls_cards = [c for c in project_cards if cid in c['class_ids']]
            if not cls_cards:
                continue
            involved_cids.append(cid)
            for c in cls_cards:
                if c['subject'] and c['subject'] not in involved_subjects:
                    involved_subjects.append(c['subject'])
            exams_by_class[cid].append({
                'project_id': project['id'],
                'project_name': project.get('name') or '',
                'card_count': len(cls_cards),
                'cards': [
                    {
                        'id': c['id'],
                        'name': c['name'],
                        'subject': c['subject'],
                        'published': c['published'],
                        'conversion_enabled': c['conversion_enabled'],
                    }
                    for c in cls_cards
                ],
            })
        if involved_cids:
            ordered_cids = sorted(
                involved_cids,
                key=lambda cid: _natural_class_key({
                    'grade': grades.get(taught_by_id[cid].get('grade_id'), taught_by_id[cid].get('grade', '')),
                    'name': taught_by_id[cid].get('name', ''),
                }),
            )
            recent_exams.append({
                'project_id': project['id'],
                'project_name': project.get('name') or '',
                'classes': [
                    {
                        'id': cid,
                        'name': taught_by_id[cid].get('name', ''),
                        'grade': grades.get(taught_by_id[cid].get('grade_id'), taught_by_id[cid].get('grade', '')),
                    }
                    for cid in ordered_cids
                ],
                'subjects': involved_subjects,
                'card_count': len(project_cards),
            })

    profile = get(db, user_id, 'teacher-profiles') or {}
    all_subjects: list[str] = []
    for s in profile.get('subjects') or []:
        text = str(s).strip()
        if text and text not in all_subjects:
            all_subjects.append(text)

    class_items = []
    homeroom_count = 0
    for cls in taught_classes:
        cid = cls['id']
        role_info = (cls.get('teaching') or {}).get(user_id) or {}
        is_homeroom = role_info.get('homeroom') is True
        if is_homeroom:
            homeroom_count += 1
        cls_subjects = [str(s).strip() for s in (role_info.get('subjects') or []) if str(s).strip()]
        for s in cls_subjects:
            if s not in all_subjects:
                all_subjects.append(s)
        cls_exams = exams_by_class.get(cid, [])
        grade_label = grades.get(cls.get('grade_id'), cls.get('grade', '')) or ''
        class_items.append({
            'id': cid,
            'name': cls.get('name') or '',
            'grade_id': cls.get('grade_id') or '',
            'grade': grade_label,
            'tags': list(cls.get('tags') or []),
            'homeroom': is_homeroom,
            'subjects': cls_subjects,
            'student_count': student_counts.get(cid, 0),
            'exam_count': len(cls_exams),
            'latest_exam': cls_exams[0] if cls_exams else None,
            'exams': cls_exams,
        })
    class_items.sort(key=_natural_class_key)

    assigned_templates = {
        a['template_id']
        for a in objects(db, 'assignments')
        if user_id in ((a.get('user_ids') or []) + (a.get('arbitrator_ids') or []))
    }
    assigned_groups = len({t['group_id'] for t in objects(db, 'templates') if t['id'] in assigned_templates})
    pending_tasks = db.execute(
        "SELECT COUNT(*) FROM objects WHERE kind='tasks' AND deleted=0 AND json_extract(body,'$.user_id')=? AND json_extract(body,'$.status')='claimed'",
        (user_id,),
    ).fetchone()[0]

    return {
        'summary': {
            'class_count': len(class_items),
            'homeroom_count': homeroom_count,
            'student_count': sum(item['student_count'] for item in class_items),
            'exam_count': len(recent_exams),
            'assigned_groups': assigned_groups,
            'pending_tasks': pending_tasks,
        },
        'subjects': all_subjects,
        'classes': class_items,
        'recent_exams': recent_exams,
    }


@router.get('/my-workspace')
def my_workspace(current=Depends(user)):
    with connect() as db:
        db.execute('BEGIN')
        return build_teacher_workspace(db, current['id'])
