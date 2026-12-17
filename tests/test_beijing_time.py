import io
import json
import queue
import unittest
import zipfile
from datetime import datetime, timezone
from types import SimpleNamespace
from uuid import uuid4
from fastapi.testclient import TestClient
from server import db
from server.dependencies import user
from server.main import app
from server.beijing_time import bjt_iso, instant, log_export_row
import test_candidate_reassignment as fixtures


class BeijingTimeTests(unittest.TestCase):
    def test_legacy_utc_offset_seconds_milliseconds_and_datetime_represent_one_instant(self):
        stamp=datetime(2026,12,17,16,0,tzinfo=timezone.utc).timestamp()
        for value in [stamp,stamp*1000,str(stamp),'2026-12-17 16:00:00','2026-12-17T16:00:00Z','2026-12-18T00:00:00+08:00',datetime(2026,12,17,16,0)]:
            self.assertEqual(bjt_iso(value),'2026-12-18T00:00:00.000+08:00')
        self.assertEqual(instant('2026-12-18T00:00:00+08:00').timestamp(),stamp)
        self.assertEqual(bjt_iso(0),'1970-01-01T08:00:00.000+08:00')
        self.assertIsNone(instant('bad'))
        self.assertIsNone(instant(float('inf')))

    def test_daily_backup_stays_at_0300_beijing_in_every_process_timezone(self):
        import os,time
        from server.backups import next_run
        old=os.environ.get('TZ')
        try:
            for zone in ['UTC','America/Los_Angeles','Asia/Tokyo']:
                os.environ['TZ']=zone
                if hasattr(time,'tzset'):time.tzset()
                before=datetime.fromisoformat('2026-12-18T02:59:00+08:00').timestamp()
                due=datetime.fromisoformat('2026-12-18T03:00:00+08:00').timestamp()
                self.assertEqual(next_run(before),due)
                self.assertEqual(next_run(due),due+86400)
        finally:
            if old is None:os.environ.pop('TZ',None)
            else:os.environ['TZ']=old
            if hasattr(time,'tzset'):time.tzset()

    def test_log_export_does_not_mutate_original_audit_snapshot(self):
        original={'created':'2026-12-17 16:05:00','body':'{"created":"2026-12-17 16:05:00"}'}
        exported=log_export_row(original)
        self.assertEqual(exported['created'],'2026-12-18T00:05:00.000+08:00')
        self.assertEqual(exported['body'],original['body'])
        self.assertEqual(original['created'],'2026-12-17 16:05:00')


class BeijingLogApiTests(unittest.TestCase):
    def setUp(self):
        fixtures.CandidateReassignmentTests.setUp(self)
        self.client=TestClient(app)
        app.dependency_overrides[user]=lambda:self.actor
        self.addCleanup(app.dependency_overrides.clear)
        previous=getattr(app.state,'request_journal',None)
        app.state.request_journal=SimpleNamespace(flush=lambda:None,offer=lambda value:True,errors=0,queue=queue.Queue())
        def restore():
            if previous is None:delattr(app.state,'request_journal')
            else:app.state.request_journal=previous
        self.addCleanup(restore)
        self.audit_id=str(uuid4());self.request_id=str(uuid4())
        with db.connect() as con:
            con.execute('INSERT INTO audit(id,actor,action,object_id,body,created) VALUES(?,?,?,?,?,?)',(self.audit_id,self.actor['id'],'timezone.check',None,'{}','2026-12-17 16:05:00'))
            con.execute("INSERT INTO request_log(id,method,route,status,duration_ms,created) VALUES(?,'GET','/timezone',200,1,?)",(self.request_id,'2026-12-17T16:05:00+00:00'))

    def test_search_and_display_use_beijing_time_without_rewriting_stored_timestamps(self):
        for endpoint,target in [('/api/v1/system/audit',self.audit_id),('/api/v1/system/requests',self.request_id)]:
            r=self.client.get(endpoint,params={'q':'2026-12-18 00:05'})
            self.assertEqual(r.status_code,200,r.text)
            self.assertEqual(len(r.json()['items']),1)
            self.assertEqual(r.json()['items'][0]['id'],target)
            self.assertEqual(r.json()['items'][0]['created'],'2026-12-18T00:05:00.000+08:00')
        with db.connect() as con:
            self.assertEqual(con.execute('SELECT created FROM audit WHERE id=?',(self.audit_id,)).fetchone()[0],'2026-12-17 16:05:00')
            self.assertEqual(con.execute('SELECT created FROM request_log WHERE id=?',(self.request_id,)).fetchone()[0],'2026-12-17T16:05:00+00:00')

    def test_downloaded_logs_have_explicit_beijing_offsets_and_timezone_manifest(self):
        response=self.client.get('/api/v1/system/logs/export',params={'days':0})
        self.assertEqual(response.status_code,200,response.text[:200])
        with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
            summary=json.loads(archive.read('summary.json'))
            self.assertEqual(summary['time_zone'],'Asia/Shanghai')
            self.assertTrue(summary['exported_at'].endswith('+08:00'))
            requests=[json.loads(line) for line in archive.read('request_log.jsonl').splitlines()]
            audit=[json.loads(line) for line in archive.read('audit.jsonl').splitlines()]
            self.assertEqual(next(r for r in requests if r['id']==self.request_id)['created'],'2026-12-18T00:05:00.000+08:00')
            self.assertEqual(next(r for r in audit if r['id']==self.audit_id)['created'],'2026-12-18T00:05:00.000+08:00')
