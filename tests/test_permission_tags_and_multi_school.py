"""Isolated tests for built-in permission tags, custom permission tags, school tags, and multiple student candidate numbers."""
import io
from uuid import uuid4

from fastapi.testclient import TestClient
from openpyxl import Workbook

from server import db
from server.main import app


def _xlsx_bytes(headers, rows):
    book = Workbook()
    ws = book.active
    ws.append(headers)
    for row in rows:
        ws.append(row)
    buf = io.BytesIO()
    book.save(buf)
    book.close()
    return buf.getvalue()


def test_builtin_and_custom_permission_tags_with_multi_school_scope(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin_cred = {'username': 'admin', 'password': 'administrator-password', 'name': '管理员'}
        assert client.post('/api/v1/auth/bootstrap', json=admin_cred).status_code == 200
        admin_h = {'Authorization': 'Bearer ' + client.post('/api/v1/auth/login', json=admin_cred).json()['token']}

        def create_user(username, name, role='teacher'):
            cred = {'username': username, 'password': f'{username}-pass-123', 'name': name, 'role': role}
            created = client.post('/api/v1/users', json=cred, headers=admin_h).json()
            token = client.post('/api/v1/auth/login', json={'username': username, 'password': cred['password']}).json()['token']
            return created, {'Authorization': f'Bearer {token}'}

        manager_u, manager_h = create_user('mgr1', '教务主任', role='manager')
        subj_leader, subj_h = create_user('subj_leader', '数学组长')
        grade_leader, grade_h = create_user('grade_leader', '段长')
        detached_leader, detached_h = create_user('detached_leader', '脱产组长')
        custom_u, custom_h = create_user('custom_u', '实验班主管')

        # Create school tags and custom tags via /tags
        r_sch_a = client.post('/api/v1/tags', json={'name': '一中', 'category': 'school'}, headers=admin_h)
        assert r_sch_a.status_code == 201, r_sch_a.text
        r_sch_b = client.post('/api/v1/tags', json={'name': '二中', 'category': 'school'}, headers=admin_h)
        assert r_sch_b.status_code == 201, r_sch_b.text

        # Reserved tag names cannot be created as custom tags
        assert client.post('/api/v1/tags', json={'name': '学科组长'}, headers=admin_h).status_code == 409
        assert client.post('/api/v1/tags', json={'name': '年级段长'}, headers=admin_h).status_code == 409

        with db.connect() as conn:
            g1 = db.put(conn, 'grades', {'name': '高一', 'archived': False})
            g2 = db.put(conn, 'grades', {'name': '高二', 'archived': False})

            c_a1 = db.put(conn, 'classes', {'name': '1班', 'grade_id': g1['id'], 'grade': '高一', 'tags': ['一中', '重点'], 'teacher_ids': [subj_leader['id'], grade_leader['id']], 'teaching': {subj_leader['id']: {'subjects': ['数学'], 'homeroom': False}, grade_leader['id']: {'subjects': ['语文'], 'homeroom': False}}})
            c_a2 = db.put(conn, 'classes', {'name': '2班', 'grade_id': g1['id'], 'grade': '高一', 'tags': ['一中', '实验'], 'teacher_ids': [], 'teaching': {}})
            c_b1 = db.put(conn, 'classes', {'name': '1班', 'grade_id': g1['id'], 'grade': '高一', 'tags': ['二中', '重点'], 'teacher_ids': [], 'teaching': {}})
            c_g2 = db.put(conn, 'classes', {'name': '1班', 'grade_id': g2['id'], 'grade': '高二', 'tags': ['一中', '重点'], 'teacher_ids': [], 'teaching': {}})

            s_a1 = db.put(conn, 'students', {'name': '一中甲', 'candidate_number': '1001', 'class_id': c_a1['id']})
            s_a2 = db.put(conn, 'students', {'name': '一中乙', 'candidate_number': '1002', 'class_id': c_a2['id']})
            s_b1 = db.put(conn, 'students', {'name': '二中丙', 'candidate_number': '2001', 'class_id': c_b1['id']})
            s_g2 = db.put(conn, 'students', {'name': '高二丁', 'candidate_number': '3001', 'class_id': c_g2['id']})

            proj = db.put(conn, 'projects', {'name': '联考期中'})
            sub_math = db.put(conn, 'subjects', {'project_id': proj['id'], 'name': '数学'})
            sub_phys = db.put(conn, 'subjects', {'project_id': proj['id'], 'name': '物理'})

            # Published math & physics for g1, unpublished math for g1, published math for g2
            grp_math_pub = db.put(conn, 'groups', {'subject_id': sub_math['id'], 'grade_id': g1['id'], 'name': '高一数学(已发)', 'frozen': True})
            grp_math_unpub = db.put(conn, 'groups', {'subject_id': sub_math['id'], 'grade_id': g1['id'], 'name': '高一数学(未发)', 'frozen': False})
            grp_phys_pub = db.put(conn, 'groups', {'subject_id': sub_phys['id'], 'grade_id': g1['id'], 'name': '高一物理(已发)', 'frozen': True})
            grp_g2_math = db.put(conn, 'groups', {'subject_id': sub_math['id'], 'grade_id': g2['id'], 'name': '高二数学(已发)', 'frozen': True})

            q1 = {'id': str(uuid4()), 'number': 1, 'type': 'single', 'points': 10, 'options': 4, 'answer': ['A']}
            for grp, stus, score in [
                (grp_math_pub, [s_a1, s_a2, s_b1], 10),
                (grp_math_unpub, [s_a1, s_a2, s_b1], 8),
                (grp_phys_pub, [s_a1, s_a2, s_b1], 6),
                (grp_g2_math, [s_g2], 9),
            ]:
                tpl = db.put(conn, 'templates', {'group_id': grp['id'], 'sides': 1, 'questions': [q1]})
                roster = db.put(conn, 'rosters', {'group_id': grp['id'], 'students': stus})
                db.put(conn, 'groups', {**grp, 'template_id': tpl['id'], 'roster_id': roster['id']})
                for stu in stus:
                    page = db.put(conn, 'pages', {'selections': {q1['id']: ['A'] if score == 10 else ['B']}})
                    db.put(conn, 'submissions', {'group_id': grp['id'], 'template_id': tpl['id'], 'student_id': stu['id'], 'candidate_number': stu['candidate_number'], 'pages': [page['id']], 'status': 'ready', 'objective_overrides': {q1['id']: ['A']}})

        # Only the system administrator may change teaching assignments and grants.
        assert client.put(f"/api/v1/teaching/teacher/{manager_u['id']}", json={'tags': ['年级段长']}, headers=manager_h).status_code == 403
        assert client.put(f"/api/v1/teaching/teacher/{subj_leader['id']}", json={'tags': ['学科组长']}, headers=manager_h).status_code == 403
        for grp in (grp_math_pub, grp_math_unpub):
            query = {'group_id': grp['id']}
            assert {r['candidate_number'] for r in client.get('/api/v1/results', params=query, headers=manager_h).json()} == {'1001', '1002', '2001'}
            assert client.get('/api/v1/analysis/paper-lesson', params={**query, 'class_id': c_b1['id']}, headers=manager_h).status_code == 200
            assert client.get(f"/api/v1/analysis/groups/{grp['id']}/students/{s_b1['id']}/answer-sheet", headers=manager_h).status_code == 200
            exported = client.get('/api/v1/results/export', params=query, headers=manager_h)
            assert exported.status_code == 200 and '二中丙' in exported.text

        # subj_leader: 一中 + 学科组长 (inherits 高一, 数学, 一中)
        r = client.put(f"/api/v1/teaching/teacher/{subj_leader['id']}", json={
            'subjects': ['数学'],
            'grade_ids': [g1['id']],
            'school_tags': ['一中'],
            'tags': ['学科组长'],
            'permission_scopes': {'subject_leader': {'grade_ids': [], 'subjects': [], 'school_mode': 'inherit', 'school_tags': []}},
        }, headers=admin_h)
        assert r.status_code == 200, r.text

        # grade_leader: 一中 + 年级段长 (inherits 高一, 一中 -> all subjects in 一中 高一)
        assert client.put(f"/api/v1/teaching/teacher/{grade_leader['id']}", json={
            'subjects': ['语文'],
            'grade_ids': [g1['id']],
            'school_tags': ['一中'],
            'tags': ['年级段长'],
            'permission_scopes': {'grade_leader': {'subject_mode': 'all'}},
        }, headers=admin_h).status_code == 200

        # detached_leader: no taught classes, explicit scope across both schools for 高一数学
        assert client.put(f"/api/v1/teaching/teacher/{detached_leader['id']}", json={
            'subjects': [],
            'grade_ids': [],
            'school_tags': ['一中'],
            'tags': ['学科组长'],
            'permission_scopes': {'subject_leader': {'grade_ids': [g1['id']], 'subjects': ['数学'], 'school_mode': 'all', 'school_tags': []}},
        }, headers=admin_h).status_code == 200

        # Legacy include_unpublished flags no longer limit the selected scope.
        custom_tag = client.post('/api/v1/tags', json={
            'name': '重点物理督导',
            'category': 'custom',
            'teacher_ids': [custom_u['id']],
            'permissions': {
                'enabled': True,
                'school_mode': 'all',
                'grade_mode': 'selected',
                'grade_ids': [g1['id']],
                'class_mode': 'tags',
                'class_tags': ['重点'],
                'subject_mode': 'selected',
                'subjects': ['物理'],
                'include_unpublished': False,
            },
        }, headers=admin_h)
        assert custom_tag.status_code == 201, custom_tag.text
        custom_tag_id = custom_tag.json()['id']

        # 1. Verify subj_leader sees 一中 高一 数学 (both published & unpublished), NOT 二中, NOT 物理, NOT 高二
        subj_math_pub = client.get('/api/v1/results', params={'group_id': grp_math_pub['id']}, headers=subj_h)
        assert subj_math_pub.status_code == 200
        assert {r['candidate_number'] for r in subj_math_pub.json()} == {'1001', '1002'}
        subj_math_unpub = client.get('/api/v1/results', params={'group_id': grp_math_unpub['id']}, headers=subj_h)
        assert subj_math_unpub.status_code == 200
        assert {r['candidate_number'] for r in subj_math_unpub.json()} == {'1001', '1002'}
        assert client.get('/api/v1/results', params={'group_id': grp_phys_pub['id']}, headers=subj_h).status_code == 403
        assert client.get('/api/v1/results', params={'group_id': grp_g2_math['id']}, headers=subj_h).status_code == 403

        # 2. Lessons and exports respect school scope regardless of publication.
        for grp in (grp_math_pub, grp_math_unpub):
            query = {'group_id': grp['id']}
            lesson = client.get('/api/v1/analysis/paper-lesson', params={**query, 'class_id': c_a2['id']}, headers=subj_h)
            assert lesson.status_code == 200, lesson.text
            assert '二中' not in lesson.text and '2001' not in lesson.text
            assert client.get('/api/v1/analysis/paper-lesson', params={**query, 'class_id': c_b1['id']}, headers=subj_h).status_code == 403
            assert client.get('/api/v1/results/export', params={**query, 'class_ids': c_b1['id']}, headers=subj_h).status_code == 403
            exported = client.get('/api/v1/results/export', params={**query, 'class_ids': c_a2['id']}, headers=subj_h)
            assert exported.status_code == 200 and '一中乙' in exported.text and '二中丙' not in exported.text

        # 3. Verify grade_leader sees all subjects (math + phys) in 一中 高一 (published & unpublished), NOT 二中, NOT 高二
        assert {r['candidate_number'] for r in client.get('/api/v1/results', params={'group_id': grp_math_pub['id']}, headers=grade_h).json()} == {'1001', '1002'}
        assert {r['candidate_number'] for r in client.get('/api/v1/results', params={'group_id': grp_phys_pub['id']}, headers=grade_h).json()} == {'1001', '1002'}
        assert {r['candidate_number'] for r in client.get('/api/v1/results', params={'group_id': grp_math_unpub['id']}, headers=grade_h).json()} == {'1001', '1002'}
        assert client.get('/api/v1/results', params={'group_id': grp_g2_math['id']}, headers=grade_h).status_code == 403

        cat_grade = client.get('/api/v1/analysis/class-catalog', headers=grade_h).json()['projects'][0]
        assert {c['id'] for c in cat_grade['classes']} == {c_a1['id'], c_a2['id']}
        assert all(c['all_subjects'] for c in cat_grade['classes'])

        # 4. Verify detached_leader (0 taught classes) works in workspace, gradebook, and sees both schools
        ws_det = client.get('/api/v1/teaching/my-workspace', headers=detached_h)
        assert ws_det.status_code == 200, ws_det.text
        ws_data = ws_det.json()
        assert ws_data['summary']['class_count'] == 0
        assert ws_data['summary']['scoped_class_count'] == 3
        assert {c['id'] for c in ws_data['scoped_classes']} == {c_a1['id'], c_a2['id'], c_b1['id']}
        gb_det = client.get('/api/v1/gradebook', params={'project_id': proj['id'], 'school_tags': '二中'}, headers=detached_h)
        assert gb_det.status_code == 200, gb_det.text
        assert {r['candidate_number'] for r in gb_det.json()['rows']} == {'2001'}

        # 5. Verify custom permission tag (重点 + 物理 + 全部学校)
        phys_res = client.get('/api/v1/results', params={'group_id': grp_phys_pub['id']}, headers=custom_h)
        assert phys_res.status_code == 200
        assert {r['candidate_number'] for r in phys_res.json()} == {'1001', '2001'}
        assert client.get('/api/v1/results', params={'group_id': grp_math_pub['id']}, headers=custom_h).status_code == 403
        with db.connect() as conn:
            group = db.get(conn, grp_phys_pub['id'], 'groups')
            db.put(conn, 'groups', {**group, 'frozen': False})
        phys_res = client.get('/api/v1/results', params={'group_id': grp_phys_pub['id']}, headers=custom_h)
        assert {r['candidate_number'] for r in phys_res.json()} == {'1001', '2001'}

        # 6. Verify overview includes 'school' cohorts for multi-school comparison
        ov = client.get('/api/v1/analysis/overview', params={'project_id': proj['id']}, headers=admin_h).json()['scopes']
        school_scopes = [s for s in ov if s['kind'] == 'school' and s['subject'] == '数学' and s['records'] >= 1]
        assert {s['label'] for s in school_scopes} >= {'一中', '二中'}

        # 7. Rename school tag propagates to teacher profile & custom tag; deleting custom tag does NOT delete teacher!
        assert client.put(f"/api/v1/tags/{r_sch_a.json()['id']}", json={'name': '第一中学'}, headers=admin_h).status_code == 200
        assert client.get('/api/v1/teaching/my-permissions', headers=subj_h).json()['school_tags'] == ['第一中学']

        del_preview = client.post('/api/v1/records/tags/delete-preview', json={'ids': [custom_tag_id], 'mode': 'cascade'}, headers=admin_h).json()
        assert del_preview['can_delete'] is True
        assert all(d['kind'] != 'users' for d in del_preview['cascade_deletes'])
        cached_reads = [
            ('/api/v1/analysis/group', {'group_id': grp_phys_pub['id']}),
            ('/api/v1/analysis/project-overview', {'project_id': proj['id']}),
        ]
        for endpoint, query in cached_reads:
            assert client.get(endpoint, params=query, headers=custom_h).status_code == 200
        assert client.delete(f'/api/v1/records/tags/{custom_tag_id}?cascade=true', headers=admin_h).status_code == 200
        # custom_u account still exists and logs in, but lost access
        assert client.get('/api/v1/results', params={'group_id': grp_phys_pub['id']}, headers=custom_h).status_code == 403
        for endpoint, query in cached_reads:
            assert client.get(endpoint, params=query, headers=custom_h).status_code == 403


def test_student_multiple_candidate_numbers_end_to_end(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin_cred = {'username': 'admin', 'password': 'administrator-password', 'name': '管理员'}
        assert client.post('/api/v1/auth/bootstrap', json=admin_cred).status_code == 200
        admin_h = {'Authorization': 'Bearer ' + client.post('/api/v1/auth/login', json=admin_cred).json()['token']}

        with db.connect() as conn:
            g1 = db.put(conn, 'grades', {'name': '高一', 'archived': False})
            db.put(conn, 'tags', {'name': '本校', 'category': 'school'})
            c1 = db.put(conn, 'classes', {'name': '1班', 'grade_id': g1['id'], 'grade': '高一', 'tags': ['本校'], 'teacher_ids': []})

        # Create student with extra candidate numbers
        s1 = client.post('/api/v1/students', json={
            'name': '张三',
            'candidate_number': '10001',
            'extra_candidate_numbers': ['90001', '90002'],
            'class_id': c1['id'],
        }, headers=admin_h)
        assert s1.status_code == 200, s1.text
        stu = s1.json()
        assert stu['extra_candidate_numbers'] == ['90001', '90002']

        # Duplicate against extra number must fail with 409
        dup = client.post('/api/v1/students', json={
            'name': '李四',
            'candidate_number': '90001',
            'class_id': c1['id'],
        }, headers=admin_h)
        assert dup.status_code == 409

        # Selection match accepts extra candidate number
        xlsx_sel = _xlsx_bytes(['准考证号', '姓名'], [['90002', '张三']])
        sel_res = client.post('/api/v1/selection/students/match', files={'file': ('sel.xlsx', xlsx_sel)}, headers=admin_h)
        assert sel_res.status_code == 200
        assert sel_res.json()['ids'] == [stu['id']]

        # Student import with extra_candidate_numbers, school column, and same-name merge switch
        xlsx_imp = _xlsx_bytes(
            ['姓名', '班级', '年级', '准考证号', '附加准考证号', '学校'],
            [
                ['张三', '1班', '高一', '88001', '88002', '本校'],
                ['王五', '2班', '高一', '20001', '20002,20003', '联考校'],
            ],
        )
        opts = {
            'sheets': ['Sheet'],
            'mapping': {
                'name': '姓名',
                'class_name': '班级',
                'grade': '年级',
                'candidate_number': '准考证号',
                'extra_candidate_numbers': '附加准考证号',
                'school': '学校',
            },
            'merge_same_name_in_class': True,
            'conflicts': 'block',
        }
        import json as _json
        prev = client.post('/api/v1/student-import/preview', files={'file': ('imp.xlsx', xlsx_imp)}, data={'options': _json.dumps(opts)}, headers=admin_h)
        assert prev.status_code == 200, prev.text
        assert prev.json()['can_import'] is True
        assert prev.json()['updated'] == 1 and prev.json()['new'] == 1
        commit = client.post('/api/v1/student-import/commit', files={'file': ('imp.xlsx', xlsx_imp)}, data={'options': _json.dumps(opts)}, headers=admin_h)
        assert commit.status_code == 200, commit.text

        with db.connect() as conn:
            updated_stu = db.get(conn, stu['id'], 'students')
            assert updated_stu['candidate_number'] == '10001'
            assert set(updated_stu['extra_candidate_numbers']) == {'90001', '90002', '88001', '88002'}

        # Roster import & gradebook search by extra candidate number + duplicate same-student submission block
        with db.connect() as conn:
            proj = db.put(conn, 'projects', {'name': '联考'})
            subj = db.put(conn, 'subjects', {'project_id': proj['id'], 'name': '英语'})
            grp = db.put(conn, 'groups', {'subject_id': subj['id'], 'grade_id': g1['id'], 'name': '英语卷', 'frozen': True})
            q1 = {'id': str(uuid4()), 'number': 1, 'type': 'single', 'points': 10, 'options': 4, 'answer': ['A']}
            tpl = db.put(conn, 'templates', {'group_id': grp['id'], 'sides': 1, 'questions': [q1]})
            db.put(conn, 'groups', {**grp, 'template_id': tpl['id']})
            page = db.put(conn, 'pages', {'selections': {q1['id']: ['A']}, 'candidate_number': '90001'})
            db.put(conn, 'submissions', {'group_id': grp['id'], 'template_id': tpl['id'], 'student_id': stu['id'], 'candidate_number': '90001', 'pages': [page['id']], 'status': 'ready'})

        gb = client.get('/api/v1/gradebook', params={'project_id': proj['id'], 'q': '88002'}, headers=admin_h)
        assert gb.status_code == 200
        assert [r['student_id'] for r in gb.json()['rows']] == [stu['id']]

        # resolve_scanned_students resolves any extra number to the same student
        with db.connect() as conn:
            from server.candidate_numbers import resolve_scanned_students
            resolved = resolve_scanned_students(conn, grp, ['88002'])
            assert resolved['88002']['id'] == stu['id']
