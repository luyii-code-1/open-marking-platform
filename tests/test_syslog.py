import json
import socket
import ssl
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from ipaddress import ip_address

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID
from fastapi.testclient import TestClient

from server import db
from server.main import app
from server.observability import syslog
from server.observability.log_settings import SyslogConfig
from tests.test_scanner_auth import initialize


def test_expiry_accounts_for_only_unsent_eligible_requests(tmp_path, monkeypatch):
    from server.observability import log_settings
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    db.initialize()
    config = log_settings.LogSettings(revision=1, request_retention_days=1,
        syslog={'host': '127.0.0.1', 'enabled': True, 'sources': ['requests'], 'minimum_level': 'error'})
    forwarder = syslog.Forwarder(tmp_path)
    with db.connect() as conn:
        def insert(key, code, date):
            conn.execute("""INSERT INTO request_log(id,method,route,status,duration_ms,created)
                VALUES(?, 'GET', '/example', ?, 10, ?)""", (key, code, date))
        insert('prior', 503, '2020-01-01T00:00:00+00:00')
        db.put(conn, log_settings.SETTINGS_KIND, {'id': log_settings.SETTINGS_ID, **config.model_dump(mode='json')})
        syslog.settings_changed(conn, log_settings.LogSettings(), config)
        insert('filtered', 200, '2020-01-02T00:00:00+00:00')
        insert('expired', 500, '2020-01-03T00:00:00+00:00')
        insert('live', 501, syslog.now())
    def offline(*args):
        raise OSError('offline')
    monkeypatch.setattr(syslog, 'send', offline)
    forwarder.tick()
    delivered = []
    monkeypatch.setattr(syslog, 'send', lambda _, batch: delivered.extend(batch))
    forwarder.next_purge = 0
    forwarder.tick()
    assert len(delivered) == 1 and b'live' in delivered[0]
    with db.connect() as conn:
        state = log_settings.delivery_state(conn)
        gap = state['expired_unsent']
        assert gap['count'] == 1
        assert gap['first'] == gap['last'] == '2020-01-03T00:00:00+00:00'
        assert not state['last_error']
        rows = conn.execute("SELECT body FROM audit WHERE action='logging.requests_expired_unsent'").fetchall()
        assert [json.loads(row[0]) for row in rows] == [gap]
        assert conn.execute('SELECT count(*) FROM request_log').fetchone()[0] == 1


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


def test_tls_sends_complete_frame_and_verifies_receiver(tmp_path):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, '127.0.0.1')])
    now = datetime.now(timezone.utc)
    certificate = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
        .serial_number(x509.random_serial_number()).not_valid_before(now - timedelta(minutes=1))
        .not_valid_after(now + timedelta(minutes=5))
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ip_address('127.0.0.1'))]), critical=False)
        .sign(key, hashes.SHA256()))
    cert_path = tmp_path / 'cert.pem'
    key_path = tmp_path / 'key.pem'
    cert_pem = certificate.public_bytes(serialization.Encoding.PEM)
    cert_path.write_bytes(cert_pem)
    key_path.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert_path, key_path)

    with socket.socket() as listener, ThreadPoolExecutor(max_workers=1) as executor:
        listener.bind(('127.0.0.1', 0))
        listener.settimeout(5)
        listener.listen(1)
        config = SyslogConfig(host='127.0.0.1', port=listener.getsockname()[1], ca_pem=cert_pem.decode())
        payload = syslog.message(config, 'probe', 5, {'created': syslog.now(), 'event': '测试'})

        def receive():
            accepted, _ = listener.accept()
            accepted.settimeout(5)
            with context.wrap_socket(accepted, server_side=True) as secured:
                data = b''.join(iter(lambda: secured.recv(4096), b''))
                secured.unwrap().close()
                return data

        received = executor.submit(receive)
        syslog.send(config, [payload])
        assert received.result(timeout=6) == str(len(payload)).encode() + b' ' + payload
