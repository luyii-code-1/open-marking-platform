"""Administrator access to application request records and traffic summaries."""
from ipaddress import ip_address, ip_network, IPv6Address, IPv6Network
import sqlite3
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response

from .dependencies import system_admin
from .http_guard_store import BUCKET_SECONDS


def guard_service(request: Request, response: Response):
    response.headers['Cache-Control'] = 'private, no-store'
    return request.app.state.http_guard


router = APIRouter(prefix='/api/v1/system/http-guard', dependencies=[Depends(system_admin)])
Service = Annotated[object, Depends(guard_service)]


def window(hours: int = 24):
    if hours != 0 and hours not in BUCKET_SECONDS:
        raise HTTPException(422, '请选择有效的统计时段')
    return hours


def storage_call(fn, *args):
    try:
        return fn(*args)
    except (OSError, sqlite3.Error) as error:
        raise HTTPException(503, '访问日志数据库暂时不可用') from error
    except ValueError as error:
        raise HTTPException(422, str(error)) from error


@router.get('/overview')
def overview(guard: Service, hours: int = Depends(window)):
    return storage_call(guard.store.overview, hours)


@router.get('/events')
def events(guard: Service, hours: int = Depends(window), ip: str = Query('', max_length=64),
           decision: Literal['', 'pass', 'observed', 'blocked', 'challenge'] = '',
           actor: str = Query('', max_length=160),
           actor_kind: Literal['', 'user', 'device', 'anonymous'] = '',
           reason: str = Query('', max_length=40),
           status_group: int | None = Query(None, ge=2, le=5),
           before: int | None = Query(None, ge=1, le=2**63 - 1), limit: int = Query(50, ge=1, le=200),
           start: int | None = Query(None, ge=0, le=2**63 - 1), end: int | None = Query(None, ge=0, le=2**63 - 1),
           country: str = Query('', max_length=2), asn: int | None = Query(None, ge=1, le=2**32 - 1),
           method: str = Query('', max_length=16), route: str = Query('', max_length=256),
           status: int | None = Query(None, ge=100, le=599), user_agent: str = Query('', max_length=400),
           ja3: str = Query('', max_length=32), ja4: str = Query('', max_length=40),
           request_id: str = Query('', max_length=64), source: str = Query('', max_length=64),
           fingerprint_source: str = Query('', max_length=48), rule_id: str = Query('', max_length=64),
           pow_outcome: str = Query('', max_length=32)):
    if start is not None or end is not None:
        if start is None or end is None or start >= end or start % 60 or end % 60:
            raise HTTPException(422, '请选择完整的起止时间，精确到分钟，结束时间须晚于开始时间')
    network = None
    ip = ip.strip()
    if ip:
        try:
            if '/' in ip:
                network = ip_network(ip, strict=False)
                if isinstance(network, IPv6Network) and network.prefixlen >= 96 and network.network_address.ipv4_mapped:
                    network = ip_network((network.network_address.ipv4_mapped, network.prefixlen - 96))
                ip = ''
            else:
                address = ip_address(ip)
                ip = str(address.ipv4_mapped or address) if isinstance(address, IPv6Address) else str(address)
        except ValueError as error:
            raise HTTPException(422, '请输入有效的 IPv4、IPv6 或 CIDR 网段') from error
    filters = {'actor_kind': actor_kind, 'country': country.upper(), 'asn': asn, 'method': method.strip().upper(),
               'route': route.strip(), 'status': status, 'user_agent': user_agent.strip(), 'ja3': ja3.strip().lower(),
               'ja4': ja4.strip().lower(), 'request_id': request_id.strip(), 'source': source.strip(),
               'fingerprint_source': fingerprint_source.strip(), 'rule_id': rule_id.strip(), 'pow_outcome': pow_outcome.strip()}
    return storage_call(guard.store.events, hours, ip, decision, before, limit, actor.strip(), reason, status_group,
                        start, end, filters, network)
