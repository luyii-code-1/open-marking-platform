"""Select the public destination from the HTTPS domains configured at ingress."""

from concurrent.futures import ThreadPoolExecutor
import os
import socket
import ssl

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field

from .db import connect, get, put
from .dependencies import system_admin, user
from .site_domains import cdn_domain, configured_domains, loopback_origin, normalize_domain


_POLICY_ID = '65ace3c6-29cf-42ab-b086-5007e14a447d'
_POLICY_KIND = 'site-domain-settings'
_PRIVATE = {'Cache-Control': 'private, no-store'}


class SiteDomainRoute(APIRoute):
    def get_route_handler(self):
        handle = super().get_route_handler()

        async def private_response(request):
            try:
                return await handle(request)
            except HTTPException as error:
                raise HTTPException(error.status_code, error.detail,
                                    headers={**(error.headers or {}), **_PRIVATE}) from error

        return private_response


router = APIRouter(prefix='/api/v1/system', tags=['site-domains'], route_class=SiteDomainRoute)


class DomainSelection(BaseModel):
    model_config = ConfigDict(extra='forbid')
    domain: str = Field(min_length=1, max_length=253)


def _selected_domain(db, domains):
    saved = get(db, _POLICY_ID, _POLICY_KIND)
    selected = saved.get('domain') if saved else None
    return selected if selected in domains else domains[0]


def public_origin(db, request):
    """Keep CDN callers on their public route and use the selected origin elsewhere."""
    edge = cdn_domain()
    hosts = request.headers.getlist('host')
    if edge and len(hosts) == 1 and hosts[0].lower() in (edge, edge + ':443'):
        return 'https://' + edge
    selected = _selected_domain(db, configured_domains())
    if selected == 'localhost':
        return loopback_origin(request.url)
    return 'https://' + selected


def https_ready(domain: str) -> bool:
    """Check the certificate where HTTPS terminates for this public hostname."""
    target = domain if domain == cdn_domain() else os.getenv('OMP_HTTPS_PROBE_TARGET') or domain
    try:
        context = ssl.create_default_context()
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        with socket.create_connection((target, 443), timeout=2) as connection:
            with context.wrap_socket(connection, server_hostname=domain):
                return True
    except (OSError, ValueError):
        return False


def _overview(domains, current, confirmed=()):
    candidates = [domain for domain in domains if domain not in confirmed]
    ready = dict.fromkeys(confirmed, True)
    if candidates:
        with ThreadPoolExecutor(max_workers=min(4, len(candidates))) as probes:
            ready.update(zip(candidates, probes.map(https_ready, candidates), strict=True))
    return JSONResponse({
        'current_domain': current,
        'domains': [{'domain': domain, 'origin': 'https://' + domain, 'https_ready': ready[domain]}
                    for domain in domains],
    }, headers=_PRIVATE)


@router.get('/site-origin')
def get_site_origin(request: Request, current=Depends(user)):
    with connect() as db:
        origin = public_origin(db, request)
    return JSONResponse({'origin': origin}, headers=_PRIVATE)


@router.get('/site-domains')
def get_site_domains(current=Depends(system_admin)):
    domains = configured_domains()
    with connect() as db:
        selected = _selected_domain(db, domains)
    return _overview(domains, selected)


@router.put('/site-domains')
def set_site_domain(body: DomainSelection, current=Depends(system_admin)):
    try:
        domain = normalize_domain(body.domain)
    except ValueError as error:
        raise HTTPException(422, str(error), headers=_PRIVATE) from error
    domains = configured_domains()
    if domain not in domains:
        raise HTTPException(422, '此域名尚未登记到服务入口', headers=_PRIVATE)
    if not https_ready(domain):
        raise HTTPException(409, '此域名的 HTTPS 证书尚未通过验证', headers=_PRIVATE)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        if domain != _selected_domain(db, domains):
            put(db, _POLICY_KIND, {'id': _POLICY_ID, 'domain': domain}, current['id'])
    return _overview(domains, domain, confirmed=(domain,))
