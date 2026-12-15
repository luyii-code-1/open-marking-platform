from uuid import uuid4
import pytest
from fastapi import HTTPException
from server import db
from server.subject_sections import project_row_to_section
from server.review_pools import validate_pool_assignment
from server.reviews.score_management import calculate


def test_pool_projection_and_legacy_cross_pool():
    qs=[{'id':'a','number':1},{'id':'b','number':2},{'id':'c','number':3}]
    row={'status':'completed','scores':{'1～2':7,'3':4},'_score_members':{'1～2':['a','b'],'3':['c']}}
    it=project_row_to_section(row,qs)
    assert it['total']==11 and it['scored_questions']==2
    it=project_row_to_section(row,[qs[0],qs[2]])
    gt=project_row_to_section(row,[qs[1]])
    assert it['total'] is None and it['scored_total']==4 and it['status']=='pending' and it['partial'] is True
    assert gt['total'] is None
    assert it['unsplittable_pools']==gt['unsplittable_pools']==['1～2']


def test_split_pool_scalar_force_rejected():
    with pytest.raises(HTTPException) as error:
        calculate({}, {'scoring_mode':'split'}, 't', [], {}, None, 'force', set(), 8)
    assert error.value.status_code==422


@pytest.mark.parametrize('reverse',[False,True])
def test_actual_card_mapping_survives_unscanned_card(tmp_path,monkeypatch,reverse):
    from server.gradebook import build_table
    monkeypatch.setattr(db,'ROOT',tmp_path)
    db.initialize(tmp_path)
    with db.connect() as conn:
        project=db.put(conn,'projects',{'name':'Test'})
        subject=db.put(conn,'subjects',{'name':'技术','project_id':project['id']})
        grade=db.put(conn,'grades',{'name':'高三'})
        cls=db.put(conn,'classes',{'name':'1','grade_id':grade['id']})
        student=db.put(conn,'students',{'name':'A','class_id':cls['id'],'candidate_number':'001'})
        cards=[]
        for actual in ([False,True] if reverse else [True,False]):
            group=db.put(conn,'groups',{'name':'Actual' if actual else 'Empty','subject_id':subject['id'],'grade_id':grade['id'],'roster':[student['id']]})
            qs=[{'id':str(uuid4()),'number':n,'type':'single','points':p,'answer':['A']} for n,p in [(1,9),(2,3)]]
            secs=[{'key':'it','question_numbers':[1 if actual else 2]},{'key':'gt','question_numbers':[2 if actual else 1]}]
            tpl=db.put(conn,'templates',{'name':'Card','group_id':group['id'],'questions':qs,'subject_sections':secs})
            group=db.put(conn,'groups',{**group,'template_id':tpl['id']})
            cards.append((group,tpl))
            if actual:
                page=db.put(conn,'pages',{'selections':{q['id']:['A'] for q in qs}})
                db.put(conn,'submissions',{'group_id':group['id'],'template_id':tpl['id'],'student_id':student['id'],'candidate_number':'001','status':'ready','pages':[page['id']]})
        table=build_table(conn,{'id':'admin','role':'admin'},project['id'])
        row=table['rows'][0]
        assert row['total']==12
        assert row[subject['id']+':sec:it']==9
        assert row[subject['id']+':sec:gt']==3


def test_historical_section_version_is_used():
    row={'status':'completed','scores':{'1':9,'2':3},'_score_members':{'1':['a'],'2':['b']},'_section_member_ids':{'it':['a'],'gt':['b']}}
    assert project_row_to_section(row,[{'id':'b','number':2}], 'it')['total']==9


def test_cross_pool_validation(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path);db.initialize(tmp_path)
    with db.connect() as conn:
        qs=[{'id':str(uuid4()),'number':n,'type':'subjective','points':5,'step':.5} for n in [1,2]]
        tpl={'id':str(uuid4()),'questions':qs,'subject_sections':[{'key':'it','question_numbers':[1]},{'key':'gt','question_numbers':[2]}]}
        pool={'template_id':tpl['id'],'question_ids':[q['id'] for q in qs]}
        with pytest.raises(HTTPException) as error:validate_pool_assignment(conn,tpl,dict(pool))
        assert error.value.status_code==422
        split={**pool,'scoring_mode':'split','split_items':[{'id':str(i),'label':str(i),'max_points':5,'step':.5,'question_ids':[q['id']]} for i,q in enumerate(qs)]}
        assert validate_pool_assignment(conn,tpl,split)[0]['points']==10

@pytest.mark.parametrize('mode',['same','split','legacy'])
def test_pool_reports_reconcile(tmp_path,monkeypatch,mode):
    from server.review import results_for
    from server.analysis import analyze, question_score_table
    from server.gradebook import build_table
    from server.result_reports import prepare, subtotal
    monkeypatch.setattr(db,'ROOT',tmp_path);db.initialize(tmp_path)
    current={'id':'admin','role':'admin'}
    with db.connect() as conn:
        project=db.put(conn,'projects',{'name':'Test'})
        subject=db.put(conn,'subjects',{'name':'技术','project_id':project['id']})
        grade=db.put(conn,'grades',{'name':'高三'})
        cls=db.put(conn,'classes',{'name':'1','grade_id':grade['id']})
        student=db.put(conn,'students',{'name':'A','class_id':cls['id'],'candidate_number':'001'})
        group=db.put(conn,'groups',{'name':'Card','subject_id':subject['id'],'grade_id':grade['id']})
        qs=[{'id':str(uuid4()),'number':n,'type':'subjective','points':5,'step':.5} for n in [1,2,3]]
        secs=[{'key':'it','question_numbers':[1,2] if mode=='same' else [1,3]},{'key':'gt','question_numbers':[3] if mode=='same' else [2]}]
        tpl=db.put(conn,'templates',{'name':'Card','group_id':group['id'],'questions':qs,'subject_sections':secs})
        group=db.put(conn,'groups',{**group,'template_id':tpl['id']})
        assignment=db.put(conn,'assignments',{'template_id':tpl['id'],'question_id':qs[0]['id'],'question_ids':[q['id'] for q in qs[:2]],'scoring_mode':'split' if mode=='split' else 'unified','split_items':[{'id':str(i),'label':str(i),'max_points':5,'step':.5,'question_ids':[q['id']]} for i,q in enumerate(qs[:2])]})
        sub=db.put(conn,'submissions',{'group_id':group['id'],'template_id':tpl['id'],'student_id':student['id'],'candidate_number':'001','status':'ready','pages':[],'subjective_overrides':{qs[2]['id']:400}})
        conn.execute('INSERT INTO review_results(submission_id,question_id,final_cents,sub_scores_json) VALUES(?,?,?,?)',(sub['id'],qs[0]['id'],700,'{"0":300,"1":400}' if mode=='split' else None))
        conn.execute('INSERT INTO review_results(submission_id,question_id,final_cents) VALUES(?,?,?)',(sub['id'],qs[2]['id'],400))
        assert results_for(conn,group['id'],current)[0]['total']==11
        expected={'same':(7,4),'split':(7,4),'legacy':(None,None)}[mode]
        table=build_table(conn,current,project['id']);row=table['rows'][0]
        report=prepare(conn,group['id'],current)
        for key,value in zip(['it','gt'],expected):
            assert row[subject['id']+':sec:'+key]==value
            section=analyze(conn,group['id'],current,section=key)
            assert section['students'][0]['total']==value
            if mode=='legacy' and key=='it':
                assert section['students'][0]['scored_total']==4
                assert section['students'][0]['effective_score'] is None
                assert section['students'][0]['scope_rank'] is None
            assert subtotal(report['students'][0],report['section_question_map'][key])==value
            projected=section['students'][0]
            exported=question_score_table(conn,group,[projected],'Test',section=key)
            assert list(exported.rows)[0][4]==value

def test_split_reset_retains_remaining_subscores():
    cfg={'id':'a','anchor_id':'a','question_ids':['a','b'],'scoring_mode':'split','review_mode':'single','split_items':[{'id':'x','max_points':5},{'id':'y','max_points':5}]}
    tasks=[{'id':'old','user_id':'u','status':'completed','created_at':1,'review_round':1,'score_cents':600,'sub_scores_cents':{'x':300,'y':300}}, {'id':'keep','user_id':'v','status':'completed','created_at':2,'review_round':1,'score_cents':800,'sub_scores_cents':{'x':400,'y':400}}]
    decision=calculate({},cfg,'old',tasks,{},600,'reset_round',{'old'},None)
    assert decision.after==800 and decision.final_sub=={'x':400,'y':400}


def test_grouped_split_item_keeps_section_members():
    from server.subject_sections import score_projection
    qs=[{'id':str(i),'number':i,'type':'subjective','points':5} for i in [1,2,3]]
    tpl={'id':'t','questions':qs,'subject_sections':[{'key':'it','question_numbers':[1,2]},{'key':'gt','question_numbers':[3]}]}
    assignment={'id':'p','template_id':'t','question_ids':['1','2','3'],'scoring_mode':'split','split_items':[{'id':'it','label':'IT组','max_points':10,'question_ids':['1','2']},{'id':'gt','label':'GT组','max_points':5,'question_ids':['3']}]}
    row={'status':'completed','scores':{'1～3·IT组':8,'3':4},**score_projection(tpl,[assignment])}
    assert project_row_to_section(row,qs,'it')['total']==8
    assert project_row_to_section(row,qs,'gt')['total']==4
