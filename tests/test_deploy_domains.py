import json
import socket

import pytest
from deploy.cdn_origin_credentials import initialize

from deploy.deploy_cloud import cdn_configuration, deployment_domains, domain_override, https_connect_address, proxy_caddyfile, set_environment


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


def test_edge_origin_is_independent_of_direct_tls_and_survives_releases():
    direct=('marking.example.com','old.example.com')
    public,wire_host=cdn_configuration({},direct,'Intl.Example.net.')
    assert (public,wire_host)==('intl.example.net',direct[0])
    active={'OMP_DOMAIN':direct[0],'OMP_DOMAIN_ALIASES':direct[1],'OMP_CDN_DOMAIN':public,
            'OMP_CDN_ORIGIN_HOST':wire_host}
    assert deployment_domains(active)==(direct,direct)
    assert cdn_configuration(active,('next.example.com',))==(public,wire_host)
    assert cdn_configuration(active,direct,'')==('','')
    with pytest.raises(ValueError):
        cdn_configuration(active,direct,direct[1])
    with pytest.raises(ValueError):
        cdn_configuration(active,direct,'bad.example:8088')
    generated=json.loads(domain_override(direct,public,wire_host))['services']
    assert generated['proxy']['ports']==['8088:8088/tcp']
    assert '/opt/openmarkingplatform/cdn-validation/intl.example.net:/srv/edge-validation:ro' in generated['proxy']['volumes']
    assert generated['api']['environment']['OMP_CDN_DOMAIN']==public
    assert generated['proxy']['environment']['OMP_CADDY_ALIASES']==direct[1]
    assert generated['proxy']['environment']['OMP_CDN_ORIGIN_HOST']==wire_host
    assert all(generated[name]['environment']['OMP_CDN_ORIGIN_TOKEN']=='' for name in ('api','worker','scheduler'))
    assert not json.loads(domain_override(direct))['services']['proxy'].get('ports')


def test_cdn_credential_migrates_unpublished_candidate_and_survives_retries(tmp_path):
    public='intl.example.net'
    active=tmp_path/'releases'/'old'
    failed=tmp_path/'releases'/'candidate'
    active.mkdir(parents=True)
    (active/'.env').write_text('OMP_CDN_DOMAIN=\n')
    failed.mkdir()
    known='a'*43
    (failed/'.env').write_text(f'OMP_CDN_DOMAIN={public}\nOMP_CDN_ORIGIN_TOKEN={known}\n')
    initialize(tmp_path,active,public)
    credential=tmp_path/'cdn-origin-credentials'/public
    assert credential.read_text().strip()==known
    (failed/'.env').unlink()
    initialize(tmp_path,active,public)
    assert credential.read_text().strip()==known
    other='alt.example.net'
    initialize(tmp_path,active,other)
    assert (credential.parent/other).read_text()!=credential.read_text()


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


def test_host_origin_proxy_mount_is_stable_and_operator_controls_are_preserved():
    from deploy.deploy_cloud import stable_host_origin_override
    original=b'services:\n  proxy:\n    ports: !reset []\n    volumes:\n      - ./deploy/Caddyfile.host-origin:/etc/caddy/Caddyfile:ro\n      - /run/omp-origin:/run/omp-origin\n'
    normalized=stable_host_origin_override(original)
    assert normalized==original.replace(b'./deploy/Caddyfile.host-origin:',b'${OMP_SHARED_CONFIG:?Set OMP_SHARED_CONFIG}/Caddyfile.host-origin:')
    assert stable_host_origin_override(normalized)==normalized
    assert b'ports: !reset []' in normalized
    assert b'/run/omp-origin:/run/omp-origin' in normalized


@pytest.mark.parametrize('content',[
    b'services: {}',
    b'- /other/Caddyfile:/etc/caddy/Caddyfile:ro',
    b'- ./deploy/Caddyfile.host-origin:/etc/caddy/Caddyfile:ro\n- ./deploy/Caddyfile.host-origin:/etc/caddy/Caddyfile:ro',
    b'- ${OMP_SHARED_CONFIG:?Set OMP_SHARED_CONFIG}/Caddyfile.host-origin:/etc/caddy/Caddyfile:ro\n- ./deploy/Caddyfile.host-origin:/etc/caddy/Caddyfile:ro',
])
def test_host_origin_proxy_refuses_ambiguous_or_unrecognized_mounts(content):
    from deploy.deploy_cloud import stable_host_origin_override
    with pytest.raises(RuntimeError):stable_host_origin_override(content)
