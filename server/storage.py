import os
import hashlib
import json
import time
import threading
from functools import lru_cache
from uuid import uuid4
from pathlib import Path, PurePosixPath
from urllib.parse import quote, urlencode
from fastapi import HTTPException
import httpx
from . import db as database
from .db import connect,objects,put,find,get
from .data.blobs import DirectObjectAdapter, LocalFiles, S3Files, SFTPFiles, WebDAVFiles


def safe_key(key):
    path=PurePosixPath(key)
    if not key or not path.parts or path.is_absolute() or '..' in path.parts or '\\' in key or ':' in key or any(ord(c)<32 for c in key):raise ValueError('储存路径无效')
    return str(path)


def confined_path(root, relative):
    """Resolve a named entry under its root without following storage aliases."""
    root = os.path.realpath(root)
    expected = Path(root) / safe_key(relative)
    resolved = os.path.realpath(expected)
    if not resolved.startswith(root.rstrip(os.sep) + os.sep):
        raise ValueError('储存路径超出数据目录')
    path = Path(resolved)
    if path != expected:
        raise ValueError('储存路径指向其他文件')
    return path


def direct_child(root, filename):
    if '/' in filename:
        raise ValueError('储存文件名无效')
    return confined_path(root, filename)


def local_path(relative):
    return confined_path(database.ROOT, relative)


def storage_file(folder, filename):
    return direct_child(local_path(folder), filename)


def expected_hash(db,relative):
    parts=relative.split('/')
    if len(parts)!=2 or parts[0] not in ('pages','assets') or '.' not in parts[1]:return None
    identifier,suffix=parts[1].split('.',1);record=get(db,identifier,parts[0]) or {}
    from .scan_files import hash_field
    field=hash_field('.'+suffix) if parts[0]=='pages' else 'sha256'
    return record.get(field)


def backend():return os.getenv('OMP_STORAGE','local')


def location():
    keys=('OMP_STORAGE','OMP_STORAGE_PREFIX','OMP_S3_ENDPOINT','OMP_S3_BUCKET','OMP_SFTP_HOST','OMP_SFTP_PORT','OMP_SFTP_ROOT','OMP_WEBDAV_URL')
    return hashlib.sha256(json.dumps({k:os.getenv(k,'') for k in keys},sort_keys=True).encode()).hexdigest()


def _make_s3_client(endpoint, region, access_key, secret_key, addressing, *, isolated=False):
    import boto3
    from botocore.config import Config
    factory = boto3.session.Session().client if isolated else boto3.client
    return factory(
        's3', endpoint_url=endpoint, region_name=region,
        aws_access_key_id=access_key, aws_secret_access_key=secret_key,
        config=Config(signature_version='s3v4', s3={'addressing_style': addressing},
                      connect_timeout=10, read_timeout=30, retries={'max_attempts': 2}),
    )


# ROS requests use a bounded set of botocore pools keyed by current endpoint
# and credentials. A changed connection automatically selects a different pool.
_ros_client_lock = threading.Lock()


@lru_cache(maxsize=8)
def _ros_client(endpoint, region, access_key, secret_key, addressing):
    return _make_s3_client(endpoint, region, access_key, secret_key, addressing, isolated=True)


class Storage:
    def __init__(self,project_id=None,connection_id=None,settings=None):
        if project_id and not connection_id:
            with connect() as db:
                project=get(db,project_id,'projects') or {}
                connection_id=project.get('storage_connection_id')
                if project.get('storage_mode')=='local' and settings is None:
                    settings={'kind':'local'}
                elif not connection_id and settings is None:
                    from .storage_connections import default_connection_id
                    connection_id=default_connection_id(db)
        if connection_id and settings is None:
            from .storage_connections import config
            settings=config(connection_id)
        self.settings=settings or {}
        self.connection_id=connection_id or self.settings.get('id')
        self.kind=self.settings.get('kind',backend())
        self.prefix=self.settings.get('prefix',os.getenv('OMP_STORAGE_PREFIX','omp')).strip('/')
        self.bucket=self.settings.get('bucket',os.getenv('OMP_S3_BUCKET'))
        s3 = lambda: S3Files(self.s3, self.bucket)
        drivers = {
            'local': lambda: LocalFiles(local_path),
            's3': s3, 'ros': s3,
            'webdav': lambda: WebDAVFiles(self.dav, os.environ['OMP_WEBDAV_URL']),
            'sftp': lambda: SFTPFiles(self.ssh, os.getenv('OMP_SFTP_ROOT', '.')),
        }
        if self.kind not in drivers:
            raise ValueError('储存后端无效')
        self.adapter = drivers[self.kind]()

    @property
    def supports_direct_upload(self):
        return isinstance(self.adapter, DirectObjectAdapter)
    def location(self):
        if not self.connection_id:return location()
        return hashlib.sha256(json.dumps({k:self.settings.get(k) for k in ('kind','endpoint','bucket','prefix')},sort_keys=True).encode()).hexdigest()
    def key(self,key):return '/'.join(filter(None,[self.prefix,safe_key(key)]))
    def s3(self):
        settings = (
            self.settings.get('endpoint', os.getenv('OMP_S3_ENDPOINT')) or None,
            self.settings.get('region', os.getenv('OMP_S3_REGION', 'us-east-1')),
            self.settings.get('access_key') or os.environ['OMP_S3_ACCESS_KEY'],
            self.settings.get('secret_key') or os.environ['OMP_S3_SECRET_KEY'],
            self.settings.get('addressing', os.getenv('OMP_S3_ADDRESSING', 'path')),
        )
        if self.kind == 'ros':
            with _ros_client_lock:
                return _ros_client(*settings)
        return _make_s3_client(*settings)
    def dav(self):
        return httpx.Client(auth=(os.environ['OMP_WEBDAV_USER'],os.environ['OMP_WEBDAV_PASSWORD']),timeout=60,follow_redirects=False)
    def ssh(self):
        import paramiko
        client=paramiko.SSHClient();client.load_system_host_keys()
        if os.getenv('OMP_SFTP_KNOWN_HOSTS'):client.load_host_keys(os.environ['OMP_SFTP_KNOWN_HOSTS'])
        client.connect(os.environ['OMP_SFTP_HOST'],port=int(os.getenv('OMP_SFTP_PORT','22')),username=os.environ['OMP_SFTP_USER'],password=os.getenv('OMP_SFTP_PASSWORD'),key_filename=os.getenv('OMP_SFTP_KEY') or None,timeout=15)
        return client
    def upload(self,source,key):
        self.adapter.upload(source, self.object_key(key))

    def object_key(self, key):
        return safe_key(key) if self.kind == 'local' else self.key(key)

    def download(self,key,target,expected=None):
        key=self.object_key(key);target.parent.mkdir(parents=True,exist_ok=True)
        temporary=target.parent/(uuid4().hex+'.download')
        try:
            self.adapter.download(key, temporary)
            if expected:
                with temporary.open('rb') as stream:digest=hashlib.file_digest(stream,'sha256').hexdigest()
                if digest!=expected:raise FileNotFoundError('远端文件与当前记录版本不一致')
            temporary.replace(target)
        finally:temporary.unlink(missing_ok=True)
    def signed_url(self,key,expires=120):
        if self.supports_direct_upload:
            return self.adapter.signed_url(self.key(key), expires)
    def presigned_put_url(self,key,content_type='image/jpeg',expires=300):
        if self.supports_direct_upload:
            return self.adapter.signed_url(self.key(key), expires, content_type=content_type)
    def put_bytes(self,key,data,content_type='application/octet-stream'):
        key=safe_key(key)
        if self.supports_direct_upload:
            self.adapter.put(self.key(key), data, content_type)
            return
        raise HTTPException(409,'当前存储后端不支持对象直接写入')
    def delete_object(self,key):
        key=safe_key(key)
        if not self.supports_direct_upload:
            raise HTTPException(409,'当前存储后端不支持对象直接删除')
        self.adapter.delete(self.key(key))
    def read_bytes(self,key):
        key=safe_key(key)
        if self.supports_direct_upload:
            try:
                body=self.adapter.stream(self.key(key))
            except Exception as error:
                raise HTTPException(409,'对象存储中未找到已直传文件，请重新上传') from error
            try:
                return body.read(32*1024*1024+1)
            finally:
                body.close()
        raise HTTPException(409,'当前存储后端不支持对象字节校验')
    def fetch_crop(self,key,rect,force=False):
        if not (force or self.settings.get('media_enabled')) or not self.settings.get('media_url'):raise ValueError('媒体处理未启用')
        from botocore.awsrequest import AWSRequest
        from botocore.auth import S3SigV4QueryAuth
        from PIL import Image
        import io
        x,y,w,h=rect
        if any(not isinstance(v,int) for v in rect) or min(x,y)<0 or min(w,h)<=0:raise ValueError('裁切坐标无效')
        request=AWSRequest(method='GET',url=self.settings['media_url'].rstrip('/')+'/'+quote(self.key(key),safe='/')+'?'+urlencode({'rect':','.join(map(str,rect)),'fmt':'png'}))
        client=self.s3()
        S3SigV4QueryAuth(client._request_signer._credentials,'s3',self.settings.get('region','us-east-1'),expires=60).add_auth(request)
        with httpx.Client(timeout=8,follow_redirects=False) as http:
            with http.stream('GET',request.url) as response:
                response.raise_for_status();chunks=[];length=0
                for chunk in response.iter_bytes():
                    length+=len(chunk)
                    if length>30*1024*1024:raise ValueError('媒体图片过大')
                    chunks.append(chunk)
        data=b''.join(chunks)
        with Image.open(io.BytesIO(data)) as image:
            if image.size!=(w,h):raise ValueError(f'媒体裁切未生效：预期 {w}×{h}，返回 {image.width}×{image.height}')
            image.load()
        return data
    def delete(self,key):
        safe_key(key)
        if self.kind != 'local':
            self.adapter.delete(self.key(key))


def for_reference(reference):
    provider=Storage(connection_id=reference.get('connection_id'))
    if provider.kind!=reference.get('backend') or provider.location()!=reference.get('location'):raise ValueError('远端位置与文件目录不一致')
    return provider


_media_cooldowns={}
_media_lock=threading.Lock()


def media_cooldown_key(provider):
    return (provider.connection_id,provider.location(),provider.settings.get('media_url'),provider.settings.get('revision',0))


def media_available(provider):
    now=time.monotonic()
    with _media_lock:
        for key,until in list(_media_cooldowns.items()):
            if until<=now:del _media_cooldowns[key]
        return media_cooldown_key(provider) not in _media_cooldowns


def media_failed(provider):
    with _media_lock:
        if len(_media_cooldowns)>=128:_media_cooldowns.pop(next(iter(_media_cooldowns)))
        _media_cooldowns[media_cooldown_key(provider)]=time.monotonic()+60


def remote_piece(relative,region):
    if relative.startswith('pages/'):
        from .lifecycle import writable
        with connect() as db:
            page=get(db,relative.split('/')[-1].split('.')[0],'pages')
            if page:writable(db,'pages',page)
    # Reuse a locally available corrected page before contacting a beta service.
    if local_path(relative).is_file():return None
    with connect() as db:
        expected=expected_hash(db,relative)
        references=[r for r in find(db,'storage-assets',relative=relative) if r['status']=='stored' and r.get('sha256')==expected and expected]
    for reference in references:
        try:
            provider=for_reference(reference)
            if not provider.settings.get('media_enabled') or not media_available(provider):continue
            x,y,w,h=(region[k]*4 for k in ('x','y','width','height'))
            try:return provider.fetch_crop(reference['key'],(int(x),int(y),int(x+w)-int(x),int(y+h)-int(y)))
            except Exception:
                media_failed(provider)
                continue
        except Exception:continue
    return None


def materialize(relative):
    relative=safe_key(relative);target=local_path(relative)
    if relative.startswith('pages/'):
        from .lifecycle import writable
        from .scan_files import page_suffixes
        page_id, _, extension = relative.split('/')[-1].partition('.')
        with connect() as db:
            page=get(db,page_id,'pages')
            if not page or '.'+extension not in page_suffixes(page):
                raise FileNotFoundError(relative)
            writable(db,'pages',page)
    if target.exists():return target
    with connect() as db:
        expected=expected_hash(db,relative)
        references=[r for r in find(db,'storage-assets',relative=relative) if r['status']=='stored']
        archived=sorted(find(db,'archive-files',relative=relative),key=lambda r:r['created_at'],reverse=True)
    available=False;last_error=None
    for reference in references:
        try:provider=for_reference(reference);available=True
        except Exception:continue
        try:provider.download(reference['key'],target,expected)
        except Exception as error:
            last_error=error
            continue
        ensure_scan_available(relative,target)
        return target
    from .archive import extract_file
    for record in archived:
        if expected and record['sha256']!=expected:continue
        try:
            restored=extract_file(record['archive_id'],relative,{'path':relative,'size':record['size'],'sha256':record['sha256']})
            ensure_scan_available(relative,target)
            return restored
        except FileNotFoundError:continue
    if last_error:raise last_error
    if references and not available:raise FileNotFoundError('文件登记的远端位置与当前存储配置不一致，请恢复原配置或从有效归档恢复')
    raise FileNotFoundError(relative)


def ensure_scan_available(relative,target):
    """Recheck after an in-flight retrieval so a cleared scan is not recreated."""
    if not relative.startswith('pages/'):return
    from .lifecycle import project_for
    from .deletion import removal_started
    with connect() as db:
        db.execute('BEGIN')
        page=get(db,relative.split('/')[-1].split('.')[0],'pages')
        project=get(db,project_for(db,'pages',page),'projects') if page else None
        deleting=db.execute("""SELECT l.plan_id FROM deletion_locks l
            JOIN deletion_files f ON f.plan_id=l.plan_id
            WHERE l.project_id=? AND f.relative=?""", (project['id'],relative)).fetchone() if project else None
        if not page or (deleting and removal_started(get(db,deleting[0],'deletion-plans') or {})):
            target.unlink(missing_ok=True)
            raise HTTPException(410,'该扫描页已移除，无法回取')
    if project and project.get('scans_purged'):
        target.unlink(missing_ok=True)
        raise HTTPException(410,'该考试的扫描文件已清理，保留成绩查询与导出')


def mirror(relative,project_id=None):
    relative=safe_key(relative)
    from .lifecycle import project_writable
    with connect() as db:project_writable(db,project_id)
    provider=Storage(project_id=project_id)
    if provider.kind=='local':return
    key=f'projects/{project_id}/{relative}' if project_id else relative
    source=local_path(relative)
    with source.open('rb') as stream:digest=hashlib.file_digest(stream,'sha256').hexdigest()
    provider.upload(source,key)
    with connect() as db:
        old=next((r for r in find(db,'storage-assets',relative=relative) if r.get('connection_id')==provider.connection_id and r.get('location')==provider.location()),{})
        put(db,'storage-assets',{**old,'relative':relative,'key':key,'project_id':project_id,'connection_id':provider.connection_id,'backend':provider.kind,'location':provider.location(),'size':source.stat().st_size,'sha256':digest,'status':'stored'})
