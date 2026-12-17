"""Admin-authored scoped site messages and per-user inbox read state."""
import re
import time
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException

from .db import connect, find, get, objects, put
from .dependencies import admin, require, user

router = APIRouter(prefix='/api/v1')

VALID_ROLES = ('admin', 'manager', 'teacher')
ROLE_LABELS = {'admin': '系统管理员', 'manager': '管理教师', 'teacher': '普通教师'}
VALID_LEVELS = ('info', 'important', 'warning')
VALID_MODES = ('all', 'roles', 'grades', 'subjects', 'tags', 'schools', 'users')
_HREF_RE = re.compile(r'^#/[A-Za-z0-9/_?=&%-]{1,200}$')


def _clean_str_list(raw):
    if not isinstance(raw, list):
        return []
    out = []
    for item in raw:
        text = str(item or '').strip()
        if text and text not in out:
            out.append(text)
    return out


def _user_directory(db):
    profiles = {p['id']: p for p in objects(db, 'teacher-profiles')}
    classes = objects(db, 'classes')
    users_rows = db.execute("SELECT id, username, name, role FROM users WHERE role IN ('admin', 'manager', 'teacher')").fetchall()

    by_id = {}
    for row in users_rows:
        uid = row['id']
        prof = profiles.get(uid, {})
        by_id[uid] = {
            'id': uid,
            'username': row['username'],
            'name': row['name'],
            'role': row['role'],
            'subjects': set(_clean_str_list(prof.get('subjects', []))),
            'grade_ids': set(_clean_str_list(prof.get('grade_ids', []))),
            'tags': set(_clean_str_list(prof.get('tags', []))),
            'school_tags': set(_clean_str_list(prof.get('school_tags', []))),
        }

    # Include class teaching / homeroom relationships so grade/subject scoping matches classroom assignments too.
    for cls in classes:
        cls_grade = cls.get('grade_id')
        cls_tags = _clean_str_list(cls.get('tags', []))
        teaching = cls.get('teaching') or {}
        if isinstance(teaching, dict):
            for uid, rel in teaching.items():
                entry = by_id.get(uid)
                if not entry:
                    continue
                if cls_grade:
                    entry['grade_ids'].add(cls_grade)
                if isinstance(rel, dict):
                    entry['subjects'].update(_clean_str_list(rel.get('subjects', [])))
                entry['school_tags'].update(cls_tags)
        for uid in _clean_str_list(cls.get('teacher_ids', [])):
            entry = by_id.get(uid)
            if entry and cls_grade:
                entry['grade_ids'].add(cls_grade)
        hid = cls.get('homeroom_id')
        if hid and hid in by_id and cls_grade:
            by_id[hid]['grade_ids'].add(cls_grade)
    return by_id


def resolve_recipients(db, scope: dict):
    if not isinstance(scope, dict):
        raise HTTPException(422, '发送范围配置无效')
    mode = scope.get('mode', 'all')
    if mode not in VALID_MODES:
        raise HTTPException(422, '不支持的站内信发送范围类型')

    users_map = _user_directory(db)
    grades_by_id = {g['id']: g['name'] for g in objects(db, 'grades')}

    role_filter = set(_clean_str_list(scope.get('roles', [])))
    if role_filter and not role_filter <= set(VALID_ROLES):
        raise HTTPException(422, '包含无效的角色筛选')

    candidates = list(users_map.values())
    if role_filter:
        candidates = [u for u in candidates if u['role'] in role_filter]

    if mode == 'all':
        matched = candidates
        scope_label = '全站人员' if not role_filter else '、'.join(ROLE_LABELS[r] for r in VALID_ROLES if r in role_filter)
    elif mode == 'roles':
        if not role_filter:
            raise HTTPException(422, '请选择接收角色')
        matched = candidates
        scope_label = '角色：' + '、'.join(ROLE_LABELS[r] for r in VALID_ROLES if r in role_filter)
    elif mode == 'grades':
        grade_ids = _clean_str_list(scope.get('grade_ids', []))
        if not grade_ids:
            raise HTTPException(422, '请选择目标年级')
        target = set(grade_ids)
        matched = [u for u in candidates if u['grade_ids'] & target]
        names = [grades_by_id.get(gid, gid) for gid in grade_ids]
        scope_label = '年级：' + '、'.join(names[:4]) + (f' 等{len(names)}个' if len(names) > 4 else '')
    elif mode == 'subjects':
        subjects = _clean_str_list(scope.get('subjects', []))
        if not subjects:
            raise HTTPException(422, '请选择目标学科')
        target = set(subjects)
        matched = [u for u in candidates if u['subjects'] & target]
        scope_label = '学科：' + '、'.join(subjects[:4]) + (f' 等{len(subjects)}科' if len(subjects) > 4 else '')
    elif mode == 'tags':
        tags = _clean_str_list(scope.get('tags', []))
        if not tags:
            raise HTTPException(422, '请选择目标教师标签')
        target = set(tags)
        matched = [u for u in candidates if u['tags'] & target]
        scope_label = '标签：' + '、'.join(tags[:4]) + (f' 等{len(tags)}项' if len(tags) > 4 else '')
    elif mode == 'schools':
        school_tags = _clean_str_list(scope.get('school_tags', []))
        if not school_tags:
            raise HTTPException(422, '请选择目标学校')
        target = set(school_tags)
        matched = [u for u in candidates if u['school_tags'] & target]
        scope_label = '学校：' + '、'.join(school_tags[:4]) + (f' 等{len(school_tags)}所' if len(school_tags) > 4 else '')
    else:  # mode == 'users'
        user_ids = _clean_str_list(scope.get('user_ids', []))
        if not user_ids:
            raise HTTPException(422, '请选择接收人员')
        target = set(user_ids)
        matched = [u for u in candidates if u['id'] in target]
        scope_label = f'指定 {len(matched)} 人'

    if role_filter and mode not in ('all', 'roles'):
        scope_label += '（' + '、'.join(ROLE_LABELS[r] for r in VALID_ROLES if r in role_filter) + '）'

    matched.sort(key=lambda u: (u['name'] or u['username'], u['username']))
    recipients = [{'id': u['id'], 'name': u['name'], 'username': u['username'], 'role': u['role']} for u in matched]
    return recipients, scope_label


@router.post('/site-messages/preview-recipients')
def preview_recipients(body: dict, current=Depends(admin)):
    scope = (body or {}).get('scope') or {'mode': 'all'}
    with connect() as db:
        recipients, scope_label = resolve_recipients(db, scope)
    return {
        'count': len(recipients),
        'scope_label': scope_label,
        'recipients': recipients[:60],
    }


@router.get('/site-messages')
def list_sent_messages(current=Depends(admin)):
    with connect() as db:
        messages = sorted(objects(db, 'site-messages'), key=lambda m: m.get('created_at', 0), reverse=True)
        read_records = objects(db, 'site-message-reads')
    read_counts = {}
    for rec in read_records:
        for mid in rec.get('read_ids', []):
            read_counts[mid] = read_counts.get(mid, 0) + 1
    return [{**msg, 'read_count': read_counts.get(msg['id'], 0)} for msg in messages]


@router.post('/site-messages', status_code=201)
def send_site_message(body: dict, current=Depends(admin)):
    payload = body or {}
    title = str(payload.get('title') or '').strip()
    content = str(payload.get('content') or '').strip()
    level = payload.get('level', 'info')
    href = str(payload.get('href') or '').strip()
    scope = payload.get('scope') or {'mode': 'all'}

    if not 1 <= len(title) <= 120:
        raise HTTPException(422, '站内信标题需为 1 至 120 字')
    if not 1 <= len(content) <= 4000:
        raise HTTPException(422, '站内信正文需为 1 至 4000 字')
    if level not in VALID_LEVELS:
        raise HTTPException(422, '消息重要程度无效')
    if href and not _HREF_RE.fullmatch(href):
        raise HTTPException(422, '快捷跳转地址须为站内有效路径（以 #/ 开头）')

    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        recipients, scope_label = resolve_recipients(db, scope)
        if not recipients:
            raise HTTPException(422, '当前所选范围没有可送达的用户账号')
        msg = put(db, 'site-messages', {
            'title': title,
            'content': content,
            'level': level,
            'href': href,
            'scope': scope,
            'scope_label': scope_label,
            'recipient_ids': [r['id'] for r in recipients],
            'recipient_count': len(recipients),
            'sender_id': current['id'],
            'sender_name': current.get('name') or current.get('username') or '管理员',
            'created_at': time.time(),
        }, current['id'])
        return {**msg, 'read_count': 0}


@router.delete('/site-messages/{identifier}')
def delete_site_message(identifier: str, current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        require(db, identifier, 'site-messages')
        db.execute(
            "INSERT INTO audit(id,actor,action,object_id,body) SELECT ?,?,'delete',id,body FROM objects WHERE id=?",
            (str(uuid4()), current['id'], identifier),
        )
        db.execute('UPDATE objects SET deleted=1 WHERE id=?', (identifier,))
    return {'status': 'deleted'}


@router.get('/site-messages/inbox')
def site_message_inbox(current=Depends(user)):
    from .cache import cached_json
    uid = current['id']

    def _compute():
        with connect() as db:
            all_msgs = objects(db, 'site-messages')
            rec = next(iter(find(db, 'site-message-reads', user_id=uid)), None)
            read_ids = set(rec.get('read_ids', [])) if rec else set()

        inbox = []
        for msg in all_msgs:
            if uid in msg.get('recipient_ids', []) or (msg.get('scope') or {}).get('mode') == 'all':
                inbox.append({
                    'id': msg['id'],
                    'kind': 'site_message',
                    'notice_key': f"site-msg:{msg['id']}",
                    'title': msg['title'],
                    'content': msg['content'],
                    'level': msg.get('level', 'info'),
                    'href': msg.get('href', ''),
                    'scope_label': msg.get('scope_label', ''),
                    'sender_name': msg.get('sender_name', '管理员'),
                    'created_at': msg.get('created_at', 0),
                    'read': msg['id'] in read_ids,
                })
        inbox.sort(key=lambda item: item.get('created_at', 0), reverse=True)
        return inbox

    return cached_json('site-messages-inbox-v1', uid, ('site-messages', 'site-message-reads'), 180, _compute)


@router.post('/site-messages/{identifier}/read')
def mark_message_read(identifier: str, current=Depends(user)):
    uid = current['id']
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        msg = get(db, identifier, 'site-messages')
        if not msg:
            raise HTTPException(404, '站内信不存在或已撤回')
        rec = next(iter(find(db, 'site-message-reads', user_id=uid)), None)
        read_ids = list(dict.fromkeys([*(rec.get('read_ids', []) if rec else []), identifier]))[-500:]
        put(db, 'site-message-reads', {**(rec or {}), 'user_id': uid, 'read_ids': read_ids}, uid)
    return {'status': 'read'}


@router.post('/site-messages/read-all')
def mark_all_messages_read(current=Depends(user)):
    uid = current['id']
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        all_msgs = objects(db, 'site-messages')
        target_ids = [
            msg['id'] for msg in all_msgs
            if uid in msg.get('recipient_ids', []) or (msg.get('scope') or {}).get('mode') == 'all'
        ]
        rec = next(iter(find(db, 'site-message-reads', user_id=uid)), None)
        read_ids = list(dict.fromkeys([*(rec.get('read_ids', []) if rec else []), *target_ids]))[-500:]
        put(db, 'site-message-reads', {**(rec or {}), 'user_id': uid, 'read_ids': read_ids}, uid)
    return {'status': 'read', 'count': len(target_ids)}
