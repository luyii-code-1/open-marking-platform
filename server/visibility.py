"""Resolve the class/subject pairs visible through assignments and staff tags."""
from dataclasses import dataclass
from .db import get, objects
from .tags import permission_rules, summarize_scope
from .subject_scope import covers_subject, matches_teaching_class, subject_labels


@dataclass(frozen=True)
class PermissionRule:
    tag_name: str
    class_ids: frozenset[str]
    all_subjects: bool
    subjects: frozenset[str]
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

    def can_view(self, class_id: str, subject_name: str) -> bool:
        subject = (subject_name or '').strip()
        cls = self.classes_by_id.get(class_id, {})
        if not matches_teaching_class(cls, subject):
            return False
        for rule in self.rules:
            if class_id not in rule.class_ids:
                continue
            if rule.all_subjects or covers_subject(rule.subjects, subject):
                return True
        return False

    def allowed_classes(self, subject_name: str) -> set[str]:
        subject = (subject_name or '').strip()
        allowed: set[str] = set()
        for rule in self.rules:
            if rule.all_subjects or covers_subject(rule.subjects, subject):
                allowed.update(rule.class_ids)
        return {cid for cid in allowed if matches_teaching_class(self.classes_by_id.get(cid, {}), subject)}

    def all_subjects_for_class(self, class_id: str) -> bool:
        for rule in self.rules:
            if class_id in rule.class_ids and rule.all_subjects:
                return True
        return False

    def covered_class_ids(self) -> set[str]:
        return {cid for rule in self.rules for cid in rule.class_ids}


def _class_schools(cls: dict, school_names: frozenset[str]) -> set[str]:
    return set(cls.get('tags') or []) & school_names


def _resolve_target_schools(mode: str, explicit_schools: list[str] | None, teacher_schools: set[str], school_names: frozenset[str]) -> set[str] | None:
    """Return None when all schools are allowed, or a set of allowed school names (empty denies access)."""
    if mode == 'all':
        return None
    if mode == 'selected':
        chosen = {str(s).strip() for s in (explicit_schools or []) if str(s).strip()}
        return chosen if chosen else set()
    # 'inherit' or 'teacher'
    return teacher_schools if school_names else None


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


def _resolve_subjects(sc: dict, taught_subjects: set[str]):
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
                summary='',
                is_teaching=True,
            ))

    scopes = profile.get('permission_scopes') or {}
    meta_colors = {m.get('ref_key'): m.get('color') for m in objects(db, 'tag-meta') if m.get('ref_key')}

    def grant(name, tag_id, color, scopes, *, builtin=False):
        summaries = []
        covered = set()
        for scope in scopes:
            allowed_schools = _resolve_target_schools(
                scope.get('school_mode', 'teacher'), scope.get('school_tags'), teacher_schools_set, school_names,
            )
            grade_mode = scope.get('grade_mode', 'teacher')
            grades = (None if grade_mode == 'all' else
                      set(scope.get('grade_ids') or []) if grade_mode == 'selected' else taught_grades)
            class_mode = scope.get('class_mode', 'all')
            selected = set(scope.get('class_ids') or [])
            class_tags = set(scope.get('class_tags') or [])
            all_subs, subjects, subject_text = _resolve_subjects(scope, taught_subjects)
            matched = set()
            for cls in all_classes:
                cid = cls['id']
                if not _class_matches_schools(cls, allowed_schools, school_names):
                    continue
                if grades is not None and cls.get('grade_id') not in grades:
                    continue
                if class_mode == 'selected' and cid not in selected:
                    continue
                if class_mode == 'taught' and cid not in taught_class_ids:
                    continue
                if class_mode == 'tags' and class_tags.isdisjoint(cls.get('tags') or []):
                    continue
                if not all_subs and not any(matches_teaching_class(cls, subj) for subj in subjects):
                    continue
                matched.add(cid)

            if builtin:
                grade_text = '、'.join(grades_map.get(gid, gid) for gid in sorted(grades or [])) or '未设年级'
                school_text = _format_school_scope(scope.get('school_mode'), allowed_schools)
                summary = f'{school_text} · {grade_text} · {subject_text}'
            else:
                summary = summarize_scope(scope, grades_map, class_names)
                if allowed_schools == set():
                    summary += ' · 未关联学校'
            summaries.append(summary)
            covered.update(matched)
            # Keep each rule intact. A separate union of classes and subjects would grant extra pairs.
            rules.append(PermissionRule(name, frozenset(matched), all_subs, subjects, summary, color, builtin))
        permission_tags.append({
            'id': tag_id, 'name': name, 'color': color, 'builtin': builtin,
            'include_unpublished': True, 'summary': ' ｜ '.join(summaries), 'class_count': len(covered),
        })

    class_names = {c['id']: c['name'] for c in all_classes}
    for key, name, color in (('subject_leader', '学科组长', 'cyan'), ('grade_leader', '年级段长', 'volcano')):
        if name in profile_tags:
            scope = scopes.get(key) if isinstance(scopes.get(key), dict) else {}
            tag_id = 'role:' + key
            grant(name, tag_id, meta_colors.get(tag_id) or color, [{
                **scope, 'grade_mode': 'selected' if scope.get('grade_ids') else 'teacher',
            }], builtin=True)

    for tag in all_tags:
        if tag.get('category', 'custom') != 'custom' or tag.get('name') not in profile_tags:
            continue
        scopes_for_tag = permission_rules(tag.get('permissions'))
        if scopes_for_tag:
            grant(tag['name'], tag['id'], tag.get('color') or 'blue', [
                {'subject_mode': 'all', **scope} for scope in scopes_for_tag
            ])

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


def class_scope(db, user_id, subject_id, *, ctx: PermissionContext | None = None):
    subject = get(db, subject_id, 'subjects') or {}
    subject_name = subject.get('name', '').strip()
    ctx = ctx or resolve_teacher_permissions(db, user_id)
    return ctx.allowed_classes(subject_name)


def has_any_result_scope(db, user_id, ctx: PermissionContext | None = None) -> bool:
    ctx = ctx or resolve_teacher_permissions(db, user_id)
    return bool(ctx.taught_class_ids or ctx.covered_class_ids())


def has_all_subjects_for_class(db, user_id, class_id, *, ctx: PermissionContext | None = None) -> bool:
    ctx = ctx or resolve_teacher_permissions(db, user_id)
    return ctx.all_subjects_for_class(class_id)


def groups_for_classes(db, classes):
    if not classes:
        return set()
    placeholders = ','.join('?' for _ in classes)
    parameters = list(classes)
    # With an active published snapshot, only its rows determine administrative class access.
    no_snapshot = " AND (COALESCE(json_extract(g.body,'$.frozen'),0)!=1 OR json_extract(g.body,'$.result_snapshot_id') IS NULL)"
    scanned = db.execute('''SELECT DISTINCT json_extract(s.body,'$.group_id') FROM objects s
        JOIN objects g ON g.id=json_extract(s.body,'$.group_id') AND g.kind='groups' AND g.deleted=0
        LEFT JOIN objects student ON student.id=json_extract(s.body,'$.student_id') AND student.kind='students'
        WHERE s.kind='submissions' AND s.deleted=0''' + no_snapshot + '''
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
        WHERE r.kind='rosters' AND r.deleted=0''' + no_snapshot + '''
        AND json_extract(student.value,'$.class_id') IN (''' + placeholders + ')', parameters)
    groups.update(r[0] for r in rosters)
    dynamic = db.execute('''SELECT DISTINCT g.id FROM objects g JOIN objects c ON c.kind='classes' AND c.deleted=0 JOIN objects s ON s.kind='students' AND s.deleted=0 AND json_extract(s.body,'$.class_id')=c.id WHERE g.kind='groups' AND g.deleted=0''' + no_snapshot + ''' AND ((COALESCE(json_extract(g.body,'$.roster_mode'),'grade')!='selected' AND json_extract(c.body,'$.grade_id')=json_extract(g.body,'$.grade_id')) OR (COALESCE(json_extract(g.body,'$.roster_mode'),'grade')='selected' AND EXISTS (SELECT 1 FROM objects r, json_each(r.body,'$.student_ids') m WHERE r.id=json_extract(g.body,'$.roster_id') AND r.deleted=0 AND m.value=s.id))) AND c.id IN (''' + placeholders + ')', parameters)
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

    visible = set()
    by_classes = {}
    by_subject = {}
    for gid, group in all_groups.items():
        subject = subjects_map.get(group.get('subject_id'), '')
        if subject not in by_subject:
            by_subject[subject] = tuple(sorted(ctx.allowed_classes(subject)))
        classes = by_subject[subject]
        if classes not in by_classes:
            by_classes[classes] = groups_for_classes(db, classes)
        if gid in by_classes[classes]:
            visible.add(gid)
    return visible
