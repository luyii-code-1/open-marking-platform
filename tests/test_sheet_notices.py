import shutil
import subprocess
from uuid import uuid4
import cv2
import pytest
from reportlab.pdfgen import canvas
from fastapi.testclient import TestClient
from server import db,paper,sheet_notices,sheet_style
from server.main import app


@pytest.mark.parametrize('size,columns',[('A4',1),('A3',2),('A3',3)])
@pytest.mark.parametrize('length',[9,10])
@pytest.mark.parametrize('notice_layout',[1,2])
def test_reference_notices_render_once_and_do_not_mark_candidate_or_absence(tmp_path,monkeypatch,size,columns,length,notice_layout):
    if not shutil.which('pdftoppm'):pytest.skip('Poppler required')
    definition={'id':str(uuid4()),'name':'标准答题卡','paper':size,'sheet_columns':columns,'sides':2,'layout_version':3,'notice_template':'standard-v1','notice_layout':notice_layout,'print_style':'standard-v2','candidate_length':length,'revision':1,'questions':[{'id':str(uuid4()),'number':1,'type':'single','choice_style':'compact','options':4,'answer':['B'],'points':2,'regions':[{'page':1,'x':15,'y':100,'width':40,'height':4.6}]}]}
    captured=[];original=canvas.Canvas.drawString
    def capture(self,x,y,text,*args,**kwargs):captured.append(text);return original(self,x,y,text,*args,**kwargs)
    monkeypatch.setattr(canvas.Canvas,'drawString',capture)
    content=paper.pdf(definition);printed=''.join(captured)
    assert all(note in printed for note in sheet_notices.NOTICES)
    assert sheet_notices.ABSENCE in printed and captured.count('考生禁填')==1 and captured.count('填涂样例')==1
    assert '条形码上的姓名、准考证号' in printed and '每错一个区域扣卷面总分1分' in printed
    assert b'/FontFile2' in content
    source=tmp_path/'sheet.pdf';source.write_bytes(content)
    subprocess.run(['pdftoppm','-r','150','-singlefile','-png',str(source),str(tmp_path/'front')],check=True,capture_output=True)
    image=cv2.imread(str(tmp_path/'front.png'),0);normalized,number,answers=paper.recognize(image,definition,'front')
    assert number=='?'*length and not paper.absent_mark(normalized,'front',definition) and all(not value for value in answers.values())
    width,height=paper.dimensions(definition);sx=image.shape[1]/width;sy=image.shape[0]/height
    def fill(x,y):cv2.rectangle(image,(round((x-1.5)*sx),round((y-1)*sy)),(round((x+1.5)*sx),round((y+1)*sy)),0,-1)
    expected='12345678901'[:length]
    for col,digit in enumerate(expected):fill(18+col*6,57+int(digit)*3.5)
    fill(*paper.absent_position(definition))
    normalized,number,_=paper.recognize(image,definition,'front')
    assert number==expected and paper.absent_mark(normalized,'front',definition)
    captured.clear();paper.pdf({**definition,'notice_template':'none'})
    assert '考生禁填' not in ''.join(captured) and '注意事项' not in ''.join(captured)


def test_historical_published_eleven_digit_sheet_renders():
    definition={'id':str(uuid4()),'name':'历史11位答题卡','paper':'A4','sheet_columns':1,'sides':1,'layout_version':4,'notice_template':'standard-v1','notice_layout':2,'print_style':'standard-v2','candidate_length':11,'revision':1,'questions':[]}
    with pytest.raises(paper.TemplateValidationError):
        paper.validate({**definition,'status':'draft'})
    content=paper.pdf({**definition,'status':'published'})
    assert content.startswith(b'%PDF-')


def test_standard_notices_persist_in_drafts_and_library_without_changing_grading(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path/'data')
    with TestClient(app) as client:
        account={'username':'admin','password':'long-test-password','name':'管理员'}
        client.post('/api/v1/auth/bootstrap',json=account);headers={'Authorization':'Bearer '+client.post('/api/v1/auth/login',json=account).json()['token']}
        def post(path,body=None):
            response=client.post('/api/v1/'+path,json=body,headers=headers);assert response.status_code==200,response.text;return response.json()
        project=post('projects',{'name':'测试'});subject=post('subjects',{'name':'科目','project_id':project['id'],'group_mode':'default'})
        template=post('templates',{'name':'标准卡','paper':'A4','sides':1,'group_id':subject['default_group_id'],'questions':[{'number':1,'type':'single','options':4,'answer':['B'],'points':2,'regions':[{'page':1,'x':15,'y':100,'width':70,'height':16}]}]})
        assert template['notice_template']=='standard-v1'
        assert template['candidate_length']==9 and template['print_style']=='standard-v2' and template['forbidden_regions']==[]
        area={'page':1,'x':100,'y':200,'width':60,'height':20}
        response=client.put('/api/v1/templates/'+template['id'],json={'forbidden_regions':[area]},headers=headers)
        assert response.status_code==200,response.text
        template=post('templates/'+template['id']+'/publish')
        entry=post('templates/'+template['id']+'/save-to-library',{'name':'通用标准须知'})
        assert entry['definition']['notice_template']=='standard-v1'
        assert entry['definition']['forbidden_regions']==[area]
        subject2=post('subjects',{'name':'第二科目','project_id':project['id'],'group_mode':'default'})
        instance=post('template-library/'+entry['id']+'/instantiate',{'group_id':subject2['default_group_id']})
        assert instance['notice_template']=='standard-v1'
        assert instance['forbidden_regions']==[area] and instance['print_style']=='standard-v2'
        assert post('templates/objective-preview',{'question':template['questions'][0],'selected':['B']})['score']==2
        from server.template_checks import issues
        assert issues({**instance,'notice_template':'unknown'})
        assert issues({**instance,'candidate_length':11})


def test_header_square_cells_and_manual_forbidden_regions(monkeypatch):
    definition={'name':'题卡','paper':'A3','sheet_columns':3,'sides':2,'layout_version':3,'print_style':'standard-v2','notice_template':'standard-v1','candidate_length':10,'questions':[]}
    rectangles=[];original=canvas.Canvas.rect
    def capture(self,x,y,width,height,*args,**kwargs):rectangles.append((x,y,width,height));return original(self,x,y,width,height,*args,**kwargs)
    monkeypatch.setattr(canvas.Canvas,'rect',capture)
    from reportlab.lib.units import mm
    paper.pdf(definition)
    assert any(abs(x-15*mm)<.01 and abs(y-(297-94)*mm)<.01 and abs(width-60*mm)<.01 and abs(height-59*mm)<.01 for x,y,width,height in rectangles)
    geometry=sheet_style.header_geometry(definition)
    assert geometry['top']==35 and geometry['bottom']==94 and geometry['notice_left']==sheet_notices.geometry(definition)[0]
    assert paper.forbidden_regions(definition,1)==paper.forbidden_regions(definition,2)==[]
    area={'page':2,'x':15,'y':35,'width':100,'height':50}
    definition['forbidden_regions']=[area]
    assert paper.forbidden_regions(definition,2)==[area]
    paper.pdf(definition)
    from server.template_checks import issues
    assert issues({**definition,'forbidden_regions':[{**area,'page':1,'y':90}]})
    assert issues({**definition,'forbidden_regions':[{**area,'x':120}]})
    assert issues({**definition,'forbidden_regions':[area,area]})


@pytest.mark.parametrize('sixth_row,blocked,expected_frames', [
    (124, False, 1), (127, False, 1), (127, True, 2),
])
def test_twenty_choices_share_one_frame_unless_obstructed(sixth_row, blocked, expected_frames):
    from unittest.mock import Mock
    from reportlab.lib.units import mm

    questions = []
    for i in range(20):
        row, col = divmod(i, 3)
        y = 100 + row * 4.8 if row < 5 else sixth_row + (row - 5) * 4.8
        region = dict(page=1, x=12 + col * 43, y=y, width=40, height=4.6)
        questions.append(dict(type='single', choice_group='batch', regions=[region]))
    notes = [dict(page=1, x=40, y=124, width=12, height=2, overlay=False)] if blocked else []
    drawing = Mock()
    sheet_style.draw_choice_frames(drawing, dict(questions=questions, print_notes=notes), 1, 297, 3, 420)
    assert drawing.rect.call_count == expected_frames
    if not blocked:
        bottom = sixth_row + 4.8 + 4.6
        assert drawing.rect.call_args.args == pytest.approx(tuple(v * mm for v in (12, 297-bottom, 126, bottom-100)))


def test_uploaded_absence_is_checked_at_current_layout_position():
    import numpy as np
    from server.scanner_pipeline import verified_absence
    template={'paper':'A4','layout_version':3,'notice_template':'standard-v1','notice_layout':2,'print_style':'standard-v2','candidate_length':9}
    image=np.full((297*4,210*4),255,dtype=np.uint8)
    def encoded():return cv2.imencode('.png',image)[1].tobytes()
    assert not verified_absence(template,'front',{'absent_mark':True},encoded())
    x,y=paper.absent_position(template)
    cv2.rectangle(image,(round((x-1.5)*4),round((y-1)*4)),(round((x+1.5)*4),round((y+1)*4)),0,-1)
    assert verified_absence(template,'front',{'absent_mark':False},encoded())
    assert not verified_absence(template,'back',{'absent_mark':True},encoded())
    assert verified_absence({**template,'notice_layout':1},'front',{'absent_mark':True},encoded())
