from hashlib import sha256
import shutil
import subprocess
from uuid import uuid4
import cv2
import numpy as np
import pytest
from server import omr, paper
from server.scanner_pipeline import configuration, verify_result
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
        if label in ('A','C'):cv2.rectangle(image,(round((x-2.6)*4),round((y-.9)*4)),(round((x+2.6)*4),round((y+.9)*4)),204,-1)
    monkeypatch.setattr(omr,'align',lambda image,template:image)
    _,_,selected=omr.recognize(image,value,'front')
    assert selected[q['id']]==['A','C']


@pytest.mark.parametrize(('dpi', 'binary_threshold'), [(150, 130), (300, 185)])
def test_bitonal_print_ignores_speckles_when_strip_loses_gray_levels(tmp_path, dpi, binary_threshold):
    renderer = shutil.which('pdftoppm')
    if not renderer:
        pytest.skip('PDF rasterizer required')
    value = {**template(), 'sides': 2, 'layout_version': 3, 'questions': []}
    for page in (1, 2):
        for index in range(1, 25):
            value['questions'].append({
                'id': str(uuid4()), 'number': index + (page - 1) * 24, 'type': 'multiple',
                'options': 4, 'points': 2, 'answer': ['B', 'D'] if index % 2 else [],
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
            for label, x, y in paper.bubbles(question, question['regions'][0]):
                if label in question['answer']:
                    fill(x, y)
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
