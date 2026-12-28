import io
import json
import sqlite3
from uuid import uuid4

import cv2
import numpy as np
from pydantic import ValidationError
import pytest

from scan_core.omr import normalize_scan
from server import paper
from server.template_snapshots import (
    MILESTONE_TRIGGERS,
    create_snapshot,
    list_snapshots,
    record_pdf_export_snapshot,
    version_code_for_id,
)
from server.template_version_settings import (
    TemplateVersionSettingsBody,
    build_export_stamp_text,
    read_settings,
)


class _FakeDb:
    def __init__(self):
        self.conn = sqlite3.connect(':memory:')
        self.conn.row_factory = sqlite3.Row
        self.conn.execute(
            'CREATE TABLE objects (id TEXT PRIMARY KEY, kind TEXT NOT NULL, body TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, rowid INTEGER)'
        )
        self.conn.execute(
            'CREATE TABLE audit (id TEXT PRIMARY KEY, actor TEXT, action TEXT NOT NULL, object_id TEXT, body TEXT NOT NULL)'
        )
        self.in_transaction = False
        self._seq = 0

    def execute(self, sql, params=()):
        if sql.strip().upper().startswith('BEGIN'):
            self.in_transaction = True
            return self.conn.cursor()
        sql_norm = sql.replace('?', '?')
        return self.conn.execute(sql_norm, params)


def _sample_template(paper_size='A3', sides=2):
    return {
        'id': str(uuid4()),
        'group_id': str(uuid4()),
        'name': '版次标识与扫描定位测试卡',
        'paper': paper_size,
        'sides': sides,
        'layout_version': 3,
        'print_style': 'standard-v2',
        'notice_template': 'standard-v1',
        'notice_layout': 2,
        'candidate_length': 9,
        'revision': 2,
        'questions': [
            {
                'id': str(uuid4()),
                'number': 1,
                'type': 'single',
                'choice_style': 'compact',
                'options': 4,
                'answer': ['A'],
                'points': 2,
                'regions': [{'page': 1, 'x': 12.8, 'y': 100.8, 'width': 32, 'height': 4.8}],
            },
            {
                'id': str(uuid4()),
                'number': 2,
                'type': 'subjective',
                'points': 10,
                'style': 'line',
                'lines': 3,
                'regions': [{'page': 1, 'x': 12, 'y': 120, 'width': 194 if paper_size == 'A3' else 186, 'height': 31}],
            },
        ],
    }


def test_export_stamp_pdf_generation_and_omr_alignment(monkeypatch):
    for paper_size, sides in (('A3', 2), ('A4', 1)):
        tpl = _sample_template(paper_size, sides)
        stamp_text = '高三联考 · 版次标识：正式版 R2 · V3 · #1234ABCD · 2026-12-16 00:30'
        content = paper.pdf(tpl, strict=True, export_stamp={'text': stamp_text, 'code': '1234ABCD'})
        assert content.startswith(b'%PDF-')
        assert b'1234ABCD' in content

    # Verify the bottom-margin stamp never interferes with corner fiducial alignment or gray-strip detection.
    import shutil
    import subprocess
    import tempfile
    from pathlib import Path

    renderer = shutil.which('pdftoppm')
    if renderer:
        tpl = _sample_template('A3', 2)
        content = paper.pdf(
            tpl,
            strict=True,
            export_stamp={'text': '版次标识：正式版 R2 · V3 · #1234ABCD · 2026-12-16 00:30', 'code': '1234ABCD'},
        )
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / 'sheet.pdf'
            p.write_bytes(content)
            subprocess.run([renderer, '-r', '150', '-gray', '-png', str(p), str(Path(d) / 'page')], check=True)
            for idx, side in ((1, 'front'), (2, 'back')):
                img = cv2.imread(str(Path(d) / f'page-{idx}.png'), cv2.IMREAD_GRAYSCALE)
                assert img is not None
                aligned = normalize_scan(img, tpl, side)
                assert aligned.shape == (297 * 4, 420 * 4)


def test_version_settings_validation_and_stamp_text():
    body = TemplateVersionSettingsBody(
        pdf_stamp_enabled=True,
        record_pdf_export_snapshot=True,
        max_auto_snapshots_per_target=80,
        pdf_stamp_prefix='  高三一模  ',
    )
    assert body.pdf_stamp_prefix == '高三一模'
    assert body.max_auto_snapshots_per_target == 80

    with pytest.raises(ValidationError):
        TemplateVersionSettingsBody(max_auto_snapshots_per_target=5)
    with pytest.raises(ValidationError):
        TemplateVersionSettingsBody(pdf_stamp_prefix='x' * 25)

    text = build_export_stamp_text(
        {'pdf_stamp_prefix': '高三一模'},
        {'status_label': '正式版 R2', 'version_number': 4, 'code': 'ABCDEF12', 'exported_at': 1765814400},
    )
    assert text == '高三一模-r2v4-abcdef12'


def test_snapshot_export_milestone_dedupe_and_auto_cap(monkeypatch):
    from server import db as db_mod, template_snapshots as snap_mod

    assert 'export_pdf' in MILESTONE_TRIGGERS
    fake = _FakeDb()
    settings_doc = {
        'id': 'b5e7c934-8d2a-4c3e-9a1b-4f8c2d6e1097',
        'pdf_stamp_enabled': True,
        'record_pdf_export_snapshot': True,
        'max_auto_snapshots_per_target': 10,
        'pdf_stamp_prefix': '',
    }

    def fake_objects(conn, kind):
        rows = conn.execute('SELECT body FROM objects WHERE kind=? AND deleted=0 ORDER BY rowid', (kind,)).fetchall()
        return [json.loads(r['body']) for r in rows]

    def fake_get(conn, identifier, kind=None):
        row = conn.execute('SELECT kind, body FROM objects WHERE id=? AND deleted=0', (identifier,)).fetchone()
        return json.loads(row['body']) if row and (kind is None or row['kind'] == kind) else None

    seq = {'n': 0}

    def fake_put(conn, kind, body, actor=None):
        seq['n'] += 1
        rec = dict(body)
        rec.setdefault('id', str(uuid4()))
        encoded = json.dumps(rec, ensure_ascii=False)
        existing = conn.execute('SELECT 1 FROM objects WHERE id=?', (rec['id'],)).fetchone()
        if existing:
            conn.execute('UPDATE objects SET body=? WHERE id=?', (encoded, rec['id']))
        else:
            conn.execute('INSERT INTO objects(id, kind, body, rowid) VALUES(?,?,?,?)', (rec['id'], kind, encoded, seq['n']))
        return rec

    monkeypatch.setattr(snap_mod, 'objects', fake_objects)
    monkeypatch.setattr(snap_mod, 'put', fake_put)
    monkeypatch.setattr('server.template_version_settings.get', lambda conn, i, k=None: settings_doc if i == settings_doc['id'] else fake_get(conn, i, k))

    assert read_settings(fake)['max_auto_snapshots_per_target'] == 10
    target_id = str(uuid4())
    actor = {'id': 'admin-1', 'name': '管理员'}
    tpl = _sample_template()

    # Dual-track model: exporting PDF updates export_count in-place on the matching commit
    # without creating separate export_pdf commits.
    base_snap = create_snapshot(
        fake, scope='template', target_id=target_id, group_id=tpl['group_id'],
        definition=tpl, trigger='save', actor=actor, dedupe=False,
    )
    stamp1 = record_pdf_export_snapshot(
        fake, scope='template', target_id=target_id, group_id=tpl['group_id'],
        definition=tpl, status_label='正式版 R2', actor=actor, record_snapshot=True,
    )
    stamp2 = record_pdf_export_snapshot(
        fake, scope='template', target_id=target_id, group_id=tpl['group_id'],
        definition=tpl, status_label='正式版 R2', actor=actor, record_snapshot=True,
    )
    assert stamp1['snapshot_id'] == base_snap['id']
    assert stamp2['snapshot_id'] == base_snap['id']
    assert stamp1['code'] == stamp2['code'] == version_code_for_id(base_snap['id'])
    assert stamp2['export_count'] == 2

    # Create 12 distinct auto 'save' snapshots -> capped at 10 while release milestones remain protected.
    for i in range(12):
        mod = {**tpl, 'name': f'草稿修改-{i}'}
        create_snapshot(
            fake, scope='template', target_id=target_id, group_id=tpl['group_id'],
            definition=mod, trigger='save', actor=actor, dedupe=False,
        )

    snaps = list_snapshots(fake, scope='template', target_id=target_id)
    save_snaps = [s for s in snaps if s['trigger'] == 'save']
    export_snaps = [s for s in snaps if s['trigger'] == 'export_pdf']
    assert len(save_snaps) == 10
    assert len(export_snaps) == 0
