"""Browser visits and tab presence in the shared access-log database."""
import json
import time


SCHEMA = """
CREATE TABLE IF NOT EXISTS web_visit (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL,
    actor TEXT NOT NULL, session TEXT NOT NULL, tab TEXT NOT NULL, visit TEXT NOT NULL,
    view TEXT NOT NULL, refs TEXT NOT NULL, platform TEXT NOT NULL, pwa INTEGER NOT NULL,
    UNIQUE(actor,session,tab,visit)
);
CREATE INDEX IF NOT EXISTS web_visit_time ON web_visit(ts);
CREATE INDEX IF NOT EXISTS web_visit_actor_time ON web_visit(actor,ts DESC,id DESC);
CREATE TABLE IF NOT EXISTS web_presence (
    actor TEXT NOT NULL, session TEXT NOT NULL, tab TEXT NOT NULL, seq INTEGER NOT NULL,
    visit_id INTEGER NOT NULL, ts REAL NOT NULL, last_action REAL, state TEXT NOT NULL,
    PRIMARY KEY(actor,session,tab)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS web_presence_time ON web_presence(ts);
"""
ACTIVE_SECONDS = 90
OFFLINE_SECONDS = 120
_PRIORITY = {'active': 3, 'idle': 2, 'background': 1, 'offline': 0}


def append_activity(db, events):
    # Multiple API workers can flush their queues in a different order. Preserve
    # the first observed visit time, but only advance a tab's state by sequence.
    for event in events:
        values = {**event, 'refs': json.dumps(event['refs'], separators=(',', ':'))}
        db.execute("""
            INSERT INTO web_visit(ts,actor,session,tab,visit,view,refs,platform,pwa)
            SELECT :ts,:actor,:session,:tab,:visit,:view,:refs,:platform,:pwa
            WHERE NOT EXISTS (
                SELECT 1 FROM web_presence WHERE actor=:actor AND session=:session AND tab=:tab
                AND seq>=:seq AND ts<=:ts
            )
            ON CONFLICT(actor,session,tab,visit) DO UPDATE SET ts=excluded.ts
            WHERE excluded.ts<web_visit.ts
        """, values)
        db.execute("""
            INSERT INTO web_presence(actor,session,tab,seq,visit_id,ts,last_action,state)
            SELECT :actor,:session,:tab,:seq,id,:ts,:last_action,:state
            FROM web_visit WHERE actor=:actor AND session=:session AND tab=:tab AND visit=:visit
            ON CONFLICT(actor,session,tab) DO UPDATE SET
                seq=excluded.seq, visit_id=excluded.visit_id, ts=excluded.ts,
                last_action=excluded.last_action, state=excluded.state
            WHERE excluded.seq>web_presence.seq
        """, values)


def _visit(row):
    return {'id': row['id'], 'actor': row['actor'], 'ts': row['ts'], 'view': row['view'],
            'refs': json.loads(row['refs']), 'platform': row['platform'], 'pwa': bool(row['pwa'])}


def _status(row, now, valid_sessions):
    if row['state'] == 'closed' or row['last_seen'] < now - OFFLINE_SECONDS:
        return 'offline'
    if valid_sessions is not None and (row['actor'], row['session']) not in valid_sessions:
        return 'offline'
    if row['state'] == 'hidden':
        return 'background'
    if row['last_action'] is not None and row['last_action'] >= now - ACTIVE_SECONDS:
        return 'active'
    return 'idle'


def latest(store, since, valid_sessions=None):
    now = time.time()
    threshold = max(since, now - OFFLINE_SECONDS)
    selected = {}
    with store.connection() as db:
        # Keep the account's last interaction even when the foreground tab is new.
        # Only join recent tabs and the last seen tab of an offline account to visits.
        rows = db.execute("""
            WITH candidates AS (
                SELECT visit_id,session,ts,last_action,state,
                       max(last_action) OVER (PARTITION BY actor) AS account_action,
                       row_number() OVER (PARTITION BY actor ORDER BY ts DESC,visit_id DESC) AS recent
                FROM web_presence WHERE ts>=?
            )
            SELECT v.id,v.actor,v.ts,v.view,v.refs,v.platform,v.pwa,
                   c.session,c.ts AS last_seen,c.last_action,c.state,c.account_action
            FROM candidates c JOIN web_visit v ON v.id=c.visit_id
            WHERE c.recent=1 OR c.ts>=?
        """, (since, threshold))
        for row in rows:
            status = _status(row, now, valid_sessions)
            # A background heartbeat must not replace the user's active page.
            priority = (_PRIORITY[status], (row['last_action'] or 0) if status == 'active' else 0,
                        row['last_seen'], row['id'])
            previous = selected.get(row['actor'])
            if previous is None or priority > previous[0]:
                selected[row['actor']] = (priority, row, status)
    return [{**_visit(row), 'last_seen': row['last_seen'], 'last_action': row['account_action'], 'status': status}
            for _, row, status in selected.values()]


def history(store, actor, since, before, limit):
    # The cursor identifies a timestamp and tie-breaker. Commit order across
    # workers may differ from the time at which the page was first reported.
    cursor = ''
    args = [actor, since]
    if before is not None:
        cursor = 'AND (ts,id)<(SELECT ts,id FROM web_visit WHERE actor=? AND id=?)'
        args.extend((actor, before))
    with store.connection() as db:
        rows = db.execute(f"""
            SELECT id,actor,ts,view,refs,platform,pwa FROM web_visit
            WHERE actor=? AND ts>=? {cursor}
            ORDER BY ts DESC,id DESC LIMIT ?
        """, [*args, limit])
        return [_visit(row) for row in rows]


def visit_counts(store, since):
    with store.connection() as db:
        return {row['actor']: row['visits'] for row in db.execute("""
            SELECT actor, COUNT(*) AS visits FROM web_visit WHERE ts>=? GROUP BY actor
        """, (since,))}


def history_count(store, actor, since):
    with store.connection() as db:
        return db.execute('SELECT COUNT(*) FROM web_visit WHERE actor=? AND ts>=?', (actor, since)).fetchone()[0]
