import time
from uuid import uuid4

from server import paper
from server.subjective_layout import distribute_auto_split_html, reflow, trim_note_html


def _english_q66_template():
    lines_html = ''.join(
        '<p><span data-answer-line="30" contenteditable="false" style="width: 30mm;">&nbsp;</span>'
        '<span data-answer-line="end" contenteditable="false">&nbsp;</span></p>'
        for _ in range(9)
    ) + '<p><span data-answer-line="end" contenteditable="false">&nbsp;</span></p>'
    title_html = '<p>' + ('&nbsp; ' * 27) + 'Should We Remove the Nests?</p>'
    return {
        'id': str(uuid4()),
        'group_id': str(uuid4()),
        'name': '高三英语限时训练12.16（回归测试）',
        'paper': 'A4',
        'sides': 2,
        'font_size': 13,
        'leading': 20,
        'layout_version': 3,
        'print_style': 'standard-v2',
        'notice_template': 'standard-v1',
        'notice_layout': 2,
        'candidate_length': 9,
        'auto_subjective_layout': True,
        'auto_split_across_pages': True,
        'questions': [
            {
                'id': str(uuid4()),
                'number': 66,
                'show_number': False,
                'type': 'subjective',
                'points': 15,
                'style': 'line',
                'line_fill': True,
                'line_spacing': 8.5,
                'lines': 5,
                'note': '应用文写作，共15分',
                'content_html': title_html + lines_html,
                'regions': [
                    {
                        'page': 1, 'x': 12, 'y': 197.963, 'width': 186, 'height': 84.037,
                        'min_height': 84.037, 'anchor_page': 1, 'anchor_x': 12, 'anchor_y': 197.963,
                        'auto_split': True, 'total_height': 119.014,
                    },
                    {
                        'page': 2, 'x': 12, 'y': 35, 'width': 186, 'height': 34.977,
                        'min_height': 34.977, 'anchor_page': 2, 'anchor_x': 12, 'anchor_y': 35,
                        'auto_split': True, 'total_height': 119.014,
                    },
                ],
            }
        ],
    }


def test_trim_note_html_linear_time_no_redos():
    for payload in (
        '<p><br></p><p>' + ('&nbsp; ' * 60) + 'Should We Remove the Nests?</p><p>&nbsp;&nbsp;</p>',
        '<p><br></p><p>' + ('\xa0 ' * 60) + 'Should We Remove the Nests?</p><p>\xa0\xa0</p>',
    ):
        t0 = time.perf_counter()
        cleaned = trim_note_html(payload)
        elapsed = time.perf_counter() - t0
        assert elapsed < 0.05
        assert 'Should We Remove the Nests?' in cleaned
        assert not cleaned.endswith('</p><p>\xa0\xa0</p>') and not cleaned.endswith('<p>&nbsp;&nbsp;</p>')


def test_auto_split_unsplit_rich_text_validates_renders_and_reflows_fast():
    tpl = _english_q66_template()
    q66 = tpl['questions'][0]
    dist = distribute_auto_split_html(q66, q66['regions'], tpl, strict=True)
    assert dist is not None and len(dist) == 2
    assert dist[0] and dist[1]

    # Direct validate & PDF without requiring a prior reflow
    paper.validate(tpl)
    pdf_bytes = paper.pdf(tpl, strict=True)
    assert pdf_bytes.startswith(b'%PDF-')

    # Reflow must finish quickly without timeout/hang
    t0 = time.perf_counter()
    reflowed, _ = reflow(tpl, strict=False)
    elapsed = time.perf_counter() - t0
    assert elapsed < 1.0
    paper.validate(reflowed)
