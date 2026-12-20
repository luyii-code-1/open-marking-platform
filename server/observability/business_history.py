"""Move durable business dependencies out of the expiring audit journal."""


def preserve(db, rowids):
    if not rowids:
        return
    # The legacy completed-task events, explicit review events, recognition
    # authorizations and template revision ordering are durable business records.
    db.execute("""
        INSERT INTO business_audit_events(id,actor,action,object_id,body,created,rowid)
        SELECT a.id,a.actor,a.action,a.object_id,
            CASE WHEN o.kind='templates' AND a.action IN ('create','update')
                THEN jsonb_build_object('draft_version',a.body::jsonb->'draft_version')::text
                ELSE a.body END,a.created,a.rowid
        FROM audit a LEFT JOIN objects o ON o.id=a.object_id
        WHERE a.rowid=ANY(?) AND (
            a.action LIKE 'review.%' OR a.action='scan_recognition_review'
            OR (o.kind='tasks' AND a.action IN ('create','update')
                AND json_extract(a.body,'$.status')='completed'
                AND json_extract(a.body,'$.score_cents') IS NOT NULL)
            OR (o.kind='templates' AND a.action IN ('create','update'))
        )
        ON CONFLICT(rowid) DO NOTHING
    """, (rowids,))
    # Preserve only the business timestamps, creator, and last change cursor.
    # Upserts retain the earliest creation and latest applicable change.
    for marker, condition, order, comparison in (
        ('created', "action='create'", 'ASC', '<'),
        ('updated', "action='update'", 'DESC', '>'),
        ('changed', 'TRUE', 'DESC', '>'),
    ):
        db.execute(f"""
            INSERT INTO business_audit_markers(object_id,marker,id,actor,action,created,rowid)
            SELECT DISTINCT ON (object_id) object_id,?,id,actor,action,created,rowid
            FROM audit WHERE rowid=ANY(?) AND object_id IS NOT NULL AND {condition}
            ORDER BY object_id,rowid {order}
            ON CONFLICT(object_id,marker) DO UPDATE SET id=excluded.id,actor=excluded.actor,
            action=excluded.action,created=excluded.created,rowid=excluded.rowid
            WHERE excluded.rowid {comparison} business_audit_markers.rowid
        """, (marker, rowids))
