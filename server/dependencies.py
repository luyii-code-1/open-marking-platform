"""Shared request dependencies; usable by workers without importing the web app."""
import hashlib
import secrets
import time
from typing import Annotated
from fastapi import Depends, Header, HTTPException, Request
from .cache import cached_json, has_pending_bumps
from .db import connect, get


def password_hash(password, salt=None):
    salt = salt or secrets.token_hex(16)
    return salt + ':' + hashlib.scrypt(password.encode(),salt=salt.encode(),n=16384,r=8,p=1).hex()


def set_request_actor(request, person):
    if request is not None:
        request.state.actor = person['id']
        request.state.actor_label = (person.get('username') or person.get('name') or '')[:160]
        request.state.actor_kind = 'device' if person.get('role') == 'scanner' else 'user'


def authenticate_session(db, authorization, request=None):
    if not authorization or not authorization.startswith('Bearer '):
        raise HTTPException(401,'请先登录')
    token_digest=hashlib.sha256(authorization[7:].encode()).hexdigest()
    row=db.execute('SELECT u.id,u.username,u.name,u.role FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>?',(token_digest,time.time())).fetchone()
    if row is None:
        from .browser_sessions import lookup_revoked
        revoked=lookup_revoked(db,token_digest)
        if revoked is not None:
            reason,detail=revoked
            raise HTTPException(401,detail,headers={'X-OMP-Session-Ended':reason})
        raise HTTPException(401,'登录已过期')
    person = dict(row)
    set_request_actor(request, person)
    return person


def verified_in_request(request, authorization, kind):
    checked = getattr(request.state, '_http_guard_auth', None) if request is not None else None
    if not checked or checked[0] != authorization or checked[1] != kind:
        return None
    person, status, detail = checked[2], checked[3], checked[4]
    headers = checked[5] if len(checked) > 5 else None
    if status:
        raise HTTPException(status, detail, headers=headers)
    return person


def user(authorization: Annotated[str | None, Header()] = None,request:Request=None):
    if person := verified_in_request(request, authorization, 'user'):
        return person
    if not authorization or not authorization.startswith('Bearer '):
        raise HTTPException(401,'请先登录')
    token_digest=hashlib.sha256(authorization[7:].encode()).hexdigest()

    def _load_session():
        with connect() as db:
            row=db.execute('SELECT u.id,u.username,u.name,u.role,s.expires FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>?',(token_digest,time.time())).fetchone()
            if row is None:
                return None
            return dict(row)

    cached = cached_json('session', token_digest, ('sessions', 'users'), 30, _load_session, skip=has_pending_bumps('sessions', 'users'))
    if cached and cached.get('expires', 0) > time.time():
        person = {k: cached[k] for k in ('id', 'username', 'name', 'role')}
        set_request_actor(request, person)
        return person
    with connect() as db:
        return authenticate_session(db, authorization, request)


def admin(current=Depends(user)):
    if not is_manager(current):
        raise HTTPException(403,'需要管理权限')
    return current


def is_manager(current):return current['role'] in ('admin','manager')


def system_admin(current=Depends(user)):
    if current['role']!='admin':raise HTTPException(403,'需要系统管理员权限')
    return current


def scan_user(authorization:Annotated[str|None,Header()]=None,request:Request=None):
    if person := verified_in_request(request, authorization, 'scanner'):
        return person
    from .scanner_auth import scan_user as authenticate
    current=authenticate(authorization)
    set_request_actor(request, current)
    return current


def scan_admin(current=Depends(scan_user)):
    if current['role'] not in ('admin','manager','scanner'):raise HTTPException(403,'需要管理人员或扫描设备权限')
    return current


def require(db, identifier, kind):
    obj=get(db,identifier,kind)
    if obj is None:
        raise HTTPException(404,'记录不存在')
    return obj


def scan_batch(db,identifier,current):
    value=require(db,identifier,'scan-batches')
    if current['role']=='scanner' and value.get('scanner_device_id')!=current['id']:raise HTTPException(403,'该批次不属于当前扫描设备')
    return value


