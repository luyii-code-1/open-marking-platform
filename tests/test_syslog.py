import json
import socket

from fastapi.testclient import TestClient

from server import db
from server.main import app
from server.observability import syslog
from tests.test_scanner_auth import initialize


def receive_messages(listener):
    conn, _ = listener.accept()
    with conn:
        conn.settimeout(4)
        bytes_received = b''.join(iter(lambda: conn.recv(4096), b''))
    messages = []
    while bytes_received:
        count, _, rest = bytes_received.partition(b' ')
        size = int(count)
        messages.append(rest[:size])
        bytes_received = rest[size:]
    return messages


def test_syslog_configuration_and_committed_delivery(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    with TestClient(app) as client, socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        listener.settimeout(4)
        listener.listen(2)
        admin, admin_id = initialize(client)
        app.state.log_forwarder.close()
        path = '/api/v1/system/logging'
        assert client.get(path).status_code == 401
        initial = client.get(path, headers=admin).raise_for_status().json()
        assert initial['request_retention_days'] == 0
        assert not initial['syslog']['enabled']
        configuration = {**initial['syslog'], 'enabled': True, 'host': '127.0.0.1',
                         'port': listener.getsockname()[1], 'transport': 'tcp', 'sources': ['audit']}
        assert client.post(path + '/syslog/test', headers=admin, json=configuration).raise_for_status().json() == {'sent': True}
        assert b'omp.syslog.test' in receive_messages(listener)[0]
        data = {'revision': initial['revision'], 'request_retention_days': 30, 'syslog': configuration}
        saved = client.put(path, headers=admin, json=data).raise_for_status().json()
        assert saved['revision'] == 1
        assert client.put(path, headers=admin, json=data).status_code == 409
        with db.connect() as conn:
            rec = db.put(conn, 'example', {'kept_locally': '不转发'}, admin_id, audit_action='review.change')

        forwarder = syslog.Forwarder(tmp_path)
        forwarder.tick()
        [packet] = receive_messages(listener)
        header, body = packet.split(b'\xef\xbb\xbf', 1)
        assert header.startswith(b'<133>1 ') and header.endswith(b' omp - audit - ')
        event = json.loads(body)
        assert event['object_id'] == rec['id'] and event['action'] == 'review.change' and 'body' not in event
        assert '不转发'.encode() not in packet
        assert client.get(path, headers=admin).json()['delivery']['last_success_at']
