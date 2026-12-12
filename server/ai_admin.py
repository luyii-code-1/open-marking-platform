"""AI-friendly administration endpoints: discovery, school snapshot, and batch configuration."""
import re
import secrets
from uuid import uuid4
from fastapi import APIRouter, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, model_validator

from .db import connect, objects, put
from .dependencies import is_manager, password_hash, set_request_actor
from .home_ai import PrivateAssistantRoute
from .oauth_access import read_access
from .school import class_name_key, classes_at_school, clean_class_tags, entity_school_tags, school_tag_names
from .teaching import TeacherClassAssignment, TeacherProfileConfig, default_class_subjects, save_teacher_profile

router = APIRouter(prefix='/api/v1/ai', tags=['ai-admin'], route_class=PrivateAssistantRoute)
_SCOPE = ('school:administration',)
_PRIVATE = {'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'}


def _current(db, request, authorization):
    _, person = read_access(db, authorization, _SCOPE)
    if not is_manager(person):
        raise HTTPException(403, '需要校务管理权限', headers=_PRIVATE)
    set_request_actor(request, person)
    return person


def _json(body):
    return JSONResponse(body, headers=_PRIVATE)


def _norm(text: str) -> str:
    return re.sub(r'\s+', '', str(text or '')).strip()


class ClassReference(BaseModel):
    class_id: str = Field(default='', max_length=60)
    grade: str = Field(default='', max_length=60)
    class_name: str = Field(default='', max_length=60)
    school_tag: str = Field(default='', max_length=40)

    @model_validator(mode='after')
    def check_reference(self):
        if not self.class_id.strip() and not (self.grade.strip() and self.class_name.strip()):
            raise ValueError('请提供班级编号，或同时填写年级与班级')
        return self


def _resolve_teacher(users: list[dict], ref: str) -> dict | None:
    key = _norm(ref)
    if not key:
        return None
    for u in users:
        if u['id'] == ref or u['username'] == ref or _norm(u['username']) == key:
            return u
    matches = [u for u in users if _norm(u['name']) == key]
    return matches[0] if len(matches) == 1 else None


def _resolve_class(classes, grade_map, ref: ClassReference, school_names):
    if ref.class_id.strip():
        matches = [cls for cls in classes if cls['id'] == ref.class_id.strip()]
    else:
        grade = _norm(ref.grade)
        name = class_name_key(ref.class_name)
        matches = [cls for cls in classes if class_name_key(cls['name']) == name and (
            cls.get('grade_id') == grade or _norm(grade_map.get(cls.get('grade_id'), cls.get('grade'))) == grade)]
    matches = classes_at_school(matches, ref.school_tag.strip(), school_names)
    if len(matches) > 1:
        raise HTTPException(409, '班级匹配不唯一，请提供班级编号或学校标签', headers=_PRIVATE)
    return matches[0] if matches else None


@router.get('/capabilities')
def ai_capabilities(request: Request, authorization: str | None = Header(default=None)):
    """Machine-readable discovery manifest for AI-assisted administration."""
    with connect() as db:
        db.execute('BEGIN')
        _current(db, request, authorization)
    return _json({
        'version': '2.0',
        'scope': _SCOPE[0],
        'operations': [
            {
                'method': 'GET',
                'path': '/api/v1/ai/school-snapshot',
                'summary': '获取年级、班级、学科标签、教师任教/班主任完整快照及缺失项诊断',
            },
            {
                'method': 'POST',
                'path': '/api/v1/ai/homerooms/batch',
                'summary': '按班级编号批量设置班主任，也可按年级、班名和学校标签选择班级',
                'body': {
                    'dry_run': False,
                    'replace_existing': True,
                    'items': [{'class_id': '班级编号', 'teacher': 'teacher-account'}],
                },
            },
            {
                'method': 'POST',
                'path': '/api/v1/ai/teachers/batch-configure',
                'summary': '按教师姓名或账号批量配置任教信息。可预览、合并或创建待设置密码的教师账号。',
                'body': {
                    'dry_run': False,
                    'merge': True,
                    'create_missing': False,
                    'items': [
                        {
                            'teacher': 'teacher-account',
                            'subjects': ['数学'],
                            'grades': ['高一'],
                            'tags': ['2+4'],
                            'classes': [{'class_id': '班级编号', 'subjects': ['数学'], 'homeroom': False}],
                        }
                    ],
                },
            },
            {
                'method': 'POST',
                'path': '/api/v1/ai/classes/batch-tags',
                'summary': '按班级编号批量设置、追加或清空标签',
                'body': {
                    'dry_run': False,
                    'items': [{'class_id': '班级编号', 'tags': ['直卓'], 'mode': 'replace'}],
                },
            },
        ],
    })


@router.get('/school-snapshot')
def school_snapshot(request: Request, authorization: str | None = Header(default=None)):
    """Return full structured school roster & teaching metadata with gap diagnostics."""
    with connect() as db:
        db.execute('BEGIN')
        _current(db, request, authorization)
        users = [dict(r) for r in db.execute('SELECT id, username, name, role FROM users ORDER BY role, username')]
        grades = objects(db, 'grades')
        classes = objects(db, 'classes')
        school_names = school_tag_names(db)
        subject_tags = [t['name'] for t in objects(db, 'subject-tags') if t.get('name')]
        profiles = {p['id']: p for p in objects(db, 'teacher-profiles')}

    grade_map = {g['id']: g['name'] for g in grades}
    user_map = {u['id']: u for u in users}

    teacher_classes: dict[str, list[dict]] = {u['id']: [] for u in users}
    class_views = []
    classes_without_homeroom = []

    for cls in classes:
        gname = grade_map.get(cls.get('grade_id'), cls.get('grade', ''))
        teaching = cls.get('teaching') or {}
        homeroom_teachers = []
        class_teachers = []
        for tid in sorted(set(cls.get('teacher_ids') or []) | set(teaching.keys())):
            info = teaching.get(tid) or {}
            u = user_map.get(tid)
            if not u:
                continue
            subs = list(info.get('subjects') or [])
            is_hr = bool(info.get('homeroom'))
            class_teachers.append({'id': tid, 'username': u['username'], 'name': u['name'], 'subjects': subs, 'homeroom': is_hr})
            if is_hr:
                homeroom_teachers.append({'id': tid, 'username': u['username'], 'name': u['name']})
            teacher_classes.setdefault(tid, []).append({
                'class_id': cls['id'],
                'grade_id': cls.get('grade_id'),
                'grade': gname,
                'class_name': cls['name'],
                'subjects': subs,
                'homeroom': is_hr,
            })
        view = {
            'id': cls['id'],
            'grade_id': cls.get('grade_id'),
            'grade': gname,
            'name': cls['name'],
            'tags': cls.get('tags') or [],
            'school_tags': entity_school_tags(cls.get('tags'), school_names),
            'homeroom_teachers': homeroom_teachers,
            'teachers': class_teachers,
        }
        class_views.append(view)
        if not homeroom_teachers:
            classes_without_homeroom.append({'class_id': cls['id'], 'grade': gname, 'class_name': cls['name']})

    teacher_views = []
    teachers_without_subjects = []
    teachers_without_classes = []

    for u in users:
        if u['role'] != 'teacher':
            continue
        prof = profiles.get(u['id']) or {}
        rels = teacher_classes.get(u['id']) or []
        subs = sorted({*prof.get('subjects', []), *(s for r in rels for s in r['subjects'] if s)})
        gids = list(dict.fromkeys([*prof.get('grade_ids', []), *(r['grade_id'] for r in rels if r.get('grade_id'))]))
        hr_classes = [{'class_id': r['class_id'], 'grade': r['grade'], 'class_name': r['class_name']} for r in rels if r['homeroom']]
        item = {
            'id': u['id'],
            'username': u['username'],
            'name': u['name'],
            'role': u['role'],
            'profile_subjects': prof.get('subjects', []),
            'subjects': subs,
            'grade_ids': gids,
            'grades': [grade_map.get(gid, '') for gid in gids if grade_map.get(gid)],
            'tags': prof.get('tags', []),
            'class_count': len(rels),
            'classes': rels,
            'homeroom_classes': hr_classes,
        }
        teacher_views.append(item)
        if not subs:
            teachers_without_subjects.append({'id': u['id'], 'username': u['username'], 'name': u['name']})
        if not rels:
            teachers_without_classes.append({'id': u['id'], 'username': u['username'], 'name': u['name']})

    return _json({
        'grades': [{'id': g['id'], 'name': g['name'], 'archived': bool(g.get('archived'))} for g in grades],
        'subject_tags': sorted(set(subject_tags)),
        'classes': class_views,
        'teachers': teacher_views,
        'diagnostics': {
            'total_teachers': len(teacher_views),
            'total_classes': len(class_views),
            'teachers_without_subjects': teachers_without_subjects,
            'teachers_without_classes': teachers_without_classes,
            'classes_without_homeroom': classes_without_homeroom,
        },
    })


class HomeroomItem(ClassReference):
    teacher: str = Field(min_length=1, max_length=100)


class BatchHomerooms(BaseModel):
    items: list[HomeroomItem] = Field(min_length=1, max_length=500)
    replace_existing: bool = True
    dry_run: bool = False


@router.post('/homerooms/batch')
def batch_set_homerooms(body: BatchHomerooms, request: Request, authorization: str | None = Header(default=None)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE' if not body.dry_run else 'BEGIN')
        current = _current(db, request, authorization)
        users = [dict(r) for r in db.execute("SELECT id, username, name, role FROM users WHERE role='teacher'")]
        grades = objects(db, 'grades')
        classes = objects(db, 'classes')
        grade_map = {g['id']: g['name'] for g in grades}
        school_names = school_tag_names(db)

        matched = []
        errors = []
        updated = 0
        for idx, item in enumerate(body.items, 1):
            cls = _resolve_class(classes, grade_map, item, school_names)
            teacher = _resolve_teacher(users, item.teacher)
            if not cls:
                errors.append({'index': idx, 'item': item.model_dump(), 'error': '未找到匹配班级'})
                continue
            if not teacher:
                errors.append({'index': idx, 'item': item.model_dump(), 'error': '未找到唯一匹配的教师账号'})
                continue
            roles = dict(cls.get('teaching') or {})
            ids = set(cls.get('teacher_ids') or [])
            if body.replace_existing:
                for uid, info in list(roles.items()):
                    if uid != teacher['id'] and info.get('homeroom'):
                        info = dict(info)
                        info['homeroom'] = False
                        if not info.get('subjects'):
                            roles.pop(uid, None)
                            ids.discard(uid)
                        else:
                            roles[uid] = info
            cur = dict(roles.get(teacher['id']) or {'subjects': []})
            cur['homeroom'] = True
            roles[teacher['id']] = cur
            ids.add(teacher['id'])
            matched.append({
                'grade': grade_map.get(cls.get('grade_id'), cls.get('grade', '')),
                'class_id': cls['id'],
                'class_name': cls['name'],
                'teacher_id': teacher['id'],
                'teacher_name': teacher['name'],
            })
            if not body.dry_run:
                cls['teaching'] = roles
                cls['teacher_ids'] = sorted(ids)
                put(db, 'classes', cls, current['id'])
                updated += 1
        return _json({'dry_run': body.dry_run, 'updated': updated, 'matched': matched, 'errors': errors})


class BatchTeacherClassRef(ClassReference):
    subjects: list[str] | None = None
    homeroom: bool | None = None


class BatchTeacherItem(BaseModel):
    teacher: str = Field(min_length=1, max_length=100)
    subjects: list[str] = Field(default_factory=list, max_length=100)
    grades: list[str] = Field(default_factory=list, max_length=20)
    tags: list[str] = Field(default_factory=list, max_length=20)
    classes: list[BatchTeacherClassRef] | None = None


class BatchConfigureTeachers(BaseModel):
    items: list[BatchTeacherItem] = Field(min_length=1, max_length=500)
    merge: bool = True
    create_missing: bool = False
    dry_run: bool = False


@router.post('/teachers/batch-configure')
def batch_configure_teachers(body: BatchConfigureTeachers, request: Request,
                             authorization: str | None = Header(default=None)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE' if not body.dry_run else 'BEGIN')
        current = _current(db, request, authorization)
        users = [dict(r) for r in db.execute("SELECT id, username, name, role FROM users WHERE role='teacher'")]
        grades = objects(db, 'grades')
        classes = objects(db, 'classes')
        profiles = {p['id']: p for p in objects(db, 'teacher-profiles')}
        grade_map = {g['id']: g['name'] for g in grades}
        grade_by_norm = {_norm(g['name']): g['id'] for g in grades}
        school_names = school_tag_names(db)

        results = []
        created_accounts = []
        errors = []

        for idx, item in enumerate(body.items, 1):
            references = [(ref, _resolve_class(classes, grade_map, ref, school_names)) for ref in item.classes or []]
            if any(cls is None for _, cls in references):
                errors.append({'index': idx, 'teacher': item.teacher, 'error': '存在无法匹配的班级'})
                continue
            teacher = _resolve_teacher(users, item.teacher)
            key_ref = _norm(item.teacher)
            same_name_matches = [u for u in users if _norm(u['name']) == key_ref] if (not teacher and key_ref) else []
            if not teacher and len(same_name_matches) > 1:
                candidates = '、'.join(u['username'] for u in same_name_matches[:10])
                errors.append({'index': idx, 'teacher': item.teacher, 'error': f'存在多名同名教师（{candidates}），请改用明确账号用户名', 'candidates': [u['username'] for u in same_name_matches]})
                continue
            if not teacher and body.create_missing:
                name = item.teacher.strip()
                uid = str(uuid4())
                username = name
                suffix = 2
                while db.execute('SELECT 1 FROM users WHERE username=?', (username,)).fetchone():
                    username = f'{name}{suffix}'
                    suffix += 1
                teacher = {'id': uid, 'username': username, 'name': name, 'role': 'teacher'}
                if not body.dry_run:
                    db.execute('INSERT INTO users VALUES(?,?,?,?,?)',
                               (uid, username, name, 'teacher', password_hash(secrets.token_urlsafe(32))))
                    put(db, 'account-events', {'user_id': uid, 'action': 'created', 'username': username, 'name': name, 'role': 'teacher'}, current['id'])
                    created_accounts.append({'id': uid, 'username': username, 'name': name, 'password_setup_required': True})
                users.append(teacher)
            if not teacher:
                errors.append({'index': idx, 'teacher': item.teacher, 'error': '未找到唯一匹配的教师账号'})
                continue

            old_prof = profiles.get(teacher['id']) or {}
            gids = [grade_by_norm[_norm(g)] for g in item.grades if _norm(g) in grade_by_norm]
            merged_subjects = sorted({*(old_prof.get('subjects', []) if body.merge else []), *(s.strip() for s in item.subjects if s and s.strip())})
            merged_gids = list(dict.fromkeys([*(old_prof.get('grade_ids', []) if body.merge else []), *gids]))
            merged_tags = sorted({*(old_prof.get('tags', []) if body.merge else []), *(t.strip() for t in item.tags if t and t.strip())})

            assignments: list[TeacherClassAssignment] | None = None
            if item.classes is not None:
                by_cid: dict[str, TeacherClassAssignment] = {}
                if body.merge:
                    for cls in classes:
                        existing = (cls.get('teaching') or {}).get(teacher['id'])
                        if existing:
                            by_cid[cls['id']] = TeacherClassAssignment(
                                class_id=cls['id'],
                                subjects=list(existing.get('subjects') or []),
                                homeroom=bool(existing.get('homeroom')),
                            )
                for cref, cls in references:
                    prev = by_cid.get(cls['id'])
                    if cref.subjects is not None:
                        subs = cref.subjects
                    elif prev:
                        subs = prev.subjects
                    elif cref.homeroom:
                        subs = []
                    else:
                        subs = default_class_subjects(cls, merged_subjects)
                    if body.merge and prev and cref.subjects is not None:
                        subs = sorted({*prev.subjects, *cref.subjects})
                    hr = cref.homeroom if cref.homeroom is not None else (prev.homeroom if prev else False)
                    by_cid[cls['id']] = TeacherClassAssignment(class_id=cls['id'], subjects=subs, homeroom=hr)
                assignments = list(by_cid.values())

            preserved_schools = list(old_prof.get('school_tags') or [])
            cfg = TeacherProfileConfig(
                subjects=merged_subjects,
                grade_ids=merged_gids,
                tags=merged_tags,
                school_tags=preserved_schools,
                assignments=assignments,
            )
            if not body.dry_run:
                res = save_teacher_profile(db, teacher['id'], cfg, current['id'])
                classes = objects(db, 'classes')
                profiles[teacher['id']] = res['profile']
            results.append({'teacher_id': teacher['id'], 'teacher_name': teacher['name'], 'subjects': merged_subjects, 'grade_ids': merged_gids, 'tags': merged_tags, 'school_tags': preserved_schools})

        return _json({'dry_run': body.dry_run, 'configured': len(results), 'results': results,
                      'created_accounts': created_accounts, 'errors': errors})


class BatchClassTagItem(ClassReference):
    tags: list[str] = Field(default_factory=list)
    mode: str = Field(default='replace', pattern='^(replace|add|clear)$')


class BatchClassTags(BaseModel):
    items: list[BatchClassTagItem] = Field(min_length=1, max_length=500)
    dry_run: bool = False


@router.post('/classes/batch-tags')
def batch_class_tags(body: BatchClassTags, request: Request, authorization: str | None = Header(default=None)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE' if not body.dry_run else 'BEGIN')
        current = _current(db, request, authorization)
        grades = objects(db, 'grades')
        classes = objects(db, 'classes')
        grade_map = {g['id']: g['name'] for g in grades}
        school_names = school_tag_names(db)
        updated = 0
        errors = []
        for idx, item in enumerate(body.items, 1):
            cls = _resolve_class(classes, grade_map, item, school_names)
            if not cls:
                errors.append({'index': idx, 'item': item.model_dump(), 'error': '未找到匹配班级'})
                continue
            tags = clean_class_tags(item.tags)
            if item.mode == 'clear':
                next_tags = []
            elif item.mode == 'add':
                next_tags = clean_class_tags([*(cls.get('tags') or []), *tags])
            else:
                next_tags = tags
            if not body.dry_run:
                cls['tags'] = next_tags
                put(db, 'classes', cls, current['id'])
                updated += 1
        return _json({'dry_run': body.dry_run, 'updated': updated, 'errors': errors})
