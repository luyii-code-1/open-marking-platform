from contextlib import closing
import time
from uuid import uuid4

import psycopg
from fastapi.testclient import TestClient

from server import database_transfer, db, scanner_diagnostics
from server.backups import inspect
from server.main import app
from server.postgres import open_connection
from server.postgres_schema import SCANNER_DIAGNOSTICS_VERSION, SCHEMA, VERSION, initialize as initialize_schema
from test_scanner_auth import connect as scanner_connect, enroll, initialize


def test_diagnostic_logs_are_private_idempotent_and_bounded(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client:
        system, _ = initialize(client)
        manager_account = {'username': 'manager', 'name': '管理教师', 'role': 'manager', 'password': 'manager-long-password'}
        client.post('/api/v1/users', json=manager_account, headers=system).raise_for_status()
        assert client.post('/api/v1/auth/login', json={**manager_account, 'portal': 'admin'}).status_code == 403
        manager_session = client.post('/api/v1/auth/login', json=manager_account).raise_for_status().json()
        manager_headers = {'Authorization': 'Bearer ' + manager_session['token']}
        operator_account = {'username': 'operator', 'name': '管理操作员', 'role': 'admin', 'password': 'operator-long-password'}
        operator = client.post('/api/v1/users', json=operator_account, headers=system).raise_for_status().json()
        session = client.post('/api/v1/auth/login', json={**operator_account, 'portal': 'admin'}).raise_for_status().json()
        owner = {'Authorization': 'Bearer ' + session['token']}
        key, device, _ = enroll(client, system)
        _, other, _ = enroll(client, system)
        with db.connect() as conn:
            db.put(conn, 'scanner-devices', {**db.get(conn, device['id']), 'owner_id': operator['id']})
        scanner, _ = scanner_connect(client, key, device)
        ingest = '/api/v1/scanner/diagnostic-logs'
        timeline = f"/api/v1/scanner/devices/{device['id']}/diagnostic-logs"
        other_timeline = f"/api/v1/scanner/devices/{other['id']}/diagnostic-logs"
        now = int(time.time())

        def new_event(timestamp=now):
            return {'id': str(uuid4()), 'occurred_at': timestamp, 'event': 'capture_failed',
                    'level': 'warning', 'pages': 5, 'reason': 'paper_jam'}

        def batch(*events):
            return {'client_version': '0.1.25', 'events': list(events)}

        first, second = new_event(), new_event()
        expired = new_event(now - scanner_diagnostics.RETENTION_SECONDS - 1)
        assert client.post(ingest, json=batch(first)).status_code == 401
        assert client.post(ingest, headers=manager_headers, json=batch(first)).status_code == 403
        assert client.post(ingest, headers=owner, json=batch(first)).status_code == 403
        assert client.post(ingest, headers=system, json=batch(first)).status_code == 403
        assert client.get(timeline, headers=scanner).status_code == 401
        assert client.get(timeline, headers=manager_headers).status_code == 403
        assert client.get(other_timeline, headers=manager_headers).status_code == 403
        assert client.get(other_timeline, headers=owner).json() == {'items': [], 'next_cursor': None}
        assert client.get(other_timeline, headers=system).json() == {'items': [], 'next_cursor': None}
        for bad in ({**first, 'reason': 'private-candidate-id-value'}, {**first, 'pages': True},
                    {**first, 'student': 'private-candidate-id-value'}):
            rejected = client.post(ingest, headers=scanner, json=batch(bad))
            assert rejected.status_code == 422 and rejected.headers['Cache-Control'] == 'private, no-store'
            assert 'private-candidate-id-value' not in rejected.text
        assert client.post(ingest, headers=scanner, json={**batch(first), 'device_id': other['id']}).status_code == 422
        assert client.post(ingest, headers=scanner, json=batch(*([first] * 51))).status_code == 422
        assert client.post(ingest, headers={**scanner, 'Content-Type': 'application/json'},
                           content=b'x' * (scanner_diagnostics.MAX_PAYLOAD_BYTES + 1)).status_code == 413
        streamed = (b'x' * 8192 for _ in range(4))
        assert client.post(ingest, headers={**scanner, 'Content-Type': 'application/json'},
                           content=streamed).status_code == 413

        assert client.post(ingest, headers=scanner, json=batch(first, second, expired)).json() == {'accepted': 3}
        assert client.post(ingest, headers=scanner, json=batch(first)).json() == {'accepted': 1}
        page = client.get(timeline, headers=owner, params={'limit': 1})
        assert page.headers['Cache-Control'] == 'private, no-store'
        first_page = page.raise_for_status().json()
        second_page = client.get(timeline, headers=system,
                                 params={'limit': 1, 'before': first_page['next_cursor']}).raise_for_status().json()
        records = first_page['items'] + second_page['items']
        assert [item['id'] for item in records] == sorted((first['id'], second['id']), reverse=True)
        assert all(item['client_version'] == '0.1.25' and item['reason'] == 'paper_jam' for item in records)
        assert second_page['next_cursor'] is None
        assert client.get(timeline, headers=owner, params={'before': 'invalid'}).status_code == 422

        monkeypatch.setattr(scanner_diagnostics, 'MAX_PER_DEVICE', 2)
        recent = new_event(now + 1)
        assert client.post(ingest, headers=scanner, json=batch(recent)).status_code == 200
        assert [item['id'] for item in client.get(timeline, headers=owner).json()['items']] == [
            recent['id'], records[0]['id']]
        with db.connect() as conn:
            conn.execute('UPDATE scanner_diagnostic_logs SET occurred_at=? WHERE id=?',
                         (expired['occurred_at'], recent['id']))
        assert [item['id'] for item in client.get(timeline, headers=owner).json()['items']] == [records[0]['id']]
        scanner_diagnostics.purge_expired()
        with db.connect() as conn:
            assert conn.execute('SELECT count(*) FROM scanner_diagnostic_logs').fetchone()[0] == 1

        status = f"/api/v1/scanner/devices/{device['id']}/revoke"
        assert client.post(status, headers=manager_headers, json={'reason': '越权撤销'}).status_code == 403
        client.post(status, headers=owner, json={'reason': '更换设备'}).raise_for_status()
        assert client.post(ingest, headers=scanner, json=batch(new_event())).status_code == 403
        assert client.get(timeline, headers=owner).json()['items'][0]['id'] == records[0]['id']


def test_scan_logs_migration_and_recovery_points(tmp_path, pg_database_url, monkeypatch):
    existing = pg_database_url()
    with psycopg.connect(existing) as old:
        old.execute(SCHEMA.read_text(encoding='utf-8'), prepare=False)
        old.execute('INSERT INTO schema_migrations(name) VALUES (%s)', (VERSION,))
        device = str(uuid4())
        old.execute("INSERT INTO objects(id, kind, body) VALUES (%s, 'scanner-devices', json_build_object('id', %s::text, 'label', 'Scanner')::text)",
                    (device, device))
    recovery_point = tmp_path / 'pre-deploy.ompdb'
    with monkeypatch.context() as patch:
        patch.setattr(database_transfer, 'TABLES', database_transfer.BASE_TABLES)
        before = database_transfer.export_file(recovery_point, existing)
    assert inspect(recovery_point) == before

    with closing(open_connection(existing)) as upgraded:
        initialize_schema(upgraded)
        initialize_schema(upgraded)
        event_id = uuid4()
        upgraded.execute("""
            INSERT INTO scanner_diagnostic_logs(device_id, id, occurred_at, event, level, client_version)
            VALUES (?, ?, ?, 'client_started', 'info', '0.1.25')
        """, (device, event_id, int(time.time())))
        upgraded.commit()
    assert inspect(recovery_point) == before
    with database_transfer.import_database(recovery_point, pg_database_url()) as (restored, counts):
        assert counts == before
        assert restored.execute('SELECT 1 FROM schema_migrations WHERE name=?', (SCANNER_DIAGNOSTICS_VERSION,)).fetchone()
        assert restored.execute('SELECT count(*) FROM scanner_diagnostic_logs').fetchone()[0] == 0

    updated_point = tmp_path / 'updated.ompdb'
    after = database_transfer.export_file(updated_point, existing)
    assert inspect(updated_point) == after
    with database_transfer.import_database(updated_point, pg_database_url()) as (restored, counts):
        assert counts == after
        assert restored.execute('SELECT device_id, id FROM scanner_diagnostic_logs').fetchone() == (device, event_id)
