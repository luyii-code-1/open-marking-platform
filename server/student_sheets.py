"""Protected read-only access to student answer-sheet scans for authorized teachers."""
from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response

from .class_memberships import class_type, memberships
from .db import connect, find, get
from .dependencies import user as session_user
from .lifecycle import project_writable
from .review import result_class_scope
from .scan_files import normalized_relative
from .school import group_students, student_view
from .statistics_projects import is_statistics_group
from .storage import local_path, materialize

router = APIRouter(prefix='/api/v1/analysis')

NO_STORE_HEADERS = {'Cache-Control': 'private, no-store'}

SOURCE_LABELS = {
    'original_scan': '原始扫描图',
    'normalized_sheet': '校正整面',
    'normalized_jpeg': '全幅整面 JPEG',
}

BROWSER_SAFE_MIMES = ('image/jpeg', 'image/png', 'image/webp', 'image/gif')


def _merge_no_store(headers: dict | None = None) -> dict:
    merged = dict(headers or {})
    merged['Cache-Control'] = 'private, no-store'
    return merged


def _deny(status_code: int, detail: str, headers: dict | None = None):
    raise HTTPException(status_code=status_code, detail=detail, headers=_merge_no_store(headers))


def _sheet_user(request: Request, authorization: str | None = Header(default=None)):
    try:
        return session_user(authorization=authorization, request=request)
    except HTTPException as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail=exc.detail,
            headers=_merge_no_store(exc.headers),
        )


def _detect_safe_image_mime(path) -> str | None:
    try:
        with path.open('rb') as stream:
            header = stream.read(16)
    except OSError:
        return None
    if header.startswith(b'\xff\xd8\xff'):
        return 'image/jpeg'
    if header.startswith(b'\x89PNG\r\n\x1a\n'):
        return 'image/png'
    if len(header) >= 12 and header[:4] == b'RIFF' and header[8:12] == b'WEBP':
        return 'image/webp'
    if header.startswith((b'GIF87a', b'GIF89a')):
        return 'image/gif'
    return None


def _expected_source_kind(page: dict) -> str | None:
    if page.get('upload_format') == 'jpeg-sheet-1':
        return 'normalized_jpeg'
    local_norm = local_path(normalized_relative(page))
    if local_norm.is_file():
        return 'normalized_sheet'
    local_orig = local_path(f"pages/{page['id']}.image")
    if local_orig.is_file():
        return 'original_scan' if _detect_safe_image_mime(local_orig) else 'normalized_sheet'
    return 'normalized_sheet' if page.get('normalized_sha256') else None


def _resolve_student_identity(db, group: dict, student_id: str, subs: list[dict], allowed_classes: set[str] | None, subject: str):
    live = bool(group.get('grade_id') and not group.get('frozen'))
    student_rec = get(db, student_id, 'students') if student_id else None
    classes = {c['id']: c for c in find(db, 'classes')}

    def authorized_class(class_id):
        if allowed_classes is None or (class_id in allowed_classes and class_type(classes.get(class_id, {})) == 'administrative'):
            return None
        for cls in memberships(student_rec or {}, classes, subject):
            if cls['id'] in allowed_classes:
                return cls
        _deny(403, '无权查看该学生答题卡')

    # Published results keep the exam-time administrative class. Teaching-class
    # membership is still evaluated live, as it is in class_memberships.score_rows.
    if group.get('frozen') and group.get('result_snapshot_id'):
        snapshot = get(db, group['result_snapshot_id'], 'result-snapshots')
        if snapshot is not None:
            row = next((r for r in snapshot['rows'] if r.get('student_id') == student_id), None)
            if not row or (len(subs) == 1 and row.get('submission_id') != subs[0]['id']):
                _deny(403, '无权查看该学生答题卡')
            target = authorized_class(row.get('class_id'))
            info = {k: row.get(k) for k in ('student_id', 'name', 'candidate_number', 'class_id', 'class_name', 'grade', 'status')}
            if target:
                info.update(class_id=target['id'], class_name=target['name'], grade=target.get('grade', ''))
            return info

    if subs:
        sub = subs[0]
        snap = sub.get('student_snapshot') or {}
        if live:
            view = student_view(db, student_rec) if student_rec else {}
            class_id = view.get('class_id') or snap.get('class_id')
            name = view.get('name') or snap.get('name', '')
            candidate_number = view.get('candidate_number') or sub.get('candidate_number', '')
            class_name = view.get('class_name') or snap.get('class_name') or (classes.get(class_id) or {}).get('name', '')
            grade = view.get('grade') or snap.get('grade') or (classes.get(class_id) or {}).get('grade', '')
        else:
            class_id = snap.get('class_id') or (student_rec or {}).get('class_id')
            name = snap.get('name') or (student_rec or {}).get('name', '')
            candidate_number = sub.get('candidate_number') or snap.get('candidate_number') or (student_rec or {}).get('candidate_number', '')
            cls = classes.get(class_id) or {}
            class_name = snap.get('class_name') or cls.get('name', '')
            grade = snap.get('grade') or cls.get('grade', '')
        target = authorized_class(class_id)
        if target:
            class_id, class_name, grade = target['id'], target['name'], target.get('grade', '')
        return {
            'student_id': student_id,
            'name': name,
            'candidate_number': candidate_number,
            'class_id': class_id,
            'class_name': class_name,
            'grade': grade,
            'status': sub.get('status') or 'completed',
        }

    members = group_students(db, group) or []
    member = next((m for m in members if m.get('id') == student_id), None)
    if not member:
        _deny(403, '无权查看该学生答题卡')
    if live:
        view = student_view(db, member)
        class_id = view.get('class_id')
        info = {
            'student_id': student_id,
            'name': view.get('name', ''),
            'candidate_number': view.get('candidate_number', ''),
            'class_id': class_id,
            'class_name': view.get('class_name', ''),
            'grade': view.get('grade', ''),
            'status': 'unscanned',
        }
    else:
        class_id = member.get('class_id')
        cls = classes.get(class_id) or {}
        info = {
            'student_id': student_id,
            'name': member.get('name', ''),
            'candidate_number': member.get('candidate_number', ''),
            'class_id': class_id,
            'class_name': member.get('class_name') or cls.get('name', ''),
            'grade': member.get('grade') or cls.get('grade', ''),
            'status': 'unscanned',
        }
    target = authorized_class(class_id)
    if target:
        info.update(class_id=target['id'], class_name=target['name'], grade=target.get('grade', ''))
    return info


def _authorize_student_sheet(db, group_id: str, student_id: str, current: dict):
    group = get(db, group_id, 'groups')
    if not group:
        _deny(404, '题卡不存在')
    if is_statistics_group(db, group):
        _deny(404, '统计项目不支持查看答题卡原卡')
    subject = get(db, group.get('subject_id'), 'subjects')
    project = get(db, subject.get('project_id'), 'projects') if subject else None
    if not subject or not project or project.get('category') == 'statistics':
        _deny(404, '所属考试或科目不存在')

    try:
        allowed_classes = result_class_scope(db, group, current)
    except HTTPException as exc:
        _deny(exc.status_code, str(exc.detail), exc.headers)

    subs = find(db, 'submissions', group_id=group['id'], student_id=student_id)
    student = _resolve_student_identity(db, group, student_id, subs, allowed_classes, subject['name'].strip())
    return project, subject, group, student, subs


def _verified_pages(db, group_id: str, sub: dict) -> list[dict]:
    pages = []
    for pid in sub.get('pages') or []:
        page = get(db, pid, 'pages')
        if not page or page.get('excluded'):
            continue
        linked = page.get('linked_submission_id')
        if linked and linked != sub['id']:
            continue
        batch_id = page.get('batch_id')
        batch = get(db, batch_id, 'scan-batches') if batch_id else None
        if not batch or batch.get('group_id') != group_id:
            continue
        pages.append(page)
    return pages


def _resolve_submission(db, project: dict, group: dict, student: dict, subs: list[dict]):
    if len(subs) > 1:
        return 'duplicate_submissions', None, []
    if len(subs) == 0:
        return ('absent' if student.get('status') == 'absent' else 'unscanned'), None, []
    sub = subs[0]
    if project.get('scans_purged'):
        return 'purged', sub, []
    try:
        project_writable(db, project['id'])
    except HTTPException as exc:
        _deny(exc.status_code, str(exc.detail), exc.headers)
    pages = _verified_pages(db, group['id'], sub)
    if not pages:
        return ('absent' if sub.get('status') == 'absent' else 'missing'), sub, []
    return 'available', sub, pages


@router.get('/groups/{group_id}/students/{student_id}/answer-sheet')
def student_answer_sheet(group_id: str, student_id: str, current=Depends(_sheet_user)):
    with connect() as db:
        db.execute('BEGIN')
        project, subject, group, student, subs = _authorize_student_sheet(db, group_id, student_id, current)
        status, sub, pages = _resolve_submission(db, project, group, student, subs)
        template_id = (sub or {}).get('template_id') or group.get('template_id')
        template = get(db, template_id, 'templates') if template_id else None
        page_items = []
        if status == 'available':
            for page in pages:
                kind = _expected_source_kind(page)
                page_items.append({
                    'id': page['id'],
                    'side': page.get('side') or 'front',
                    'sequence': page.get('sequence'),
                    'source_kind': kind,
                    'source_label': SOURCE_LABELS[kind] if kind else None,
                    'image_url': f"/api/v1/analysis/groups/{group_id}/students/{student_id}/answer-sheet/pages/{page['id']}",
                    'recognition_osd': page.get('recognition_osd'),
                    'selections': page.get('selections') or {},
                    'absent_mark': bool(page.get('absent_mark')),
                })
        sides = max(
            int((template or {}).get('sides') or 1),
            2 if any(p['side'] == 'back' for p in page_items) else 1,
        )
        messages = {
            'available': '',
            'purged': '该考试的扫描文件已清理，无法查看答题卡原卡。成绩和统计仍可查询与导出。',
            'unscanned': '该学生在本题卡暂无扫描答卷。',
            'absent': '该学生标记为缺考，暂无扫描答卷。',
            'missing': '该学生答卷暂无可查看的扫描页面。',
            'duplicate_submissions': '该学生在本题卡存在多份异常答卷，不自动展示原卡，请联系管理员核查。',
        }
        from .osd import build_osd_geometry
        payload = {
            'status': status,
            'message': messages[status],
            'scans_purged': bool(project.get('scans_purged')),
            'group_id': group['id'],
            'group_name': group.get('name', ''),
            'project_id': project['id'],
            'project_name': project.get('name', ''),
            'subject_id': subject['id'],
            'subject_name': subject.get('name', ''),
            'student_id': student_id,
            'student_name': student.get('name', ''),
            'candidate_number': student.get('candidate_number', ''),
            'class_id': student.get('class_id'),
            'class_name': student.get('class_name', ''),
            'grade': student.get('grade', ''),
            'sides': sides,
            'absent_mark': (sub or {}).get('status') == 'absent',
            'pages': page_items,
            'osd_geometry': build_osd_geometry(template),
        }
        return JSONResponse(payload, headers=NO_STORE_HEADERS)


@router.get('/groups/{group_id}/students/{student_id}/answer-sheet/pages/{page_id}')
def student_answer_sheet_page(group_id: str, student_id: str, page_id: str, ticket: bool = False, current=Depends(_sheet_user)):
    with connect() as db:
        db.execute('BEGIN')
        project, _, group, student, subs = _authorize_student_sheet(db, group_id, student_id, current)
        status, _, pages = _resolve_submission(db, project, group, student, subs)
        if status == 'purged':
            _deny(410, '该考试的扫描文件已清理，保留成绩查询与导出')
        if status == 'duplicate_submissions':
            _deny(409, '该学生在本题卡存在多份异常答卷，无法直接展示原卡')
        if status != 'available':
            _deny(404, '该学生暂无可查看的答题卡原图')
        page = next((p for p in pages if p['id'] == page_id), None)
        if not page:
            _deny(404, '该扫描页不属于当前学生答卷')
        if ticket:
            from .scan_image_access import page_grant
            grant = page_grant(db, page, project['id'])
            if grant:
                grant['source_kind'] = 'normalized_jpeg'
            return JSONResponse(grant, headers={'Cache-Control': 'private, no-store'})

    if page.get('upload_format') == 'jpeg-sheet-1':
        candidates = [('normalized_jpeg', normalized_relative(page))]
    else:
        candidates = [
            ('normalized_sheet', normalized_relative(page)),
            ('original_scan', f"pages/{page['id']}.image"),
        ]

    for source_kind, relative in candidates:
        remote = page.get('ros_scan_only')
        try:
            if remote:
                from .ros_review_images import read_page
                content = read_page(page, project['id'])
                mime = 'image/jpeg'
            else:
                path = materialize(relative)
                mime = _detect_safe_image_mime(path)
        except HTTPException as exc:
            _deny(exc.status_code, str(exc.detail), exc.headers)
        except FileNotFoundError:
            continue
        if mime not in BROWSER_SAFE_MIMES:
            continue
        # Re-verify authorization and page validity after retrieval before streaming bytes.
        with connect() as db:
            db.execute('BEGIN')
            project2, _, group2, student2, subs2 = _authorize_student_sheet(db, group_id, student_id, current)
            status2, _, pages2 = _resolve_submission(db, project2, group2, student2, subs2)
            if status2 == 'purged':
                _deny(410, '该考试的扫描文件已清理，保留成绩查询与导出')
            if status2 == 'duplicate_submissions':
                _deny(409, '该学生在本题卡存在多份异常答卷，无法直接展示原卡')
            if status2 != 'available' or not any(
                p['id'] == page_id and (not remote or p.get('normalized_sha256') == page['normalized_sha256'])
                for p in pages2
            ):
                _deny(404, '该扫描页已不可用')
        response_type, image = (Response, content) if remote else (FileResponse, path)
        return response_type(
            image,
            media_type=mime,
            headers={
                'Cache-Control': 'private, no-store',
                'X-Content-Type-Options': 'nosniff',
                'X-OMP-Sheet-Source': source_kind,
            },
        )

    _deny(404, '答题卡原图文件缺失或格式不支持预览')
