"""Release checks for the school's public SafeLine and private HTTP origin."""
import json
import shlex


STACK = 'cd /data/safeline && docker compose -p safeline -f compose.yaml '
OVERRIDE = 'deploy/compose.safeline.yaml'
STAGE = 'deploy/safeline-stage.yaml'
ORIGIN = 'deploy/safeline-origin.Caddyfile'
MATCHER = 'deploy/mainland_origin.py'


def start_edge(command, stage=False):
    config = '-f compose.stage.yaml ' if stage else ''
    command(STACK + config + 'up -d --no-deps tengine', timeout=90)
    mode = command("docker inspect -f '{{.HostConfig.NetworkMode}}' safeline-tengine")
    if (mode == 'host') == stage:
        raise RuntimeError('SafeLine is not listening in the requested network mode')


def verify_services(command):
    for container in ('safeline-mgt', 'safeline-detector'):
        status = command(shlex.join(['docker', 'inspect', '-f', '{{.State.Health.Status}}', container]))
        if status != 'healthy':
            raise RuntimeError(f'{container} is {status}')
    command('docker exec safeline-tengine nginx -t')


def origin_configuration(command, release, domains, image):
    geo = release + '/deploy/geo'
    command(shlex.join(['install', '-d', '-m', '0755', geo]))
    # Redirect on the host so the bind-mounted file belongs to the release.
    # An invalid or empty database leaves the previous matcher in place.
    candidate = shlex.quote(geo + '/mainland.next')
    generator = shlex.quote(release + '/' + MATCHER)
    command('docker exec -i -e PYTHONPATH=/app omp-production-api-1 python - < ' + generator
            + ' > ' + candidate + ' && test -s ' + candidate + ' && chmod 644 ' + candidate
            + ' && mv -f ' + candidate + ' ' + shlex.quote(geo + '/mainland.caddy'))
    options = ['-e', 'OMP_DOMAIN=' + domains[0], '-e', 'OMP_CADDY_ALIASES=' + ' '.join(domains[1:]),
               '-v', release + '/' + ORIGIN + ':/etc/caddy/Caddyfile:ro',
               '-v', geo + ':/etc/caddy/geo:ro', '--entrypoint', 'caddy', image]
    command(shlex.join(['docker', 'run', '--rm', '--network=none', *options, 'validate',
                        '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile']))
    return options


def preflight(command, release, domains, options, migrating):
    if migrating:
        mode = command("docker inspect -f '{{.HostConfig.NetworkMode}}' safeline-tengine 2>/dev/null || true")
        if mode == 'host':
            raise RuntimeError('The public edge is already running. Reconcile the active release before migration.')
        command(shlex.join(['install', '-m', '0600', release + '/' + STAGE, '/data/safeline/compose.stage.yaml']))
        start_edge(command, stage=True)
    verify_services(command)
    origin_id = None
    try:
        if migrating:
            origin_id = command(shlex.join(['docker', 'run', '-d', '--network', 'safeline-ce',
                                            '--ip', '172.22.222.12', '-e', 'OMP_WAF_STAGING_PROXY=172.22.222.11/32',
                                            *options, 'run', '--config',
                                            '/etc/caddy/Caddyfile', '--adapter', 'caddyfile']))
        # A loopback client has no mainland GeoIP entry. Seeing this exact response
        # proves the TLS vhost, SafeLine upstream, Host and region policy all agree.
        port = '18443' if migrating else '443'
        http_port = '18080' if migrating else '80'
        for domain in domains:
            redirect = command(shlex.join(['curl', '--silent', '--show-error', '--noproxy', '*',
                                           '--max-time', '7', '--connect-to', f'{domain}:80:127.0.0.1:{http_port}',
                                           '--output', '/dev/null', '--write-out', '%{http_code} %{redirect_url}',
                                           f'http://{domain}/api/v1/health']))
            status, _, location = redirect.partition(' ')
            if status not in ('301', '302', '307', '308') or location not in (
                    f'https://{domain}/api/v1/health', f'https://{domain}:443/api/v1/health'):
                raise RuntimeError(f'Enable HTTP to HTTPS redirection on the SafeLine site for {domain}')
            result = command(shlex.join(['curl', '--silent', '--show-error', '--noproxy', '*',
                                         '--retry', '3', '--retry-connrefused', '--retry-delay', '1',
                                         '--max-time', '7', '--connect-to', f'{domain}:443:127.0.0.1:{port}',
                                         '--write-out', '\\n%{http_code}', f'https://{domain}/api/v1/health']))
            if result.splitlines() != ['仅限中国大陆访问', '403']:
                raise RuntimeError(f'SafeLine preflight did not reach the protected origin for {domain}')
    finally:
        if origin_id:
            command(shlex.join(['docker', 'rm', '-f', origin_id]))


def verify_private_origin(command):
    published = json.loads(command("docker inspect -f '{{json .HostConfig.PortBindings}}' omp-production-proxy-1"))
    if published:
        raise RuntimeError('The application origin still publishes a host port')
    if command("docker inspect -f '{{.HostConfig.NetworkMode}}' safeline-tengine") != 'host':
        raise RuntimeError('SafeLine is not the public listener')
    verify_services(command)
