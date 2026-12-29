from hashlib import sha256
import shutil
import subprocess
from uuid import uuid4
import cv2
import numpy as np
import pytest
from server import omr, paper
from server.scanner_pipeline import config_hash, configuration, scanner_template, verify_result
from scanner_engine.main import process
from fastapi import HTTPException


def template():
    return {'id':str(uuid4()),'name':'选择题','paper':'A4','sides':1,'candidate_length':3,'revision':1,'layout_version':2,
            'questions':[{'id':str(uuid4()),'number':7,'type':'multiple','options':5,'points':2,'answer':['A','C'],'choice_style':'bracket','regions':[{'page':1,'x':12,'y':100,'width':58,'height':6}]}]}


def test_compact_geometry_metadata_and_legacy_engine_boundary():
    value=template();q=value['questions'][0];r=q['regions'][0]
    assert paper.bubbles(q,r)==[('A',26,103),('B',35.5,103),('C',45,103),('D',54.5,103),('E',64,103)]
    paper.validate(value)
    assert configuration(value)['questions'][0]['choice_style']=='bracket'
    assert 'answer' not in configuration(value)['questions'][0]
    with pytest.raises(HTTPException) as denied:verify_result(value,'front',{'engine_version':'omp-omr-1'},b'',b'',b'')
    assert denied.value.status_code==409
    with pytest.raises(ValueError):paper.validate({**value,'questions':[{**q,'regions':[{**r,'width':57}]}]})
    with pytest.raises(ValueError):paper.validate({**value,'questions':[{**q,'regions':[{**r,'y':260}]}]})
    legacy={**q};legacy.pop('choice_style')
    assert paper.bubbles(legacy,r)[0]==('A',24,107)


def test_new_brackets_use_gray_strip_for_faint_marks_and_ignore_printed_letters(monkeypatch):
    value=template();w,h=paper.dimensions(value);image=np.full((h*4,w*4),255,np.uint8)
    for i,level in enumerate((255,192,128,64,0)):image[(h-34)*4:(h-29)*4,(62+i*8)*4:(68+i*8)*4]=level
    q=value['questions'][0]
    for label,x,y in paper.bubbles(q,q['regions'][0]):
        # Gray strip calibration is clamped to [115, 175] (commit f3caa32), so 165 tests
        # faint marks above the 135 default threshold yet inside the calibrated ceiling.
        if label in ('A','C'):cv2.rectangle(image,(round((x-2.6)*4),round((y-.9)*4)),(round((x+2.6)*4),round((y+.9)*4)),165,-1)
    monkeypatch.setattr(omr,'normalize_scan_with_osd',lambda image,template,side:(image,{}))
    _,_,selected=omr.recognize(image,value,'front')
    assert selected[q['id']]==['A','C']


@pytest.mark.parametrize(('dpi', 'binary_threshold'), [(150, 130), (300, 185)])
def test_bitonal_print_recovers_light_choices_when_strip_loses_gray_levels(tmp_path, dpi, binary_threshold):
    renderer = shutil.which('pdftoppm')
    if not renderer:
        pytest.skip('PDF rasterizer required')
    value = {**template(), 'sides': 2, 'layout_version': 3, 'questions': []}
    cases = [
        ('multiple', [], [], [], []),
        ('single', [], ['B'], [], ['B']),
        ('multiple', ['B'], ['D'], [], ['B', 'D']),
        ('multiple', [], ['B', 'D'], [], ['B', 'D']),
        ('multiple', ['B', 'D'], [], [], ['B', 'D']),
        ('multiple', [], [], ['C'], []),
        ('single', ['A'], [], ['D'], ['A']),
        ('multiple', [], ['A', 'C'], [], ['A', 'C']),
    ]
    for page in (1, 2):
        for index in range(1, 25):
            question_type, _, _, _, expected = cases[index % len(cases)]
            value['questions'].append({
                'id': str(uuid4()), 'number': index + (page - 1) * 24, 'type': question_type,
                'options': 4, 'points': 2, 'answer': expected,
                'choice_style': 'compact', 'regions': [{
                    'page': page, 'x': 15 + index // 5 * 30, 'y': 115 + index % 5 * 4.8,
                    'width': 27, 'height': 4.6,
                }],
            })
    source = tmp_path / 'sheet.pdf'
    source.write_bytes(paper.pdf(value))
    subprocess.run([renderer, '-r', str(dpi), '-gray', '-png', str(source), str(tmp_path / 'face')],
                   check=True, capture_output=True)
    batch = str(uuid4())
    directory = tmp_path / 'pages' / batch
    directory.mkdir(parents=True)
    for page, side in enumerate(('front', 'back'), 1):
        image = cv2.imread(str(tmp_path / f'face-{page}.png'), cv2.IMREAD_GRAYSCALE)
        width, height = paper.dimensions(value)
        sx, sy = image.shape[1] / width, image.shape[0] / height

        def fill(x, y):
            cv2.rectangle(image, (round((x - 1.4) * sx), round((y - .9) * sy)),
                          (round((x + 1.4) * sx), round((y + .9) * sy)), 0, -1)

        if page == 1:
            for column, digit in enumerate((1, 2, 3)):
                fill(18 + column * 6, 57 + digit * 3.5)
        questions = [question for question in value['questions'] if question['regions'][0]['page'] == page]
        for question in questions:
            _, dark, weak, residue, _ = cases[question['number'] % len(cases)]
            for label, x, y in paper.bubbles(question, question['regions'][0]):
                if label in dark:
                    fill(x, y)
                elif label in weak:
                    cv2.line(image, (round((x - 1) * sx), round((y - .16) * sy)),
                             (round((x + 1) * sx), round((y + .16) * sy)), 0, round(.4 * sy))
                elif label in residue:
                    cv2.circle(image, (round(x * sx), round((y - .26) * sy)), round(.23 * sy), 0, -1)
        raw = np.uint8(image >= binary_threshold) * 255
        strip = raw[round(6.75 * sy), [round((width - 42 + index * 5) * sx) for index in range(5)]]
        assert list(strip) == [255, 255, 0, 0, 0]
        answers = raw[round(112 * sy):round(142 * sy), round(12 * sx):round(170 * sx)]
        answers[np.random.default_rng(0).random(answers.shape) < .06] = 0
        if page == 2:
            raw = cv2.rotate(raw, cv2.ROTATE_180)
        encoded = cv2.imencode('.png', raw, [cv2.IMWRITE_PNG_BILEVEL, 1])[1].tobytes()
        assert encoded[24] == 1
        capture = str(uuid4())
        (directory / f'{capture}.png').write_bytes(encoded)
        result = process(tmp_path, {'batch_id': batch, 'capture_id': capture, 'source_extension': '.png',
            'source_sha256': sha256(encoded).hexdigest(), 'config_sha256': 'fixture', 'template': value, 'side': side})
        assert result['candidate_number'] == ('123' if page == 1 else None)
        assert not result['absent_mark']
        assert result['selections'] == {question['id']: question['answer'] for question in questions}


@pytest.mark.parametrize('style', ['statistics', 'compact', 'bracket', None])
def test_bitonal_choice_stroke_and_residue_across_native_layouts(tmp_path, style):
    renderer = shutil.which('pdftoppm')
    if not renderer:
        pytest.skip('PDF rasterizer required')
    legacy_stats = style == 'statistics'
    question = {
        'id': str(uuid4()), 'number': 1, 'type': 'multiple', 'options': 4, 'points': 2,
        'title': '选择题', 'answer': ['B'],
        'regions': [{'page': 1, 'x': 15, 'y': 115, 'width': 183, 'height': 16}],
    }
    if style:
        question['choice_style'] = style
    value = {**template(), 'layout_version': 2 if legacy_stats else 3, 'questions': [question],
             'statistics_sheet': legacy_stats, 'statistics_mode': bool(style), 'candidate_enabled': False}
    source = tmp_path / 'sheet.pdf'
    source.write_bytes(paper.pdf(value))
    subprocess.run([renderer, '-r', '300', '-gray', '-png', str(source), str(tmp_path / 'face')],
                   check=True, capture_output=True)
    image = cv2.imread(str(tmp_path / 'face-1.png'), cv2.IMREAD_GRAYSCALE)
    width, height = paper.dimensions(value)
    sx, sy = image.shape[1] / width, image.shape[0] / height
    for label, x, y in paper.bubbles(question, question['regions'][0]):
        if label == 'B':
            cv2.line(image, (round((x - 1) * sx), round((y - .16) * sy)),
                     (round((x + 1) * sx), round((y + .16) * sy)), 0, round(.4 * sy))
        elif label == 'D':
            cv2.circle(image, (round(x * sx), round((y - .26) * sy)), round(.23 * sy), 0, -1)
    bitonal = np.uint8(image >= 185) * 255
    assert omr.recognize(bitonal, value, 'front')[2][question['id']] == ['B']


def test_bitonal_single_choice_does_not_guess_between_weak_marks(monkeypatch):
    value = template()
    question = value['questions'][0]
    question['type'] = 'single'
    width, height = paper.dimensions(value)
    image = np.full((height * 4, width * 4), 255, np.uint8)
    image[18:55, 18:55] = 0
    monkeypatch.setattr(omr, 'normalize_scan_with_osd', lambda page, template, side: (page, {}))
    positions = {label: (round(x * 4), round(y * 4))
                 for label, x, y in paper.bubbles(question, question['regions'][0])}

    def paint(label, radius, depth):
        x, y = positions[label]
        image[y - depth:y + depth, x - radius:x + radius] = 0

    paint('A', 5, 2)
    assert omr.recognize(image, value, 'front')[2][question['id']] == ['A']
    # Intermediate gray disables the bitonal fallback; grayscale partial-stroke recovery
    # (commit 54b9d14) still recovers the single clear partial mark.
    grayscale = image.copy()
    grayscale[:25, :200] = 210
    assert not omr._bitonal_image(grayscale)
    assert omr.recognize(grayscale, value, 'front')[2][question['id']] == ['A']
    paint('B', 5, 2)
    assert omr.recognize(image, value, 'front')[2][question['id']] == []
    paint('A', 9, 3)
    assert omr.recognize(image, value, 'front')[2][question['id']] == ['A']


@pytest.mark.parametrize('numbered', [False, True])
@pytest.mark.parametrize('extension', ['.png', '.jpg'])
def test_bitonal_statistics_recovers_fragmented_weak_mark_beside_clear_choice(tmp_path, numbered, extension):
    renderer = shutil.which('pdftoppm')
    if not renderer:
        pytest.skip('PDF rasterizer required')
    cases = [
        ('multiple', 15, 155, .25, True, ['A', 'B']),
        ('single', 15, 160, .25, True, ['A']),
        ('multiple', 51, 115, .25, False, []),
        ('multiple', 51, 120, .55, True, ['A']),
        ('multiple', 51, 155, .25, False, ['B', 'C']),
    ]
    value = {**template(), 'layout_version': 3, 'statistics_mode': True,
             'candidate_enabled': numbered, 'questions': []}
    for number, (kind, x, y, _, _, _) in enumerate(cases, 1):
        value['questions'].append({'id': str(uuid4()), 'number': number, 'type': kind,
                                   'options': 4, 'points': 2, 'choice_style': 'compact',
                                   'regions': [{'page': 1, 'x': x, 'y': y, 'width': 27, 'height': 4.6}]})
    source = tmp_path / 'sheet.pdf'
    source.write_bytes(paper.pdf(value))
    subprocess.run([renderer, '-r', '300', '-gray', '-png', str(source), str(tmp_path / 'face')],
                   check=True, capture_output=True)
    image = cv2.imread(str(tmp_path / 'face-1.png'), cv2.IMREAD_GRAYSCALE)
    width, height = paper.dimensions(value)
    sx, sy = image.shape[1] / width, image.shape[0] / height

    def mark(x, y, left, right, top, bottom):
        cv2.rectangle(image, (round((x + left) * sx), round((y + top) * sy)),
                      (round((x + right) * sx), round((y + bottom) * sy)), 0, -1)

    if numbered:
        for column, digit in enumerate((1, 2, 3)):
            mark(18 + column * 6, 57 + digit * 3.5, -1.4, 1.4, -.9, .9)
    for question, (_, _, _, gap, strong, _) in zip(value['questions'], cases):
        for label, x, y in omr.bubbles(question, question['regions'][0]):
            if label == 'A' and strong:
                mark(x, y, -1.4, 1.4, -.9, .9)
            elif label == 'B' or (label == 'C' and question['number'] == 5):
                mark(x, y, -1.3, -gap / 2, -.225, .225)
                mark(x, y, gap / 2, 1.3, -.225, .225)
            elif label == 'D':
                cv2.circle(image, (round(x * sx), round((y - .26) * sy)), round(.23 * sy), 0, -1)
    raw = np.uint8(image >= 185) * 255
    encode_options = [cv2.IMWRITE_PNG_BILEVEL, 1] if extension == '.png' else [cv2.IMWRITE_JPEG_QUALITY, 75]
    encoded = cv2.imencode(extension, raw, encode_options)[1].tobytes()
    batch, capture = str(uuid4()), str(uuid4())
    directory = tmp_path / 'pages' / batch
    directory.mkdir(parents=True)
    (directory / f'{capture}{extension}').write_bytes(encoded)
    # Existing anonymous batches can hold a configuration without the new metadata.
    scan_template = scanner_template(value) if numbered else configuration(value)
    result = process(tmp_path, {'batch_id': batch, 'capture_id': capture, 'source_extension': extension,
                                'source_sha256': sha256(encoded).hexdigest(), 'config_sha256': config_hash(value),
                                'template': scan_template, 'side': 'front'})
    assert result['candidate_number'] == ('123' if numbered else None)
    assert not result['absent_mark']
    assert [result['selections'][question['id']] for question in value['questions']] == [case[-1] for case in cases]


def test_a3_600_dpi_capture_keeps_raw_bytes_and_bounds_recognition_image():
    raster = np.full((7016, 9921), 255, dtype=np.uint8)
    cv2.rectangle(raster, (78, 78), (400, 400), 0, -1)
    content = cv2.imencode('.png', raster, [cv2.IMWRITE_PNG_BILEVEL, 1])[1].tobytes()
    image, _ = omr.decode(content, {'paper': 'A3', 'layout_version': 3})
    assert 39_000_000 < image.size <= 40_000_000
    assert abs(image.shape[1] / image.shape[0] - 9921 / 7016) < .001
    assert set(np.unique(image)) == {0, 255}
