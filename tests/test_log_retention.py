import unittest
from datetime import datetime, timezone
from fastapi.testclient import TestClient
from server import db
from server.dependencies import user
from server.main import app
from server.observability.log_settings import SETTINGS_ID, SETTINGS_KIND
from server.observability.retention import Retention
import test_candidate_reassignment as fixtures


class RetentionTests(unittest.TestCase):
    def setUp(self):
        fixtures.CandidateReassignmentTests.setUp(self)
        self.client=TestClient(app)
        app.dependency_overrides[user]=lambda:self.actor
        self.addCleanup(app.dependency_overrides.clear)

    def insert_requests(self,con):
        for key,created in [('old','2020-01-01T00:00:00+00:00'),('current',datetime.now(timezone.utc).isoformat())]:
            con.execute("INSERT INTO request_log(id,method,route,status,duration_ms,created) VALUES(?,'GET','/example',200,1,?)",(key,created))

    def test_policy_keeps_business_audit_and_only_expires_old_access_rows(self):
        with db.connect() as con:
            self.insert_requests(con)
            db.put(con,SETTINGS_KIND,{'id':SETTINGS_ID,'revision':1,'request_retention_days':1,'syslog':{'enabled':True}})
            audit_before=con.execute('SELECT count(*) FROM audit').fetchone()[0]
        Retention(db.ROOT).tick()
        with db.connect() as con:
            self.assertEqual([r[0] for r in con.execute('SELECT id FROM request_log')],['current'])
            self.assertEqual(con.execute('SELECT count(*) FROM audit').fetchone()[0],audit_before)
            self.assertEqual(db.get(con,self.task['id'],'tasks')['score'],7)

    def test_zero_policy_keeps_all_requests_and_settings_keep_revision_guard(self):
        url='/api/v1/system/logging'
        initial = self.client.get(url).json()
        self.assertEqual(initial['revision'], 0)
        self.assertEqual(initial['request_retention_days'], 30)
        self.assertEqual(initial['archive_target'], 'none')
        self.assertFalse(initial['archive_ftp_password_saved'])
        self.assertEqual(self.client.put(url,json={'revision':0,'request_retention_days':0}).status_code,200)
        with db.connect() as con:self.insert_requests(con)
        Retention(db.ROOT).tick()
        with db.connect() as con:self.assertEqual(con.execute('SELECT count(*) FROM request_log').fetchone()[0],2)
        self.assertEqual(self.client.put(url,json={'revision':1,'request_retention_days':30}).status_code,200)
        self.assertEqual(self.client.put(url,json={'revision':1,'request_retention_days':1}).status_code,409)
        self.assertEqual(self.client.put(url,json={'revision':2,'request_retention_days':30,'syslog':{}}).status_code,422)
        self.assertNotIn('/api/v1/system/logging/syslog/test',app.openapi()['paths'])
        storage = self.client.get(url + '/storage')
        self.assertEqual(storage.status_code, 200, storage.text)
        self.assertEqual(storage.json()['request_retention_days'], 30)
        self.assertEqual({row['relname'] for row in storage.json()['tables']},
                         {'audit', 'request_log', 'scanner_diagnostic_logs', 'scores', 'business_audit_events', 'business_audit_markers'})
        app.dependency_overrides[user]=lambda:{'id':self.actor['id'],'role':'teacher'}
        self.assertEqual(self.client.get(url).status_code,403)

    def test_local_archive_preserves_business_audit_without_recursive_receipt_audit(self):
        url = '/api/v1/system/logging'
        res = self.client.put(url, json={'revision': 0, 'request_retention_days': 30, 'archive_target': 'local'})
        self.assertEqual(res.status_code, 200, res.text)
        with db.connect() as con:
            self.insert_requests(con)
            con.execute("UPDATE audit SET created='2020-01-01 00:00:00'")
            old_audit_count = con.execute('SELECT count(*) FROM audit').fetchone()[0]
            self.assertGreater(old_audit_count, 0)
        Retention(db.ROOT).tick()
        with db.connect() as con:
            # Expired request_log and audit rows are archived and purged; receipt writes do NOT add new audit rows.
            self.assertEqual([r[0] for r in con.execute('SELECT id FROM request_log')], ['current'])
            self.assertEqual(con.execute('SELECT count(*) FROM audit').fetchone()[0], 0)
            self.assertGreater(con.execute('SELECT count(*) FROM business_audit_markers').fetchone()[0], 0)
            receipts = db.objects(con, 'log-archive-receipts')
            self.assertGreaterEqual(len(receipts), 2)
            self.assertTrue(all(r['status'] == 'archived' for r in receipts))
        archives = list((db.ROOT / 'log-archives').glob('*.jsonl.gz'))
        self.assertGreaterEqual(len(archives), 2)
