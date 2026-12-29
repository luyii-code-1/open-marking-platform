import json
import os
import re
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

from .cache import discard_db_dirty, flush_db_dirty, mark_db_dirty
from .data.database import Connection, adapter_for

ROOT = Path(os.getenv('OMP_DATA', Path(__file__).resolve().parents[1] / 'data'))


def database_url():
    url = os.getenv('OMP_DATABASE_URL')
    if not url:
        raise RuntimeError('请设置 OMP_DATABASE_URL')
    return url


def open_connection(root=None) -> Connection:
    url = database_url()
    return adapter_for(url).connect(url)


@contextmanager
def connect(root=None):
    db = open_connection(root)
    committed = False
    try:
        with db:
            yield db
            committed = True
    finally:
        if committed:
            flush_db_dirty(db)
        else:
            discard_db_dirty(db)
        db.close()


def initialize(root=None):
    directory = Path(root) if root is not None else ROOT
    directory.mkdir(parents=True, exist_ok=True)
    with connect(root) as db:
        adapter_for(database_url()).initialize(db)
        if (directory / 'omp.sqlite3').is_file():
            migrated = db.execute("SELECT 1 FROM schema_migrations WHERE name='sqlite-import-v1'").fetchone()
            if not migrated:
                raise RuntimeError('数据目录包含旧库。请先用 server.database_transfer 将该库迁入目标 PostgreSQL 数据库。')


def objects(db, kind):
    return [json.loads(row['body']) for row in db.execute('SELECT body FROM objects WHERE kind=? AND deleted=0 ORDER BY rowid',(kind,))]


def find(db,kind,**filters):
    clauses=['kind=?','deleted=0'];parameters=[kind]
    for key,value in filters.items():
        if not re.fullmatch('[a-z_]+',key):raise ValueError('查询字段无效')
        clauses.append("json_extract(body,'$."+key+"')=?");parameters.append(value)
    return [json.loads(row['body']) for row in db.execute('SELECT body FROM objects WHERE '+' AND '.join(clauses)+' ORDER BY rowid',parameters)]


def get(db, identifier, kind=None):
    # Grouped review operations share a write transaction. Cache only the
    # reference rows those operations cannot change, keeping mutable return
    # values independent for each caller.
    cache = getattr(db, 'review_reference_rows', None)
    if cache is not None and kind in ('grades', 'room-tags', 'groups'):
        key = (identifier, kind)
        if key not in cache:
            row = db.execute('SELECT body FROM objects WHERE id=? AND kind=? AND deleted=0',key).fetchone()
            cache[key] = row[0] if row else None
        return json.loads(cache[key]) if cache[key] is not None else None
    row = db.execute('SELECT kind,body FROM objects WHERE id=? AND deleted=0',(identifier,)).fetchone()
    return json.loads(row['body']) if row and (kind is None or row['kind']==kind) else None


def add_audit(db, actor, action, object_id, body):
    db.execute('INSERT INTO audit(id,actor,action,object_id,body) VALUES(?,?,?,?,?)',
               (str(uuid4()), actor, action, object_id, json.dumps(body, ensure_ascii=False)))


def put(db, kind, body, actor=None, *, audit_action=None, audit_details=None):
    if not db.in_transaction: db.execute('BEGIN IMMEDIATE')
    body = dict(body)
    if 'id' not in body:body['id']=str(uuid4())
    old = db.execute('SELECT kind,deleted,body FROM objects WHERE id=?',(body['id'],)).fetchone()
    if old and (old['kind'] != kind or old['deleted']):
        from .identifiers import IdentifierConflict
        raise IdentifierConflict('编号已被使用，不能复用')
    old_body = json.loads(old['body']) if old else None
    from .lifecycle import writable
    if old_body is not None: writable(db, kind, old_body)
    writable(db, kind, body)
    from .identifiers import canonical,template_questions
    canonical(body['id'])
    if kind=='templates':
        template_questions(db,body,old_body)
        previous=old_body or {}
        if (previous.get('subject_sections') != body.get('subject_sections')
                or [(q.get('id'),q.get('number'),q.get('group_items')) for q in previous.get('questions',[])] != [(q.get('id'),q.get('number'),q.get('group_items')) for q in body.get('questions',[])]):
            from copy import deepcopy
            from .review_pools import validate_pool_assignment
            for assignment in find(db,'assignments',template_id=body['id']):
                validate_pool_assignment(db,body,deepcopy(assignment))
    encoded=json.dumps(body,ensure_ascii=False)
    prev_putting = getattr(db, '_putting_object', False)
    db._putting_object = True
    try:
        if old:
            db.execute('UPDATE objects SET body=? WHERE id=?',(encoded,body['id']))
        else:
            db.execute('INSERT INTO objects(id,kind,body) VALUES(?,?,?)',(body['id'],kind,encoded))
    finally:
        db._putting_object = prev_putting
    if audit_details is None:
        db.execute('INSERT INTO audit(id,actor,action,object_id,body) VALUES(?,?,?,?,?)',
                   (str(uuid4()), actor, audit_action or ('update' if old else 'create'), body['id'], encoded))
    else:
        add_audit(db, actor, audit_action or ('update' if old else 'create'), body['id'], {**body, **audit_details})
    mark_db_dirty(db, kind)
    if not old and kind in ('pages', 'submissions'):
        mark_db_dirty(db, 'scanned_groups')
    if kind == 'storage-connections':
        from . import storage_connections
        storage_connections.invalidate_cache(body['id'])
    if kind in ('students', 'classes', 'subject-tags', 'electives') and hasattr(db, '_scan_identity_context'):
        del db._scan_identity_context
    if kind == 'tasks' and (body.get('exception_assignment') or (old_body and old_body.get('exception_assignment'))):
        mark_db_dirty(db, 'delegated-tasks')
    return body
