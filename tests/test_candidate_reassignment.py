"""Candidate transfers keep the scanned paper and marks together and release the old roster slot."""
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from uuid import uuid4

from fastapi import HTTPException
from server import corrections, db
from server.review import card_result_rows


class CandidateReassignmentTests(unittest.TestCase):
    def setUp(self):
        self.directory = TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root_patch = patch.object(db, 'ROOT', Path(self.directory.name))
        self.root_patch.start()
        self.addCleanup(self.root_patch.stop)
        db.initialize()
        self.actor = {'id': str(uuid4()), 'role': 'admin'}
        self.qid = str(uuid4())
        with db.connect() as con:
            grade = db.put(con, 'grades', {'name': 'test-grade'})
            cls = db.put(con, 'classes', {'name': 'test-class', 'grade_id': grade['id']})
            self.old = db.put(con, 'students', {'name': 'old-owner', 'candidate_number': '100000001', 'class_id': cls['id']})
            self.new = db.put(con, 'students', {'name': 'actual-owner', 'candidate_number': '100000002', 'class_id': cls['id']})
            project = db.put(con, 'projects', {'name': 'transfer-test'})
            subject = db.put(con, 'subjects', {'name': 'chemistry', 'project_id': project['id']})
            self.group = db.put(con, 'groups', {'name': 'card', 'subject_id': subject['id'], 'grade_id': grade['id'], 'roster_mode': 'grade'})
            template = db.put(con, 'templates', {'group_id': self.group['id'], 'candidate_length': 9, 'sides': 1, 'questions': [
                {'id': self.qid, 'number': 1, 'type': 'subjective', 'points': 10, 'review_mode': 'single', 'regions': []},
            ]})
            self.group = db.put(con, 'groups', {**self.group, 'template_id': template['id']})
            batch = db.put(con, 'scan-batches', {'group_id': self.group['id'], 'template_id': template['id'], 'status': 'paired'})
            self.page = db.put(con, 'pages', {'batch_id': batch['id'], 'side': 'front', 'sequence': 1, 'status': 'recognized', 'candidate_number': self.old['candidate_number'], 'selections': {}})
            self.submission = db.put(con, 'submissions', {'group_id': self.group['id'], 'template_id': template['id'], 'student_id': self.old['id'], 'student_snapshot': self.old, 'candidate_number': self.old['candidate_number'], 'pages': [self.page['id']], 'status': 'ready'})
            self.task = db.put(con, 'tasks', {'template_id': template['id'], 'submission_id': self.submission['id'], 'student_id': self.old['id'], 'student_name': 'anonymous', 'question_id': self.qid, 'score': 7, 'score_cents': 700, 'final_score': 7, 'status': 'completed', 'created_at': 1, 'user_id': self.actor['id']})
            con.execute('INSERT INTO review_results(submission_id,question_id,final_cents) VALUES(?,?,?)', (self.submission['id'], self.qid, 700))

    def transfer(self, **extra):
        return corrections.update_submission_candidate_number(self.submission['id'], {
            'candidate_number': self.new['candidate_number'], 'target_student_id': self.new['id'],
            'expected_candidate_number': self.old['candidate_number'], 'expected_student_id': self.old['id'],
            'reason': 'verified wrong candidate bubble', **extra,
        }, self.actor)

    def test_transfer_preserves_paper_and_scores_and_restores_unscanned_student(self):
        result = self.transfer()
        self.assertEqual(result['id'], self.submission['id'])
        self.assertEqual(result['pages'], [self.page['id']])
        self.assertEqual(result['released_student']['status'], 'unscanned')
        with db.connect() as con:
            self.assertEqual(len(db.find(con, 'submissions', group_id=self.group['id'])), 1)
            self.assertEqual(db.get(con, self.page['id'], 'pages')['candidate_number'], self.new['candidate_number'])
            task = db.get(con, self.task['id'], 'tasks')
            self.assertEqual(task['student_id'], self.new['id'])
            self.assertEqual(task['score'], 7)
            self.assertEqual(task['student_name'], 'anonymous')
            rows = {r['student_id']: r for r in card_result_rows(con, db.get(con, self.group['id'], 'groups'))}
            self.assertEqual(rows[self.old['id']]['status'], 'unscanned')
            self.assertIsNone(rows[self.old['id']]['submission_id'])
            self.assertEqual(rows[self.new['id']]['submission_id'], self.submission['id'])
            self.assertEqual(rows[self.new['id']]['total'], 7)

    def test_existing_target_paper_cannot_be_overwritten(self):
        with db.connect() as con:
            db.put(con, 'submissions', {**self.submission, 'id': str(uuid4()), 'student_id': self.new['id'], 'candidate_number': self.new['candidate_number']})
        with self.assertRaises(HTTPException) as error:
            self.transfer()
        self.assertEqual(error.exception.status_code, 409)
        with db.connect() as con:
            self.assertEqual(db.get(con, self.submission['id'], 'submissions')['student_id'], self.old['id'])

    def test_release_does_not_clear_another_paper_for_the_old_student(self):
        with db.connect() as con:
            other_group = db.put(con, 'groups', {**self.group, 'id': str(uuid4())})
            other = db.put(con, 'submissions', {**self.submission, 'id': str(uuid4()), 'group_id': other_group['id']})
        result = self.transfer()
        self.assertEqual(result['released_student']['status'], 'scanned')
        with db.connect() as con:
            self.assertEqual(db.get(con, other['id'], 'submissions')['student_id'], self.old['id'])

    def test_stale_source_owner_is_rejected(self):
        with self.assertRaises(HTTPException) as error:
            self.transfer(expected_student_id=str(uuid4()))
        self.assertEqual(error.exception.status_code, 409)

    def test_changed_target_identity_is_rejected(self):
        with self.assertRaises(HTTPException) as error:
            self.transfer(target_student_id=str(uuid4()))
        self.assertEqual(error.exception.status_code, 409)

    def test_published_results_remain_locked(self):
        with db.connect() as con:
            db.put(con, 'groups', {**self.group, 'frozen': True})
        with self.assertRaises(HTTPException) as error:
            self.transfer()
        self.assertEqual(error.exception.status_code, 409)


if __name__ == '__main__':
    unittest.main()
