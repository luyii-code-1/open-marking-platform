from collections import Counter
from io import BytesIO
from pathlib import Path
import shutil
from uuid import uuid4

from fastapi.testclient import TestClient
from PIL import Image, ImageDraw
from reportlab.lib.units import mm

from server import db, paper, richtext
from server.main import app
from server.paper_ai_layout import build_paper_draft
from server.review_layout import display_sources
from test_compatible_ai_sessions import authorize_card, norm_box, sample
from test_templates import setup


def test_original_paper_session_generates_printable_draft_and_revises(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin = setup(client)
        with db.connect() as connection:
            project = db.put(connection, 'projects', {'name': '普通考试'})
            subject = db.put(connection, 'subjects', {'project_id': project['id'], 'name': '语文'})
            group = db.put(connection, 'groups', {'subject_id': subject['id'], 'name': '题卡组'})
        group_path = f"/api/v1/groups/{group['id']}"
        start = group_path + '/paper-ai-sessions'
        status = group_path + '/compatible/ai-sessions'
        draft_id = str(uuid4())
        draft_path = group_path + '/drafts/' + draft_id
        draft = {'id': draft_id, 'group_id': group['id'], 'name': '题卡', 'paper': 'A4', 'sides': 2,
                 'candidate_length': 9, 'questions': []}
        created = client.put(draft_path, headers=admin,
                             json={'value': draft, 'request_id': str(uuid4()), 'base_version': 0})
        assert created.is_success, created.text
        start_payload = {'template_id': draft_id, 'base_version': created.json()['draft_version']}
        assert client.post(start, json=start_payload).status_code == 401
        prepared = client.post(start, json=start_payload, headers=admin)
        assert prepared.is_success, prepared.text[:250] if not prepared.is_success else ''
        session = prepared.json()
        assert session['mode'] == 'paper' and session['status'] == 'awaiting_paper'
        assert session['major_subjective_units'] is True
        external = authorize_card(client, admin, session)
        external_path = '/api/v1/compatible-ai/' + session['id']
        proposal_path = external_path + '/paper'
        answers_path = external_path + '/answers'
        assert client.get(proposal_path).status_code == 401
        assert client.get(proposal_path, headers=external).json() is None
        assert client.get(answers_path).status_code == 401
        assert client.get(answers_path, headers=external).status_code == 409
        assert client.get('/api/v1/templates', headers=external).status_code == 401
        assert not client.get(external_path + '/pages/1', headers=external).is_success

        proposal = {
            'request_id': str(uuid4()),
            'paper': 'A3',
            'sides': 1,
            'lock_format': True,
            'subjective_units': [
                {'number': 5, 'printed': '5.', 'parts': []},
                {'number': 7, 'printed': '第7题', 'parts': []},
            ],
            'questions': [
                {'number': 1, 'type': 'single', 'points': 3, 'options': 4},
                {'number': 2, 'type': 'multiple', 'points': 4, 'options': 5},
                {'number': 5, 'type': 'subjective', 'points': None, 'writing': 'blank', 'lines': 3},
                {'number': 7, 'type': 'subjective', 'points': 14, 'writing': 'lines', 'lines': 8},
            ],
        }
        duplicate = {**proposal, 'questions': [proposal['questions'][0]] * 2}
        assert client.put(proposal_path, json=duplicate, headers=external).status_code == 422
        missing_units = {key: value for key, value in proposal.items() if key != 'subjective_units'}
        rejected = client.put(proposal_path, headers=external, json=missing_units)
        assert rejected.status_code == 422 and 'subjective_units' in rejected.text
        finished = client.put(proposal_path, headers=external, json=proposal)
        assert finished.is_success, finished.text
        result = finished.json()
        assert result['status'] == 'applied' and 'template' not in result
        assert (client.put(proposal_path, headers=external, json=proposal).json()['template_version']
                == result['template_version'])
        state = client.get(status, headers=admin, params={'template_id': draft_id}).json()
        assert '分值' in state['message']
        first = state['template']
        assert first['status'] == 'draft' and first['id'] == draft_id and 'external_sheet' not in first
        assert (first['paper'], first['sides']) == ('A3', 1)
        assert [q['number'] for q in first['questions']] == [1, 2, 5, 7]
        assert [(q['options'], q['answer']) for q in first['questions'][:2]] == [(4, []), (5, [])]
        short, long = first['questions'][2:]
        assert short['points'] > 0 and long['points'] == 14
        assert sum(r['height'] for r in long['regions']) > sum(r['height'] for r in short['regions'])
        assert client.get(f'/api/v1/templates/{draft_id}/pdf', headers=admin).status_code == 403
        printable = client.get(f'/api/v1/templates/{draft_id}/pdf', params={'inline': True}, headers=admin)
        assert printable.is_success and printable.content.startswith(b'%PDF')
        preview = client.post('/api/v1/templates/preview?page=1', headers=admin, json=first)
        if shutil.which('pdftocairo') or shutil.which('pdftoppm'):
            assert preview.is_success and preview.headers['content-type'].startswith('image/'), preview.status_code
        else:
            assert preview.status_code == 503

        existing = client.get(proposal_path, headers=external).json()
        assert 'request_id' not in existing
        assert (existing['paper'], existing['sides']) == ('A3', 1)
        assert existing['lock_format'] is True
        overfilled = {**existing, 'request_id': str(uuid4()), 'paper': 'A4', 'sides': 1, 'subjective_units': [
            {'number': 1, 'printed': '1.', 'parts': []}, {'number': 2, 'printed': '2.', 'parts': []},
        ], 'questions': [
            {'number': 1, 'type': 'subjective', 'points': 20, 'writing': 'lines', 'lines': 16},
            {'number': 2, 'type': 'subjective', 'points': 20, 'writing': 'lines', 'lines': 16},
        ]}
        blocked = client.put(proposal_path, headers=external, json=overfilled)
        assert blocked.status_code == 422 and 'A4' in blocked.text, blocked.text
        assert client.get(proposal_path, headers=external).json() == existing

        key = client.get(answers_path, headers=external).raise_for_status()
        assert key.headers['cache-control'] == 'private, no-store'
        assert key.json()['questions'] == [
            {'number': 1, 'type': 'single', 'options': 4, 'answer': []},
            {'number': 2, 'type': 'multiple', 'options': 5, 'answer': []},
        ]
        entry = {'request_id': str(uuid4()), 'base_version': key.json()['template_version'],
                 'answers': [{'number': 2, 'answer': ['C', 'A']}]}
        for invalid in ((1, ['A', 'B']), (5, ['A']), (99, ['B']), (1, ['E']), (1, []), (2, ['D'])):
            attempt = {**entry, 'answers': [*entry['answers'], {'number': invalid[0], 'answer': invalid[1]}]}
            assert client.put(answers_path, headers=external, json=attempt).status_code == 422
        assert client.put(answers_path, headers=external, json={
            **entry, 'answers': [{'number': 2, 'answer': ['A', 'A']}],
        }).status_code == 422
        assert client.get(answers_path, headers=external).json() == key.json()
        recorded = client.put(answers_path, headers=external, json=entry).raise_for_status().json()
        assert recorded['answered_count'] == 1 and recorded['missing_numbers'] == [1]
        assert client.put(answers_path, headers=external, json=entry).json()['template_version'] == recorded['template_version']
        assert client.put(answers_path, headers=external, json={**entry, 'request_id': str(uuid4())}).status_code == 409
        unchanged = client.put(answers_path, headers=external, json={
            **entry, 'request_id': str(uuid4()), 'base_version': recorded['template_version'],
        }).raise_for_status().json()
        assert unchanged['template_version'] == recorded['template_version']
        correction = {**entry, 'request_id': str(uuid4()), 'base_version': recorded['template_version'],
                      'answers': [{'number': 2, 'answer': ['B', 'E']}]}
        assert client.put(answers_path, headers=external, json=correction).status_code == 409
        fixed = client.put(answers_path, headers=external, json={**correction, 'replace_existing': True})
        assert fixed.is_success, fixed.text

        existing['questions'][-1]['points'] = 16
        revision = {**existing, 'request_id': str(uuid4())}
        changed = client.put(proposal_path, headers=external, json=revision)
        assert changed.is_success, changed.text
        assert changed.json()['revision'] > result['revision']
        current = client.get(status, headers=admin, params={'template_id': draft_id}).json()['template']
        assert current['questions'][-1]['id'] == long['id'] and current['questions'][-1]['points'] == 16
        assert [q['answer'] for q in current['questions'][:2]] == [[], ['B', 'E']]
        human = client.put(draft_path, headers=admin, json={'value': {**current, 'name': '人工核对'},
            'request_id': str(uuid4()), 'base_version': current['draft_version']})
        assert human.is_success
        assert client.put(proposal_path, headers=external,
                          json={**revision, 'request_id': str(uuid4())}).status_code == 409
        assert client.get(answers_path, headers=external).status_code == 409


def test_original_paper_prints_five_row_groups_and_separate_short_blanks(monkeypatch):
    lengths = [24, 30, 42, 28, 70, 35, 98, 24, 38, 22]
    base = {'id': str(uuid4()), 'name': '综合卷', 'paper': 'A4', 'sides': 1, 'candidate_length': 9, 'questions': []}
    spec = {'paper': 'A3', 'sides': 2, 'questions': [
        *[{'number': i, 'type': 'single', 'points': 3, 'options': 4} for i in range(1, 13)],
        {'number': 13, 'type': 'subjective', 'points': 15, 'writing': 'blanks', 'blank_widths': lengths},
        {'number': 14, 'type': 'subjective', 'points': 15, 'writing': 'blank', 'lines': 10},
        {'number': 15, 'type': 'subjective', 'points': 15, 'writing': 'lines', 'lines': 9},
        {'number': 16, 'type': 'subjective', 'points': 60, 'writing': 'essay', 'characters': 800},
    ]}
    draft, _ = build_paper_draft(base, spec)
    assert (draft['paper'], draft['sides']) == ('A3', 2)
    choices = draft['questions'][:12]
    assert len(draft['objective_groups']) == 1
    assert {q['choice_group'] for q in choices} == {draft['objective_groups'][0]['id']}
    assert list(Counter(q['regions'][0]['x'] for q in choices).values()) == [5, 5, 2]
    for group in (choices[:5], choices[5:10], choices[10:]):
        regions = [q['regions'][0] for q in group]
        assert len({r['x'] for r in regions}) == 1
        assert [r['y'] for r in regions] == sorted({r['y'] for r in regions})
    assert [q['style'] for q in draft['questions'][12:]] == ['rich', 'none', 'line', 'grid']

    strokes = []

    class CaptureRules(paper.PaperCanvas):
        def drawImage(self, bitmap, x, y, width=None, height=None, *args, **kwargs):
            if bitmap is richtext._RULE_PIXEL:
                strokes.append(round(width / mm))
            return super().drawImage(bitmap, x, y, width, height, *args, **kwargs)

    monkeypatch.setattr(paper, 'PaperCanvas', CaptureRules)
    assert paper.pdf(draft).startswith(b'%PDF')
    assert strokes == lengths


def test_original_paper_packs_55_mixed_choices_inside_one_frame(monkeypatch):
    base = {'id': str(uuid4()), 'name': '英语', 'paper': 'A4', 'sides': 1, 'candidate_length': 9,
            'print_style': 'standard-v2', 'column_frame': True, 'questions': []}
    option_counts = [3] * 20 + [4] * 15 + [7] * 5 + [4] * 15
    draft, _ = build_paper_draft(base, {'paper': 'A4', 'sides': 1, 'lock_format': True, 'questions': [
        *[{'number': number, 'type': 'single', 'options': options, 'points': 2}
          for number, options in enumerate(option_counts, 1)],
        {'number': 56, 'type': 'subjective', 'points': 15, 'writing': 'blanks', 'blank_widths': [24] * 10},
    ]})
    assert (draft['paper'], draft['sides']) == ('A4', 1)
    choices = draft['questions'][:55]
    assert all(q['shared_choice_frame'] for q in choices)
    assert [q['options'] for q in choices] == option_counts
    starts = [q['regions'][0] for q in choices[::5]]
    row_counts = Counter(r['y'] for r in starts)
    assert list(row_counts.values()) == [7, 4]
    min_widths = [22] * 4 + [27] * 3 + [42] + [27] * 3
    assert all(r['width'] >= mw for r, mw in zip(starts, min_widths))
    assert len(draft['objective_groups']) == 1
    obj_group = draft['objective_groups'][0]
    assert abs(obj_group['x'] - 12.0) <= 0.1
    assert abs((obj_group['x'] + obj_group['width']) - 198.0) <= 0.1
    for row_y in row_counts:
        row_starts = [r for r in starts if r['y'] == row_y]
        assert abs(row_starts[0]['x'] - 12.8) <= 0.1
        assert abs((row_starts[-1]['x'] + row_starts[-1]['width']) - 197.2) <= 0.1
    choice_bottom = max(r['y'] + r['height'] for q in choices for r in q['regions'])
    assert obj_group['y'] + obj_group['height'] <= draft['questions'][-1]['regions'][0]['y']

    framed = []

    class CaptureFrames(paper.PaperCanvas):
        def rect(self, x, y, width, height, *args, **kwargs):
            if stroke := (args[0] if args else kwargs.get('stroke', 1)):
                framed.append((x / mm, (self._pagesize[1] - y) / mm, width / mm, height / mm))
            return super().rect(x, y, width, height, *args, **kwargs)

    monkeypatch.setattr(paper, 'PaperCanvas', CaptureFrames)
    assert paper.pdf(draft).startswith(b'%PDF')
    group_top, group_bottom, left = obj_group['y'], obj_group['y'] + obj_group['height'], obj_group['x']
    assert len([1 for x, bottom, _, height in framed
                if abs(x - left) <= 2 and abs(bottom - height - group_top) <= 2
                and abs(bottom - group_bottom) <= 2]) == 1
    assert not [1 for _, bottom, _, height in framed
                if group_top - 2 <= bottom - height < group_bottom and bottom < group_bottom - 2 and height > 20]


def test_major_questions_keep_one_score_and_print_only_their_uploaded_figures(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    figure = Image.new('RGB', (640, 360), 'white')
    drawing = ImageDraw.Draw(figure)
    drawing.line([(50, 30), (50, 300), (590, 300)], fill='black', width=7)
    drawing.line([(80, 260), (340, 170), (570, 85)], fill='black', width=6)
    source = BytesIO()
    figure.save(source, format='PNG')
    with TestClient(app) as client:
        admin = setup(client)
        with db.connect() as connection:
            project = db.put(connection, 'projects', {'name': '普通考试'})
            subject = db.put(connection, 'subjects', {'project_id': project['id'], 'name': '综合测试'})
            group = db.put(connection, 'groups', {'subject_id': subject['id'], 'name': '题卡组'})
        group_path = f"/api/v1/groups/{group['id']}"
        admin_path = group_path + '/compatible/ai-sessions'
        draft_id = str(uuid4())
        draft = {'id': draft_id, 'group_id': group['id'], 'name': '题卡', 'paper': 'A4', 'sides': 2,
                 'candidate_length': 9, 'questions': []}
        created = client.put(f'{group_path}/drafts/{draft_id}', headers=admin,
            json={'value': draft, 'request_id': str(uuid4()), 'base_version': 0}).raise_for_status().json()
        session = client.post(group_path + '/paper-ai-sessions', headers=admin, json={
            'template_id': draft_id, 'base_version': created['draft_version'],
        }).raise_for_status().json()
        external = authorize_card(client, admin, session)
        paper_path = '/api/v1/compatible-ai/' + session['id'] + '/paper'
        figures_path = paper_path + '/figures'
        upload = {'file': ('diagram.png', source.getvalue(), 'image/png')}
        assert client.post(figures_path, files=upload).status_code == 401
        staged = client.post(figures_path, headers=external, files=upload).raise_for_status().json()
        assert (staged['width'], staged['height']) == (640, 360)
        assert client.post(figures_path, headers=external, files=upload).json()['id'] == staged['id']
        staged_file, = (tmp_path / 'compatible-ai' / session['id']).glob('*.png')
        staged_file.unlink()
        assert client.post(figures_path, headers=external, files=upload).raise_for_status().json()['id'] == staged['id']
        assert staged_file.is_file()
        proposal = {'request_id': str(uuid4()), 'paper': 'A3', 'sides': 2, 'subjective_units': [
            {'number': 17, 'printed': '17.', 'parts': ['（1）', '（2）']},
            {'number': 56, 'printed': '语法填空（56–58）', 'parts': ['56', '57', '58'], 'range': [56, 58]},
        ], 'questions': [
            *[{'number': i, 'type': 'single', 'points': 2, 'options': 4} for i in range(1, 13)],
            {'number': 17, 'type': 'subjective', 'points': 12, 'subitems': [
                {'label': '（1）', 'writing': 'blanks', 'blank_widths': [22, 35]},
                {'label': '（2）', 'writing': 'blank', 'lines': 2, 'figure_id': str(uuid4())},
            ]},
            {'number': 56, 'label': '语法填空（56–58）', 'type': 'subjective', 'points': 6,
             'writing': 'blanks', 'blank_widths': [24, 26, 28], 'blank_labels': ['56', '57', '58']},
        ]}
        unknown = client.put(paper_path, headers=external, json=proposal)
        assert unknown.status_code in (404, 422), unknown.text
        proposal['questions'][12]['subitems'][1]['figure_id'] = staged['id']
        wrong_label = {**proposal, 'subjective_units': [
            {**proposal['subjective_units'][0], 'printed': '17（1）'}, proposal['subjective_units'][1],
        ]}
        rejected = client.put(paper_path, headers=external, json=wrong_label)
        assert rejected.status_code == 422 and '题内小问' in rejected.json()['detail']
        extra = {
            **proposal, 'questions': [
                *proposal['questions'], {'number': 57, 'type': 'subjective', 'points': 2, 'writing': 'blanks',
                                         'blank_widths': [24]},
            ], 'subjective_units': [
                *proposal['subjective_units'], {'number': 57, 'printed': '57.', 'parts': []},
            ],
        }
        rejected = client.put(paper_path, headers=external, json=extra)
        assert rejected.status_code == 422 and '属于同一大节' in rejected.json()['detail']
        final = client.put(paper_path, headers=external, json=proposal)
        assert final.is_success, final.text
        saved = client.get(admin_path, headers=admin, params={'template_id': draft_id}).json()['template']
        assert all(region['page'] == 1 for question in saved['questions'][:12] for region in question['regions'])
        subjectives = {q['number']: q for q in saved['questions'] if q['type'] == 'subjective'}
        assert {n: q['points'] for n, q in subjectives.items()} == {17: 12, 56: 6}
        grouped = subjectives[17]
        assert len({(r['page'], r['x']) for r in grouped['regions']}) == 1
        assert len(grouped['regions']) == 2 and 'parts' not in grouped
        assert len(display_sources({}, saved, grouped, None)) == 1
        assert subjectives[56]['print_label'] == '语法填空（56–58）'
        assert all(number in subjectives[56]['content_html'] for number in ('56', '57', '58'))
        asset_id = grouped['print_parts'][1]['image_asset_id']
        printed_figures = []

        class CaptureFigure(paper.PaperCanvas):
            def drawImage(self, bitmap, *args, **kwargs):
                if isinstance(bitmap, str) and Path(bitmap).name == f'{asset_id}.png':
                    printed_figures.append(bitmap)
                return super().drawImage(bitmap, *args, **kwargs)

        monkeypatch.setattr(paper, 'PaperCanvas', CaptureFigure)
        assert client.delete(admin_path + '/' + session['id'], headers=admin).is_success
        assert client.get(f'/api/v1/templates/{draft_id}/pdf', headers=admin).status_code == 403
        printed = client.get(f'/api/v1/templates/{draft_id}/pdf', params={'inline': True}, headers=admin)
        assert printed.is_success and printed.content.startswith(b'%PDF')
        assert len(printed_figures) == 1


def test_statistics_ai_generates_native_and_compatible_questionnaires(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        admin = setup(client)
        project = client.post('/api/v1/projects', headers=admin,
                              json={'name': '调查', 'category': 'statistics'}).json()
        with db.connect() as connection:
            subject = db.put(connection, 'subjects', {'project_id': project['id'], 'name': '调查'})
            group = db.put(connection, 'groups', {'subject_id': subject['id'], 'name': '统计题卡'})
        base = f"/api/v1/groups/{group['id']}"
        for compatible in (False, True):
            template_id = str(uuid4())
            draft = {'id': template_id, 'group_id': group['id'], 'name': '问卷', 'paper': 'A4', 'sides': 1,
                     'candidate_length': 9, 'candidate_enabled': True, 'questions': []}
            if compatible:
                draft['external_sheet'] = {'version': 1, 'mode': 'blank', 'pages': {}}
            draft_path = f'{base}/drafts/{template_id}'
            saved = client.put(draft_path, headers=admin,
                               json={'value': draft, 'request_id': str(uuid4()), 'base_version': 0})
            assert saved.is_success, saved.text
            closed = client.put(draft_path, headers=admin, json={
                'value': {**draft, 'candidate_enabled': False}, 'request_id': str(uuid4()),
                'base_version': saved.json()['draft_version'],
            }).raise_for_status().json()
            version = closed['draft_version']
            assert closed['candidate_enabled'] is False
            assert client.put(draft_path, headers=admin, json={
                'value': draft, 'request_id': str(uuid4()), 'base_version': version,
            }).status_code == 409
            assert client.put(f'/api/v1/templates/{template_id}', headers=admin, json={
                'draft_version': version, 'candidate_enabled': True,
            }).status_code == 409
            if compatible:
                image, front = sample(1)
                created = client.post(f'{base}/compatible/ai-sessions', headers=admin,
                    data={'template_id': template_id, 'base_version': str(version), 'targets': '[1]'},
                    files=[('files', ('sample.jpg', image, 'image/jpeg'))])
            else:
                created = client.post(f'{base}/paper-ai-sessions', headers=admin,
                                      json={'template_id': template_id, 'base_version': version})
            assert created.is_success, created.text[:250] if not created.is_success else ''
            session = created.json()
            assert session['statistics'] is True and session['candidate_enabled'] is False
            token = authorize_card(client, admin, session)
            public = '/api/v1/compatible-ai/' + session['id']
            manifest = client.get(public, headers=token).raise_for_status().json()
            operations = {item['id'] for item in manifest['operations']}
            assert not operations & {'answers', 'save_answers', 'upload_figure'}
            if compatible:
                source = public + '/samples/' + session['samples'][0]['id']
                corrected = client.put(source + '/corners', headers=token,
                    json={'corners': [[0, 0], [1000, 0], [1000, 1000], [0, 1000]], 'rotation': 0})
                assert corrected.is_success, corrected.text
                image_revision = corrected.json()['pages'][0]['image_revision']
                imported = client.put(public + '/pages/1/layout', headers=token,
                    json={'coord_unit': 'norm1000', 'image_revision': image_revision, 'anchors': front['anchors'],
                          'choices': [{'number': 1, 'type': 'multiple',
                                       'cells': [norm_box(110 + 30 * i, 330, 15, 12) for i in range(10)]}]})
                assert imported.is_success, imported.text
                final = client.post(public + '/finish', headers=token, json={'request_id': str(uuid4())})
            else:
                final = client.put(public + '/paper', headers=token,
                    json={'request_id': str(uuid4()), 'questions': [{'number': 1, 'type': 'multiple', 'options': 10}]})
            assert final.is_success, final.text
            assert client.get(public + '/answers', headers=token).status_code == 404
            assert client.put(public + '/answers', headers=token, json={
                'request_id': str(uuid4()), 'base_version': final.json()['template_version'],
                'answers': [{'number': 1, 'answer': ['A']}],
            }).status_code == 404
            result = client.get(f'{base}/compatible/ai-sessions', headers=admin,
                                params={'template_id': template_id}).json()['template']
            assert result['statistics_mode'] and result['candidate_enabled'] is False
            question, = result['questions']
            assert (question['type'], question['options'], question['answer'], question['points']) == ('multiple', 10, [], 0)
            assert paper.pdf(result).startswith(b'%PDF')
