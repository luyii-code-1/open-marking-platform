"""Versioned local TLS fingerprint rules and the SSLBL JA3 risk feed."""
import csv
from datetime import datetime, timezone
import io
from pathlib import Path
import re
import sqlite3
import threading
import time
from urllib.request import Request, urlopen
from uuid import uuid4

from .http_geoip import update_lock


FINGERPRINTS = {'ja3': re.compile('[0-9a-f]{32}'),
                'ja4': re.compile('[tqd][0-9a-z]{2}[di][0-9]{4}[0-9a-z]{2}_[0-9a-f]{12}_[0-9a-f]{12}')}
FEED_SOURCE = 'abuse.ch SSLBL'
FEED_URL = 'https://sslbl.abuse.ch/blacklist/ja3_fingerprints.csv'
MAX_LOCAL_RULES = 5000
ACTION_RANK = {'observe': 0, 'challenge': 1, 'block': 2}
CONFIDENCE_RANK = {'low': 0, 'medium': 1, 'high': 2}
RULES_SCHEMA = """
CREATE TABLE IF NOT EXISTS fingerprint_revision (
    id INTEGER PRIMARY KEY CHECK (id=1), revision INTEGER NOT NULL
);
INSERT OR IGNORE INTO fingerprint_revision VALUES (1, 0);
CREATE TABLE IF NOT EXISTS fingerprint_rule (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, value TEXT NOT NULL, provider TEXT NOT NULL,
    action TEXT NOT NULL, confidence TEXT NOT NULL, source TEXT NOT NULL, reason TEXT NOT NULL,
    expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revision INTEGER NOT NULL,
    actor TEXT NOT NULL, last_seen INTEGER,
    UNIQUE(kind,value,provider)
);
CREATE TABLE IF NOT EXISTS fingerprint_feed (
    id INTEGER PRIMARY KEY CHECK (id=1), fetched_at INTEGER NOT NULL,
    last_seen INTEGER NOT NULL, entries INTEGER NOT NULL
);
"""
INSERT_RULE = """
    INSERT INTO fingerprint_rule
    (id,kind,value,provider,action,confidence,source,reason,expires_at,updated_at,revision,actor,last_seen)
    VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?)
"""


class StaleFingerprintRule(Exception):
    pass


def fingerprint_value(kind, value):
    value = value.strip().lower()
    if not FINGERPRINTS[kind].fullmatch(value):
        raise ValueError('请输入完整的 ' + kind.upper() + ' 指纹')
    return value


def _sslbl_download():
    with urlopen(Request(FEED_URL, headers={'User-Agent': 'OpenMarkingPlatform/HTTPGuard'}),
                 timeout=10) as response:
        data = response.read(262145)
    if len(data) > 262144:
        raise ValueError('SSLBL 文件超过下载限制')
    entries = {}
    for row in csv.reader(io.StringIO(data.decode('utf-8-sig'))):
        if not row or row[0].lstrip().startswith('#'):
            continue
        if len(row) != 4 or len(entries) >= MAX_LOCAL_RULES:
            raise ValueError('SSLBL 文件格式无效')
        value = fingerprint_value('ja3', row[0])
        seen = int(datetime.fromisoformat(row[2]).replace(tzinfo=timezone.utc).timestamp())
        reason = row[3].strip()[:200]
        if value not in entries or entries[value][0] < seen:
            entries[value] = (seen, reason)
    if not entries:
        raise ValueError('SSLBL 文件未包含有效指纹')
    return entries


class FingerprintIntelligence:
    def __init__(self, connection, directory):
        self.connection = connection
        self._feed_lock = Path(directory) / 'sslbl.lock'
        self._cache = {}
        self._revision = -1
        self._refresh_lock = threading.Lock()

    def refresh(self):
        with self._refresh_lock, self.connection() as db:
            db.execute('BEGIN')
            revision = db.execute('SELECT revision FROM fingerprint_revision WHERE id=1').fetchone()[0]
            if revision == self._revision:
                return
            cache = {}
            for row in db.execute('SELECT * FROM fingerprint_rule WHERE expires_at>?', (time.time(),)):
                cache.setdefault((row['kind'], row['value']), []).append(dict(row))
            self._cache = cache
            self._revision = revision

    def match(self, ja3, ja4):
        now = time.time()
        cache = self._cache
        matches = [rule for key in (('ja4', ja4), ('ja3', ja3)) for rule in cache.get(key, ())
                   if rule['expires_at'] > now]
        return max(matches, key=lambda row: (ACTION_RANK[row['action']], CONFIDENCE_RANK[row['confidence']],
                                            row['provider'] == 'local'), default=None)

    def listing(self, provider, before, limit):
        with self.connection() as db:
            feed = db.execute('SELECT fetched_at,last_seen,entries FROM fingerprint_feed WHERE id=1').fetchone()
            rows = db.execute(
                'SELECT * FROM fingerprint_rule WHERE provider=? AND id<? ORDER BY id DESC LIMIT ?',
                (provider, before or 'z', limit + 1),
            ).fetchall()
        items = [dict(row) for row in rows[:limit]]
        return {'items': items, 'next_before': items[-1]['id'] if len(rows) > limit else None,
                'feed': dict(feed) if feed else None}

    def save_local(self, rules, actor, current=None):
        now = int(time.time())
        with self.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            if current:
                identifier, revision = current
                rule = rules[0]
                conflict = db.execute(
                    "SELECT id FROM fingerprint_rule WHERE provider='local' AND kind=? AND value=? AND id<>?",
                    (rule['kind'], rule['value'], identifier),
                ).fetchone()
                if conflict:
                    raise ValueError('已有此指纹规则')
                updated = db.execute("""
                    UPDATE fingerprint_rule SET kind=?,value=?,action=?,confidence=?,source=?,reason=?,
                        expires_at=?,updated_at=?,actor=?,revision=revision+1
                    WHERE id=? AND provider='local' AND revision=?
                """, (rule['kind'], rule['value'], rule['action'], rule['confidence'], rule['source'], rule['reason'],
                      now + rule['ttl_hours'] * 3600, now, actor, identifier, revision))
                if updated.rowcount != 1:
                    raise StaleFingerprintRule()
            else:
                db.execute("DELETE FROM fingerprint_rule WHERE provider='local' AND expires_at<?", (now - 60 * 86400,))
                size = db.execute("SELECT count(*) FROM fingerprint_rule WHERE provider='local'").fetchone()[0]
                if size + len(rules) > MAX_LOCAL_RULES:
                    raise ValueError('指纹规则已达 5000 条，请清理后再添加')
                try:
                    db.executemany(INSERT_RULE, (
                        (uuid4().hex, rule['kind'], rule['value'], 'local', rule['action'], rule['confidence'],
                         rule['source'], rule['reason'], now + rule['ttl_hours'] * 3600, now, actor, None)
                        for rule in rules
                    ))
                except sqlite3.IntegrityError as error:
                    raise ValueError('导入含有重复指纹或已有规则') from error
            db.execute('UPDATE fingerprint_revision SET revision=revision+1 WHERE id=1')
        self.refresh()
        return {'saved': len(rules)}

    def delete_local(self, identifier, revision):
        with self.connection() as db:
            deleted = db.execute(
                "DELETE FROM fingerprint_rule WHERE id=? AND provider='local' AND revision=?",
                (identifier, revision),
            )
            if deleted.rowcount != 1:
                raise StaleFingerprintRule()
            db.execute('UPDATE fingerprint_revision SET revision=revision+1 WHERE id=1')
        self.refresh()
        return {'removed': True}

    def refresh_feed(self, actor):
        # Only one application worker can fetch at a time. Keep prior data until
        # the replacement is parsed and committed successfully.
        self._feed_lock.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with update_lock(self._feed_lock):
            with self.connection() as db:
                previous = db.execute('SELECT fetched_at,last_seen,entries FROM fingerprint_feed WHERE id=1').fetchone()
            if previous and previous['fetched_at'] > time.time() - 600:
                return dict(previous)
            entries = _sslbl_download()
            now = int(time.time())
            latest = max(seen for seen, _ in entries.values())
            with self.connection() as db:
                db.execute("DELETE FROM fingerprint_rule WHERE provider='sslbl'")
                db.executemany(INSERT_RULE, (
                    ('sslbl-' + value, 'ja3', value, 'sslbl', 'challenge', 'low', FEED_SOURCE,
                     reason, now + 7 * 86400, now, actor, seen)
                    for value, (seen, reason) in entries.items()
                ))
                db.execute('INSERT OR REPLACE INTO fingerprint_feed VALUES (1,?,?,?)', (now, latest, len(entries)))
                db.execute('UPDATE fingerprint_revision SET revision=revision+1 WHERE id=1')
            self.refresh()
        return {'fetched_at': now, 'last_seen': latest, 'entries': len(entries)}
