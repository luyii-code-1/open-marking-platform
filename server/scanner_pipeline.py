"""Versioned metadata and ingestion for pages recognized on a registered device."""
import hashlib
import io
import json
import logging
import time
import zipfile
from string import ascii_uppercase
from uuid import UUID, uuid4
import cv2
import numpy as np
from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from .lifecycle import RESULTS_REVIEW_GUIDE
from .db import connect, find, get, objects, put
from .dependencies import require, scan_admin, scan_batch, operation_note
from .identifiers import canonical
from .lifecycle import writable
from .candidate_numbers import resolve_scanned_students, scanner_student_index
from .school import enroll_students_in_group, group_grade_ids, group_students
from .omr import ENGINE_VERSION, dimensions
from . import compatible_omr, statistics_sheet
from .storage import Storage, for_reference, local_path
from .exam_status import ExamStatusFilter, STATUS_FIELDS, project_views, filter_projects

router = APIRouter(prefix='/api/v1/scanner')
logger = logging.getLogger(__name__)
LIMIT = 30 * 1024 * 1024


def checksum(content): return hashlib.sha256(content).hexdigest()


def configuration(template):
    fields = ('id', 'name', 'paper', 'sides', 'revision', 'layout_version', 'candidate_length', 'sheet_columns', 'fiducial_mode', 'positioning_markers')
    result = {k: template[k] for k in fields if k in template}
    result['questions'] = [{k: q[k] for k in ('id', 'number', 'type', 'options', 'regions', 'choice_style') if k in q} for q in template['questions']]
    if not statistics_sheet.uses_candidate_number(template):
        result['statistics_sheet'] = True
        if template.get('statistics_mode'):
            result['candidate_length'] = 0
    if compatible_omr.profile(template):
        result['external_sheet'] = template['external_sheet']
        for question, configured in zip(template['questions'], result['questions']):
            if 'external_options' in question:
                configured['external_options'] = question['external_options']
    return result


def config_hash(template):
    return checksum(json.dumps(configuration(template), sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode())


def scanner_template(template):
    value = configuration(template)
    if template.get('statistics_mode'):
        value['statistics_mode'] = True
    return value


def submission_mark_stats(db, submissions):
    """Return active subjective mark counts per submission ID (review results, completed tasks, or overrides)."""
    if not submissions:
        return {}
    ids = [s['id'] for s in submissions if s.get('id')]
    if not ids:
        return {}
    result_counts = {}
    for row in db.execute(
        'SELECT submission_id, COUNT(*) AS cnt FROM review_results WHERE submission_id=ANY(?::text[]) GROUP BY submission_id',
        (ids,),
    ):
        result_counts[row['submission_id']] = int(row['cnt'] or 0)
    task_counts = {}
    for row in db.execute(
        """SELECT json_extract(body,'$.submission_id') AS sid, COUNT(*) AS cnt
           FROM objects WHERE kind='tasks' AND deleted=0
             AND json_extract(body,'$.submission_id')=ANY(?::text[])
             AND json_extract(body,'$.status')='completed'
           GROUP BY json_extract(body,'$.submission_id')""",
        (ids,),
    ):
        task_counts[row['sid']] = int(row['cnt'] or 0)
    stats = {}
    for sub in submissions:
        sid = sub.get('id')
        if not sid:
            continue
        overrides = len(sub.get('subjective_overrides') or {})
        stats[sid] = max(result_counts.get(sid, 0), task_counts.get(sid, 0)) + overrides
    return stats


def scanner_grade_metadata(group, grade_names):
    grade_ids = group_grade_ids(group)
    return {'grade_id': group.get('grade_id'), 'grade_name': grade_names.get(group.get('grade_id'), ''),
            'grade_ids': grade_ids, 'grades': [{'id': identifier, 'name': grade_names[identifier]}
                                             for identifier in grade_ids if identifier in grade_names]}


def statistics_batch_grade(db, group, template, identifier, *, default_to_sole_grade=False):
    grade_ids = group_grade_ids(group)
    if identifier is None and default_to_sole_grade and template.get('statistics_mode') and len(grade_ids) == 1:
        identifier = grade_ids[0]
    if identifier is None:
        return None
    if (not template.get('statistics_mode') or not isinstance(identifier, str)
            or identifier not in grade_ids or get(db, identifier, 'grades') is None):
        raise HTTPException(422, '请选择此统计题卡的适用年级')
    return identifier


@router.get('/catalog')
def catalog(exam_status: ExamStatusFilter='all', school_tag: str | None = None, current=Depends(scan_admin)):
    with connect() as db:
        db.execute('BEGIN')
        subjects=objects(db,'subjects');groups=objects(db,'groups')
        projects=filter_projects(project_views(db,objects(db,'projects'),subjects,groups),exam_status,school_tag=school_tag)
        if exam_status!='all' or school_tag:
            project_ids={p['id'] for p in projects}
            subjects=[s for s in subjects if s.get('project_id') in project_ids]
            subject_ids={s['id'] for s in subjects}
            groups=[g for g in groups if g.get('subject_id') in subject_ids]
        grade_names = {g['id']: g['name'] for g in objects(db, 'grades')}
        statistics_projects = {p['id'] for p in projects if p.get('category') == 'statistics'}
        statistics_subjects = {s['id'] for s in subjects if s.get('project_id') in statistics_projects}
        return {
            'projects': [{k: p[k] for k in ('id', 'name', 'status', 'category', *STATUS_FIELDS) if k in p} for p in projects],
            'subjects': [{k: s[k] for k in ('id', 'name', 'project_id', 'default_group_id') if k in s} for s in subjects],
            'groups': [{**{k: g[k] for k in ('id', 'name', 'subject_id', 'template_id', 'frozen') if k in g},
                        'statistics_mode': g.get('subject_id') in statistics_subjects,
                        **scanner_grade_metadata(g, grade_names)} for g in groups],
        }


@router.get('/projects/{identifier}/package')
def project_package(identifier: str, capability: str = '', current=Depends(scan_admin)):
    with connect() as db:
        db.execute('BEGIN'); project = require(db, identifier, 'projects'); writable(db, 'projects', project)
        project=project_views(db,[project])[0]
        statistics = project.get('category') == 'statistics'
        if statistics and not project.get('statistics_group_id'):
            # Older scanner frontends reserve this category for the direct-entry workflow.
            project.pop('category')
        subjects = find(db, 'subjects', project_id=identifier); subject_ids = {s['id'] for s in subjects}
        groups = [g for g in objects(db, 'groups') if g.get('subject_id') in subject_ids]
        packaged = []
        candidate_flags = {}
        if 'recognition-review-1' in capability.split(','):
            # Return numbers and counts within this project. Images and page IDs stay scoped to the device.
            rows = db.execute("""
                SELECT json_extract(g.body,'$.subject_id') AS subject, json_extract(p.body,'$.candidate_number') AS number,
                       COUNT(*) AS total,
                       SUM(CASE WHEN COALESCE(json_extract(b.body,'$.scanner_device_id'),'') <> ?
                                AND COALESCE(json_extract(p.body,'$.linked_submission_id'),'')=''
                                AND json_extract(b.body,'$.status') <> 'paired' THEN 1 ELSE 0 END) AS other_pending
                FROM objects s JOIN objects g ON json_extract(g.body,'$.subject_id')=s.id
                JOIN objects b ON json_extract(b.body,'$.group_id')=g.id
                JOIN objects p ON json_extract(p.body,'$.batch_id')=b.id
                WHERE s.kind='subjects' AND s.deleted=0 AND json_extract(s.body,'$.project_id')=?
                  AND g.kind='groups' AND g.deleted=0 AND b.kind='scan-batches' AND b.deleted=0 AND p.kind='pages' AND p.deleted=0
                  AND json_extract(p.body,'$.side')='front' AND COALESCE(json_extract(p.body,'$.excluded'),'false') <> 'true'
                  AND COALESCE(json_extract(p.body,'$.superseded'),'false') <> 'true'
                GROUP BY json_extract(g.body,'$.subject_id'),json_extract(p.body,'$.candidate_number')
            """,(current.get('device_id') or current['id'],identifier))
            for row in rows:
                number = row['number']
                if number and number.isascii() and number.isdigit() and (row['total'] > 1 or row['other_pending']):
                    flags = candidate_flags.setdefault(row['subject'], {'duplicates': [], 'other_pending': []})
                    if row['total'] > 1: flags['duplicates'].append(number)
                    if row['other_pending']: flags['other_pending'].append(number)
        school_directory = {s['id']: s for s in objects(db, 'students')}
        grade_names = {g['id']: g['name'] for g in objects(db, 'grades')}
        for group in groups:
            template = get(db, group.get('template_id'), 'templates')
            if not template or template['status'] != 'published': continue
            capabilities = capability.split(',')
            if compatible_omr.profile(template) and compatible_omr.CAPABILITY not in capabilities: continue
            if not statistics_sheet.uses_candidate_number(template):
                if statistics_sheet.CAPABILITY not in capabilities: continue
                if compatible_omr.profile(template) and statistics_sheet.EXTERNAL_CAPABILITY not in capabilities:
                    project['required_scanner_capability'] = statistics_sheet.EXTERNAL_CAPABILITY
                    continue
                confirmed = find(db, 'statistics-responses', group_id=group['id'])
                packaged.append({'id': group['id'], 'name': group['name'], 'subject_id': group['subject_id'],
                                 'frozen': bool(group.get('frozen')), 'roster_mode': 'open', 'roster': [],
                                 'statistics_mode': statistics, **scanner_grade_metadata(group, grade_names),
                                 'template': scanner_template(template), 'config_sha256': config_hash(template),
                                 'confirmed_candidates': [], 'confirmed_students': 0, 'confirmed_sheets': len(confirmed),
                                 'unassigned_sheets': sum(not response.get('room_tags') for response in confirmed)})
                continue
            roster = group_students(db, group) or []
            current_ids = {s['id'] for s in roster}
            mode = group.get('roster_mode') or ('grade' if group.get('grade_id') else 'selected' if group.get('roster_id') else 'open')
            directory = school_directory
            if not group.get('grade_id') and not group.get('roster_mode') and group.get('roster_id'):
                directory = {**{s['id']: s for s in roster}, **school_directory}
            confirmed=find(db,'submissions',group_id=group['id'])
            valid=[s for s in confirmed if s.get('pages') or s.get('status')=='absent']
            mark_stats = submission_mark_stats(db, valid)
            packaged.append({'id': group['id'], 'name': group['name'], 'subject_id': group['subject_id'], 'frozen': bool(group.get('frozen')),
                             **scanner_grade_metadata(group, grade_names),
                             'statistics_mode': statistics, 'roster_mode': mode,
                             'template': {**scanner_template(template), 'notice_layout':template.get('notice_layout',1), 'notice_template':template.get('notice_template')}, 'config_sha256': config_hash(template),
                             'confirmed_candidates':sorted({s['candidate_number'] for s in valid}),
                             'scored_candidates':sorted({s['candidate_number'] for s in valid if mark_stats.get(s['id'], 0) > 0}),
                             'confirmed_students':len({s['student_id'] for s in valid}),
                             'confirmed_sheets':sum(bool(s.get('pages')) for s in valid),
                             'roster_expected_count': len(current_ids) if mode != 'open' and current_ids else 0,
                             'unassigned_sheets':sum(bool(s.get('pages')) and not s.get('room_tags') for s in valid),
                             'roster': [{'id': s['id'], 'candidate_number': s['candidate_number'],
                                         'extra_candidate_numbers': list(s.get('extra_candidate_numbers') or []),
                                         'name': s['name'], 'in_roster': s['id'] in current_ids} for s in directory.values()]})
        from .room_tags import view,progress
        rooms=[] if statistics else [{**view(db,[t])[0],**progress(db,t)} for t in find(db,'room-tags',project_id=identifier)]
        return {'protocol': 'omp-scanner-4', 'engine_version': ENGINE_VERSION,
                'room_tags':rooms, 'subject_candidate_flags':candidate_flags, 'recognition_review':True, 'duplicate_overwrite':True,
                'project': {k: project[k] for k in ('id', 'name', 'status', 'category', 'required_scanner_capability', *STATUS_FIELDS) if k in project},
                'subjects': [{k: s[k] for k in ('id', 'name', 'default_group_id') if k in s} for s in subjects], 'groups': packaged}


@router.post('/groups/{identifier}/overwrite-check')
def overwrite_check(identifier: str, body: dict, current=Depends(scan_admin)):
    """Check real-time duplicate submission and subjective mark status for same-card overwrite confirmation."""
    raw_numbers = body.get('candidate_numbers')
    if not isinstance(raw_numbers, list) or not 1 <= len(raw_numbers) <= 500 or any(not isinstance(n, str) for n in raw_numbers):
        raise HTTPException(422, '请提供有效的准考证号列表')
    numbers = list(dict.fromkeys(n.strip() for n in raw_numbers if n.strip()))
    if not numbers:
        raise HTTPException(422, '请提供有效的准考证号列表')
    with connect() as db:
        db.execute('BEGIN')
        group = require(db, identifier, 'groups')
        writable(db, 'groups', group)
        frozen = bool(group.get('frozen'))
        index = scanner_student_index(db, group)
        group_subs = [s for s in find(db, 'submissions', group_id=group['id']) if s.get('pages') or s.get('status') == 'absent']
        mark_stats = submission_mark_stats(db, group_subs)
        sub_by_student = {s['student_id']: s for s in group_subs if s.get('student_id')}
        sub_by_number = {s['candidate_number']: s for s in group_subs if s.get('candidate_number')}

        other_groups = [
            g for g in find(db, 'groups', subject_id=group['subject_id'])
            if g['id'] != group['id']
        ] if group.get('subject_id') else []
        other_group_names = {g['id']: g.get('name') or '同科其他题卡' for g in other_groups}
        matched_sids = list({index[n]['id'] for n in numbers if n in index})
        other_by_student = {}
        if other_groups and matched_sids:
            other_rows = db.execute(
                """SELECT json_extract(body,'$.student_id') AS sid, json_extract(body,'$.group_id') AS gid
                   FROM objects WHERE kind='submissions' AND deleted=0
                     AND json_extract(body,'$.group_id')=ANY(?::text[])
                     AND json_extract(body,'$.student_id')=ANY(?::text[])""",
                ([g['id'] for g in other_groups], matched_sids),
            )
            for row in other_rows:
                other_by_student[row['sid']] = other_group_names.get(row['gid'], '同科其他题卡')

        items = []
        for number in numbers:
            student = index.get(number)
            sid = student['id'] if student else None
            if sid and sid in other_by_student:
                items.append({
                    'candidate_number': number,
                    'status': 'other_group',
                    'can_overwrite': False,
                    'submission_id': None,
                    'student_name': student.get('name', ''),
                    'existing_status': '',
                    'existing_template_id': '',
                    'has_marks': False,
                    'mark_count': 0,
                    'other_group_name': other_by_student[sid],
                })
                continue
            existing = (sub_by_student.get(sid) if sid else None) or sub_by_number.get(number)
            if existing:
                marks = mark_stats.get(existing['id'], 0)
                snap_name = (existing.get('student_snapshot') or {}).get('name', '')
                items.append({
                    'candidate_number': number,
                    'status': 'same_group',
                    'can_overwrite': not frozen,
                    'submission_id': existing['id'],
                    'student_name': (student or {}).get('name') or snap_name,
                    'existing_status': existing.get('status') or '',
                    'existing_template_id': existing.get('template_id') or '',
                    'has_marks': marks > 0,
                    'mark_count': marks,
                    'other_group_name': '',
                })
            else:
                items.append({
                    'candidate_number': number,
                    'status': 'none',
                    'can_overwrite': False,
                    'submission_id': None,
                    'student_name': (student or {}).get('name', ''),
                    'existing_status': '',
                    'existing_template_id': '',
                    'has_marks': False,
                    'mark_count': 0,
                    'other_group_name': '',
                })
        return {'group_id': group['id'], 'frozen': frozen, 'items': items}


def batch_context(db, identifier, current):
    batch = scan_batch(db, identifier, current); group = require(db, batch['group_id'], 'groups')
    writable(db, 'scan-batches', batch)
    if group.get('frozen'): raise HTTPException(409, RESULTS_REVIEW_GUIDE)
    template = require(db, batch['template_id'], 'templates')
    if (group.get('template_id') != template['id'] and template.get('status')!='superseded') or template['revision'] != batch['template_revision']: raise HTTPException(409, '题卡版本已变化，请下载项目配置并重新建立批次')
    return batch, group, template


@router.post('/batches/{identifier}')
def register_batch(identifier: str, body: dict, current=Depends(scan_admin)):
    try: identifier = str(UUID(identifier))
    except ValueError: raise HTTPException(422, '批次编号无效')
    group_id = canonical(body.get('group_id'))
    template_id = canonical(body.get('template_id'))
    grade_id = body.get('statistics_grade_id')
    if grade_id is not None:
        canonical(grade_id)
    room_tag_ids = body.get('room_tag_ids', [])
    if not isinstance(room_tag_ids, list):
        raise HTTPException(422, '考场标签编号无效')
    room_tag_ids = [canonical(tag_id) for tag_id in room_tag_ids]
    if len(room_tag_ids) != len(set(room_tag_ids)):
        raise HTTPException(422, '考场标签编号无效')
    mode = body.get('capture_mode', 'separate')
    order = body.get('back_order', 'same')
    room = body.get('room', '')
    if mode not in ('duplex', 'separate') or order not in ('same', 'reverse') or not isinstance(room, str) or len(room) > 100:
        raise HTTPException(422, '采集方式、背面顺序或备注无效')
    local_batch_name = body.get('local_batch_name')
    if local_batch_name is not None:
        if not isinstance(local_batch_name, str) or len(local_batch_name.strip()) > 100:
            raise HTTPException(422, '批次名称最多100字')
        local_batch_name = local_batch_name.strip()
    local_group_id = body.get('local_group_id')
    if local_group_id is not None:
        if not isinstance(local_group_id, str) or len(local_group_id.strip()) > 64:
            raise HTTPException(422, '本地批次分组标识无效')
        local_group_id = local_group_id.strip()
    expected_count = body.get('expected_count')
    if expected_count is not None:
        if type(expected_count) is not int or not 0 <= expected_count <= 10000:
            raise HTTPException(422, '预计张数应为0至10000的整数')
    meta_fields = {}
    if local_batch_name: meta_fields['local_batch_name'] = local_batch_name
    if local_group_id: meta_fields['local_group_id'] = local_group_id
    if expected_count is not None and expected_count > 0: meta_fields['expected_count'] = expected_count
    with connect() as db:
        db.execute('BEGIN IMMEDIATE'); existing = get(db, identifier, 'scan-batches')
        if existing:
            batch, _, template = batch_context(db, identifier, current)
            if (group_id != batch.get('group_id') or template_id != batch.get('template_id')
                    or body.get('template_revision') != batch.get('template_revision')
                    or body.get('config_sha256') != batch.get('config_sha256')
                    or order != batch.get('back_order', 'same') or mode != batch.get('capture_mode', 'separate')):
                raise HTTPException(409, '本地批次与服务器记录不一致')
            if grade_id != batch.get('statistics_grade_id'):
                raise HTTPException(409, '本地年级与批次记录不一致')
            if statistics_sheet.uses_absence_mark(template) and sorted(room_tag_ids)!=sorted(t['id'] for t in batch.get('room_tags',[])):
                raise HTTPException(409,'本地考场标签与批次记录不一致')
            missing_meta = {k: v for k, v in meta_fields.items() if not batch.get(k)}
            if missing_meta:
                return put(db, 'scan-batches', {**batch, **missing_meta}, current['id'])
            return batch
        group = require(db, group_id, 'groups'); writable(db, 'groups', group)
        if group.get('frozen'): raise HTTPException(409, RESULTS_REVIEW_GUIDE)
        template = require(db, group.get('template_id'), 'templates')
        if template['status'] != 'published' or template['id'] != template_id or template['revision'] != body.get('template_revision') or config_hash(template) != body.get('config_sha256'): raise HTTPException(409, '题卡配置已变化，请重新下载项目配置')
        selected_grade_id = statistics_batch_grade(db, group, template, grade_id)
        from .room_tags import snapshot,project_for_group
        labels=snapshot(db,project_for_group(db,group['id']),room_tag_ids,group=group)
        if mode == 'duplex' and (template['sides'] != 2 or order != 'same'):
            raise HTTPException(422, '采集方式、背面顺序或备注无效')
        return put(db, 'scan-batches', {'id': identifier, 'group_id': group['id'], 'template_id': template['id'], 'template_revision': template['revision'],
                                      'config_sha256': body['config_sha256'], 'grade_id':group.get('grade_id'), 'room_tags':labels, 'room': room if statistics_sheet.uses_absence_mark(template) else '',
                                      'capture_mode': mode, 'back_order': order,
                                      **({'statistics_grade_id': selected_grade_id} if selected_grade_id is not None else {}),
                                      **meta_fields,
                                      'status': 'front', **({'scanner_device_id': current['id']} if current['role'] == 'scanner' else {})}, current['id'])


def _validate_image_bytes(content, expected_shape=None, image_format='PNG'):
    if len(content) > LIMIT: raise HTTPException(413, '单个扫描文件超过30MB')
    # Inspect dimensions before allocating a decoded image.
    from PIL import Image
    try:
        with Image.open(io.BytesIO(content)) as probe:
            if probe.width * probe.height > 40_000_000: raise ValueError('图片像素过多')
            if expected_shape and probe.size != expected_shape: raise ValueError('校正图尺寸与题卡不一致')
            if expected_shape and probe.format != image_format: raise ValueError('校正图需要'+image_format+'格式')
            if expected_shape and image_format == 'JPEG' and probe.mode != 'L': raise ValueError('校正JPEG需要灰度格式')
            probe.verify()
    except (ValueError, OSError, Image.DecompressionBombError) as error: raise HTTPException(422, str(error))
    return content


def image_bytes(file, expected_shape=None, image_format='PNG'):
    return _validate_image_bytes(file.file.read(LIMIT + 1), expected_shape, image_format)


def verified_absence(template, side, result, normalized):
    if not statistics_sheet.uses_absence_mark(template):return False
    # Recheck moved marks on the corrected image supplied by existing scanner engines.
    if side=='front' and 'operator_correction' in result:return result['absent_mark']
    if compatible_omr.profile(template):
        if side != 'front' or not compatible_omr.page_profile(template, side).get('absent'):
            return False
        return result['absent_mark']
    from . import sheet_notices
    if template.get('notice_layout',1)==2 and sheet_notices.enabled(template):
        from .omr import absent_mark
        image=cv2.imdecode(np.frombuffer(normalized,np.uint8),cv2.IMREAD_GRAYSCALE)
        if image is None:raise HTTPException(422,'校正图无法解码')
        return absent_mark(image,side,template)
    return result['absent_mark']


def verify_result(template, side, result, original, normalized, cuts):
    from scan_core import omr_v4
    if compatible_omr.profile(template):
        supported = {compatible_omr.ENGINE_VERSION, 'omp-external-1', 'omp-omr-4', 'omp-omr-3'}
        if not statistics_sheet.uses_candidate_number(template) or statistics_sheet.enabled(template):
            supported.add(statistics_sheet.ENGINE_VERSION)
    elif not statistics_sheet.uses_candidate_number(template):
        supported = {statistics_sheet.ENGINE_VERSION}
    else:
        supported = {ENGINE_VERSION, omr_v4.V4_ENGINE_VERSION, 'omp-omr-4', 'omp-omr-3', 'omp-external-1'}
        if not (template.get('layout_version', 2) >= 3 or any(q.get('choice_style') == 'compact' for q in template['questions'])):
            supported.add('omp-omr-2')
            if not any(q.get('choice_style') == 'bracket' for q in template['questions']):
                supported.add('omp-omr-1')
    anonymous = not statistics_sheet.uses_candidate_number(template)
    if result.get('engine_version') not in supported or result.get('template_id') != template['id'] or result.get('template_revision') != template['revision'] or result.get('config_sha256') != config_hash(template): raise HTTPException(409, '本地识读引擎或题卡版本不匹配，请更新扫描端并下载配置')
    checks = (('normalized_sha256', normalized),) if result.get('upload_format') == 'jpeg-sheet-1' else (('source_sha256', original), ('normalized_sha256', normalized), ('local_cuts_sha256', cuts))
    if any(result.get(key) != checksum(data) for key, data in checks): raise HTTPException(422, '上传文件与本地识读校验值不一致')
    candidate = result.get('candidate_number')
    if side == 'front' and not anonymous:
        # Non-positioning candidate issues (blank / partial / '?' / wrong width / non-digit)
        # are admitted as anomaly sheets instead of blocking the upload.
        if candidate is not None and (not isinstance(candidate, str) or len(candidate) > 64):
            raise HTTPException(422, '准考证号字段格式无效')
    if (side == 'back' or anonymous) and candidate is not None: raise HTTPException(422, '扫描面不接受考号')
    if not isinstance(result.get('absent_mark'), bool): raise HTTPException(422, '缺考识读结果无效')
    if anonymous and result['absent_mark']: raise HTTPException(422, '统计答卷不接受缺考标记')
    page = 1 if side == 'front' else 2
    questions = {q['id']: q for q in template['questions'] if q['type'] != 'subjective' and any(r['page'] == page for r in q['regions'])}
    selected = result.get('selections')
    if not isinstance(selected, dict) or set(selected) != set(questions): raise HTTPException(422, '客观题识读范围与题卡不一致')
    for qid, values in selected.items():
        letters = (ascii_uppercase if anonymous or template.get('statistics_mode') else 'ABCDEFG')[:questions[qid].get('options', 4)]
        if not isinstance(values, list) or len(values) > len(letters) or len(set(str(v) for v in values)) != len(values) or any(not isinstance(v, str) or len(v) != 1 or v not in letters for v in values): raise HTTPException(422, '客观题选项无效')
    if result.get('upload_format') == 'jpeg-sheet-1':
        if not isinstance(result.get('source_sha256'),str) or len(result['source_sha256'])!=64 or any(c not in '0123456789abcdef' for c in result['source_sha256']): raise HTTPException(422,'扫描原图校验值无效')
        return
    expected = {q['id'] + '.' + str(i) + '.png': (q['id'], i, r) for q in template['questions'] for i, r in enumerate(q['regions']) if r['page'] == page}
    entries = result.get('cuts', [])
    if not isinstance(entries, list) or len(entries) != len(expected) or {e.get('entry') for e in entries if isinstance(e, dict)} != set(expected): raise HTTPException(422, '切题清单不完整')
    try:
        with zipfile.ZipFile(io.BytesIO(cuts)) as package:
            if len(package.namelist()) != len(expected) or set(package.namelist()) != set(expected): raise ValueError('切题包内容与题卡不一致')
            for entry in entries:
                qid, index, region = expected[entry['entry']]
                x, y, w, h = (region[k] * 4 for k in ('x', 'y', 'width', 'height'))
                width, height = int(x + w) - int(x), int(y + h) - int(y)
                if entry.get('question_id') != qid or entry.get('region_index') != index or entry.get('region') != region or entry.get('width') != width or entry.get('height') != height: raise ValueError('切题区域不一致')
                info = package.getinfo(entry['entry'])
                if info.file_size > min(LIMIT, width * height * 4 + 65536) or info.file_size != entry.get('size'): raise ValueError('切题文件大小无效')
                data = package.read(entry['entry'])
                if checksum(data) != entry.get('sha256'): raise ValueError('切题文件校验失败')
                try:
                    _validate_image_bytes(data, (width, height), 'PNG')
                except HTTPException as error:
                    raise ValueError('切题图格式或尺寸无效') from error
                decoded = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_GRAYSCALE)
                if decoded is None or decoded.shape != (height, width): raise ValueError('切题图尺寸无效')
    except (ValueError, OSError, KeyError, zipfile.BadZipFile, RuntimeError) as error: raise HTTPException(422, str(error))


def _normalize_operator_correction(result):
    if 'operator_correction' not in result or result['operator_correction'] is None:
        return None
    correction = result.get('operator_correction')
    if not isinstance(correction, dict):
        return correction
    if 'original_number' in correction and 'original_absent' in correction:
        return {'original_number': correction['original_number'], 'original_absent': correction['original_absent']}
    return correction


def _assert_existing_page_matches(existing, identifier, side, sequence, manifest, template, *, sheet_only=True, corrected=None):
    fields = [
        ('batch_id', identifier),
        ('side', side),
        ('sequence', sequence),
        ('normalized_sha256', manifest.get('normalized_sha256')),
        ('upload_format', manifest.get('upload_format')),
    ]
    if manifest.get('source_sha256') is not None:
        fields.append(('sha256', manifest.get('source_sha256')))
    if not sheet_only and manifest.get('local_cuts_sha256') is not None:
        fields.append(('local_cuts_sha256', manifest.get('local_cuts_sha256')))
    if any(existing.get(k) != value for k, value in fields):
        raise HTTPException(409, '捕获编号已用于其他页面内容')

    if existing.get('recognition_review_id') != manifest.get('recognition_review_id'):
        raise HTTPException(409, '此页已上传，请在云端核对')

    req_corr = _normalize_operator_correction(manifest)
    ext_corr = existing.get('operator_correction')
    if req_corr is not None or ext_corr is not None:
        if req_corr != ext_corr:
            raise HTTPException(409, '页面已上传且本地更正与云端不一致，请在管理后台核查')
    if 'candidate_number' in manifest:
        req_cand = '' if manifest.get('candidate_number') is None else str(manifest.get('candidate_number'))
        ext_cand = '' if existing.get('candidate_number') is None else str(existing.get('candidate_number'))
        ext_local_cand = '' if existing.get('local_candidate_number') is None else str(existing.get('local_candidate_number'))
        if ext_cand != req_cand and ext_local_cand != req_cand:
            raise HTTPException(409, '页面已上传且本地考号与云端不一致，请在管理后台核查')
    if 'absent_mark' in manifest and existing.get('client_absent_mark') is not None:
        if bool(existing['client_absent_mark']) != bool(manifest.get('absent_mark')):
            raise HTTPException(409, '页面已上传且缺考标记与云端不一致，请在管理后台核查')
    elif corrected is not None and not manifest.get('recognition_review_id'):
        expected_absent = bool(verified_absence(template, side, manifest, corrected))
        if bool(existing.get('absent_mark')) != expected_absent:
            raise HTTPException(409, '页面已上传且缺考标记与云端不一致，请在管理后台核查')
    elif 'absent_mark' in manifest:
        expected_client_absent = existing.get('absent_mark')
        if bool(expected_client_absent) != bool(manifest.get('absent_mark')):
            raise HTTPException(409, '页面已上传且缺考标记与云端不一致，请在管理后台核查')


def _cleanup_ros_keys(provider, keys):
    ok = True
    for key in dict.fromkeys(k for k in keys if k):
        try:
            res = provider.delete_object(key)
            if res is False:
                ok = False
        except Exception:
            ok = False
    return ok


# The signed PUT may still arrive after an upload was superseded. Keep the
# staging location until its URL has expired, including a small clock margin.
_UPLOAD_TTL = 300
_COMMIT_TTL = 3600
_CLEANUP_RETRY = 300


def _due_upload_intents(db, limit):
    now = time.time()
    return [row[0] for row in db.execute("""
        SELECT id FROM objects WHERE kind='scanner-upload-intents' AND deleted=0
          AND COALESCE(CAST(json_extract(body,'$.reclaim_after') AS DOUBLE PRECISION),0)<=?
          AND (json_extract(body,'$.status')='cleanup_pending'
            OR (COALESCE(json_extract(body,'$.status'),'registered')='registered'
                AND COALESCE(json_extract(body,'$.expires_at'),0)<?))
        ORDER BY rowid LIMIT ?""", (now, now - _COMMIT_TTL, limit))]


def _claim_upload_cleanup(db, identifier, current_id):
    """Called in a short write transaction. Once claimed, no new PUT can reuse these keys."""
    now = time.time()
    intent = get(db, identifier, 'scanner-upload-intents')
    if not intent or (intent.get('reclaim_after') or 0) > now:
        return None
    if intent.get('status') != 'cleanup_pending':
        if intent.get('status', 'registered') != 'registered' or (intent.get('expires_at') or 0) >= now - _COMMIT_TTL:
            return None

    leases = [lease for lease in (intent.get('active_commits') or []) if isinstance(lease, dict)]
    # Older writers recorded a key only on the lease if the PUT response was lost.
    finals = {key for key in (intent.get('pending_final_keys') or []) if key}
    finals.update(lease['final_key'] for lease in leases if lease.get('final_key'))
    busy_until = max(((lease.get('started_at') or 0) + _COMMIT_TTL for lease in leases), default=0)
    if busy_until > now:
        put(db, 'scanner-upload-intents', {**intent, 'reclaim_after': busy_until}, current_id)
        return None

    keys = [intent.get('staging_key'), *(intent.get('stale_staging_keys') or [])]
    if finals:
        # Storage credentials can rotate. Physical location, not credential ID,
        # identifies the object. Missing locations on legacy rows are conservative.
        def same_location(row):
            return not row.get('location') or not intent.get('location') or row['location'] == intent['location']

        stored = {r.get('key') for r in find(db, 'storage-assets', relative=intent['relative'])
                  if r.get('status') == 'stored' and same_location(r)}
        finals -= stored
        for other in find(db, 'scanner-upload-intents', capture_id=intent['capture_id']):
            if other['id'] == identifier or not same_location(other):
                continue
            active = {lease.get('final_key') for lease in other.get('active_commits') or []
                      if isinstance(lease, dict) and (lease.get('started_at') or 0) > now - _COMMIT_TTL}
            if other.get('status', 'registered') == 'registered' and (other.get('expires_at') or 0) >= now - _COMMIT_TTL:
                active.add(other.get('object_key'))
            if finals & active:
                put(db, 'scanner-upload-intents', {**intent, 'reclaim_after': now + _CLEANUP_RETRY}, current_id)
                return None
        keys.extend(sorted(finals))

    claim = put(db, 'scanner-upload-intents', {
        **intent, 'status': 'cleanup_pending', 'cleanup_token': uuid4().hex,
        'active_commits': [], 'pending_final_keys': sorted(finals), 'reclaim_after': now + _CLEANUP_RETRY,
    }, current_id)
    return claim, [k for k in keys if k]


def _sweep_expired_staging_intents(db, current_id, limit=20):
    """Owns commits on a dedicated maintenance connection. No transaction spans remote I/O."""
    deadline = time.monotonic() + 12
    for identifier in _due_upload_intents(db, limit):
        if time.monotonic() >= deadline:
            break
        with db:
            db.execute('BEGIN IMMEDIATE')
            claimed = _claim_upload_cleanup(db, identifier, current_id)
        if not claimed:
            continue
        intent, keys = claimed
        try:
            removed = not keys or _cleanup_ros_keys(for_reference(intent), keys)
        except Exception:
            removed = False
        with db:
            db.execute('BEGIN IMMEDIATE')
            latest = get(db, identifier, 'scanner-upload-intents')
            if (latest and latest.get('cleanup_token') == intent['cleanup_token']
                    and latest.get('registration_id') == intent.get('registration_id')):
                if removed:
                    from .cache import mark_db_dirty
                    prev_putting = getattr(db, '_putting_object', False)
                    db._putting_object = True
                    try:
                        db.execute("UPDATE objects SET deleted=1 WHERE id=? AND kind='scanner-upload-intents'", (identifier,))
                    finally:
                        db._putting_object = prev_putting
                    mark_db_dirty(db, 'scanner-upload-intents')
                else:
                    latest.pop('cleanup_token', None)
                    put(db, 'scanner-upload-intents', {**latest, 'cleanup_error': '暂存对象删除未完成',
                                                       'reclaim_after': time.time() + _CLEANUP_RETRY}, current_id)


def _cloud_read(template, side, corrected):
    decoded = cv2.imdecode(np.frombuffer(corrected, np.uint8), cv2.IMREAD_GRAYSCALE)
    if decoded is None:
        raise HTTPException(422, '校正图无法解码')
    from .omr import recognize_normalized, absent_mark
    from .compatible_omr import UncertainMarks
    try:
        candidate, selections = recognize_normalized(decoded, template, side)
    except UncertainMarks as error:
        candidate, selections = error.candidate, error.selections
    absent = side == 'front' and statistics_sheet.uses_absence_mark(template) and bool(absent_mark(decoded, side, template))
    return candidate, selections, absent


def _admit_page(db, identifier, batch, group, template, capture_id, side, sequence, result, corrected, current, *,
                sheet_only=True, original=None, packed=b'', written=None, jobs=None, direct_asset=None, cloud_read=None):
    try: verify_result(template, side, result, original, corrected, packed)
    except (TypeError, KeyError, cv2.error): raise HTTPException(422, '本地识读清单结构无效')
    existing = get(db, capture_id, 'pages')
    review = None
    if 'recognition_review_id' in result:
        from .scanner_reviews import approved_review
        review = approved_review(db, result['recognition_review_id'], batch, capture_id, side, result)
        if existing and existing.get('recognition_review_id') != result['recognition_review_id']:
            raise HTTPException(409, '此页已上传，请在云端核对')
    correction = result.get('operator_correction')
    matched_student = None
    if 'operator_correction' in result:
        if not statistics_sheet.uses_candidate_number(template): raise HTTPException(422, '统计答卷按扫描页确认')
        if side != 'front' or not isinstance(correction, dict) or not isinstance(correction.get('original_number'), str) or len(correction['original_number']) > max(11, template.get('candidate_length', 20)) or type(correction.get('original_absent')) is not bool:
            raise HTTPException(422, '人工更正记录无效')
        correction = {k: correction[k] for k in ('original_number', 'original_absent')}
        if existing:
            _assert_existing_page_matches(existing, identifier, side, sequence, result, template, sheet_only=sheet_only, corrected=corrected)
        if not existing:
            number = '' if result.get('candidate_number') is None else str(result.get('candidate_number')).strip()
            from .candidate_numbers import valid_scan_number
            if valid_scan_number(number, template):
                matched_student = scanner_student_index(db, group).get(number)
            # Identity conflicts or unmatched corrections are retained as anomaly sheets.
    if existing:
        _assert_existing_page_matches(existing, identifier, side, sequence, result, template, sheet_only=sheet_only, corrected=corrected)
        return existing
    if group.get('template_id') != template['id']: raise HTTPException(409, '本批次题卡已更换，请使用当前正式题卡新建批次')
    if batch['status'] in ('paired', 'frozen'): raise HTTPException(409, '批次已确认或冻结')
    if any(p['side'] == side and p['sequence'] == sequence and not p.get('excluded') for p in find(db, 'pages', batch_id=identifier)): raise HTTPException(409, '该顺序已有页面，请先排除原页面')
    subject = require(db, group['subject_id'], 'subjects')
    project = require(db, subject['project_id'], 'projects')
    from .scan_image_access import requires_ros, ros_connection
    ros_only = requires_ros(db, project)
    connection_id = ros_connection(db, project) or project.get('storage_connection_id')
    if ros_only and (not direct_asset or direct_asset['backend'] != 'ros'
                     or direct_asset['connection_id'] != connection_id):
        raise HTTPException(503, '本考试仅接受登记的 ROS 直传，待传文件已保留')
    if direct_asset is not None:
        old_asset = next((r for r in find(db, 'storage-assets', relative=direct_asset['relative']) if r.get('connection_id') == direct_asset['connection_id'] and r.get('location') == direct_asset['location']), {})
        put(db, 'storage-assets', {**old_asset, **direct_asset, 'size': len(corrected), 'sha256': result['normalized_sha256'], 'status': 'stored'}, current['id'])
    else:
        from .scan_files import write_atomic
        outputs = (('.jpg', corrected),) if sheet_only else (('.png', corrected), ('.cuts.zip', packed))
        for suffix, content in outputs:
            relative = 'pages/' + capture_id + suffix; path = local_path(relative)
            write_atomic(path, content)
            if written is not None: written.append(path)
    manual_override = bool(correction or review)
    page_status = 'recognized'
    dual_meta = {}
    dual_exception = None
    anonymous = not statistics_sheet.uses_candidate_number(template)
    raw_local_candidate = result.get('candidate_number')
    local_candidate_str = None if (side == 'back' or anonymous) else ('' if raw_local_candidate is None else str(raw_local_candidate).strip())
    final_candidate = local_candidate_str
    final_selections = {k: list(v) for k, v in (result.get('selections') or {}).items()}
    verified_abs = result['absent_mark'] if review and review['absence_changed'] else verified_absence(template, side, result, corrected)
    from .candidate_numbers import valid_scan_number
    if manual_override:
        dual_meta = {'dual_recognition': 'local_override'}
    else:
        cloud_candidate, cloud_selections, cloud_absent = cloud_read if cloud_read is not None else _cloud_read(template, side, corrected)
        mismatches = []
        mismatch_labels = []
        if side == 'front' and statistics_sheet.uses_candidate_number(template):
            local_cand = (local_candidate_str or '').strip()
            cloud_cand = (cloud_candidate or '').strip()
            local_valid = valid_scan_number(local_cand, template)
            cloud_valid = valid_scan_number(cloud_cand, template)
            if local_valid and cloud_valid and local_cand != cloud_cand:
                mismatches.append({'field': 'candidate_number', 'local': local_cand, 'cloud': cloud_cand})
                mismatch_labels.append('准考证号')
            elif not local_valid and cloud_valid:
                final_candidate = cloud_cand
        if side == 'front' and statistics_sheet.uses_absence_mark(template):
            if bool(cloud_absent) != bool(result.get('absent_mark')):
                mismatches.append({'field': 'absent_mark', 'local': bool(result.get('absent_mark')), 'cloud': bool(cloud_absent)})
                mismatch_labels.append('缺考标记')
        page_num = 1 if side == 'front' else 2
        q_numbers = {
            q['id']: str(q.get('number', q['id']))
            for q in template.get('questions', [])
            if q.get('type') != 'subjective' and any(int(r['page']) == page_num for r in q.get('regions', []))
        }
        local_sel = result.get('selections') or {}
        for qid, qnum in q_numbers.items():
            lval = sorted(set(local_sel.get(qid) or []))
            cval = sorted(set(cloud_selections.get(qid) or []))
            if lval == cval:
                final_selections[qid] = lval
            elif not lval and cval:
                final_selections[qid] = cval
            elif lval and not cval:
                final_selections[qid] = lval
            else:
                final_selections[qid] = lval
                mismatches.append({'field': 'selection', 'question_id': qid, 'number': qnum, 'local': lval, 'cloud': cval})
                mismatch_labels.append(f'第{qnum}题')
        if mismatches:
            page_status = 'needs_review'
            preview = '、'.join(mismatch_labels[:6]) + ('等' if len(mismatch_labels) > 6 else '')
            reason = f'云端二次识读与扫描端结果不一致（{preview}），请核对原图'
            dual_meta = {
                'dual_recognition': 'mismatch',
                'dual_mismatch_fields': mismatches,
                'cloud_recognition': {
                    'candidate_number': cloud_candidate,
                    'absent_mark': cloud_absent,
                    'selections': cloud_selections,
                },
                'exception_reason': reason,
            }
            dual_exception = {
                'group_id': group['id'],
                'batch_id': identifier,
                'page_id': capture_id,
                'kind': 'recognition',
                'source': 'dual_recognition',
                'status': 'open',
                'reason': reason,
                'evidence': {'mismatches': mismatches[:20]},
                'detected_at': time.time(),
            }
        else:
            dual_meta = {'dual_recognition': 'matched'}

    anomaly_flags = []
    scanner_anomalies = []
    unmatched_candidate = False
    for raw_reason in (result.get('anomaly_reasons') or []):
        text = str(raw_reason or '').strip()
        if text and text not in scanner_anomalies:
            scanner_anomalies.append(text)
    if result.get('scanner_issue'):
        for part in str(result['scanner_issue']).split('；'):
            text = part.strip()
            if text and text not in scanner_anomalies:
                scanner_anomalies.append(text)
    if result.get('uncertain_marks'):
        anomaly_flags.append('uncertain_marks')
        if '客观题或填涂结果存在不确定项' not in scanner_anomalies:
            scanner_anomalies.append('客观题或填涂结果存在不确定项')
        page_status = 'needs_review'

    if side == 'front' and not anonymous:
        cand_str = (final_candidate or '').strip()
        if not cand_str or set(cand_str) <= {'?'}:
            anomaly_flags.append('candidate_blank')
            unmatched_candidate = True
            if '准考证号未填涂（空白）' not in scanner_anomalies:
                scanner_anomalies.append('准考证号未填涂（空白）')
            page_status = 'needs_review'
        elif '?' in cand_str or not valid_scan_number(cand_str, template):
            anomaly_flags.append('candidate_invalid')
            unmatched_candidate = True
            msg = f'准考证号缺填、多涂或位数不符（当前识读：{cand_str}）'
            if msg not in scanner_anomalies:
                scanner_anomalies.append(msg)
            page_status = 'needs_review'
        else:
            idx = scanner_student_index(db, group)
            if cand_str not in idx:
                anomaly_flags.append('candidate_not_in_school')
                unmatched_candidate = True
                msg = f'准考证号 {cand_str} 未在全校学生库中匹配到'
                if msg not in scanner_anomalies:
                    scanner_anomalies.append(msg)
                page_status = 'needs_review'
            elif idx[cand_str] is None:
                anomaly_flags.append('candidate_ambiguous')
                unmatched_candidate = True
                msg = f'准考证号 {cand_str} 对应多名学生档案，请核对'
                if msg not in scanner_anomalies:
                    scanner_anomalies.append(msg)
                page_status = 'needs_review'
            else:
                matched_student = idx[cand_str]
                from .scan_identity import subject_selection_issue
                if sel_issue := subject_selection_issue(db, group, matched_student):
                    anomaly_flags.append('missing_subject_tag')
                    if sel_issue not in scanner_anomalies:
                        scanner_anomalies.append(sel_issue)
                    page_status = 'needs_review'
    if scanner_anomalies and page_status == 'recognized':
        page_status = 'needs_review'
    anomaly_meta = {}
    if anomaly_flags:
        anomaly_meta['anomaly_flags'] = list(dict.fromkeys(anomaly_flags))
    if scanner_anomalies:
        anomaly_meta['scanner_anomalies'] = scanner_anomalies
        if 'exception_reason' not in dual_meta:
            anomaly_meta['exception_reason'] = '；'.join(scanner_anomalies)
    if unmatched_candidate:
        anomaly_meta['unmatched_candidate'] = True

    # Enable the new read/cleanup behavior only on newly admitted ROS pages.
    page = put(db, 'pages', {'id': capture_id, 'batch_id': identifier, 'side': side, 'sequence': sequence, 'status': page_status,
                               'sha256': result['source_sha256'], 'normalized_sha256': result['normalized_sha256'],
                               **({'upload_format': 'jpeg-sheet-1'} if sheet_only else {'local_cuts_sha256': result['local_cuts_sha256'], 'local_cuts_normalized_sha256': result['normalized_sha256'], 'local_cuts': result['cuts']}),
                               **({'ros_scan_only': True} if ros_only else {}),
                               **({'recognition_osd': result['recognition_osd']} if isinstance(result.get('recognition_osd'), dict) else {}),
                               **({'operator_correction': correction, 'corrected_by': current['id']} if correction else {}),
                               'candidate_number': final_candidate, 'selections': final_selections,
                               **({'local_candidate_number': local_candidate_str} if local_candidate_str is not None and local_candidate_str != final_candidate else {}),
                               **({'recognition_review_id': result['recognition_review_id'], 'reviewed_by': review['actor'],
                                   'correction_reason': review['reason']} if review else {}),
                               'absent_mark': verified_abs,
                               'client_absent_mark': bool(result.get('absent_mark')),
                               'recognition_engine': result['engine_version'], 'recognition_source': 'device',
                               'image_url': f'/api/v1/pages/{capture_id}/image',
                               **dual_meta, **anomaly_meta}, current['id'])
    if dual_exception:
        put(db, 'exceptions', dual_exception, current['id'])
    from .anomalies import check_candidate
    check_candidate(db, page, current['id'])
    number = (page.get('candidate_number') or '').strip()
    if side == 'front' and not anonymous and valid_scan_number(number, template):
        if matched_student is None:
            matched_student = scanner_student_index(db, group).get(number)
        if matched_student:
            enroll_students_in_group(db, group, [matched_student], current['id'])
    if direct_asset is None and written is not None and jobs is not None:
        from .jobs import create_job
        if Storage(project_id=subject['project_id']).kind != 'local':
            for path in written:
                jobs.append(create_job(db, 'mirror', {'relative': 'pages/' + path.name, 'project_id': subject['project_id']}, subject['project_id'], current['id']))
    return page


@router.post('/batches/{identifier}/pages/register')
def register_page_upload(identifier: str, body: dict, current=Depends(scan_admin)):
    """Register a scanned sheet UUID and issue a short-lived ROS presigned PUT URL when configured."""
    try:
        capture_id = str(UUID(str(body.get('capture_id') or '')))
        side = str(body.get('side') or '')
        sequence = int(body.get('sequence', 0))
        sha256 = str(body.get('sha256') or '').lower()
        size = int(body.get('size', 0))
        content_type = str(body.get('content_type') or 'image/jpeg')
        upload_format = str(body.get('upload_format') or 'jpeg-sheet-1')
        manifest = body.get('manifest')
        if isinstance(manifest, str):
            manifest = json.loads(manifest)
        if manifest is not None and not isinstance(manifest, dict):
            raise ValueError()
    except (ValueError, TypeError):
        raise HTTPException(422, '页面注册参数无效')
    if side not in ('front', 'back') or sequence < 1 or size <= 0 or size > LIMIT:
        raise HTTPException(422, '页面参数或文件大小无效')
    if len(sha256) != 64 or any(c not in '0123456789abcdef' for c in sha256):
        raise HTTPException(422, '文件摘要无效')
    if upload_format != 'jpeg-sheet-1' or content_type not in ('image/jpeg', 'image/jpg'):
        raise HTTPException(422, '直传仅支持 jpeg-sheet-1 灰度图')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        batch, group, template = batch_context(db, identifier, current)
        if side == 'back' and template['sides'] != 2: raise HTTPException(422, '单面题卡不接受背面')
        existing = get(db, capture_id, 'pages')
        if existing:
            if (
                existing.get('batch_id') != identifier
                or existing.get('side') != side
                or existing.get('sequence') != sequence
                or (existing.get('normalized_sha256') and existing.get('normalized_sha256') != sha256)
            ):
                raise HTTPException(409, '捕获编号已用于其他页面内容')
            if manifest is not None:
                manifest_check = {'upload_format': upload_format, 'normalized_sha256': sha256, **manifest}
                _assert_existing_page_matches(existing, identifier, side, sequence, manifest_check, template, sheet_only=True)
                return {'mode': 'already_uploaded', 'capture_id': capture_id, 'page': existing}
            return {'mode': 'server', 'capture_id': capture_id, 'upload_url': f'/api/v1/scanner/batches/{identifier}/pages'}
        if group.get('template_id') != template['id']: raise HTTPException(409, '本批次题卡已更换，请使用当前正式题卡新建批次')
        if batch['status'] in ('paired', 'frozen'): raise HTTPException(409, '批次已确认或冻结')
        if any(p['side'] == side and p['sequence'] == sequence and not p.get('excluded') for p in find(db, 'pages', batch_id=identifier)):
            raise HTTPException(409, '该顺序已有页面，请先排除原页面')
        subject = require(db, group['subject_id'], 'subjects')
        project_id = subject['project_id']
        provider = Storage(project_id=project_id)
        from .scan_image_access import requires_ros
        if requires_ros(db, require(db, project_id, 'projects')) and provider.kind != 'ros':
            raise HTTPException(503, '本考试的 ROS 连接不可用')
        if not provider.supports_direct_upload:
            return {'mode': 'server', 'capture_id': capture_id, 'upload_url': f'/api/v1/scanner/batches/{identifier}/pages'}
        relative = f'pages/{capture_id}.jpg'
        registration_id = uuid4().hex
        # Give each registration immutable keys, even on a retry of the same
        # digest. A delayed DELETE of an old object can never hit its successor.
        final_key = f'projects/{project_id}/pages/{capture_id}-{registration_id}-{sha256}.jpg'
        staging_key = f'projects/{project_id}/staging/pages/{capture_id}/{registration_id}.jpg'
        expires_at = time.time() + _UPLOAD_TTL
        for old in find(db, 'scanner-upload-intents', capture_id=capture_id):
            if old.get('status', 'registered') == 'registered':
                # Preserve the original bucket, pending keys and in-flight leases.
                put(db, 'scanner-upload-intents', {
                    **old, 'status': 'cleanup_pending', 'reclaim_after': max(expires_at, old.get('expires_at') or 0) + 10,
                }, current['id'])
        put(db, 'scanner-upload-intents', {
            'status': 'registered',
            'registration_id': registration_id,
            'capture_id': capture_id,
            'batch_id': identifier,
            'project_id': project_id,
            'connection_id': provider.connection_id,
            'backend': provider.kind,
            'location': provider.location(),
            'relative': relative,
            'staging_key': staging_key,
            'object_key': final_key,
            'sha256': sha256,
            'size': size,
            'content_type': content_type,
            'expires_at': expires_at,
        }, current['id'])
    upload_url = provider.presigned_put_url(staging_key, content_type=content_type, expires=_UPLOAD_TTL)
    if not upload_url:
        return {'mode': 'server', 'capture_id': capture_id, 'upload_url': f'/api/v1/scanner/batches/{identifier}/pages'}
    return {
        'mode': 'ros_presigned',
        'capture_id': capture_id,
        'registration_id': registration_id,
        'relative': relative,
        'object_key': staging_key,
        'upload_url': upload_url,
        'method': 'PUT',
        'headers': {'Content-Type': content_type},
        'expires_at': expires_at,
    }


@router.post('/batches/{identifier}/pages/commit')
def commit_page_upload(identifier: str, body: dict, current=Depends(scan_admin)):
    """Verify and admit a sheet previously uploaded directly via ROS presigned PUT URL."""
    try:
        capture_id = str(UUID(str(body.get('capture_id') or '')))
        side = str(body.get('side') or '')
        sequence = int(body.get('sequence', 0))
        manifest = body.get('manifest')
        if isinstance(manifest, str):
            manifest = json.loads(manifest)
        if not isinstance(manifest, dict) or len(json.dumps(manifest)) > 2 * 1024 * 1024:
            raise ValueError()
    except (ValueError, TypeError):
        raise HTTPException(422, '捕获编号或识读清单无效')
    if side not in ('front', 'back') or sequence < 1:
        raise HTTPException(422, '扫描面或顺序无效')
    if manifest.get('upload_format') != 'jpeg-sheet-1':
        raise HTTPException(422, '直传提交仅支持 jpeg-sheet-1')

    with connect() as db:
        batch, group, template = batch_context(db, identifier, current)
        existing = get(db, capture_id, 'pages')
        if existing:
            _assert_existing_page_matches(existing, identifier, side, sequence, manifest, template, sheet_only=True)
            return existing
        registrations = [r for r in find(db, 'scanner-upload-intents', capture_id=capture_id) if r.get('batch_id') == identifier]
        if not registrations:
            raise HTTPException(404, '未找到该题卡页面的直传注册凭据，请重新注册并上传')
        intent = next((r for r in reversed(registrations) if r.get('status', 'registered') == 'registered'), None)
        if not intent:
            raise HTTPException(409, '直传凭据已失效，请重新注册并上传')
        req_registration_id = body.get('registration_id')
        if req_registration_id and intent.get('registration_id') and str(req_registration_id) != str(intent.get('registration_id')):
            raise HTTPException(409, '该直传凭据已被新的上传注册替换，请重新提交')
        if intent.get('sha256') != manifest.get('normalized_sha256'):
            raise HTTPException(409, '该直传凭据与当前页面摘要不匹配，可能已被新的上传注册替换')
        if intent.get('expires_at', 0) < time.time() - 60:
            raise HTTPException(409, '直传凭据已过期，请重新注册并上传')

    provider = for_reference({'connection_id': intent.get('connection_id'), 'backend': intent.get('backend'), 'location': intent.get('location')})
    source_key = intent.get('staging_key') or intent['object_key']
    stale_keys = list(intent.get('stale_staging_keys') or [])
    corrected = provider.read_bytes(source_key)
    if len(corrected) > LIMIT:
        _cleanup_ros_keys(provider, [source_key, *stale_keys])
        raise HTTPException(413, '单个扫描文件超过30MB')
    digest = checksum(corrected)
    if digest != intent['sha256'] or digest != manifest.get('normalized_sha256'):
        _cleanup_ros_keys(provider, [source_key, *stale_keys])
        raise HTTPException(422, '对象存储文件摘要与本地识读不一致')
    width, height = dimensions(template)
    try:
        _validate_image_bytes(corrected, (width * 4, height * 4), 'JPEG')
    except Exception:
        _cleanup_ros_keys(provider, [source_key, *stale_keys])
        raise
    cloud_read = None
    read_template = template
    if intent.get('backend') == 'ros' and not {'operator_correction', 'recognition_review_id'}.intersection(manifest):
        # Perform CPU work before opening a write transaction. Admission
        # checks the current template under the lock before applying the result.
        try:
            verify_result(template, side, manifest, None, corrected, b'')
        except (TypeError, KeyError, cv2.error):
            raise HTTPException(422, '本地识读清单结构无效') from None
        cloud_read = _cloud_read(template, side, corrected)
    # Registrations from earlier releases may already contain the legacy key.
    final_key = intent['object_key'] if intent.get('staging_key') else f"projects/{intent['project_id']}/pages/{capture_id}-{digest}.jpg"
    commit_token = uuid4().hex
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        latest = get(db, intent['id'], 'scanner-upload-intents')
        if (not latest or latest.get('registration_id') != intent.get('registration_id')
                or latest.get('expires_at', 0) < time.time() - 60
                or latest.get('status', 'registered') != 'registered'):
            raise HTTPException(409, '该直传凭据已被新的上传注册替换或失效，请重新提交')
        leases = list(latest.get('active_commits') or [])
        leases.append({'token': commit_token, 'final_key': final_key, 'started_at': time.time()})
        # Persist the recovery candidate BEFORE the PUT. Even a process crash or
        # lost acknowledgement must leave an addressable key on this location.
        pending = list(dict.fromkeys([*(latest.get('pending_final_keys') or []), final_key]))
        put(db, 'scanner-upload-intents', {**latest, 'active_commits': leases, 'pending_final_keys': pending}, current['id'])

    try:
        if source_key != final_key:
            provider.put_bytes(final_key, corrected, content_type=intent.get('content_type') or 'image/jpeg')
        with connect() as db:
            db.execute('BEGIN IMMEDIATE')
            batch, group, template = batch_context(db, identifier, current)
            if side == 'back' and template['sides'] != 2:
                raise HTTPException(422, '单面题卡不接受背面')
            latest = get(db, intent['id'], 'scanner-upload-intents')
            if (not latest or latest.get('registration_id') != intent.get('registration_id')
                    or latest.get('sha256') != digest
                    or not any(l.get('token') == commit_token and l['started_at'] > time.time() - _COMMIT_TTL
                               for l in latest.get('active_commits') or [])
                    or (latest.get('status', 'registered') != 'registered' and not get(db, capture_id, 'pages'))):
                raise HTTPException(409, '该直传凭据已被新的上传注册替换或失效，请重新提交')
            if cloud_read is not None and template != read_template:
                raise HTTPException(409, '题卡配置已变化，请重新下载配置后上传')
            direct_asset = {
                'relative': intent['relative'],
                'key': final_key,
                'project_id': intent['project_id'],
                'connection_id': intent['connection_id'],
                'backend': intent['backend'],
                'location': intent['location'],
            }
            page = _admit_page(db, identifier, batch, group, template, capture_id, side, sequence, manifest, corrected, current,
                               sheet_only=True, direct_asset=direct_asset, cloud_read=cloud_read)
            # A parallel multipart upload may already own the page. Retain the
            # candidate until the sweeper checks the actual stored reference.
            put(db, 'scanner-upload-intents', {
                **latest, 'status': 'cleanup_pending',
                'active_commits': [l for l in latest['active_commits'] if l.get('token') != commit_token],
                'reclaim_after': max(time.time(), latest.get('expires_at') or 0) + 10,
            }, current['id'])
    except Exception:
        # Keep unacknowledged PUTs recoverable even if this compensation fails.
        try:
            with connect() as db:
                db.execute('BEGIN IMMEDIATE')
                latest = get(db, intent['id'], 'scanner-upload-intents')
                if latest and any(l.get('token') == commit_token for l in latest.get('active_commits') or []):
                    remaining = [l for l in latest['active_commits'] if l.get('token') != commit_token]
                    if not remaining:
                        latest.update(status='cleanup_pending', reclaim_after=max(time.time(), latest.get('expires_at') or 0) + 10)
                    put(db, 'scanner-upload-intents', {**latest, 'active_commits': remaining}, current['id'])
                elif not latest or latest.get('cleanup_token'):
                    # A stalled PUT could finish after its one-hour lease was
                    # swept. Keep a new cleanup record for that late write.
                    put(db, 'scanner-upload-intents', {
                        **{k: intent.get(k) for k in ('capture_id', 'batch_id', 'relative', 'project_id',
                                                       'backend', 'location', 'connection_id')},
                        'status': 'cleanup_pending', 'pending_final_keys': [final_key],
                        'reclaim_after': time.time() + _CLEANUP_RETRY,
                    }, current['id'])
        except Exception:
            logger.warning('直传提交状态暂无法更新，待后台核对回收', exc_info=True)
        raise

    if source_key != final_key:
        _cleanup_ros_keys(provider, [source_key, *stale_keys])
    return page


@router.post('/batches/{identifier}/pages')
def upload_processed(identifier: str, normalized: UploadFile = File(), file: UploadFile | None = File(default=None), cuts: UploadFile | None = File(default=None),
                     capture_id: str = Form(), side: str = Form(), sequence: int = Form(), manifest: str = Form(), current=Depends(scan_admin)):
    try:
        capture_id = str(UUID(capture_id))
        if len(manifest) > 2 * 1024 * 1024: raise ValueError('识读清单过大')
        result = json.loads(manifest)
        if not isinstance(result, dict): raise ValueError('识读结果无效')
    except (ValueError, TypeError): raise HTTPException(422, '捕获编号或识读清单无效')
    if side not in ('front', 'back') or sequence < 1: raise HTTPException(422, '扫描面或顺序无效')
    jobs = []; written = []
    try:
        with connect() as db:
            db.execute('BEGIN IMMEDIATE'); batch, group, template = batch_context(db, identifier, current)
            subject = require(db, group['subject_id'], 'subjects')
            from .scan_image_access import requires_ros
            if requires_ros(db, require(db, subject['project_id'], 'projects')) and not get(db, capture_id, 'pages'):
                raise HTTPException(503, '本考试仅接受 ROS 直传，请开启扫描端 ROS 直传后重试')
            width, height = dimensions(template)
            if side == 'back' and template['sides'] != 2: raise HTTPException(422, '单面题卡不接受背面')
            sheet_only = result.get('upload_format') == 'jpeg-sheet-1'
            if result.get('upload_format') not in (None, 'jpeg-sheet-1'): raise HTTPException(422, '上传图片格式版本无效')
            if sheet_only and (file is not None or cuts is not None): raise HTTPException(422, '整页JPEG上传只接受校正图')
            if not sheet_only and (file is None or cuts is None): raise HTTPException(422, '扫描上传缺少原图或切题包，请更新扫描端')
            original = None if sheet_only else image_bytes(file)
            corrected = image_bytes(normalized, (width * 4, height * 4), 'JPEG' if sheet_only else 'PNG')
            packed = b'' if sheet_only else cuts.file.read(LIMIT + 1)
            if len(packed) > LIMIT: raise HTTPException(413, '切题包超过30MB')
            page = _admit_page(db, identifier, batch, group, template, capture_id, side, sequence, result, corrected, current,
                               sheet_only=sheet_only, original=original, packed=packed, written=written, jobs=jobs)
    except BaseException:
        for path in written: path.unlink(missing_ok=True)
        raise
    from .jobs import dispatch
    for job in jobs: dispatch(job['id'], background=True)
    return page


@router.post('/batches/{identifier}/exclude')
def exclude(identifier: str, body: dict, current=Depends(scan_admin)):
    ids = body.get('page_ids', [])
    reason = operation_note(body, limit=1000)
    if not isinstance(ids, list) or not 1 <= len(ids) <= 2: raise HTTPException(422, '请提供整张纸的页面')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE'); batch, _, _ = batch_context(db, identifier, current)
        if batch['status'] == 'paired': raise HTTPException(409, '批次已配页，请在管理端补扫替换')
        from .workflow import batch_admitted_pages
        admitted = batch_admitted_pages(db, batch)
        for value in ids:
            page = get(db, value, 'pages')
            if page is None: continue
            if page['batch_id'] != identifier or page.get('linked_submission_id') or value in admitted: raise HTTPException(409, '页面已关联其他业务记录')
            page.update(excluded=True, exclusion_reason=reason.strip()); put(db, 'pages', page, current['id'])
    return {'excluded': ids}


def local_piece(page_id, question_id, region, normalized_sha256=None):
    with connect() as db: page = get(db, page_id, 'pages')
    if not page or not page.get('local_cuts_sha256'): return None
    expected = normalized_sha256 or page.get('normalized_sha256')
    if expected != page.get('local_cuts_normalized_sha256'): return None
    entry = next((e for e in page['local_cuts'] if e['question_id'] == question_id and e['region'] == region), None)
    if not entry: return None
    from .storage import materialize
    with zipfile.ZipFile(materialize('pages/' + page_id + '.cuts.zip')) as package: content = package.read(entry['entry'])
    if checksum(content) != entry['sha256']: raise HTTPException(409, '本地切题图校验失败，请核查扫描归档')
    return content
