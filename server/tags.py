"""Unified tagging system: built-in grade/elective/role tags, school tags, and custom/permission tags."""
import hashlib
import json
import re
from fastapi import APIRouter, Depends, HTTPException
from .db import connect, find, get, objects, put
from .dependencies import admin, require, user

router = APIRouter(prefix='/api/v1')

DEFAULT_CUSTOM_TAGS = [
    ('直卓', 'purple'),
    ('卓越', 'blue'),
    ('重点', 'geekblue'),
    ('实验', 'cyan'),
    ('普通', 'default'),
]

GRADE_DEFAULT_COLORS = {
    '高一': 'blue',
    '高二': 'green',
    '高三': 'purple',
}

BUILTIN_ROLE_TAGS = {
    'role:homeroom': (
        '班主任',
        'gold',
        '系统内置教师职务标签，担任班主任的教师自动拥有此标签',
    ),
    'role:subject_leader': (
        '学科组长',
        'cyan',
        '系统内置权限标签，默认按任教科目及年级生效，也可手动指定负责年级、科目与学校或开放全科（含未发布成绩）',
    ),
    'role:grade_leader': (
        '年级段长',
        'volcano',
        '系统内置权限标签，默认按任教科目及年级生效，也可手动指定负责年级、科目与学校或开放全科（含未发布成绩）',
    ),
}
RESERVED_TAG_NAMES = {meta[0] for meta in BUILTIN_ROLE_TAGS.values()}

PRESET_COLORS = {
    'default', 'blue', 'green', 'purple', 'cyan', 'geekblue', 'magenta',
    'red', 'volcano', 'orange', 'gold', 'lime', 'processing', 'success', 'warning', 'error',
}


def clean_color(raw, default='blue'):
    if raw is None or str(raw).strip() == '':
        return default
    text = str(raw).strip()
    if text in PRESET_COLORS or re.fullmatch(r'#[0-9a-fA-F]{6}', text):
        return text
    raise HTTPException(422, '标签颜色无效，请选择预设颜色或十六进制颜色码')


def clean_tag_name(raw):
    text = str(raw or '').strip()
    if not 1 <= len(text) <= 30:
        raise HTTPException(422, '标签名称需 1 至 30 字')
    return text


def _clean_str_list(raw, limit=100, max_len=60):
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise HTTPException(422, '配置项列表格式无效')
    out = []
    for item in raw:
        text = str(item or '').strip()
        if not text:
            continue
        if len(text) > max_len:
            raise HTTPException(422, f'配置项名称不能超过 {max_len} 字')
        if text not in out:
            out.append(text)
    if len(out) > limit:
        raise HTTPException(422, f'配置项数量不能超过 {limit} 项')
    return out


def permission_rules(permissions):
    """Read both single-scope tags and the new list of independent scopes."""
    if not isinstance(permissions, dict) or permissions.get('enabled') is not True:
        return []
    return permissions.get('rules', [permissions])


def clean_permissions(db, raw) -> dict:
    if raw is None or raw == {} or (isinstance(raw, dict) and raw.get('enabled') is False):
        return {'enabled': False}
    if not isinstance(raw, dict) or raw.get('enabled') is not True:
        raise HTTPException(422, '请确认是否启用成绩查看权限')
    rules = permission_rules(raw)
    if not isinstance(rules, list) or not 1 <= len(rules) <= 30:
        raise HTTPException(422, '每个权限标签需要 1 至 30 条授权规则')
    valid_grades = {g['id'] for g in objects(db, 'grades')}
    valid_classes = {c['id'] for c in objects(db, 'classes')}
    valid_schools = {t['name'] for t in objects(db, 'tags') if t.get('category') == 'school'}
    cleaned = []
    for index, rule in enumerate(rules, start=1):
        if not isinstance(rule, dict) or ('rules' in raw and not {
            'school_mode', 'grade_mode', 'class_mode', 'subject_mode'
        }.issubset(rule)):
            raise HTTPException(422, f'第 {index} 条规则需明确学校、年级、班级和学科范围')
        try:
            scope = _clean_permission_rule(rule, valid_grades, valid_classes, valid_schools)
        except HTTPException as exc:
            raise HTTPException(exc.status_code, f'第 {index} 条规则：{exc.detail}') from exc
        if scope not in cleaned:
            cleaned.append(scope)
    if 'rules' not in raw:
        return {'enabled': True, **cleaned[0]}
    return {'enabled': True, 'rules': cleaned}


def _clean_permission_rule(raw, valid_grades, valid_classes, valid_schools):
    school_mode = raw.get('school_mode', 'teacher')
    grade_mode = raw.get('grade_mode', 'teacher')
    class_mode = raw.get('class_mode', 'all')
    subject_mode = raw.get('subject_mode', 'all')
    if school_mode not in ('teacher', 'all', 'selected'):
        raise HTTPException(422, '学校范围设置无效')
    if grade_mode not in ('teacher', 'all', 'selected'):
        raise HTTPException(422, '年级范围设置无效')
    if class_mode not in ('all', 'tags', 'selected', 'taught'):
        raise HTTPException(422, '班级范围设置无效')
    if subject_mode not in ('all', 'teacher', 'selected'):
        raise HTTPException(422, '学科范围设置无效')

    school_tags = _clean_str_list(raw.get('school_tags'), limit=50, max_len=30) if school_mode == 'selected' else []
    if school_mode == 'selected' and (not school_tags or not set(school_tags) <= valid_schools):
        raise HTTPException(422, '请选择有效的学校标签')

    grade_ids = _clean_str_list(raw.get('grade_ids'), limit=50, max_len=80) if grade_mode == 'selected' else []
    if grade_mode == 'selected':
        if not grade_ids or any(gid not in valid_grades for gid in grade_ids):
            raise HTTPException(422, '请选择有效的授权年级')

    class_tags = _clean_str_list(raw.get('class_tags'), limit=50, max_len=30) if class_mode == 'tags' else []
    if class_mode == 'tags' and not class_tags:
        raise HTTPException(422, '按班级标签授权时请选择至少一个标签')

    class_ids = _clean_str_list(raw.get('class_ids'), limit=300, max_len=80) if class_mode == 'selected' else []
    if class_mode == 'selected':
        if not class_ids or any(cid not in valid_classes for cid in class_ids):
            raise HTTPException(422, '请选择有效的授权班级')

    subjects = _clean_str_list(raw.get('subjects'), limit=100, max_len=40) if subject_mode == 'selected' else []
    if subject_mode == 'selected' and not subjects:
        raise HTTPException(422, '按指定学科授权时请选择至少一个学科')

    return {
        'school_mode': school_mode,
        'school_tags': school_tags,
        'grade_mode': grade_mode,
        'grade_ids': grade_ids,
        'class_mode': class_mode,
        'class_tags': class_tags,
        'class_ids': class_ids,
        'subject_mode': subject_mode,
        'subjects': subjects,
    }


def summarize_permissions(db, perms: dict | None, grades_map=None, classes_map=None) -> str:
    if not perms or not perms.get('enabled'):
        return ''
    if grades_map is None:
        grades_map = {g['id']: g['name'] for g in objects(db, 'grades')}
    if classes_map is None:
        classes_map = {c['id']: c['name'] for c in objects(db, 'classes')}
    return ' ｜ '.join(summarize_scope(rule, grades_map, classes_map) for rule in permission_rules(perms))


def summarize_scope(perms, grades_map, classes_map):
    parts = []
    sm = perms.get('school_mode', 'teacher')
    if sm == 'all':
        parts.append('全部学校')
    elif sm == 'selected':
        parts.append('学校：' + '、'.join(perms.get('school_tags') or []))
    else:
        parts.append('跟随所属学校')

    gm = perms.get('grade_mode', 'teacher')
    if gm == 'all':
        parts.append('全部年级')
    elif gm == 'selected':
        names = [grades_map.get(gid, gid) for gid in (perms.get('grade_ids') or [])]
        parts.append('年级：' + '、'.join(names))
    else:
        parts.append('跟随任教年级')

    cm = perms.get('class_mode', 'all')
    if cm == 'tags':
        parts.append('班级标签：' + '、'.join(perms.get('class_tags') or []))
    elif cm == 'selected':
        names = [classes_map.get(cid, cid) for cid in (perms.get('class_ids') or [])]
        parts.append('指定班级（' + str(len(names)) + ' 个）')
    elif cm == 'taught':
        parts.append('仅本人任教班级')
    else:
        parts.append('全部班级')

    subm = perms.get('subject_mode', 'all')
    if subm == 'teacher':
        parts.append('跟随任课科目')
    elif subm == 'selected':
        parts.append('学科：' + '、'.join(perms.get('subjects') or []))
    else:
        parts.append('全部学科')

    return ' · '.join(parts)


def entity_tag_names(db):
    return {
        name.strip() for kind in ('classes', 'students') for entity in objects(db,kind)
        for name in (entity.get('tags') or [])
        if isinstance(name,str) and name.strip() and name.strip() not in RESERVED_TAG_NAMES
    }


def ensure_synced_custom_tags(db, actor=None):
    existing = {t['name']: t for t in objects(db, 'tags')}
    needed_names = entity_tag_names(db)
    defaults_map = dict(DEFAULT_CUSTOM_TAGS)
    for name in sorted(needed_names):
        if name not in existing:
            tag = put(db, 'tags', {
                'name': name,
                'category': 'custom',
                'color': defaults_map.get(name, 'blue'),
                'description': '',
                'student_ids': [],
                'permissions': {'enabled': False},
            }, actor)
            existing[name] = tag
    return existing


def _meta_map(db):
    return {m.get('ref_key'): m for m in objects(db, 'tag-meta') if m.get('ref_key')}


def _set_meta(db, ref_key, color, actor):
    existing = next((m for m in objects(db, 'tag-meta') if m.get('ref_key') == ref_key), None)
    body = {**(existing or {}), 'ref_key': ref_key, 'color': color}
    return put(db, 'tag-meta', body, actor)


def _sync_tag_teachers(db, tag_name: str, is_school: bool, target_uids: list[str], current: dict):
    """Synchronize which users hold a role/school/custom tag in teacher-profiles."""
    user_rows = {
        r['id']: dict(r)
        for r in db.execute('SELECT id, username, name, role FROM users')
    }
    target_set = set()
    for uid in target_uids:
        if uid not in user_rows:
            raise HTTPException(422, f'教师账号不存在：{uid}')
        target_set.add(uid)

    profiles = {p['id']: p for p in objects(db, 'teacher-profiles')}
    for uid, urow in user_rows.items():
        profile = dict(profiles.get(uid) or {'id': uid, 'subjects': [], 'grade_ids': [], 'tags': [], 'school_tags': []})
        tags_list = list(profile.get('tags') or [])
        schools_list = list(profile.get('school_tags') or [])
        had = tag_name in tags_list or (is_school and tag_name in schools_list)
        should = uid in target_set
        if had == should:
            continue
        if is_school:
            if should:
                if tag_name not in schools_list:
                    schools_list.append(tag_name)
                tags_list = [t for t in tags_list if t != tag_name]
            else:
                schools_list = [t for t in schools_list if t != tag_name]
                tags_list = [t for t in tags_list if t != tag_name]
        else:
            if should:
                if tag_name not in tags_list:
                    tags_list.append(tag_name)
            else:
                tags_list = [t for t in tags_list if t != tag_name]
                scope_key = {'学科组长': 'subject_leader', '年级段长': 'grade_leader'}.get(tag_name)
                if scope_key:
                    (profile.get('permission_scopes') or {}).pop(scope_key, None)
        if len(tags_list) > 20 or len(schools_list) > 20:
            raise HTTPException(422, f"{urow['name']} 的教师标签或学校标签超过 20 个，请先调整")
        profile['tags'] = tags_list
        profile['school_tags'] = schools_list
        put(db, 'teacher-profiles', profile, current['id'])


def build_tag_catalog(db, sync_missing: bool = True):
    """Return unified list of built-in (grade, elective, role), school, and custom/permission tags."""
    if sync_missing:
        ensure_synced_custom_tags(db)
    meta = _meta_map(db)
    grades = [g for g in objects(db, 'grades') if not g.get('archived')]
    classes = objects(db, 'classes')
    students = objects(db, 'students')
    electives = objects(db, 'electives')
    subject_tags = objects(db, 'subject-tags')
    profiles = objects(db, 'teacher-profiles')
    all_tags = [t for t in objects(db, 'tags') if t.get('category', 'custom') in ('custom', 'school')]

    grades_map = {g['id']: g['name'] for g in grades}
    classes_map = {c['id']: c['name'] for c in classes}
    class_by_id = {c['id']: c for c in classes}
    students_by_class = {}
    students_by_grade = {}
    for s in students:
        cid = s.get('class_id')
        students_by_class.setdefault(cid, []).append(s['id'])
        cls = class_by_id.get(cid)
        if cls and cls.get('grade_id'):
            students_by_grade.setdefault(cls['grade_id'], []).append(s['id'])

    teachers_by_tag = {}
    for p in profiles:
        pid = p.get('id')
        if not pid:
            continue
        for tname in set(p.get('tags') or []) | set(p.get('school_tags') or []):
            teachers_by_tag.setdefault(tname, set()).add(pid)

    result = []

    # 1. Built-in grade tags
    for g in grades:
        ref_key = f"grade:{g['id']}"
        color = meta.get(ref_key, {}).get('color') or GRADE_DEFAULT_COLORS.get(g['name'], 'blue')
        g_classes = [c['id'] for c in classes if c.get('grade_id') == g['id']]
        g_students = students_by_grade.get(g['id'], [])
        result.append({
            'id': ref_key,
            'ref_id': g['id'],
            'name': g['name'],
            'category': 'grade',
            'builtin': True,
            'color': color,
            'description': '系统内置年级标签，修改名称将同步更新年级',
            'class_ids': g_classes,
            'student_ids': g_students,
            'teacher_ids': [],
            'class_count': len(g_classes),
            'student_count': len(g_students),
            'teacher_count': 0,
        })

    # 2. Built-in elective/subject tags
    subject_students = {}
    for el in electives:
        subj = str(el.get('subject') or '').strip()
        if not subj:
            continue
        bucket = subject_students.setdefault(subj, set())
        if el.get('kind_of_subject') == 'required':
            bucket.update(students_by_grade.get(el.get('grade_id'), []))
        else:
            bucket.update(el.get('student_ids') or [])

    seen_subjects = set()
    for st in sorted(subject_tags, key=lambda x: x.get('name', '')):
        sname = str(st.get('name') or '').strip()
        if not sname or sname in seen_subjects:
            continue
        seen_subjects.add(sname)
        ref_key = f"elective:{st['id']}"
        color = meta.get(ref_key, {}).get('color') or 'geekblue'
        sids = sorted(subject_students.get(sname, set()))
        result.append({
            'id': ref_key,
            'ref_id': st['id'],
            'name': sname,
            'category': 'elective',
            'builtin': True,
            'color': color,
            'description': '系统内置选科/科目标签',
            'class_ids': [],
            'student_ids': sids,
            'teacher_ids': [],
            'class_count': 0,
            'student_count': len(sids),
            'teacher_count': 0,
        })

    # 3. Built-in role & permission tags
    homeroom_class_ids = []
    homeroom_teacher_ids = set()
    for c in classes:
        teaching = c.get('teaching') or {}
        hr_uids = [uid for uid, info in teaching.items() if isinstance(info, dict) and info.get('homeroom') is True]
        if hr_uids:
            homeroom_class_ids.append(c['id'])
            homeroom_teacher_ids.update(hr_uids)

    for ref_key, (role_name, default_color, role_desc) in BUILTIN_ROLE_TAGS.items():
        if ref_key == 'role:homeroom':
            t_ids = sorted(homeroom_teacher_ids)
            c_ids = homeroom_class_ids
        else:
            t_ids = sorted(teachers_by_tag.get(role_name, set()))
            c_ids = []
        result.append({
            'id': ref_key,
            'ref_id': ref_key.split(':', 1)[1],
            'name': role_name,
            'category': 'role',
            'builtin': True,
            'color': meta.get(ref_key, {}).get('color') or default_color,
            'description': role_desc,
            'class_ids': c_ids,
            'student_ids': [],
            'teacher_ids': t_ids,
            'class_count': len(c_ids),
            'student_count': 0,
            'teacher_count': len(t_ids),
        })

    # 4. School tags and custom/permission tags
    for tag in all_tags:
        tname = tag['name']
        cat = tag.get('category', 'custom')
        cids = [c['id'] for c in classes if tname in (c.get('tags') or [])]
        direct_sids = set(tag.get('student_ids') or [])
        inherited_sids = set()
        for cid in cids:
            inherited_sids.update(students_by_class.get(cid, []))
        for s in students:
            if tname in (s.get('tags') or []):
                direct_sids.add(s['id'])
        all_sids = sorted(direct_sids | inherited_sids)
        t_ids = sorted(teachers_by_tag.get(tname, set()))
        perms = tag.get('permissions') if cat == 'custom' else None
        if not isinstance(perms, dict) or not perms.get('enabled'):
            perms = {'enabled': False}
        perm_summary = summarize_permissions(db, perms, grades_map, classes_map) if cat == 'custom' else ''
        result.append({
            'id': tag['id'],
            'ref_id': tag['id'],
            'name': tname,
            'category': cat,
            'builtin': False,
            'color': tag.get('color') or ('geekblue' if cat == 'school' else 'blue'),
            'description': tag.get('description') or '',
            'class_ids': cids,
            'student_ids': all_sids,
            'direct_student_ids': sorted(direct_sids),
            'teacher_ids': t_ids,
            'class_count': len(cids),
            'student_count': len(all_sids),
            'teacher_count': len(t_ids),
            'permissions': perms,
            'permission_summary': perm_summary,
        })

    for row in result:
        if row['category'] in ('custom', 'school', 'role'):
            # Include links stored on teacher profiles and classes as well as the tag definition.
            encoded = json.dumps(row, ensure_ascii=False, sort_keys=True).encode()
            row['revision'] = hashlib.sha256(encoded).hexdigest()
    return result


def student_tag_index(db, *, sync_missing: bool = True):
    """Build {student_id: [tag_label, ...]} and {tag_name: color} for fast lookup."""
    catalog = build_tag_catalog(db, sync_missing=sync_missing)
    by_student = {}
    colors = {}
    for tag in catalog:
        colors[tag['name']] = tag['color']
        for sid in tag['student_ids']:
            lst = by_student.setdefault(sid, [])
            if tag['name'] not in lst:
                lst.append(tag['name'])
    return catalog, by_student, colors


@router.get('/tags')
def list_tags(category: str | None = None, current=Depends(user)):
    cat = (category or '').strip() or None
    if cat != 'school' and current['role']!='admin':
        raise HTTPException(403, '需要管理权限')
    from .cache import cached_json, db_audit_epoch
    role_bucket = 'manager' if current['role']=='admin' else 'teacher'

    def _compute():
        with connect() as db:
            if cat == 'school' and role_bucket == 'teacher':
                return [
                    {
                        'id': t['id'],
                        'ref_id': t['id'],
                        'name': t['name'],
                        'category': 'school',
                        'color': t.get('color') or 'geekblue',
                    }
                    for t in objects(db, 'tags')
                    if t.get('category') == 'school' and t.get('name')
                ]
            existing_names = {t['name'] for t in objects(db, 'tags')}
            needed_names = entity_tag_names(db)
            if needed_names - existing_names:
                db.execute('BEGIN IMMEDIATE')
                ensure_synced_custom_tags(db, current['id'])
                db.commit()
            db.execute('BEGIN')
            catalog = build_tag_catalog(db, sync_missing=False)
            if cat:
                return [t for t in catalog if t.get('category') == cat]
            return catalog

    domains = ('tags', 'tag-meta', 'grades', 'classes', 'students', 'projects', 'users', 'teacher-profiles', 'electives', 'subject-tags')
    return cached_json('tags-list', f'{role_bucket}:{cat or "all"}', domains, 300, _compute)


@router.get('/tags/student-map')
def get_student_tag_map(current=Depends(admin)):
    from .cache import cached_json

    def _compute():
        with connect() as db:
            existing_names = {t['name'] for t in objects(db, 'tags')}
            if entity_tag_names(db) - existing_names:
                db.execute('BEGIN IMMEDIATE')
                ensure_synced_custom_tags(db, current['id'])
                db.commit()
            db.execute('BEGIN')
            catalog, by_student, colors = student_tag_index(db, sync_missing=False)
            return {
                'tags': [
                    {
                        k: t[k]
                        for k in ('id', 'name', 'category', 'builtin', 'color', 'class_count', 'student_count', 'teacher_count', 'permissions', 'permission_summary')
                        if k in t
                    }
                    for t in catalog
                ],
                'by_student': by_student,
                'colors': colors,
                'school_tags': [t['name'] for t in catalog if t['category'] == 'school'],
                'permission_tags': [
                    {
                        'id': t['id'],
                        'name': t['name'],
                        'color': t['color'],
                        'builtin': t['builtin'],
                        'permission_summary': t.get('permission_summary') or t.get('description') or '',
                    }
                    for t in catalog
                    if t['category'] == 'role' or (t['category'] == 'custom' and (t.get('permissions') or {}).get('enabled'))
                ],
            }

    domains = ('tags', 'tag-meta', 'grades', 'classes', 'students', 'projects', 'users', 'teacher-profiles', 'electives', 'subject-tags')
    return cached_json('tags-student-map-v1', 'all', domains, 180, _compute)


@router.post('/tags', status_code=201)
def create_tag(body: dict, current=Depends(admin)):
    name = clean_tag_name(body.get('name'))
    category = body.get('category', 'custom')
    if category not in ('custom', 'school'):
        raise HTTPException(422, '标签类别无效')
    color = clean_color(body.get('color'), 'geekblue' if category == 'school' else 'blue')
    description = str(body.get('description') or '').strip()[:200]
    class_ids = body.get('class_ids') or []
    student_ids = body.get('student_ids') or []
    teacher_ids = body.get('teacher_ids') or []
    if not isinstance(class_ids, list) or not isinstance(student_ids, list) or not isinstance(teacher_ids, list):
        raise HTTPException(422, '成员列表无效')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        ensure_synced_custom_tags(db, current['id'])
        if name in RESERVED_TAG_NAMES:
            raise HTTPException(409, f'「{name}」为系统内置标签')
        if any(t['name'] == name for t in objects(db, 'tags')):
            raise HTTPException(409, '已有同名标签')
        valid_sids = []
        for sid in dict.fromkeys(student_ids):
            require(db, sid, 'students')
            valid_sids.append(sid)
        perms = clean_permissions(db, body.get('permissions')) if category == 'custom' else {'enabled': False}
        tag = put(db, 'tags', {
            'name': name,
            'category': category,
            'color': color,
            'description': description,
            'student_ids': valid_sids,
            'permissions': perms,
        }, current['id'])
        if valid_sids:
            for sid in valid_sids:
                stu = require(db, sid, 'students')
                stags = list(stu.get('tags') or [])
                if name not in stags:
                    stags.append(name)
                    stu['tags'] = stags
                    put(db, 'students', stu, current['id'])
        for cid in dict.fromkeys(class_ids):
            cls = require(db, cid, 'classes')
            tags = list(cls.get('tags') or [])
            if name not in tags:
                tags.append(name)
                cls['tags'] = tags
                put(db, 'classes', cls, current['id'])
        if 'teacher_ids' in body:
            _sync_tag_teachers(db, name, category == 'school', list(dict.fromkeys(teacher_ids)), current)
        return tag


def _rename_tag_references(db, old_name: str, new_name: str, is_school: bool, actor: str):
    for cls in objects(db, 'classes'):
        ctags = cls.get('tags') or []
        if old_name in ctags:
            cls['tags'] = list(dict.fromkeys(new_name if x == old_name else x for x in ctags))
            put(db, 'classes', cls, actor)
    for stu in objects(db, 'students'):
        stags = stu.get('tags') or []
        if old_name in stags:
            stu['tags'] = list(dict.fromkeys(new_name if x == old_name else x for x in stags))
            put(db, 'students', stu, actor)
    for profile in objects(db, 'teacher-profiles'):
        changed = False
        ptags = profile.get('tags') or []
        if old_name in ptags:
            profile['tags'] = list(dict.fromkeys(new_name if x == old_name else x for x in ptags))
            changed = True
        stags = profile.get('school_tags') or []
        if old_name in stags:
            profile['school_tags'] = list(dict.fromkeys(new_name if x == old_name else x for x in stags))
            changed = True
        scopes = dict(profile.get('permission_scopes') or {})
        for key in ('subject_leader', 'grade_leader'):
            sc = scopes.get(key)
            if isinstance(sc, dict) and old_name in (sc.get('school_tags') or []):
                sc = dict(sc)
                sc['school_tags'] = list(dict.fromkeys(new_name if x == old_name else x for x in sc['school_tags']))
                scopes[key] = sc
                changed = True
        if changed:
            profile['permission_scopes'] = scopes
            put(db, 'teacher-profiles', profile, actor)
    if is_school:
        for proj in objects(db, 'projects'):
            pschools = proj.get('school_tags') or []
            if old_name in pschools:
                proj['school_tags'] = list(dict.fromkeys(new_name if x == old_name else x for x in pschools))
                put(db, 'projects', proj, actor)
    for other in objects(db, 'tags'):
        perms = other.get('permissions')
        if not isinstance(perms, dict) or not perms.get('enabled'):
            continue
        changed = False
        for rule in permission_rules(perms):
            for field in ('school_tags', 'class_tags'):
                vals = rule.get(field) or []
                if old_name in vals:
                    rule[field] = list(dict.fromkeys(new_name if x == old_name else x for x in vals))
                    changed = True
        if changed:
            other['permissions'] = perms
            put(db, 'tags', other, actor)


@router.put('/tags/{identifier}')
def update_tag(identifier: str, body: dict, current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        if 'previous_revision' in body:
            row = next((item for item in build_tag_catalog(db, sync_missing=False) if item['id'] == identifier), None)
            if not row or not row.get('revision') or row['revision'] != body['previous_revision']:
                raise HTTPException(409, '标签配置或关联成员已更新，请刷新后重新编辑')
        # Handle built-in grade tag edit (rename grade + color)
        if identifier.startswith('grade:'):
            gid = identifier.split(':', 1)[1]
            grade = require(db, gid, 'grades')
            if 'name' in body:
                new_name = clean_tag_name(body['name'])
                if any(g['id'] != gid and g['name'] == new_name for g in objects(db, 'grades')):
                    raise HTTPException(409, '已有同名年级')
                if new_name != grade['name']:
                    grade['name'] = new_name
                    put(db, 'grades', grade, current['id'])
                    for cls in find(db, 'classes', grade_id=gid):
                        cls['grade'] = new_name
                        put(db, 'classes', cls, current['id'])
            if 'color' in body:
                _set_meta(db, identifier, clean_color(body['color'], GRADE_DEFAULT_COLORS.get(grade['name'], 'blue')), current['id'])
            return {'id': identifier, 'name': grade['name'], 'color': body.get('color')}

        # Handle built-in elective/subject tag edit (rename subject tag + color)
        if identifier.startswith('elective:'):
            stid = identifier.split(':', 1)[1]
            st = require(db, stid, 'subject-tags')
            if 'name' in body:
                new_name = clean_tag_name(body['name'])
                if any(t['id'] != stid and t['name'] == new_name for t in objects(db, 'subject-tags')):
                    raise HTTPException(409, '已有同名科目')
                old_name = st['name']
                if new_name != old_name:
                    st['name'] = new_name
                    put(db, 'subject-tags', st, current['id'])
                    for el in find(db, 'electives', subject=old_name):
                        put(db, 'electives', {**el, 'subject': new_name}, current['id'])
                    for cls in objects(db, 'classes'):
                        teaching = cls.get('teaching', {})
                        changed = False
                        for rel in teaching.values():
                            if old_name in rel.get('subjects', []):
                                rel['subjects'] = [new_name if s == old_name else s for s in rel['subjects']]
                                changed = True
                        if changed:
                            put(db, 'classes', cls, current['id'])
            if 'color' in body:
                _set_meta(db, identifier, clean_color(body['color'], 'geekblue'), current['id'])
            return {'id': identifier, 'name': st['name'], 'color': body.get('color')}

        # Handle built-in role & permission tags
        if identifier in BUILTIN_ROLE_TAGS:
            role_name, default_color, _ = BUILTIN_ROLE_TAGS[identifier]
            color = clean_color(body.get('color'), default_color)
            if 'color' in body:
                _set_meta(db, identifier, color, current['id'])
            if identifier in ('role:subject_leader', 'role:grade_leader') and 'teacher_ids' in body:
                if not isinstance(body['teacher_ids'], list):
                    raise HTTPException(422, '教师列表无效')
                _sync_tag_teachers(db, role_name, False, list(dict.fromkeys(body['teacher_ids'])), current)
            return {'id': identifier, 'name': role_name, 'color': color}

        # Handle custom or school tag edit
        tag = require(db, identifier, 'tags')
        cat = tag.get('category', 'custom')
        old_name = tag['name']
        new_name = clean_tag_name(body['name']) if 'name' in body else old_name
        if new_name in RESERVED_TAG_NAMES:
            raise HTTPException(409, f'「{new_name}」为系统内置标签')
        if new_name != old_name and any(t['id'] != identifier and t['name'] == new_name for t in objects(db, 'tags')):
            raise HTTPException(409, '已有同名标签')
        tag['name'] = new_name
        if 'color' in body:
            tag['color'] = clean_color(body['color'], tag.get('color') or ('geekblue' if cat == 'school' else 'blue'))
        if 'description' in body:
            tag['description'] = str(body.get('description') or '').strip()[:200]
        if 'permissions' in body and cat == 'custom':
            tag['permissions'] = clean_permissions(db, body['permissions'])
        if 'student_ids' in body:
            if not isinstance(body['student_ids'], list):
                raise HTTPException(422, '学生列表无效')
            sids = []
            for sid in dict.fromkeys(body['student_ids']):
                require(db, sid, 'students')
                sids.append(sid)
            tag['student_ids'] = sids
        put(db, 'tags', tag, current['id'])

        if new_name != old_name:
            _rename_tag_references(db, old_name, new_name, cat == 'school', current['id'])

        if 'student_ids' in body:
            target_sids = set(tag.get('student_ids') or [])
            for stu in objects(db, 'students'):
                stags = list(stu.get('tags') or [])
                has_tag = new_name in stags
                should_have = stu['id'] in target_sids
                if should_have and not has_tag:
                    stags.append(new_name)
                    stu['tags'] = stags
                    put(db, 'students', stu, current['id'])
                elif not should_have and has_tag:
                    stu['tags'] = [x for x in stags if x != new_name]
                    put(db, 'students', stu, current['id'])

        if 'class_ids' in body:
            if not isinstance(body['class_ids'], list):
                raise HTTPException(422, '班级列表无效')
            target_cids = set(body['class_ids'])
            for cid in target_cids:
                require(db, cid, 'classes')
            for cls in objects(db, 'classes'):
                ctags = list(cls.get('tags') or [])
                has_tag = new_name in ctags
                should_have = cls['id'] in target_cids
                if should_have and not has_tag:
                    ctags.append(new_name)
                    cls['tags'] = ctags
                    put(db, 'classes', cls, current['id'])
                elif not should_have and has_tag:
                    cls['tags'] = [x for x in ctags if x != new_name]
                    put(db, 'classes', cls, current['id'])

        if 'teacher_ids' in body:
            if not isinstance(body['teacher_ids'], list):
                raise HTTPException(422, '教师列表无效')
            _sync_tag_teachers(db, new_name, cat == 'school', list(dict.fromkeys(body['teacher_ids'])), current)

        return tag


@router.post('/students/batch-tags')
def batch_student_tags(body: dict, current=Depends(admin)):
    student_ids = body.get('student_ids')
    mode = body.get('mode', 'add')
    if not isinstance(student_ids, list) or not student_ids or any(not isinstance(i, str) for i in student_ids):
        raise HTTPException(422, '请选择至少一名学生')
    if mode not in ('replace', 'add', 'remove', 'clear'):
        raise HTTPException(422, '标签更新方式无效')
    from .school import clean_class_tags
    tags = [] if mode == 'clear' else clean_class_tags(body.get('tags', []))
    if mode in ('add', 'remove') and not tags:
        raise HTTPException(422, '请选择标签')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        existing_custom = ensure_synced_custom_tags(db, current['id'])
        if mode in ('replace', 'add'):
            for tname in tags:
                if tname not in existing_custom and tname not in RESERVED_TAG_NAMES:
                    existing_custom[tname] = put(db, 'tags', {
                        'name': tname, 'category': 'custom', 'color': 'blue', 'description': '', 'student_ids': [],
                    }, current['id'])
        target_sids = list(dict.fromkeys(student_ids))
        for sid in target_sids:
            stu = require(db, sid, 'students')
            cur = list(stu.get('tags') or [])
            if mode == 'clear':
                stu['tags'] = []
            elif mode == 'replace':
                stu['tags'] = list(tags)
            elif mode == 'add':
                stu['tags'] = clean_class_tags([*cur, *tags])
            else:
                stu['tags'] = [t for t in cur if t not in tags]
            put(db, 'students', stu, current['id'])
        for tname, tag_obj in existing_custom.items():
            cur_sids = set(tag_obj.get('student_ids') or [])
            changed = False
            for sid in target_sids:
                if mode == 'clear' or (mode == 'replace' and tname not in tags) or (mode == 'remove' and tname in tags):
                    if sid in cur_sids:
                        cur_sids.discard(sid)
                        changed = True
                elif (mode in ('add', 'replace') and tname in tags):
                    if sid not in cur_sids:
                        cur_sids.add(sid)
                        changed = True
            if changed:
                tag_obj['student_ids'] = sorted(cur_sids)
                put(db, 'tags', tag_obj, current['id'])
        return {'updated': len(target_sids), 'tags': tags}
