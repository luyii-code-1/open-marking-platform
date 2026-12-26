"""Install and migrate the native PostgreSQL schema idempotently."""
from pathlib import Path


VERSION = 'postgres-v1'
DROP_IDENTIFIERS_VERSION = 'drop-identifiers-v1'
SCANNER_DIAGNOSTICS_VERSION = 'scanner-diagnostics-v1'
PERF_INDEXES_VERSION = 'perf-indexes-v1'
LOG_RETENTION_VERSION = 'log-retention-v1'
LOGIN_ATTEMPTS_VERSION = 'login-attempts-v1'
SPLIT_SCORING_VERSION = 'split-scoring-v1'
USER_LAST_REQUEST_VERSION = 'user-last-request-v1'
LOG_DETAIL_UA_VERSION = 'log-detail-ua-v1'
BUSINESS_AUDIT_VERSION = 'business-audit-history-v1'
REVIEW_CHAT_VERSION = 'review-chat-v1'
INITIAL_MIGRATIONS = frozenset({
    VERSION,
    'identifiers-v1',
    DROP_IDENTIFIERS_VERSION,
    SCANNER_DIAGNOSTICS_VERSION,
    PERF_INDEXES_VERSION,
    LOG_RETENTION_VERSION,
    LOGIN_ATTEMPTS_VERSION,
    SPLIT_SCORING_VERSION,
    USER_LAST_REQUEST_VERSION,
    LOG_DETAIL_UA_VERSION,
    BUSINESS_AUDIT_VERSION,
    REVIEW_CHAT_VERSION,
})
SCHEMA = Path(__file__).with_suffix('.sql')


def installed(connection):
    table = connection.execute("""
        SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=current_schema() AND c.relname='schema_migrations' AND c.relkind='r'
    """).fetchone()
    if not table:
        return False
    return connection.execute('SELECT 1 FROM schema_migrations WHERE name=%s', (VERSION,)).fetchone() is not None


def _drop_identifiers(connection):
    if connection.execute('SELECT 1 FROM schema_migrations WHERE name=%s', (DROP_IDENTIFIERS_VERSION,)).fetchone():
        return
    connection.execute("""
        DROP TRIGGER IF EXISTS object_identifier_insert ON objects;
        DROP TRIGGER IF EXISTS user_identifier_insert ON users;
        DROP TRIGGER IF EXISTS object_identifier_retire ON objects;
        DROP TRIGGER IF EXISTS object_identifier_delete ON objects;
        DROP TRIGGER IF EXISTS user_identifier_delete ON users;
        DROP FUNCTION IF EXISTS omp_register_identifier();
        DROP FUNCTION IF EXISTS omp_retire_identifier();
        DROP TABLE IF EXISTS identifiers CASCADE;
        DELETE FROM schema_migrations WHERE name='identifiers-v1';
        INSERT INTO schema_migrations(name) VALUES ('drop-identifiers-v1') ON CONFLICT DO NOTHING;
    """, prepare=False)


def _add_scanner_diagnostics(connection):
    if connection.execute('SELECT 1 FROM schema_migrations WHERE name=%s', (SCANNER_DIAGNOSTICS_VERSION,)).fetchone():
        return
    connection.execute("""
        CREATE TABLE scanner_diagnostic_logs (
            device_id text NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
            id uuid NOT NULL,
            occurred_at bigint NOT NULL,
            event text NOT NULL,
            level text NOT NULL,
            pages integer,
            failed integer,
            reason text,
            client_version text NOT NULL,
            PRIMARY KEY (device_id, id)
        );
        CREATE INDEX scanner_diagnostic_logs_device_time ON scanner_diagnostic_logs (device_id, occurred_at DESC, id DESC);
        CREATE INDEX scanner_diagnostic_logs_expiry ON scanner_diagnostic_logs (occurred_at);
    """, prepare=False)
    connection.execute('INSERT INTO schema_migrations(name) VALUES (%s)', (SCANNER_DIAGNOSTICS_VERSION,))


def _add_perf_indexes(connection):
    if connection.execute('SELECT 1 FROM schema_migrations WHERE name=%s', (PERF_INDEXES_VERSION,)).fetchone():
        return
    connection.execute("""
        CREATE INDEX IF NOT EXISTS object_batch ON objects(kind, deleted, (body::jsonb #>> '{batch_id}')) WHERE body::jsonb #>> '{batch_id}' IS NOT NULL;
        CREATE INDEX IF NOT EXISTS object_project ON objects(kind, deleted, (body::jsonb #>> '{project_id}')) WHERE body::jsonb #>> '{project_id}' IS NOT NULL;
        CREATE INDEX IF NOT EXISTS object_open_exceptions ON objects(id, (body::jsonb #>> '{group_id}'), (body::jsonb #>> '{page_id}')) WHERE kind='exceptions' AND deleted=0 AND body::jsonb #>> '{status}'='open';
        CREATE INDEX IF NOT EXISTS object_submission_student ON objects((body::jsonb #>> '{group_id}'), (body::jsonb #>> '{student_id}')) WHERE kind='submissions' AND deleted=0;
    """, prepare=False)
    connection.execute('INSERT INTO schema_migrations(name) VALUES (%s) ON CONFLICT DO NOTHING', (PERF_INDEXES_VERSION,))


def initialize(db):
    connection = db.raw
    with connection.transaction():
        connection.execute("SELECT pg_advisory_xact_lock(hashtextextended('omp-schema:' || current_schema(), 0))")
        if installed(connection):
            _drop_identifiers(connection)
        else:
            connection.execute(SCHEMA.read_text(encoding='utf-8'), prepare=False)
            connection.execute('INSERT INTO schema_migrations(name) VALUES (%s) ON CONFLICT DO NOTHING', (VERSION,))
        _add_scanner_diagnostics(connection)
        _add_perf_indexes(connection)
        if not connection.execute('SELECT 1 FROM schema_migrations WHERE name=%s', (LOG_RETENTION_VERSION,)).fetchone():
            connection.execute('CREATE INDEX IF NOT EXISTS request_log_retention ON request_log(created,seq)')
            connection.execute('INSERT INTO schema_migrations(name) VALUES (%s)', (LOG_RETENTION_VERSION,))
        if not connection.execute('SELECT 1 FROM schema_migrations WHERE name=%s', (LOGIN_ATTEMPTS_VERSION,)).fetchone():
            connection.execute("""CREATE TABLE IF NOT EXISTS password_login_attempts (
                key text PRIMARY KEY, expires_at bigint NOT NULL, attempts integer NOT NULL
            )""")
            connection.execute('CREATE INDEX IF NOT EXISTS password_login_attempts_expiry ON password_login_attempts(expires_at)')
            connection.execute('INSERT INTO schema_migrations(name) VALUES (%s)', (LOGIN_ATTEMPTS_VERSION,))
        if not connection.execute('SELECT 1 FROM schema_migrations WHERE name=%s', (SPLIT_SCORING_VERSION,)).fetchone():
            connection.execute('ALTER TABLE review_results ADD COLUMN IF NOT EXISTS sub_scores_json text')
            connection.execute('INSERT INTO schema_migrations(name) VALUES (%s)', (SPLIT_SCORING_VERSION,))
        if not connection.execute('SELECT 1 FROM schema_migrations WHERE name=%s', (USER_LAST_REQUEST_VERSION,)).fetchone():
            connection.execute("""CREATE TABLE IF NOT EXISTS user_last_request (
                user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
                user_agent text NOT NULL,
                updated_at double precision NOT NULL
            )""")
            connection.execute('CREATE INDEX IF NOT EXISTS user_last_request_updated ON user_last_request(updated_at DESC)')
            connection.execute('INSERT INTO schema_migrations(name) VALUES (%s)', (USER_LAST_REQUEST_VERSION,))
        if not connection.execute('SELECT 1 FROM schema_migrations WHERE name=%s', (LOG_DETAIL_UA_VERSION,)).fetchone():
            connection.execute("ALTER TABLE request_log ADD COLUMN IF NOT EXISTS user_agent text DEFAULT ''")
            connection.execute('ALTER TABLE scanner_diagnostic_logs ADD COLUMN IF NOT EXISTS detail text')
            connection.execute('INSERT INTO schema_migrations(name) VALUES (%s)', (LOG_DETAIL_UA_VERSION,))
        if not connection.execute('SELECT 1 FROM schema_migrations WHERE name=%s', (BUSINESS_AUDIT_VERSION,)).fetchone():
            connection.execute("""
                CREATE TABLE IF NOT EXISTS business_audit_events (
                    id text PRIMARY KEY, actor text, action text NOT NULL, object_id text,
                    body text NOT NULL, created text, rowid bigint NOT NULL UNIQUE
                );
                CREATE INDEX IF NOT EXISTS business_audit_events_object ON business_audit_events(object_id,rowid);
                CREATE TABLE IF NOT EXISTS business_audit_markers (
                    object_id text NOT NULL, marker text NOT NULL, id text NOT NULL, actor text,
                    action text NOT NULL, created text, rowid bigint NOT NULL,
                    PRIMARY KEY (object_id,marker)
                );
                CREATE OR REPLACE VIEW business_audit AS
                    SELECT id,actor,action,object_id,body,created,rowid FROM audit
                    UNION ALL
                    SELECT id,actor,action,object_id,body,created,rowid FROM business_audit_events;
                CREATE OR REPLACE VIEW business_audit_metadata AS
                    SELECT id,actor,action,object_id,created,rowid FROM audit
                    UNION ALL
                    (SELECT DISTINCT ON (rowid) id,actor,action,object_id,created,rowid
                    FROM business_audit_markers ORDER BY rowid);
                CREATE INDEX IF NOT EXISTS audit_retention ON audit(created,rowid);
            """, prepare=False)
            connection.execute('INSERT INTO schema_migrations(name) VALUES (%s)', (BUSINESS_AUDIT_VERSION,))
        if not connection.execute('SELECT 1 FROM schema_migrations WHERE name=%s', (REVIEW_CHAT_VERSION,)).fetchone():
            connection.execute("""
                CREATE TABLE IF NOT EXISTS review_chat_messages (
                    id text PRIMARY KEY,
                    template_id text NOT NULL,
                    question_id text NOT NULL,
                    group_id text NOT NULL,
                    user_id text NOT NULL,
                    user_name text NOT NULL,
                    text text NOT NULL DEFAULT '',
                    attachment_json text,
                    created_at double precision NOT NULL
                );
                CREATE INDEX IF NOT EXISTS review_chat_messages_scope ON review_chat_messages(template_id, question_id, created_at DESC);
                CREATE INDEX IF NOT EXISTS review_chat_messages_group ON review_chat_messages(group_id);
            """, prepare=False)
            connection.execute('INSERT INTO schema_migrations(name) VALUES (%s)', (REVIEW_CHAT_VERSION,))
