"""Optional local API reference protected by the existing browser login."""

import hmac
import json
import os
import re
import secrets
from time import time
from urllib.parse import urlencode
from uuid import uuid4

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.openapi.docs import get_redoc_html, get_swagger_ui_html
from fastapi.responses import JSONResponse, RedirectResponse

from .browser_sessions import digest
from .cards.api import CARD_PREFIX
from .db import connect, get
from .dependencies import authenticate_session, set_request_actor, user


_CORE_PATHS = ('/openapi.json', '/docs', '/redoc')
_CARD_DOC_PREFIX = '/api/card'
_PATHS = (*_CORE_PATHS, *(_CARD_DOC_PREFIX + path for path in _CORE_PATHS))
_COOKIE = 'omp_api_docs'
_KIND = 'api-docs-sessions'
_TTL = 30 * 60
_CREDENTIAL = re.compile(r'([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})')
_PRIVATE = {'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow'}


def require_reference_enabled():
    if os.getenv('OMP_API_DOCS', 'authenticated') != 'authenticated':
        raise HTTPException(404, headers=_PRIVATE)


router = APIRouter(dependencies=[Depends(require_reference_enabled)])


@router.post('/api/v1/auth/api-docs-session', tags=['authentication'])
def create_docs_session(request: Request, authorization: str = Header(), current=Depends(user)):
    browser_hash = digest(authorization[7:])
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        now = time()
        parent = db.execute('SELECT expires FROM sessions WHERE token=? AND user_id=? AND expires>?',
                            (browser_hash, current['id'], now)).fetchone()
        if not parent:
            raise HTTPException(401, '请先登录', headers=_PRIVATE)
        identifier = str(uuid4())
        token = secrets.token_urlsafe(32)
        expires = min(now + _TTL, parent['expires'])
        db.execute('''DELETE FROM objects WHERE kind=? AND (
            json_extract(body,'$.browser_hash')=? OR id IN (
                SELECT id FROM objects WHERE kind=?
                AND CAST(json_extract(body,'$.expires_at') AS DOUBLE PRECISION)<=? ORDER BY rowid LIMIT 100))''',
            (_KIND, browser_hash, _KIND, now))
        record = {'browser_hash': browser_hash, 'token_hash': digest(token), 'expires_at': expires}
        db.execute('INSERT INTO objects(id,kind,body) VALUES (?,?,?)',
                   (identifier, _KIND, json.dumps(record, separators=(',', ':'))))

    response = JSONResponse({'ready': True}, headers=_PRIVATE)
    local_http = request.url.scheme == 'http' and request.url.hostname in {'localhost', '127.0.0.1', '::1'}
    for path in _PATHS:
        response.set_cookie(_COOKIE, identifier + '.' + token, httponly=True, secure=not local_http,
                            samesite='lax', path=path, max_age=max(1, int(expires - now)))
    return response


def _authorized(request: Request):
    authorization = request.headers.get('Authorization')
    if authorization is not None:
        with connect() as db:
            try:
                return bool(authenticate_session(db, authorization, request))
            except HTTPException as error:
                if error.status_code != 401:
                    raise
                return False
    cookie = _CREDENTIAL.fullmatch(request.cookies.get(_COOKIE, ''))
    if not cookie:
        return False
    with connect() as db:
        now = time()
        record = get(db, cookie[1], _KIND)
        if not record or record['expires_at'] <= now or not hmac.compare_digest(record['token_hash'], digest(cookie[2])):
            return False
        person = db.execute('''SELECT u.id,u.username,u.name,u.role FROM sessions s JOIN users u ON u.id=s.user_id
                            WHERE s.token=? AND s.expires>?''', (record['browser_hash'], now)).fetchone()
        if not person:
            return False
        set_request_actor(request, dict(person))
        return True


def _sign_in(request: Request):
    path = request.url.path
    if request.headers.get('Authorization') is None and (
            not path.endswith('/openapi.json') or 'text/html' in request.headers.get('Accept', '').lower()):
        return RedirectResponse('/#/login?' + urlencode({'apiDocs': path}), status_code=303, headers=_PRIVATE)
    return JSONResponse({'detail': '请先登录'}, status_code=401, headers={**_PRIVATE, 'WWW-Authenticate': 'Bearer'})


@router.get('/openapi.json', include_in_schema=False)
@router.get('/docs', include_in_schema=False)
@router.get('/redoc', include_in_schema=False)
@router.get('/api/card/openapi.json', include_in_schema=False)
@router.get('/api/card/docs', include_in_schema=False)
@router.get('/api/card/redoc', include_in_schema=False)
def api_reference(request: Request):
    if not _authorized(request):
        return _sign_in(request)
    path = request.url.path
    card_reference = path.startswith(_CARD_DOC_PREFIX + '/')
    title = request.app.title + (' · 制卡工作台 API' if card_reference else ' · 生产 API')
    prefix = _CARD_DOC_PREFIX if card_reference else ''
    if path.endswith('/openapi.json'):
        schema = request.app.openapi()
        all_paths = schema['paths']
        if card_reference:
            operations = {key: value for key, value in all_paths.items() if key.startswith(CARD_PREFIX + '/')}
        else:
            operations = {}
            for key, value in all_paths.items():
                if key.startswith(CARD_PREFIX + '/'):
                    continue
                if key.startswith('/api/v1/') and CARD_PREFIX + key[len('/api/v1'):] in all_paths:
                    # The scanner also reads this catalog through the production API.
                    if key == '/api/v1/templates':
                        operations[key] = {'get': value['get']}
                    continue
                operations[key] = value
        return JSONResponse({**schema, 'info': {**schema['info'], 'title': title}, 'paths': operations}, headers=_PRIVATE)
    params = {'openapi_url': prefix + '/openapi.json', 'title': title}
    response = get_swagger_ui_html(**params) if path.endswith('/docs') else get_redoc_html(**params)
    response.headers.update(_PRIVATE)
    return response
