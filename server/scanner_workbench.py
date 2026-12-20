"""Scanner downloads and one-time enrollment without exposing login sessions."""
import hashlib
import json
import os
import secrets
import time
from pathlib import Path
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import FileResponse
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.exceptions import UnsupportedAlgorithm
from . import db as database
from .db import add_audit, connect, find, get, mark_db_dirty, objects, put
from .dependencies import admin, is_manager, require, scan_admin
from .scanner_auth import active, decode, encode, public, require_client_protocol
from .site_domain_settings import public_origin

router=APIRouter(prefix='/api/v1/scanner')


@router.get('/my-devices')
def own_devices(current=Depends(admin)):
    with connect() as db:return [public(v) for v in find(db,'scanner-devices',owner_id=current['id'])]


@router.post('/devices/{identifier}/revoke')
def revoke_device(identifier:str,body:dict|None=None,current=Depends(admin)):
    reason=str((body or {}).get('reason','')).strip() or '操作员在扫描台取消授权'
    if len(reason)>200:raise HTTPException(422,'取消授权原因最多200字')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        device=require(db,identifier,'scanner-devices')
        if current['role']!='admin' and device.get('owner_id')!=current['id']:
            raise HTTPException(403,'仅可取消本人授权的扫描设备')
        device.update(revoked=True,status_reason=reason)
        for session in find(db,'scanner-sessions',device_id=identifier):
            if not session.get('revoked'):session['revoked']=True;put(db,'scanner-sessions',session,current['id'])
        return public(put(db,'scanner-devices',device,current['id']))


@router.delete('/devices/{identifier}')
def delete_revoked_device(identifier:str,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        device=require(db,identifier,'scanner-devices')
        if current['role']!='admin' and device.get('owner_id')!=current['id']:
            raise HTTPException(403,'仅可删除本人授权的扫描设备记录')
        if not device.get('revoked'):
            raise HTTPException(409,'仅可删除已取消授权的扫描设备记录，请先取消授权')
        for session in find(db,'scanner-sessions',device_id=identifier):
            if not session.get('revoked'):
                session['revoked']=True
                put(db,'scanner-sessions',session,current['id'])
        db.execute('UPDATE objects SET deleted=1 WHERE id=?',(identifier,))
        add_audit(db,current['id'],'delete',identifier,{'label':device.get('label'),'fingerprint':device.get('fingerprint')})
        mark_db_dirty(db,'scanner-devices')
        return {'deleted':True,'id':identifier}


@router.get('/overview-24h')
def scanner_overview_24h(group_id:str|None=None,current=Depends(admin)):
    """Return 24-hour scanning, exception, resolved, and pending counts."""
    from .cache import cached_json

    def _compute():
        cutoff = time.time() - 86400
        with connect() as db:
            db.execute('BEGIN')
            batches = objects(db, 'scan-batches')
            if group_id:
                batches = [b for b in batches if b.get('group_id') == group_id]
            batch_ids = {b['id'] for b in batches}
            pages = objects(db, 'pages')
            if group_id:
                pages = [p for p in pages if p.get('batch_id') in batch_ids]
            page_created = {}
            missing_ts_ids = [p['id'] for p in pages if not p.get('excluded') and not (p.get('created_at') or p.get('uploaded_at'))]
            if missing_ts_ids:
                for row in db.execute(
                    """SELECT object_id, EXTRACT(EPOCH FROM MAX(created::timestamp AT TIME ZONE 'UTC')) AS ts
                       FROM business_audit_metadata WHERE object_id=ANY(?::text[]) AND action IN ('create','update')
                       GROUP BY object_id""",
                    (missing_ts_ids,),
                ):
                    if row['ts'] is not None:
                        page_created[row['object_id']] = float(row['ts'])
            scanned_24h = 0
            for p in pages:
                if p.get('excluded'):
                    continue
                ts = p.get('created_at') or p.get('uploaded_at') or page_created.get(p['id']) or 0
                if float(ts) >= cutoff:
                    scanned_24h += 1
            excs = objects(db, 'exceptions')
            if group_id:
                excs = [e for e in excs if e.get('group_id') == group_id or e.get('batch_id') in batch_ids]
            exceptions_24h = 0
            resolved_24h = 0
            pending_24h = 0
            pending_total = 0
            for e in excs:
                det = float(e.get('detected_at') or e.get('created_at') or 0)
                res = float(e.get('resolved_at') or 0)
                is_open = e.get('status') == 'open'
                if is_open:
                    pending_total += 1
                if det >= cutoff:
                    exceptions_24h += 1
                    if is_open:
                        pending_24h += 1
                if e.get('status') == 'resolved' and res >= cutoff:
                    resolved_24h += 1
            return {
                'window_hours': 24,
                'group_id': group_id,
                'scanned_24h': scanned_24h,
                'exceptions_24h': exceptions_24h,
                'resolved_24h': resolved_24h,
                'pending_24h': pending_24h,
                'pending_total': pending_total,
                'total_pages': sum(1 for p in pages if not p.get('excluded')),
                'active_batches': sum(1 for b in batches if b.get('status') != 'paired'),
            }

    return cached_json(
        'scanner-overview-24h-v1',
        group_id or 'all',
        ('scan-batches', 'pages', 'exceptions'),
        30,
        _compute,
        min_fresh_seconds=5,
    )


def distribution(variant='webview2'):
    if variant in ('plugin', 'electron'):
        raise HTTPException(410, '请在扫描台下载 Windows 桌面版（WebView2）')
    if variant!='webview2':raise HTTPException(422,'扫描端版本无效')
    root=Path(os.getenv('OMP_SCANNER_DISTRIBUTION',database.ROOT/'scanner-distribution')).resolve()
    try:
        value=json.loads((root/'release.json').read_text(encoding='utf-8'))
        if not isinstance(value,dict):raise ValueError()
        name=value.get('file')
        size=value.get('size')
        sha256=value.get('sha256')
        if not isinstance(name,str) or Path(name).name!=name or '/' in name or '\\' in name or not name.lower().endswith('.exe'):raise ValueError()
        path=(root/name).resolve()
        if path.parent!=root or not path.is_file():raise ValueError()
        if not isinstance(size,int) or isinstance(size,bool) or path.stat().st_size!=size:raise ValueError()
        if not isinstance(sha256,str) or len(sha256)!=64:raise ValueError()
        return value,path
    except (OSError,ValueError,KeyError,TypeError):raise HTTPException(404,'扫描端安装包尚未发布，请联系系统管理员')


@router.get('/distribution')
def package_info(variant:str='webview2',current=Depends(admin)):
    try:value,_=distribution(variant)
    except HTTPException as error:
        if error.status_code!=404:raise
        return {'available':False}
    return {**{k:value.get(k) for k in ('file','size','sha256','version')},'available':True}


@router.get('/release')
def release_info(response:Response,variant:str='webview2',current=Depends(scan_admin)):
    response.headers['Cache-Control']='private, no-store'
    try:value,_=distribution(variant)
    except HTTPException as error:
        if error.status_code!=404:raise
        return {'available':False,'variant':variant,'version':None}
    version=value.get('version')
    version=version.strip() if isinstance(version,str) and len(version)<=80 else None
    return {'available':True,'variant':variant,'version':version or None}


@router.post('/download-link')
def download_link(body:dict|None=None,current=Depends(admin)):
    variant=(body or {}).get('variant','webview2')
    value,_=distribution(variant);token=secrets.token_urlsafe(32)
    with connect() as db:put(db,'scanner-downloads',{'token_hash':hashlib.sha256(token.encode()).hexdigest(),'owner_id':current['id'],'variant':variant,'sha256':value['sha256'],'expires_at':time.time()+120},current['id'])
    return {'url':'/api/v1/scanner/download/'+token}


@router.get('/download/{token}')
def download_package(token:str):
    with connect() as db:
        ticket=next(iter(find(db,'scanner-downloads',token_hash=hashlib.sha256(token.encode()).hexdigest())),None)
        owner=db.execute('SELECT role FROM users WHERE id=?',((ticket or {}).get('owner_id'),)).fetchone()
        if not ticket or ticket['expires_at']<time.time() or not owner or not is_manager(owner):raise HTTPException(403,'下载链接已过期，请重新下载')
    value,path=distribution(ticket.get('variant','webview2'))
    if ticket['sha256']!=value['sha256']:raise HTTPException(409,'安装包版本已更新，请重新下载')
    return FileResponse(path,filename=value['file'],media_type='application/octet-stream',headers={'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer'})


@router.post('/pairings',status_code=201)
def create_pairing(request: Request, current=Depends(admin)):
    code=''.join(secrets.choice('23456789ABCDEFGHJKLMNPQRSTUVWXYZ') for _ in range(12))
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        for old in find(db,'scanner-pairings',owner_id=current['id']):
            if not old.get('used') and old['expires_at']>time.time():old['used']=True;old['cancelled']=True;put(db,'scanner-pairings',old,current['id'])
        pairing=put(db,'scanner-pairings',{'owner_id':current['id'],'code_hash':hashlib.sha256(code.encode()).hexdigest(),'expires_at':time.time()+600,'used':False},current['id'])
        server_origin = public_origin(db, request)
    return {'id':pairing['id'],'code':'-'.join(code[i:i+4] for i in range(0,12,4)),'expires_at':pairing['expires_at'],
            'owner_name':current['name'],'server_origin':server_origin}


@router.get('/pairings/{identifier}')
def pairing_status(identifier:str,current=Depends(admin)):
    with connect() as db:
        value=require(db,identifier,'scanner-pairings')
        if value['owner_id']!=current['id'] and current['role']!='admin':raise HTTPException(403,'配对请求不属于当前账号')
        device=get(db,value.get('device_id'),'scanner-devices')
        return {'id':value['id'],'status':'paired' if device else 'cancelled' if value.get('cancelled') else 'expired' if value['expires_at']<time.time() else 'waiting','device':public(device) if device else None,'expires_at':value['expires_at']}


@router.post('/pair')
def redeem(body:dict,request:Request):
    require_client_protocol(body.get('protocol'))
    client_ip = getattr(request.state, 'access_client_ip', None)
    if not client_ip:
        access = getattr(request.app.state, 'access_log', None) if request else None
        client_ip = access.client_ip(request.scope) if access and hasattr(access, 'client_ip') else (request.client.host if request and request.client else 'unknown')
    peer=hashlib.sha256(str(client_ip or 'unknown').encode()).hexdigest()
    code=str(body.get('code','')).upper().replace('-','').replace(' ','')
    # Persist rate accounting before validation so failed attempts cannot roll it back.
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        if sum(v['created_at']>time.time()-60 for v in find(db,'scanner-pair-attempts',peer=peer))>=20:raise HTTPException(429,'配对尝试过于频繁，请稍后重试')
        put(db,'scanner-pair-attempts',{'peer':peer,'created_at':time.time()})
    try:
        raw=decode(body.get('public_key'));key=serialization.load_der_public_key(raw)
        if not isinstance(key,ec.EllipticCurvePublicKey) or not isinstance(key.curve,ec.SECP256R1):raise ValueError()
    except (ValueError,TypeError,UnsupportedAlgorithm):raise HTTPException(422,'设备公钥无效')
    label=str(body.get('label','')).strip()
    if not 1<=len(label)<=100:raise HTTPException(422,'设备名称需1至100字')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        value=next(iter(find(db,'scanner-pairings',code_hash=hashlib.sha256(code.encode()).hexdigest())),None)
        if not value or value['used'] or value['expires_at']<time.time():raise HTTPException(403,'配对码无效、已使用或已过期')
        owner=db.execute('SELECT id,name,role FROM users WHERE id=?',(value['owner_id'],)).fetchone()
        if not owner or not is_manager(owner):raise HTTPException(403,'配对账号的管理权限已失效')
        fingerprint=hashlib.sha256(raw).hexdigest();old=find(db,'scanner-devices',fingerprint=fingerprint)
        if old:
            device=active(db,old[0]['id'])
            if device['owner_id']!=owner['id']:raise HTTPException(409,'设备已绑定其他账号，请联系系统管理员处理')
        else:device=put(db,'scanner-devices',{'label':label,'public_key':encode(raw),'fingerprint':fingerprint,'owner_id':owner['id'],'algorithm':'ES256','revoked':False,'created_at':time.time()},owner['id'])
        value.update(used=True,device_id=device['id']);put(db,'scanner-pairings',value,owner['id'])
        return {'device':public(device),'owner_name':owner['name']}
