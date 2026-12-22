"""Administrator-managed S3 connections; credentials stay encrypted at rest."""
import hashlib
import io
import json
import os
import re
import threading
import time
from urllib.parse import urlsplit
from uuid import uuid4

from cryptography.fernet import Fernet, InvalidToken
from fastapi import APIRouter, Depends, HTTPException
from PIL import Image

from . import db as database
from .db import connect, find, get, objects, put
from .dependencies import admin,system_admin, require

router=APIRouter(prefix='/api/v1')
PUBLIC=('id','name','kind','endpoint','bucket','prefix','region','addressing','media_url','media_enabled','is_default','revision','last_test')

_cache_lock=threading.Lock()
_cache_generation=0
_cipher_cache:tuple[str,int,int,Fernet]|None=None
_config_cache:dict[str,tuple[float,dict]]={}
_CONFIG_CACHE_TTL=15.0


def invalidate_cache(identifier=None):
    global _cache_generation
    with _cache_lock:
        _cache_generation+=1
        if identifier is None:
            _config_cache.clear()
        else:
            _config_cache.pop(identifier,None)
    from . import scan_image_access
    scan_image_access.clear_signed_url_cache()


def default_connection_id(db):
    for item in objects(db,'storage-connections'):
        if item.get('is_default'):
            return item['id']
    return None


def cipher(create=False):
    global _cipher_cache
    directory=database.ROOT/'private';path=directory/'storage.key'
    if create:
        directory.mkdir(parents=True,exist_ok=True);directory.chmod(0o700)
        try:
            fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
        except FileExistsError:pass
        else:
            with os.fdopen(fd,'wb') as stream:stream.write(Fernet.generate_key())
    try:
        stat=path.stat()
        key_id=str(path)
        with _cache_lock:
            if _cipher_cache and _cipher_cache[0]==key_id and _cipher_cache[1]==stat.st_mtime_ns and _cipher_cache[2]==stat.st_size:
                return _cipher_cache[3]
        instance=Fernet(path.read_bytes())
        with _cache_lock:
            _cipher_cache=(key_id,stat.st_mtime_ns,stat.st_size,instance)
        return instance
    except (FileNotFoundError,ValueError):raise HTTPException(409,'存储凭据密钥不可用，请重新录入连接凭据')


def public(value):
    return {**{k:value.get(k) for k in PUBLIC},'credentials_saved':bool(value.get('credentials'))}


def config(identifier,connection=None):
    now=time.monotonic()
    read_gen=0
    if connection is None:
        with _cache_lock:
            cached=_config_cache.get(identifier)
            if cached and cached[0]>now:
                return dict(cached[1])
            read_gen=_cache_generation
        with connect() as db:value=require(db,identifier,'storage-connections')
    else:value=require(connection,identifier,'storage-connections')
    try:secret=json.loads(cipher().decrypt(value['credentials'].encode()))
    except (InvalidToken,KeyError):raise HTTPException(409,'存储凭据无法解密，请重新录入')
    merged={**value,**secret}
    if connection is None:
        with _cache_lock:
            if _cache_generation==read_gen:
                if len(_config_cache)>=64:
                    _config_cache.clear()
                _config_cache[identifier]=(time.monotonic()+_CONFIG_CACHE_TTL,merged)
    return dict(merged)


def clean_url(value,label,optional=False):
    value=str(value or '').strip().rstrip('/')
    if optional and not value:return ''
    parsed=urlsplit(value)
    if parsed.scheme not in ('http','https') or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise HTTPException(422,label+'应为不含账号、查询参数的HTTP(S)地址')
    return value


def validated(body,old=None):
    from .storage import safe_key
    value={**(old or {}),**{k:v for k,v in body.items() if k in PUBLIC or k in ('access_key','secret_key')}}
    value['name']=str(value.get('name','')).strip()
    if not value['name'] or len(value['name'])>100:raise HTTPException(422,'请填写100字以内的连接名称')
    if value.get('kind') not in ('s3','ros'):raise HTTPException(422,'连接类型应为S3/MinIO或ROS')
    value['endpoint']=clean_url(value.get('endpoint'),'API端点')
    value['media_url']=clean_url(value.get('media_url'),'媒体访问地址',True)
    if not re.fullmatch(r'[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]',str(value.get('bucket',''))):raise HTTPException(422,'存储桶名称无效')
    prefix=str(value.get('prefix','omp')).strip('/')
    try:value['prefix']=safe_key(prefix) if prefix else ''
    except ValueError:raise HTTPException(422,'对象前缀无效')
    value['region']=str(value.get('region') or 'us-east-1')
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,64}',value['region']):raise HTTPException(422,'区域名称无效')
    value['addressing']=value.get('addressing','path')
    if value['addressing'] not in ('path','virtual'):raise HTTPException(422,'寻址方式无效')
    if not isinstance(value.get('media_enabled',False),bool):raise HTTPException(422,'媒体开关应为布尔值')
    value['media_enabled']=value.get('media_enabled',False)
    if not isinstance(value.get('is_default',False),bool):raise HTTPException(422,'默认存储开关应为布尔值')
    value['is_default']=value.get('is_default',False)
    if value['media_enabled'] and not value['media_url']:raise HTTPException(422,'开启媒体处理前请填写桶的媒体访问地址')
    for field in ('access_key','secret_key'):
        value[field]=str(body.get(field) or (old or {}).get(field) or '')
        if not value[field] or len(value[field])>4096:raise HTTPException(422,'请填写Access Key与Secret Key；编辑时留空可保留原值')
    return value


@router.get('/storage-connections')
def listing(current=Depends(system_admin)):
    with connect() as db:
        projects=objects(db,'projects')
        return [{**public(v),'project_count':sum(p.get('storage_connection_id')==v['id'] for p in projects)} for v in objects(db,'storage-connections')]


@router.get('/storage-connections/choices')
def choices(current=Depends(admin)):
    with connect() as db:return [{k:v.get(k) for k in ('id','name','kind','bucket','is_default')} for v in objects(db,'storage-connections')]


def _active_connection_assets(db,identifier):
    active_projects={p['id'] for p in objects(db,'projects')}
    return [
        r for r in find(db,'storage-assets',connection_id=identifier)
        if r.get('status')=='stored' and (not r.get('project_id') or r.get('project_id') in active_projects)
    ]


def save(body,current,identifier=None):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        old=None
        if identifier:
            try:
                old=config(identifier,db)
            except HTTPException as exc:
                if exc.status_code==409 and str(body.get('access_key') or '').strip() and str(body.get('secret_key') or '').strip():
                    old=require(db,identifier,'storage-connections')
                else:
                    raise
        value=validated(body,old)
        if old and any(value.get(k)!=old.get(k) for k in ('kind','endpoint','bucket','prefix')) and _active_connection_assets(db,identifier):
            raise HTTPException(409,'该连接已有文件登记；更换桶、端点或前缀请新增连接，原连接可更新凭据')
        saved={k:value.get(k) for k in PUBLIC if k not in ('id','last_test','revision')}
        saved['revision']=(old or {}).get('revision',0)+1
        saved['credentials']=cipher(True).encrypt(json.dumps({k:value[k] for k in ('access_key','secret_key')}).encode()).decode()
        if identifier:saved['id']=identifier
        result=put(db,'storage-connections',saved,current['id'])
        if result.get('is_default'):
            for other in objects(db,'storage-connections'):
                if other['id']!=result['id'] and other.get('is_default'):
                    other['is_default']=False
                    put(db,'storage-connections',other,current['id'])
        response=public(result)
    invalidate_cache()
    return response


@router.post('/storage-connections/{identifier}/default')
def set_default(identifier:str,body:dict|None=None,current=Depends(system_admin)):
    enabled=bool((body or {}).get('is_default',True))
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        target=require(db,identifier,'storage-connections')
        target['is_default']=enabled
        put(db,'storage-connections',target,current['id'])
        if enabled:
            for other in objects(db,'storage-connections'):
                if other['id']!=identifier and other.get('is_default'):
                    other['is_default']=False
                    put(db,'storage-connections',other,current['id'])
        response=public(target)
    invalidate_cache()
    return response


@router.post('/storage-connections',status_code=201)
def create(body:dict,current=Depends(system_admin)):return save(body,current)


@router.put('/storage-connections/{identifier}')
def update(identifier:str,body:dict,current=Depends(system_admin)):return save(body,current,identifier)


@router.delete('/storage-connections/{identifier}')
def remove(identifier:str,current=Depends(system_admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE');require(db,identifier,'storage-connections')
        if _active_connection_assets(db,identifier) or find(db,'projects',storage_connection_id=identifier):raise HTTPException(409,'连接仍被考试项目或文件引用，请保留以便读取和清理')
        put(db,'storage-connection-events',{'connection_id':identifier,'action':'deleted'},current['id'])
        db.execute('UPDATE objects SET deleted=1 WHERE id=?',(identifier,))
    invalidate_cache(identifier)
    return {'status':'deleted'}


@router.put('/projects/{identifier}/storage')
def bind(identifier:str,body:dict,current=Depends(admin)):
    connection_id=body.get('connection_id')
    delivery=body.get('review_image_delivery')
    ros_only=body.get('ros_scan_only') if 'ros_scan_only' in body else None
    if 'ros_scan_only' in body and not isinstance(ros_only, bool):
        raise HTTPException(422,'ROS 扫描模式无效')
    mode=body.get('storage_mode','connection' if connection_id else 'default')
    if mode not in ('default','local','connection'):raise HTTPException(422,'存储方式无效')
    if mode=='connection' and not connection_id:raise HTTPException(422,'请选择存储连接')
    if mode!='connection':connection_id=None
    if delivery is not None and delivery not in ('direct','proxy'):raise HTTPException(422,'图片访问方式无效')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE');project=require(db,identifier,'projects')
        connection=require(db,connection_id,'storage-connections') if connection_id else None
        effective_ros_only = project.get('ros_scan_only', False) if ros_only is None else ros_only
        if effective_ros_only and (not connection or connection.get('kind') != 'ros'):
            raise HTTPException(422,'仅存 ROS 需要选择明确的 ROS 存储连接')
        project['ros_scan_only'] = effective_ros_only
        project['storage_connection_id']=connection_id or None
        project['storage_mode']=mode
        if delivery is not None:project['review_image_delivery']=delivery
        put(db,'projects',project,current['id'])
    return {'project_id':identifier,'connection_id':connection_id or None}


def probe(value,media=False):
    """Only creates/deletes a unique probe object; never lists existing objects."""
    from .storage import Storage
    provider=Storage(settings=value)
    key='_connection-tests/'+str(uuid4())+'.png'
    image=Image.new('RGB',(80,60),'white');image.paste((17,97,183),(10,20,40,40))
    buffer=io.BytesIO();image.save(buffer,'PNG');content=buffer.getvalue()
    client=provider.s3();written=False;phase='write';started=time.monotonic()
    result={'checked_at':time.time(),'object_io':'failed','media':'not_tested'}
    try:
        client.put_object(Bucket=provider.bucket,Key=provider.key(key),Body=content,ContentType='image/png');written=True
        phase='read'
        response=client.get_object(Bucket=provider.bucket,Key=provider.key(key))
        try:data=response['Body'].read()
        finally:response['Body'].close()
        if hashlib.sha256(data).digest()!=hashlib.sha256(content).digest():raise ValueError('Readback mismatch')
        result['object_io']='passed'
        result['object_io_ms']=round((time.monotonic()-started)*1000)
        if media:
            media_started=time.monotonic()
            try:
                data=provider.fetch_crop(key,(10,20,30,20),force=True)
                with Image.open(io.BytesIO(data)) as cropped:
                    if cropped.size!=(30,20) or cropped.convert('RGB').getpixel((0,0))!=(17,97,183):raise ValueError('Media result mismatch')
                result['media']='passed'
            except Exception as error:
                import httpx
                detail='媒体处理未返回预期裁切图，将使用服务器裁切'
                if isinstance(error,ValueError) and str(error).startswith('媒体裁切未生效'):detail=str(error)+'；将使用服务器裁切'
                result.update(media='unavailable',media_message=detail,media_error_type=type(error).__name__)
                if isinstance(error,httpx.HTTPStatusError):result['media_http_status']=error.response.status_code
            finally:result['media_ms']=round((time.monotonic()-media_started)*1000)
    except Exception as error:
        result.update(object_io='failed',stage=phase,error_type=type(error).__name__)
    finally:
        if written:
            try:client.delete_object(Bucket=provider.bucket,Key=provider.key(key));result['test_object_deleted']=True
            except Exception:result.update(object_io='failed',stage='delete',test_object_deleted=False,cleanup_key=provider.key(key))
    return result


@router.post('/storage-connections/test')
def draft_test(body:dict,current=Depends(system_admin)):
    old=config(body['id']) if body.get('id') else None
    return probe(validated(body,old),body.get('test_media') is True)


@router.post('/storage-connections/{identifier}/test')
def saved_test(identifier:str,body:dict,current=Depends(system_admin)):
    value=config(identifier);result=probe(value,body.get('media') is True)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE');row=require(db,identifier,'storage-connections')
        if row.get('revision')==value.get('revision'):
            row['last_test']=result;put(db,'storage-connections',row,current['id'])
    return result
