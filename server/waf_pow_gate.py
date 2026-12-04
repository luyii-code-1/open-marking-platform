"""Site entry check and the isolated browser verification document."""
from ipaddress import ip_address
from functools import lru_cache
from pathlib import Path
import re
from urllib.parse import quote, urlencode

from fastapi import APIRouter, Request
from starlette.datastructures import Headers
from starlette.responses import FileResponse, JSONResponse, RedirectResponse, Response

from .http_guard_adaptive import credential, verify
from .waf_pow import POW_ENDPOINTS, STATUS_PATH


PAGE = '/api/waf-pow/'
ASSETS = PAGE + 'assets/'
_BUILD = Path(__file__).resolve().parents[1] / 'web' / 'dist' / 'waf-pow'
_HEADERS = {
    'Cache-Control': 'private, no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; "
                               "style-src 'self'; connect-src 'self'; worker-src 'self'; "
                               "img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
}
_DEVICE_AUTH = frozenset({'/api/v1/scanner/challenge', '/api/v1/scanner/authenticate'})
_AI_OAUTH = frozenset({'/api/v1/assistant-oauth/device-authorization', '/api/v1/assistant-oauth/token'})
_WORKER_BUILD = '/api/v1/system/build'
_AUTOMATION = re.compile(r'(?:^|[ /])(?:curl|wget|python-requests|python-httpx|aiohttp|go-http-client)[/ ]', re.I)

router = APIRouter(include_in_schema=False)


@lru_cache(maxsize=4)
def _built_assets(directory):
    if not directory.is_dir():
        return {}
    return {path.name:path for path in directory.iterdir()
            if path.suffix in ('.css','.js','.wasm') and not path.is_symlink() and path.is_file()}


@router.api_route(PAGE, methods=['GET', 'HEAD'])
def challenge_page(request: Request):
    if getattr(request.app.state, 'waf_pow', None) is None:
        return Response(status_code=404, headers=_HEADERS)
    path = _BUILD / 'index.html'
    if not path.is_file():
        return JSONResponse({'detail': '安全验证页面正在准备，请稍后重试'}, status_code=503, headers=_HEADERS)
    return FileResponse(path, media_type='text/html', headers=_HEADERS)


@router.api_route(ASSETS + '{filename}', methods=['GET', 'HEAD'])
def challenge_asset(filename: str, request: Request):
    if getattr(request.app.state, 'waf_pow', None) is None:
        return Response(status_code=404, headers=_HEADERS)
    path = _built_assets(_BUILD / 'assets').get(filename)
    if path is None:
        return Response(status_code=404, headers=_HEADERS)
    media_type = 'application/wasm' if path.suffix == '.wasm' else None
    return FileResponse(path, media_type=media_type,
                        headers={**_HEADERS, 'Cache-Control': 'public, max-age=3600'})


def _local_health(scope, headers):
    if scope['path'] != '/api/v1/health' or scope.get('method') != 'GET' or 'x-forwarded-for' in headers:
        return False
    try:
        return ip_address((scope.get('client') or ('',))[0]).is_loopback
    except ValueError:
        return False


def _bootstrap(scope, headers):
    path, method = scope['path'], scope.get('method')
    return (_local_health(scope, headers)
            # Existing workers use the release identity to authenticate a waiting shell update.
            or (method == 'GET' and path in (_WORKER_BUILD, STATUS_PATH))
            or (method in ('GET', 'HEAD') and (path in (PAGE, '/worker.js') or (
                path.startswith(ASSETS) and path[len(ASSETS):] in _built_assets(_BUILD / 'assets'))))
            or (method == 'POST' and path in POW_ENDPOINTS))


def elevated_user_agent(value):
    return not value.strip() or bool(_AUTOMATION.search(value))


async def needs_proof(pow_service, scope, route_index):
    headers = Headers(scope=scope)
    if scope['type'] == 'http':
        if _bootstrap(scope, headers):
            return False
        path = scope['path']
        if scope['method'] == 'POST' and path in _DEVICE_AUTH:
            return False
        if route_index is not None and (identity := credential(scope, route_index)) and identity[1] == 'scanner':
            state = scope.setdefault('state', {})
            if not state.get('_http_guard_auth'):
                await verify(scope, identity)
            if state.get('http_guard_role') == 'scanner':
                return False
        proof = await pow_service.clearance(scope)
        if path in _AI_OAUTH:
            return proof != 'api'
        return proof is None
    return await pow_service.clearance(scope) != 'browser'


def required_response(scope):
    headers = Headers(scope=scope)
    path = scope['path']
    if (scope['method'] in ('GET', 'HEAD') and not path.startswith('/api/')
            and ('text/html' in headers.get('accept', '') or headers.get('sec-fetch-mode') == 'navigate')):
        # A redirect Location without a fragment inherits the current document's hash.
        next_page = quote(path, safe='/!$&\'()*+,-.:;=@_~')
        if query := scope.get('query_string'):
            next_page += '?' + query.decode('ascii', 'replace')
        return RedirectResponse(PAGE + '?' + urlencode({'next': next_page}), status_code=303, headers=_HEADERS)
    return JSONResponse({'code': 'pow_required', 'detail': '请先完成安全验证', 'verification_url': PAGE},
                        status_code=401, headers={**_HEADERS, 'X-OMP-PoW-Required': '1'})
