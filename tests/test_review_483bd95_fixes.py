"""Regression tests for independent review 483bd95 findings."""
from copy import deepcopy
import json
import sqlite3
import pytest
from reportlab.lib.units import mm

from server import paper, postgres, review_pools, subject_sections, subjective_layout, template_checks
from server.review import validate_review_amount
from server.teacher_templates import _serialize, build_teacher_template_record
from server.template_snapshots import (
    SNAPSHOT_KIND,
    commit_pdf_export_snapshot,
    list_snapshots,
    prepare_pdf_export_snapshot,
)
from server.workflow import _batched_objects_by_field, compute_project_status_overview


class _MemoryDbProxy:
    def __init__(self, conn):
        self._conn = conn

    @property
    def in_transaction(self):
        return self._conn.in_transaction

    def execute(self, sql, params=()):
        return self._conn.execute(sql, params)

    def commit(self):
        return self._conn.commit()

    def rollback(self):
        return self._conn.rollback()


def _memory_db():
    conn = sqlite3.connect(':memory:')
    conn.row_factory = sqlite3.Row
    conn.execute(
        'CREATE TABLE objects (id TEXT PRIMARY KEY, kind TEXT, body TEXT, deleted INTEGER DEFAULT 0)'
    )
    conn.execute(
        'CREATE TABLE review_results (submission_id TEXT, question_id TEXT, final_cents INTEGER, sub_scores_json TEXT, PRIMARY KEY (submission_id, question_id))'
    )
    conn.execute(
        'CREATE TABLE regrade_queue (task_id TEXT PRIMARY KEY)'
    )
    conn.execute(
        'CREATE TABLE audit (id TEXT PRIMARY KEY, actor TEXT, action TEXT, object_id TEXT, body TEXT)'
    )
    return _MemoryDbProxy(conn)


def _insert_obj(db, kind: str, obj: dict):
    db.execute(
        'INSERT INTO objects(id, kind, body, deleted) VALUES(?,?,?,0)',
        (obj['id'], kind, json.dumps(obj, ensure_ascii=False)),
    )


def _a3_card():
    return {
        'id': 'tpl-a3',
        'name': 'A3 测试卷',
        'paper': 'A3',
        'sides': 1,
        'sheet_columns': 2,
        'candidate_length': 8,
        'layout_version': 3,
        'auto_subjective_layout': True,
        'auto_split_across_pages': True,
        'questions': [],
    }


def test_p1_1_workflow_batched_query_rewrites_for_postgres_and_checks_blockers():
    executed_sql = []

    class SpyConn:
        def __init__(self, inner):
            self._inner = inner

        def execute(self, sql, params=()):
            executed_sql.append(sql)
            return self._inner.execute(sql, params)

    db = _memory_db()
    _insert_obj(db, 'projects', {'id': 'p1', 'name': '高三联考'})
    _insert_obj(db, 'subjects', {'id': 's1', 'project_id': 'p1', 'name': '数学'})
    _insert_obj(db, 'groups', {'id': 'g1', 'subject_id': 's1', 'name': 'Default', 'template_id': 't1'})
    _insert_obj(db, 'templates', {
        'id': 't1',
        'group_id': 'g1',
        'status': 'published',
        'revision': 1,
        'questions': [{'id': 'q1', 'number': 1, 'type': 'single', 'points': 5, 'answer': ['A']}],
    })
    _insert_obj(db, 'submissions', {'id': 'sub1', 'group_id': 'g1', 'template_id': 't1', 'status': 'ready', 'pages': ['pg1']})
    _insert_obj(db, 'scan-batches', {'id': 'b1', 'group_id': 'g1', 'status': 'open'})
    _insert_obj(db, 'pages', {'id': 'pg1', 'batch_id': 'b1', 'status': 'recognized', 'excluded': False})
    _insert_obj(db, 'tasks', {'id': 'task1', 'submission_id': 'sub1', 'status': 'completed'})
    db.execute('INSERT INTO regrade_queue(task_id) VALUES(?)', ('task1',))
    _insert_obj(db, 'jobs', {'id': 'j1', 'project_id': 'p1', 'kind': 'objective-reprocess', 'status': 'running', 'payload': {'group_id': 'g1'}})

    spy = SpyConn(db)
    rows = _batched_objects_by_field(spy, 'templates', '$.group_id', ['g1'])
    assert len(rows) == 1
    for sql in executed_sql:
        converted = postgres._sql(sql, True)
        assert 'json_extract(' not in converted.lower(), f'Unconverted json_extract in PG SQL: {converted}'

    executed_sql.clear()
    overview = compute_project_status_overview(spy, 'p1')
    for sql in executed_sql:
        converted = postgres._sql(sql, True)
        assert 'json_extract(' not in converted.lower(), f'Unconverted json_extract in PG SQL: {converted}'

    card = overview['cards']['g1']
    assert card['regrades'] == 1
    assert card['open_batches'] == 1
    assert card['active_objective_reprocess'] is True
    assert card['ready_to_publish'] is False
    assert not any(todo['key'] == 'g1:scores' for todo in overview['todos'])


def test_p1_2_teacher_template_record_factory_includes_share_token_and_serializes():
    actor = {'id': 'u1', 'name': '管理员', 'username': 'admin', 'role': 'admin'}
    record = build_teacher_template_record(
        name='高三语文（恢复#ABCDEF12）',
        definition={'name': '高三语文（恢复#ABCDEF12）', 'questions': []},
        current=actor,
        subject_name='语文',
        grade_name='高三',
        copied_from_id='orig-1',
    )
    assert record['share_token']
    assert isinstance(record['collaborator_names'], list)
    serialized = _serialize(record, actor)
    assert serialized['internal_link'] == f"omp-tpl:{record['share_token']}"


def test_p1_3_repeated_reflow_preserves_region_override_rich_stem():
    card = _a3_card()
    long_override = ''.join(f'<p>新独立题干第{i}段内容，用于验证二次排版不会丢失区域覆盖题干。</p>' for i in range(1, 31))
    card['questions'] = [{
        'id': 'q1',
        'number': 21,
        'type': 'subjective',
        'points': 12,
        'style': 'line',
        'line_fill': True,
        'line_spacing': 8.5,
        'content_html': '<p>短旧题干</p>',
        'regions': [{
            'page': 1,
            'x': 12,
            'y': 100,
            'width': 194,
            'height': 120,
            'style': 'line',
            'line_fill': True,
            'line_spacing': 8.5,
            'content_html': long_override,
        }],
    }]

    first_pass, _ = subjective_layout.reflow(deepcopy(card), strict=True)
    regs1 = first_pass['questions'][0]['regions']
    assert len(regs1) >= 2
    joined1 = ''.join(r.get('content_html') or '' for r in regs1)
    assert '新独立题干第1段' in joined1 and '新独立题干第30段' in joined1
    assert '短旧题干' not in joined1

    second_pass, _ = subjective_layout.reflow(deepcopy(first_pass), strict=True)
    assert second_pass == first_pass
    regs2 = second_pass['questions'][0]['regions']
    joined2 = ''.join(r.get('content_html') or '' for r in regs2)
    assert '新独立题干第1段' in joined2 and '新独立题干第30段' in joined2
    assert '短旧题干' not in joined2
    assert paper.pdf(second_pass, strict=True).startswith(b'%PDF')


def test_p2_1_auto_split_zero_lines_allowed_while_manual_zero_rejected():
    card = _a3_card()
    long_stem = ''.join(f'<p>跨栏纯题干第{i}段，测试无横线与固定横线自动拆分校验。</p>' for i in range(1, 36))
    card['questions'] = [{
        'id': 'q1',
        'number': 21,
        'type': 'subjective',
        'points': 10,
        'style': 'none',
        'content_html': long_stem,
        'regions': [],
    }]
    laid_none, _ = subjective_layout.reflow(deepcopy(card), strict=True)
    assert len(laid_none['questions'][0]['regions']) >= 2
    assert template_checks.issues(laid_none, complete=True, require_answers=False) == []
    assert paper.pdf(laid_none, strict=True).startswith(b'%PDF')

    card_line = deepcopy(card)
    card_line['questions'][0].update(style='line', line_fill=False, lines=4)
    laid_line, _ = subjective_layout.reflow(card_line, strict=True)
    assert template_checks.issues(laid_line, complete=True, require_answers=False) == []
    assert paper.pdf(laid_line, strict=True).startswith(b'%PDF')

    manual_zero = _a3_card()
    manual_zero['questions'] = [{
        'id': 'q1',
        'number': 1,
        'type': 'subjective',
        'points': 5,
        'style': 'line',
        'lines': 3,
        'regions': [{'page': 1, 'x': 12, 'y': 100, 'width': 186, 'height': 40, 'lines': 0}],
    }]
    errs = template_checks.issues(manual_zero, complete=True, require_answers=False)
    assert any('横线行数应为1至100' in e for e in errs)


def test_p2_2_export_pdf_prepare_does_not_persist_on_render_failure():
    db = _memory_db()
    actor = {'id': 'u1', 'name': '管理员', 'username': 'admin'}
    from server.template_snapshots import snapshot_digest
    definition = {'name': '测试卡', 'questions': []}
    base_id = '11111111-1111-4111-8111-111111111111'
    _insert_obj(db, SNAPSHOT_KIND, {
        'id': base_id,
        'version_code': '11111111',
        'parent_id': None,
        'branch': 'draft',
        'scope': 'teacher',
        'target_id': 'tt1',
        'group_id': None,
        'version_number': 1,
        'label': '自动保存',
        'trigger': 'save',
        'digest': snapshot_digest(definition),
        'meta_digest': '',
        'definition': definition,
        'meta': {},
        'actor_id': 'u1',
        'actor_name': '管理员',
        'created_at': 1.0,
        'export_count': 0,
    })
    prepared = prepare_pdf_export_snapshot(
        db,
        scope='teacher',
        target_id='tt1',
        definition=definition,
        status_label='教师草稿',
        actor=actor,
        record_snapshot=True,
    )
    # Before commit (e.g. if paper.pdf fails with 422), export_count stays 0 and no extra commit is created.
    snaps_before = list_snapshots(db, scope='teacher', target_id='tt1')
    assert len(snaps_before) == 1
    assert snaps_before[0]['export_count'] == 0
    # After rendering succeeds, committing increments export_count in-place without creating a new commit.
    committed = commit_pdf_export_snapshot(db, prepared, actor)
    snaps = list_snapshots(db, scope='teacher', target_id='tt1')
    assert len(snaps) == 1
    assert snaps[0]['id'] == base_id == committed['snapshot_id']
    assert snaps[0]['export_count'] == 1


def test_prior_1_scoring_point_label_colliding_with_question_number_keeps_distinct_columns():
    tpl = {
        'id': 'tpl-sp',
        'questions': [
            {
                'id': 'q1',
                'number': 1,
                'type': 'subjective',
                'points': 3,
                'scoring_points': [{'id': 'sp-1', 'label': '2', 'max_points': 3, 'step': 0.5}],
            },
            {
                'id': 'q2',
                'number': 2,
                'type': 'subjective',
                'points': 5,
            },
        ],
    }
    cols = review_pools.result_columns_for_template(tpl, [])
    labels = [c['label'] for c in cols]
    assert len(labels) == 2
    assert len(set(labels)) == 2
    assert '2' in labels
    assert '1·2' in labels


def test_prior_2_explicit_split_item_step_025_updates_pool_step():
    tpl = {
        'id': 'tpl-step',
        'questions': [{'id': 'q1', 'number': 1, 'type': 'subjective', 'points': 5, 'step': 0.5}],
    }
    assignment = {
        'id': 'a1',
        'template_id': 'tpl-step',
        'question_id': 'q1',
        'question_ids': ['q1'],
        'scoring_mode': 'split',
        'split_items': [
            {'id': 'p1', 'label': '第一空', 'max_points': 2.5, 'step': 0.25},
            {'id': 'p2', 'label': '第二空', 'max_points': 2.5, 'step': 0.25},
        ],
    }
    cfg = review_pools.pool_effective_config(tpl, assignment)
    assert cfg['step'] == 0.25
    # 1.25 -> 125 cents must be accepted (no 422).
    validate_review_amount(cfg, 125)


def test_prior_3_legacy_cross_section_unified_pool_is_not_completed():
    row = {
        'student_id': 'stu1',
        'status': 'completed',
        'total': 11.0,
        'scored_total': 11.0,
        'scores': {'1': 4.0, '2～3': 7.0},
        '_score_members': {'1': ['q1'], '2～3': ['q2', 'q3']},
        '_section_member_ids': {'it': ['q1', 'q2'], 'gt': ['q3']},
    }
    projected = subject_sections.project_row_to_section(
        row,
        [{'id': 'q1', 'number': 1}, {'id': 'q2', 'number': 2}],
        section_key='it',
    )
    assert projected['unsplittable_pools'] == ['2～3']
    assert projected['status'] == 'pending'
    assert projected['total'] is None
    assert projected['scored_total'] == 4.0
    assert projected['partial'] is True


def test_prior_4_fixed_lines_auto_split_does_not_double_lines(monkeypatch):
    card = _a3_card()
    card['questions'] = [
        {
            'id': 'q0',
            'number': 20,
            'type': 'subjective',
            'points': 10,
            'style': 'none',
            'regions': [{'page': 1, 'x': 12, 'y': 100, 'width': 194, 'height': 152, 'min_height': 152}],
        },
        {
            'id': 'q1',
            'number': 21,
            'type': 'subjective',
            'points': 15,
            'style': 'line',
            'line_fill': False,
            'lines': 28,
            'regions': [],
        },
    ]
    laid, _ = subjective_layout.reflow(deepcopy(card), strict=True)
    q21_regs = laid['questions'][1]['regions']
    assert len(q21_regs) == 2
    assert sum(int(r.get('lines') or 0) for r in q21_regs) == 28
    assert q21_regs[0]['lines'] < 10

    # Idempotent on second reflow.
    laid2, _ = subjective_layout.reflow(deepcopy(laid), strict=True)
    assert laid2 == laid

    # Verify exact number of ruled lines drawn in strict PDF.
    drawn_lines = []
    base = paper.PaperCanvas

    class RecordingCanvas(base):
        def line(self, x1, y1, x2, y2):
            drawn_lines.append((self.getPageNumber(), x1, y1, x2, y2))
            return super().line(x1, y1, x2, y2)

    monkeypatch.setattr(paper, 'PaperCanvas', RecordingCanvas)
    assert paper.pdf(laid, strict=True).startswith(b'%PDF')
    total_q21_ink = 0
    for area in q21_regs:
        ink = [
            ln for ln in drawn_lines
            if ln[0] == area['page']
            and abs(ln[1] - (area['x'] + paper.DEFAULT_SUBJECTIVE_INSET_X) * mm) < 0.01
            and abs(ln[3] - (area['x'] + area['width'] - paper.DEFAULT_SUBJECTIVE_INSET_X) * mm) < 0.01
            and (297 - area['y'] - area['height']) * mm <= ln[2] <= (297 - area['y']) * mm
        ]
        total_q21_ink += len(ink)
    assert total_q21_ink == 28
