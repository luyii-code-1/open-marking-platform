from datetime import datetime, timedelta, timezone
import json
import logging
import socket
import ssl
import threading
import time

from ..db import add_audit, connect
from . import log_settings as settings


log = logging.getLogger(__name__)
DELIVERY_LOCK = 1330466820
CHUNK_SIZE = 250
SOURCES = {
    'audit': ('audit', 'rowid', 'id,actor,action,object_id,created'),
    'requests': ('request_log', 'seq', 'id,actor,method,route,object_id,status,duration_ms,created'),
}


def now():
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds')


def message(config, source, severity, event):
    try:
        created = datetime.fromisoformat(event['created'])
    except (TypeError, ValueError):
        created = datetime.now(timezone.utc)
    if created.tzinfo is None:
        created = created.replace(tzinfo=timezone.utc)
    timestamp = created.astimezone(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
    hostname = ''.join(c for c in socket.gethostname() if 33 <= ord(c) <= 126)[:255] or '-'
    header = f'<{config.facility * 8 + severity}>1 {timestamp} {hostname} omp - {source} - '.encode('ascii')
    return header + b'\xef\xbb\xbf' + json.dumps(event, ensure_ascii=False, separators=(',', ':')).encode('utf-8')


def send(config, messages):
    if not messages:
        return
    with socket.create_connection((config.host, config.port), timeout=4) as raw:
        connection = settings.tls_context(config).wrap_socket(raw, server_hostname=config.host) if config.transport == 'tls' else raw
        try:
            for payload in messages:
                connection.sendall(str(len(payload)).encode('ascii') + b' ' + payload)
        finally:
            if connection is not raw:
                try:
                    connection.settimeout(1)
                    connection.unwrap().close()
                except OSError:
                    # The receiver may close as soon as it has read the complete frame.
                    connection.close()


def error_message(error):
    if isinstance(error, ssl.SSLCertVerificationError):
        return '接收端证书校验失败'
    if isinstance(error, ssl.SSLError):
        return 'TLS 握手失败'
    if isinstance(error, socket.gaierror):
        return '无法解析接收端主机名'
    return '无法连接或写入 Syslog 接收端'


def latest_cursors(db):
    return {source: db.execute(f'SELECT COALESCE(MAX({cursor}),0) FROM {table}').fetchone()[0]
            for source, (table, cursor, _) in SOURCES.items()}


def save_state(db, state):
    from ..cache import mark_db_dirty
    encoded = json.dumps(state, ensure_ascii=False, separators=(',', ':'))
    prev = getattr(db, '_putting_object', False)
    db._putting_object = True
    try:
        db.execute("""INSERT INTO objects(id,kind,body) VALUES (?,?,?)
            ON CONFLICT(id) DO UPDATE SET body=excluded.body WHERE objects.kind=excluded.kind""",
            (settings.STATE_ID, settings.STATE_KIND, encoded))
    finally:
        db._putting_object = prev
    mark_db_dirty(db, settings.STATE_KIND)


def destination(config):
    return config.host, config.port, config.transport, config.ca_pem


def settings_changed(db, old, new):
    state = settings.delivery_state(db)
    cursors = state.get('cursors', {})
    old_sources = old.syslog.sources if old.syslog.enabled and destination(old.syslog) == destination(new.syslog) else set()
    if new.syslog.enabled:
        heads = latest_cursors(db)
        cursors = {source: cursors.get(source, heads[source]) if source in old_sources else heads[source]
                   for source in new.syslog.sources}
    reset = destination(old.syslog) != destination(new.syslog) or old.syslog.enabled != new.syslog.enabled
    save_state(db, {**({} if reset else state), 'id': settings.STATE_ID, 'revision': new.revision, 'cursors': cursors})


def severity(source, row):
    if source == 'audit':
        return 5
    return 3 if row['status'] >= 500 else 4 if row['status'] >= 400 else 6


class Forwarder:
    def __init__(self, root):
        self.root = root
        self.stop = threading.Event()
        self.wake = threading.Event()
        self.next_purge = 0
        self.thread = threading.Thread(target=self.run, daemon=True, name='omp-log-delivery')

    def start(self):
        self.thread.start()

    def close(self):
        self.stop.set()
        self.wake.set()
        self.thread.join(timeout=5)

    def run(self):
        delay = 3
        while not self.stop.is_set():
            try:
                delay = self.tick()
            except Exception:
                log.exception('日志转发后台任务失败')
                delay = 10
            self.wake.wait(delay)
            self.wake.clear()

    def tick(self):
        with connect(self.root) as db, db.service_lock(DELIVERY_LOCK) as owns_delivery:
            if not owns_delivery:
                return 3
            config = settings.read(db)
            delay = self.forward(db, config) if config.syslog.enabled else 5
            if config.request_retention_days and time.monotonic() >= self.next_purge:
                self.purge(db, config.request_retention_days)
            return delay

    def forward(self, db, config):
        state = settings.delivery_state(db)
        if state.get('revision') != config.revision:
            return 3
        cursors = dict(state['cursors'])
        messages = []
        for source in sorted(config.syslog.sources):
            table, cursor, columns = SOURCES[source]
            rows = db.execute(f'SELECT {cursor} AS cursor,{columns} FROM {table} WHERE {cursor}>? ORDER BY {cursor} LIMIT ?',
                              (cursors[source], CHUNK_SIZE)).fetchall()
            for row in rows:
                level = severity(source, row)
                if level <= settings.SEVERITIES[config.syslog.minimum_level]:
                    event = {key: value for key, value in dict(row).items() if key != 'cursor'}
                    messages.append(message(config.syslog, source, level, event))
            if rows:
                cursors[source] = rows[-1]['cursor']
        if cursors == state['cursors']:
            return 3
        try:
            send(config.syslog, messages)
        except OSError as error:
            update = {'last_error': error_message(error), 'last_attempt_at': now()}
            delay = 10
        else:
            update = {'cursors': cursors, 'last_error': None, 'last_attempt_at': now()}
            if messages:
                update['last_success_at'] = now()
            delay = .25 if any(cursors[source] - state['cursors'][source] >= CHUNK_SIZE for source in cursors) else 3
        db.execute('BEGIN IMMEDIATE')
        # A configuration saved during delivery has its own offsets.
        if settings.read(db).revision == config.revision:
            save_state(db, {**state, **update})
        db.commit()
        return delay

    def purge(self, db, days):
        # Re-read both policy and cursor under the write lock. A send or a settings
        # change can finish between tick() reading its configuration and this purge.
        db.execute('BEGIN IMMEDIATE')
        config = settings.read(db)
        if not days or config.request_retention_days != days:
            db.rollback()
            return
        state = settings.delivery_state(db)
        forwarding = config.syslog.enabled and 'requests' in config.syslog.sources
        if forwarding and (state.get('revision') != config.revision or 'requests' not in state.get('cursors', {})):
            db.rollback()
            return
        cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat(timespec='milliseconds')
        deleted = db.execute("""DELETE FROM request_log WHERE seq IN (
            SELECT seq FROM request_log WHERE created<? ORDER BY created,seq LIMIT 1000)
            RETURNING seq, created, status""", (cutoff,)).fetchall()
        gap = None
        if forwarding:
            cursor = state['cursors']['requests']
            limit = settings.SEVERITIES[config.syslog.minimum_level]
            missed = [row['created'] for row in deleted
                      if row['seq'] > cursor and severity('requests', row) <= limit]
            if missed:
                gap = {'count': len(missed), 'first': min(missed), 'last': max(missed), 'at': now()}
                add_audit(db, None, 'logging.requests_expired_unsent', settings.SETTINGS_ID, gap)
                previous = state.get('expired_unsent', {})
                state['expired_unsent'] = {
                    'count': previous.get('count', 0) + gap['count'],
                    'first': min(previous.get('first', gap['first']), gap['first']),
                    'last': max(previous.get('last', gap['last']), gap['last']),
                    'at': gap['at'],
                }
                save_state(db, state)
        db.commit()
        if gap:
            log.warning('访问日志到期时仍有 %d 条未转发，时间范围 %s 至 %s', gap['count'], gap['first'], gap['last'])
        self.next_purge = time.monotonic() + (3 if len(deleted) == 1000 else 3600)
