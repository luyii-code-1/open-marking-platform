"""Isolated PostgreSQL tests for protected teacher student answer-sheet access."""
import hashlib
import io
import zipfile
from uuid import uuid4

from fastapi.testclient import TestClient
from PIL import Image

from server import db
from server.main import app


def _png_bytes(color=(220, 40, 40)):
    buf = io.BytesIO()
    Image.new('RGB', (40, 30), color).save(buf, format='PNG')
    return buf.getvalue()


def _jpeg_bytes(color=(40, 120, 220)):
    buf = io.BytesIO()
    Image.new('RGB', (40, 30), color).save(buf, format='JPEG')
    return buf.getvalue()


def _tiff_bytes():
    buf = io.BytesIO()
    Image.new('RGB', (40, 30), (10, 10, 10)).save(buf, format='TIFF')
    return buf.getvalue()


def _write_page_file(root, relative, data):
    target = root / relative
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data)
    return hashlib.sha256(data).hexdigest()


def test_teacher_answer_sheet_permissions_sources_archive_and_lifecycle(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    png_front = _png_bytes((200, 30, 30))
    jpeg_back = _jpeg_bytes((30, 160, 60))
    jpeg_only = _jpeg_bytes((40, 80, 210))
    png_norm = _png_bytes((90, 90, 90))
    tiff_orig = _tiff_bytes()

    with TestClient(app) as client:
        admin_cred = {'username': 'admin', 'password': 'admin-password-123', 'name': '管理员'}
        assert client.post('/api/v1/auth/bootstrap', json=admin_cred).status_code == 200
        admin_h = {'Authorization': 'Bearer ' + client.post('/api/v1/auth/login', json=admin_cred).json()['token']}

        def create_teacher(username, name):
            cred = {'username': username, 'password': f'{username}-pass-123', 'name': name}
            person = client.post('/api/v1/users', json=cred, headers=admin_h).json()
            token = client.post('/api/v1/auth/login', json=cred).json()['token']
            return person, {'Authorization': f'Bearer {token}'}

        math_t, math_h = create_teacher('math_teacher', '数学任课')
        homeroom_t, homeroom_h = create_teacher('homeroom_teacher', '班主任')
        grader_t, grader_h = create_teacher('grader_only', '仅阅卷教师')

        with db.connect() as conn:
            grade = db.put(conn, 'grades', {'name': '高二年级'})
            cls_a = db.put(conn, 'classes', {
                'name': '一班',
                'grade_id': grade['id'],
                'grade': grade['name'],
                'teacher_ids': [math_t['id'], homeroom_t['id']],
                'teaching': {
                    math_t['id']: {'subjects': ['数学']},
                    homeroom_t['id']: {'homeroom': True, 'subjects': []},
                },
            })
            cls_b = db.put(conn, 'classes', {
                'name': '二班',
                'grade_id': grade['id'],
                'grade': grade['name'],
                'teacher_ids': [],
                'teaching': {},
            })

            stu_a1 = db.put(conn, 'students', {'name': '甲生', 'candidate_number': '20260001', 'class_id': cls_a['id']})
            stu_a2 = db.put(conn, 'students', {'name': '乙生', 'candidate_number': '20260002', 'class_id': cls_a['id']})
            stu_a3 = db.put(conn, 'students', {'name': '丙生', 'candidate_number': '20260003', 'class_id': cls_a['id']})
            stu_a4 = db.put(conn, 'students', {'name': '丁生', 'candidate_number': '20260004', 'class_id': cls_a['id']})
            stu_a5 = db.put(conn, 'students', {'name': '戊生', 'candidate_number': '20260005', 'class_id': cls_a['id']})
            stu_b1 = db.put(conn, 'students', {'name': '外班生', 'candidate_number': '20260099', 'class_id': cls_b['id']})

            proj = db.put(conn, 'projects', {'name': '期中检测'})
            subj_math = db.put(conn, 'subjects', {'project_id': proj['id'], 'name': '数学'})
            subj_phys = db.put(conn, 'subjects', {'project_id': proj['id'], 'name': '物理'})

            grp_math = db.put(conn, 'groups', {'subject_id': subj_math['id'], 'grade_id': grade['id'], 'name': '数学卷', 'frozen': True})
            grp_phys = db.put(conn, 'groups', {'subject_id': subj_phys['id'], 'grade_id': grade['id'], 'name': '物理卷', 'frozen': True})
            grp_unpub = db.put(conn, 'groups', {'subject_id': subj_math['id'], 'grade_id': grade['id'], 'name': '未发布数学', 'frozen': False})

            q_math = {'id': str(uuid4()), 'number': 1, 'type': 'single', 'points': 5, 'answer': ['A']}
            tpl_math = db.put(conn, 'templates', {'group_id': grp_math['id'], 'sides': 2, 'questions': [q_math]})
            tpl_phys = db.put(conn, 'templates', {'group_id': grp_phys['id'], 'sides': 1, 'questions': [q_math]})
            tpl_unpub = db.put(conn, 'templates', {'group_id': grp_unpub['id'], 'sides': 1, 'questions': [q_math]})
            grp_math['template_id'] = tpl_math['id']
            grp_phys['template_id'] = tpl_phys['id']
            grp_unpub['template_id'] = tpl_unpub['id']
            db.put(conn, 'groups', grp_math)
            db.put(conn, 'groups', grp_phys)
            db.put(conn, 'groups', grp_unpub)

            # Grader-only teacher gets a review assignment on grp_math, NOT teaching cls_a
            db.put(conn, 'assignments', {'template_id': tpl_math['id'], 'question_id': q_math['id'], 'teacher_ids': [grader_t['id']]})

            batch_math = db.put(conn, 'scan-batches', {'group_id': grp_math['id'], 'template_id': tpl_math['id'], 'status': 'paired'})
            batch_phys = db.put(conn, 'scan-batches', {'group_id': grp_phys['id'], 'template_id': tpl_phys['id'], 'status': 'paired'})

            # stu_a1: front (original PNG + normalized PNG), back (original JPEG), plus an orphan page from batch_phys
            p_front = db.put(conn, 'pages', {'batch_id': batch_math['id'], 'side': 'front', 'sequence': 1, 'status': 'recognized'})
            p_back = db.put(conn, 'pages', {'batch_id': batch_math['id'], 'side': 'back', 'sequence': 2, 'status': 'recognized'})
            p_wrong_batch = db.put(conn, 'pages', {'batch_id': batch_phys['id'], 'side': 'front', 'sequence': 1, 'status': 'recognized'})
            _write_page_file(tmp_path, f"pages/{p_front['id']}.image", png_front)
            _write_page_file(tmp_path, f"pages/{p_front['id']}.png", png_norm)
            _write_page_file(tmp_path, f"pages/{p_back['id']}.image", jpeg_back)
            _write_page_file(tmp_path, f"pages/{p_wrong_batch['id']}.image", png_front)

            sub_a1 = db.put(conn, 'submissions', {
                'group_id': grp_math['id'], 'template_id': tpl_math['id'],
                'student_id': stu_a1['id'], 'student_snapshot': stu_a1,
                'candidate_number': stu_a1['candidate_number'],
                'pages': [p_front['id'], p_back['id'], p_wrong_batch['id']], 'status': 'completed',
            })

            # stu_a2: jpeg-sheet-1 only (.jpg) on math, and TIFF original + PNG normalized fallback on phys
            p_jpg_only = db.put(conn, 'pages', {'batch_id': batch_math['id'], 'side': 'front', 'sequence': 3, 'status': 'recognized', 'upload_format': 'jpeg-sheet-1'})
            _write_page_file(tmp_path, f"pages/{p_jpg_only['id']}.jpg", jpeg_only)
            db.put(conn, 'submissions', {
                'group_id': grp_math['id'], 'template_id': tpl_math['id'],
                'student_id': stu_a2['id'], 'student_snapshot': stu_a2,
                'candidate_number': stu_a2['candidate_number'],
                'pages': [p_jpg_only['id']], 'status': 'completed',
            })

            p_phys_tiff = db.put(conn, 'pages', {'batch_id': batch_phys['id'], 'side': 'front', 'sequence': 2, 'status': 'recognized'})
            _write_page_file(tmp_path, f"pages/{p_phys_tiff['id']}.image", tiff_orig)
            _write_page_file(tmp_path, f"pages/{p_phys_tiff['id']}.png", png_norm)
            db.put(conn, 'submissions', {
                'group_id': grp_phys['id'], 'template_id': tpl_phys['id'],
                'student_id': stu_a2['id'], 'student_snapshot': stu_a2,
                'candidate_number': stu_a2['candidate_number'],
                'pages': [p_phys_tiff['id']], 'status': 'completed',
            })

            # stu_a3: duplicate submissions in grp_math
            for _ in range(2):
                db.put(conn, 'submissions', {
                    'group_id': grp_math['id'], 'template_id': tpl_math['id'],
                    'student_id': stu_a3['id'], 'student_snapshot': stu_a3,
                    'candidate_number': stu_a3['candidate_number'],
                    'pages': [p_front['id']], 'status': 'completed',
                })

            # stu_a4: archived original scan only (local file removed, archive zip has pages/{id}.image)
            p_arch = db.put(conn, 'pages', {'batch_id': batch_math['id'], 'side': 'front', 'sequence': 4, 'status': 'recognized'})
            arch_sha = hashlib.sha256(png_front).hexdigest()
            p_arch['sha256'] = arch_sha
            db.put(conn, 'pages', p_arch)
            arch_id = str(uuid4())
            arch_zip = tmp_path / 'archives' / f'{arch_id}.zip'
            arch_zip.parent.mkdir(parents=True, exist_ok=True)
            with zipfile.ZipFile(arch_zip, 'w') as zf:
                zf.writestr(f"pages/{p_arch['id']}.image", png_front)
            db.put(conn, 'archives', {'id': arch_id, 'project_id': proj['id'], 'path': f'archives/{arch_id}.zip'})
            db.put(conn, 'archive-files', {
                'archive_id': arch_id,
                'relative': f"pages/{p_arch['id']}.image",
                'size': len(png_front),
                'sha256': arch_sha,
                'created_at': 1,
            })
            db.put(conn, 'submissions', {
                'group_id': grp_math['id'], 'template_id': tpl_math['id'],
                'student_id': stu_a4['id'], 'student_snapshot': stu_a4,
                'candidate_number': stu_a4['candidate_number'],
                'pages': [p_arch['id']], 'status': 'completed',
            })

            # stu_a5: unscanned (no submission, in grade)
            # stu_b1: other class
            p_b1 = db.put(conn, 'pages', {'batch_id': batch_math['id'], 'side': 'front', 'sequence': 5, 'status': 'recognized'})
            _write_page_file(tmp_path, f"pages/{p_b1['id']}.image", png_front)
            db.put(conn, 'submissions', {
                'group_id': grp_math['id'], 'template_id': tpl_math['id'],
                'student_id': stu_b1['id'], 'student_snapshot': stu_b1,
                'candidate_number': stu_b1['candidate_number'],
                'pages': [p_b1['id']], 'status': 'completed',
            })

            # Unpublished group submission
            batch_unpub = db.put(conn, 'scan-batches', {'group_id': grp_unpub['id'], 'template_id': tpl_unpub['id'], 'status': 'paired'})
            p_unpub = db.put(conn, 'pages', {'batch_id': batch_unpub['id'], 'side': 'front', 'sequence': 1, 'status': 'recognized'})
            _write_page_file(tmp_path, f"pages/{p_unpub['id']}.image", png_front)
            db.put(conn, 'submissions', {
                'group_id': grp_unpub['id'], 'template_id': tpl_unpub['id'],
                'student_id': stu_a1['id'], 'student_snapshot': stu_a1,
                'candidate_number': stu_a1['candidate_number'],
                'pages': [p_unpub['id']], 'status': 'completed',
            })

        # 1. Unauthenticated -> 401 with private, no-store
        r_anon = client.get(f"/api/v1/analysis/groups/{grp_math['id']}/students/{stu_a1['id']}/answer-sheet")
        assert r_anon.status_code == 401
        assert 'no-store' in r_anon.headers.get('cache-control', '')

        # 2. Admin-only endpoints remain admin-only for teachers
        assert client.get(f"/api/v1/projects/{proj['id']}/scanned-sheets", headers=math_h).status_code == 403
        assert client.get(f"/api/v1/pages/{p_front['id']}/image", headers=math_h).status_code == 403

        # 3. Subject teacher can view own class + own subject, orphan wrong-batch page excluded
        r_meta = client.get(f"/api/v1/analysis/groups/{grp_math['id']}/students/{stu_a1['id']}/answer-sheet", headers=math_h)
        assert r_meta.status_code == 200
        assert r_meta.headers.get('cache-control') == 'private, no-store'
        meta = r_meta.json()
        assert meta['status'] == 'available'
        assert meta['sides'] == 2
        assert [p['id'] for p in meta['pages']] == [p_front['id'], p_back['id']]
        assert p_wrong_batch['id'] not in [p['id'] for p in meta['pages']]

        # Front normalized PNG (preferred over original) & Back original JPEG
        r_img_f = client.get(meta['pages'][0]['image_url'], headers=math_h)
        assert r_img_f.status_code == 200
        assert r_img_f.headers['content-type'] == 'image/png'
        assert r_img_f.headers['x-omp-sheet-source'] == 'normalized_sheet'
        assert r_img_f.headers['x-content-type-options'] == 'nosniff'
        assert r_img_f.headers['cache-control'] == 'private, no-store'
        assert r_img_f.content == png_norm

        r_img_b = client.get(meta['pages'][1]['image_url'], headers=math_h)
        assert r_img_b.status_code == 200
        assert r_img_b.headers['content-type'] == 'image/jpeg'
        assert r_img_b.headers['x-omp-sheet-source'] == 'original_scan'
        assert r_img_b.content == jpeg_back

        # Cross-page / wrong-batch page rejected
        r_cross = client.get(f"/api/v1/analysis/groups/{grp_math['id']}/students/{stu_a1['id']}/answer-sheet/pages/{p_wrong_batch['id']}", headers=math_h)
        assert r_cross.status_code == 404
        r_cross2 = client.get(f"/api/v1/analysis/groups/{grp_math['id']}/students/{stu_a1['id']}/answer-sheet/pages/{p_b1['id']}", headers=math_h)
        assert r_cross2.status_code == 404

        # 4. Subject teacher denied other subject (phys), other class (stu_b1), and grader-only teacher denied
        assert client.get(f"/api/v1/analysis/groups/{grp_phys['id']}/students/{stu_a2['id']}/answer-sheet", headers=math_h).status_code == 403
        assert client.get(f"/api/v1/analysis/groups/{grp_math['id']}/students/{stu_b1['id']}/answer-sheet", headers=math_h).status_code == 403
        assert client.get(f"/api/v1/analysis/groups/{grp_math['id']}/students/{stu_a1['id']}/answer-sheet", headers=grader_h).status_code == 403

        # 5. Homeroom teacher can view ALL subjects of homeroom class (including TIFF fallback to normalized PNG)
        r_hr_math = client.get(f"/api/v1/analysis/groups/{grp_math['id']}/students/{stu_a1['id']}/answer-sheet", headers=homeroom_h)
        assert r_hr_math.status_code == 200
        r_hr_phys = client.get(f"/api/v1/analysis/groups/{grp_phys['id']}/students/{stu_a2['id']}/answer-sheet", headers=homeroom_h)
        assert r_hr_phys.status_code == 200
        r_hr_phys_img = client.get(r_hr_phys.json()['pages'][0]['image_url'], headers=homeroom_h)
        assert r_hr_phys_img.status_code == 200
        assert r_hr_phys_img.headers['content-type'] == 'image/png'
        assert r_hr_phys_img.headers['x-omp-sheet-source'] == 'normalized_sheet'
        assert r_hr_phys_img.content == png_norm

        # 6. jpeg-sheet-1 only -> normalized_jpeg
        r_jpg_meta = client.get(f"/api/v1/analysis/groups/{grp_math['id']}/students/{stu_a2['id']}/answer-sheet", headers=math_h)
        assert r_jpg_meta.status_code == 200
        r_jpg_img = client.get(r_jpg_meta.json()['pages'][0]['image_url'], headers=math_h)
        assert r_jpg_img.status_code == 200
        assert r_jpg_img.headers['content-type'] == 'image/jpeg'
        assert r_jpg_img.headers['x-omp-sheet-source'] == 'normalized_jpeg'
        assert r_jpg_img.content == jpeg_only

        # 7. Duplicate submissions -> duplicate_submissions / 409
        r_dup = client.get(f"/api/v1/analysis/groups/{grp_math['id']}/students/{stu_a3['id']}/answer-sheet", headers=math_h)
        assert r_dup.status_code == 200
        assert r_dup.json()['status'] == 'duplicate_submissions'
        assert r_dup.json()['pages'] == []
        assert client.get(f"/api/v1/analysis/groups/{grp_math['id']}/students/{stu_a3['id']}/answer-sheet/pages/{p_front['id']}", headers=math_h).status_code == 409

        # 8. Unscanned student -> unscanned / 404
        r_unscanned = client.get(f"/api/v1/analysis/groups/{grp_math['id']}/students/{stu_a5['id']}/answer-sheet", headers=math_h)
        assert r_unscanned.status_code == 200
        assert r_unscanned.json()['status'] == 'unscanned'

        # 9. Archived original scan -> retrieved cleanly
        r_arch_meta = client.get(f"/api/v1/analysis/groups/{grp_math['id']}/students/{stu_a4['id']}/answer-sheet", headers=math_h)
        assert r_arch_meta.status_code == 200
        r_arch_img = client.get(r_arch_meta.json()['pages'][0]['image_url'], headers=math_h)
        assert r_arch_img.status_code == 200
        assert r_arch_img.headers['x-omp-sheet-source'] == 'original_scan'
        assert r_arch_img.content == png_front

        # 10. Live results share the same subject and class boundary.
        live_url = f"/api/v1/analysis/groups/{grp_unpub['id']}/students/{stu_a1['id']}/answer-sheet"
        for auth in (math_h, admin_h):
            live_sheet = client.get(live_url, headers=auth)
            assert live_sheet.status_code == 200, live_sheet.text
            assert client.get(live_sheet.json()['pages'][0]['image_url'], headers=auth).content == png_front
        assert client.get(live_url, headers=grader_h).status_code == 403

        # 11. A transfer changes live visibility. Published sheets retain the exam class.
        cached_img_url = meta['pages'][0]['image_url']
        with db.connect() as conn:
            snapshot = db.put(conn, 'result-snapshots', {'group_id': grp_math['id'], 'rows': [{
                'student_id': stu_a1['id'], 'submission_id': sub_a1['id'], 'class_id': cls_a['id'],
                'class_name': cls_a['name'], 'candidate_number': stu_a1['candidate_number'], 'name': stu_a1['name'],
            }]})
            db.put(conn, 'groups', {**grp_math, 'result_snapshot_id': snapshot['id']})
            db.put(conn, 'students', {**stu_a1, 'class_id': cls_b['id']})
        assert client.get(cached_img_url, headers=math_h).content == png_norm
        assert client.get(live_url, headers=math_h).status_code == 403
        with db.connect() as conn:
            db.put(conn, 'students', stu_a1)

        # 12. Publication alone does not affect access to metadata, GET or Range.
        with db.connect() as conn:
            grp_now = db.get(conn, grp_math['id'], 'groups')
            grp_now['frozen'] = False
            db.put(conn, 'groups', grp_now)
        r_unpub_get = client.get(cached_img_url, headers=math_h)
        assert r_unpub_get.status_code == 200 and r_unpub_get.content == png_norm
        assert 'no-store' in r_unpub_get.headers.get('cache-control', '')
        r_unpub_range = client.get(cached_img_url, headers={**math_h, 'Range': 'bytes=0-15'})
        assert r_unpub_range.status_code == 206 and r_unpub_range.content == png_norm[:16]
        assert 'no-store' in r_unpub_range.headers.get('cache-control', '')

        # 13. Restore published, then revoke teaching -> 403 on metadata, direct GET, and Range
        with db.connect() as conn:
            grp_now = db.get(conn, grp_math['id'], 'groups')
            grp_now['frozen'] = True
            db.put(conn, 'groups', grp_now)
        assert client.put(f"/api/v1/classes/{cls_a['id']}", json={'teacher_ids': [homeroom_t['id']]}, headers=admin_h).status_code == 200
        assert client.get(live_url, headers=math_h).status_code == 403
        assert client.get(f"/api/v1/analysis/groups/{grp_math['id']}/students/{stu_a1['id']}/answer-sheet", headers=math_h).status_code == 403
        r_revoked_get = client.get(cached_img_url, headers=math_h)
        assert r_revoked_get.status_code == 403
        assert 'no-store' in r_revoked_get.headers.get('cache-control', '')
        r_revoked_range = client.get(cached_img_url, headers={**math_h, 'Range': 'bytes=0-15'})
        assert r_revoked_range.status_code == 403
        assert 'no-store' in r_revoked_range.headers.get('cache-control', '')
        assert client.get(f"/api/v1/analysis/groups/{grp_math['id']}/students/{stu_a1['id']}/answer-sheet", headers=homeroom_h).status_code == 200

        # 14. scans_purged -> purged metadata & 410 on image without restoring
        with db.connect() as conn:
            proj_now = db.get(conn, proj['id'], 'projects')
            proj_now['scans_purged'] = {'plan_id': 'done', 'purged_at': 1}
            db.put(conn, 'projects', proj_now)
        r_purged = client.get(f"/api/v1/analysis/groups/{grp_math['id']}/students/{stu_a1['id']}/answer-sheet", headers=homeroom_h)
        assert r_purged.status_code == 200
        assert r_purged.json()['status'] == 'purged'
        assert r_purged.json()['pages'] == []
        r_purged_img = client.get(f"/api/v1/analysis/groups/{grp_math['id']}/students/{stu_a1['id']}/answer-sheet/pages/{p_front['id']}", headers=homeroom_h)
        assert r_purged_img.status_code == 410
        assert 'no-store' in r_purged_img.headers.get('cache-control', '')
