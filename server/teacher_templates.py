"""Teacher-authored independent templates with internal share links and admin review/adoption."""
from copy import deepcopy
import json
import re
import secrets
import time
from urllib.parse import parse_qs, quote, urlsplit
from uuid import uuid4

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import JSONResponse, Response

from . import paper
from .db import connect, find, get, objects, put
from .dependencies import admin, require, user
from .identifiers import prepare_questions
from .question_numbers import is_valid_question_number, normalize_definition_numbers, question_all_numbers, question_number_str
from .lifecycle import RESULTS_REVIEW_GUIDE
from .sheet_style import defaults as apply_sheet_defaults
from .template_checks import asset_ids, issues
from .template_errors import TemplateValidationError
from .asset_access import authorized_assets
from .electives import subject_tag
from .objective_groups import ensure_objective_groups
from .school import grade_by_name
from .subject_sections import normalize_subject_sections
from .tags import GRADE_DEFAULT_COLORS, _meta_map as _tag_meta_map
from .template_snapshots import create_snapshot, diff_snapshots, get_snapshot, list_snapshots
from .templates import DEFINITION_FIELDS, default_group

router = APIRouter()


def _default_definition(name: str, *, creation_mode: str = 'native', compatible_mode: str = 'blank') -> dict:
    definition = {
        'id': str(uuid4()),
        'name': name,
        'subtitle': '',
        'font_size': 8,
        'leading': 24,
        'typography': paper.default_recommended_typography(8, note_size=13),
        'paper': 'A4',
        'sides': 1 if creation_mode == 'compatible' else 2,
        'layout_version': 4,
        'sheet_columns': 1,
        'notice_template': 'none' if creation_mode == 'compatible' else 'standard-v1',
        'notice_layout': 2,
        'column_frame': True,
        'uniform_subjective': creation_mode != 'compatible',
        'auto_subjective_layout': creation_mode != 'compatible',
        'print_style': 'standard-v2',
        'auto_split_across_pages': True,
        'objective_groups': [],
        'forbidden_regions': [],
        'candidate_length': 9,
        'revision': 0,
        'questions': [],
    }
    if creation_mode == 'compatible':
        definition['external_sheet'] = {'version': 1, 'mode': compatible_mode, 'pages': {}}
        definition['external_trials'] = {}
    apply_sheet_defaults(definition)
    prepare_questions(definition)
    return definition


def _clean_definition(definition: dict, fallback_name: str, *, previous: dict | None = None) -> dict:
    if not isinstance(definition, dict):
        raise HTTPException(422, '题卡配置无效')
    name = str(definition.get('name', fallback_name) or fallback_name).strip()
    if not 1 <= len(name) <= 100:
        raise HTTPException(422, '请填写100字以内题卡标题')
    if definition.get('paper', 'A4') not in ('A3', 'A4') or definition.get('sides', 2) not in (1, 2):
        raise HTTPException(422, '纸型或面数无效')
    clean = {k: deepcopy(definition[k]) for k in DEFINITION_FIELDS if k in definition}
    clean['name'] = name
    clean.setdefault('paper', 'A4')
    clean.setdefault('sides', 2)
    clean.setdefault('candidate_length', 9)
    clean.setdefault('layout_version', 4)
    clean.setdefault('sheet_columns', 2 if clean['paper'] == 'A3' else 1)
    if 'external_sheet' in clean:
        clean['layout_version'] = 3
        clean['notice_template'] = 'none'
        clean['auto_subjective_layout'] = False
        clean['uniform_subjective'] = False
        clean['external_trials'] = deepcopy(
            definition.get('external_trials')
            if isinstance(definition.get('external_trials'), dict)
            else (previous or {}).get('external_trials', {})
        )
    else:
        clean.setdefault('notice_template', 'standard-v1')
        clean.setdefault('uniform_subjective', True)
        clean.setdefault('auto_subjective_layout', True)
        clean.setdefault('auto_split_across_pages', True)
    clean.setdefault('notice_layout', 2)
    clean.setdefault('column_frame', True)
    clean.setdefault('print_style', 'standard-v2')
    clean.setdefault('objective_groups', [])
    clean.setdefault('forbidden_regions', [])
    clean.setdefault('questions', [])
    apply_sheet_defaults(clean)
    normalize_definition_numbers(clean)
    prepare_questions(clean)
    from .richtext import sanitize_template_html
    sanitize_template_html(clean)
    if 'subject_sections' in clean:
        normalized_sections = normalize_subject_sections(clean.get('subject_sections'))
        if normalized_sections:
            clean['subject_sections'] = normalized_sections
        else:
            clean.pop('subject_sections', None)
    from .objective_groups import ensure_objective_groups
    if not clean.get('external_sheet') and any(
        q.get('type') != 'subjective' and not any(g.get('id') == q.get('choice_group') for g in clean['objective_groups'])
        for q in clean['questions']
    ):
        ensure_objective_groups(clean, repack=False)
    return clean


def _extract_token(raw: str) -> str:
    text = (raw or '').strip()
    if not text:
        return ''
    if text.lower().startswith('omp-tpl:'):
        return text.split(':', 1)[1].strip()
    if 'import_template=' in text or 'share_token=' in text or '://' in text or text.startswith('#'):
        parsed = urlsplit(text)
        for source in (parsed.query, parsed.fragment.split('?', 1)[1] if '?' in parsed.fragment else ''):
            if not source:
                continue
            qs = parse_qs(source)
            for key in ('import_template', 'share_token', 'token'):
                if qs.get(key):
                    return qs[key][0].strip()
    m = re.search(r'(?:import_template|share_token)=([A-Za-z0-9_-]+)', text)
    if m:
        return m.group(1)
    return text


PENDING = ('submitted', 'reviewing')
EDITABLE = ('draft', 'rejected')


def _members(row):
    return [row['owner_id'], *row.get('collaborator_ids', [])]


def _names(row):
    return [row.get('owner_name', '教师'), *row.get('collaborator_names', [])]


def _collaboration(db, body, owner):
    ids = body.get('collaborator_ids', [])
    if not isinstance(ids, list) or any(not isinstance(uid, str) or not uid for uid in ids):
        raise HTTPException(422, '请选择协作教师')
    if len(set(ids)) != len(ids) or owner['id'] in ids:
        raise HTTPException(422, '每位制卡教师只能选择一次')
    if ids and owner['role'] not in ('teacher', 'manager'):
        raise HTTPException(422, '请通过创建任务题卡指定制卡教师')
    names = {}
    if ids:
        names = dict(db.execute("SELECT id,name FROM users WHERE role IN ('teacher','manager') AND id=ANY(?)", (ids,)))
        if any(uid not in names for uid in ids):
            raise HTTPException(422, '请选择有效的协作教师账号')
    return {'collaborator_ids': ids, 'collaborator_names': [names[uid] for uid in ids], 'confirmed_ids': []}


def _check_version(row, body):
    version = (body or {}).get('expected_version')
    if type(version) is int and version == row.get('version', 1):
        return
    # Keep older editors' optimistic lock for ordinary drafts.
    if version is None and not row.get('collaborator_ids') and row['status'] in EDITABLE:
        timestamp = (body or {}).get('expected_updated_at')
        if timestamp is not None and timestamp == row.get('updated_at'):
            return
    raise HTTPException(409, '题卡已更新，请核对最新版本后重试')


def _save(db, row, current, **changes):
    updated = {**row, **changes, 'version': row.get('version', 1) + 1, 'updated_at': time.time()}
    return put(db, 'teacher-templates', updated, current['id'])


def _can_edit(row, current):
    if row.get('collaborator_ids'):
        return current['id'] in _members(row) and row['status'] in EDITABLE
    if current['role'] == 'admin':
        own_draft = row['owner_id'] == current['id'] and row['status'] in EDITABLE and not row.get('source_id')
        return row['status'] == 'reviewing' or own_draft
    return current['id'] == row['owner_id'] and row['status'] in (*EDITABLE, 'submitted')


def _can_delete(row, current):
    if current['role'] == 'admin':
        return True
    if not row.get('collaborator_ids'):
        return row['owner_id'] == current['id'] and row['status'] in EDITABLE
    return (not row.get('assigned_by') and row['status'] == 'draft' and not row.get('submitted_at')
            and current['id'] == row.get('created_by', row['owner_id']) and not row.get('joined_by'))


def _can_revise(row, current):
    return current['id'] in _members(row) and (
        row['status'] in ('approved', 'reviewing') or
        (row['status'] == 'submitted' and bool(row.get('collaborator_ids'))))


def _can_approve(row, current):
    if current['role'] != 'admin':
        return False
    return row['status'] == 'reviewing' or (
        row['owner_id'] == current['id'] and row['status'] in EDITABLE
        and not row.get('collaborator_ids') and not row.get('source_id'))


def _can_duplicate(row, current):
    return current['role'] == 'admin' or current['id'] in _members(row)


def _can_adopt(row, current):
    if current['role'] != 'admin':
        return False
    return row['status'] in ('reviewing', 'approved') or (
        row['owner_id'] == current['id'] and row['status'] in EDITABLE
        and not row.get('collaborator_ids') and not row.get('source_id'))


def _participation(row, current):
    if (row.get('collaborator_ids') and not row.get('joined_by') and current['id'] in _members(row)
            and current['id'] != row.get('created_by', row['owner_id'])):
        return {'joined_by': current['id']}
    return {}


def _load_card_context(db) -> dict:
    return {
        'projects': {p['id']: p for p in objects(db, 'projects')},
        'subjects': {s['id']: s for s in objects(db, 'subjects')},
        'groups': {g['id']: g for g in objects(db, 'groups')},
        'grades': {g['id']: g for g in objects(db, 'grades')},
    }


def _resolve_target_project(db, raw_id) -> tuple[str | None, str]:
    project_id = str(raw_id or '').strip()
    if not project_id:
        return None, ''
    project = get(db, project_id, 'projects')
    if not project or (project.get('category') or 'exam') != 'exam':
        raise HTTPException(422, '关联考试无效')
    return project['id'], project.get('name', '')


def _clean_tags(raw) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise HTTPException(422, '标签列表格式无效')
    result: list[str] = []
    for item in raw:
        tag = str(item or '').strip()
        if not tag:
            continue
        if len(tag) > 24:
            raise HTTPException(422, '单个标签长度不能超过 24 字')
        if tag not in result:
            result.append(tag)
    if len(result) > 10:
        raise HTTPException(422, '每张题卡最多设置 10 个自定义标签')
    return result


def _serialize(row: dict, current: dict, *, context: dict | None = None, db=None) -> dict:
    definition = row.get('definition') or {}
    questions = definition.get('questions') or []
    adopted_group_id = row.get('adopted_group_id') or None
    adopted_template_id = row.get('adopted_template_id') or None
    adopted = bool(adopted_group_id or adopted_template_id)

    adopted_group = None
    adopted_subject = None
    adopted_project = None
    adopted_grade = None
    target_project = None

    if context is not None:
        if adopted_group_id:
            adopted_group = context['groups'].get(adopted_group_id)
            if adopted_group:
                adopted_subject = context['subjects'].get(adopted_group.get('subject_id'))
                if adopted_subject:
                    adopted_project = context['projects'].get(adopted_subject.get('project_id'))
                if adopted_group.get('grade_id'):
                    adopted_grade = context['grades'].get(adopted_group.get('grade_id'))
        if row.get('target_project_id'):
            target_project = context['projects'].get(row.get('target_project_id'))
        adopted_pid_raw = row.get('adopted_project_id')
        if not adopted_project and adopted_pid_raw:
            adopted_project = context['projects'].get(adopted_pid_raw)
    elif db is not None:
        if adopted_group_id:
            adopted_group = get(db, adopted_group_id, 'groups')
            if adopted_group:
                adopted_subject = get(db, adopted_group.get('subject_id'), 'subjects') if adopted_group.get('subject_id') else None
                if adopted_subject and adopted_subject.get('project_id'):
                    adopted_project = get(db, adopted_subject['project_id'], 'projects')
                if adopted_group.get('grade_id'):
                    adopted_grade = get(db, adopted_group['grade_id'], 'grades')
        if row.get('target_project_id'):
            target_project = get(db, row.get('target_project_id'), 'projects')
        if not adopted_project and row.get('adopted_project_id'):
            adopted_project = get(db, row.get('adopted_project_id'), 'projects')

    adopted_project_id = row.get('adopted_project_id') or (adopted_project['id'] if adopted_project else None)
    adopted_project_name = (
        (adopted_project.get('name') if adopted_project else '')
        or row.get('adopted_project_name')
        or ''
    )
    adopted_subject_id = adopted_subject['id'] if adopted_subject else row.get('adopted_subject_id')
    adopted_grade_id = (adopted_group.get('grade_id') if adopted_group else None) or row.get('adopted_grade_id')
    adopted_grade_name = (
        (adopted_grade.get('name') if adopted_grade else '')
        or row.get('adopted_grade_name')
        or ''
    )
    target_project_id = row.get('target_project_id') or None
    target_project_name = (
        (target_project.get('name') if target_project else '')
        or row.get('target_project_name')
        or ''
    )
    grade_name = row.get('grade_name') or adopted_grade_name or row.get('target_grade_name') or ''
    exam_project_id = adopted_project_id or target_project_id or None
    exam_project_name = adopted_project_name or target_project_name or ''
    exam_project = adopted_project if adopted_project_id else target_project

    from .richtext import sanitize_template_html
    safe_def = sanitize_template_html(deepcopy(row.get('definition'))) if isinstance(row.get('definition'), dict) else row.get('definition')
    return {
        **row,
        'definition': safe_def,
        'project_archived': bool(exam_project and exam_project.get('exam_status_mode') == 'archived'),
        'version': row.get('version', 1),
        'author_names': _names(row),
        'confirmed_ids': row.get('confirmed_ids', []),
        'is_author': current['id'] in _members(row),
        'has_confirmed': current['id'] in row.get('confirmed_ids', []),
        'can_edit': _can_edit(row, current),
        'can_edit_meta': current['role'] == 'admin' and row.get('status') != 'superseded',
        'can_delete': _can_delete(row, current),
        'can_approve': _can_approve(row, current),
        'can_duplicate': _can_duplicate(row, current),
        'can_adopt': _can_adopt(row, current),
        'can_revise': _can_revise(row, current),
        'adopted': adopted,
        'grade_name': grade_name,
        'tags': list(row.get('tags') or []),
        'target_project_id': target_project_id,
        'target_project_name': target_project_name,
        'adopted_project_id': adopted_project_id,
        'adopted_project_name': adopted_project_name,
        'adopted_subject_id': adopted_subject_id,
        'adopted_grade_id': adopted_grade_id,
        'adopted_grade_name': adopted_grade_name,
        'exam_project_id': exam_project_id,
        'exam_project_name': exam_project_name,
        'internal_link': f"omp-tpl:{row['share_token']}",
        'question_count': len(questions),
        'total_points': round(sum(float(q.get('points') or 0) for q in questions), 2),
    }


def _check_read_access(row: dict, current: dict):
    if current['role']=='admin':
        return
    if current['id'] not in _members(row):
        raise HTTPException(403, '无权访问他人的独立题卡')


def _visible_cards(db, current, *, notices=False, include_archived=False):
    # Changes trigger frequent refreshes. Notification clients only need card metadata.
    fields = "(body::jsonb - 'definition')::text" if notices else "body"
    query = f"SELECT {fields} FROM objects WHERE kind='teacher-templates' AND deleted=0"
    params = []
    if current['role'] != 'admin':
        query += " AND (body::jsonb->>'owner_id'=? OR jsonb_exists(body::jsonb->'collaborator_ids',?))"
        params = [current['id'], current['id']]
    cards = [json.loads(row[0]) for row in db.execute(query, params)]
    if include_archived:
        return cards
    archived = {p['id'] for p in objects(db, 'projects') if p.get('exam_status_mode') == 'archived'}
    return [r for r in cards if (r.get('adopted_project_id') or r.get('target_project_id')) not in archived]


@router.get('/teacher-templates')
def list_teacher_templates(status: str = '', include_archived: bool = False, current=Depends(user)):
    with connect() as db:
        rows = _visible_cards(db, current, include_archived=True)
        if status and status != 'all':
            rows = [r for r in rows if r.get('status') == status]
        rows.sort(key=lambda r: r.get('updated_at') or r.get('created_at') or 0, reverse=True)
        context = _load_card_context(db)
        cards = [_serialize(r, current, context=context) for r in rows]
        return [card for card in cards if include_archived or not card['project_archived']]


@router.get('/teacher-templates/options')
def template_options(current=Depends(user)):
    with connect() as db:
        meta = _tag_meta_map(db)
        projects = [p for p in objects(db, 'projects') if (p.get('category') or 'exam') == 'exam']
        projects.sort(key=lambda p: (
            0 if p.get('exam_status') != 'completed' else 1,
            -(float(p.get('created_at') or 0)),
        ))
        grades = [g for g in objects(db, 'grades') if not g.get('archived')]
        subject_tags = sorted(objects(db, 'subject-tags'), key=lambda t: t.get('name', ''))

        tag_colors = {}
        grade_items = []
        for g in grades:
            name = str(g.get('name') or '').strip()
            if not name:
                continue
            color = meta.get(f"grade:{g['id']}", {}).get('color') or GRADE_DEFAULT_COLORS.get(name, 'blue')
            tag_colors[name] = color
            grade_items.append({'id': g['id'], 'name': name, 'color': color})

        subject_items = []
        seen_subjects = set()
        for st in subject_tags:
            name = str(st.get('name') or '').strip()
            if not name or name in seen_subjects:
                continue
            seen_subjects.add(name)
            color = meta.get(f"elective:{st['id']}", {}).get('color') or 'geekblue'
            tag_colors[name] = color
            subject_items.append({'id': st['id'], 'name': name, 'color': color})

        custom_tag_names = set()
        for t in objects(db, 'tags'):
            if t.get('category', 'custom') not in ('custom', 'school'):
                continue
            tname = str(t.get('name') or '').strip()
            if tname:
                custom_tag_names.add(tname)
                if t.get('color') and tname not in tag_colors:
                    tag_colors[tname] = t['color']
        for card in objects(db, 'teacher-templates'):
            for tname in card.get('tags') or []:
                cleaned = str(tname or '').strip()
                if cleaned:
                    custom_tag_names.add(cleaned)

        return {
            'projects': [
                {'id': p['id'], 'name': p.get('name', ''), 'exam_status': p.get('exam_status'), 'status': p.get('status')}
                for p in projects
            ],
            'grades': grade_items,
            'subjects': subject_items,
            'custom_tags': sorted(custom_tag_names),
            'tag_colors': tag_colors,
        }


@router.get('/teacher-templates/teachers')
def template_teachers(current=Depends(user)):
    with connect() as db:
        return [dict(row) for row in db.execute(
            "SELECT id,name,username FROM users WHERE role IN ('teacher','manager') AND id<>? ORDER BY name,username",
            (current['id'],))]


def _notice_key(row, kind):
    # Editing, opening and confirming drafts bump the row version without a new submission.
    # Older cards and revisions rejected before their first submission may lack a count.
    revision = row.get('submission_count') or row.get('reviewed_at') or row.get('submitted_at') or 0
    return f"template:{row['id']}:{kind}:{row['status']}:{revision}"


@router.get('/teacher-templates/notifications')
def template_notifications(current=Depends(user)):
    from .cache import cached_json

    def _compute():
        with connect() as db:
            rows = _visible_cards(db, current, notices=True)
        items = []
        is_admin = current['role']=='admin'
        for r in rows:
            authors = '、'.join(_names(r))
            shared = bool(r.get('collaborator_ids'))
            if (current['id'] in _members(r) and r.get('status') in EDITABLE
                    and (r.get('assigned_by') or shared or r['status'] == 'rejected')):
                scope = ' · '.join(v for v in (r.get('target_project_name'), r.get('target_subject_name'), r.get('target_grade_name'), r.get('target_group_name')) if v)
                detail = r.get('review_note') or r.get('description') or ''
                if shared:
                    progress = f"已确认 {len(r.get('confirmed_ids', []))}/{len(_members(r))} 人"
                    detail = f"{authors} 共同制卡，{progress}。{detail}"
                items.append({
                    'id': r['id'],
                    'kind': 'assigned_template',
                    'notice_key': _notice_key(r, 'assigned_template'),
                    'status': r['status'],
                    'title': f"{'协作制卡' if shared else '制卡任务'}：{r.get('name', '未命名题卡')}",
                    'scope': scope,
                    'detail': detail or '完成制卡后请推送给管理员。',
                    'created_at': r.get('updated_at') or r.get('assigned_at') or r.get('created_at'),
                    'href': f"#/teacher-templates/{r['id']}",
                    'action_label': '一键进入制卡',
                })
            elif is_admin and r.get('status') in PENDING:
                scope = ' · '.join(v for v in (r.get('target_project_name'), r.get('target_subject_name') or r.get('subject_name'), r.get('target_grade_name')) if v)
                updated = r.get('source_id') or r.get('submission_count', 0) > 1
                items.append({
                    'id': r['id'],
                    'kind': 'submitted_template',
                    'notice_key': _notice_key(r, 'submitted_template'),
                    'status': r['status'],
                    'title': f"{'题卡更新' if updated else '教师推送题卡'}：{r.get('name', '未命名题卡')}",
                    'scope': scope or f"制作教师：{authors}",
                    'detail': f"{authors} 已{'更新' if updated else '推送'}题卡，请核对后采用。",
                    'created_at': r.get('submitted_at') or r.get('updated_at') or r.get('created_at'),
                    'href': f"#/teacher-templates/{r['id']}",
                    'action_label': '一键进入审核',
                })
        items.sort(key=lambda item: item.get('created_at') or 0, reverse=True)
        return items

    domains = ('teacher-templates', 'users', 'projects', 'subjects', 'groups', 'grades', 'templates')
    return cached_json('teacher-tpl-notif-v1', f"{current['role']}:{current['id']}", domains, 180, _compute)


@router.post('/teacher-templates/assign', status_code=201)
def assign_teacher_template(body: dict, current=Depends(admin)):
    teacher_id = body.get('teacher_id')
    group_id = body.get('group_id')
    description = str(body.get('description') or '').strip()
    if not isinstance(teacher_id, str) or not teacher_id:
        raise HTTPException(422, '请选择接收制卡任务的教师账号')
    if not isinstance(group_id, str) or not group_id:
        raise HTTPException(422, '请选择要制卡的考试题卡')
    if len(description) > 2000:
        raise HTTPException(422, '任务说明不能超过2000字')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        teacher = db.execute('SELECT id, username, name, role FROM users WHERE id=?', (teacher_id,)).fetchone()
        if not teacher or teacher['role'] not in ('teacher', 'manager'):
            raise HTTPException(404, '教师账号不存在')
        group = require(db, group_id, 'groups')
        if group.get('frozen'):
            raise HTTPException(409, RESULTS_REVIEW_GUIDE)
        subject = require(db, group['subject_id'], 'subjects')
        project = require(db, subject['project_id'], 'projects')
        grade = get(db, group.get('grade_id'), 'grades') if group.get('grade_id') else None
        grade_name = grade['name'] if grade else ''
        card_label = f"{subject['name']}题卡" if (group.get('is_default') or group.get('name') == 'Default') else group['name']
        default_title = ' · '.join(v for v in (project['name'], grade_name, subject['name'], card_label) if v)[:100]
        name = str(body.get('name') or default_title).strip()[:100] or default_title
        existing_tpl = get(db, group.get('template_id'), 'templates') if group.get('template_id') else None
        if existing_tpl:
            definition = _clean_definition(existing_tpl, name)
            for q in definition.get('questions', []):
                q.pop('id', None)
            prepare_questions(definition)
        else:
            definition = _default_definition(name)
        now = time.time()
        record = {
            'id': str(uuid4()),
            'owner_id': teacher['id'],
            'owner_name': teacher['name'],
            'owner_username': teacher['username'],
            **_collaboration(db, body, teacher),
            'version': 1,
            'assigned_by': current['id'],
            'assigned_by_name': current['name'],
            'assigned_at': now,
            'target_group_id': group['id'],
            'target_project_id': project['id'],
            'target_project_name': project['name'],
            'target_subject_name': subject['name'],
            'target_grade_name': grade_name,
            'target_group_name': card_label,
            'name': definition['name'],
            'subject_name': subject['name'],
            'grade_name': grade_name,
            'description': description,
            'status': 'draft',
            'share_token': secrets.token_urlsafe(12),
            'review_note': '',
            'submitted_at': None,
            'created_at': now,
            'updated_at': now,
            'adopted_template_id': None,
            'adopted_group_id': None,
            'definition': definition,
        }
        return _serialize(put(db, 'teacher-templates', record, current['id']), current, db=db)


@router.get('/teacher-templates/by-link')
def lookup_by_link(link: str = Query(..., min_length=1, max_length=500), current=Depends(admin)):
    token = _extract_token(link)
    if not token:
        raise HTTPException(422, '内部链接或提取码不能为空')
    with connect() as db:
        rows = objects(db, 'teacher-templates')
        match = next((r for r in rows if r.get('share_token') == token or r.get('id') == token), None)
        if not match:
            raise HTTPException(404, '未找到对应的教师独立题卡，请核对内部链接是否正确')
        return _serialize(match, current, db=db)


@router.get('/teacher-templates/{identifier}')
def get_teacher_template(identifier: str, current=Depends(user)):
    with connect() as db:
        row = require(db, identifier, 'teacher-templates')
        _check_read_access(row, current)
        return _serialize(row, current, db=db)


@router.post('/teacher-templates/{identifier}/view')
def view_teacher_template(identifier: str, body: dict, current=Depends(user)):
    """Only a deliberate open, never a list refresh, starts review or joins a card."""
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        row = require(db, identifier, 'teacher-templates')
        _check_read_access(row, current)
        if current['role'] == 'admin' and row['status'] == 'submitted':
            _check_version(row, body)
            if body.get('confirm_lock') is not True:
                raise HTTPException(409, '请确认锁定题卡后再开始审核')
            row = _save(db, row, current, status='reviewing', opened_at=time.time(), opened_by=current['id'])
        elif joined := _participation(row, current):
            row = _save(db, row, current, **joined)
        return _serialize(row, current, db=db)


@router.post('/teacher-templates', status_code=201)
def create_teacher_template(body: dict, current=Depends(user)):
    name = str(body.get('name', '未命名题卡') or '未命名题卡').strip()
    subject_name = str(body.get('subject_name', '') or '').strip()
    grade_name = str(body.get('grade_name', '') or '').strip()
    description = str(body.get('description', '') or '').strip()
    tags = _clean_tags(body.get('tags')) if 'tags' in body else []
    creation_mode = body.get('creation_mode') or 'native'
    compatible_mode = body.get('compatible_mode') or 'blank'
    if creation_mode not in ('native', 'compatible', 'paper'):
        raise HTTPException(422, '制卡方式无效')
    if compatible_mode not in ('blank', 'completed'):
        raise HTTPException(422, '兼容题卡样张来源无效')
    if not 1 <= len(name) <= 100 or len(subject_name) > 40 or len(grade_name) > 40 or len(description) > 2000:
        raise HTTPException(422, '请填写100字以内的题卡标题与有效说明')
    raw_def = body.get('definition')
    definition = (
        _clean_definition(raw_def, name)
        if isinstance(raw_def, dict)
        else _default_definition(name, creation_mode=creation_mode, compatible_mode=compatible_mode)
    )
    now = time.time()
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        target_project_id, target_project_name = _resolve_target_project(db, body.get('target_project_id'))
        try:
            authorized_assets(db,asset_ids(definition),current,for_template=True)
        except (ValueError, KeyError, TypeError) as err:
            raise HTTPException(422, str(err))
        record = build_teacher_template_record(
            name=definition['name'],
            definition=definition,
            current=current,
            subject_name=subject_name,
            grade_name=grade_name,
            tags=tags,
            target_project_id=target_project_id,
            target_project_name=target_project_name,
            description=description,
            creation_mode=creation_mode,
            collaboration=_collaboration(db, body, current),
            now=now,
        )
        return _serialize(put(db, 'teacher-templates', record, current['id']), current, db=db)


def build_teacher_template_record(
    *,
    name: str,
    definition: dict,
    current: dict,
    record_id: str | None = None,
    subject_name: str = '',
    grade_name: str = '',
    tags: list[str] | None = None,
    target_project_id: str | None = None,
    target_project_name: str = '',
    description: str = '',
    creation_mode: str | None = None,
    collaboration: dict | None = None,
    copied_from_id: str | None = None,
    copied_from_name: str | None = None,
    now: float | None = None,
) -> dict:
    """Construct a complete teacher-template draft record shared by create, duplicate, and restore flows."""
    ts = time.time() if now is None else now
    collab = collaboration if isinstance(collaboration, dict) else {
        'collaborator_ids': [],
        'collaborator_names': [],
        'confirmed_ids': [],
    }
    record = {
        'id': record_id or str(uuid4()),
        'owner_id': current['id'],
        'owner_name': current.get('name') or current.get('username') or '',
        'owner_username': current.get('username') or '',
        **collab,
        'version': 1,
        'creation_mode': creation_mode or ('compatible' if (definition or {}).get('external_sheet') else 'native'),
        'name': name,
        'subject_name': str(subject_name or '').strip(),
        'grade_name': str(grade_name or '').strip(),
        'tags': list(tags or []),
        'target_project_id': target_project_id or None,
        'target_project_name': str(target_project_name or '').strip() if target_project_id else '',
        'description': str(description or '').strip(),
        'status': 'draft',
        'share_token': secrets.token_urlsafe(12),
        'review_note': '',
        'submitted_at': None,
        'created_at': ts,
        'updated_at': ts,
        'adopted_template_id': None,
        'adopted_group_id': None,
        'definition': definition,
    }
    if copied_from_id:
        record['copied_from_id'] = copied_from_id
    if copied_from_name:
        record['copied_from_name'] = copied_from_name
    return record


def _edited_card(db, row, body, current):
    updated = dict(row)
    if 'subject_name' in body:
        subject_name = str(body.get('subject_name') or '').strip()
        if len(subject_name) > 40:
            raise HTTPException(422, '学科名称过长')
        updated['subject_name'] = subject_name
    if 'grade_name' in body:
        grade_name = str(body.get('grade_name') or '').strip()
        if len(grade_name) > 40:
            raise HTTPException(422, '年级名称过长')
        updated['grade_name'] = grade_name
    if 'target_project_id' in body:
        target_project_id, target_project_name = _resolve_target_project(db, body.get('target_project_id'))
        updated['target_project_id'] = target_project_id
        updated['target_project_name'] = target_project_name
    if 'tags' in body:
        updated['tags'] = _clean_tags(body.get('tags'))
    if 'description' in body:
        description = str(body.get('description') or '').strip()
        if len(description) > 2000:
            raise HTTPException(422, '说明不能超过2000字')
        updated['description'] = description

    raw_def = body.get('definition')
    if isinstance(raw_def, dict):
        fallback = str(body.get('name') or row.get('name') or '未命名题卡')
        clean = _clean_definition(raw_def, fallback, previous=row.get('definition') or {})
        ids = [q.get('id') for q in clean['questions']]
        if any(not isinstance(i, str) or not i for i in ids) or len(ids) != len(set(ids)):
            raise HTTPException(422, '请核对重复或缺失的题目标识')
        numbers = [num for q in clean['questions'] for num in question_all_numbers(q)]
        num_keys = [question_number_str(n) for n in numbers]
        if any(not is_valid_question_number(n) for n in numbers) or (row.get('status') not in EDITABLE and len(num_keys) != len(set(num_keys))):
            raise HTTPException(422, '题号须为正整数或小数形式（如 1.1）且互不重复，请调整后再保存')
        try:
            authorized_assets(db,asset_ids(clean),current,for_template=True)
        except (ValueError, KeyError, TypeError) as err:
            raise HTTPException(422, str(err))
        updated['definition'] = clean
        updated['name'] = clean['name']
    elif 'name' in body:
        name = str(body.get('name') or '').strip()
        if not 1 <= len(name) <= 100:
            raise HTTPException(422, '请填写100字以内的题卡标题')
        updated['name'] = name
        updated['definition'] = {**(row.get('definition') or {}), 'name': name}
    return updated


@router.put('/teacher-templates/{identifier}')
def update_teacher_template(identifier: str, body: dict, current=Depends(user)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        row = require(db, identifier, 'teacher-templates')
        _check_read_access(row, current)
        if not _can_edit(row, current):
            raise HTTPException(409, '当前版本已锁定，请核对最新状态后发起修订或创建副本')
        _check_version(row, body)

        updated = _edited_card(db, row, body, current)
        joined = _participation(row, current)
        if updated != row:
            updated['confirmed_ids'] = []
            if row['status'] == 'submitted':
                _check_submission(db, updated, current)
                updated.update(submitted_at=time.time(), submission_count=row.get('submission_count', 1) + 1)
        changed = updated != row
        if changed or joined:
            row = _save(db, updated, current, **joined)
        if changed:
            create_snapshot(
                db,
                scope='teacher',
                target_id=row['id'],
                definition=row.get('definition') or {},
                meta=_teacher_meta_snapshot(row),
                trigger='save',
                actor=current,
                dedupe=True,
            )
        return _serialize(row, current, db=db)


@router.put('/teacher-templates/{identifier}/meta')
def update_teacher_template_meta(identifier: str, body: dict, current=Depends(admin)):
    """Allow administrators to edit tag and catalog metadata of any active card without altering review status."""
    payload = body or {}
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        row = require(db, identifier, 'teacher-templates')
        if row.get('status') == 'superseded':
            raise HTTPException(409, '历史已更新版本不支持编辑属性')
        _check_version(row, payload)
        updated = dict(row)
        if 'name' in payload:
            name = str(payload.get('name') or '').strip()
            if not 1 <= len(name) <= 100:
                raise HTTPException(422, '请填写100字以内的题卡标题')
            updated['name'] = name
            updated['definition'] = {**(row.get('definition') or {}), 'name': name}
        if 'subject_name' in payload:
            subject_name = str(payload.get('subject_name') or '').strip()
            if len(subject_name) > 40:
                raise HTTPException(422, '学科名称过长')
            updated['subject_name'] = subject_name
        if 'grade_name' in payload:
            grade_name = str(payload.get('grade_name') or '').strip()
            if len(grade_name) > 40:
                raise HTTPException(422, '年级名称过长')
            updated['grade_name'] = grade_name
        if 'target_project_id' in payload:
            target_project_id, target_project_name = _resolve_target_project(db, payload.get('target_project_id'))
            updated['target_project_id'] = target_project_id
            updated['target_project_name'] = target_project_name
        if 'tags' in payload:
            updated['tags'] = _clean_tags(payload.get('tags'))
        if 'description' in payload:
            description = str(payload.get('description') or '').strip()
            if len(description) > 2000:
                raise HTTPException(422, '说明不能超过2000字')
            updated['description'] = description
        if updated != row:
            row = _save(db, updated, current)
        return _serialize(row, current, db=db)


@router.delete('/teacher-templates/{identifier}')
def delete_teacher_template(identifier: str, expected_version: int | None = None, current=Depends(user)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        row = require(db, identifier, 'teacher-templates')
        _check_read_access(row, current)
        if not _can_delete(row, current):
            raise HTTPException(403, '请联系管理员删除这张题卡')
        if expected_version is not None:
            _check_version(row, {'expected_version': expected_version})
        db.execute('UPDATE objects SET deleted=1 WHERE id=?', (identifier,))
        db.execute(
            'INSERT INTO audit(id,actor,action,object_id,body) SELECT ?,?,?,?,body FROM objects WHERE id=?',
            (str(uuid4()), current['id'], 'delete', identifier, identifier),
        )
        return {'status': 'deleted'}


def _check_submission(db, row, current):
    definition = row.get('definition') or {}
    errors = issues(definition, complete=True, require_answers=False)
    if errors:
        raise HTTPException(422, '提交审核前请完善以下内容：' + '；'.join(errors))
    try:
        authorized_assets(db, asset_ids(definition), current, for_template=True)
    except (ValueError, KeyError, TypeError) as err:
        raise HTTPException(422, str(err))


def _author_row(db, identifier, body, current):
    row = require(db, identifier, 'teacher-templates')
    if current['id'] not in _members(row):
        raise HTTPException(403, '仅制卡教师可以执行此操作')
    _check_version(row, body)
    return row


@router.post('/teacher-templates/{identifier}/confirm')
def confirm_teacher_template(identifier: str, body: dict, current=Depends(user)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        row = _author_row(db, identifier, body, current)
        if not row.get('collaborator_ids') or row['status'] not in EDITABLE:
            raise HTTPException(409, '请选择可编辑的协作题卡')
        confirmed = row.get('confirmed_ids', [])
        if current['id'] not in confirmed:
            row = _save(db, row, current, confirmed_ids=[*confirmed, current['id']], **_participation(row, current))
        return _serialize(row, current, db=db)


def _active_revision(db, identifier, version=None):
    revisions = find(db, 'teacher-templates', source_id=identifier)
    return next((r for r in revisions if r['status'] in EDITABLE
                 and (version is None or r.get('source_version') == version)), None)


@router.post('/teacher-templates/{identifier}/revise')
def revise_teacher_template(identifier: str, body: dict, current=Depends(user)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        row = _author_row(db, identifier, body, current)
        if not _can_revise(row, current):
            raise HTTPException(409, '请核对当前题卡状态')
        # One shared working copy even if two authors start a revision together.
        source_version = row.get('version', 1)
        existing = _active_revision(db, identifier, None if row.get('collaborator_ids') else source_version)
        if existing:
            if body.get('pending'):
                raise HTTPException(409, '已有修订草稿，请先核对并保留本地修改')
            if joined := _participation(existing, current):
                existing = _save(db, existing, current, **joined)
            return _serialize(existing, current, db=db)
        if isinstance(body.get('pending'), dict):
            row = _edited_card(db, row, body['pending'], current)
        now = time.time()
        shared_revision = row.get('collaborator_ids') and row['status'] in PENDING
        fields = ('owner_id', 'owner_name', 'owner_username', 'collaborator_ids', 'collaborator_names',
                  'subject_name', 'grade_name', 'tags', 'description', 'assigned_by', 'assigned_by_name', 'assigned_at',
                  'target_group_id', 'target_project_id', 'target_project_name', 'target_subject_name',
                  'target_grade_name', 'target_group_name')
        name = row['name'] if shared_revision else row['name'][:95] + '（副本）'
        draft = {
            **{key: row[key] for key in fields if key in row},
            'id': str(uuid4()), 'source_id': identifier, 'source_version': source_version, 'created_by': current['id'],
            'name': name, 'definition': {**row['definition'], 'name': name},
            'status': 'draft', 'version': 1, 'confirmed_ids': [], 'review_note': '',
            'share_token': secrets.token_urlsafe(12), 'submitted_at': None,
            'created_at': now, 'updated_at': now, 'adopted_template_id': None, 'adopted_group_id': None,
        }
        return _serialize(put(db, 'teacher-templates', draft, current['id']), current, db=db)


@router.post('/teacher-templates/{identifier}/duplicate', status_code=201)
def duplicate_teacher_template(identifier: str, current=Depends(user)):
    """Create an independent editable draft copy owned by the caller."""
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        row = require(db, identifier, 'teacher-templates')
        if not _can_duplicate(row, current):
            raise HTTPException(403, '无权复制此题卡')
        base_name = str(row.get('name') or '未命名题卡').strip()
        copy_name = (base_name if base_name.endswith('（副本）') else base_name[:95] + '（副本）')[:100]
        raw_def = deepcopy(row.get('definition') or _default_definition(copy_name))
        raw_def['id'] = str(uuid4())
        raw_def['name'] = copy_name
        definition = _clean_definition(raw_def, copy_name, previous=row.get('definition') or {})
        try:
            authorized_assets(db, asset_ids(definition), current, for_template=True)
        except (ValueError, KeyError, TypeError) as err:
            raise HTTPException(422, str(err))
        now = time.time()
        record = build_teacher_template_record(
            name=copy_name,
            definition=definition,
            current=current,
            subject_name=row.get('subject_name', ''),
            grade_name=row.get('grade_name') or row.get('adopted_grade_name') or row.get('target_grade_name') or '',
            tags=list(row.get('tags') or []),
            target_project_id=row.get('target_project_id'),
            target_project_name=row.get('target_project_name', ''),
            description=row.get('description', ''),
            creation_mode=row.get('creation_mode') or ('compatible' if definition.get('external_sheet') else 'native'),
            copied_from_id=row['id'],
            copied_from_name=base_name,
            now=now,
        )
        return _serialize(put(db, 'teacher-templates', record, current['id']), current, db=db)


@router.post('/teacher-templates/{identifier}/submit')
def submit_teacher_template(identifier: str, body: dict, current=Depends(user)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        row = _author_row(db, identifier, body, current)
        if row['status'] not in EDITABLE:
            raise HTTPException(409, '当前题卡已推送，请核对最新版本')
        if row.get('collaborator_ids') and set(row.get('confirmed_ids', [])) != set(_members(row)):
            raise HTTPException(409, '请等全体制卡教师确认完成后再推送')
        _check_submission(db, row, current)
        # Preserve the submitted version until the authors explicitly push its replacement.
        if row.get('source_id') and row.get('collaborator_ids'):
            prior = get(db, row['source_id'], 'teacher-templates')
            if prior and prior['status'] in PENDING:
                _save(db, prior, current, status='superseded', superseded_by=row['id'])
        saved = _save(db, row, current, status='submitted', submitted_at=time.time(),
                      submission_count=row.get('submission_count', int(bool(row.get('submitted_at')))) + 1,
                      review_note='')
        create_snapshot(
            db,
            scope='teacher',
            target_id=saved['id'],
            definition=saved.get('definition') or {},
            meta=_teacher_meta_snapshot(saved),
            trigger='submit',
            label='推送审核',
            actor=current,
            dedupe=False,
        )
        return _serialize(saved, current, db=db)


@router.post('/teacher-templates/{identifier}/approve')
def approve_teacher_template(identifier: str, body: dict, current=Depends(admin)):
    """Mark a card as approved (usable) without binding it to an exam project yet."""
    payload = body or {}
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        row = require(db, identifier, 'teacher-templates')
        _check_version(row, payload)
        if not _can_approve(row, current):
            raise HTTPException(409, '请先锁定题卡后再执行审核通过')
        _check_submission(db, row, current)
        saved = _save(
            db, row, current,
            status='approved',
            reviewed_at=time.time(),
            reviewed_by=current['id'],
            review_note='',
        )
        create_snapshot(
            db,
            scope='teacher',
            target_id=saved['id'],
            definition=saved.get('definition') or {},
            meta=_teacher_meta_snapshot(saved),
            trigger='approve',
            label='审核通过',
            actor=current,
            dedupe=False,
        )
        return _serialize(saved, current, db=db)


@router.post('/teacher-templates/{identifier}/reject')
def reject_teacher_template(identifier: str, body: dict, current=Depends(admin)):
    reason = str(body.get('reason') or '').strip()
    if len(reason) > 500:
        raise HTTPException(422, '退回原因不能超过500字')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        row = require(db, identifier, 'teacher-templates')
        _check_version(row, body)
        if row['status'] != 'reviewing':
            raise HTTPException(409, '请先查看并锁定题卡，再退回修改')
        changes = dict(status='rejected', review_note=reason or '管理员退回修改',
                       reviewed_at=time.time(), reviewed_by=current['id'], confirmed_ids=[])
        revision = _active_revision(db, identifier) if row.get('collaborator_ids') else None
        if revision:
            _save(db, revision, current, **changes)
            saved = _save(db, row, current, status='superseded', superseded_by=revision['id'])
        else:
            saved = _save(db, row, current, **changes)
        return _serialize(saved, current, db=db)


def _resolve_adopt_group(db, body: dict, entry: dict, card_name: str, actor: str):
    group_id = body.get('group_id')
    if group_id:
        group = require(db, group_id, 'groups')
        if group.get('frozen'):
            raise HTTPException(409, RESULTS_REVIEW_GUIDE + '也可以选择其他题卡。')
        subject = get(db, group.get('subject_id'), 'subjects')
        project = get(db, subject.get('project_id'), 'projects') if subject else None
        return group, subject, project

    project_id = body.get('project_id')
    project_name = str(body.get('project_name') or '').strip()
    subject_id = body.get('subject_id')
    grade_id = body.get('grade_id')
    grade_name = str(body.get('grade_name') or '').strip()

    # Preserve legacy single-subject default-group adoption when neither project nor grade is specified.
    if subject_id and not project_id and not project_name and not grade_id and not grade_name:
        group = default_group(db, subject_id, actor)
        if group.get('frozen'):
            raise HTTPException(409, RESULTS_REVIEW_GUIDE + '也可以选择其他题卡。')
        subject = get(db, group.get('subject_id'), 'subjects')
        project = get(db, subject.get('project_id'), 'projects') if subject else None
        return group, subject, project

    if not project_id and not project_name and not subject_id:
        raise HTTPException(422, '请选择目标考试项目或已有题卡')

    if project_id:
        project = require(db, project_id, 'projects')
        if project.get('category', 'exam') != 'exam':
            raise HTTPException(422, '教师题卡仅可采用到考试项目')
    elif project_name:
        if not 1 <= len(project_name) <= 100:
            raise HTTPException(422, '请填写100字以内考试项目名称')
        project = put(db, 'projects', {
            'name': project_name,
            'category': 'exam',
            'status': 'draft',
            'school_tags': [],
            'exam_status_mode': 'auto',
            'created_at': time.time(),
        }, actor)
    else:
        subject_row = require(db, subject_id, 'subjects')
        project = require(db, subject_row['project_id'], 'projects')
        if project.get('category', 'exam') != 'exam':
            raise HTTPException(422, '教师题卡仅可采用到考试项目')

    if grade_id:
        grade = require(db, grade_id, 'grades')
        if grade.get('archived'):
            raise HTTPException(422, '年级已停用')
    elif grade_name:
        grade = grade_by_name(db, grade_name, actor)
        if grade.get('archived'):
            raise HTTPException(422, '年级已停用，请选择或新建其他年级')
    else:
        raise HTTPException(422, '请选择或填写适用年级')

    if subject_id:
        subject = require(db, subject_id, 'subjects')
        if subject.get('project_id') != project['id']:
            raise HTTPException(422, '所选科目不属于目标考试项目')
    else:
        subject_name = str(body.get('subject_name') or entry.get('subject_name') or '').strip()
        if not 1 <= len(subject_name) <= 100:
            raise HTTPException(422, '请选择或填写100字以内学科名称')
        tag = subject_tag(db, subject_name, actor)
        subject = next(
            (s for s in find(db, 'subjects', project_id=project['id'])
             if s.get('subject_tag_id') == tag['id'] or s.get('name') == tag['name']),
            None,
        )
        if not subject:
            subject = put(db, 'subjects', {
                'project_id': project['id'],
                'name': tag['name'],
                'subject_tag_id': tag['id'],
                'group_mode': 'custom',
                'grade_ids': [grade['id']],
            }, actor)

    grade_ids = list(subject.get('grade_ids') or [])
    if grade['id'] not in grade_ids:
        subject = put(db, 'subjects', {**subject, 'grade_ids': [*grade_ids, grade['id']]}, actor)

    group_name = str(body.get('group_name') or card_name).strip()
    if not 1 <= len(group_name) <= 100:
        raise HTTPException(422, '请填写100字以内题卡标题')
    group = put(db, 'groups', {
        'subject_id': subject['id'],
        'name': group_name,
        'grade_id': grade['id'],
        'roster_mode': 'open',
        'conversion_mode': 'none',
        'conversion_id': None,
        'template_id': None,
    }, actor)
    return group, subject, project


@router.post('/teacher-templates/{identifier}/adopt')
def adopt_teacher_template(identifier: str, body: dict, current=Depends(admin)):
    payload = body or {}
    publish_now = bool(payload.get('publish'))
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        entry = require(db, identifier, 'teacher-templates')
        _check_version(entry, payload)
        if not _can_adopt(entry, current):
            raise HTTPException(409, '请在教师推送后查看并锁定题卡，再采用该版本')
        raw_entry_def = entry.get('definition') or {}
        definition = deepcopy(raw_entry_def)
        try:
            authorized_assets(db, asset_ids(definition), current, for_template=True)
        except (ValueError, KeyError, TypeError) as err:
            raise HTTPException(422, str(err))
        for q in definition.get('questions', []):
            q.pop('id', None)
        name = str(payload.get('name') or entry.get('name') or definition.get('name') or '未命名题卡').strip()
        if not 1 <= len(name) <= 100:
            raise HTTPException(422, '请填写100字以内题卡标题')
        group, subject, project = _resolve_adopt_group(db, payload, entry, name, current['id'])
        is_external = 'external_sheet' in definition
        definition.update(
            id=str(uuid4()),
            name=name,
            group_id=group['id'],
            revision=0,
            status='draft',
            draft_version=1,
            layout_version=3 if is_external else 4,
            source_teacher_template_id=identifier,
        )
        if is_external:
            definition['notice_template'] = 'none'
            definition['auto_subjective_layout'] = False
            definition['uniform_subjective'] = False
            definition['external_trials'] = deepcopy(raw_entry_def.get('external_trials') or {})
        else:
            definition.setdefault('notice_template', 'standard-v1')
        from .richtext import sanitize_template_html
        apply_sheet_defaults(definition)
        prepare_questions(definition)
        sanitize_template_html(definition)
        ensure_objective_groups(definition, repack=False)
        if publish_now:
            from .templates import require_replaceable
            require_replaceable(db, group['id'])
            errors = issues(definition, complete=True, require_answers=False)
            if errors:
                raise HTTPException(422, '无法立即发布：' + '；'.join(errors))
            if definition.get('external_sheet'):
                from .compatible_templates import trials_current
                if not trials_current(definition):
                    raise HTTPException(422, '兼容题卡需先完成逐面试扫并核对结果后才能直接发布')
            versions = find(db, 'templates', group_id=group['id'])
            if group.get('template_id'):
                previous = require(db, group['template_id'], 'templates')
                put(db, 'templates', {**previous, 'status': 'superseded'}, current['id'])
            definition.update(
                status='published',
                revision=max((v.get('revision', 0) for v in versions), default=0) + 1,
            )
        saved_template = put(db, 'templates', definition, current['id'])
        if publish_now:
            group = put(db, 'groups', {**group, 'template_id': saved_template['id']}, current['id'])

        adopted_grade = get(db, group.get('grade_id'), 'grades') if group.get('grade_id') else None
        adopt_grade_name = (
            (adopted_grade.get('name') if adopted_grade else '')
            or str(payload.get('grade_name') or '').strip()
            or entry.get('grade_name')
            or ''
        )
        adopt_subject_name = (subject.get('name') if subject else '') or entry.get('subject_name') or ''
        saved_entry = _save(
            db, entry, current,
            status='approved',
            adopted_template_id=saved_template['id'],
            adopted_group_id=group['id'],
            adopted_group_name=group.get('name', ''),
            adopted_project_id=project['id'] if project else None,
            adopted_project_name=project.get('name', '') if project else '',
            adopted_subject_name=adopt_subject_name,
            adopted_grade_name=adopt_grade_name,
            grade_name=entry.get('grade_name') or adopt_grade_name,
            subject_name=entry.get('subject_name') or adopt_subject_name,
            reviewed_at=entry.get('reviewed_at') or time.time(),
            reviewed_by=entry.get('reviewed_by') or current['id'],
            review_note='',
        )
        adopt_target_label = f"{project['name']} · {group.get('name', '')}" if project else group.get('name', '')
        create_snapshot(
            db,
            scope='teacher',
            target_id=saved_entry['id'],
            definition=saved_entry.get('definition') or {},
            meta=_teacher_meta_snapshot(saved_entry),
            trigger='adopt',
            label=f"采用到考试：{adopt_target_label}".strip('：'),
            actor=current,
            dedupe=False,
        )
        create_snapshot(
            db,
            scope='template',
            target_id=saved_template['id'],
            group_id=group['id'],
            definition=saved_template,
            trigger='adopt',
            label=f"从教师题卡「{saved_entry.get('name', '')}」采用生成",
            actor=current,
            dedupe=False,
        )
        return {
            'template': saved_template,
            'teacher_template': _serialize(saved_entry, current, db=db),
            'group': group,
            'subject': subject,
            'project': project,
            'published': publish_now,
        }


def _check_teacher_draft(db, identifier: str, current: dict, *, write: bool = True):
    row = require(db, identifier, 'teacher-templates')
    _check_read_access(row, current)
    if write and not _can_edit(row, current):
        raise HTTPException(403, '当前无权编辑此题卡或题卡已锁定')
    return row


@router.post('/teacher-templates/{identifier}/compatible/reference')
def teacher_compatible_reference(
    identifier: str,
    files: list[UploadFile] = File(),
    paper: str = Form(),
    rotation: int = Form(0),
    corners: str = Form(''),
    combine: bool = Form(False),
    already_corrected: bool = Form(False),
    apply_grayscale: bool = Form(True),
    source_only: bool = Form(False),
    corner_sets: str = Form(''),
    current=Depends(user),
):
    from .compatible_templates import process_reference
    with connect() as db:
        _check_teacher_draft(db, identifier, current, write=True)
    return process_reference(
        files=files, paper=paper, rotation=rotation, corners=corners, combine=combine,
        already_corrected=already_corrected, apply_grayscale=apply_grayscale,
        source_only=source_only, corner_sets=corner_sets, anonymous=False, statistics=False,
    )


@router.post('/teacher-templates/{identifier}/compatible/anchor')
def teacher_compatible_anchor(
    identifier: str,
    file: UploadFile = File(),
    box: str = Form(),
    paper: str = Form(),
    tighten: bool = Form(True),
    current=Depends(user),
):
    from .compatible_templates import process_anchor
    with connect() as db:
        _check_teacher_draft(db, identifier, current, write=True)
    return process_anchor(file=file, box=box, paper=paper, tighten=tighten)


@router.post('/teacher-templates/{identifier}/compatible/reextract-anchors')
def teacher_compatible_reextract_anchors(
    identifier: str,
    file: UploadFile = File(),
    boxes: str = Form(),
    paper: str = Form(),
    tighten: bool = Form(True),
    lenient: bool = Form(False),
    ensure_distinctive: bool = Form(True),
    avoid_boxes: str = Form(''),
    current=Depends(user),
):
    from .compatible_templates import process_reextract_anchors
    with connect() as db:
        _check_teacher_draft(db, identifier, current, write=True)
    return process_reextract_anchors(
        file=file, boxes=boxes, paper=paper, tighten=tighten, lenient=lenient,
        ensure_distinctive=ensure_distinctive, avoid_boxes=avoid_boxes,
    )


@router.post('/teacher-templates/{identifier}/compatible/rectify')
def teacher_compatible_rectify(
    identifier: str,
    file: UploadFile = File(),
    paper: str = Form(),
    corners: str = Form(''),
    anchors: str = Form(''),
    apply_grayscale: bool = Form(True),
    detect_regions: bool = Form(True),
    already_rectified: bool = Form(False),
    current=Depends(user),
):
    from .compatible_templates import process_rectify
    with connect() as db:
        _check_teacher_draft(db, identifier, current, write=True)
    return process_rectify(
        file=file, paper=paper, corners=corners, anchors=anchors,
        apply_grayscale=apply_grayscale, detect_regions=detect_regions,
        already_rectified=already_rectified, anonymous=False, statistics=False,
    )


@router.post('/teacher-templates/{identifier}/compatible/trial')
def teacher_compatible_trial(
    identifier: str,
    file: UploadFile = File(),
    side: str = Form(),
    current=Depends(user),
):
    import subprocess
    import cv2
    from . import omr, statistics_sheet
    from .compatible_templates import fingerprint, input_pages, picture, prep_dimensions, read_file
    from .omr import absent_mark, recognize
    with connect() as db:
        row = _check_teacher_draft(db, identifier, current, write=True)
    definition = deepcopy(row.get('definition') or {})
    if not omr.profile(definition) or side not in ('front', 'back')[:definition.get('sides', 1)]:
        raise HTTPException(422, '请选择兼容题卡中的有效纸面')
    errors = issues(definition, complete=True, require_answers=False)
    if errors:
        raise HTTPException(422, '；'.join(errors))
    try:
        images = input_pages(read_file(file), *prep_dimensions(definition['paper']))
        if len(images) != 1:
            raise ValueError('试扫时请逐面上传样张')
        normalized, candidate, selections = recognize(images[0], definition, side)
        missing = absent_mark(normalized, side, definition)
        if side == 'front' and statistics_sheet.uses_candidate_number(definition) and omr.profile(definition)['mode'] == 'completed' and (not candidate or '?' in candidate):
            raise ValueError('试扫件存在无法识读的考号，请核对考号格或使用填涂清晰的试扫件')
    except (ValueError, OSError, cv2.error, subprocess.SubprocessError) as error:
        raise HTTPException(422, str(error)) from error
    signature = fingerprint(definition)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        latest = _check_teacher_draft(db, identifier, current, write=True)
        latest_def = deepcopy(latest.get('definition') or {})
        if fingerprint(latest_def) != signature:
            raise HTTPException(409, '试扫期间题卡已修改，请按最新配置重试')
        latest_def['external_trials'] = {**(latest_def.get('external_trials') or {}), side: signature}
        saved = _save(db, latest, current, definition=latest_def)
    return JSONResponse({
        'image': picture(normalized, '.jpg'),
        'candidate': candidate,
        'selections': selections,
        'absent': missing,
        'teacher_template': _serialize(saved, current, db=db),
    }, headers={'Cache-Control': 'private, no-store'})


@router.post('/teacher-templates/{identifier}/paper-layout')
def teacher_paper_layout(identifier: str, body: dict, current=Depends(user)):
    from .paper_ai_layout import build_paper_draft
    payload = body or {}
    spec = payload.get('spec')
    if not isinstance(spec, dict):
        raise HTTPException(422, '请提交结构化原卷题卡 JSON 配置')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        row = _check_teacher_draft(db, identifier, current, write=True)
        _check_version(row, payload)
        base_def = deepcopy(row.get('definition') or _default_definition(row.get('name', '未命名题卡')))
        base_def.pop('external_sheet', None)
        base_def.pop('external_trials', None)
        try:
            draft, warnings = build_paper_draft(base_def, spec)
        except (ValueError, KeyError, TypeError, TemplateValidationError) as error:
            raise HTTPException(422, str(error)) from error
        clean = _clean_definition(draft, row.get('name', '未命名题卡'))
        saved = _save(
            db,
            row,
            current,
            definition=clean,
            name=clean['name'],
            **_participation(row, current),
        )
        return {'teacher_template': _serialize(saved, current, db=db), 'warnings': warnings}


def _teacher_meta_snapshot(row: dict) -> dict:
    return {
        'name': row.get('name', ''),
        'subject_name': row.get('subject_name', ''),
        'grade_name': row.get('grade_name', ''),
        'tags': list(row.get('tags') or []),
        'description': row.get('description', ''),
        'target_project_id': row.get('target_project_id'),
        'target_project_name': row.get('target_project_name', ''),
    }


@router.get('/teacher-templates/{identifier}/snapshots')
def teacher_template_snapshots(identifier: str, current=Depends(user)):
    with connect() as db:
        row = require(db, identifier, 'teacher-templates')
        _check_read_access(row, current)
        return list_snapshots(db, scope='teacher', target_id=identifier)


@router.post('/teacher-templates/{identifier}/snapshots', status_code=201)
def create_teacher_template_snapshot(identifier: str, body: dict | None = None, current=Depends(user)):
    payload = body or {}
    label = str(payload.get('label') or payload.get('note') or '').strip()
    branch = str(payload.get('branch') or '').strip()[:32] or None
    if len(label) > 80:
        raise HTTPException(422, '提交说明不能超过80字')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        row = require(db, identifier, 'teacher-templates')
        _check_read_access(row, current)
        if current['role'] != 'admin' and current['id'] not in _members(row):
            raise HTTPException(403, '无权为该题卡创建版本提交')
        snap = create_snapshot(
            db,
            scope='teacher',
            target_id=identifier,
            definition=row.get('definition') or {},
            meta=_teacher_meta_snapshot(row),
            trigger='manual',
            label=label or '手动提交',
            actor=current,
            dedupe=False,
            branch=branch,
        )
        return {k: v for k, v in snap.items() if k != 'definition'}


@router.get('/teacher-templates/{identifier}/snapshots/{snapshot_id}/diff')
def diff_teacher_template_snapshot(identifier: str, snapshot_id: str, base_id: str | None = None, current=Depends(user)):
    with connect() as db:
        row = require(db, identifier, 'teacher-templates')
        _check_read_access(row, current)
        target = get_snapshot(db, snapshot_id, scope='teacher', target_id=identifier)
        resolved_base_id = base_id or target.get('parent_id')
        if not resolved_base_id:
            all_snaps = list_snapshots(db, scope='teacher', target_id=identifier)
            row_meta = next((s for s in all_snaps if s['id'] == snapshot_id), None)
            resolved_base_id = row_meta.get('parent_id') if row_meta else None
        base_def = None
        if resolved_base_id:
            base = get_snapshot(db, resolved_base_id, scope='teacher', target_id=identifier)
            base_def = base.get('definition') or {}
        return {
            'base_id': resolved_base_id,
            'target_id': snapshot_id,
            'diff': diff_snapshots(base_def, target.get('definition') or {}),
        }


@router.post('/teacher-templates/{identifier}/snapshots/{snapshot_id}/restore')
def restore_teacher_template_snapshot(identifier: str, snapshot_id: str, body: dict | None = None, current=Depends(user)):
    payload = body or {}
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        row = require(db, identifier, 'teacher-templates')
        _check_read_access(row, current)
        if not _can_edit(row, current):
            raise HTTPException(409, '当前题卡状态已锁定，不可直接恢复，请先发起修订或复制副本')
        if payload.get('expected_version') is not None or payload.get('expected_updated_at') is not None:
            _check_version(row, payload)
        snap = get_snapshot(db, snapshot_id, scope='teacher', target_id=identifier)
        snap_def = deepcopy(snap.get('definition') or {})
        restored_name = str(snap_def.get('name') or row.get('name') or '未命名题卡').strip()[:100] or '未命名题卡'
        restored_def = _clean_definition(snap_def, restored_name, previous=row.get('definition') or {})
        try:
            authorized_assets(db, asset_ids(restored_def), current, for_template=True)
        except (ValueError, KeyError, TypeError) as err:
            raise HTTPException(422, str(err))
        create_snapshot(
            db,
            scope='teacher',
            target_id=identifier,
            definition=row.get('definition') or {},
            meta=_teacher_meta_snapshot(row),
            trigger='restore_backup',
            label=f"恢复到 v{snap.get('version_number', '?')} 前自动备份",
            actor=current,
            dedupe=True,
        )
        saved = _save(
            db,
            row,
            current,
            definition=restored_def,
            name=restored_def['name'],
            confirmed_ids=[],
            **_participation(row, current),
        )
        branch_name = str(payload.get('branch') or '').strip()[:32] or None
        create_snapshot(
            db,
            scope='teacher',
            target_id=identifier,
            definition=saved.get('definition') or restored_def,
            meta=_teacher_meta_snapshot(saved),
            trigger='branch' if branch_name else 'checkout',
            label=(f"从 v{snap.get('version_number', '?')} 建分支「{branch_name}」" if branch_name else f"检出 v{snap.get('version_number', '?')}"),
            actor=current,
            dedupe=False,
            parent_id=snap['id'],
            branch=branch_name or snap.get('branch') or 'main',
        )
        return _serialize(saved, current, db=db)


@router.get('/teacher-templates/{identifier}/pdf')
def print_teacher_template(identifier: str, inline: bool = False, current=Depends(user)):
    with connect() as db:
        entry = require(db, identifier, 'teacher-templates')
        _check_read_access(entry, current)
        authorized_assets(db,asset_ids(entry.get('definition') or {}),current,for_template=True)
        from .template_version_settings import finalize_export_stamp_for_pdf, prepare_export_stamp_for_pdf
        status_map = {
            'draft': '教师草稿(未发布)',
            'submitted': '待审稿(未发布)',
            'reviewing': '审核中(未发布)',
            'approved': '教师已审(未发布)',
            'rejected': '已退回(未发布)',
        }
        status_label = status_map.get(entry.get('status') or 'draft', '教师制卡(未发布)')
        definition = deepcopy(entry.get('definition') or {})
        definition.update(id=entry['id'], revision=0, layout_version=4)
        stamp_text, prepared = prepare_export_stamp_for_pdf(
            db,
            scope='teacher',
            target_id=entry['id'],
            group_id=entry.get('adopted_group_id'),
            definition=definition,
            meta=_teacher_meta_snapshot(entry),
            status_label=status_label,
            actor=current,
        )
    stamp_info = prepared['stamp']
    from .template_pdf import pdf as local_pdf
    try:
        content = local_pdf(definition, export_stamp={'text': stamp_text, 'code': stamp_info['code']} if stamp_text else None)
    except ValueError as error:
        raise HTTPException(422, str(error))
    if not prepared.get('reused') and prepared.get('record_snapshot'):
        with connect() as db:
            db.execute('BEGIN IMMEDIATE')
            final_stamp_text, stamp_info, needs_rerender = finalize_export_stamp_for_pdf(db, prepared, current)
        if needs_rerender:
            try:
                content = local_pdf(
                    definition,
                    export_stamp={'text': final_stamp_text, 'code': stamp_info['code']} if final_stamp_text else None,
                )
            except ValueError as error:
                raise HTTPException(422, str(error))
    # Teacher-authored cards are unpublished; always serve as inline preview links
    # so only administrators export published exam cards (preventing print version drift).
    disposition = 'inline'
    raw_name = re.sub(r'[\\/:*?"<>|]+', '-', str(entry.get('name') or 'teacher-sheet')).strip(' -') or 'teacher-sheet'
    encoded_name = quote(f'{raw_name}.pdf')
    headers = {
        'Content-Disposition': f"{disposition}; filename=teacher-sheet.pdf; filename*=UTF-8''{encoded_name}",
        'Cache-Control': 'private, no-store',
        'X-OMP-Export-Code': stamp_info['code'],
    }
    if stamp_info.get('snapshot_id'):
        headers['X-OMP-Snapshot-Id'] = stamp_info['snapshot_id']
    return Response(
        content,
        media_type='application/pdf',
        headers=headers,
    )
