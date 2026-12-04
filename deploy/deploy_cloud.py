"""Verify this checkout, deploy to the existing cloud stack and rotate its release recovery point.

Authentication: OMP_DEPLOY_ACCESS_DIR may point to a private secure_access module.
Otherwise set OMP_DEPLOY_HOST, OMP_DEPLOY_USER and OMP_DEPLOY_KEY or
OMP_DEPLOY_PASSWORD. Credentials are never packaged or printed.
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
import paramiko

REPO=Path(__file__).resolve().parents[1]
BASE='/opt/openmarkingplatform'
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
    private=os.getenv('OMP_DEPLOY_ACCESS_DIR')
    if private:
        sys.path.insert(0,private)
        from secure_access import connect as authenticated_connect
        return authenticated_connect()[0]
    client=paramiko.SSHClient();client.load_system_host_keys()
    client.connect(os.environ['OMP_DEPLOY_HOST'],username=os.environ['OMP_DEPLOY_USER'],
                   key_filename=os.getenv('OMP_DEPLOY_KEY'),password=os.getenv('OMP_DEPLOY_PASSWORD'),timeout=20)
    return client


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


def verify_cdn_origin(command,release,build,enable_pow,cdn_domain,origin_address):
    # Read the generated values directly on the origin. The credential stays
    # out of process arguments, deployment receipts and HTTP errors.
    probe = """import json, pathlib, sys, urllib.request, urllib.error
envfile, expected, pow_mode, validation_file, origin_address = sys.argv[1:]
settings = dict(line.split('=',1) for line in pathlib.Path(envfile).read_text().splitlines() if '=' in line)
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
def fetch(headers, path='/api/v1/system/build', data=None, port=8088, method=None):
    req = urllib.request.Request(f'http://127.0.0.1:{port}'+path, headers=headers, data=data, method=method)
    try:
        with opener.open(req, timeout=8) as response:
            assert response.geturl()==req.full_url, 'Unexpected origin redirect'
            return response.status, response.read()
    except urllib.error.HTTPError as exc:
        return exc.code, b''
headers = {'Host':settings['OMP_CDN_ORIGIN_HOST'], 'EO-Connecting-IP':origin_address}
assert fetch(headers)[0] == 403, 'CDN origin requires its credential'
file_path = pathlib.Path(validation_file)
file_result = (200,file_path.read_bytes()) if file_path.is_file() else (404,b'')
path='/.well-known/pki-validation/fileauth.txt'
for port,host in ((80,settings['OMP_CDN_DOMAIN']), (8088,settings['OMP_CDN_DOMAIN']), (8088,settings['OMP_CDN_ORIGIN_HOST'])):
    public={'Host':host}
    assert fetch(public,path,port=port)==file_result, 'Incorrect public certificate validation file'
    assert fetch(public,path,port=port,method='HEAD')==(file_result[0],b''), 'Incorrect validation HEAD'
    denied=404 if port==80 else 403
    assert fetch(public,path,port=port,method='POST')[0]==denied, 'Unexpected validation method allowed'
    assert fetch(public,'/.well-known/pki-validation/other.txt',port=port)[0]==denied, 'Unexpected validation path allowed'
headers['X-OMP-Origin-Token'] = settings['OMP_CDN_ORIGIN_TOKEN']
status, data = fetch(headers)
assert status == 200, f'Origin build request returned HTTP {status} for the deployment host'
assert json.loads(data)['commit'] == expected, 'CDN origin build mismatch'
if pow_mode == 'on':
    headers.update({'Origin':'https://'+settings['OMP_CDN_DOMAIN'], 'Content-Type':'application/json'})
    status, data = fetch(headers, '/api/waf-pow/challenge', b'{"client":"browser"}')
    assert status == 200 and json.loads(data).get('id'), 'CDN browser origin validation failed'
"""
    command(shlex.join(['python3','-c',probe,release+'/.env',build['commit'],'on' if enable_pow else 'off',
                        BASE+'/cdn-validation/'+cdn_domain+'/fileauth.txt',str(origin_address)]),timeout=30)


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
    from deploy.waf_release import verify_pow, wait_for_pow_pool

    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--skip-verify',action='store_true',help='Use only after deploy/verify.ps1 passed for this commit')
    parser.add_argument('--clear-existing-archives',action='store_true',help='Restore referenced originals then remove all existing generated archives')
    parser.add_argument('--pow', choices=('on', 'off'), help='Set enforcement after compatible scanner clients are published. Defaults to previous deployment setting.')
    parser.add_argument('--domain',help='Set the primary ingress hostname. The old hostname remains an alias unless aliases are specified.')
    parser.add_argument('--domain-aliases',help='Set the entire comma-separated hostname alias list. An empty value clears aliases.')
    parser.add_argument('--cdn-domain',help='Configure the public HTTPS name terminating at the CDN. An empty value removes the HTTP origin.')
    parser.add_argument('--cdn-origin-host',help='Set the Host sent by the CDN on HTTP port 8088. Defaults to the primary origin name on first setup.')
    parser.add_argument('--verify-cdn',action='store_true',help='Verify the deployed CDN over public DNS and HTTPS after edge onboarding.')
    parser.add_argument('--health-domain',help='Check this configured hostname and any newly added hostnames during deployment.')
    parser.add_argument('--connect-address',type=ipaddress.ip_address,
                        help='Connect to this IP for HTTPS verification with the original hostname and certificate checks.')
    args=parser.parse_args()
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
    cdn_token=''

    def command(value,timeout=180):
        _,stdout,stderr=ssh.exec_command(value,timeout=timeout)
        content=stdout.read().decode();error=stderr.read().decode();status=stdout.channel.recv_exit_status()
        if status:
            if cdn_token:
                error=error.replace(cdn_token,'[redacted]')
            raise RuntimeError('Cloud command failed: '+error[-1800:])
        return content.strip()

    def write(path,value,mode=0o600):
        with sftp.file(path,'w') as stream:stream.write(value)
        sftp.chmod(path,mode)

    def compose(path,include_domains=False):
        base='cd '+shlex.quote(path)+' && docker compose -p omp-production -f compose.yaml -f deploy/compose.production.yaml '
        return base+('-f '+DOMAIN_OVERRIDE+' ' if include_domains else '')

    def exists(path):
        try:
            sftp.stat(path)
        except FileNotFoundError:
            return False
        return True

    def phase(name,**values):print(json.dumps({'phase':name,**values},ensure_ascii=False),flush=True)
    release=BASE+'/releases/'+revision[:10]
    pool_changed=False
    try:
        old=command('readlink -f '+BASE+'/current')
        if not old.startswith(BASE+'/releases/'):raise RuntimeError('Unexpected active release path')
        with sftp.file(BASE+'/deployment.json') as stream:prior=json.load(stream)
        old_revision=prior.get('commit') or prior['source_commit']
        previous_pow=bool(prior.get('pow_enabled',False))
        enable_pow=previous_pow if args.pow is None else args.pow=='on'
        subprocess.run(['git','merge-base','--is-ancestor',old_revision,revision],cwd=REPO,check=True)
        old_compose=compose(old,exists(old+'/'+DOMAIN_OVERRIDE))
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
        recovery_id=revision
        if config_only:
            if domains==previous_domains and enable_pow==previous_pow and not cdn_changed:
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
        for relative in ('compose.yaml','deploy/compose.production.yaml','deploy/init-postgres.sql'):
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
        if cdn_domain:
            origin_address=ipaddress.ip_address(ssh.get_transport().getpeername()[0])
            if not origin_address.is_global:
                origin_address=args.connect_address
            if not origin_address or not origin_address.is_global or origin_address.is_multicast:
                raise RuntimeError('The CDN origin probe requires the deployment server public IP. Supply --connect-address if SSH uses a private connection.')
            credential_helper=(REPO/'deploy/cdn_origin_credentials.py').read_text(encoding='utf-8')
            command(shlex.join(['python3','-c',credential_helper,BASE,old,cdn_domain]))
            with sftp.file(BASE+'/cdn-origin-credentials/'+cdn_domain) as stream:
                cdn_token=stream.read().decode('ascii').strip()
            from deploy.cdn_origin_credentials import valid_token
            valid_token(cdn_token)
            command(shlex.join(['install','-d','-m','0755',BASE+'/cdn-validation/'+cdn_domain]))
            write(release+'/deploy/edge-origin.caddy',(REPO/'deploy/edge-origin.caddy').read_bytes())
        write(release+'/'+DOMAIN_OVERRIDE,domain_override(domains,cdn_domain,cdn_origin_host))
        release_compose=compose(release,include_domains=True)
        with sftp.file(old+'/.env') as stream:env=stream.read().decode()
        values={'OMP_IMAGE':tag,'OMP_DOMAIN':domains[0],'OMP_DOMAIN_ALIASES':','.join(domains[1:]),
                'OMP_API_DOCS':'off','OMP_POW_ENABLED':'on' if enable_pow else 'off'}
        values.update(OMP_CDN_DOMAIN=cdn_domain,OMP_CDN_ORIGIN_HOST=cdn_origin_host,OMP_CDN_ORIGIN_TOKEN=cdn_token)
        if caddy_tag:
            values['OMP_CADDY_IMAGE']=caddy_tag
        if domains[0]!=previous_domains[0] and not active_values.get('OMP_RP_ID'):
            values['OMP_RP_ID']=previous_domains[0]
        write(release+'/.env',set_environment(env,values))
        write(release+'/source-commit.txt',revision+'\n',0o644)
        command(release_compose+'config --quiet')
        command(release_compose+'run --rm -T --no-deps --entrypoint caddy proxy adapt --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null')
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
                archive.add(REPO/'third_party/libinjection',arcname='third_party/libinjection')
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
            native_check="from pathlib import Path; from server.http_guard_inspection import VERSION,engine_status; assert engine_status()=={'ready':True,'version':VERSION} and Path('/usr/local/share/licenses/libinjection/COPYING').is_file()"
            command(shlex.join(['docker','run','--rm','--network=none','--entrypoint','python',tag,'-c',native_check]))
            command('rm -rf '+shlex.quote(release+'/build'))
        # Always take one validated recovery point before a deployment.
        backup_script=(REPO/'deploy/database_backup.py').read_text(encoding='utf-8')
        write(release+'/deploy/database_backup.py',backup_script)
        command('docker cp '+shlex.quote(release+'/deploy/database_backup.py')+' omp-production-api-1:/tmp/omp-deployment-backup.py')
        backup=json.loads(command('docker exec -e PYTHONPATH=/app omp-production-api-1 python /tmp/omp-deployment-backup.py prepare '+recovery_id))
        phase('backup_verified',backup=backup['backup'])
        if command('readlink -f '+BASE+'/current')!=old:raise RuntimeError('Active release changed during preparation')
        changed=True
        if enable_pow:
            pool_changed=True
            command(release_compose+'up -d --no-build --no-deps pow-pool',timeout=45)
            phase('pow_pool_ready',counts=wait_for_pow_pool(command,release_compose))
        proxy_changed=True
        # The API resolves its trusted proxy address at startup.
        command(release_compose+'up -d --no-build --no-deps --wait --wait-timeout 150 --timeout 90 proxy',timeout=240)
        command(release_compose+'up -d --no-build --no-deps --wait --wait-timeout 150 --timeout 90 api worker scheduler',timeout=240)
        command("docker exec omp-production-api-1 python -c "+shlex.quote("from server.http_guard_inspection import engine_status; assert engine_status()['ready'], 'HTTP inspection engine unavailable'"))
        if cdn_domain:
            verify_cdn_origin(command,release,local_build,enable_pow,cdn_domain,origin_address)
            phase('cdn_origin_verified',domain=cdn_domain,origin_host=cdn_origin_host,port=8088)
        url='https://'+selected
        with https_connect_address(args.connect_address,checked_domains), httpx.Client(timeout=12,trust_env=False) as http:
            for domain in checked_domains:
                if enable_pow:
                    verify_pow(http,'https://'+domain)
                verify_domain(http,domain,local_build)
            if enable_pow and checked_domains[-1]!=selected:
                verify_pow(http,url)
            route_inventory='from server.main import app; import json; print(json.dumps(sorted(app.openapi()["paths"])))'
            routes=set(json.loads(command('docker exec -e PYTHONPATH=/app omp-production-api-1 python -c '+shlex.quote(route_inventory))))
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
        metadata={**prior,'commit':revision,'source_commit':revision,'release':release,'previous_release':old,'image':tag,'images':{**prior.get('images',{}),'api':image_id},'backup':backup['backup'],'domains':domains,'cdn_domain':cdn_domain,'cdn_origin_host':cdn_origin_host,'pow_enabled':enable_pow,'frontend_code_commit':revision,'backend_code_commit':revision,'worker_code_commit':revision}
        if previous_pow and not enable_pow:
            pool_changed=True
            command(release_compose+'stop pow-pool',timeout=45)
        write(release+'/deployment.before.json',json.dumps(prior))
        write(BASE+'/deployment.json',json.dumps(metadata))
        # Rotate only recovery points registered by this release tool.
        command('docker cp '+shlex.quote(release+'/deploy/database_backup.py')+' omp-production-api-1:/tmp/omp-deployment-backup.py')
        rotation=json.loads(command('docker exec -e PYTHONPATH=/app omp-production-api-1 python /tmp/omp-deployment-backup.py complete '+recovery_id))
        changed=False
        phase('backup_rotation',**rotation)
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
        report={'commit':revision,'release':release,'url':url,'domains':domains,'checked_domains':checked_domains,'cdn_domain':cdn_domain,'cdn_origin_host':cdn_origin_host,'pow_enabled':enable_pow,'backup':backup['backup'],'removed_backups':rotation['removed'],'build':local_build,'checks':'syntax, frontend build, build identity, configured HTTPS domains, route inventory, disabled API reference and isolated assistant OAuth'}
        (out/'deployment.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
        phase('deployed',**report)
    except Exception:
        if changed and old:
            try:
                if pool_changed and previous_pow:
                    command(old_compose+'up -d --no-build --no-deps pow-pool',timeout=45)
                previous_up=old_compose+'up -d --no-build --no-deps --wait --wait-timeout 150 '
                if proxy_changed:
                    command(previous_up+'proxy',timeout=240)
                command(previous_up+'api worker scheduler',timeout=240)
                if published and command('readlink -f '+BASE+'/current')==release:
                    command('ln -sfn '+shlex.quote(old)+' '+BASE+'/current.next && mv -Tf '+BASE+'/current.next '+BASE+'/current')
                    write(BASE+'/deployment.json',json.dumps(prior))
                if pool_changed and not previous_pow:
                    command(release_compose+'stop pow-pool',timeout=45)
            except Exception as rollback_error:
                print('Cloud rollback needs attention: '+str(rollback_error),file=sys.stderr)
        raise
    finally:sftp.close();ssh.close()


if __name__=='__main__':main()
