import json
import unittest
from uuid import uuid4
from fastapi.testclient import TestClient
from server import cache, db
from server.dependencies import user
from server.main import app
import test_candidate_reassignment as fixtures


class ReviewMonitorTests(unittest.TestCase):
    def setUp(self):
        fixtures.CandidateReassignmentTests.setUp(self)
        self.client=TestClient(app)
        self.addCleanup(app.dependency_overrides.clear)
        with db.connect() as con:
            self.project=db.get(con,self.group['subject_id'],'subjects')['project_id']
            con.execute('INSERT INTO users(id,name,username,role,password) VALUES(?,?,?,?,?)',(self.actor['id'],'reviewer','monitor-'+self.actor['id'],'admin','unused'))
            db.put(con,'tasks',self.task,self.actor['id'],audit_action='review.score')

    def login(self,role='admin'):
        app.dependency_overrides[user]=lambda:{**self.actor,'role':role}

    def progress(self):
        response=self.client.get('/api/v1/review-monitor/progress',params={'project_id':self.project})
        self.assertEqual(response.status_code,200,response.text)
        return response.json()

    def stats(self,days=0):
        response=self.client.get('/api/v1/review-monitor/statistics',params={'project_id':self.project,'days':days})
        self.assertEqual(response.status_code,200,response.text)
        return response.json()

    def test_progress_all_signed_in_roles_statistics_only_admin_and_no_student_data(self):
        self.assertEqual(self.client.get('/api/v1/review-monitor/projects').status_code,401)
        self.assertEqual(self.client.get('/api/v1/review-monitor/progress',params={'project_id':self.project}).status_code,401)
        for role in ['teacher','manager','admin']:
            self.login(role)
            data=self.progress()
            self.assertEqual(data['summary']['expected'],2)
            self.assertEqual(data['summary']['unscanned'],1)
            self.assertEqual(data['summary']['completed'],1)
            raw=json.dumps(data)
            for value in [self.old['name'],self.old['candidate_number'],self.submission['id'],self.old['id']]:self.assertNotIn(value,raw)
            status=self.client.get('/api/v1/review-monitor/statistics').status_code
            self.assertEqual(status,200 if role=='admin' else 403)
            if role=='teacher':self.assertEqual(self.client.get('/api/v1/gradebook',params={'project_id':self.project}).status_code,403)
        details=self.client.get('/api/v1/review-monitor/questions',params={'group_id':self.group['id']}).json()
        self.assertEqual(details['rows'][0]['completed'],1)
        self.assertNotIn('score',details['rows'][0])

    def test_workload_distinguishes_operations_and_current_valid_tasks(self):
        self.login()
        with db.connect() as con:db.put(con,'tasks',self.task,self.actor['id'],audit_action='review.change')
        data=self.stats(1)
        self.assertEqual(data['summary']['operations'],2)
        self.assertEqual(data['summary']['effective'],1)
        self.assertEqual(data['summary']['changes'],1)
        with db.connect() as con:
            con.execute("UPDATE audit SET created='2020-01-01 00:00:00' WHERE action IN ('review.score','review.change')")
        cache.close_cache()
        self.assertEqual(self.stats(1)['summary']['effective'],0)
        self.assertEqual(self.stats(0)['summary']['effective'],1)
        self.assertEqual(self.stats(1)['summary']['operations'],0)

    def test_double_review_finalization_zero_score_and_regrade_queue(self):
        self.login()
        with db.connect() as con:
            template=db.get(con,self.group['template_id'],'templates')
            template['questions'][0]['review_mode']='double'
            db.put(con,'templates',template)
            db.put(con,'tasks',{**self.task,'id':str(uuid4()),'review_round':2,'user_id':str(uuid4())},self.actor['id'],audit_action='review.score')
            con.execute('UPDATE review_results SET final_cents=NULL WHERE submission_id=?',(self.submission['id'],))
        data=self.progress()
        self.assertEqual(data['summary']['completed'],0)
        self.assertEqual(data['summary']['arbitration_pending'],1)
        self.assertEqual(self.stats()['summary']['effective'],2)
        with db.connect() as con:con.execute('UPDATE review_results SET final_cents=0 WHERE submission_id=?',(self.submission['id'],))
        self.assertEqual(self.progress()['summary']['completed'],1)
        with db.connect() as con:con.execute('INSERT INTO regrade_queue VALUES(?,?,?,?,?)',(self.task['id'],self.actor['id'],self.task['template_id'],self.task['question_id'],1))
        self.assertEqual(self.progress()['summary']['completed'],0)
        self.assertEqual(self.progress()['summary']['regrade_pending'],1)
        self.assertEqual(self.progress()['summary']['arbitration_pending'],0)
        self.assertEqual(self.stats()['summary']['effective'],1)

    def test_paused_paper_does_not_count_as_completed_and_reads_do_not_write(self):
        self.login()
        with db.connect() as con:
            db.put(con,'submissions',{**self.submission,'status':'identity_review','identity_review':{'reasons':['identity']}})
            before={t:con.execute('SELECT count(*) FROM '+t).fetchone()[0] for t in ['audit','scores','review_results','review_allocations']}
        data=self.progress();stats=self.stats()
        self.assertEqual(data['summary']['paused'],1)
        self.assertEqual(data['summary']['completed'],0)
        self.assertEqual(data['summary']['question_total'],0)
        self.assertEqual(stats['summary']['effective'],0)
        self.assertEqual(stats['summary']['paused'],1)
        with db.connect() as con:
            after={t:con.execute('SELECT count(*) FROM '+t).fetchone()[0] for t in before}
        self.assertEqual(before,after)

    def test_card_pagination_keeps_full_scope_summary(self):
        self.login('teacher')
        with db.connect() as con:
            for i in range(51):db.put(con,'groups',{**self.group,'id':str(uuid4()),'name':'card-'+str(i)})
        response=self.client.get('/api/v1/review-monitor/progress',params={'project_id':self.project,'page':2,'page_size':50})
        self.assertEqual(response.status_code,200,response.text)
        self.assertEqual(response.json()['total'],52)
        self.assertEqual(len(response.json()['rows']),2)
        self.assertEqual(response.json()['summary']['completed'],1)

    def test_pooled_questions_count_one_finalization_unit(self):
        self.login()
        with db.connect() as con:
            template=db.get(con,self.group['template_id'],'templates')
            other={**template['questions'][0],'id':str(uuid4()),'number':2}
            template['questions'].append(other);db.put(con,'templates',template)
            db.put(con,'assignments',{'template_id':template['id'],'question_id':self.qid,'question_ids':[self.qid,other['id']],'user_ids':[self.actor['id']]})
        data=self.progress()
        self.assertEqual(data['summary']['question_total'],1)
        self.assertEqual(data['summary']['question_completed'],1)
        self.assertEqual(data['summary']['completed'],1)

    def test_catalog_excludes_statistics_and_missing_exam_is_rejected(self):
        self.login('teacher')
        with db.connect() as con:
            stat=db.put(con,'projects',{'name':'anonymous-statistics','category':'statistics'})
        listing=self.client.get('/api/v1/review-monitor/projects').json()
        self.assertFalse(any(r['id']==stat['id'] for r in listing['rows']))
        self.assertEqual(self.client.get('/api/v1/review-monitor/progress',params={'project_id':stat['id']}).status_code,422)
        self.assertEqual(self.client.get('/api/v1/review-monitor/progress',params={'project_id':str(uuid4())}).status_code,404)

    def test_pending_originals_are_counted_once_per_sheet_and_not_as_admitted_papers(self):
        self.login('teacher')
        with db.connect() as con:
            batch=db.put(con,'scan-batches',{'group_id':self.group['id'],'template_id':self.group['template_id']})
            for side in ['front','back']:
                db.put(con,'pages',{'batch_id':batch['id'],'sequence':1,'side':side,'status':'needs_review'})
            db.put(con,'pages',{'batch_id':batch['id'],'sequence':2,'side':'front','status':'needs_review','superseded':True})
        data=self.progress()['summary']
        self.assertEqual(data['pending_scan'],1)
        self.assertEqual(data['scan_exceptions'],1)
        self.assertEqual(data['scanned'],1)
        self.assertEqual(data['completed'],1)

    def test_removed_paper_preserves_historical_operations_without_effective_completion(self):
        self.login()
        with db.connect() as con:con.execute('UPDATE objects SET deleted=1 WHERE id=?',(self.submission['id'],))
        data=self.stats()
        self.assertEqual(data['summary']['operations'],1)
        self.assertEqual(data['summary']['effective'],0)
