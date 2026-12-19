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
        with db.connect() as con:self.insert_requests(con)
        Retention(db.ROOT).tick()
        with db.connect() as con:self.assertEqual(con.execute('SELECT count(*) FROM request_log').fetchone()[0],2)
        self.assertEqual(self.client.get('/api/v1/system/logging').json(),{'revision':0,'request_retention_days':0})
        url='/api/v1/system/logging'
        self.assertEqual(self.client.put(url,json={'revision':0,'request_retention_days':30}).status_code,200)
        self.assertEqual(self.client.put(url,json={'revision':0,'request_retention_days':1}).status_code,409)
        self.assertEqual(self.client.put(url,json={'revision':1,'request_retention_days':30,'syslog':{}}).status_code,422)
        self.assertNotIn('/api/v1/system/logging/syslog/test',app.openapi()['paths'])
        storage = self.client.get(url + '/storage')
        self.assertEqual(storage.status_code, 200, storage.text)
        self.assertEqual(storage.json()['request_retention_days'], 30)
        self.assertEqual({row['relname'] for row in storage.json()['tables']},
                         {'audit', 'request_log', 'scanner_diagnostic_logs', 'scores'})
        app.dependency_overrides[user]=lambda:{'id':self.actor['id'],'role':'teacher'}
        self.assertEqual(self.client.get(url).status_code,403)
