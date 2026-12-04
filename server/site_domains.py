"""Public HTTPS names declared by the deployment."""

import os
import re
from ipaddress import IPv4Address


_LABEL = re.compile(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?')


def normalize_domain(value: str) -> str:
    """Return a canonical bare hostname usable in an HTTPS origin."""
    if not isinstance(value, str):
        raise ValueError('需要域名')
    name = value.strip().lower().rstrip('.')
    if name == 'localhost':
        return name
    if all(character in '0123456789.' for character in name):
        return str(IPv4Address(name))
    if not name.isascii() or len(name) > 253 or '.' not in name or not all(
        _LABEL.fullmatch(label) for label in name.split('.')
    ):
        raise ValueError('请输入完整域名，例如 marking.example.com')
    return name


def cdn_domain(environ=None) -> str:
    settings = os.environ if environ is None else environ
    value = settings.get('OMP_CDN_DOMAIN', '').strip()
    return normalize_domain(value) if value else ''


def configured_domains(environ=None) -> tuple[str, ...]:
    """The first entry is the deployment default, followed by its accepted aliases."""
    settings = os.environ if environ is None else environ
    primary = normalize_domain(settings.get('OMP_DOMAIN') or 'localhost')
    aliases = re.split(r'[\s,]+', settings.get('OMP_DOMAIN_ALIASES', '').strip())
    edge = cdn_domain(settings)
    domains = [primary, *(normalize_domain(alias) for alias in aliases if alias)]
    if edge:
        domains.append(edge)
    return tuple(dict.fromkeys(domains))


def configured_origins(environ=None) -> tuple[str, ...]:
    return tuple('https://' + domain for domain in configured_domains(environ))


def loopback_origin(url) -> str:
    """Keep local Vite and API development on their actual loopback origin."""
    try:
        host, port = url.hostname, url.port
    except ValueError:
        host, port = None, None
    if host not in ('localhost', '127.0.0.1', '::1'):
        return 'http://localhost:8000'
    address = '[::1]' if host == '::1' else host
    if port:
        address += f':{port}'
    return ('https://' if url.scheme == 'https' else 'http://') + address
