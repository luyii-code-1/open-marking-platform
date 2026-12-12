"""Published & permission-scoped results visibility across teaching assignments, built-in role tags, school tags, and custom permission tags."""
from dataclasses import dataclass
from .db import get, objects
from .subject_scope import covers_subject, matches_teaching_class, subject_labels


@dataclass(frozen=True)
class PermissionRule:
    tag_name: str
    class_ids: frozenset[str]
    all_subjects: bool
    subjects: frozenset[str]
    include_unpublished: bool
    summary: str
    color: str = 'blue'
    builtin: bool = False
    is_teaching: bool = False


@dataclass
class PermissionContext:
    user_id: str
    classes_by_id: dict[str, dict]
    school_names: frozenset[str]
    teacher_schools: list[str]
    taught_class_ids: frozenset[str]
    rules: list[PermissionRule]
    permission_tags: list[dict]

    def can_view(self, class_id: str, subject_name: str, *, published: bool = True) -> bool:
        subject = (subject_name or '').strip()
        cls = self.classes_by_id.get(class_id, {})
        if not matches_teaching_class(cls, subject):
            return False
        for rule in self.rules:
            if not published and not rule.include_unpublished:
                continue
            if class_id not in rule.class_ids:
                continue
            if rule.all_subjects or covers_subject(rule.subjects, subject):
                return True
        return False

    def allowed_classes(self, subject_name: str, *, published: bool = True) -> set[str]:
        subject = (subject_name or '').strip()
        allowed: set[str] = set()
        for rule in self.rules:
            if not published and not rule.include_unpublished:
                continue
            if rule.all_subjects or covers_subject(rule.subjects, subject):
                allowed.update(rule.class_ids)
        return {cid for cid in allowed if matches_teaching_class(self.classes_by_id.get(cid, {}), subject)}

    def all_subjects_for_class(self, class_id: str, *, published: bool = True) -> bool:
        for rule in self.rules:
            if not published and not rule.include_unpublished:
                continue
            if class_id in rule.class_ids and rule.all_subjects:
                return True
        return False

    def covered_class_ids(self, *, published: bool | None = None) -> set[str]:
        ids: set[str] = set()
        for rule in self.rules:
            if published is False and not rule.include_unpublished:
                continue
            ids.update(rule.class_ids)
        return ids

    def can_view_unpublished(self) -> bool:
        return bool(self.covered_class_ids(published=False))


def _class_schools(cls: dict, school_names: frozenset[str]) -> set[str]:
    return set(cls.get('tags') or []) & school_names


def _resolve_target_schools(mode: str, explicit_schools: list[str] | None, teacher_schools: set[str]) -> set[str] | None:
    """Return None when all schools are allowed, or a non-empty set of allowed school names."""
    if mode == 'all':
        return None
    if mode == 'selected':
        chosen = {str(s).strip() for s in (explicit_schools or []) if str(s).strip()}
        return chosen if chosen else set()
    # 'inherit' or 'teacher'
    return teacher_schools if teacher_schools else None


def _class_matches_schools(cls: dict, allowed_schools: set[str] | None, school_names: frozenset[str]) -> bool:
    if allowed_schools is None:
        return True
    if not allowed_schools:
        return False
    return bool(_class_schools(cls, school_names) & allowed_schools)


def _format_school_scope(mode: str, allowed_schools: set[str] | None) -> str:
    if mode == 'all' or allowed_schools is None:
        return '全部学校'
    if not allowed_schools:
        return '未指定学校'
    return '学校：' + '、'.join(sorted(allowed_schools))


def _resolve_leader_subjects(sc: dict, taught_subjects: set[str]):
    explicit = [str(s).strip() for s in (sc.get('subjects') or []) if str(s).strip()]
    mode = sc.get('subject_mode') or ('selected' if explicit else 'inherit')
    if mode == 'all':
        return True, frozenset(), '全部学科'
    chosen = sorted(set(explicit)) if mode == 'selected' else sorted(taught_subjects)
    return False, frozenset(chosen), ('、'.join(subject_labels(chosen)) if chosen else '未设学科')


def resolve_teacher_permissions(db, user_id: str) -> PermissionContext:
    """Resolve effective teaching and permission-tag rules for a user."""
    all_classes = objects(db, 'classes')
    classes_by_id = {c['id']: c for c in all_classes}
    grades_map = {g['id']: g['name'] for g in objects(db, 'grades')}
    all_tags = objects(db, 'tags')
    school_names = frozenset(t['name'] for t in all_tags if t.get('category') == 'school' and t.get('name'))
    profile = get(db, user_id, 'teacher-profiles') or {}

    profile_tags = list(profile.get('tags') or [])
    profile_schools = list(profile.get('school_tags') or [])
    teacher_schools_set = set(profile_schools) | (set(profile_tags) & school_names)
    teacher_schools = sorted(teacher_schools_set)

    taught_classes = [
        c for c in all_classes
        if user_id in (c.get('teacher_ids') or []) or user_id in (c.get('teaching') or {})
    ]
    taught_class_ids = frozenset(c['id'] for c in taught_classes)

    taught_grades = {c.get('grade_id') for c in taught_classes if c.get('grade_id')}
    taught_grades.update(gid for gid in (profile.get('grade_ids') or []) if gid)

    taught_subjects: set[str] = {str(s).strip() for s in (profile.get('subjects') or []) if str(s).strip()}
    for c in taught_classes:
        role = (c.get('teaching') or {}).get(user_id) or {}
        for s in role.get('subjects') or []:
            if str(s).strip():
                taught_subjects.add(str(s).strip())

    rules: list[PermissionRule] = []
    permission_tags: list[dict] = []

    # 1. Standard teaching & homeroom rules (real-time within own classes/subjects)
    for cls in taught_classes:
        role = (cls.get('teaching') or {}).get(user_id) or {}
        is_hr = role.get('homeroom') is True
        subs = frozenset(str(s).strip() for s in (role.get('subjects') or []) if str(s).strip())
        if is_hr or subs:
            rules.append(PermissionRule(
                tag_name='任教',
                class_ids=frozenset({cls['id']}),
                all_subjects=is_hr,
                subjects=subs,
                include_unpublished=True,
                summary='',
                is_teaching=True,
            ))

    scopes = profile.get('permission_scopes') or {}
    meta_colors = {m.get('ref_key'): m.get('color') for m in objects(db, 'tag-meta') if m.get('ref_key')}

    # 2. Built-in: 学科组长
    if '学科组长' in profile_tags:
        sc = scopes.get('subject_leader') if isinstance(scopes.get('subject_leader'), dict) else {}
        target_grades = set(sc.get('grade_ids') or []) or taught_grades
        all_subs, target_subjects, subj_text = _resolve_leader_subjects(sc, taught_subjects)
        school_mode = sc.get('school_mode', 'inherit')
        allowed_schools = _resolve_target_schools(school_mode, sc.get('school_tags'), teacher_schools_set)
        matched_cids = frozenset(
            c['id'] for c in all_classes
            if c.get('grade_id') in target_grades and _class_matches_schools(c, allowed_schools, school_names)
        )
        grade_text = '、'.join(grades_map.get(gid, gid) for gid in sorted(target_grades)) if target_grades else '未设年级'
        summary = f"{_format_school_scope(school_mode, allowed_schools)} · {grade_text} · {subj_text} · 含未发布"
        rules.append(PermissionRule(
            tag_name='学科组长',
            class_ids=matched_cids,
            all_subjects=all_subs,
            subjects=target_subjects,
            include_unpublished=True,
            summary=summary,
            color=meta_colors.get('role:subject_leader') or 'cyan',
            builtin=True,
        ))
        permission_tags.append({
            'id': 'role:subject_leader',
            'name': '学科组长',
            'color': meta_colors.get('role:subject_leader') or 'cyan',
            'builtin': True,
            'include_unpublished': True,
            'summary': summary,
            'class_count': len(matched_cids),
        })

    # 3. Built-in: 年级段长
    if '年级段长' in profile_tags:
        sc = scopes.get('grade_leader') if isinstance(scopes.get('grade_leader'), dict) else {}
        target_grades = set(sc.get('grade_ids') or []) or taught_grades
        all_subs, target_subjects, subj_text = _resolve_leader_subjects(sc, taught_subjects)
        school_mode = sc.get('school_mode', 'inherit')
        allowed_schools = _resolve_target_schools(school_mode, sc.get('school_tags'), teacher_schools_set)
        matched_cids = frozenset(
            c['id'] for c in all_classes
            if c.get('grade_id') in target_grades and _class_matches_schools(c, allowed_schools, school_names)
        )
        grade_text = '、'.join(grades_map.get(gid, gid) for gid in sorted(target_grades)) if target_grades else '未设年级'
        summary = f"{_format_school_scope(school_mode, allowed_schools)} · {grade_text} · {subj_text} · 含未发布"
        rules.append(PermissionRule(
            tag_name='年级段长',
            class_ids=matched_cids,
            all_subjects=all_subs,
            subjects=target_subjects,
            include_unpublished=True,
            summary=summary,
            color=meta_colors.get('role:grade_leader') or 'volcano',
            builtin=True,
        ))
        permission_tags.append({
            'id': 'role:grade_leader',
            'name': '年级段长',
            'color': meta_colors.get('role:grade_leader') or 'volcano',
            'builtin': True,
            'include_unpublished': True,
            'summary': summary,
            'class_count': len(matched_cids),
        })

    # 4. Custom permission tags
    from .tags import summarize_permissions
    custom_tags_by_name = {
        t['name']: t for t in all_tags
        if t.get('category', 'custom') == 'custom' and isinstance(t.get('permissions'), dict) and t['permissions'].get('enabled')
    }
    for tname in profile_tags:
        tag = custom_tags_by_name.get(tname)
        if not tag:
            continue
        perms = tag['permissions']
        sm = perms.get('school_mode', 'teacher')
        allowed_schools = _resolve_target_schools(
            'inherit' if sm == 'teacher' else sm,
            perms.get('school_tags'),
            teacher_schools_set,
        )
        gm = perms.get('grade_mode', 'teacher')
        if gm == 'all':
            allowed_grades = None
        elif gm == 'selected':
            allowed_grades = set(perms.get('grade_ids') or [])
        else:
            allowed_grades = taught_grades

        cm = perms.get('class_mode', 'all')
        explicit_cids = set(perms.get('class_ids') or [])
        req_ctags = set(perms.get('class_tags') or [])

        matched_cids_list = []
        for c in all_classes:
            if not _class_matches_schools(c, allowed_schools, school_names):
                continue
            if allowed_grades is not None and c.get('grade_id') not in allowed_grades:
                continue
            if cm == 'taught' and c['id'] not in taught_class_ids:
                continue
            if cm == 'selected' and c['id'] not in explicit_cids:
                continue
            if cm == 'tags' and not (req_ctags & set(c.get('tags') or [])):
                continue
            matched_cids_list.append(c['id'])
        matched_cids = frozenset(matched_cids_list)

        subm = perms.get('subject_mode', 'all')
        all_subj = subm == 'all'
        if subm == 'teacher':
            subjs = frozenset(taught_subjects)
        elif subm == 'selected':
            subjs = frozenset(str(s).strip() for s in (perms.get('subjects') or []) if str(s).strip())
        else:
            subjs = frozenset()

        inc_unpub = bool(perms.get('include_unpublished', True))
        summary = summarize_permissions(db, perms, grades_map, {c['id']: c['name'] for c in all_classes})
        rules.append(PermissionRule(
            tag_name=tname,
            class_ids=matched_cids,
            all_subjects=all_subj,
            subjects=subjs,
            include_unpublished=inc_unpub,
            summary=summary,
            color=tag.get('color') or 'blue',
            builtin=False,
        ))
        permission_tags.append({
            'id': tag['id'],
            'name': tname,
            'color': tag.get('color') or 'blue',
            'builtin': False,
            'include_unpublished': inc_unpub,
            'summary': summary,
            'class_count': len(matched_cids),
        })

    return PermissionContext(
        user_id=user_id,
        classes_by_id=classes_by_id,
        school_names=school_names,
        teacher_schools=teacher_schools,
        taught_class_ids=taught_class_ids,
        rules=rules,
        permission_tags=permission_tags,
    )


def permits(cls, user_id, subject):
    role = cls.get('teaching', {}).get(user_id, {})
    return user_id in cls.get('teacher_ids', []) and (
        role.get('homeroom') is True or covers_subject(role.get('subjects', []), subject))


def class_scope(db, user_id, subject_id, *, published: bool = True, ctx: PermissionContext | None = None):
    subject = get(db, subject_id, 'subjects') or {}
    subject_name = subject.get('name', '').strip()
    ctx = ctx or resolve_teacher_permissions(db, user_id)
    return ctx.allowed_classes(subject_name, published=published)


def has_any_result_scope(db, user_id, ctx: PermissionContext | None = None) -> bool:
    ctx = ctx or resolve_teacher_permissions(db, user_id)
    return bool(ctx.taught_class_ids or ctx.covered_class_ids())


def has_all_subjects_for_class(db, user_id, class_id, *, published: bool = True, ctx: PermissionContext | None = None) -> bool:
    ctx = ctx or resolve_teacher_permissions(db, user_id)
    return ctx.all_subjects_for_class(class_id, published=published)


def has_grade_wide_subject(db, user_id, grade_id, subject_name, *, published: bool = True, ctx: PermissionContext | None = None) -> bool:
    """Whether the user teaches this subject in the grade or has a permission tag covering it."""
    ctx = ctx or resolve_teacher_permissions(db, user_id)
    subject = (subject_name or '').strip()
    for rule in ctx.rules:
        if not (rule.all_subjects or covers_subject(rule.subjects, subject)):
            continue
        for cid in rule.class_ids:
            cls = ctx.classes_by_id.get(cid)
            if not cls or cls.get('grade_id') != grade_id or not matches_teaching_class(cls, subject):
                continue
            if not rule.is_teaching:
                return True
            role = (cls.get('teaching') or {}).get(user_id) or {}
            if covers_subject(role.get('subjects') or [], subject):
                return True
    return False


def groups_for_classes(db, classes, *, include_unpublished: bool = False):
    if not classes:
        return set()
    placeholders = ','.join('?' for _ in classes)
    parameters = list(classes)
    frozen_clause = '' if include_unpublished else " AND json_extract(g.body,'$.frozen')=1"
    scanned = db.execute('''SELECT DISTINCT json_extract(s.body,'$.group_id') FROM objects s
        JOIN objects g ON g.id=json_extract(s.body,'$.group_id') AND g.kind='groups' AND g.deleted=0
        LEFT JOIN objects student ON student.id=json_extract(s.body,'$.student_id') AND student.kind='students'
        WHERE s.kind='submissions' AND s.deleted=0''' + frozen_clause + '''
        AND CASE WHEN json_extract(g.body,'$.frozen')=1 THEN COALESCE(json_extract(s.body,'$.student_snapshot.class_id'),json_extract(student.body,'$.class_id')) WHEN json_extract(g.body,'$.grade_id') IS NOT NULL THEN COALESCE(json_extract(student.body,'$.class_id'),json_extract(s.body,'$.student_snapshot.class_id')) ELSE COALESCE(json_extract(s.body,'$.student_snapshot.class_id'),json_extract(student.body,'$.class_id')) END IN (''' + placeholders + ')', parameters)
    groups = {r[0] for r in scanned}
    snapshots = db.execute('''SELECT DISTINCT json_extract(snap.body,'$.group_id') FROM objects snap
        JOIN objects g ON g.id=json_extract(snap.body,'$.group_id') AND g.kind='groups' AND g.deleted=0 AND json_extract(g.body,'$.frozen')=1 AND json_extract(g.body,'$.result_snapshot_id')=snap.id
        JOIN json_each(snap.body,'$.rows') row_item
        WHERE snap.kind='result-snapshots' AND snap.deleted=0
        AND json_extract(row_item.value,'$.class_id') IN (''' + placeholders + ')', parameters)
    groups.update(r[0] for r in snapshots)
    rosters = db.execute('''SELECT DISTINCT json_extract(r.body,'$.group_id') FROM objects r
        JOIN objects g ON g.id=json_extract(r.body,'$.group_id') AND g.kind='groups' AND g.deleted=0
        JOIN json_each(r.body,'$.students') student
        WHERE r.kind='rosters' AND r.deleted=0''' + frozen_clause + '''
        AND json_extract(student.value,'$.class_id') IN (''' + placeholders + ')', parameters)
    groups.update(r[0] for r in rosters)
    dynamic = db.execute('''SELECT DISTINCT g.id FROM objects g JOIN objects c ON c.kind='classes' AND c.deleted=0 JOIN objects s ON s.kind='students' AND s.deleted=0 AND json_extract(s.body,'$.class_id')=c.id WHERE g.kind='groups' AND g.deleted=0''' + frozen_clause + ''' AND ((COALESCE(json_extract(g.body,'$.roster_mode'),'grade')!='selected' AND json_extract(c.body,'$.grade_id')=json_extract(g.body,'$.grade_id')) OR (COALESCE(json_extract(g.body,'$.roster_mode'),'grade')='selected' AND EXISTS (SELECT 1 FROM objects r, json_each(r.body,'$.student_ids') m WHERE r.id=json_extract(g.body,'$.roster_id') AND r.deleted=0 AND m.value=s.id))) AND c.id IN (''' + placeholders + ')', parameters)
    groups.update(r[0] for r in dynamic)
    from .class_memberships import memberships
    from .school import group_students
    class_map = {c['id']: c for c in objects(db, 'classes')}
    teaching = {cid for cid in classes if class_map.get(cid, {}).get('class_type') == 'teaching'}
    if teaching:
        students = {s['id']: s for s in objects(db, 'students')}
        subjects = {s['id']: s.get('name', '').strip() for s in objects(db, 'subjects')}
        submissions = objects(db, 'submissions')
        for group in objects(db, 'groups'):
            if not include_unpublished and not group.get('frozen'):
                continue
            subject = subjects.get(group.get('subject_id'), '')
            target = {cid for cid in teaching if matches_teaching_class(class_map[cid], subject)}
            if not target:
                continue
            if group.get('frozen') and group.get('result_snapshot_id'):
                snapshot = get(db, group['result_snapshot_id'], 'result-snapshots') or {}
                sids = {r.get('student_id') for r in snapshot.get('rows', [])}
            else:
                sids = {s['id'] for s in group_students(db, group) or []}
                sids.update(s.get('student_id') for s in submissions if s.get('group_id') == group['id'])
            if any(target.intersection(c['id'] for c in memberships(students.get(sid, {}), class_map, subject)) for sid in sids):
                groups.add(group['id'])
    return groups


def result_groups(db, user_id, ctx: PermissionContext | None = None):
    ctx = ctx or resolve_teacher_permissions(db, user_id)
    subjects_map = {s['id']: s['name'].strip() for s in objects(db, 'subjects')}
    all_groups = {g['id']: g for g in objects(db, 'groups')}

    visible: set[str] = set()
    subject_groups_cache: dict[tuple[str, bool], set[str]] = {}

    def _groups_for_subject(subj: str, include_unpub: bool) -> set[str]:
        key = (subj, include_unpub)
        if key not in subject_groups_cache:
            allowed = ctx.allowed_classes(subj, published=not include_unpub)
            subject_groups_cache[key] = groups_for_classes(db, sorted(allowed), include_unpublished=include_unpub) if allowed else set()
        return subject_groups_cache[key]

    pub_classes = ctx.covered_class_ids(published=True)
    if pub_classes:
        for gid in groups_for_classes(db, sorted(pub_classes), include_unpublished=False):
            g = all_groups.get(gid)
            if not g:
                continue
            subj = subjects_map.get(g.get('subject_id'), '')
            if gid in _groups_for_subject(subj, False):
                visible.add(gid)

    if ctx.can_view_unpublished():
        unpub_classes = ctx.covered_class_ids(published=False)
        for gid in groups_for_classes(db, sorted(unpub_classes), include_unpublished=True):
            g = all_groups.get(gid)
            if not g or g.get('frozen'):
                continue
            subj = subjects_map.get(g.get('subject_id'), '')
            if gid in _groups_for_subject(subj, True):
                visible.add(gid)

    return visible
