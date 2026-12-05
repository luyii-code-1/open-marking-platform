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
PRODUCTION_DOMAIN = 'omp.suda288.com'
RETIRED_DOMAINS = frozenset({'om.gfzx.com', 'omp.gfzx.com'})
DOMAIN_OVERRIDE='deploy/compose.domains.yaml'
DOMAIN_ENV_KEYS={'OMP_DOMAIN','OMP_DOMAIN_ALIASES','OMP_RP_ID','OMP_CDN_DOMAIN','OMP_CDN_ORIGIN_HOST'}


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


def production_domains(active, primary=None, aliases=None):
    if primary is not None and site_domains({'OMP_DOMAIN': primary})[0] in RETIRED_DOMAINS:
        raise ValueError('A retired production hostname cannot be the primary domain')
    previous, requested = deployment_domains(active, PRODUCTION_DOMAIN if primary is None else primary, aliases)
    if aliases is None:
        requested = tuple(domain for domain in requested if domain not in RETIRED_DOMAINS)
    if RETIRED_DOMAINS.intersection(requested):
        raise ValueError('A retired production hostname cannot be registered')
    return previous, requested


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


def verify_public_cdn():
    from deploy.waf_release import verify_pow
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
        if metadata.get('pow_enabled'):
            verify_pow(http,'https://'+domain)
        verify_domain(http,domain,build)
    print(json.dumps({'phase':'cdn_verified','domain':domain,'build':build}),flush=True)


def main():
    if str(REPO) not in sys.path:
        sys.path.insert(0, str(REPO))
    from deploy import safeline_release as edge

    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--skip-verify',action='store_true',help='Use only after deploy/verify.ps1 passed for this commit')
    parser.add_argument('--clear-existing-archives',action='store_true',help='Restore referenced originals then remove all existing generated archives')
    parser.add_argument('--pow', choices=('off',), help='The application no longer issues browser challenges.')
    parser.add_argument('--domain',help='Set the primary ingress hostname. The old hostname remains an alias unless aliases are specified.')
    parser.add_argument('--domain-aliases',help='Set the entire comma-separated hostname alias list. An empty value clears aliases.')
    parser.add_argument('--cdn-domain',help='Pass an empty value to retire a previously configured HTTP origin during migration.')
    parser.add_argument('--cdn-origin-host',help='Legacy CDN setting for the previous deployment.')
    maintenance = parser.add_mutually_exclusive_group()
    maintenance.add_argument('--verify-cdn',action='store_true',help='Verify the deployed CDN over public DNS and HTTPS after edge onboarding.')
    parser.add_argument('--health-domain',help=f'Use this verification hostname in place of {PRODUCTION_DOMAIN}.')
    parser.add_argument('--connect-address',type=ipaddress.ip_address,
                        help='Connect to this IP for HTTPS verification with the original hostname and certificate checks.')
    maintenance.add_argument('--prune-scanner-installers', action='store_true',
                             help='Prune previous scanner installers using the running service and current manifests.')
    args=parser.parse_args()
    if args.prune_scanner_installers:
        if any(value is not None for value in (args.domain,args.domain_aliases,args.cdn_domain,args.cdn_origin_host,
                                               args.health_domain,args.connect_address,args.pow)) or args.clear_existing_archives:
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
                                               args.health_domain,args.connect_address,args.pow)) or args.clear_existing_archives:
            parser.error('--verify-cdn is a separate public acceptance check')
        verify_public_cdn()
        return
    if args.health_domain is not None and not args.health_domain.strip():
        parser.error('Health check hostname cannot be empty')
    revision=subprocess.check_output(['git','rev-parse','HEAD'],cwd=REPO,text=True).strip()
    if not re.fullmatch('[a-f0-9]{40}',revision):raise RuntimeError('Invalid source revision')
    if subprocess.check_output(['git','status','--porcelain','--untracked-files=normal','--','server','web','deploy','compose.yaml','Dockerfile','requirements.txt','third_party/libinjection'],cwd=REPO,text=True).strip():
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

    def compose(path,include_domains=False):
        base='cd '+shlex.quote(path)+' && docker compose -p omp-production -f compose.yaml -f deploy/compose.production.yaml '
        base+=('-f '+DOMAIN_OVERRIDE+' ' if include_domains else '')
        if exists(path+'/'+edge.OVERRIDE):
            base+='-f '+edge.OVERRIDE+' '
        return base

    def exists(path):
        try:
            sftp.stat(path)
        except FileNotFoundError:
            return False
        return True

    def phase(name,**values):print(json.dumps({'phase':name,**values},ensure_ascii=False),flush=True)
    release=BASE+'/releases/'+revision[:10]
    pool_changed=False
    edge_promoted=False
    try:
        old=command('readlink -f '+BASE+'/current')
        if not old.startswith(BASE+'/releases/'):raise RuntimeError('Unexpected active release path')
        with sftp.file(BASE+'/deployment.json') as stream:prior=json.load(stream)
        old_revision=prior.get('commit') or prior['source_commit']
        previous_pow=bool(prior.get('pow_enabled',False))
        migrating=prior.get('ingress')!='safeline'
        subprocess.run(['git','merge-base','--is-ancestor',old_revision,revision],cwd=REPO,check=True)
        old_compose=compose(old,exists(old+'/'+DOMAIN_OVERRIDE))
        active_values={}
        for line in command(old_compose+'config --environment').splitlines():
            key,separator,value=line.partition('=')
            if separator and key in DOMAIN_ENV_KEYS:
                active_values[key]=value
        previous_domains,domains=production_domains(active_values,args.domain,args.domain_aliases)
        cdn_domain,cdn_origin_host=cdn_configuration(active_values,domains,args.cdn_domain,args.cdn_origin_host)
        if cdn_domain:
            raise RuntimeError('Configure the public CDN at the SafeLine ingress and retire the old dedicated origin before deployment.')
        cdn_changed=(cdn_domain,cdn_origin_host)!=(active_values.get('OMP_CDN_DOMAIN',''),active_values.get('OMP_CDN_ORIGIN_HOST',''))
        selected=site_domains({'OMP_DOMAIN':args.health_domain or PRODUCTION_DOMAIN})[0]
        if selected not in domains:
            raise RuntimeError('Health check hostname must be a configured site domain')
        checked_domains=domains if args.health_domain is None else tuple(dict.fromkeys(
            (selected,*(domain for domain in domains if domain not in previous_domains))))
        config_only=old_revision==revision
        recovery_id=revision
        if config_only:
            if domains==previous_domains and not previous_pow and not cdn_changed and not migrating:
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
        for relative in ('compose.yaml','deploy/compose.production.yaml','deploy/init-postgres.sql',
                         edge.OVERRIDE,edge.ORIGIN,edge.STAGE,edge.MATCHER):
            if config_only and exists(old+'/'+relative):
                with sftp.file(old+'/'+relative) as stream:content=stream.read()
            else:
                content=(REPO/relative).read_bytes()
            write(release+'/'+relative,content)
        if config_only:
            with sftp.file(old+'/deploy/Caddyfile') as stream:content=proxy_caddyfile(stream.read())
            caddy_tag=None
            if exists(old+'/deploy/Dockerfile.caddy'):
                with sftp.file(old+'/deploy/Dockerfile.caddy') as stream:
                    write(release+'/deploy/Dockerfile.caddy',stream.read())
        else:
            content=proxy_caddyfile((REPO/'deploy/Caddyfile').read_bytes())
            caddy_dockerfile=(REPO/'deploy/Dockerfile.caddy').read_bytes()
            caddy_tag='openmarkingplatform/caddy:'+hashlib.sha256(caddy_dockerfile).hexdigest()[:12]
            write(release+'/deploy/Dockerfile.caddy',caddy_dockerfile)
            command('docker image inspect '+shlex.quote(caddy_tag)+' >/dev/null 2>&1 || docker build -q -t '
                    +shlex.quote(caddy_tag)+' -f '+shlex.quote(release+'/deploy/Dockerfile.caddy')+' '
                    +shlex.quote(release+'/deploy'),timeout=600)
        write(release+'/deploy/Caddyfile',content)
        write(release+'/'+DOMAIN_OVERRIDE,domain_override(domains,cdn_domain,cdn_origin_host))
        release_compose=compose(release,include_domains=True)
        with sftp.file(old+'/.env') as stream:env=stream.read().decode()
        values={'OMP_IMAGE':tag,'OMP_DOMAIN':domains[0],'OMP_DOMAIN_ALIASES':','.join(domains[1:]),
                'OMP_API_DOCS':'off','OMP_POW_ENABLED':'off'}
        values.update(OMP_CDN_DOMAIN='',OMP_CDN_ORIGIN_HOST='',OMP_CDN_ORIGIN_TOKEN='')
        if caddy_tag:
            values['OMP_CADDY_IMAGE']=caddy_tag
        if domains[0]!=previous_domains[0] and not active_values.get('OMP_RP_ID'):
            values['OMP_RP_ID']=previous_domains[0]
        write(release+'/.env',set_environment(env,values))
        write(release+'/source-commit.txt',revision+'\n',0o644)
        command(release_compose+'config --quiet')
        current_proxy_image=caddy_tag or command("docker inspect -f '{{.Config.Image}}' omp-production-proxy-1")
        origin_options=edge.origin_configuration(command,release,domains,current_proxy_image)
        edge.preflight(command,release,domains,origin_options,migrating)
        phase('safeline_preflight_verified',domains=domains)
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
            bundle=out/'context.tar.gz'
            with tarfile.open(bundle,'w:gz') as archive:
                archive.add(REPO/'Dockerfile',arcname='Dockerfile')
                archive.add(REPO/'requirements.txt',arcname='requirements.txt')
                archive.add(wheels,arcname='wheels')
                archive.add(REPO/'server',arcname='server',filter=lambda entry:None if '__pycache__' in Path(entry.name).parts or entry.name.endswith('.pyc') else entry)
                archive.add(REPO/'web/dist',arcname='web/dist')
            command('install -d -m 0755 '+shlex.quote(release+'/build'))
            sftp.put(str(bundle),release+'/build/context.tar.gz')
            if command('sha256sum '+shlex.quote(release+'/build/context.tar.gz')).split()[0]!=hashlib.sha256(bundle.read_bytes()).hexdigest():raise RuntimeError('Upload checksum mismatch')
            phase('building_cloud_image',commit=revision)
            command('tar -xzf '+shlex.quote(release+'/build/context.tar.gz')+' -C '+shlex.quote(release+'/build'))
            command(shlex.join(['docker','build','--pull=false','--target','cloud-release','--build-arg',
                                'CLOUD_BASE='+base_image,'--build-arg','DEBIAN_MIRROR=https://mirrors.cloud.tencent.com',
                                '--build-arg','OMP_BUILD_COMMIT='+revision,
                                '-q','-t',tag,release+'/build']),timeout=600)
            command('rm -rf '+shlex.quote(release+'/build'))
        # Always take one validated recovery point before a deployment.
        backup_script=(REPO/'deploy/database_backup.py').read_text(encoding='utf-8')
        write(release+'/deploy/database_backup.py',backup_script)
        command('docker cp '+shlex.quote(release+'/deploy/database_backup.py')+' omp-production-api-1:/tmp/omp-deployment-backup.py')
        backup=json.loads(command('docker exec -e PYTHONPATH=/app omp-production-api-1 python /tmp/omp-deployment-backup.py prepare '+recovery_id))
        phase('backup_verified',backup=backup['backup'])
        if command('readlink -f '+BASE+'/current')!=old:raise RuntimeError('Active release changed during preparation')
        changed=True
        proxy_changed=True
        # The API resolves its trusted proxy address at startup.
        command(release_compose+'up -d --no-build --no-deps --wait --wait-timeout 150 --timeout 90 proxy',timeout=240)
        if migrating:
            edge_promoted=True
            edge.start_edge(command)
        command(release_compose+'up -d --no-build --no-deps --wait --wait-timeout 150 --timeout 90 api worker scheduler',timeout=240)
        edge.verify_private_origin(command)
        url='https://'+selected
        with https_connect_address(args.connect_address,checked_domains), httpx.Client(timeout=12,trust_env=False) as http:
            for domain in checked_domains:
                verify_domain(http,domain,local_build)
                status=http.get('https://'+domain+'/api/waf-pow/status').raise_for_status().json()
                if status.get('status')!='disabled':
                    raise RuntimeError('Unexpected browser challenge on '+domain)
            route_inventory='from server.main import app; import json; print(json.dumps(sorted(app.openapi()["paths"])))'
            routes=set(json.loads(command('docker exec -e PYTHONPATH=/app omp-production-api-1 python -c '+shlex.quote(route_inventory))))
            log_routes={p for p in routes if p.startswith('/api/v1/system/http-guard')}
            if log_routes!={'/api/v1/system/http-guard/'+suffix for suffix in ('overview','events','analytics','timeline')}:
                raise RuntimeError('The application must expose only its four read-only access statistics routes')
            for route in ('/api/v1/gradebook','/api/v1/comparison','/api/v1/conversion-bindings','/api/v1/projects/{identifier}/files','/api/v1/system/service-status',
                          '/api/v1/system/site-domains','/api/v1/system/site-origin',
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
        metadata={**prior,'commit':revision,'source_commit':revision,'release':release,'previous_release':old,'image':tag,'images':{**prior.get('images',{}),'api':image_id},'backup':backup['backup'],'domains':domains,'cdn_domain':cdn_domain,'cdn_origin_host':cdn_origin_host,'ingress':'safeline','pow_enabled':False,'frontend_code_commit':revision,'backend_code_commit':revision,'worker_code_commit':revision}
        if previous_pow:
            pool_changed=True
            command(release_compose+'stop pow-pool',timeout=45)
        write(release+'/deployment.before.json',json.dumps(prior))
        write(BASE+'/deployment.json',json.dumps(metadata))
        # Rotate only recovery points registered by this release tool.
        command('docker cp '+shlex.quote(release+'/deploy/database_backup.py')+' omp-production-api-1:/tmp/omp-deployment-backup.py')
        rotation=json.loads(command('docker exec -e PYTHONPATH=/app omp-production-api-1 python /tmp/omp-deployment-backup.py complete '+recovery_id))
        changed=False
        phase('backup_rotation',**rotation)
        installers = prune_scanner_installers(command)
        phase('scanner_installer_retention', **installers)
        # Prune older release directories (keep current and previous) and unused images/build cache.
        keep_releases={Path(release).name,Path(old).name}
        keep_images={'openmarkingplatform/api:base',tag,image}
        prune_cmd=(
            'for d in '+BASE+'/releases/*; do '
            'b=$(basename "$d"); '
            'if [ -d "$d" ] && [ "$b" != '+shlex.quote(Path(release).name)+' ] && [ "$b" != '+shlex.quote(Path(old).name)+' ]; then rm -rf "$d"; fi; '
            'done; '
            'rm -rf '+shlex.quote(old+'/build')+'; '
            'for img in $(docker images --format "{{.Repository}}:{{.Tag}}" openmarkingplatform/api); do '
            'if [ "$img" != "openmarkingplatform/api:base" ] && [ "$img" != '+shlex.quote(tag)+' ] && [ "$img" != '+shlex.quote(image)+' ] && [ "$img" != "openmarkingplatform/api:<none>" ]; then docker rmi "$img" >/dev/null 2>&1 || true; fi; '
            'done; '
            'docker image prune -f >/dev/null 2>&1 || true; '
            'docker builder prune -f --keep-storage=500MB >/dev/null 2>&1 || true'
        )
        command(prune_cmd,timeout=180)
        phase('server_cleanup',kept_releases=sorted(keep_releases),kept_images=sorted(keep_images))
        report={'commit':revision,'release':release,'url':url,'domains':domains,'checked_domains':checked_domains,'ingress':'safeline','pow_enabled':False,'backup':backup['backup'],'removed_backups':rotation['removed'],'build':local_build,'checks':'SafeLine TLS and both traffic paths, unexposed origin, access analytics, disabled browser challenge, core routes and assistant OAuth'}
        (out/'deployment.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
        phase('deployed',**report)
    except Exception:
        if changed and old:
            try:
                if edge_promoted:
                    edge.start_edge(command,stage=True)
                if pool_changed and previous_pow:
                    command(old_compose+'up -d --no-build --no-deps pow-pool',timeout=45)
                previous_up=old_compose+'up -d --no-build --no-deps --wait --wait-timeout 150 '
                if proxy_changed:
                    command(previous_up+'proxy',timeout=240)
                command(previous_up+'api worker scheduler',timeout=240)
                if published and command('readlink -f '+BASE+'/current')==release:
                    command('ln -sfn '+shlex.quote(old)+' '+BASE+'/current.next && mv -Tf '+BASE+'/current.next '+BASE+'/current')
                    write(BASE+'/deployment.json',json.dumps(prior))
            except Exception as rollback_error:
                print('Cloud rollback needs attention: '+str(rollback_error),file=sys.stderr)
        raise
    finally:sftp.close();ssh.close()


if __name__=='__main__':main()
