"""HTTP source policy and bounded, asynchronous access metrics."""
from bisect import bisect_right
from collections import OrderedDict
from dataclasses import dataclass
from ipaddress import collapse_addresses, ip_address, ip_network, IPv6Address, IPv6Network
import logging
import os
import queue
import re
import socket
import threading
import time
from uuid import uuid4

from starlette.datastructures import Headers
from starlette.responses import JSONResponse

from .http_geoip import GeoIP
from .http_guard_adaptive import AdaptiveLimiter, RouteIndex, credential, verify
from .http_guard_inspection import business_fields, engine_status, inspect_request
from .http_guard_store import DEFAULT_SETTINGS, GuardStore
from .waf_pow_gate import POW_ENDPOINTS, elevated_user_agent, needs_proof, required_response


log = logging.getLogger(__name__)
_SENSITIVE = re.compile(
    r'(?:^|/)(?:\.(?:git|svn|hg)(?:/|$)|\.env(?:[./]|$)|'
    r'\.aws/(?:credentials|config)(?:/|$)|\.ssh/(?:id_[^/]+|authorized_keys)(?:/|$))',
    re.IGNORECASE | re.ASCII,
)
_HOST = re.compile(r'(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.?$')
_EDGE_FORMATS = {'x-omp-ja3': re.compile(r'[0-9a-f]{32}'),
                 'x-omp-ja4': re.compile(r'[a-z0-9]{10}_[0-9a-f]{12}_[0-9a-f]{12}'),
                 'x-omp-request-id': re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')}
_WEB_ENTRY_PATHS = frozenset({'/', '/index.html', '/scanner.html', '/worker.js', '/version.json', '/manifest.webmanifest'})


def _network(text):
    if '%' in text:
        raise ValueError('不支持带接口标识的地址')
    net = ip_network(text, strict=False)
    if isinstance(net, IPv6Network) and net.prefixlen >= 96 and net.network_address.ipv4_mapped:
        return ip_network((net.network_address.ipv4_mapped, net.prefixlen - 96))
    return net


def _address(text):
    try:
        if '%' in text:
            return None
        parsed = ip_address(text)
        return (parsed.ipv4_mapped or parsed) if isinstance(parsed, IPv6Address) else parsed
    except (ValueError, TypeError):
        return None


def validate_settings(settings):
    if not isinstance(settings, dict):
        raise ValueError('无效的安全设置')
    result = {key: settings.get(key, default) for key, default in DEFAULT_SETTINGS.items()}
    if result['mode'] not in ('off', 'observe', 'enforce'):
        raise ValueError('请选择有效的防护模式')
    for key in ('sqli_mode', 'xss_mode'):
        if result[key] not in ('off', 'observe', 'enforce'):
            raise ValueError('请选择有效的内容检测模式')
    if result['business_content_profile'] not in ('uniform', 'verified_business'):
        raise ValueError('请选择有效的业务内容检测策略')
    managed = result['managed_ips']
    if not isinstance(managed, list) or len(managed) > 512:
        raise ValueError('精确 IP 策略最多可保留 512 项')
    exact = {}
    for item in managed:
        if (not isinstance(item, dict) or item.get('action') not in ('allow', 'deny')
                or type(item.get('expires')) is not int or item['expires'] < 0):
            raise ValueError('精确 IP 策略无效')
        address = _address(item.get('ip'))
        if address is None:
            raise ValueError('精确 IP 策略包含无效地址')
        exact[str(address)] = {'ip': str(address), 'action': item['action'], 'expires': item['expires']}
    result['managed_ips'] = list(exact.values())
    for key, low, high in [('retention_days', 1, 365), ('rate_per_minute', 0, 1000000),
                           ('anonymous_rate_per_minute', 1, 1000000), ('authenticated_rate_per_minute', 1, 1000000)]:
        if type(result[key]) is not int or not low <= result[key] <= high:
            raise ValueError(f'{key} 需要介于 {low} 和 {high} 之间的整数')
    if type(result['block_sensitive_paths']) is not bool:
        raise ValueError('敏感路径防护需要布尔值')
    if type(result['adaptive_enabled']) is not bool:
        raise ValueError('动态限流开关需要布尔值')
    for key in ('allow_ips', 'deny_ips', 'risk_ips', 'allow_countries', 'deny_countries'):
        items = result[key]
        if not isinstance(items, list) or len(items) > 512:
            raise ValueError('每份规则列表最多包含 512 项')
        validated = {}
        for item in items:
            if not isinstance(item, str) or not item.strip() or len(item) > 100:
                raise ValueError('规则中包含无效的地址或国家代码')
            value = item.strip()
            if key.endswith('_ips'):
                try:
                    network = _network(value)
                except ValueError as exc:
                    raise ValueError(f'无效的 IP 地址或 CIDR 网段：{value}') from exc
                value = str(network.network_address) if network.prefixlen == network.max_prefixlen else str(network)
            else:
                if len(value) != 2 or not value.isascii() or not value.isalpha():
                    raise ValueError(f'无效的两位国家代码：{value}')
                value = value.upper()
            validated[value] = None
        result[key] = list(validated)
    return result


class Networks:
    """Binary search over disjoint, merged IPv4 and IPv6 address ranges."""
    def __init__(self, networks):
        self.ranges = {}
        networks = tuple(networks)
        for version in (4, 6):
            merged = list(collapse_addresses(net for net in networks if net.version == version))
            self.ranges[version] = ([int(net.network_address) for net in merged],
                                    [int(net.broadcast_address) for net in merged])

    def contains(self, address):
        if address is None:
            return False
        starts, ends = self.ranges[address.version]
        number = int(address)
        index = bisect_right(starts, number) - 1
        return index >= 0 and number <= ends[index]


@dataclass(frozen=True)
class Policy:
    mode: str
    retention_days: int
    allow_ips: Networks
    deny_ips: Networks
    risk_ips: Networks
    allow_countries: frozenset
    deny_countries: frozenset
    rate_per_minute: int
    block_sensitive_paths: bool
    sqli_mode: str
    xss_mode: str
    managed_ips: dict
    business_content_profile: str
    adaptive_enabled: bool
    anonymous_rate_per_minute: int
    authenticated_rate_per_minute: int

    @classmethod
    def compile(cls, settings):
        values = validate_settings(settings)
        for key in ('allow_ips', 'deny_ips', 'risk_ips'):
            values[key] = Networks(_network(item) for item in values[key])
        for key in ('allow_countries', 'deny_countries'):
            values[key] = frozenset(values[key])
        values['managed_ips'] = {ip_address(row['ip']): row for row in values['managed_ips']}
        return cls(**values)

    def source(self, address, country):
        exact = self.managed_ips.get(address)
        if exact and exact['expires'] and exact['expires'] <= time.time():
            exact = None
        if self.allow_ips.contains(address) or (exact and exact['action'] == 'allow'):
            return '', True
        if self.deny_ips.contains(address) or (exact and exact['action'] == 'deny'):
            return 'deny_ip', False
        if country in self.deny_countries:
            return 'deny_country', False
        if self.allow_countries and country not in self.allow_countries:
            return 'country_not_allowed', False
        return '', False


class Guard:
    def __init__(self, root):
        self.root = root
        self.store = GuardStore(root)
        self.geo = GeoIP(root)
        self.policy = Policy.compile(DEFAULT_SETTINGS)
        self._settings = None
        self._reload_lock = threading.Lock()
        self._proxies = Networks(())
        self._proxy_entries = os.getenv('OMP_HTTP_TRUSTED_PROXIES', '').split(',')
        self._rates = OrderedDict()
        self._rate_minute = None
        self._rate_lock = threading.Lock()
        self.routes = None
        self.adaptive = AdaptiveLimiter()
        self._events = queue.Queue(maxsize=4096)
        self._stop = threading.Event()
        self._thread = None
        self._updater = None
        self._dropped = self._write_errors = self._settings_errors = 0

    def start(self):
        self._maintain(refresh_proxies=True)
        self._updater = threading.Thread(target=self._refresh_loop, name='omp-http-policy', daemon=True)
        self._thread = threading.Thread(target=self._run, name='omp-http-guard', daemon=True)
        self._updater.start()
        self._thread.start()

    def prepare_routes(self, app):
        self.routes = RouteIndex(app)

    def close(self):
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=8)
        if self._updater:
            self._updater.join(timeout=1)
        if not self._updater or not self._updater.is_alive():
            self.geo.close()

    def status(self):
        return {'queued': self._events.qsize(), 'dropped': self._dropped,
                'writer_errors': self._write_errors, 'settings_errors': self._settings_errors}

    def reload(self):
        with self._reload_lock:
            settings = self.store.settings()
            if settings != self._settings:
                policy = Policy.compile(settings)
                if self.policy.rate_per_minute != policy.rate_per_minute:
                    with self._rate_lock:
                        self._rates.clear()
                if (self.policy.adaptive_enabled, self.policy.anonymous_rate_per_minute, self.policy.authenticated_rate_per_minute) != (
                        policy.adaptive_enabled, policy.anonymous_rate_per_minute, policy.authenticated_rate_per_minute):
                    self.adaptive = AdaptiveLimiter()
                self.policy = policy
                self._settings = settings

    def _maintain(self, refresh_proxies):
        try:
            self.reload()
        except Exception:
            self._settings_errors += 1
            if self._settings_errors == 1:
                log.exception('HTTP 防护设置读取失败')
        policy = self.policy
        if policy.mode != 'off' and (policy.sqli_mode != 'off' or policy.xss_mode != 'off'):
            engine_status()
        try:
            self.geo.refresh()
        except Exception:
            self._settings_errors += 1
            if self._settings_errors == 1:
                log.exception('GeoIP 加载失败')
        try:
            self.store.refresh_intelligence()
        except Exception:
            self._settings_errors += 1
            if self._settings_errors == 1:
                log.exception('TLS 指纹规则读取失败')
        if refresh_proxies:
            networks = []
            for entry in self._proxy_entries:
                entry = entry.strip()
                if not entry:
                    continue
                try:
                    networks.append(_network(entry))
                    continue
                except ValueError:
                    if not _HOST.fullmatch(entry):
                        continue
                try:
                    for answer in socket.getaddrinfo(entry, None, type=socket.SOCK_STREAM):
                        addr = _address(answer[4][0])
                        if addr is not None:
                            networks.append(ip_network(addr))
                except OSError:
                    log.warning('可信代理域名解析失败：%s', entry)
            self._proxies = Networks(networks)

    def _refresh_loop(self):
        next_dns = time.monotonic() + 60
        while not self._stop.wait(2):
            now = time.monotonic()
            self._maintain(now >= next_dns)
            if now >= next_dns:
                next_dns = now + 60

    def _run(self):
        next_purge = 0
        last_retention = None
        while True:
            now = time.monotonic()
            retention = self.policy.retention_days
            if not self._stop.is_set() and (now >= next_purge or retention != last_retention):
                try:
                    self.store.purge(retention)
                    next_purge = now + 3600
                except Exception:
                    self._write_errors += 1
                    next_purge = now + 60
                last_retention = retention
            try:
                event = self._events.get(timeout=0.2)
            except queue.Empty:
                if self._stop.is_set():
                    return
                continue
            batch = [event]
            deadline = time.monotonic() + 0.2
            while len(batch) < 256:
                try:
                    remaining = max(0, deadline - time.monotonic())
                    batch.append(self._events.get(timeout=0 if self._stop.is_set() else remaining))
                except queue.Empty:
                    break
            try:
                self.store.append(batch)
            except Exception:
                self._write_errors += 1
                self._dropped += len(batch)
                if self._write_errors == 1:
                    log.exception('HTTP 安全日志写入失败')

    def offer(self, event):
        try:
            self._events.put_nowait(event)
        except queue.Full:
            self._dropped += 1

    def _client_address(self, scope):
        client = scope.get('client')
        peer = _address(client[0]) if client else None
        if not self._proxies.contains(peer):
            return peer
        # Trust only hops vouched for by the peer on their right. Multiple XFF
        # header instances are equivalent to a single comma-delimited chain.
        address = peer
        for key, value in reversed(scope.get('headers', [])):
            if key.lower() != b'x-forwarded-for':
                continue
            for hop in reversed(value.split(b',')):
                if not self._proxies.contains(address):
                    return address
                try:
                    address = _address(hop.strip().decode('ascii'))
                except UnicodeDecodeError:
                    return None
                if address is None:
                    return None
        return address

    def client_ip(self, scope):
        address = self._client_address(scope)
        return str(address) if address is not None else ''

    def edge_fields(self, scope):
        headers = Headers(scope=scope)
        result = {'ja3': '', 'ja4': '', 'fingerprint_source': '', 'request_id': str(uuid4()),
                  'user_agent': ''.join(ch for ch in headers.get('user-agent', '')[:512] if ch.isprintable())}
        client = scope.get('client')
        if not client or not self._proxies.contains(_address(client[0])):
            return result
        for header, pattern in _EDGE_FORMATS.items():
            values = headers.getlist(header)
            if len(values) == 1 and pattern.fullmatch(values[0]):
                result[header[6:].replace('-', '_')] = values[0]
        if result['ja3'] or result['ja4']:
            result['fingerprint_source'] = 'caddy'
        return result

    def _country(self, ip):
        if not ip or self.geo is None:
            return ''
        try:
            return self.geo.country(ip) or ''
        except Exception:
            return ''

    def source_reason(self, settings, ip):
        return Policy.compile(settings).source(_address(ip), self._country(ip))[0]

    def _over_limit(self, ip, limit):
        minute = int(time.monotonic() // 60)
        with self._rate_lock:
            if minute != self._rate_minute:
                self._rates.clear()
                self._rate_minute = minute
            if ip not in self._rates and len(self._rates) >= 65536:
                self._rates.popitem(last=False)
            count = self._rates.get(ip, 0) + 1
            self._rates[ip] = count
            self._rates.move_to_end(ip)
        return count > limit

    def evaluate(self, scope, policy):
        address = self._client_address(scope)
        ip = str(address) if address is not None else ''
        country = self._country(ip)
        if (scope['type'] == 'http' and scope['method'] == 'GET' and scope['path'] == '/api/v1/health'
                and address is not None and address.is_loopback
                and not any(name.lower() == b'x-forwarded-for' for name, _ in scope.get('headers', []))):
            # The container's local readiness check must keep working when an
            # administrator limits traffic by country or source network.
            scope.setdefault('state', {})['http_guard_rate_exempt'] = True
            return ip, country, ''
        reason, allowed = policy.source(address, country)
        if allowed:
            scope.setdefault('state', {})['http_guard_rate_exempt'] = True
        if not allowed and not reason:
            if policy.block_sensitive_paths and _SENSITIVE.search(scope['path']):
                reason = 'sensitive_path'
            elif policy.rate_per_minute and self._over_limit(ip, policy.rate_per_minute):
                reason = 'rate_limit'
        return ip, country, reason

    async def adaptive_check(self, scope, policy, ip):
        method, path = scope['method'], scope['path']
        state = scope.setdefault('state', {})
        adaptive = policy.adaptive_enabled and not state.get('http_guard_rate_exempt')
        content = (policy.business_content_profile == 'verified_business'
                   and (policy.sqli_mode != 'off' or policy.xss_mode != 'off')
                   and business_fields(method, path))
        if not adaptive and not content:
            return '', 0
        if self.routes is None:
            self.prepare_routes(scope['app'])
        if adaptive and self.routes.resource(method, path):
            kind, key, rate = 'resource', ip, min(policy.anonymous_rate_per_minute * 20, 1000000)
        else:
            credentials = credential(scope, self.routes)
            if credentials is not None:
                if adaptive:
                    return await self.adaptive.credentials(scope, credentials, ip, policy)
                await verify(scope, credentials)
            if not adaptive:
                return '', 0
            kind, key, rate = 'anonymous', ip, policy.anonymous_rate_per_minute
        retry = self.adaptive.check(kind, key, rate)
        return (f'adaptive_{kind}', retry) if retry else ('', 0)


class HttpGuardMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope['type'] not in ('http', 'websocket'):
            return await self.app(scope, receive, send)
        guard = getattr(scope['app'].state, 'http_guard', None)
        pow_service = getattr(scope['app'].state, 'waf_pow', None)
        if guard is None or (guard.policy.mode == 'off' and pow_service is None):
            return await self.app(scope, receive, send)
        policy = guard.policy
        started = time.monotonic()
        method = scope.get('method', 'WS')
        state = scope.setdefault('state', {})
        edge = guard.edge_fields(scope)
        state.update(waf_ja3=edge['ja3'], waf_ja4=edge['ja4'])
        if policy.mode == 'off':
            ip = guard.client_ip(scope)
            country, reason = guard._country(ip), ''
        else:
            ip, country, reason = guard.evaluate(scope, policy)
        blocked = bool(reason) and policy.mode == 'enforce'
        source, rule_id = ('source_policy' if reason else ''), ''
        fingerprint = (guard.store.match_fingerprint(edge['ja3'], edge['ja4'])
                       if policy.mode != 'off' and (edge['ja3'] or edge['ja4']) else None)
        if fingerprint and not blocked:
            reason, source, rule_id = 'tls_fingerprint', fingerprint['source'], str(fingerprint['id'])
            blocked = fingerprint['action'] == 'block' and policy.mode == 'enforce'
        risk_ip = policy.risk_ips.contains(_address(ip))
        risk_ua = elevated_user_agent(edge['user_agent'])
        risk_tls = bool(fingerprint and fingerprint['action'] in ('challenge', 'block'))
        state.update(pow_ip=ip, pow_tier='elevated' if risk_ip or risk_ua or risk_tls else 'standard')

        def record(status, bytes_out, challenged=False):
            if ip in ('127.0.0.1', '::1'):
                return
            if method == 'WS':
                route = '/api/v1/events' if scope['path'] == '/api/v1/events' else '<unmatched>'
            else:
                route = getattr(scope.get('route'), 'path', None)
                if not route and scope['path'] in _WEB_ENTRY_PATHS:
                    route = scope['path']
                if not route and guard.routes is not None:
                    _, route = guard.routes.match(method, scope['path'])
                    if not route and guard.routes.resource(method, scope['path']):
                        prefix = scope['path'].split('/', 2)[1]
                        route = f'/{prefix}/{{file}}' if '/' in scope['path'][1:] else '<static>'
            pow_outcome = state.get('pow_result', '')
            if status == 422 and route in POW_ENDPOINTS and not pow_outcome:
                pow_outcome = 'failed'
            guard.offer({**edge, 'ts': time.time(), 'ip': ip, 'country': country, 'asn': guard.geo.asn(ip),
                         'method': method[:16], 'route': (route or ('<blocked>' if blocked else '<unmatched>'))[:256],
                         'status': status, 'duration_ms': round((time.monotonic() - started) * 1000, 2),
                         'bytes_out': bytes_out, 'source': source, 'rule_id': rule_id,
                         'decision': 'blocked' if blocked else 'challenge' if challenged else 'observed' if reason else 'pass',
                         'reason': reason, 'pow_outcome': pow_outcome, 'actor': state.get('actor') or '',
                         'actor_label': state.get('actor_label') or '', 'actor_kind': state.get('actor_kind') or ''})

        if method == 'WS':
            challenged = bool(not blocked and pow_service and await needs_proof(pow_service, scope, guard.routes))
            if challenged:
                state['pow_result'] = 'required'
                reason, source = 'pow_required', 'pow'
            record(403 if blocked or challenged else 101, 0, challenged)
            if blocked:
                return await send({'type': 'websocket.close', 'code': 1008})
            if challenged:
                if (await receive())['type'] == 'websocket.connect':
                    await send({'type': 'websocket.accept'})
                    await send({'type': 'websocket.close', 'code': 4403})
                return
            return await self.app(scope, receive, send)
        retry = 0
        if (not blocked and policy.mode != 'off'
                and (policy.adaptive_enabled or policy.business_content_profile == 'verified_business')):
            limit_reason, retry = await guard.adaptive_check(scope, policy, ip)
            if limit_reason:
                reason, source, rule_id = limit_reason, 'rate_limit', ''
                blocked = policy.mode == 'enforce'
        challenged = bool(not blocked and pow_service and await needs_proof(pow_service, scope, guard.routes))
        if challenged:
            state['pow_result'] = 'required'
            if not fingerprint:
                reason = 'risk_ip' if risk_ip else 'risk_user_agent' if risk_ua else 'pow_required'
                source = 'pow'
        if (not blocked and not challenged and policy.mode != 'off'
                and (policy.sqli_mode != 'off' or policy.xss_mode != 'off')):
            match, receive = await inspect_request(scope, receive, policy)
            if match in ('sqli', 'xss'):
                mode = policy.sqli_mode if match == 'sqli' else policy.xss_mode
                if not reason or (policy.mode == 'enforce' and mode == 'enforce'):
                    reason, blocked = match, policy.mode == 'enforce' and mode == 'enforce'
                    source, rule_id = 'content', ''
            elif match and not reason:
                reason, source = match, 'content'
        status = 500
        bytes_out = 0
        content_length = 0

        async def send_counted(message):
            nonlocal status, bytes_out, content_length
            if message['type'] == 'http.response.start':
                headers = list(message.get('headers', ()))
                headers.append((b'x-request-id', edge['request_id'].encode('ascii')))
                message = {**message, 'headers': headers}
            await send(message)
            if message['type'] == 'http.response.start':
                status = message['status']
                if 'http.response.pathsend' in scope.get('extensions', {}):
                    for name, value in message.get('headers', ()):
                        if name == b'content-length' and value.isdigit() and len(value) <= 20:
                            content_length = int(value)
            elif message['type'] == 'http.response.body':
                bytes_out += len(message.get('body', b''))
            elif message['type'] == 'http.response.pathsend':
                bytes_out += content_length

        try:
            if blocked:
                code = 429 if reason == 'rate_limit' or retry else 403
                headers = {'Cache-Control': 'no-store'}
                if retry:
                    headers['Retry-After'] = str(retry)
                response = JSONResponse({'detail': '请求过于频繁' if code == 429 else '请求被防护策略拦截'},
                                        status_code=code, headers=headers)
                return await response(scope, receive, send_counted)
            if challenged:
                return await required_response(scope)(scope, receive, send_counted)
            return await self.app(scope, receive, send_counted)
        finally:
            # A route template never includes arbitrary submitted paths, query
            # strings or the archive download ticket occupying a path segment.
            record(status, bytes_out, challenged)
