import os
import unittest
from unittest.mock import patch
from uuid import uuid4

from fastapi.testclient import TestClient
from server import db
from server.dependencies import user
from server.main import app
from server.review import card_result_rows
import test_candidate_reassignment as candidate_fixtures


class ResultPagingTests(unittest.TestCase):
    def setUp(self):
        candidate_fixtures.CandidateReassignmentTests.setUp(self)
        self.client = TestClient(app)
        app.dependency_overrides[user] = lambda: self.actor
        self.addCleanup(app.dependency_overrides.clear)
        with db.connect() as con:
            self.project = db.get(con, self.group['subject_id'], 'subjects')['project_id']
            for index in range(3, 63):
                student = db.put(con, 'students', {'name':f'candidate-{index}',
                    'candidate_number':str(100000000+index),'class_id':self.old['class_id']})
                if index < 13:
                    sub = db.put(con, 'submissions', {**self.submission, 'id':str(uuid4()),
                        'student_id':student['id'],'student_snapshot':student,
                        'candidate_number':student['candidate_number'],'pages':[]})
                    db.put(con,'tasks',{**self.task,'id':str(uuid4()),'submission_id':sub['id'],
                        'student_id':student['id'],'score_cents':900,'score':9,'final_score':9})

    def test_paging_keeps_full_scope_ranks_and_totals_do_not_ship_question_cells(self):
        params={'project_id':self.project,'page':1,'page_size':5,'read_snapshot':str(uuid4())}
        first=self.client.get('/api/v1/gradebook',params=params)
        self.assertEqual(first.status_code,200,first.text)
        data=first.json()
        self.assertEqual(data['total'],62)
        self.assertEqual(len(data['rows']),5)
        self.assertEqual([row['rank'] for row in data['rows']], list(range(1, 6)))
        last_scored=self.client.get('/api/v1/gradebook',params={**params,'page':3}).json()['rows'][0]
        self.assertEqual(last_scored['rank'],11)
        self.assertFalse(any(key.startswith(self.group['id']+':') for key in data['rows'][0]))
        summary=self.client.get('/api/v1/analysis/group',params={'group_id':self.group['id'],'include_students':False}).json()
        self.assertEqual(summary['students'],[])
        self.assertEqual(summary['students_total'],62)
        detail=self.client.get('/api/v1/analysis/group',params={'group_id':self.group['id'],'students_page':2,'students_page_size':5}).json()
        self.assertEqual(len(detail['students']),5)

    def test_result_queries_are_batched_instead_of_growing_per_student_and_question(self):
        with db.connect() as con:
            original=con.execute;queries=[]
            def execute(statement,params=None):
                queries.append(statement)
                return original(statement,params)
            con.execute=execute
            rows=card_result_rows(con,self.group,False)
            self.assertEqual(len(rows),62)
            self.assertLess(len(queries),40)

    def test_manual_snapshot_reuses_pages_but_invalidates_identity_and_permission_changes(self):
        from server.gradebook import build_table
        params={'project_id':self.project,'page_size':5,'read_snapshot':str(uuid4())}
        with patch.dict(os.environ,OMP_CACHE_ENABLED='on'), patch('server.gradebook.build_table',wraps=build_table) as compute:
            self.assertEqual(self.client.get('/api/v1/gradebook',params=params).status_code,200)
            self.assertEqual(self.client.get('/api/v1/gradebook',params={**params,'page':2}).status_code,200)
            self.assertEqual(compute.call_count,1)
            with db.connect() as con:
                task=db.get(con,self.task['id'],'tasks')
                db.put(con,'tasks',{**task,'score':8,'score_cents':800})
            self.assertEqual(self.client.get('/api/v1/gradebook',params=params).status_code,200)
            self.assertEqual(compute.call_count,1)
            self.assertEqual(self.client.get('/api/v1/gradebook',params={**params,'read_snapshot':str(uuid4())}).status_code,200)
            self.assertEqual(compute.call_count,2)
            with db.connect() as con:
                db.put(con,'exceptions',{'kind':'identity','status':'open','group_id':self.group['id']})
            self.assertEqual(self.client.get('/api/v1/gradebook',params=params).status_code,200)
            self.assertEqual(compute.call_count,3)
            with db.connect() as con:
                student=db.get(con,self.old['id'],'students')
                db.put(con,'students',{**student,'name':'updated permission identity'})
            self.assertEqual(self.client.get('/api/v1/gradebook',params=params).status_code,200)
            self.assertEqual(compute.call_count,4)
