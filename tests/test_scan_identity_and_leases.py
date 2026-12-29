"""Identity holds preserve marks; abandoned blank claims rejoin a growing pool."""
import time
import unittest
from uuid import uuid4

from server import db
from server.allocation import ensure
from server.corrections import reassign_submission_candidate
from server.review import card_result_rows, claim_in_transaction, release_claims
from server.scan_identity import check_page, check_submission
import test_candidate_reassignment as candidate_fixtures


class IdentityAndLeaseTests(unittest.TestCase):
    def setUp(self):
        candidate_fixtures.CandidateReassignmentTests.setUp(self)
        with db.connect() as con:
            subject = db.get(con, self.group['subject_id'], 'subjects')
            tag = db.put(con, 'subject-tags', {'name': subject['name']})
            db.put(con, 'subjects', {**subject, 'subject_tag_id': tag['id']})
            self.choice = db.put(con, 'electives', {'subject': subject['name'],
                'grade_id': self.group['grade_id'], 'kind_of_subject': 'elective',
                'student_ids': [self.old['id'], self.new['id']]})

    def new_page(self, con, number):
        batch = db.put(con, 'scan-batches', {'group_id': self.group['id'],
            'template_id': self.group['template_id'], 'status': 'front'})
        return db.put(con, 'pages', {'batch_id': batch['id'], 'side': 'front',
            'sequence': 1, 'status': 'recognized', 'candidate_number': number, 'selections': {}})

    def test_subject_tag_mismatch_masks_score_without_deleting_it(self):
        with db.connect() as con:
            db.put(con, 'electives', {**self.choice, 'student_ids': [self.new['id']]})
            sub = db.get(con, self.submission['id'], 'submissions')
            check_submission(con, sub, self.actor['id'])
            held = db.get(con, sub['id'], 'submissions')
            self.assertEqual(held['status'], 'identity_review')
            self.assertEqual(con.execute('SELECT final_cents FROM review_results WHERE submission_id=?', (sub['id'],)).fetchone()[0], 700)
            row = next(r for r in card_result_rows(con, self.group) if r.get('submission_id') == sub['id'])
            self.assertIsNone(row['total'])
            self.assertIsNone(row['scored_total'])
            self.assertTrue(row['identity_review'])
            db.put(con, 'electives', self.choice)
            check_submission(con, held, self.actor['id'])
            self.assertEqual(db.get(con, held['id'], 'submissions')['status'], 'ready')

    def test_identity_recheck_preserves_an_explicit_attendance_change(self):
        with db.connect() as con:
            submission = db.get(con, self.submission['id'], 'submissions')
            submission['status'] = 'absent'
            check_submission(con, submission, self.actor['id'])
            self.assertEqual(submission['status'], 'absent')

    def test_duplicate_holds_both_then_transfer_preserves_scores_and_releases_peer(self):
        with db.connect() as con:
            incoming = self.new_page(con, self.old['candidate_number'])
            check_page(con, incoming, self.actor['id'])
            self.assertEqual(db.get(con, incoming['id'], 'pages')['status'], 'needs_review')
            self.assertEqual(db.get(con, self.submission['id'], 'submissions')['status'], 'identity_review')
            self.assertEqual(len(db.find(con, 'exceptions', source='scan_identity', status='open')), 2)
        with db.connect() as con:
            reassign_submission_candidate(con, self.submission['id'], {
                'candidate_number': self.new['candidate_number'], 'reason': 'original owner checked',
            }, self.actor)
            self.assertEqual(db.get(con, incoming['id'], 'pages')['status'], 'recognized')
            self.assertEqual(db.get(con, self.submission['id'], 'submissions')['status'], 'ready')
            self.assertEqual(db.get(con, self.task['id'], 'tasks')['score'], 7)
            self.assertEqual(db.get(con, self.task['id'], 'tasks')['student_id'], self.new['id'])
            self.assertFalse(db.find(con, 'exceptions', source='scan_identity', status='open'))

    def test_excluding_duplicate_releases_occupying_paper(self):
        with db.connect() as con:
            incoming = self.new_page(con, self.old['candidate_number'])
            check_page(con, incoming, self.actor['id'])
            incoming = db.get(con, incoming['id'], 'pages')
            incoming['excluded'] = True
            db.put(con, 'pages', incoming)
            check_page(con, incoming, self.actor['id'])
            self.assertEqual(db.get(con, self.submission['id'], 'submissions')['status'], 'ready')

    def test_workbench_cross_card_duplicate_commits_both_holds(self):
        from server.paper_workbench import save_and_admit_unpaired_sheet
        with db.connect() as con:
            other_group=db.put(con,'groups',{**self.group,'id':str(uuid4())})
            incoming=self.new_page(con,self.old['candidate_number'])
            batch=db.get(con,incoming['batch_id'],'scan-batches')
            db.put(con,'scan-batches',{**batch,'group_id':other_group['id']})
        result=save_and_admit_unpaired_sheet({'batch_id':incoming['batch_id'],'sequence':1},self.actor)
        self.assertFalse(result['admitted'])
        with db.connect() as con:
            self.assertTrue(db.get(con,incoming['id'],'pages')['identity_review'])
            self.assertEqual(db.get(con,self.submission['id'],'submissions')['status'],'identity_review')
            self.assertEqual(db.get(con,self.task['id'],'tasks')['score'],7)

    def test_release_only_owns_blank_claim_and_keeps_pending_local_score(self):
        lease = str(uuid4())
        with db.connect() as con:
            base = {**self.task, 'status': 'claimed', 'score': None, 'score_cents': None,
                'claim_session': lease, 'expires_at': time.time()+900}
            blank = db.put(con, 'tasks', {**base, 'id': str(uuid4())})
            keep = db.put(con, 'tasks', {**base, 'id': str(uuid4())})
            other = db.put(con, 'tasks', {**base, 'id': str(uuid4()), 'user_id': str(uuid4())})
            changed_window = db.put(con, 'tasks', {**base, 'id': str(uuid4()), 'claim_session': str(uuid4())})
        result = release_claims({'claim_session': lease, 'keep_task_ids': [keep['id']]}, None, self.actor)
        self.assertEqual(result['released_task_ids'], [blank['id']])
        with db.connect() as con:
            for task in [keep, other, changed_window]:
                self.assertEqual(db.get(con, task['id'], 'tasks')['status'], 'claimed')
            self.assertEqual(db.get(con, self.task['id'], 'tasks')['status'], 'completed')
        self.assertFalse(release_claims({'claim_session': lease, 'keep_task_ids': [keep['id']]}, None, self.actor)['released_task_ids'])

    def test_arrivals_invalidate_and_refresh_equal_and_free_allocations(self):
        with db.connect() as con:
            template = db.get(con, self.group['template_id'], 'templates')
            question = template['questions'][0]
            assignment = {'user_ids': [self.actor['id'], str(uuid4())], 'allocation_mode': 'equal'}
            ensure(con, template, question, assignment)
            before = con.execute('SELECT submission_id,user_id FROM review_allocations').fetchall()
            self.assertEqual(len(before), 1)
            page = self.new_page(con, self.new['candidate_number'])
            db.put(con, 'submissions', {**self.submission, 'id': str(uuid4()),
                'student_id': self.new['id'], 'student_snapshot': self.new,
                'candidate_number': self.new['candidate_number'], 'pages': [page['id']]})
            self.assertIsNone(con.execute('SELECT 1 FROM allocation_state WHERE question_id=?', (question['id'],)).fetchone())
            ensure(con, template, question, assignment)
            after = con.execute('SELECT submission_id,user_id FROM review_allocations').fetchall()
            self.assertEqual(len(after), 2)
            self.assertIn(tuple(before[0]), [tuple(r) for r in after])
            ensure(con, template, question, {**assignment, 'allocation_mode': 'free'})
            self.assertFalse(con.execute('SELECT 1 FROM review_allocations').fetchone())

    def test_free_pool_claim_is_exclusive_until_blank_owner_releases_it(self):
        other = {'id': str(uuid4()), 'role': 'teacher'}
        lease = str(uuid4())
        with db.connect() as con:
            page = self.new_page(con, self.new['candidate_number'])
            new_sub = db.put(con, 'submissions', {**self.submission, 'id': str(uuid4()),
                'student_id': self.new['id'], 'student_snapshot': self.new,
                'candidate_number': self.new['candidate_number'], 'pages': [page['id']]})
            db.put(con, 'assignments', {'template_id': self.group['template_id'], 'question_id': self.qid,
                'user_ids': [self.actor['id'], other['id']], 'allocation_mode': 'free'})
            body = {'template_id': self.group['template_id'], 'question_id': self.qid, 'claim_session': lease}
            first = claim_in_transaction(con, {}, self.actor, body)
            self.assertEqual(first['submission_id'], new_sub['id'])
            self.assertIsNone(claim_in_transaction(con, {}, other, {**body, 'claim_session': str(uuid4())}))
        release_claims({'claim_session': lease}, None, self.actor)
        with db.connect() as con:
            claimed = claim_in_transaction(con, {}, other, {**body, 'claim_session': str(uuid4())})
            self.assertEqual(claimed['submission_id'], new_sub['id'])
            self.assertNotEqual(claimed['id'], first['id'])


if __name__ == '__main__':
    import unittest
    unittest.main()
