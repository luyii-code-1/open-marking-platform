"""Administrator approval of manual edits before a locally held page is uploaded."""

import hashlib
import json
from string import ascii_uppercase
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse, Response

from .candidate_numbers import valid_scan_number, resolve_scanned_students
from .db import connect, get
from .dependencies import system_admin, require, scan_admin, scan_batch, operation_note
from .lifecycle import writable
from .statistics_sheet import uses_absence_mark, uses_candidate_number

router = APIRouter(prefix='/api/v1/scanner')


@router.get('/batches/{batch_id}/pages/{page_id}/preview')
def page_preview(batch_id: UUID, page_id: UUID, corrected: bool = True, current=Depends(scan_admin)):
    from .scan_files import normalized_relative
    from .storage import materialize
    with connect() as db:
        scan_batch(db, str(batch_id), current)
        page = require(db, str(page_id), 'pages')
        if page.get('batch_id') != str(batch_id):
            raise HTTPException(404, '此批次没有该页面')
        if page.get('ros_scan_only'):
            from .lifecycle import project_for
            project_id = project_for(db, 'pages', page)
        candidates = [(normalized_relative(page), True)] if corrected else []
        candidates.append(('pages/' + str(page_id) + '.image', False))
        if not corrected and page.get('upload_format') == 'jpeg-sheet-1':
            candidates.append((normalized_relative(page), True))
    if page.get('ros_scan_only'):
        from .ros_review_images import read_page
        return Response(read_page(page, project_id), media_type='image/jpeg',
                        headers={'Cache-Control': 'private, no-store', 'X-OMP-Corrected': '1'})
    for relative, normalized in candidates:
        try:
            path = materialize(relative)
        except FileNotFoundError:
            continue
        if path.is_file():
            return FileResponse(path,headers={'Cache-Control':'private, no-store','X-OMP-Corrected':str(int(normalized))})
    raise HTTPException(404, '此面的图像暂不可用')


def has_single_overmark(template, pages):
    singles = {q['id'] for q in template['questions'] if q['type'] == 'single'}
    return any(q in singles and len(v) > 1 for page in pages for q,v in (page.get('selections') or {}).items())


def validated_changes(template, side, body):
    changes = body.get('changes')
    if not isinstance(changes, dict) or not changes or changes.keys() - {'candidate_number', 'absent_mark', 'selections'}:
        raise HTTPException(422, '请提供需要更正的识读字段')
    if 'candidate_number' in changes and (side != 'front' or not uses_candidate_number(template)
            or not valid_scan_number(changes['candidate_number'], template)):
        raise HTTPException(422, '请核对当前面的准考证号和位数')
    if 'absent_mark' in changes and (side != 'front' or not uses_absence_mark(template) or type(changes['absent_mark']) is not bool):
        raise HTTPException(422, '此页面不接受该缺考标记')
    if 'selections' in changes:
        selections = changes['selections']
        page = 1 if side == 'front' else 2
        questions = {q['id']: q for q in template['questions'] if q['type'] != 'subjective' and any(r['page'] == page for r in q['regions'])}
        if not isinstance(selections, dict) or not selections:
            raise HTTPException(422, '请指定需核对的题目')
        for qid, answers in selections.items():
            q = questions.get(qid)
            if (not q or not isinstance(answers, list) or any(not isinstance(v, str) or len(v) != 1
                    or v not in ascii_uppercase[:q.get('options', 4)] for v in answers)
                    or len(answers) != len(set(answers))):
                raise HTTPException(422, '请核对题目所在面、题型和选项')
    return changes


def recognition_digest(snapshot):
    fields = {k: snapshot.get(k) for k in ('candidate_number', 'absent_mark', 'selections')}
    return hashlib.sha256(json.dumps(fields, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def approved_review(db, receipt, batch, page_id, side, result):
    row = db.execute('SELECT actor,body FROM business_audit WHERE id=? AND action=? AND object_id=?',
                     (receipt, 'scan_recognition_review', page_id)).fetchone() if isinstance(receipt, str) else None
    review = json.loads(row['body']) if row else {}
    if (review.get('batch_id') != batch['id'] or review.get('template_id') != batch['template_id']
            or review.get('group_id') != batch['group_id'] or review.get('revision') != batch['template_revision']
            or review.get('side') != side or review.get('sha256') != result.get('source_sha256')
            or review.get('digest') != recognition_digest(result)):
        raise HTTPException(409, '管理员核对记录与当前扫描页不一致，请重新核对')
    return {**review, 'actor': row['actor']}


@router.post('/recognition-reviews')
def approve_local_review(body: dict, current=Depends(scan_admin)):
    reason = operation_note(body, limit=500)
    try:
        batch_id, page_id = (str(UUID(body[k])) for k in ('batch_id', 'page_id'))
    except (ValueError, TypeError, KeyError, AttributeError):
        raise HTTPException(422, '扫描批次或页面编号无效')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        group = require(db, body.get('group_id'), 'groups')
        template = require(db, group.get('template_id'), 'templates')
        writable(db, 'groups', group)
        if (group.get('frozen') or template['id'] != body.get('template_id') or template['revision'] != body.get('revision')
                or template.get('status') != 'published' or get(db, page_id, 'pages')):
            raise HTTPException(409, '题卡已变更或上传，请刷新后核对')
        batch = get(db, batch_id, 'scan-batches')
        if batch and (batch.get('status') == 'paired' or batch['template_id'] != template['id'] or batch['group_id'] != group['id']):
            raise HTTPException(409, '扫描批次已变更，请刷新后核对')
        side, sha, before = body.get('side'), body.get('sha256'), body.get('before')
        if (side not in ('front', 'back') or not isinstance(sha, str) or len(sha) != 64 or any(c not in '0123456789abcdef' for c in sha)
                or not isinstance(before, dict) or not isinstance(before.get('selections'), dict) or len(before['selections']) > 2000):
            raise HTTPException(422, '扫描面或识读记录无效')
        changes = validated_changes(template, side, body)
        if 'candidate_number' in changes:
            resolve_scanned_students(db, group, [changes['candidate_number']], missing_status=422)
        after = {**before, **changes, 'selections': {**before['selections'], **changes.get('selections', {})}}
        previous = {}
        if body.get('previous'):
            previous = approved_review(db, body['previous'], {'id': batch_id, 'template_id': template['id'],
                'template_revision': template['revision'], 'group_id': group['id']}, page_id, side, {**before, 'source_sha256': sha})
        review = {'batch_id': batch_id, 'group_id': group['id'], 'template_id': template['id'], 'revision': template['revision'],
                  'side': side, 'sha256': sha, 'digest': recognition_digest(after), 'reason': reason.strip(), 'changes': changes,
                  'before': {k: {q: before['selections'].get(q) for q in changes[k]} if k == 'selections' else before.get(k) for k in changes},
                  'absence_changed': 'absent_mark' in changes or bool(previous.get('absence_changed'))}
        identifier = str(uuid4())
        db.execute('INSERT INTO audit(id,actor,action,object_id,body) VALUES(?,?,?,?,?)',
                   (identifier, current['id'], 'scan_recognition_review', page_id, json.dumps(review, ensure_ascii=False)))
        return {'receipt': identifier}
