from fastapi.testclient import TestClient
from reportlab.pdfbase import pdfmetrics
from server.main import app
from server.paper_fonts import FAMILIES,font_name


def test_print_families_embed_distinct_chinese_faces():
    names=[]
    for family in FAMILIES.values():
        for suffix in ('','-Bold','-Italic','-BoldItalic'):
            face=pdfmetrics.getFont(family+suffix).face
            names.append(face.name)
            assert ord('中') in face.charWidths
    assert len(set(names))==8
    assert font_name('宋体')==FAMILIES['OMP Serif']
    assert font_name('Arial')==FAMILIES['OMP Sans']


def test_editor_font_endpoint_is_limited_to_bundled_fonts(tmp_path,monkeypatch):
    from server import db
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        response=client.get('/api/v1/paper-fonts/sans/400')
        assert response.status_code==200 and response.headers['content-type']=='font/ttf'
        assert response.content.startswith(b'\x00\x01\x00\x00')
        assert client.get('/api/v1/paper-fonts/unknown/400').status_code==404
        assert client.get('/api/v1/paper-fonts/serif/999').status_code==404


def test_times_new_roman_mixed_drawing_and_typography_defaults():
    import io
    from reportlab.pdfgen.canvas import Canvas
    from server import paper
    from server.paper_fonts import draw_text, measure_text_width, normalize_font_family
    assert normalize_font_family('Times New Roman') == 'Times New Roman'
    assert measure_text_width('26.1小题', 'Times New Roman', 8.0) > 0
    buf = io.BytesIO()
    c = Canvas(buf)
    draw_text(c, 50, 700, '第26.1题', 'Times New Roman', 8.0)
    c.save()
    assert buf.getvalue().startswith(b'%PDF')
    typo = paper.resolve_typography({})
    assert typo['note_font'] == 'Times New Roman'
    assert typo['objective_number_font'] == 'Times New Roman'
    assert typo['subjective_font'] == 'Times New Roman'
    assert typo['subjective_number_size'] == typo['objective_number_size'] == 8.0
    assert typo['subjective_padding_x'] == 3.5


def test_split_latin_cjk_keeps_nbsp_with_latin():
    from server.paper_fonts import split_latin_cjk
    assert split_latin_cjk('a\xa0b 中') == [('a\xa0b ', True), ('中', False)]
