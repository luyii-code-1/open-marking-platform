"""Resolve the class/subject pairs visible through assignments and staff tags."""
import json
from dataclasses import dataclass
from .cache import cached_json
from .db import get, objects
from .tags import permission_rules, summarize_scope
from .subject_scope import covers_subject, matches_teaching_class, subject_labels

_RESULT_GROUP_DOMAINS = (
    'groups', 'subjects', 'grades', 'classes', 'students', 'rosters',
    'submissions', 'result-snapshots', 'tags', 'tag-meta', 'teacher-profiles', 'users',
)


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
    perm_cache = getattr(db, '_teacher_perm_ctx', None)
    if perm_cache is not None and user_id in perm_cache:
        return perm_cache[user_id]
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

    ctx = PermissionContext(
        user_id=user_id,
        classes_by_id=classes_by_id,
        school_names=school_names,
        teacher_schools=teacher_schools,
        taught_class_ids=taught_class_ids,
        rules=rules,
        permission_tags=permission_tags,
    )
    try:
        perm_cache = getattr(db, '_teacher_perm_ctx', None)
        if perm_cache is None:
            perm_cache = {}
            setattr(db, '_teacher_perm_ctx', perm_cache)
        perm_cache[user_id] = ctx
    except Exception:
        pass
    return ctx


def permits(cls, user_id, subject):
    role = cls.get('teaching', {}).get(user_id, {})
    return user_id in cls.get('teacher_ids', []) and (
        role.get('homeroom') is True or covers_subject(role.get('subjects', []), subject))


def class_scope(db, user_id, subject_id, *, ctx: PermissionContext | None = None):
    subj_cache = getattr(db, '_visibility_subject_names', None)
    if subj_cache is not None and subject_id in subj_cache:
        subject_name = subj_cache[subject_id]
    else:
        subject = get(db, subject_id, 'subjects') or {}
        subject_name = subject.get('name', '').strip()
        try:
            if subj_cache is None:
                subj_cache = {}
                setattr(db, '_visibility_subject_names', subj_cache)
            subj_cache[subject_id] = subject_name
        except Exception:
            pass
    ctx = ctx or resolve_teacher_permissions(db, user_id)
    return ctx.allowed_classes(subject_name)


def has_any_result_scope(db, user_id, ctx: PermissionContext | None = None) -> bool:
    ctx = ctx or resolve_teacher_permissions(db, user_id)
    return bool(ctx.taught_class_ids or ctx.covered_class_ids())


def has_all_subjects_for_class(db, user_id, class_id, *, ctx: PermissionContext | None = None) -> bool:
    ctx = ctx or resolve_teacher_permissions(db, user_id)
    return ctx.all_subjects_for_class(class_id)


def _has_active_snapshot(group: dict) -> bool:
    return bool(group.get('frozen')) and bool(group.get('result_snapshot_id'))


class _VisibilitySnapshot:
    """Load compact reference data once per visibility lookup to avoid O(G*C*S) SQL joins."""

    def __init__(self, db, *, all_groups=None, subjects_map=None):
        self.db = db
        self.has_uncommitted = bool(getattr(db, '_touched_domains', None))
        self.all_groups = list(all_groups) if all_groups is not None else objects(db, 'groups')
        self.groups_by_id = {g['id']: g for g in self.all_groups}
        all_classes = objects(db, 'classes')
        self.class_map = {c['id']: c for c in all_classes}
        self.all_rosters = objects(db, 'rosters')
        self.rosters_by_id = {r['id']: r for r in self.all_rosters}
        self.student_class_all: dict[str, str | None] = {}
        self.live_student_class: dict[str, str | None] = {}
        self.nonempty_class_ids: set[str] = set()
        for sid, deleted, cid in db.execute(
            "SELECT id, deleted, json_extract(body,'$.class_id') FROM objects WHERE kind='students'"
        ):
            self.student_class_all[sid] = cid
            if not deleted:
                self.live_student_class[sid] = cid
                if cid is not None:
                    self.nonempty_class_ids.add(cid)

        def _load_submissions_meta():
            return [
                [row[0], row[1], row[2]]
                for row in db.execute(
                    "SELECT j->>'group_id', j->>'student_id', j#>>'{student_snapshot,class_id}' "
                    "FROM (SELECT body::jsonb AS j FROM objects WHERE kind='submissions' AND deleted=0) s"
                )
            ]

        self.submissions_meta = cached_json(
            'visibility-submissions-meta-v1',
            'all',
            ('submissions',),
            300,
            _load_submissions_meta,
            skip=self.has_uncommitted,
        )
        self._snapshot_metas: dict[str, dict | None] = {}
        self._students_full: dict[str, dict] | None = None
        self._subjects_map: dict[str, str] | None = subjects_map
        self._submissions_by_group: dict[str, set[str]] | None = None

    def snapshot_meta(self, snapshot_id: str) -> dict | None:
        if snapshot_id not in self._snapshot_metas:
            def _load_meta():
                snap = get(self.db, snapshot_id, 'result-snapshots')
                if not snap:
                    return None
                rows = snap.get('rows') or []
                class_ids = sorted({row.get('class_id') for row in rows if isinstance(row, dict) and row.get('class_id')})
                student_ids = sorted({row.get('student_id') for row in rows if isinstance(row, dict) and row.get('student_id')})
                return {'group_id': snap.get('group_id'), 'class_ids': class_ids, 'student_ids': student_ids}

            meta = cached_json(
                'visibility-snapshot-meta-v1',
                str(snapshot_id),
                ('result-snapshots',),
                3600,
                _load_meta,
                skip=self.has_uncommitted,
            )
            if meta is not None:
                self._snapshot_metas[snapshot_id] = {
                    'group_id': meta.get('group_id'),
                    'class_ids': frozenset(meta.get('class_ids') or ()),
                    'student_ids': frozenset(meta.get('student_ids') or ()),
                }
            else:
                self._snapshot_metas[snapshot_id] = None
        return self._snapshot_metas[snapshot_id]

    def students_full(self) -> dict[str, dict]:
        if self._students_full is None:
            self._students_full = {s['id']: s for s in objects(self.db, 'students')}
        return self._students_full

    def subjects_map(self) -> dict[str, str]:
        if self._subjects_map is None:
            self._subjects_map = {s['id']: s.get('name', '').strip() for s in objects(self.db, 'subjects')}
        return self._subjects_map

    def submissions_by_group(self) -> dict[str, set[str]]:
        if self._submissions_by_group is None:
            grouped: dict[str, set[str]] = {}
            for gid, sid, _ in self.submissions_meta:
                if gid and sid:
                    grouped.setdefault(gid, set()).add(sid)
            self._submissions_by_group = grouped
        return self._submissions_by_group


def _get_visibility_snapshot(db, *, all_groups=None, subjects_map=None) -> _VisibilitySnapshot:
    existing = getattr(db, '_visibility_snapshot', None)
    if existing is not None:
        if subjects_map is not None and existing._subjects_map is None:
            existing._subjects_map = subjects_map
        return existing
    snap = _VisibilitySnapshot(db, all_groups=all_groups, subjects_map=subjects_map)
    try:
        setattr(db, '_visibility_snapshot', snap)
    except Exception:
        pass
    return snap


def _groups_for_classes(data: _VisibilitySnapshot, classes) -> set[str]:
    class_set = set(classes)
    if not class_set:
        return set()
    matched: set[str] = set()

    # 1. Scanned submissions for groups without an active published snapshot.
    for gid, sid, snap_cid in data.submissions_meta:
        if not gid or gid in matched:
            continue
        group = data.groups_by_id.get(gid)
        if not group or _has_active_snapshot(group):
            continue
        stu_cid = data.student_class_all.get(sid) if sid is not None else None
        if group.get('frozen'):
            cid = snap_cid if snap_cid is not None else stu_cid
        elif group.get('grade_id') is not None:
            cid = stu_cid if stu_cid is not None else snap_cid
        else:
            cid = snap_cid if snap_cid is not None else stu_cid
        if cid in class_set:
            matched.add(gid)

    # 2. Active published snapshots determine administrative class access exclusively.
    for group in data.all_groups:
        gid = group['id']
        if gid in matched or not _has_active_snapshot(group):
            continue
        meta = data.snapshot_meta(group['result_snapshot_id'])
        if meta and meta.get('group_id') == gid and not meta['class_ids'].isdisjoint(class_set):
            matched.add(gid)

    # 3. Embedded roster student records.
    for roster in data.all_rosters:
        gid = roster.get('group_id')
        if not gid or gid in matched:
            continue
        group = data.groups_by_id.get(gid)
        if not group or _has_active_snapshot(group):
            continue
        if any(isinstance(st, dict) and st.get('class_id') in class_set for st in (roster.get('students') or [])):
            matched.add(gid)

    # 4. Dynamic grade-mode and selected-roster membership for live students in visible classes.
    live_students_in_classes = {
        sid for sid, cid in data.live_student_class.items()
        if cid in class_set and cid in data.class_map
    }
    nonempty_grades_in_classes = {
        data.class_map[cid].get('grade_id')
        for cid in class_set
        if cid in data.class_map and cid in data.nonempty_class_ids and data.class_map[cid].get('grade_id') is not None
    }
    for group in data.all_groups:
        gid = group['id']
        if gid in matched or _has_active_snapshot(group):
            continue
        roster_mode = group.get('roster_mode')
        mode = roster_mode if roster_mode is not None else 'grade'
        if mode != 'selected':
            g_grade = group.get('grade_id')
            if g_grade is not None and g_grade in nonempty_grades_in_classes:
                matched.add(gid)
        else:
            roster = data.rosters_by_id.get(group.get('roster_id'))
            student_ids = roster.get('student_ids') if roster else None
            if student_ids and not live_students_in_classes.isdisjoint(student_ids):
                matched.add(gid)

    # 5. Teaching-class memberships (resolved lazily only when teaching classes are in scope).
    teaching = {cid for cid in class_set if data.class_map.get(cid, {}).get('class_type') == 'teaching'}
    if teaching:
        from .class_memberships import memberships
        from .school import group_grade_ids
        students = data.students_full()
        subjects = data.subjects_map()
        subs_by_group = data.submissions_by_group()
        grade_classes_cache: dict[frozenset, set[str]] = {}
        for group in data.all_groups:
            gid = group['id']
            if gid in matched:
                continue
            subject = subjects.get(group.get('subject_id'), '')
            target = {cid for cid in teaching if matches_teaching_class(data.class_map[cid], subject)}
            if not target:
                continue
            if _has_active_snapshot(group):
                meta = data.snapshot_meta(group['result_snapshot_id']) or {}
                sids = set(meta.get('student_ids') or ())
            else:
                mode = group.get('roster_mode') or ('grade' if group.get('grade_id') else None)
                roster = data.rosters_by_id.get(group.get('roster_id'))
                if mode not in ('open', 'grade', 'selected'):
                    sids = {
                        s.get('id') for s in (roster.get('students') or [])
                        if isinstance(s, dict) and s.get('id')
                    } if roster else set()
                else:
                    roster = roster or {}
                    if mode == 'grade':
                        allowed_grades = frozenset(group_grade_ids(group)) or frozenset({None})
                        if allowed_grades not in grade_classes_cache:
                            grade_classes_cache[allowed_grades] = {
                                cid for cid, cls in data.class_map.items() if cls.get('grade_id') in allowed_grades
                            }
                        g_classes = grade_classes_cache[allowed_grades]
                        raw_ids = {sid for sid, st in students.items() if st.get('class_id') in g_classes}
                        raw_ids.update(roster.get('supplemental_ids') or [])
                    else:
                        raw_ids = set(roster.get('student_ids') or [])
                        if roster.get('class_ids'):
                            raw_ids.update(
                                s.get('id') for s in (roster.get('students') or [])
                                if isinstance(s, dict) and s.get('id')
                            )
                    if mode in ('open', 'grade'):
                        raw_ids.update(subs_by_group.get(gid, ()))
                    sids = raw_ids & students.keys()
                sids.update(subs_by_group.get(gid, ()))
            if any(target.intersection(c['id'] for c in memberships(students.get(sid, {}), data.class_map, subject)) for sid in sids):
                matched.add(gid)
    return matched


def groups_for_classes(db, classes):
    if not classes:
        return set()
    sorted_classes = tuple(sorted(set(classes)))
    skip = bool(getattr(db, '_touched_domains', None))
    return set(cached_json(
        'visibility-groups-for-classes-v1',
        json.dumps(sorted_classes, ensure_ascii=False),
        _RESULT_GROUP_DOMAINS,
        300,
        lambda: sorted(_groups_for_classes(_get_visibility_snapshot(db), sorted_classes)),
        skip=skip,
    ))


def result_groups(db, user_id, ctx: PermissionContext | None = None):
    def _compute():
        resolved = ctx or resolve_teacher_permissions(db, user_id)
        subjects_map = {s['id']: s['name'].strip() for s in objects(db, 'subjects')}
        all_groups = objects(db, 'groups')
        data = _get_visibility_snapshot(db, all_groups=all_groups, subjects_map=subjects_map)
        visible = set()
        by_classes: dict[tuple[str, ...], set[str]] = {}
        by_subject: dict[str, tuple[str, ...]] = {}
        for group in all_groups:
            gid = group['id']
            subject = subjects_map.get(group.get('subject_id'), '')
            if subject not in by_subject:
                by_subject[subject] = tuple(sorted(resolved.allowed_classes(subject)))
            classes = by_subject[subject]
            if classes not in by_classes:
                by_classes[classes] = _groups_for_classes(data, classes)
            if gid in by_classes[classes]:
                visible.add(gid)
        return sorted(visible)

    skip = ctx is not None or bool(getattr(db, '_touched_domains', None))
    return set(cached_json(
        'result-groups-v1',
        str(user_id),
        _RESULT_GROUP_DOMAINS,
        180,
        _compute,
        skip=skip,
        min_fresh_seconds=5,
    ))
