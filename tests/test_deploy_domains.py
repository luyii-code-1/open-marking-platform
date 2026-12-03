import json
import socket

import pytest

from deploy.deploy_cloud import deployment_domains, domain_override, https_connect_address, proxy_caddyfile, set_environment


def test_domain_configuration_preserves_old_host_until_explicit_retirement():
    active = {'OMP_DOMAIN': 'old.example.net', 'OMP_DOMAIN_ALIASES': 'saved.example.org'}
    assert deployment_domains(active) == (
        ('old.example.net', 'saved.example.org'), ('old.example.net', 'saved.example.org'),
    )
    assert deployment_domains(active, primary='Next.Example.com.')[-1] == (
        'next.example.com', 'old.example.net', 'saved.example.org',
    )
    assert deployment_domains(active, primary='Next.Example.com.', aliases='')[-1] == ('next.example.com',)
    assert deployment_domains(active, aliases='one.example.net,two.example.org,one.example.net')[-1] == (
        'old.example.net', 'one.example.net', 'two.example.org',
    )
    with pytest.raises(ValueError):
        deployment_domains(active, aliases='*.example.org')
    with pytest.raises(ValueError):
        deployment_domains(active, primary='')


def test_proxy_configuration_updates_only_the_managed_site():
    original = (
        b'{\r\n  default_sni {$OMP_DOMAIN:localhost}\r\n}\r\n\r\n'
        b'{$OMP_DOMAIN:localhost} { # managed\r\n  reverse_proxy custom:8000\r\n}\r\n'
    )
    updated = proxy_caddyfile(original)
    assert updated == original.replace(b'} { # managed', b'} {$OMP_CADDY_ALIASES} { # managed')
    assert proxy_caddyfile(updated) == updated
    with pytest.raises(RuntimeError):
        proxy_caddyfile(updated + original)

    generated = json.loads(domain_override(('old.example.net', 'one.example.org', 'two.example.org')))['services']
    api = generated['api']['environment']
    proxy = generated['proxy']['environment']
    assert api['OMP_DOMAIN'] == proxy['OMP_DOMAIN'] == 'old.example.net'
    assert api['OMP_DOMAIN_ALIASES'] == proxy['OMP_DOMAIN_ALIASES'] == 'one.example.org,two.example.org'
    assert proxy['OMP_CADDY_ALIASES'] == 'one.example.org two.example.org'
    assert api['OMP_HTTPS_PROBE_TARGET'] == 'proxy'


def test_release_dotenv_preserves_unrelated_values():
    current = "PORT=5432\nSECRET='a # value'\n export OMP_DOMAIN = 'old.example.net' \nOMP_RP_ID=unchanged.example.net\n"
    updated = set_environment(current, {'OMP_DOMAIN': 'next.example.org', 'OMP_DOMAIN_ALIASES': ''})
    assert updated == (
        "PORT=5432\nSECRET='a # value'\nOMP_RP_ID=unchanged.example.net\n"
        "OMP_DOMAIN=next.example.org\nOMP_DOMAIN_ALIASES=\n"
    )


def test_https_override_scopes_resolution_to_configured_hosts_and_port(monkeypatch):
    def resolver(host, port, *_args, **_kwargs):
        return host, port

    monkeypatch.setattr(socket, 'getaddrinfo', resolver)
    with https_connect_address('192.0.2.10', ('old.example.net', 'next.example.net')):
        assert socket.getaddrinfo('old.example.net', 443) == ('192.0.2.10', 443)
        assert socket.getaddrinfo(b'next.example.net', 443) == ('192.0.2.10', 443)
        assert socket.getaddrinfo('old.example.net', 22) == ('old.example.net', 22)
        assert socket.getaddrinfo('other.example.net', 443) == ('other.example.net', 443)
    assert socket.getaddrinfo is resolver
