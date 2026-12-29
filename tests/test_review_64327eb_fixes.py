"""Regression tests for full-flow independent review 64327eb findings."""
import json

from server import analysis, db, gradebook, paper, result_reports, template_version_settings
from server.template_snapshots import create_snapshot, list_snapshots


def _put(conn, kind: str, obj: dict):
    conn.execute(
        'INSERT INTO objects(id, kind, body, deleted) VALUES(?,?,?,0) '
        'ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, body=excluded.body, deleted=0',
        (obj['id'], kind, json.dumps(obj, ensure_ascii=False)),
    )


def _seed_exam(conn, *, questions, subject_sections=None, assignments=None, snapshot=None, frozen=False):
    _put(conn, 'projects', {'id': 'p1', 'name': '联考', 'school_tags': []})
    _put(conn, 'subjects', {'id': 's1', 'project_id': 'p1', 'name': '技术'})
    _put(conn, 'grades', {'id': 'gr1', 'name': '高三'})
    _put(conn, 'classes', {'id': 'c1', 'name': '1班', 'grade': '高三', 'grade_id': 'gr1', 'tags': [], 'class_type': 'administrative'})
    _put(conn, 'students', {'id': 'stu1', 'name': '张三', 'candidate_number': '202600001', 'class_id': 'c1', 'grade_id': 'gr1', 'tags': []})
    tpl = {
        'id': 't1',
        'group_id': 'g1',
        'status': 'published',
        'revision': 1,
        'name': '技术卷',
        'questions': questions,
    }
    if subject_sections is not None:
        tpl['subject_sections'] = subject_sections
    _put(conn, 'templates', tpl)
    for a in (assignments or ()):
        _put(conn, 'assignments', a)
    grp = {
        'id': 'g1',
        'subject_id': 's1',
        'grade_id': 'gr1',
        'name': '技术题卡',
        'template_id': 't1',
        'frozen': frozen,
    }
    if snapshot is not None:
        _put(conn, 'result-snapshots', snapshot)
        grp['result_snapshot_id'] = snapshot['id']
    _put(conn, 'groups', grp)
    return tpl


ADMIN = {'id': 'u-admin', 'name': '管理员', 'username': 'admin', 'role': 'admin'}


def test_p1_1_pool_named_same_as_question_keeps_distinct_scores_in_reports_and_analysis(tmp_path, monkeypatch):
    """Unified pool named '3' (score 7) + real question 3 (score 4) must export 7 & 4, subtotal 11."""
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    db.initialize()
    questions = [
        {'id': 'q1', 'number': 1, 'type': 'subjective', 'points': 4},
        {'id': 'q2', 'number': 2, 'type': 'subjective', 'points': 4},
        {'id': 'q3', 'number': 3, 'type': 'subjective', 'points': 5},
    ]
    assignments = [
        {
            'id': 'a-pool',
            'template_id': 't1',
            'question_id': 'q1',
            'question_ids': ['q1', 'q2'],
            'pool_name': '3',
            'scoring_mode': 'unified',
            'teachers': ['tchr1'],
        },
        {
            'id': 'a-q3',
            'template_id': 't1',
            'question_id': 'q3',
            'question_ids': ['q3'],
            'scoring_mode': 'unified',
            'teachers': ['tchr2'],
        },
    ]
    with db.connect() as conn:
        _seed_exam(
            conn,
            questions=questions,
            subject_sections=[
                {'key': 'it', 'question_numbers': [1, 2]},
                {'key': 'gt', 'question_numbers': [3]},
            ],
            assignments=assignments,
        )
        _put(conn, 'submissions', {
            'id': 'sub1',
            'group_id': 'g1',
            'template_id': 't1',
            'student_id': 'stu1',
            'candidate_number': '202600001',
            'status': 'ready',
            'pages': ['pg1'],
        })
        conn.execute('INSERT INTO review_results(submission_id, question_id, final_cents, sub_scores_json) VALUES(?,?,?,NULL)', ('sub1', 'q1', 700))
        conn.execute('INSERT INTO review_results(submission_id, question_id, final_cents, sub_scores_json) VALUES(?,?,?,NULL)', ('sub1', 'q3', 400))
        _put(conn, 'tasks', {'id': 'tsk-q3', 'submission_id': 'sub1', 'question_id': 'q3', 'status': 'completed', 'score_cents': 400, 'created_at': 1})

        # Official item report & XLSX table data
        prepared = result_reports.prepare(conn, 'g1', ADMIN)
        item_table = result_reports.tables(prepared)['items']
        row = item_table.rows[0]
        assert row['total'] == 11.0
        assert row['subjective'] == 11.0
        assert row['section-it'] == 7.0
        assert row['section-gt'] == 4.0
        assert row['q1'] == 7.0
        assert row['q3'] == 4.0

        # Analysis question stats must also stay 7.0 and 4.0 (never both 7.0)
        an = analysis.analyze(conn, 'g1', ADMIN)
        by_id = {q['id']: q for q in an['questions']}
        assert by_id['q1']['average'] == 7.0
        assert by_id['q3']['average'] == 4.0


def test_p1_2_legacy_483bd95_frozen_scoring_point_snapshot_remains_readable(tmp_path, monkeypatch):
    """Frozen snapshot created under 483bd95 (scoring point '99' = 3.0) must not turn None."""
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    db.initialize()
    questions = [
        {
            'id': 'q1',
            'number': 1,
            'type': 'subjective',
            'points': 5,
            'scoring_points': [{'id': 'sp-1', 'label': '99', 'max_points': 5, 'step': 0.5}],
        },
    ]
    # Simulate exact 483bd95 frozen snapshot format: raw key '99' without '1·' prefix and without schema_version.
    legacy_snapshot = {
        'id': 'snap-483',
        'group_id': 'g1',
        'rows': [{
            'student_id': 'stu1',
            'name': '张三',
            'candidate_number': '202600001',
            'class_id': 'c1',
            'class_name': '1班',
            'grade': '高三',
            'grade_id': 'gr1',
            'submission_id': 'sub1',
            'scores': {'99': 3.0},
            'total': 3.0,
            'scored_total': 3.0,
            'scored_questions': 1,
            'total_questions': 1,
            'partial': False,
            'published': True,
            'status': 'completed',
        }],
    }
    with db.connect() as conn:
        _seed_exam(conn, questions=questions, snapshot=legacy_snapshot, frozen=True)
        _put(conn, 'submissions', {
            'id': 'sub1',
            'group_id': 'g1',
            'template_id': 't1',
            'student_id': 'stu1',
            'candidate_number': '202600001',
            'status': 'ready',
            'pages': ['pg1'],
        })

        # Original snapshot row in DB remains untouched
        raw_snap = json.loads(conn.execute("SELECT body FROM objects WHERE id='snap-483'").fetchone()['body'])
        assert raw_snap['rows'][0]['scores'] == {'99': 3.0}

        # Official report must read 3.0, never None
        prepared = result_reports.prepare(conn, 'g1', ADMIN)
        item_table = result_reports.tables(prepared)['items']
        row = item_table.rows[0]
        assert row['total'] == 3.0
        assert row['subjective'] == 3.0
        assert row['q1:split:sp-1'] == 3.0

        # Analysis question stats & exported item-score table must also read 3.0 without phantom blank columns
        an = analysis.analyze(conn, 'g1', ADMIN)
        assert an['questions'][0]['average'] == 3.0
        grp = json.loads(conn.execute("SELECT body FROM objects WHERE id='g1'").fetchone()['body'])
        qtable = analysis.question_score_table(conn, grp, an['students'], '小题分')
        assert len(qtable.headers) == 9  # 6 fixed + 1 question + 2 tail (no phantom duplicate column)
        assert list(qtable.rows)[0][6] == 3.0


def test_p1_3_legacy_cross_section_unified_pool_excluded_from_section_ranking_and_gradebook(tmp_path, monkeypatch):
    """Cross-section unified pool (7 pts) + IT attributable (4 pts) = 11 overall; IT must not rank 4 as #1."""
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    db.initialize()
    questions = [
        {'id': 'q1', 'number': 1, 'type': 'subjective', 'points': 5},
        {'id': 'q2', 'number': 2, 'type': 'subjective', 'points': 5},
        {'id': 'q3', 'number': 3, 'type': 'subjective', 'points': 5},
    ]
    assignments = [
        {
            'id': 'a1',
            'template_id': 't1',
            'question_id': 'q1',
            'question_ids': ['q1'],
            'scoring_mode': 'unified',
            'teachers': ['t1'],
        },
        {
            'id': 'a-cross',
            'template_id': 't1',
            'question_id': 'q2',
            'question_ids': ['q2', 'q3'],
            'scoring_mode': 'unified',
            'teachers': ['t2'],
        },
    ]
    with db.connect() as conn:
        _seed_exam(
            conn,
            questions=questions,
            subject_sections=[
                {'key': 'it', 'question_numbers': [1, 2]},
                {'key': 'gt', 'question_numbers': [3]},
            ],
            assignments=assignments,
        )
        _put(conn, 'submissions', {
            'id': 'sub1',
            'group_id': 'g1',
            'template_id': 't1',
            'student_id': 'stu1',
            'candidate_number': '202600001',
            'status': 'ready',
            'pages': ['pg1'],
        })
        conn.execute('INSERT INTO review_results(submission_id, question_id, final_cents, sub_scores_json) VALUES(?,?,?,NULL)', ('sub1', 'q1', 400))
        conn.execute('INSERT INTO review_results(submission_id, question_id, final_cents, sub_scores_json) VALUES(?,?,?,NULL)', ('sub1', 'q2', 700))
        _put(conn, 'tasks', {'id': 'tsk-q1', 'submission_id': 'sub1', 'question_id': 'q1', 'status': 'completed', 'score_cents': 400, 'created_at': 1})

        # Section analysis for 'it': partial 4.0 must NOT get effective_score, rank, or average
        it_an = analysis.analyze(conn, 'g1', ADMIN, section='it')
        stu_it = it_an['students'][0]
        assert stu_it['status'] == 'pending'
        assert stu_it['total'] is None
        assert stu_it['scored_total'] == 4.0
        assert stu_it['effective_score'] is None
        assert stu_it['scope_rank'] is None
        assert stu_it['class_rank'] is None
        assert it_an['summary']['average'] is None

        # Full exam analysis: overall 11.0 is ranked #1, while section_subtotals excludes unsplittable IT/GT
        full_an = analysis.analyze(conn, 'g1', ADMIN)
        assert full_an['students'][0]['total'] == 11.0
        assert full_an['students'][0]['scope_rank'] == 1
        it_sub = next(s for s in full_an['section_subtotals'] if s['key'] == 'it')
        assert it_sub['average'] is None
        assert it_sub['has_unsplittable'] is True

        # Gradebook: overall subject score is 11.0, section column is None (not 4.0), note explains unsplittable pool
        gb = gradebook.build_table(conn, ADMIN, 'p1', view='totals')
        gb_row = gb['rows'][0]
        assert gb_row['s1'] == 11.0
        assert gb_row['total'] == 11.0
        assert gb_row['s1:sec:it'] is None
        assert gb_row['s1:sec:gt'] is None
        assert '不可拆分' in gb_row['note']
        assert '4' in gb_row['note']


def test_p2_concurrent_pdf_export_rerenders_when_commit_reuses_winner_snapshot(tmp_path, monkeypatch):
    """Two concurrent exports reuse the existing commit stamp and update export_count in place without creating extra commits."""
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    db.initialize()
    definition = {
        'id': 'tpl-conc',
        'name': '并发测试卡',
        'paper': 'A4',
        'sides': 1,
        'sheet_columns': 1,
        'candidate_length': 8,
        'layout_version': 3,
        'questions': [
            {
                'id': 'q1',
                'number': 1,
                'type': 'subjective',
                'points': 10,
                'style': 'line',
                'lines': 3,
                'regions': [{'page': 1, 'x': 12, 'y': 100, 'width': 186, 'height': 40}],
            }
        ],
    }

    with db.connect() as conn:
        initial = create_snapshot(
            conn,
            scope='teacher',
            target_id='tt-conc',
            definition=definition,
            trigger='save',
            label='初始草稿',
            actor=ADMIN,
            branch='draft',
        )

        # Both requests prepare before either commits
        text_a, prep_a = template_version_settings.prepare_export_stamp_for_pdf(
            conn, scope='teacher', target_id='tt-conc', definition=definition, status_label='教师草稿', actor=ADMIN
        )
        text_b, prep_b = template_version_settings.prepare_export_stamp_for_pdf(
            conn, scope='teacher', target_id='tt-conc', definition=definition, status_label='教师草稿', actor=ADMIN
        )
        code_a = prep_a['stamp']['code']
        code_b = prep_b['stamp']['code']
        assert code_a == code_b == initial['version_code']

        # Both render directly with the existing commit code
        pdf_a = paper.pdf(definition, export_stamp={'text': text_a, 'code': code_a})
        pdf_b = paper.pdf(definition, export_stamp={'text': text_b, 'code': code_b})
        assert code_a.encode('ascii') in pdf_a
        assert code_a.encode('ascii') in pdf_b

        # Both finalize in place without triggering a re-render or creating an export_pdf commit
        final_text_a, info_a, rerender_a = template_version_settings.finalize_export_stamp_for_pdf(conn, prep_a, ADMIN)
        assert rerender_a is False
        assert info_a['code'] == code_a
        assert info_a['snapshot_id'] == initial['id']
        assert info_a['export_count'] == 1
        assert code_a.lower() in (final_text_a or '').lower()

        final_text_b, info_b, rerender_b = template_version_settings.finalize_export_stamp_for_pdf(conn, prep_b, ADMIN)
        assert rerender_b is False
        assert info_b['code'] == code_a
        assert info_b['snapshot_id'] == initial['id']
        assert info_b['export_count'] == 2
        assert code_a.lower() in (final_text_b or '').lower()

        # DB retains only the original commit with export_count incremented in place (no export_pdf commit)
        snaps = list_snapshots(conn, scope='teacher', target_id='tt-conc')
        assert len(snaps) == 1
        assert snaps[0]['id'] == initial['id']
        assert snaps[0]['version_code'] == code_a
        assert snaps[0]['trigger'] == 'save'
        assert snaps[0]['export_count'] == 2
