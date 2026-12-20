"""Independent, local HTTP telemetry database shared by API workers."""
from collections import defaultdict
from bisect import bisect_left
from contextlib import closing, contextmanager
from ipaddress import IPv6Address, ip_address
import json
from math import ceil
from pathlib import Path
import sqlite3
import threading
import time

from . import activity_store

DEFAULT_RETENTION_DAYS = 30
BUCKET_SECONDS = {1: 60, 24: 1800, 168: 10800, 720: 43200}
LATENCY_BOUNDS = (1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 30000, 60000)
MONITORING_ROUTES = {'/api/v1/health', '/api/v1/system/build', '/api/v1/telemetry/page-view',
                     '/api/v1/auth/activity', '/api/v1/auth/session'}
DOWNLOAD_ROUTES = (
    '/api/v1/scanner/download/{token}',
    '/api/v1/archive-download/{token}',
    '/api/v1/archives/{identifier}/download',
    '/api/v1/system/backups/{identifier}/download',
)
DOWNLOAD_ROUTES_SET = frozenset(DOWNLOAD_ROUTES)
_DOWNLOAD_SQL = ','.join('?' for _ in DOWNLOAD_ROUTES)
_DOWNLOAD_NAMED_PARAMS = {f'dl{idx}': route for idx, route in enumerate(DOWNLOAD_ROUTES)}
_DOWNLOAD_NAMED_SQL = ','.join(f':dl{idx}' for idx in range(len(DOWNLOAD_ROUTES)))
EVENT_TEXT = {'actor': 160, 'actor_label': 160, 'actor_kind': 20, 'request_id': 64,
              'user_agent': 400, 'source': 64}


def classify_client(actor_kind: str, user_agent: str) -> str:
    if actor_kind == 'device':
        return 'scanner'
    ua = (user_agent or '').lower()
    if not ua:
        return 'other'
    if 'omp-scanner' in ua:
        return 'scanner'
    if any(token in ua for token in ('python', 'httpx', 'curl/', 'wget/', 'postman', 'insomnia', 'node-fetch', 'undici', 'go-http-client', 'okhttp', 'openai', 'claude', 'axios/')):
        return 'api_tool'
    if any(token in ua for token in ('android', 'iphone', 'ipad', 'ipod', 'harmonyos', 'mobile')):
        return 'mobile_browser'
    if any(token in ua for token in ('windows nt', 'macintosh', 'mac os x', 'x11; linux', 'cros')):
        return 'desktop_browser'
    if 'micromessenger' in ua:
        return 'mobile_browser'
    if any(token in ua for token in ('mozilla/', 'chrome/', 'safari/', 'edg/', 'firefox/')):
        return 'desktop_browser'
    return 'other'


def ip_key(value):
    try:
        ip = ip_address(value)
    except ValueError:
        return None
    if isinstance(ip, IPv6Address):
        ip = ip.ipv4_mapped or ip
    return bytes((ip.version,)) + ip.packed

SCHEMA = """
CREATE TABLE IF NOT EXISTS policy (
    id INTEGER PRIMARY KEY CHECK (id=1), revision INTEGER NOT NULL, body TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS event (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, ip TEXT NOT NULL,
    country TEXT NOT NULL, method TEXT NOT NULL, route TEXT NOT NULL, status INTEGER NOT NULL,
    duration_ms REAL NOT NULL, bytes_out INTEGER NOT NULL, decision TEXT NOT NULL, reason TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS event_time ON event(ts);
CREATE INDEX IF NOT EXISTS event_ws_time ON event(ts,duration_ms,status) WHERE method='WS';
CREATE INDEX IF NOT EXISTS event_ip ON event(ip,id);
CREATE INDEX IF NOT EXISTS event_decision ON event(decision,id);
CREATE TABLE IF NOT EXISTS minute (
    ts INTEGER PRIMARY KEY, requests INTEGER, blocked INTEGER, observed INTEGER,
    errors INTEGER, duration REAL, bytes_out INTEGER
);
CREATE TABLE IF NOT EXISTS source_hour (
    ts INTEGER NOT NULL, ip TEXT NOT NULL, country TEXT NOT NULL,
    requests INTEGER, blocked INTEGER, PRIMARY KEY(ts,ip,country)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS web_collection (
    id INTEGER PRIMARY KEY CHECK (id=1), started REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS web_seen (id TEXT PRIMARY KEY, ts REAL NOT NULL) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS web_seen_time ON web_seen(ts);
CREATE TABLE IF NOT EXISTS web_visitor (id BLOB PRIMARY KEY, ts REAL NOT NULL) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS web_visitor_time ON web_visitor(ts);
CREATE TABLE IF NOT EXISTS web_uv_collection (
    id INTEGER PRIMARY KEY CHECK (id=1), started INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS web_visitor_minute (
    ts INTEGER NOT NULL, visitor BLOB NOT NULL, PRIMARY KEY(ts,visitor)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS web_account (id TEXT PRIMARY KEY, ts REAL NOT NULL) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS web_account_time ON web_account(ts);
CREATE TABLE IF NOT EXISTS web_page (
    ts INTEGER NOT NULL, page TEXT NOT NULL, pv INTEGER NOT NULL, PRIMARY KEY(ts,page)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS web_route (
    ts INTEGER NOT NULL, route TEXT NOT NULL, method TEXT NOT NULL, bin INTEGER NOT NULL,
    requests INTEGER NOT NULL, errors INTEGER NOT NULL, duration REAL NOT NULL, peak REAL NOT NULL,
    PRIMARY KEY(ts,route,method,bin)
) WITHOUT ROWID;
"""


class RevisionConflict(Exception):
    pass


def traffic_buckets(db, start, end, step, offset=0):
    # Minute totals include WebSocket lifetimes and large file downloads in both old and new logs.
    # Keep all access counts and bytes_out, but remove those lifetimes/downloads from latency.
    return db.execute(f"""
        WITH excluded AS (
            SELECT CAST(ts AS INTEGER)/60*60 AS ts, count(*) AS samples, sum(duration_ms) AS elapsed
            FROM event WHERE (method='WS' OR route IN ({_DOWNLOAD_NAMED_SQL})) AND ts>=:start AND ts<:end GROUP BY 1
        )
        SELECT (ts+:offset)/:step*:step-:offset AS bucket,
               sum(requests) AS requests, sum(blocked) AS blocked, sum(observed) AS observed,
               sum(errors) AS server_errors, sum(bytes_out) AS bytes_out,
               sum(duration-coalesce(elapsed,0)) AS http_duration,
               sum(requests-coalesce(samples,0)) AS http_samples
        FROM minute LEFT JOIN excluded USING(ts)
        WHERE ts>=:start AND ts<:end GROUP BY 1
    """, {'start': start, 'end': end, 'step': step, 'offset': offset, **_DOWNLOAD_NAMED_PARAMS})


class AccessStore:
    def __init__(self, root):
        self.path = Path(root) / 'http-guard' / 'traffic.sqlite3'
        self._ready = False
        self._init_lock = threading.Lock()

    @contextmanager
    def connection(self):
        if not self._ready:
            with self._init_lock:
                if not self._ready:
                    self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                    with closing(sqlite3.connect(self.path, timeout=4)) as setup, setup:
                        setup.execute('PRAGMA journal_mode=WAL')
                        setup.executescript(SCHEMA + activity_store.SCHEMA)
                        # API processes can start concurrently against a database from an earlier release.
                        setup.execute('BEGIN IMMEDIATE')
                        columns = {row[1] for row in setup.execute('PRAGMA table_info(event)')}
                        for name in EVENT_TEXT:
                            if name not in columns:
                                setup.execute(f"ALTER TABLE event ADD COLUMN {name} TEXT NOT NULL DEFAULT ''")
                        for name, kind in (('asn', 'INTEGER'), ('ip_key', 'BLOB')):
                            if name not in columns:
                                setup.execute(f'ALTER TABLE event ADD COLUMN {name} {kind}')
                        for name in ('actor', 'actor_label', 'reason', 'request_id'):
                            setup.execute(f"CREATE INDEX IF NOT EXISTS event_{name}_lookup ON event({name},id) WHERE {name}<>''")
                        setup.execute("CREATE INDEX IF NOT EXISTS event_user_time ON event(ts,actor) WHERE actor_kind='user' AND actor<>''")
                        setup.execute('INSERT OR IGNORE INTO policy VALUES (1, 1, ?)',
                                      (json.dumps({'retention_days': DEFAULT_RETENTION_DAYS}),))
                        setup.execute('INSERT OR IGNORE INTO web_collection VALUES (1, ?)', (time.time(),))
                        setup.execute('INSERT OR IGNORE INTO web_uv_collection VALUES (1, ?)', (ceil(time.time() / 60) * 60,))
                    self._ready = True
        with closing(sqlite3.connect(self.path, timeout=4)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute('PRAGMA synchronous=NORMAL')
            yield db

    def settings(self):
        with self.connection() as db:
            row = db.execute('SELECT revision, body FROM policy WHERE id=1').fetchone()
            return {'retention_days': json.loads(row['body']).get('retention_days', DEFAULT_RETENTION_DAYS), 'revision': row['revision']}

    def save_settings(self, settings, revision):
        with self.connection() as db:
            updated = db.execute('UPDATE policy SET body=?, revision=revision+1 WHERE id=1 AND revision=?',
                                 (json.dumps(settings), revision))
            if updated.rowcount != 1:
                raise RevisionConflict()
            return {**settings, 'revision': revision + 1}

    def append(self, events):
        if not events:
            return
        views = [event for event in events if event.get('kind') == 'page_view']
        activity = [event for event in events if event.get('kind') == 'activity']
        events = [event for event in events if event.get('kind') not in ('page_view', 'activity')]
        minutes = defaultdict(lambda: [0, 0, 0, 0, 0.0, 0])
        sources = defaultdict(lambda: [0, 0])
        accounts = {}
        routes = defaultdict(lambda: [0, 0, 0.0, 0.0])
        for event in events:
            for field, limit in EVENT_TEXT.items():
                event[field] = str(event.get(field) or '')[:limit]
            event['ip_key'] = ip_key(event['ip'])
            event['asn'] = event.get('asn')
            ts = int(event['ts'])
            minute = minutes[ts - ts % 60]
            source = sources[(ts - ts % 3600, event['ip'], event['country'])]
            blocked = event['decision'] == 'blocked'
            minute[0] += 1
            minute[1] += blocked
            minute[2] += event['decision'] == 'observed'
            minute[3] += event['status'] >= 500
            minute[4] += event['duration_ms']
            minute[5] += event['bytes_out']
            source[0] += 1
            source[1] += blocked
            if event['actor_kind'] == 'user' and event['actor']:
                accounts[event['actor']] = max(accounts.get(event['actor'], 0), event['ts'])
            route = event['route']
            if (event['method'] != 'WS' and route.startswith(('/api/v1/', '/api/card/v1/'))
                    and route not in MONITORING_ROUTES and route not in DOWNLOAD_ROUTES_SET
                    and not route.startswith('/api/v1/system/access')):
                duration = event['duration_ms']
                key = (ts - ts % 60, route, event['method'], bisect_left(LATENCY_BOUNDS, duration))
                counts = routes[key]
                counts[0] += 1
                counts[1] += event['status'] >= 500
                counts[2] += duration
                counts[3] = max(counts[3], duration)
        with self.connection() as db:
            if activity:
                activity_store.append_activity(db, activity)
            fields = ('ts', 'ip', 'country', 'method', 'route', 'status', 'duration_ms', 'bytes_out',
                      'decision', 'reason', 'asn', 'ip_key', *EVENT_TEXT)
            db.executemany(f"INSERT INTO event({','.join(fields)}) VALUES ({','.join(':'+key for key in fields)})", events)
            db.executemany("""
                INSERT INTO minute VALUES (?,?,?,?,?,?,?) ON CONFLICT(ts) DO UPDATE SET
                requests=requests+excluded.requests, blocked=blocked+excluded.blocked,
                observed=observed+excluded.observed, errors=errors+excluded.errors,
                duration=duration+excluded.duration, bytes_out=bytes_out+excluded.bytes_out
            """, ((ts, *counts) for ts, counts in minutes.items()))
            db.executemany("""
                INSERT INTO source_hour VALUES (?,?,?,?,?) ON CONFLICT(ts,ip,country) DO UPDATE SET
                requests=requests+excluded.requests, blocked=blocked+excluded.blocked
            """, ((*key, *counts) for key, counts in sources.items()))
            db.executemany("""INSERT INTO web_account VALUES (?,?) ON CONFLICT(id)
                              DO UPDATE SET ts=max(ts,excluded.ts)""", accounts.items())
            db.executemany("""INSERT INTO web_route VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(ts,route,method,bin)
                DO UPDATE SET requests=requests+excluded.requests, errors=errors+excluded.errors,
                duration=duration+excluded.duration, peak=max(peak,excluded.peak)""",
                ((*key, *counts) for key, counts in routes.items()))
            for view in views:
                ts = view['ts']
                inserted = db.execute('INSERT OR IGNORE INTO web_seen VALUES (?,?)', (view['id'], ts))
                if inserted.rowcount:
                    db.execute('INSERT OR IGNORE INTO web_visitor_minute VALUES (?,?)', (int(ts) // 60 * 60, view['visitor']))
                    db.execute("""INSERT INTO web_visitor VALUES (?,?) ON CONFLICT(id)
                               DO UPDATE SET ts=max(ts,excluded.ts)""", (view['visitor'], ts))
                    db.execute("""INSERT INTO web_page VALUES (?,?,1) ON CONFLICT(ts,page)
                               DO UPDATE SET pv=pv+1""", (int(ts) // 60 * 60, view['page']))

    def purge(self, retention_days, archive=None):
        cutoff = int(time.time()) - retention_days * 86400
        # Release the write lock between batches so a retention change can run alongside ingestion.
        tables = (('event', 'id', 1), ('minute', 'ts', 60), ('source_hour', '(ts,ip,country)', 3600),
                  ('web_seen', 'id', 1), ('web_visitor', 'id', 1), ('web_account', 'id', 1),
                  ('web_presence', '(actor,session,tab)', 1), ('web_visit', 'id', 1),
                  ('web_visitor_minute', '(ts,visitor)', 60),
                  ('web_page', '(ts,page)', 60), ('web_route', '(ts,route,method,bin)', 60))
        with self.connection() as db:
            if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='policy_change'").fetchone():
                tables += (('policy_change', 'rowid', 1),)
        for table, keys, width in tables:
            limit = cutoff - cutoff % width
            select_keys = keys.strip('()')
            while True:
                if archive:
                    with self.connection() as db:
                        rows = db.execute(f'SELECT * FROM {table} WHERE ts<? LIMIT 2000', (limit,)).fetchall()
                    if not rows:
                        break
                    archive(table, rows)
                    fields = rows[0].keys()
                    predicates = ' AND '.join(f'"{field}" IS ?' for field in fields)
                    with self.connection() as db:
                        db.executemany(f'DELETE FROM {table} WHERE {predicates}',
                                       [tuple(row) for row in rows])
                    if len(rows) < 2000:
                        break
                    continue
                with self.connection() as db:
                    removed = db.execute(f'DELETE FROM {table} WHERE {keys} IN '
                                         f'(SELECT {select_keys} FROM {table} WHERE ts<? LIMIT 2000)', (limit,))
                if removed.rowcount < 2000:
                    break

    def analytics(self, hours):
        now = int(time.time())
        with self.connection() as db:
            db.execute('BEGIN')
            retention = json.loads(db.execute('SELECT body FROM policy WHERE id=1').fetchone()[0])['retention_days'] * 24
            hours = min(hours or retention, retention)
            start = now - now % 60 - hours * 3600 + 60
            width = BUCKET_SECONDS.get(hours) or max(3600, ((hours + 59) // 60) * 3600)
            since = db.execute('SELECT started FROM web_collection WHERE id=1').fetchone()[0]
            uv = db.execute('SELECT count(*) FROM web_visitor WHERE ts>=?', (start,)).fetchone()[0]
            accounts = db.execute('SELECT count(*) FROM web_account WHERE ts>=?', (start,)).fetchone()[0]
            series = dict(db.execute('SELECT ts/?*?,sum(pv) FROM web_page WHERE ts>=? GROUP BY 1',
                                     (width, width, start)))
            pages = db.execute('SELECT page,sum(pv) pv FROM web_page WHERE ts>=? GROUP BY page ORDER BY pv DESC,page',
                               (start,)).fetchall()
            bins = db.execute("""SELECT route,method,bin,sum(requests) n,sum(errors) errors,
                sum(duration) duration,max(peak) peak FROM web_route WHERE ts>=? AND method<>'WS'
                GROUP BY route,method,bin ORDER BY route,method,bin""", (start,))
            routes = {}
            for row in bins:
                if row['route'] in DOWNLOAD_ROUTES_SET:
                    continue
                key = (row['route'], row['method'])
                data = routes.setdefault(key, {'route': key[0], 'method': key[1], 'requests': 0, 'errors': 0,
                                               'duration': 0.0, 'max_ms': 0.0, 'bins': []})
                data['requests'] += row['n']
                data['errors'] += row['errors']
                data['duration'] += row['duration']
                data['max_ms'] = max(data['max_ms'], row['peak'])
                data['bins'].append((row['n'], row['peak']))

            account_rows = db.execute(f"""
                SELECT actor, max(actor_label) AS actor_label, actor_kind,
                       count(*) AS requests,
                       sum(CASE WHEN status>=400 AND status<500 THEN 1 ELSE 0 END) AS errors_4xx,
                       sum(CASE WHEN status>=500 THEN 1 ELSE 0 END) AS errors_5xx,
                       count(DISTINCT CASE WHEN ip<>'' THEN ip END) AS unique_ips,
                       avg(CASE WHEN method<>'WS' AND route NOT IN ({_DOWNLOAD_SQL}) THEN duration_ms END) AS avg_ms,
                       sum(bytes_out) AS bytes_out,
                       max(ts) AS last_seen
                FROM event
                WHERE ts>=? AND actor<>'' AND actor_kind IN ('user','device')
                GROUP BY actor, actor_kind
                ORDER BY requests DESC, last_seen DESC
            """, (*DOWNLOAD_ROUTES, start)).fetchall()

            kind_rows = db.execute("""
                SELECT CASE WHEN actor_kind IN ('user','device') THEN actor_kind ELSE 'anonymous' END AS kind,
                       count(*) AS requests,
                       count(DISTINCT CASE WHEN actor_kind IN ('user','device') AND actor<>'' THEN actor ELSE ip END) AS entities,
                       sum(CASE WHEN status>=400 THEN 1 ELSE 0 END) AS errors,
                       sum(bytes_out) AS bytes_out
                FROM event
                WHERE ts>=?
                GROUP BY 1
            """, (start,)).fetchall()

            status_rows = db.execute("""
                SELECT status, count(*) AS requests
                FROM event WHERE ts>=?
                GROUP BY status ORDER BY requests DESC, status
            """, (start,)).fetchall()

            method_rows = db.execute("""
                SELECT method, count(*) AS requests
                FROM event WHERE ts>=?
                GROUP BY method ORDER BY requests DESC, method
            """, (start,)).fetchall()

            websocket = db.execute("""
                SELECT count(*) AS connections, coalesce(round(avg(duration_ms),2),0) AS avg_ms,
                       coalesce(max(duration_ms),0) AS max_ms
                FROM event WHERE method='WS' AND status=101 AND ts>=?
            """, (start,)).fetchone()

            ua_rows = db.execute("""
                SELECT actor_kind, user_agent, count(*) AS requests
                FROM event WHERE ts>=?
                GROUP BY actor_kind, user_agent
            """, (start,)).fetchall()

            error_route_rows = db.execute("""
                SELECT method, route,
                       sum(CASE WHEN status>=400 AND status<500 THEN 1 ELSE 0 END) AS errors_4xx,
                       sum(CASE WHEN status>=500 THEN 1 ELSE 0 END) AS errors_5xx,
                       count(*) AS total
                FROM event
                WHERE ts>=? AND status>=400 AND method<>'WS'
                GROUP BY method, route
                ORDER BY total DESC, errors_5xx DESC, route
                LIMIT 15
            """, (start,)).fetchall()

        for entry in routes.values():
            entry['avg_ms'] = round(entry.pop('duration') / entry['requests'], 2)
            rank = (entry['requests'] * 95 + 99) // 100
            for count, peak in entry.pop('bins'):
                rank -= count
                if rank <= 0:
                    entry['p95_ms'] = round(peak, 2)
                    break

        status_groups = {'2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0}
        for row in status_rows:
            code = row['status']
            if 200 <= code < 300:
                status_groups['2xx'] += row['requests']
            elif 300 <= code < 400:
                status_groups['3xx'] += row['requests']
            elif 400 <= code < 500:
                status_groups['4xx'] += row['requests']
            elif code >= 500:
                status_groups['5xx'] += row['requests']

        client_counts = defaultdict(int)
        for row in ua_rows:
            client_counts[classify_client(row['actor_kind'], row['user_agent'])] += row['requests']

        actor_kinds = {
            row['kind']: {
                'kind': row['kind'], 'requests': row['requests'], 'entities': row['entities'],
                'errors': row['errors'], 'bytes_out': row['bytes_out'] or 0,
            }
            for row in kind_rows
        }
        accounts_list = [
            {
                'actor': row['actor'],
                'actor_label': row['actor_label'] or row['actor'],
                'actor_kind': row['actor_kind'],
                'requests': row['requests'],
                'errors_4xx': row['errors_4xx'] or 0,
                'errors_5xx': row['errors_5xx'] or 0,
                'unique_ips': row['unique_ips'] or 0,
                'avg_ms': round(row['avg_ms'] or 0, 2),
                'bytes_out': row['bytes_out'] or 0,
                'last_seen': row['last_seen'],
            }
            for row in account_rows
        ]
        clients = [
            {'client': key, 'requests': count}
            for key, count in sorted(client_counts.items(), key=lambda item: (-item[1], item[0]))
            if count > 0
        ]
        return {'pv': sum(series.values()), 'uv': uv, 'active_accounts': accounts, 'since': since,
                'series': [{'ts': ts, 'pv': series.get(ts, 0)} for ts in range(start - start % width, now + 1, width)],
                'pages': [dict(page) for page in pages],
                'routes': sorted(routes.values(), key=lambda item: (-item['requests'], item['route'], item['method'])),
                'accounts': accounts_list,
                'actor_kinds': actor_kinds,
                'status_groups': status_groups,
                'statuses': [{'status': row['status'], 'requests': row['requests']} for row in status_rows[:15]],
                'methods': [{'method': row['method'], 'requests': row['requests']} for row in method_rows],
                'websocket': dict(websocket),
                'clients': clients,
                'error_routes': [dict(row) for row in error_route_rows]}

    def events(self, hours, ip, decision, before, limit, actor='', reason='', status_group=0, start=None, end=None,
               filters=None, network=None):
        clauses = ['ts>=?']
        args = []
        if end is not None:
            clauses.append('ts<?')
            args.append(end)
        for condition, value in (('ip=?', ip), ('decision=?', decision), ('id<?', before),
                                 ("reason<>'' AND reason=?", reason)):
            if value is not None and value != '':
                clauses.append(condition)
                args.append(value)
        if actor:
            clauses.append("((actor<>'' AND actor=?) OR (actor_label<>'' AND actor_label=?))")
            args.extend((actor, actor))
        if status_group:
            clauses.append('status>=? AND status<?')
            args.extend((status_group * 100, (status_group + 1) * 100))
        filters = filters or {}
        actor_kind = filters.get('actor_kind')
        if actor_kind == 'anonymous':
            clauses.append("actor_kind=''")
        elif actor_kind in ('user', 'device'):
            clauses.append('actor_kind=?')
            args.append(actor_kind)
        for field in ('country', 'asn', 'method', 'status', 'source'):
            if (value := filters.get(field)) not in (None, ''):
                clauses.append(f'{field}=?')
                args.append(value)
        if request_id := filters.get('request_id'):
            clauses.append("request_id<>'' AND request_id=?")
            args.append(request_id)
        for field in ('route', 'user_agent'):
            if value := filters.get(field):
                clauses.append(f'instr(lower({field}), lower(?))>0')
                args.append(value)
        if network:
            clauses.append('coalesce(ip_key, guard_ip_key(ip)) BETWEEN ? AND ?')
            args.extend((ip_key(network.network_address), ip_key(network.broadcast_address)))
        with self.connection() as db:
            if network:
                db.create_function('guard_ip_key', 1, ip_key, deterministic=True)
            retention = json.loads(db.execute('SELECT body FROM policy WHERE id=1').fetchone()[0])['retention_days'] * 24
            now = time.time()
            start = (now - min(hours or retention, retention) * 3600 if start is None
                     else max(start, now - retention * 3600))
            rows = db.execute('SELECT * FROM event WHERE ' + ' AND '.join(clauses)
                              + ' ORDER BY id DESC LIMIT ?', [start, *args, limit + 1]).fetchall()
        columns = ('id', 'ts', 'ip', 'country', 'asn', 'method', 'route', 'status', 'duration_ms', 'bytes_out',
                   'actor', 'actor_label', 'actor_kind', 'request_id', 'user_agent', 'source')
        items = [{key: row[key] for key in columns} for row in rows[:limit]]
        return {'items': items, 'next_before': items[-1]['id'] if len(rows) > limit else None}

    def overview(self, hours):
        now = int(time.time())
        # Use whole minutes so counters and source counts share the same window.
        with self.connection() as db:
            db.execute('BEGIN')
            retention = json.loads(db.execute('SELECT body FROM policy WHERE id=1').fetchone()[0])['retention_days'] * 24
            hours = min(hours or retention, retention)
            start = now - now % 60 - hours * 3600 + 60
            width = BUCKET_SECONDS.get(hours) or max(3600, ((hours + 59) // 60) * 3600)
            rows = traffic_buckets(db, start, now - now % 60 + 60, width).fetchall()
            # Only the leading partial hour needs to touch request details. All other hours
            # (including the current one) already have per-source counts in the same transaction.
            next_hour = ((start + 3599) // 3600) * 3600
            db.execute("""
                CREATE TEMP TABLE sources AS
                SELECT ip,country,sum(n) AS requests,sum(b) AS blocked FROM (
                    SELECT ip,country,count(*) AS n,sum(decision='blocked') AS b
                    FROM event WHERE ts>=? AND ts<? GROUP BY ip,country
                    UNION ALL
                    SELECT ip,country,requests,blocked FROM source_hour WHERE ts>=?
                ) GROUP BY ip,country
            """, (start, next_hour, next_hour))
            unique_ips = db.execute("SELECT count(DISTINCT ip) FROM sources WHERE ip<>''").fetchone()[0]
            top = db.execute("""
                SELECT ip,max(country) AS country,sum(requests) AS requests,sum(blocked) AS blocked
                FROM sources WHERE ip<>'' GROUP BY ip ORDER BY requests DESC,ip LIMIT 10
            """).fetchall()
            countries = db.execute("""
                SELECT country,sum(requests) AS requests FROM sources
                GROUP BY country ORDER BY requests DESC,country LIMIT 10
            """).fetchall()
        values = {row['bucket']: row for row in rows}
        series = []
        for ts in range(start - start % width, now + 1, width):
            row = values.get(ts)
            series.append({'ts': ts, **{k: row[k] if row else 0 for k in ('requests', 'blocked', 'observed')}})
        requests = sum(row['requests'] for row in rows)
        samples = sum(row['http_samples'] for row in rows)
        return {
            'requests': requests, 'unique_ips': unique_ips, 'blocked': sum(row['blocked'] for row in rows),
            'observed': sum(row['observed'] for row in rows), 'server_errors': sum(row['server_errors'] for row in rows),
            'avg_ms': round(sum(row['http_duration'] for row in rows) / samples, 2) if samples else 0,
            'bytes_out': sum(row['bytes_out'] for row in rows), 'series': series,
            'top_ips': [dict(row) for row in top], 'countries': [dict(row) for row in countries],
        }
