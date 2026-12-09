"""Verify this checkout, deploy to the existing cloud stack and rotate its release recovery point.

Authentication defaults to the operator's local SSH deployment profile.
OMP_DEPLOY_ACCESS_DIR or OMP_DEPLOY_HOST can override it.
"""
import argparse
from contextlib import contextmanager
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import shlex
import socket
import subprocess
import sys
import tarfile
import time
import httpx

REPO=Path(__file__).resolve().parents[1]
BASE='/opt/openmarkingplatform'
DOMAIN_OVERRIDE='deploy/compose.domains.yaml'
DOMAIN_ENV_KEYS={'OMP_DOMAIN','OMP_DOMAIN_ALIASES','OMP_RP_ID','OMP_CDN_DOMAIN','OMP_CDN_ORIGIN_HOST'}
STANDARD_COMPOSE_FILES={'compose.yaml','deploy/compose.production.yaml',DOMAIN_OVERRIDE}


def site_domains(environ):
    if str(REPO) not in sys.path:
        sys.path.insert(0,str(REPO))
    from server.site_domains import configured_domains
    # Origin TLS names are a separate inventory from names terminating at the CDN.
    return configured_domains({key:environ.get(key,'') for key in ('OMP_DOMAIN','OMP_DOMAIN_ALIASES')})


def deployment_domains(old_values,primary=None,aliases=None):
    previous=site_domains(old_values)
    if primary is not None and not primary.strip():
        raise ValueError('Primary hostname cannot be empty')
    requested={'OMP_DOMAIN':previous[0] if primary is None else primary}
    if aliases is None:
        requested['OMP_DOMAIN_ALIASES']=','.join(previous if primary is not None else previous[1:])
    else:
        requested['OMP_DOMAIN_ALIASES']=aliases
    return previous,site_domains(requested)


def set_environment(text,values):
    for name,value in values.items():
        text=re.sub(r'(?m)^[ \t]*(?:export[ \t]+)?'+re.escape(name)+r'[ \t]*=[^\n]*(?:\n|\Z)','',text)
    return text.rstrip('\n')+'\n'+''.join(f'{name}={value}\n' for name,value in values.items())


def proxy_caddyfile(content):
    original=b'{$OMP_DOMAIN:localhost}'
    multiple=original+b' {$OMP_CADDY_ALIASES}'
    new=re.compile(rb'(?m)^[ \t]*'+re.escape(multiple)+rb'[ \t]+\{[ \t]*(?:#.*)?\r?$')
    old=re.compile(rb'(?m)^([ \t]*)'+re.escape(original)+rb'([ \t]+\{[ \t]*(?:#.*)?\r?)$')
    if len(new.findall(content))==1 and not old.search(content):
        return content
    if len(old.findall(content))!=1 or new.search(content):
        raise RuntimeError('Caddyfile needs one OpenMarking site address using OMP_DOMAIN')
    return old.sub(lambda match:match[1]+multiple+match[2],content,count=1)


def cdn_configuration(active, domains, name=None, origin_host=None):
    from server.site_domains import normalize_domain
    candidate=active.get('OMP_CDN_DOMAIN','') if name is None else name
    if not candidate:
        if origin_host is not None:
            raise ValueError('Configure a CDN domain before setting its origin Host')
        return '', ''
    public=normalize_domain(candidate)
    if public in domains or public=='localhost' or re.fullmatch(r'[0-9.]+',public):
        raise ValueError('Use a separate public DNS name for the CDN endpoint')
    wire_host=normalize_domain(origin_host if origin_host is not None else active.get('OMP_CDN_ORIGIN_HOST') or domains[0])
    return public, wire_host


def domain_override(domains, cdn_domain='', cdn_origin_host=''):
    primary,*aliases=domains
    shared={'OMP_DOMAIN':primary,'OMP_DOMAIN_ALIASES':','.join(aliases)}
    services={
        'api':{'environment':{**shared,'OMP_HTTPS_PROBE_TARGET':'proxy'}},
        'proxy':{'environment':{**shared,'OMP_CADDY_ALIASES':' '.join(aliases)}},
    }
    if cdn_domain:
        services['api']['environment'].update(OMP_CDN_DOMAIN=cdn_domain,OMP_CDN_ORIGIN_TOKEN='')
        for service in ('worker','scheduler'):
            services[service]={'environment':{'OMP_CDN_ORIGIN_TOKEN':''}}
        services['proxy']['environment'].update(OMP_CDN_DOMAIN=cdn_domain,OMP_CDN_ORIGIN_HOST=cdn_origin_host,
                                                OMP_CDN_ORIGIN_TOKEN='${OMP_CDN_ORIGIN_TOKEN:?Set the CDN origin credential}')
        services['proxy']['ports']=['8088:8088/tcp']
        services['proxy']['volumes']=['./deploy/edge-origin.caddy:/etc/caddy/edge-origin/site.caddy:ro',
                                      f'{BASE}/cdn-validation/{cdn_domain}:/srv/edge-validation:ro']
    return json.dumps({'services':services},indent=2)+'\n'


@contextmanager
def https_connect_address(address,domains):
    if address is None:
        yield
        return
    target=str(ipaddress.ip_address(address))
    allowed=set(domains)|{domain.encode('ascii') for domain in domains}
    original=socket.getaddrinfo

    def resolve(host,port,*args,**kwargs):
        return original(target if host in allowed and port==443 else host,port,*args,**kwargs)

    socket.getaddrinfo=resolve
    try:
        yield
    finally:
        socket.getaddrinfo=original


def verify_domain(http,domain,build):
    url='https://'+domain
    deadline=time.monotonic()+45
    while True:
        try:
            response=http.get(url+'/api/v1/health')
            response.raise_for_status()
        except (httpx.TransportError,httpx.HTTPStatusError) as error:
            retryable=isinstance(error,httpx.TransportError) or error.response.status_code in (502,503,504)
            if not retryable or time.monotonic()>=deadline:
                raise
            time.sleep(2)
        else:
            break
    deployed=http.get(url+'/api/v1/system/build').raise_for_status().json()
    if deployed!=build:
        raise RuntimeError('Deployed build differs from the release on '+domain)
    verify_separate_assistant_access(http,url)


def connect():
    from deploy.deployment_access import connect as open_connection
    return open_connection()


def prune_scanner_installers(command):
    script = REPO.joinpath('deploy/scanner_distribution.py').read_text(encoding='utf-8')
    return json.loads(command(shlex.join(['docker', 'exec', 'omp-production-api-1', 'python', '-c', script]), timeout=120))


def verify_separate_assistant_access(http, url):
    for path in ('/docs','/redoc','/openapi.json'):
        for accept in ('text/html','application/json'):
            response=http.get(url+path,headers={'Accept':accept},follow_redirects=False)
            if (response.status_code!=404 or 'no-store' not in response.headers.get('Cache-Control','')
                    or 'Location' in response.headers):
                raise RuntimeError('Production API reference is not disabled: '+path)
    if http.get(url+'/docs/oauth2-redirect',follow_redirects=False).status_code!=404:
        raise RuntimeError('Production Swagger OAuth redirect is still enabled')
    docs_session=http.post(url+'/api/v1/auth/api-docs-session',follow_redirects=False)
    if docs_session.status_code!=404 or 'Set-Cookie' in docs_session.headers:
        raise RuntimeError('Production API reference session issuance is still enabled')

    for path in ('/api/v1/assistant/operations','/api/v1/ai/capabilities','/api/v1/system/oauth',
                 '/api/v1/system/site-domains','/api/v1/system/site-origin'):
        private=http.get(url+path,follow_redirects=False)
        if private.status_code!=401 or 'no-store' not in private.headers.get('Cache-Control',''):
            raise RuntimeError('External access boundary is not enforced: '+path)
    invalid_client=http.post(url+'/api/v1/assistant-oauth/device-authorization',
                             data={'client_id':'unregistered-assistant','scope':'assistant:management'},
                             follow_redirects=False)
    if (invalid_client.status_code!=400 or 'no-store' not in invalid_client.headers.get('Cache-Control','')
            or invalid_client.json().get('error')!='invalid_client' or 'device_code' in invalid_client.json()):
        raise RuntimeError('Assistant OAuth did not reject an unregistered client')


def fonts_digest(fonts_dir: Path) -> str:
    """Compute a deterministic short digest over all bundled font files."""
    hasher = hashlib.sha256()
    if fonts_dir.is_dir():
        for path in sorted(p for p in fonts_dir.rglob('*') if p.is_file()):
            rel = path.relative_to(fonts_dir).as_posix()
            hasher.update(rel.encode('utf-8'))
            hasher.update(b'\0')
            hasher.update(hashlib.sha256(path.read_bytes()).digest())
    return hasher.hexdigest()[:16]


def ensure_remote_fonts(command, sftp, exists, fonts_dir: Path, digest: str, out_dir: Path) -> str:
    """Reuse or seed the remote font cache so code-only releases avoid re-uploading ~100 MB of fonts."""
    cache_root = BASE + '/cache/fonts'
    target = f'{cache_root}/{digest}'
    ready_flag = f'{target}/.ready'
    if exists(ready_flag):
        return target

    command('install -d -m 0755 ' + shlex.quote(cache_root))
    staging = f'{cache_root}/.{digest}.tmp.{int(time.time())}'
    verify_py = (
        'import hashlib, pathlib, sys\n'
        'root = pathlib.Path(sys.argv[1])\n'
        'h = hashlib.sha256()\n'
        'for p in sorted(x for x in root.rglob("*") if x.is_file() and x.name != ".ready"):\n'
        '    h.update(p.relative_to(root).as_posix().encode())\n'
        '    h.update(b"\\x00")\n'
        '    h.update(hashlib.sha256(p.read_bytes()).digest())\n'
        'print(h.hexdigest()[:16])\n'
    )
    seeded = False
    try:
        command('rm -rf ' + shlex.quote(staging) + ' && docker cp omp-production-api-1:/app/server/fonts ' + shlex.quote(staging))
        remote_digest = command('python3 -c ' + shlex.quote(verify_py) + ' ' + shlex.quote(staging)).strip()
        if remote_digest == digest:
            command(
                'touch ' + shlex.quote(staging + '/.ready') + ' && rm -rf ' + shlex.quote(target)
                + ' && mv ' + shlex.quote(staging) + ' ' + shlex.quote(target)
            )
            seeded = True
        else:
            command('rm -rf ' + shlex.quote(staging))
    except Exception:
        try:
            command('rm -rf ' + shlex.quote(staging))
        except Exception:
            pass

    if not seeded:
        fonts_tar = out_dir / 'fonts.tar'
        with tarfile.open(fonts_tar, 'w') as archive:
            if fonts_dir.is_dir():
                for path in sorted(p for p in fonts_dir.rglob('*') if p.is_file()):
                    archive.add(path, arcname=path.relative_to(fonts_dir).as_posix())
        remote_tar = f'{cache_root}/.{digest}.tar'
        sftp.put(str(fonts_tar), remote_tar)
        if command('sha256sum ' + shlex.quote(remote_tar)).split()[0] != hashlib.sha256(fonts_tar.read_bytes()).hexdigest():
            raise RuntimeError('Font cache upload checksum mismatch')
        command(
            'rm -rf ' + shlex.quote(staging) + ' && mkdir -p ' + shlex.quote(staging)
            + ' && tar -xf ' + shlex.quote(remote_tar) + ' -C ' + shlex.quote(staging)
            + ' && rm -f ' + shlex.quote(remote_tar)
            + ' && touch ' + shlex.quote(staging + '/.ready')
            + ' && rm -rf ' + shlex.quote(target)
            + ' && mv ' + shlex.quote(staging) + ' ' + shlex.quote(target)
        )

    command(
        'for d in ' + shlex.quote(cache_root) + '/*; do '
        'if [ -d "$d" ] && [ "$(basename "$d")" != ' + shlex.quote(digest) + ' ]; then rm -rf "$d"; fi; '
        'done'
    )
    return target


def verify_public_cdn():
    with connect() as ssh, ssh.open_sftp() as sftp:
        with sftp.file(BASE+'/deployment.json') as stream:
            metadata=json.load(stream)
        domain=metadata.get('cdn_domain')
        if not domain:
            raise RuntimeError('No CDN domain is configured on the active deployment')
        _,out,err=ssh.exec_command('docker exec omp-production-api-1 cat /app/web/dist/version.json',timeout=15)
        build=json.loads(out.read())
        if out.channel.recv_exit_status() or not metadata['commit'].startswith(build['commit']):
            raise RuntimeError('Cannot verify the deployed build identity')
    with httpx.Client(timeout=12,trust_env=False) as http:
        verify_domain(http,domain,build)
    print(json.dumps({'phase':'cdn_verified','domain':domain,'build':build}),flush=True)


def main():
    if str(REPO) not in sys.path:
        sys.path.insert(0, str(REPO))

    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--skip-verify',action='store_true',help='Use only after deploy/verify.ps1 passed for this commit')
    parser.add_argument('--clear-existing-archives',action='store_true',help='Restore referenced originals then remove all existing generated archives')
    parser.add_argument('--domain',help='Set the primary ingress hostname. The old hostname remains an alias unless aliases are specified.')
    parser.add_argument('--domain-aliases',help='Set the entire comma-separated hostname alias list. An empty value clears aliases.')
    parser.add_argument('--cdn-domain',help='Pass an empty value to retire a previously configured HTTP origin during migration.')
    parser.add_argument('--cdn-origin-host',help='Legacy CDN setting for the previous deployment.')
    maintenance = parser.add_mutually_exclusive_group()
    maintenance.add_argument('--verify-cdn',action='store_true',help='Verify the deployed CDN over public DNS and HTTPS after edge onboarding.')
    parser.add_argument('--health-domain',help='Check this configured hostname and any newly added hostnames during deployment.')
    parser.add_argument('--connect-address',type=ipaddress.ip_address,
                        help='Connect to this IP for HTTPS verification with the original hostname and certificate checks.')
    maintenance.add_argument('--prune-scanner-installers', action='store_true',
                             help='Prune previous scanner installers using the running service and current manifests.')
    args=parser.parse_args()
    if args.prune_scanner_installers:
        if any(value is not None for value in (args.domain,args.domain_aliases,args.cdn_domain,args.cdn_origin_host,
                                               args.health_domain,args.connect_address)) or args.clear_existing_archives:
            parser.error('--prune-scanner-installers is a separate maintenance action')
        with connect() as ssh:
            def remote_command(cmd, timeout):
                _, stdout, stderr = ssh.exec_command(cmd, timeout=timeout)
                data, errors = stdout.read(), stderr.read()
                if stdout.channel.recv_exit_status():
                    raise RuntimeError(errors.decode('utf-8', 'replace')[-1800:])
                return data.decode('utf-8')
            print(json.dumps(prune_scanner_installers(remote_command), ensure_ascii=False))
        return
    if args.verify_cdn:
        if any(value is not None for value in (args.domain,args.domain_aliases,args.cdn_domain,args.cdn_origin_host,
                                               args.health_domain,args.connect_address)) or args.clear_existing_archives:
            parser.error('--verify-cdn is a separate public acceptance check')
        verify_public_cdn()
        return
    if args.health_domain is not None and not args.health_domain.strip():
        parser.error('Health check hostname cannot be empty')
    revision=subprocess.check_output(['git','rev-parse','HEAD'],cwd=REPO,text=True).strip()
    if not re.fullmatch('[a-f0-9]{40}',revision):raise RuntimeError('Invalid source revision')
    if subprocess.check_output(['git','status','--porcelain','--untracked-files=normal','--','server','scan_core','web','deploy','compose.yaml','Dockerfile','requirements.txt'],cwd=REPO,text=True).strip():
        raise RuntimeError('Commit the intended source changes before deploying')
    remote=subprocess.check_output(['git','ls-remote','origin','refs/heads/main'],cwd=REPO,text=True).split()[0]
    if remote!=revision:raise RuntimeError('Push or merge the current main revision before deploying')
    if not args.skip_verify:
        subprocess.run(['powershell','-NoProfile','-ExecutionPolicy','Bypass','-File',str(REPO/'deploy/verify.ps1')],cwd=REPO,check=True)
    local_build=json.loads((REPO/'web/dist/version.json').read_text(encoding='utf-8'))
    build_commit=local_build.get('commit','')
    if not re.fullmatch(r'[0-9a-f]{10,40}',build_commit) or not revision.startswith(build_commit):
        raise RuntimeError('Frontend build does not match HEAD. Run deploy/verify.ps1 after committing, then retry.')
    out=REPO/'dist'/'cloud-release';out.mkdir(parents=True,exist_ok=True)
    ssh=connect();sftp=ssh.open_sftp();changed=False;proxy_changed=False;published=False;old=None

    def command(value,timeout=180):
        _,stdout,stderr=ssh.exec_command(value,timeout=timeout)
        content=stdout.read().decode();error=stderr.read().decode();status=stdout.channel.recv_exit_status()
        if status:
            raise RuntimeError('Cloud command failed: '+error[-1800:])
        return content.strip()

    def write(path,value,mode=0o600):
        with sftp.file(path,'w') as stream:stream.write(value)
        sftp.chmod(path,mode)

    def compose(path,include_domains=False,extra_overrides=()):
        base='cd '+shlex.quote(path)+' && docker compose -p omp-production -f compose.yaml -f deploy/compose.production.yaml '
        base+=('-f '+DOMAIN_OVERRIDE+' ' if include_domains else '')
        for override in extra_overrides:
            if exists(path+'/'+override):
                base+='-f '+shlex.quote(override)+' '
        return base

    def exists(path):
        try:
            sftp.stat(path)
        except FileNotFoundError:
            return False
        return True

    def phase(name,**values):print(json.dumps({'phase':name,**values},ensure_ascii=False),flush=True)
    release=BASE+'/releases/'+revision[:10]
    shared_config_updated=False
    caddy_swapped=False
    init_sql_swapped=False
    prev_shared_caddy=None
    prev_shared_init_sql=None
    shared_dir=BASE+'/shared'
    try:
        old=command('readlink -f '+BASE+'/current')
        if not old.startswith(BASE+'/releases/'):raise RuntimeError('Unexpected active release path')
        with sftp.file(BASE+'/deployment.json') as stream:prior=json.load(stream)
        old_revision=prior.get('commit') or prior['source_commit']
        subprocess.run(['git','merge-base','--is-ancestor',old_revision,revision],cwd=REPO,check=True)
        # Preserve any server-local compose override files attached to the running proxy.
        raw_configs=command("docker inspect --format '{{index .Config.Labels \"com.docker.compose.project.config_files\"}}' omp-production-proxy-1 2>/dev/null || true")
        local_overrides=[]
        releases_root=BASE+'/releases/'
        for entry in [item.strip() for item in raw_configs.split(',') if item.strip()]:
            if entry.startswith(releases_root):
                remainder=entry[len(releases_root):]
                rel=remainder.split('/',1)[1] if '/' in remainder else ''
                if rel and rel not in STANDARD_COMPOSE_FILES and rel not in local_overrides and exists(old+'/'+rel):
                    local_overrides.append(rel)
        if not local_overrides and exists(old+'/deploy/compose.host-origin.yaml') and command('test -d /run/omp-origin && echo yes || true')=='yes':
            local_overrides.append('deploy/compose.host-origin.yaml')
        old_compose=compose(old,exists(old+'/'+DOMAIN_OVERRIDE),local_overrides)
        active_values={}
        for line in command(old_compose+'config --environment').splitlines():
            key,separator,value=line.partition('=')
            if separator and key in DOMAIN_ENV_KEYS:
                active_values[key]=value
        previous_domains,domains=deployment_domains(active_values,args.domain,args.domain_aliases)
        cdn_domain,cdn_origin_host=cdn_configuration(active_values,domains,args.cdn_domain,args.cdn_origin_host)
        cdn_changed=(cdn_domain,cdn_origin_host)!=(active_values.get('OMP_CDN_DOMAIN',''),active_values.get('OMP_CDN_ORIGIN_HOST',''))
        selected=domains[0] if args.health_domain is None else site_domains({'OMP_DOMAIN':args.health_domain})[0]
        if selected not in domains:
            raise RuntimeError('Health check hostname must be a configured site domain')
        checked_domains=domains if args.health_domain is None else tuple(dict.fromkeys(
            (selected,*(domain for domain in domains if domain not in previous_domains))))
        config_only=old_revision==revision
        recovery_id=hashlib.sha256(f'{revision}:release:{time.time_ns()}'.encode()).hexdigest()[:40]
        if config_only:
            if domains==previous_domains and not cdn_changed:
                raise RuntimeError('This source commit and configuration are already deployed')
            if args.clear_existing_archives:
                raise RuntimeError('Archive cleanup requires a code release')
            recovery_id=hashlib.sha256(f'{revision}:configuration:{time.time_ns()}'.encode()).hexdigest()[:40]
            release+='.config-'+recovery_id[:12]
            local_build=json.loads(command('docker exec omp-production-api-1 cat /app/web/dist/version.json'))
            deployed_commit=local_build.get('commit','')
            if not re.fullmatch(r'[0-9a-f]{10,40}',deployed_commit) or not revision.startswith(deployed_commit):
                raise RuntimeError('Cannot reconfigure domains for an unexpected deployment build')
        image=command("docker inspect --format '{{.Config.Image}}' omp-production-api-1")
        if not re.fullmatch('[a-zA-Z0-9./:_-]+',image):raise RuntimeError('Invalid image reference')
        tag=image if config_only else 'openmarkingplatform/api:workspace-'+revision[:10]
        command('install -d -m 0755 '+shlex.quote(release+'/deploy'))
        managed_deploy_files={'compose.production.yaml','init-postgres.sql','Caddyfile','Dockerfile.caddy',
                              'compose.domains.yaml','database_backup.py','reset_archives.py','edge-origin.caddy'}
        for relative in ('compose.yaml','deploy/compose.production.yaml','deploy/init-postgres.sql','deploy/edge-origin.caddy'):
            if config_only and exists(old+'/'+relative):
                with sftp.file(old+'/'+relative) as stream:content=stream.read()
            else:
                content=(REPO/relative).read_bytes()
            write(release+'/'+relative,content)
        # Carry forward any operator-managed local files under old/deploy (such as host-specific overrides).
        for name in sftp.listdir(old+'/deploy'):
            if name in managed_deploy_files:
                continue
            src=old+'/deploy/'+name
            dst=release+'/deploy/'+name
            command('cp -a '+shlex.quote(src)+' '+shlex.quote(dst))
        if config_only:
            with sftp.file(old+'/deploy/Caddyfile') as stream:content=proxy_caddyfile(stream.read())
            caddy_tag=None
            if exists(old+'/deploy/Dockerfile.caddy'):
                with sftp.file(old+'/deploy/Dockerfile.caddy') as stream:
                    write(release+'/deploy/Dockerfile.caddy',stream.read())
        else:
            content=proxy_caddyfile((REPO/'deploy/Caddyfile').read_bytes())
            caddy_dockerfile=(REPO/'deploy/Dockerfile.caddy').read_bytes()
            write(release+'/deploy/Dockerfile.caddy',caddy_dockerfile)
            # Operator-managed Compose overlays may pair a mounted Caddyfile with an extended image.
            caddy_tag=None
            if not local_overrides:
                caddy_tag='openmarkingplatform/caddy:'+hashlib.sha256(caddy_dockerfile).hexdigest()[:12]
                command('docker image inspect '+shlex.quote(caddy_tag)+' >/dev/null 2>&1 || docker build -q -t '
                        +shlex.quote(caddy_tag)+' -f '+shlex.quote(release+'/deploy/Dockerfile.caddy')+' '
                        +shlex.quote(release+'/deploy'),timeout=600)
        domain_override_json=domain_override(domains,cdn_domain,cdn_origin_host)
        write(release+'/deploy/Caddyfile',content)
        write(release+'/'+DOMAIN_OVERRIDE,domain_override_json)
        with sftp.file(release+'/deploy/init-postgres.sql','rb') as stream:init_sql_bytes=stream.read()
        if exists(shared_dir+'/Caddyfile'):
            with sftp.file(shared_dir+'/Caddyfile','rb') as stream:prev_shared_caddy=stream.read()
        if exists(shared_dir+'/init-postgres.sql'):
            with sftp.file(shared_dir+'/init-postgres.sql','rb') as stream:prev_shared_init_sql=stream.read()
        if not local_overrides:
            validate_caddy_image=caddy_tag or command("docker inspect --format '{{.Config.Image}}' omp-production-proxy-1 2>/dev/null || echo caddy:2")
            aliases_arg=' '.join(domains[1:])
            command(
                shlex.join([
                    'docker','run','--rm',
                    '-e','OMP_DOMAIN='+domains[0],
                    '-e','OMP_CADDY_ALIASES='+aliases_arg,
                    '-v',release+'/deploy/Caddyfile:/etc/caddy/Caddyfile:ro',
                    validate_caddy_image,
                    'caddy','validate','--config','/etc/caddy/Caddyfile','--adapter','caddyfile',
                ]),
                timeout=60,
            )
        old_caddy_content=b''
        old_domain_override=''
        if exists(old+'/deploy/Caddyfile'):
            with sftp.file(old+'/deploy/Caddyfile') as stream:old_caddy_content=stream.read()
        if exists(old+'/'+DOMAIN_OVERRIDE):
            with sftp.file(old+'/'+DOMAIN_OVERRIDE) as stream:old_domain_override=stream.read().decode()
        running_proxy_image=command("docker inspect --format '{{.Config.Image}}' omp-production-proxy-1 2>/dev/null || true")
        running_proxy_state=command("docker inspect --format '{{.State.Running}}' omp-production-proxy-1 2>/dev/null || true")
        proxy_mounts=command("docker inspect --format '{{range .Mounts}}{{.Source}} {{end}}' omp-production-proxy-1 2>/dev/null || true")
        if local_overrides:
            proxy_uses_old_release=any(
                src.startswith(releases_root) and not src.startswith(old.rstrip('/')+'/') and not src.startswith(release.rstrip('/')+'/')
                for src in proxy_mounts.split()
            )
        else:
            proxy_uses_old_release=releases_root in proxy_mounts and shared_dir not in proxy_mounts
        proxy_needs_update=(
            running_proxy_state!='true'
            or proxy_uses_old_release
            or domains!=previous_domains
            or cdn_changed
            or old_caddy_content!=content
            or old_domain_override!=domain_override_json
            or (caddy_tag is not None and running_proxy_image!=caddy_tag)
        )
        release_compose=compose(release,include_domains=True,extra_overrides=local_overrides)
        with sftp.file(old+'/.env') as stream:env=stream.read().decode()
        values={'OMP_IMAGE':tag,'OMP_DOMAIN':domains[0],'OMP_DOMAIN_ALIASES':','.join(domains[1:]),
                'OMP_API_DOCS':'off','OMP_SHARED_CONFIG':shared_dir}
        values.update(OMP_CDN_DOMAIN=cdn_domain,OMP_CDN_ORIGIN_HOST=cdn_origin_host)
        if not cdn_domain:
            values['OMP_CDN_ORIGIN_TOKEN']=''
        if caddy_tag:
            values['OMP_CADDY_IMAGE']=caddy_tag
        if domains[0]!=previous_domains[0] and not active_values.get('OMP_RP_ID'):
            values['OMP_RP_ID']=previous_domains[0]
        write(release+'/.env',set_environment(env,values))
        write(release+'/source-commit.txt',revision+'\n',0o644)
        command(release_compose+'config --quiet')
        if local_overrides:
            # Validate the actual service image, environment and mounts while the live proxy keeps serving.
            command(release_compose+shlex.join([
                'run','--rm','--no-deps','--entrypoint','caddy','-e','OMP_CADDY_ALIASES='+' '.join(domains[1:]),
                'proxy','validate','--config','/etc/caddy/Caddyfile','--adapter','caddyfile',
            ]),timeout=90)
        old_deps_sig=command(old_compose+'config --format json 2>/dev/null || true')
        new_deps_sig=command(release_compose+'config --format json 2>/dev/null || true')
        def _deps_slice(raw):
            try:
                parsed=json.loads(raw).get('services',{})
                return json.dumps({k:parsed.get(k) for k in ('redis','postgres')},sort_keys=True)
            except Exception:
                return raw
        deps_changed=(
            _deps_slice(old_deps_sig)!=_deps_slice(new_deps_sig)
            or command("docker inspect --format '{{.State.Running}}' omp-production-redis-1 2>/dev/null || true")!='true'
            or command("docker inspect --format '{{.State.Running}}' omp-production-postgres-1 2>/dev/null || true")!='true'
        )
        deps_updated=False
        if not config_only:
            base_image=command("if docker image inspect openmarkingplatform/api:base >/dev/null 2>&1; then echo openmarkingplatform/api:base; else echo "+shlex.quote(image)+"; fi")
            if not re.fullmatch('[a-zA-Z0-9./:_-]+',base_image):raise RuntimeError('Invalid application base image reference')
            wheels=out/'wheels'
            wheels.mkdir(exist_ok=True)
            dependencies=[sys.executable,'-m','pip','download','--disable-pip-version-check','--only-binary=:all:',
                          '--no-deps','--require-hashes','-r',str(REPO/'deploy/cloud-wheels.txt'),'--dest',str(wheels)]
            cached=subprocess.run([*dependencies,'--no-index','--find-links',str(wheels)],capture_output=True)
            if cached.returncode:
                subprocess.run(dependencies,check=True)
            fonts_dir=REPO/'server'/'fonts'
            f_digest=fonts_digest(fonts_dir)
            remote_fonts_dir=ensure_remote_fonts(command,sftp,exists,fonts_dir,f_digest,out)
            phase('fonts_cached',digest=f_digest)
            bundle=out/'context.tar.gz'
            def _server_filter(entry):
                parts=Path(entry.name).parts
                if '__pycache__' in parts or entry.name.endswith('.pyc'):
                    return None
                if len(parts)>=2 and parts[1]=='fonts':
                    return None
                return entry
            with tarfile.open(bundle,'w:gz') as archive:
                archive.add(REPO/'Dockerfile',arcname='Dockerfile')
                archive.add(REPO/'requirements.txt',arcname='requirements.txt')
                archive.add(wheels,arcname='wheels')
                archive.add(REPO/'server',arcname='server-code',filter=_server_filter)
                archive.add(REPO/'scan_core',arcname='scan_core',filter=_server_filter)
                archive.add(REPO/'web/dist',arcname='web/dist')
            command('install -d -m 0755 '+shlex.quote(release+'/build'))
            sftp.put(str(bundle),release+'/build/context.tar.gz')
            if command('sha256sum '+shlex.quote(release+'/build/context.tar.gz')).split()[0]!=hashlib.sha256(bundle.read_bytes()).hexdigest():raise RuntimeError('Upload checksum mismatch')
            phase('building_cloud_image',commit=revision,context_bytes=bundle.stat().st_size)
            command(
                'tar -xzf '+shlex.quote(release+'/build/context.tar.gz')+' -C '+shlex.quote(release+'/build')
                +' && mkdir -p '+shlex.quote(release+'/build/server')
                +' && cp -al '+shlex.quote(remote_fonts_dir)+' '+shlex.quote(release+'/build/server/fonts')
            )
            command(shlex.join(['docker','build','--pull=false','--target','cloud-release','--build-arg',
                                'CLOUD_BASE='+base_image,'--build-arg','OMP_BUILD_COMMIT='+revision,
                                '-q','-t',tag,release+'/build']),timeout=600)
            command('rm -rf '+shlex.quote(release+'/build'))
        # Always take one validated recovery point before a deployment.
        backup_script=(REPO/'deploy/database_backup.py').read_text(encoding='utf-8')
        write(release+'/deploy/database_backup.py',backup_script)
        command('docker cp '+shlex.quote(release+'/deploy/database_backup.py')+' omp-production-api-1:/tmp/omp-deployment-backup.py')
        backup=json.loads(command('docker exec -e PYTHONPATH=/app omp-production-api-1 python /tmp/omp-deployment-backup.py prepare '+recovery_id))
        phase('backup_verified',backup=backup['backup'])
        deploy_lock_dir = BASE + '/.deploy.lock'
        deploy_lock_acquired = False
        try:
            command('mkdir ' + shlex.quote(deploy_lock_dir))
            deploy_lock_acquired = True
        except Exception as lock_err:
            raise RuntimeError('Another cloud deployment is already in progress (' + deploy_lock_dir + ')') from lock_err
        if command('readlink -f '+BASE+'/current')!=old:raise RuntimeError('Active release changed during preparation')
        changed=True
        command('install -d -m 0755 '+shlex.quote(shared_dir))
        write(shared_dir+'/Caddyfile.next',content,0o644)
        write(shared_dir+'/init-postgres.sql.next',init_sql_bytes,0o644)
        caddy_swapped=False
        init_sql_swapped=False
        expected_caddy_sha=hashlib.sha256(content).hexdigest()
        caddy_swapped=True
        command('mv -Tf '+shlex.quote(shared_dir+'/Caddyfile.next')+' '+shlex.quote(shared_dir+'/Caddyfile'))
        shared_config_updated=True
        init_sql_swapped=True
        command('mv -Tf '+shlex.quote(shared_dir+'/init-postgres.sql.next')+' '+shlex.quote(shared_dir+'/init-postgres.sql'))
        def _proxy_uses_shared_caddy():
            try:
                mounts = command("docker inspect --format '{{range .Mounts}}{{.Source}}->{{.Destination}} {{end}}' omp-production-proxy-1 2>/dev/null || true", timeout=20)
                return (shared_dir + '/Caddyfile->/etc/caddy/Caddyfile') in mounts
            except Exception:
                return not local_overrides
        def _proxy_caddy_sha():
            return command('docker exec omp-production-proxy-1 sha256sum /etc/caddy/Caddyfile',timeout=30).split()[0]
        if proxy_needs_update or _proxy_uses_shared_caddy():
            if proxy_needs_update:
                proxy_changed=True
                # The API resolves its trusted proxy address at startup.
                command(release_compose+'up -d --no-build --no-deps --wait --wait-timeout 150 --timeout 90 proxy',timeout=240)
            if _proxy_uses_shared_caddy():
                if _proxy_caddy_sha()!=expected_caddy_sha:
                    proxy_changed=True
                    # Single-file bind mounts retain the old inode across host atomic rename; recreate to pick up the new file.
                    command(release_compose+'up -d --force-recreate --no-build --no-deps --wait --wait-timeout 150 --timeout 90 proxy',timeout=240)
                elif proxy_needs_update:
                    try:
                        command(
                            'docker exec omp-production-proxy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile '
                            '&& docker exec omp-production-proxy-1 caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile --force',
                            timeout=60,
                        )
                    except Exception:
                        command(release_compose+'up -d --force-recreate --no-build --no-deps --wait --wait-timeout 150 --timeout 90 proxy',timeout=240)
                if _proxy_caddy_sha()!=expected_caddy_sha:
                    raise RuntimeError('Proxy container Caddyfile checksum mismatch after update')
        if deps_changed:
            deps_updated=True
            command(release_compose+'up -d --no-build --no-deps --wait --wait-timeout 120 --timeout 90 redis postgres',timeout=180)
        command(release_compose+'up -d --no-build --no-deps --wait --wait-timeout 150 --timeout 90 api worker scheduler',timeout=240)
        url='https://'+selected
        with https_connect_address(args.connect_address,checked_domains), httpx.Client(timeout=12,trust_env=False) as http:
            for domain in checked_domains:
                verify_domain(http,domain,local_build)
                for protected in ('/api/v1/system/logging', '/api/card/v1/templates/versions'):
                    if http.get('https://'+domain+protected).status_code != 401:
                        raise RuntimeError('Anonymous request was not rejected on '+domain+protected)
            route_inventory='from server.main import app; import json; print(json.dumps(sorted(app.openapi()["paths"])))'
            routes=set(json.loads(command('docker exec -e PYTHONPATH=/app omp-production-api-1 python -c '+shlex.quote(route_inventory))))
            log_routes={p for p in routes if p.startswith('/api/v1/system/access')}
            if log_routes!={'/api/v1/system/access/'+suffix for suffix in ('overview','events','analytics','timeline')}:
                raise RuntimeError('The application must expose only its four read-only access statistics routes')
            for route in ('/api/v1/gradebook','/api/v1/comparison','/api/v1/conversion-bindings','/api/v1/projects/{identifier}/files','/api/v1/system/service-status',
                          '/api/v1/system/site-domains','/api/v1/system/site-origin','/api/v1/system/logging',
                          '/api/v1/templates/{template_id}/review-records','/api/card/v1/templates/versions',
                          '/api/v1/assistant/operations','/api/v1/assistant/actions',
                          '/api/v1/assistant-oauth/device-authorization','/api/v1/assistant-oauth/token',
                          '/api/v1/assistant-oauth/verification','/api/v1/assistant-oauth/decision',
                          '/api/v1/system/oauth','/api/v1/system/oauth/scopes/{scope}',
                          '/api/v1/system/oauth/grants/{grant_id}','/api/v1/ai/capabilities',
                          '/api/v1/groups/{group_id}/compatible/reference','/api/v1/templates/{identifier}/compatible/trial',
                          '/api/v1/groups/{group_id}/compatible/ai-sessions','/api/v1/compatible-ai/{session_id}',
                          '/api/v1/compatible-ai/{session_id}/finish','/api/v1/compatible-ai/{session_id}/paper',
                          '/api/v1/compatible-ai/{session_id}/paper/figures',
                          '/api/v1/groups/{group_id}/paper-ai-sessions',
                          '/api/v1/projects/{identifier}/statistics','/api/v1/projects/{identifier}/statistics/results',
                          '/api/v1/projects/{identifier}/statistics/paper-preview'):
                if route not in routes:raise RuntimeError('Missing deployed route: '+route)
            ai_access=http.get(url+'/api/v1/compatible-ai/00000000-0000-4000-8000-000000000000')
            if ai_access.status_code!=401 or 'no-store' not in ai_access.headers.get('Cache-Control',''):
                raise RuntimeError('External AI route did not reject an anonymous request with no-store')
            latest_paper=http.get(url+'/api/v1/compatible-ai/00000000-0000-4000-8000-000000000000/paper')
            if latest_paper.status_code!=401 or 'no-store' not in latest_paper.headers.get('Cache-Control',''):
                raise RuntimeError('Paper AI proposal did not reject an anonymous request with no-store')
        if args.clear_existing_archives:
            clear_script=Path(__file__).with_name('reset_archives.py').read_text(encoding='utf-8')
            write(release+'/deploy/reset_archives.py',clear_script)
            command('docker cp '+shlex.quote(release+'/deploy/reset_archives.py')+' omp-production-api-1:/tmp/omp-reset-archives.py')
            archive_result=json.loads(command('docker exec -e PYTHONPATH=/app omp-production-api-1 python /tmp/omp-reset-archives.py',timeout=240))
            phase('archives_reset',**archive_result)
        command('ln -sfn '+shlex.quote(release)+' '+BASE+'/current.next && mv -Tf '+BASE+'/current.next '+BASE+'/current')
        published=True
        image_id=command("docker image inspect --format '{{.Id}}' "+shlex.quote(tag))
        metadata={**prior,'commit':revision,'source_commit':revision,'release':release,'previous_release':old,'image':tag,'images':{**prior.get('images',{}),'api':image_id},'backup':backup['backup'],'domains':domains,'cdn_domain':cdn_domain,'cdn_origin_host':cdn_origin_host,'frontend_code_commit':revision,'backend_code_commit':revision,'worker_code_commit':revision}
        write(release+'/deployment.before.json',json.dumps(prior))
        write(BASE+'/deployment.json',json.dumps(metadata))
        # Rotate only recovery points registered by this release tool.
        command('docker cp '+shlex.quote(release+'/deploy/database_backup.py')+' omp-production-api-1:/tmp/omp-deployment-backup.py')
        rotation=json.loads(command('docker exec -e PYTHONPATH=/app omp-production-api-1 python /tmp/omp-deployment-backup.py complete '+recovery_id))
        changed=False
        phase('backup_rotation',**rotation)
        installers = prune_scanner_installers(command)
        phase('scanner_installer_retention', **installers)
        # Prune older release directories (keep current, previous, and any release dir still bind-mounted by running containers).
        keep_releases={Path(release).name,Path(old).name}
        mounted_sources=command(
            "docker inspect --format '{{range .Mounts}}{{.Source}} {{end}}' "
            "omp-production-proxy-1 omp-production-postgres-1 omp-production-redis-1 "
            "omp-production-api-1 omp-production-worker-1 2>/dev/null || true"
        )
        releases_prefix=BASE+'/releases/'
        for src in mounted_sources.split():
            if src.startswith(releases_prefix):
                rel_name=src[len(releases_prefix):].split('/',1)[0]
                if rel_name:
                    keep_releases.add(rel_name)
        keep_images={'openmarkingplatform/api:base',tag,image}
        prune_conditions=' '.join(f'[ "$b" != {shlex.quote(name)} ] &&' for name in sorted(keep_releases))
        prune_cmd=(
            'for d in '+BASE+'/releases/*; do '
            'b=$(basename "$d"); '
            'if [ -d "$d" ] && '+prune_conditions+' true; then rm -rf "$d"; fi; '
            'done; '
            'rm -rf '+shlex.quote(old+'/build')+'; '
            'for img in $(docker images --format "{{.Repository}}:{{.Tag}}" openmarkingplatform/api); do '
            'if [ "$img" != "openmarkingplatform/api:base" ] && [ "$img" != '+shlex.quote(tag)+' ] && [ "$img" != '+shlex.quote(image)+' ] && [ "$img" != "openmarkingplatform/api:<none>" ]; then docker rmi "$img" >/dev/null 2>&1 || true; fi; '
            'done; '
            'docker image prune -f >/dev/null 2>&1 || true; '
            'docker builder prune -f --keep-storage=2GB >/dev/null 2>&1 || true'
        )
        command(prune_cmd,timeout=180)
        phase('server_cleanup',kept_releases=sorted(keep_releases),kept_images=sorted(keep_images))
        report={'commit':revision,'release':release,'url':url,'domains':domains,'checked_domains':checked_domains,'backup':backup['backup'],'removed_backups':rotation['removed'],'build':local_build,'checks':'HTTPS health, build identity, access analytics, core routes and assistant OAuth'}
        (out/'deployment.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
        phase('deployed',**report)
    except Exception:
        if changed and old:
            try:
                if caddy_swapped:
                    if prev_shared_caddy is not None:
                        write(shared_dir+'/Caddyfile.rollback',prev_shared_caddy,0o644)
                        command('mv -Tf '+shlex.quote(shared_dir+'/Caddyfile.rollback')+' '+shlex.quote(shared_dir+'/Caddyfile'))
                    else:
                        command('rm -f '+shlex.quote(shared_dir+'/Caddyfile'))
                if init_sql_swapped:
                    if prev_shared_init_sql is not None:
                        write(shared_dir+'/init-postgres.sql.rollback',prev_shared_init_sql,0o644)
                        command('mv -Tf '+shlex.quote(shared_dir+'/init-postgres.sql.rollback')+' '+shlex.quote(shared_dir+'/init-postgres.sql'))
                    else:
                        command('rm -f '+shlex.quote(shared_dir+'/init-postgres.sql'))
                previous_up=old_compose+'up -d --no-build --no-deps --wait --wait-timeout 150 '
                if deps_updated:
                    command(old_compose+'up -d --no-build --no-deps --wait --wait-timeout 120 redis postgres',timeout=180)
                if proxy_changed or caddy_swapped:
                    if not local_overrides and caddy_swapped:
                        command(old_compose+'up -d --force-recreate --no-build --no-deps --wait --wait-timeout 150 proxy',timeout=240)
                    else:
                        command(previous_up+'proxy',timeout=240)
                command(previous_up+'api worker scheduler',timeout=240)
                if published and command('readlink -f '+BASE+'/current')==release:
                    command('ln -sfn '+shlex.quote(old)+' '+BASE+'/current.next && mv -Tf '+BASE+'/current.next '+BASE+'/current')
                    write(BASE+'/deployment.json',json.dumps(prior))
            except Exception as rollback_error:
                print('Cloud rollback needs attention: '+str(rollback_error),file=sys.stderr)
        raise
    finally:
        if locals().get('deploy_lock_acquired'):
            try:command('rmdir '+shlex.quote(BASE+'/.deploy.lock'),timeout=15)
            except Exception:pass
        sftp.close();ssh.close()


if __name__=='__main__':main()
