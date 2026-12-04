from ipaddress import ip_address, ip_network, IPv6Address, IPv6Network
import sqlite3
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from redis.exceptions import RedisError

from .dependencies import system_admin
from .http_geoip import UpdateInProgress
from . import http_guard_policy
from .waf_pow import pool_status, set_pool_policy
from .http_guard_inspection import engine_status
from .http_guard_intel import StaleFingerprintRule, fingerprint_value
from .http_guard_store import BUCKET_SECONDS, RevisionConflict


def guard_service(request: Request, response: Response):
    response.headers['Cache-Control'] = 'private, no-store'
    return request.app.state.http_guard


router = APIRouter(prefix='/api/v1/system/http-guard', dependencies=[Depends(system_admin)])
Service = Annotated[object, Depends(guard_service)]
Rules = Annotated[list[Annotated[str, Field(max_length=100)]], Field(max_length=512)]
Mode = Literal['off', 'observe', 'enforce']


class PowSettings(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    profile: Literal['quick', 'standard', 'strict']
    capacity: int = Field(ge=16, le=10000)
    revision: int = Field(ge=0, le=2**53-1)


@router.get('/pow')
async def pow_settings(request: Request, response: Response):
    response.headers['Cache-Control'] = 'private, no-store'
    service = getattr(request.app.state, 'waf_pow', None)
    if service is None:
        return {'available': False}
    try:
        return await pool_status(service)
    except RedisError as exc:
        raise HTTPException(503, '暂时无法读取验证池') from exc


@router.put('/pow')
async def save_pow_settings(body: PowSettings, request: Request, response: Response):
    service = getattr(request.app.state, 'waf_pow', None)
    if service is None:
        raise HTTPException(409, '本部署尚未启用工作量验证')
    try:
        if not await set_pool_policy(service.redis, body.profile, body.capacity, body.revision):
            raise HTTPException(409, '配置已被其他管理员更新，请刷新后重试')
    except RedisError as exc:
        raise HTTPException(503, '验证池暂时无法保存配置') from exc
    return await pow_settings(request, response)


class Settings(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    mode: Mode
    revision: int = Field(ge=1, le=2**63 - 2)
    retention_days: int = Field(ge=1, le=365)
    rate_per_minute: int = Field(ge=0, le=1_000_000)
    block_sensitive_paths: bool
    allow_ips: Rules
    deny_ips: Rules
    risk_ips: Rules | None = None
    allow_countries: Rules
    deny_countries: Rules
    sqli_mode: Mode | None = None
    xss_mode: Mode | None = None
    business_content_profile: Literal['uniform', 'verified_business'] | None = None
    adaptive_enabled: bool | None = None
    anonymous_rate_per_minute: int | None = Field(None, ge=1, le=1_000_000)
    authenticated_rate_per_minute: int | None = Field(None, ge=1, le=1_000_000)
    managed_ips: list[dict] | None = Field(None, max_length=512, exclude=True)


class EventPolicy(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    revision: int = Field(ge=1, le=2**63 - 2)
    event_ids: list[Annotated[int, Field(ge=1, le=2**63 - 1)]] = Field(min_length=1, max_length=200)
    action: Literal['allow', 'deny']
    ttl_hours: Literal[0, 1, 24, 168] = 24


class RemovePolicy(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    revision: int = Field(ge=1, le=2**63 - 2)
    ip: str = Field(min_length=2, max_length=45)


class FingerprintRule(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, str_strip_whitespace=True)
    kind: Literal['ja3', 'ja4']
    value: str = Field(min_length=32, max_length=40)
    action: Literal['observe', 'challenge', 'block']
    confidence: Literal['low', 'medium', 'high']
    source: str = Field(min_length=1, max_length=64)
    reason: str = Field(min_length=1, max_length=200)
    ttl_hours: int = Field(ge=1, le=2160)


class FingerprintImport(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    rules: list[FingerprintRule] = Field(min_length=1, max_length=500)


class FingerprintRevision(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    revision: int = Field(ge=1, le=2**31 - 1)


class FingerprintUpdate(FingerprintRule, FingerprintRevision):
    pass


RuleId = Annotated[str, Path(pattern='^[0-9a-f]{32}$')]


def window(hours: int = 24):
    if hours != 0 and hours not in BUCKET_SECONDS:
        raise HTTPException(422, '请选择有效的统计时段')
    return hours


def storage_call(fn, *args):
    try:
        return fn(*args)
    except (OSError, sqlite3.Error) as error:
        raise HTTPException(503, 'HTTP 防护数据库暂时不可用') from error
    except (RevisionConflict, StaleFingerprintRule) as error:
        raise HTTPException(409, '策略已由其他管理员更新，请刷新后再提交') from error
    except ValueError as error:
        raise HTTPException(422, str(error)) from error


@router.get('/settings')
def settings(guard: Service):
    return http_guard_policy.current_policy(storage_call(guard.store.settings))


@router.put('/settings')
def save_settings(body: Settings, request: Request, guard: Service, admin=Depends(system_admin)):
    return storage_call(http_guard_policy.save, guard, body.revision, admin['username'],
                        body.model_dump(exclude={'revision'}, exclude_none=True),
                        guard.client_ip(request.scope), engine_status()['ready'])


@router.post('/event-policy')
def event_policy(body: EventPolicy, request: Request, guard: Service, admin=Depends(system_admin)):
    return storage_call(http_guard_policy.add_from_events, guard, body.revision, admin['username'],
                        body.event_ids, body.action, body.ttl_hours, guard.client_ip(request.scope))


@router.post('/remove-policy')
def remove_policy(body: RemovePolicy, request: Request, guard: Service, admin=Depends(system_admin)):
    return storage_call(http_guard_policy.remove, guard, body.revision, admin['username'], body.ip,
                        guard.client_ip(request.scope))


@router.get('/policy-history')
def policy_history(guard: Service):
    return storage_call(http_guard_policy.history, guard.store)


@router.get('/status')
def status(request: Request, guard: Service):
    ip = guard.client_ip(request.scope)
    state = guard.status()
    return {'client_ip': ip, 'geo': guard.geo.status(), 'engine': engine_status(),
            'runtime': {'queued': state['queued'], 'dropped': state['dropped'],
                        'write_errors': state['writer_errors'], 'settings_errors': state['settings_errors']}}


@router.post('/geoip/update')
def update_geoip(guard: Service):
    try:
        return guard.geo.update()
    except UpdateInProgress as error:
        raise HTTPException(409, 'GeoIP 正在更新，请稍后刷新') from error
    except (ValueError, OSError) as error:
        raise HTTPException(502, 'GeoIP 更新失败，请检查数据源连接及文件写入权限') from error


@router.get('/overview')
def overview(guard: Service, hours: int = Depends(window)):
    return storage_call(guard.store.overview, hours)


@router.get('/events')
def events(guard: Service, hours: int = Depends(window), ip: str = Query('', max_length=64),
           decision: Literal['', 'pass', 'observed', 'blocked', 'challenge'] = '',
           actor: str = Query('', max_length=160), reason: str = Query('', max_length=40),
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
    filters = {'country': country.upper(), 'asn': asn, 'method': method.strip().upper(),
               'route': route.strip(), 'status': status, 'user_agent': user_agent.strip(), 'ja3': ja3.strip().lower(),
               'ja4': ja4.strip().lower(), 'request_id': request_id.strip(), 'source': source.strip(),
               'fingerprint_source': fingerprint_source.strip(), 'rule_id': rule_id.strip(), 'pow_outcome': pow_outcome.strip()}
    return storage_call(guard.store.events, hours, ip, decision, before, limit, actor.strip(), reason, status_group,
                        start, end, filters, network)


def prepare_fingerprint(rule, request):
    data = rule.model_dump(exclude={'revision'})
    data['value'] = storage_call(fingerprint_value, rule.kind, rule.value)
    if rule.action == 'block':
        if rule.confidence != 'high':
            raise HTTPException(422, '拦截规则需要管理员确认高置信度')
        if data['value'] == getattr(request.state, 'waf_' + rule.kind, ''):
            raise HTTPException(422, '拦截规则包含你当前的 TLS 指纹')
    return data


@router.get('/fingerprints')
def fingerprints(guard: Service, provider: Literal['local', 'sslbl'] = 'local',
                 before: str = Query('', max_length=40, pattern='^[a-z0-9-]*$'),
                 limit: int = Query(30, ge=1, le=100)):
    return storage_call(guard.store.intel.listing, provider, before, limit)


@router.post('/fingerprints')
def add_fingerprint(body: FingerprintRule, request: Request, guard: Service, admin=Depends(system_admin)):
    return storage_call(guard.store.intel.save_local, [prepare_fingerprint(body, request)], admin['username'])


@router.post('/fingerprints/import')
def import_fingerprints(body: FingerprintImport, request: Request, guard: Service, admin=Depends(system_admin)):
    return storage_call(guard.store.intel.save_local, [prepare_fingerprint(rule, request) for rule in body.rules],
                        admin['username'])


@router.post('/fingerprints/refresh-sslbl')
def refresh_sslbl(guard: Service, admin=Depends(system_admin)):
    try:
        return guard.store.intel.refresh_feed(admin['username'])
    except UpdateInProgress as error:
        raise HTTPException(409, 'SSLBL 情报正在同步，请稍后刷新') from error
    except (OSError, ValueError) as error:
        raise HTTPException(502, 'SSLBL 情报暂时无法下载或解析') from error
    except sqlite3.Error as error:
        raise HTTPException(503, 'HTTP 防护数据库暂时不可用') from error


@router.put('/fingerprints/{identifier}')
def edit_fingerprint(identifier: RuleId, body: FingerprintUpdate, request: Request, guard: Service,
                     admin=Depends(system_admin)):
    return storage_call(guard.store.intel.save_local, [prepare_fingerprint(body, request)], admin['username'],
                        (identifier, body.revision))


@router.delete('/fingerprints/{identifier}')
def delete_fingerprint(identifier: RuleId, guard: Service, revision: int = Query(ge=1, le=2**31 - 1)):
    return storage_call(guard.store.intel.delete_local, identifier, revision)
