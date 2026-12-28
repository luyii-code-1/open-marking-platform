import json
from fastapi import Form, APIRouter, Depends, File, HTTPException, Response, UploadFile
from pathlib import Path
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from .db import connect, get, objects, put
from .dependencies import admin, user
from .exam_status import project_views
from .student_import import read_file
from .class_memberships import teaching_subjects
from .subject_scope import covers_subject, subject_labels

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
    school_tags: list[str] | None = None
    permission_scopes: dict | None = None
    class_ids: list[str] | None = None
    homeroom_class_ids: list[str] | None = None
    assignments: list[TeacherClassAssignment] | None = None
    previous_assignments: list[TeacherClassAssignment] | None = None
    previous_tags: list[str] | None = None
    previous_school_tags: list[str] | None = None
    previous_permission_scopes: dict | None = None
    previous_subjects: list[str] | None = None
    previous_grade_ids: list[str] | None = None


def _assignment_map(items):
    result = {}
    for item in items:
        if item.class_id in result:
            raise HTTPException(422, '同一班级只能配置一次任教关系')
        result[item.class_id] = {
            'subjects': sorted({s.strip() for s in item.subjects if s.strip()}),
            'homeroom': item.homeroom,
        }
    return result


def default_class_subjects(cls, profile_subjects):
    if cls.get('class_type') == 'teaching':
        return [cls['subject']]
    if len(profile_subjects) != 1:
        raise HTTPException(422, f"请为{cls.get('name', '')}单独指定任教科目")
    return list(profile_subjects)


def _teacher_assignments(config, classes, teacher_id, profile_subjects):
    current = {}
    for cid, cls in classes.items():
        roles = cls.get('teaching') or {}
        if teacher_id in roles or teacher_id in (cls.get('teacher_ids') or []):
            role = roles.get(teacher_id) or {}
            current[cid] = {
                'subjects': sorted({s.strip() for s in role.get('subjects') or [] if s.strip()}),
                'homeroom': bool(role.get('homeroom')),
            }
    if config.previous_assignments is not None and _assignment_map(config.previous_assignments) != current:
        raise HTTPException(409, '任教关系已更新，请刷新后重新编辑')
    if config.assignments is not None:
        if config.class_ids is not None or config.homeroom_class_ids is not None:
            raise HTTPException(422, '逐班任教设置与班级列表请选用一种方式提交')
        target = _assignment_map(config.assignments)
    else:
        # Older clients only send a class list. Preserve the subjects of existing assignments.
        taught = (set(config.class_ids) if config.class_ids is not None else
                  {cid for cid, r in current.items() if r['subjects'] or not r['homeroom']})
        homerooms = (set(config.homeroom_class_ids) if config.homeroom_class_ids is not None else
                     {cid for cid, r in current.items() if r['homeroom']})
        target = {}
        for cid in taught | homerooms:
            if cid not in classes:
                raise HTTPException(422, f'班级不存在：{cid}')
            subjects = current.get(cid, {}).get('subjects', [])
            if cid in taught and cid not in current:
                subjects = default_class_subjects(classes[cid], profile_subjects)
            target[cid] = {'subjects': subjects if cid in taught else [], 'homeroom': cid in homerooms}
    for cid, role in target.items():
        if cid not in classes:
            raise HTTPException(422, f'班级不存在：{cid}')
        teaching_subjects(classes[cid], role['subjects'], role['homeroom'])
        if not role['subjects'] and not role['homeroom'] and role != current.get(cid):
            raise HTTPException(422, '请选择任教学科或班主任')
    return target, current


def _clean_leader_scope(raw: object, valid_grades: set[str], allow_subjects: bool) -> dict:
    if not isinstance(raw, dict):
        raise HTTPException(422, '职务权限设置无效')
    selected = raw.get('grade_ids') or []
    if not isinstance(selected, list) or any(not isinstance(gid, str) or gid not in valid_grades for gid in selected):
        raise HTTPException(422, '负责年级已变更，请重新选择')
    gids = list(dict.fromkeys(selected))
    school_mode = raw.get('school_mode', 'inherit')
    if school_mode not in ('inherit', 'all', 'selected'):
        raise HTTPException(422, '学校范围设置无效')
    school_tags = sorted({str(s).strip() for s in (raw.get('school_tags') or []) if str(s).strip()})[:20] if school_mode == 'selected' else []
    if school_mode == 'selected' and not school_tags:
        raise HTTPException(422, '指定学校时请选择至少一个学校标签')
    out: dict = {'grade_ids': gids, 'school_mode': school_mode, 'school_tags': school_tags}
    if allow_subjects:
        subjects = sorted({str(s).strip() for s in (raw.get('subjects') or []) if str(s).strip()})[:50]
        subject_mode = raw.get('subject_mode') or ('selected' if subjects else 'inherit')
        if subject_mode not in ('inherit', 'selected', 'all'):
            raise HTTPException(422, '学科范围设置无效')
        if subject_mode == 'selected' and not subjects:
            raise HTTPException(422, '手动指定负责学科时请选择至少一个科目')
        out['subject_mode'] = subject_mode
        out['subjects'] = subjects if subject_mode == 'selected' else []
    return out


def save_teacher_profile(db, teacher_id: str, config: TeacherProfileConfig, actor: str, actor_role: str = 'admin') -> dict:
    row = db.execute("SELECT id, username, name, role FROM users WHERE id=?", (teacher_id,)).fetchone()
    if not row:
        raise HTTPException(404, '教师账号不存在')
    if actor_role != 'admin':
        raise HTTPException(403, '需要系统管理员权限')
    existing_profile = get(db, teacher_id, 'teacher-profiles') or {}
    for key in ('tags', 'school_tags', 'permission_scopes', 'subjects', 'grade_ids'):
        previous = getattr(config, 'previous_' + key)
        current_value = existing_profile.get(key) or ({} if key == 'permission_scopes' else [])
        if previous is not None and previous != current_value:
            raise HTTPException(409, '教师权限已更新，请刷新后重新编辑')

    def profile_values(key):
        return getattr(config, key) if key in config.model_fields_set else existing_profile.get(key) or []

    clean_subjects = sorted({s.strip() for s in profile_values('subjects') if s and s.strip()})
    valid_grades = {g['id'] for g in objects(db, 'grades')}
    clean_grade_ids = [gid for gid in dict.fromkeys(profile_values('grade_ids')) if gid in valid_grades]
    raw_school_tags = existing_profile.get('school_tags') or [] if config.school_tags is None else config.school_tags
    clean_school_tags = sorted({s.strip() for s in raw_school_tags if s and s.strip()})[:20]

    # Ensure any newly typed school tag exists in 'tags' with category='school'
    existing_tags_by_name = {t['name']: t for t in objects(db, 'tags')}
    for sname in clean_school_tags:
        if len(sname) > 30:
            raise HTTPException(422, '学校标签名称不能超过 30 字')
        if sname in existing_tags_by_name and existing_tags_by_name[sname].get('category') != 'school':
            raise HTTPException(422, f'「{sname}」已用作其他标签，请选择学校标签')
        if sname not in existing_tags_by_name:
            existing_tags_by_name[sname] = put(db, 'tags', {
                'name': sname,
                'category': 'school',
                'color': 'geekblue',
                'description': '多校联考学校标签',
                'student_ids': [],
            }, actor)

    school_name_set = {t['name'] for t in existing_tags_by_name.values() if t.get('category') == 'school'}
    for t in clean_school_tags:
        school_name_set.add(t)
    clean_tags = sorted({t.strip() for t in profile_values('tags') if t and t.strip() and t.strip() != '班主任' and t.strip() not in school_name_set})[:20]

    if config.permission_scopes is not None:
        raw_scopes = config.permission_scopes if isinstance(config.permission_scopes, dict) else {}
        clean_scopes = {}
        if 'subject_leader' in raw_scopes:
            clean_scopes['subject_leader'] = _clean_leader_scope(raw_scopes['subject_leader'], valid_grades, allow_subjects=True)
        if 'grade_leader' in raw_scopes:
            clean_scopes['grade_leader'] = _clean_leader_scope(raw_scopes['grade_leader'], valid_grades, allow_subjects=True)
    else:
        clean_scopes = existing_profile.get('permission_scopes') or {}
    for name, key in (('学科组长', 'subject_leader'), ('年级段长', 'grade_leader')):
        if name not in clean_tags:
            clean_scopes.pop(key, None)

    profile = {
        'id': teacher_id,
        'subjects': clean_subjects,
        'grade_ids': clean_grade_ids,
        'tags': clean_tags,
        'school_tags': clean_school_tags,
        'permission_scopes': clean_scopes,
    }
    put(db, 'teacher-profiles', profile, actor)

    updated_classes = 0
    if config.assignments is not None or config.class_ids is not None or config.homeroom_class_ids is not None:
        all_classes = objects(db, 'classes')
        class_by_id = {c['id']: c for c in all_classes}
        target, current = _teacher_assignments(config, class_by_id, teacher_id, clean_subjects)

        for cls in all_classes:
            cid = cls['id']
            roles = dict(cls.get('teaching') or {})
            ids = set(cls.get('teacher_ids') or [])
            old_in = teacher_id in ids
            if cid in target:
                new_role = target[cid]
                if current.get(cid) != new_role or not old_in:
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
    if not cls or not db.execute("SELECT 1 FROM users WHERE id=? AND role IN ('teacher','manager')", (relation.teacher_id,)).fetchone():
        raise HTTPException(422, '班级或教师账号不存在')
    subjects = sorted({s.strip() for s in relation.subjects if s.strip()})
    if not remove:
        teaching_subjects(cls, subjects, relation.homeroom)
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
        profile = get(db, current['id'], 'teacher-profiles') or {}
        rows = []
        for cls in objects(db, 'classes'):
            if current['id'] not in cls.get('teacher_ids', []):
                continue
            role = cls.get('teaching', {}).get(current['id'], {})
            rows.append({
                **role, 'class_id': cls['id'], 'class_name': cls['name'],
                'grade': grades.get(cls.get('grade_id'), cls.get('grade')),
                'subject_labels': subject_labels(role.get('subjects') or [], profile.get('subjects') or []),
            })
        return rows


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
        result = save_teacher_profile(db, teacher_id, body, current['id'], current.get('role', 'admin'))
    return {'saved': True, **result}


@router.get('/teachers/{teacher_id}/result-access')
def result_access(teacher_id: str, current=Depends(admin)):
    """Show the effective scope and each contributing assignment without reading grades."""
    from .subject_scope import TECHNOLOGY_SUBJECTS
    from .visibility import resolve_teacher_permissions
    with connect() as db:
        db.execute('BEGIN')
        person = db.execute('SELECT name, role FROM users WHERE id=?', (teacher_id,)).fetchone()
        if not person:
            raise HTTPException(404, '教师账号不存在')
        ctx = resolve_teacher_permissions(db, teacher_id)
        rules = []
        if person['role'] == 'teacher':
            for rule in ctx.rules:
                subjects = set(rule.subjects)
                if not subjects.isdisjoint(TECHNOLOGY_SUBJECTS):
                    subjects.update(TECHNOLOGY_SUBJECTS)
                rules.append({
                    'source': '班主任' if rule.is_teaching and rule.all_subjects else rule.tag_name,
                    'summary': rule.summary,
                    'class_ids': sorted(rule.class_ids),
                    'subjects': sorted(subjects),
                    'all_subjects': rule.all_subjects,
                })
        return {**dict(person), 'school_tags': ctx.teacher_schools, 'rules': rules}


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


def _workspace_courses(db, classes, students):
    """Index current students by class and enrolled subject for the workspace."""
    from .class_memberships import class_type

    members = {cid: set() for cid in classes}
    for student in students:
        primary = classes.get(student.get('class_id'))
        if not primary:
            continue
        members[primary['id']].add(student['id'])
        for cid in student.get('teaching_class_ids') or []:
            cls = classes.get(cid)
            if cls and class_type(cls) == 'teaching' and cls.get('grade_id') == primary.get('grade_id'):
                members[cid].add(student['id'])

    catalogs = {}
    for entry in objects(db, 'electives'):
        catalog = catalogs.setdefault(entry.get('grade_id'), {})
        catalog[entry['subject'].strip()] = (
            None if entry.get('kind_of_subject') == 'required' else set(entry.get('student_ids') or [])
        )

    courses = {}
    for cid, cls in classes.items():
        catalog = catalogs.get(cls.get('grade_id'))
        if class_type(cls) == 'teaching':
            subject = cls['subject']
            if catalog and subject in catalog:
                catalog = {subject: catalog[subject]}
            else:
                selected = [ids for name, ids in (catalog or {}).items() if covers_subject((subject,), name)]
                catalog = {subject: set().union(*selected) if selected and None not in selected else None}
        if catalog is None and members[cid]:
            # Grades without a catalog still use their configured permission subjects.
            continue
        courses[cid] = {}
        for subject, selected in (catalog or {}).items():
            enrolled = members[cid] if selected is None else members[cid] & selected
            if enrolled:
                courses[cid][subject] = enrolled
    return members, courses


def _workspace_grants(ctx, courses, grades):
    """Match each non-teaching grant independently, retaining its source for display."""
    grants = {}
    titles_by_tag = {}
    classes_by_tag = {}
    for rule in ctx.rules:
        if rule.is_teaching:
            continue
        grade_names = set()
        matched = classes_by_tag.setdefault(rule.tag_name, set())
        for cid in rule.class_ids:
            cls = ctx.classes_by_id[cid]
            grade_names.add(grades.get(cls.get('grade_id'), cls.get('grade') or ''))
            available = courses.get(cid)
            if available is not None and not available:
                continue
            subjects = rule.subjects if available is None else {
                subject for subject in available if covers_subject(rule.subjects, subject)
            }
            if not rule.all_subjects and not subjects:
                continue
            grants.setdefault(cid, []).append((rule, subjects))
            matched.add(cid)
        titles = [
            title for grade in sorted(grade_names)
            for title in _position_titles(grade, rule.tag_name, ['全科'] if rule.all_subjects else rule.subjects)
        ]
        titles_by_tag.setdefault(rule.tag_name, []).extend(titles)
    tags = [{**tag, 'titles': list(dict.fromkeys(titles_by_tag.get(tag['name'], []))),
             'class_count': len(classes_by_tag.get(tag['name'], set()))} for tag in ctx.permission_tags]
    return grants, tags


def _position_titles(grade, role, subjects, directions=()):
    names = subject_labels(sorted(subjects), directions, title=True)
    return list(dict.fromkeys('-'.join(filter(None, (grade, name, role))) for name in names))


class _WorkspaceRoster:
    """Current student scope shared by class counts and on-demand class lists."""

    def __init__(self, db, user_id):
        from .visibility import resolve_teacher_permissions

        self.ctx = resolve_teacher_permissions(db, user_id)
        self.grades = {g['id']: g['name'] for g in objects(db, 'grades')}
        self.students = {s['id']: s for s in objects(db, 'students')}
        members, self.courses = _workspace_courses(db, self.ctx.classes_by_id, self.students.values())
        self.grants, self.permission_tags = _workspace_grants(self.ctx, self.courses, self.grades)
        # A legacy teacher_ids entry alone carries no subject or homeroom permission.
        self.taught = {cid for rule in self.ctx.rules if rule.is_teaching for cid in rule.class_ids}
        self.visible = {cid: members[cid] for cid in self.taught}
        for cid in self.grants.keys() - self.taught:
            if cid not in self.courses:
                self.visible[cid] = members[cid]
                continue
            self.visible[cid] = set().union(*(
                enrolled for subject, enrolled in self.courses[cid].items()
                if any(rule.all_subjects or subject in subjects for rule, subjects in self.grants[cid])
            ))

    def class_students(self, class_id):
        if class_id not in self.visible:
            raise HTTPException(403, '无权查看该班学生名单')
        rows = []
        for sid in self.visible[class_id]:
            student = self.students[sid]
            primary = self.ctx.classes_by_id[student['class_id']]
            rows.append({
                'id': sid, 'name': student.get('name') or '',
                'candidate_number': str(student.get('candidate_number') or ''),
                'class_name': primary.get('name') or '',
            })
        return sorted(rows, key=lambda row: (row['candidate_number'], row['name'], row['id']))


def build_teacher_workspace(db, user_id: str, *, include_archived: bool = True) -> dict:
    """Build teaching classes, permission-scoped classes, student counts, and exam history for the signed-in teacher."""
    from .school import entity_school_tags, group_students
    from .visibility import result_groups
    from .class_memberships import memberships

    roster = _WorkspaceRoster(db, user_id)
    ctx, grades, student_by_id = roster.ctx, roster.grades, roster.students
    courses, grants = roster.courses, roster.grants
    taught_classes = [cls for cid, cls in ctx.classes_by_id.items() if cid in roster.taught]
    scoped_only_ids = grants.keys() - roster.taught
    visible_classes_by_id = {cid: ctx.classes_by_id[cid] for cid in roster.visible}

    visible_group_ids = result_groups(db, user_id, ctx=ctx) if visible_classes_by_id else set()
    all_projects = objects(db, 'projects')
    all_subjects_list = objects(db, 'subjects')
    all_groups_list = objects(db, 'groups')
    project_view_map = {p['id']: p for p in project_views(db, all_projects, all_subjects_list, all_groups_list)}
    subjects_by_id = {s['id']: s for s in all_subjects_list}
    submissions = objects(db, 'submissions') if visible_group_ids else []
    subs_by_group: dict[str, list[dict]] = {}
    for sub in submissions:
        gid = sub.get('group_id')
        if gid in visible_group_ids:
            subs_by_group.setdefault(gid, []).append(sub)

    from .conversion_bindings import resolve as resolve_conversion
    cards_by_project: dict[str, list[dict]] = {}
    for card in all_groups_list:
        if not card.get('template_id') or card['id'] not in visible_group_ids:
            continue
        subj = subjects_by_id.get(card.get('subject_id'))
        if not subj:
            continue
        subj_name = str(subj.get('name') or '').strip()
        is_published = bool(card.get('frozen'))
        sids = {s.get('student_id') for s in subs_by_group.get(card['id'], [])}
        if is_published:
            snap = get(db, card.get('result_snapshot_id'), 'result-snapshots')
            if snap:
                sids = {r.get('student_id') for r in snap.get('rows', [])}
                cids = {r.get('class_id') for r in (snap.get('rows') or []) if r.get('class_id') in visible_classes_by_id}
            else:
                cids = {
                    (sub.get('student_snapshot') or student_by_id.get(sub.get('student_id'), {})).get('class_id')
                    for sub in subs_by_group.get(card['id'], [])
                } & set(visible_classes_by_id)
        else:
            members = group_students(db, card) or []
            sids.update(s['id'] for s in members)
            cids = {s.get('class_id') for s in members if s.get('class_id') in visible_classes_by_id}
            for sub in subs_by_group.get(card['id'], []):
                stu = student_by_id.get(sub.get('student_id'), {}) if card.get('grade_id') else sub.get('student_snapshot') or student_by_id.get(sub.get('student_id'), {})
                cid = stu.get('class_id')
                if cid in visible_classes_by_id:
                    cids.add(cid)
        cids.update(cls['id'] for sid in sids for cls in memberships(student_by_id.get(sid, {}), ctx.classes_by_id, subj_name)
                    if cls['id'] in visible_classes_by_id)
        allowed_cids = sorted(
            cid for cid in cids
            if ctx.can_view(cid, subj_name)
            and (cid not in scoped_only_ids or cid not in courses or covers_subject(courses[cid], subj_name))
        )
        if not allowed_cids:
            continue
        resolved_card = resolve_conversion(db, card)
        cards_by_project.setdefault(subj['project_id'], []).append({
            'id': card['id'],
            'name': card.get('name') or '',
            'subject': subj_name,
            'grade': grades.get(card.get('grade_id'), ''),
            'class_ids': allowed_cids,
            'published': is_published,
            'conversion_enabled': bool(resolved_card.get('conversion_id')),
        })

    exams_by_class: dict[str, list[dict]] = {cid: [] for cid in visible_classes_by_id}
    recent_exams: list[dict] = []
    published_exams: list[dict] = []
    for project in reversed(all_projects):
        if project.get('category') == 'statistics':
            continue
        pview = project_view_map.get(project['id'], {})
        exam_status = pview.get('exam_status', 'in_progress')
        exam_status_mode = pview.get('exam_status_mode', 'auto')
        if not include_archived and exam_status == 'archived':
            continue
        project_cards = cards_by_project.get(project['id'])
        if not project_cards:
            continue
        involved_cids: list[str] = []
        involved_subjects: list[str] = []
        for cid in visible_classes_by_id:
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
                'exam_status': exam_status,
                'exam_status_mode': exam_status_mode,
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
                    'grade': grades.get(visible_classes_by_id[cid].get('grade_id'), visible_classes_by_id[cid].get('grade', '')),
                    'name': visible_classes_by_id[cid].get('name', ''),
                }),
            )
            exam = {
                'project_id': project['id'],
                'project_name': project.get('name') or '',
                'exam_status': exam_status,
                'exam_status_mode': exam_status_mode,
                'classes': [
                    {
                        'id': cid,
                        'name': visible_classes_by_id[cid].get('name', ''),
                        'grade': grades.get(visible_classes_by_id[cid].get('grade_id'), visible_classes_by_id[cid].get('grade', '')),
                    }
                    for cid in ordered_cids
                ],
                'subjects': involved_subjects,
                'card_count': len(project_cards),
            }
            recent_exams.append(exam)
            if any(card['published'] for card in project_cards):
                published_exams.append(exam)

    profile = get(db, user_id, 'teacher-profiles') or {}
    all_subjects: list[str] = []
    for s in profile.get('subjects') or []:
        text = str(s).strip()
        if text and text not in all_subjects:
            all_subjects.append(text)

    scoped_students: set[str] = set()

    def _build_class_item(cls: dict) -> dict:
        cid = cls['id']
        role_info = (cls.get('teaching') or {}).get(user_id) or {}
        is_homeroom = role_info.get('homeroom') is True
        cls_subjects = [str(s).strip() for s in (role_info.get('subjects') or []) if str(s).strip()]
        cls_exams = exams_by_class.get(cid, [])
        grade_label = grades.get(cls.get('grade_id'), cls.get('grade', '')) or ''
        cls_tags = list(cls.get('tags') or [])
        schools = entity_school_tags(cls_tags, ctx.school_names)
        class_grants = grants.get(cid, [])
        is_teaching_class = cls.get('class_type') == 'teaching'
        all_subj = is_homeroom or (not is_teaching_class and any(rule.all_subjects for rule, _ in class_grants))
        positions = []
        for rule, subjects in class_grants:
            role_subjects = subjects
            if rule.all_subjects:
                role_subjects = [cls['subject'] if is_teaching_class else '全科']
            positions.extend(_position_titles(grade_label, rule.tag_name, role_subjects, rule.subjects))
        students_in_scope = roster.visible[cid]
        if cid in scoped_only_ids:
            if is_teaching_class:
                cls_subjects = [cls['subject']]
            elif not all_subj:
                cls_subjects = sorted({s for _, subjects in class_grants for s in subjects})
            scoped_students.update(students_in_scope)
        return {
            'id': cid,
            'name': cls.get('name') or '',
            'class_type': 'teaching' if is_teaching_class else 'administrative',
            'grade_id': cls.get('grade_id') or '',
            'grade': grade_label,
            'tags': cls_tags,
            'schools': schools,
            'homeroom': is_homeroom,
            'all_subjects': all_subj,
            'subjects': cls_subjects,
            'subject_labels': subject_labels(cls_subjects, profile.get('subjects') or []),
            'authorization_titles': list(dict.fromkeys(positions)),
            'student_count': len(students_in_scope),
            'exam_count': len(cls_exams),
            'latest_exam': cls_exams[0] if cls_exams else None,
            'exams': cls_exams,
        }

    class_items = []
    homeroom_count = 0
    for cls in taught_classes:
        item = _build_class_item(cls)
        if item['homeroom']:
            homeroom_count += 1
        for s in item['subjects']:
            if s not in all_subjects:
                all_subjects.append(s)
        class_items.append(item)
    class_items.sort(key=_natural_class_key)

    scoped_class_items = [_build_class_item(visible_classes_by_id[cid]) for cid in scoped_only_ids]
    scoped_class_items.sort(key=_natural_class_key)

    assigned_templates = {
        a['template_id']
        for a in objects(db, 'assignments')
        if user_id in ((a.get('user_ids') or []) + (a.get('arbitrator_ids') or []))
    }
    assigned_groups = len({t['group_id'] for t in objects(db, 'templates') if t['id'] in assigned_templates})
    from .workspace_activity import pending_review_cards
    pending_tasks = sum(row['pending'] for row in pending_review_cards(db,user_id))

    return {
        'summary': {
            'class_count': len(class_items),
            'scoped_class_count': len(scoped_class_items),
            'scoped_student_count': len(scoped_students),
            'homeroom_count': homeroom_count,
            'student_count': len(set().union(*(roster.visible[cid] for cid in roster.taught))),
            'exam_count': len(recent_exams),
            'published_exam_count': len(published_exams),
            'assigned_groups': assigned_groups,
            'pending_tasks': pending_tasks,
        },
        'subjects': all_subjects,
        'school_tags': ctx.teacher_schools,
        'permission_tags': roster.permission_tags,
        'classes': class_items,
        'scoped_classes': scoped_class_items,
        'recent_exams': recent_exams,
        'published_exams': published_exams,
    }


_MY_PERMISSIONS_DOMAINS = ('classes', 'grades', 'tags', 'tag-meta', 'teacher-profiles', 'users')
_MY_WORKSPACE_DOMAINS = (
    'groups', 'subjects', 'projects', 'grades', 'classes', 'students', 'rosters',
    'submissions', 'result-snapshots', 'tags', 'tag-meta', 'teacher-profiles',
    'users', 'templates', 'assignments', 'tasks', 'review_results',
    'review_allocations', 'regrade_queue', 'score-conversions', 'deletion_locks',
    'electives',
)


@router.get('/my-permissions')
def my_permissions(current=Depends(user)):
    from .cache import cached_json
    from .visibility import resolve_teacher_permissions

    def _compute():
        with connect() as db:
            db.execute('BEGIN')
            ctx = resolve_teacher_permissions(db, current['id'])
            return {
                'school_tags': ctx.teacher_schools,
                'permission_tags': ctx.permission_tags,
            }

    return cached_json('my-permissions-v1', current['id'], _MY_PERMISSIONS_DOMAINS, 180, _compute)


@router.get('/my-workspace')
def my_workspace(include_archived: bool = True, current=Depends(user)):
    from .cache import cached_json

    def _compute():
        with connect() as db:
            db.execute('BEGIN')
            return build_teacher_workspace(db, current['id'], include_archived=include_archived)

    return cached_json('my-workspace-v2', f"{current['id']}:{int(include_archived)}", _MY_WORKSPACE_DOMAINS, 60, _compute, min_fresh_seconds=5)


@router.get('/my-workspace/classes/{class_id}/students')
def my_class_students(class_id: str, response: Response, current=Depends(user)):
    response.headers['Cache-Control'] = 'private, no-store'
    with connect() as db:
        db.execute('BEGIN')
        return _WorkspaceRoster(db, current['id']).class_students(class_id)
