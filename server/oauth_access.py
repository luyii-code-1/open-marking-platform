"""Shared policy and access tokens for external OAuth clients."""

import hmac
import json
import re
import secrets
from time import time
from uuid import UUID, uuid4

from fastapi import HTTPException

from .browser_sessions import digest
from .db import get, put


CLIENT_ID = 'openmarking-assistant'
ACCESS_KIND = 'homepage-ai-sessions'
DEVICE_KIND = 'homepage-ai-device-grants'
ACCESS_LIFETIME = 30 * 60
HOME_SCOPES = {'assistant:management': 'management', 'assistant:teaching': 'teaching'}
CARD_SCOPES = frozenset(('answer-sheet:compatible', 'answer-sheet:paper', 'answer-sheet:edit'))
SCHOOL_SCOPE = 'school:administration'
SCOPE_LABELS = {
    'assistant:management': '管理后台助手',
    'assistant:teaching': '教师工作台助手',
    'answer-sheet:compatible': '已有题卡兼容制版',
    'answer-sheet:paper': '原卷制卡',
    'answer-sheet:edit': '草稿协作与答案录入',
    SCHOOL_SCOPE: '校务批量管理',
}
PRIVATE = {'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'}
_TOKEN = re.compile(r'(?i:Bearer) (omp_oauth_([0-9a-f-]{36})\.[A-Za-z0-9_-]{43})')
_POLICY_ID = '084870ab-daeb-4821-88a9-9bc135f0badb'
_POLICY_KIND = 'external-oauth-policy'


def canonical_uuid(value):
    try:
        return str(UUID(value)) == value
    except (AttributeError, TypeError, ValueError):
        return False


def parent_login(db, owner_id, browser_token_hash, now):
    row = db.execute('''
        SELECT u.id, u.username, u.name, u.role, s.expires
        FROM sessions s JOIN users u ON u.id=s.user_id
        WHERE s.user_id=? AND s.token=? AND s.expires>?
    ''', (owner_id, browser_token_hash, now)).fetchone()
    return dict(row) if row else None


def scope_policy(db):
    policy = get(db, _POLICY_ID, _POLICY_KIND)
    return policy['scopes'] if policy else {}


def scope_enabled(db, scope):
    return scope in SCOPE_LABELS and scope_policy(db).get(scope, True)


def record_scope(record):
    if record.get('scope'):
        return record['scope']
    return 'assistant:' + record.get('portal', '')


def _invalid_access():
    return HTTPException(401, 'OAuth 访问令牌无效或已失效，请重新授权。',
                         headers={'WWW-Authenticate': 'Bearer realm="openmarking-assistant"', **PRIVATE})


def issue_access(db, person, browser_token_hash, scope, now, *, resource_id=None, expires_at=None, fields=None):
    """Issue a short-lived access token after consent, in the caller's write transaction."""
    if not scope_enabled(db, scope):
        raise HTTPException(403, '此 OAuth 权限已停用。', headers=PRIVATE)
    if ((scope in CARD_SCOPES) != (resource_id is not None)
            or (resource_id is not None and not canonical_uuid(resource_id))):
        raise HTTPException(409, 'OAuth 授权范围与工作会话不匹配。', headers=PRIVATE)
    expiration = min(now + ACCESS_LIFETIME, person['expires'], expires_at if expires_at is not None else float('inf'))
    if expiration <= now:
        raise HTTPException(409, '此工作会话或登录已到期，请重新授权。', headers=PRIVATE)
    identifier = str(uuid4())
    token = f'omp_oauth_{identifier}.{secrets.token_urlsafe(32)}'
    record = {
        'id': identifier, 'scope': scope, 'client_id': CLIENT_ID, 'issued_at': now, 'expires_at': expiration,
        'owner_id': person['id'], 'browser_token_hash': browser_token_hash, 'role': person['role'],
        'token_hash': digest(token),
    }
    if scope in HOME_SCOPES:
        record['portal'] = HOME_SCOPES[scope]
    if resource_id is not None:
        record['resource_id'] = resource_id
        if fields and fields.get('resource_label'):
            record['resource_label'] = fields['resource_label']
    db.execute('INSERT INTO objects(id,kind,body) VALUES(?,?,?)',
               (identifier, ACCESS_KIND, json.dumps(record, ensure_ascii=False, separators=(',', ':'))))
    # Expired credentials are never eligible for access. Keep a brief window for retention
    # and bound the cleanup done by any one exchange.
    db.execute('''DELETE FROM objects WHERE kind=? AND id IN (
        SELECT id FROM objects WHERE kind=? AND CAST(json_extract(body,'$.expires_at') AS DOUBLE PRECISION)<=?
        ORDER BY rowid LIMIT 100)''', (ACCESS_KIND, ACCESS_KIND, now - 86400))
    return record, token


def read_access(db, authorization, scopes, *, resource_id=None, now=None):
    """Validate bearer, scope, resource and current browser session in the caller's transaction."""
    match = _TOKEN.fullmatch(authorization or '')
    if not match or not canonical_uuid(match[2]):
        raise _invalid_access()
    record = get(db, match[2], ACCESS_KIND)
    now = time() if now is None else now
    if (not record or record.get('revoked_at') is not None or record['expires_at'] <= now
            or not hmac.compare_digest(record['token_hash'], digest(match[1]))):
        raise _invalid_access()
    scope = record_scope(record)
    if (scope not in scopes or not scope_enabled(db, scope) or record.get('resource_id') != resource_id):
        raise _invalid_access()
    person = parent_login(db, record['owner_id'], record['browser_token_hash'], now)
    if not person or person['role'] != record['role']:
        raise _invalid_access()
    return record, person


def revoke_access(db, record, now):
    """Revoke a token without removing work owned by its browser session."""
    if record.get('revoked_at') is None:
        record['revoked_at'] = now
        db.execute('UPDATE objects SET body=? WHERE id=? AND kind=? AND deleted=0',
                   (json.dumps(record, ensure_ascii=False, separators=(',', ':')), record['id'], ACCESS_KIND))


def _resource_access(db, scope, resource_id, owner_id, now):
    rows = db.execute('''
        SELECT body FROM objects WHERE kind=? AND deleted=0 AND json_extract(body,'$.scope')=?
        AND json_extract(body,'$.resource_id')=? AND json_extract(body,'$.owner_id')=?
        AND json_extract(body,'$.revoked_at') IS NULL
        AND CAST(json_extract(body,'$.expires_at') AS DOUBLE PRECISION)>? ORDER BY rowid DESC
    ''', (ACCESS_KIND, scope, resource_id, owner_id, now))
    return [json.loads(row['body']) for row in rows]


def resource_authorization(db, scope, resource_id, owner_id, now):
    if not scope_enabled(db, scope):
        return None
    for record in _resource_access(db, scope, resource_id, owner_id, now):
        person = parent_login(db, owner_id, record['browser_token_hash'], now)
        if person and person['role'] == record['role']:
            return record
    return None


def revoke_previous_resource_access(db, scope, resource_id, owner_id, now):
    for record in _resource_access(db, scope, resource_id, owner_id, now):
        revoke_access(db, record, now)


def revoke_previous_browser_access(db, scope, owner_id, browser_token_hash, now):
    rows = db.execute('''
        SELECT body FROM objects WHERE kind=? AND deleted=0 AND json_extract(body,'$.scope')=?
        AND json_extract(body,'$.owner_id')=? AND json_extract(body,'$.browser_token_hash')=?
        AND json_extract(body,'$.revoked_at') IS NULL
        AND CAST(json_extract(body,'$.expires_at') AS DOUBLE PRECISION)>?
    ''', (ACCESS_KIND, scope, owner_id, browser_token_hash, now))
    for row in rows:
        revoke_access(db, json.loads(row['body']), now)


def save_device(db, record):
    db.execute('UPDATE objects SET body=? WHERE id=? AND kind=?',
               (json.dumps(record, separators=(',', ':')), record['id'], DEVICE_KIND))


def _deny_unspent_devices(db, scope, now, resource_id=None, *, owner_id=None):
    sql = '''
        SELECT body FROM objects WHERE kind=? AND deleted=0
        AND json_extract(body,'$.status') IN ('pending','approved')
        AND CAST(json_extract(body,'$.expires_at') AS DOUBLE PRECISION)>?
    '''
    params = (DEVICE_KIND, now)
    if scope is not None:
        sql += " AND json_extract(body,'$.scope')=?"
        params += (scope,)
    if resource_id is not None:
        sql += " AND json_extract(body,'$.resource_id')=?"
        params += (resource_id,)
    if owner_id is not None:
        sql += " AND json_extract(body,'$.owner_id')=?"
        params += (owner_id,)
    for row in db.execute(sql, params):
        record = json.loads(row['body'])
        record['status'] = 'denied'
        save_device(db, record)


def revoke_resource_authorizations(db, scope, resource_id, owner_id, now):
    """Invalidate this work item's access tokens and outstanding device requests."""
    revoke_previous_resource_access(db, scope, resource_id, owner_id, now)
    _deny_unspent_devices(db, scope, now, resource_id)


def revoke_owner_authorizations(db, owner_id, now):
    for record in active_access_records(db, now, owner_id=owner_id):
        revoke_access(db, record, now)
    _deny_unspent_devices(db, None, now, owner_id=owner_id)


def active_access_records(db, now, *, scope=None, owner_id=None):
    sql = '''
        SELECT body FROM objects WHERE kind=? AND deleted=0 AND json_extract(body,'$.revoked_at') IS NULL
        AND CAST(json_extract(body,'$.expires_at') AS DOUBLE PRECISION)>?
    '''
    params = (ACCESS_KIND, now)
    if scope is not None:
        sql += " AND COALESCE(json_extract(body,'$.scope'), 'assistant:' || json_extract(body,'$.portal'))=?"
        params += (scope,)
    if owner_id is not None:
        sql += " AND json_extract(body,'$.owner_id')=?"
        params += (owner_id,)
    return (json.loads(row['body']) for row in db.execute(sql, params))


def live_access_accounts(db, now):
    rows = db.execute('''
        SELECT o.body, u.id, u.name, u.username, u.role, s.expires
        FROM objects o
        JOIN sessions s ON s.token=json_extract(o.body,'$.browser_token_hash')
            AND s.user_id=json_extract(o.body,'$.owner_id') AND s.expires>?
        JOIN users u ON u.id=s.user_id AND u.role=json_extract(o.body,'$.role')
        WHERE o.kind=? AND o.deleted=0 AND json_extract(o.body,'$.revoked_at') IS NULL
        AND CAST(json_extract(o.body,'$.expires_at') AS DOUBLE PRECISION)>?
        ORDER BY o.rowid DESC
    ''', (now, ACCESS_KIND, now))
    for row in rows:
        person = dict(row)
        yield json.loads(person.pop('body')), person


def set_scope_enabled(db, scope, enabled, actor_id, now):
    policy = scope_policy(db)
    if policy.get(scope, True) != enabled:
        put(db, _POLICY_KIND, {'id': _POLICY_ID, 'scopes': {**policy, scope: enabled}}, actor_id)
    if not enabled:
        for record in active_access_records(db, now, scope=scope):
            revoke_access(db, record, now)
        _deny_unspent_devices(db, scope, now)
