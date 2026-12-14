"""Trusted source attribution and asynchronous access logs for the application."""
from bisect import bisect_right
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
from starlette.routing import Mount

from .geoip import GeoIP
from ..user_agent_tracker import record_user_agent
from ..web_static import WebStaticFiles
from .access_store import DEFAULT_RETENTION_DAYS, AccessStore


log = logging.getLogger(__name__)
_HOST = re.compile(r'(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.?$')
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


class AccessLog:
    def __init__(self, root):
        self.root = root
        self.store = AccessStore(root)
        self.geo = GeoIP(root)
        self.retention_days = DEFAULT_RETENTION_DAYS
        self._proxies = Networks(())
        self._proxy_entries = os.getenv('OMP_HTTP_TRUSTED_PROXIES', '').split(',')
        self.static_paths = set()
        self._events = queue.Queue(maxsize=4096)
        self._stop = threading.Event()
        self._thread = self._updater = None
        self._dropped = self._write_errors = self._settings_errors = 0

    def start(self):
        self._maintain(refresh_proxies=True)
        self._updater = threading.Thread(target=self._refresh_loop, name='omp-access-config', daemon=True)
        self._thread = threading.Thread(target=self._run, name='omp-access-log', daemon=True)
        self._updater.start()
        self._thread.start()

    def prepare_routes(self, app):
        self.static_paths = {route.path + path for route in app.routes
                             if isinstance(route, Mount) and isinstance(route.app, WebStaticFiles)
                             for path in route.app.files}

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

    def _maintain(self, refresh_proxies):
        try:
            self.geo.refresh()
            self.retention_days = self.store.settings()['retention_days']
        except Exception:
            self._settings_errors += 1
            log.exception('访问日志配置读取失败')
        if refresh_proxies:
            self._refresh_proxies()

    def _refresh_proxies(self):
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
        while not self._stop.wait(60):
            self._maintain(refresh_proxies=True)

    def _run(self):
        next_purge = 0
        last_retention = None
        while True:
            now = time.monotonic()
            retention = self.retention_days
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
                    log.exception('HTTP 访问日志写入失败')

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

    def _country(self, ip):
        if not ip or self.geo is None:
            return ''
        try:
            return self.geo.country(ip) or ''
        except Exception:
            return ''



class AccessLogMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope['type'] not in ('http', 'websocket'):
            return await self.app(scope, receive, send)
        access = getattr(scope['app'].state, 'access_log', None)
        if access is None:
            return await self.app(scope, receive, send)
        ip = access.client_ip(scope)
        state = scope.setdefault('state', {})
        state['access_client_ip'] = ip
        if ip in ('127.0.0.1', '::1'):
            return await self.app(scope, receive, send)
        started = time.monotonic()
        request_id = str(uuid4())
        method = scope.get('method', 'WS')
        status = 500
        byte_count = 0
        length = 0

        async def count(message):
            nonlocal status, byte_count, length
            kind = message['type']
            if kind in ('http.response.start', 'websocket.http.response.start'):
                status = message['status']
                headers = list(message.get('headers', ()))
                headers.append((b'x-request-id', request_id.encode('ascii')))
                message = {**message, 'headers': headers}
                if 'http.response.pathsend' in scope.get('extensions', {}):
                    for key, value in headers:
                        if key == b'content-length' and value.isdigit() and len(value) <= 20:
                            length = int(value)
            elif kind == 'http.response.body':
                byte_count += len(message.get('body', b''))
            elif kind == 'http.response.pathsend':
                byte_count += length
            elif kind == 'websocket.accept':
                status = 101
            elif kind == 'websocket.close' and status == 500:
                status = 403
            await send(message)

        try:
            return await self.app(scope, receive, count)
        finally:
            route = getattr(scope.get('route'), 'path', None)
            if not route and scope['path'] in _WEB_ENTRY_PATHS:
                route = scope['path']
            if not route and method in ('GET', 'HEAD') and scope['path'] in access.static_paths:
                route = '<static>'
            user_agent = Headers(scope=scope).get('user-agent', '')
            if state.get('actor_kind') == 'user' and state.get('actor') and user_agent:
                record_user_agent(state['actor'], user_agent)
            if not state.get('activity_heartbeat'):
                access.offer({
                    'ts': time.time(), 'ip': ip, 'country': access._country(ip), 'asn': access.geo.asn(ip),
                    'method': method[:16], 'route': (route or '<unmatched>')[:256], 'status': status,
                    'duration_ms': round((time.monotonic() - started) * 1000, 2), 'bytes_out': byte_count,
                    'request_id': request_id, 'user_agent': ''.join(ch for ch in user_agent[:400] if ch.isprintable()),
                    'actor': state.get('actor') or '', 'actor_label': state.get('actor_label') or '',
                    'actor_kind': state.get('actor_kind') or '', 'decision': 'pass', 'reason': '',
                })
