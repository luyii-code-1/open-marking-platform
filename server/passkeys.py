import json
import os
import time
from urllib.parse import urlsplit
from fastapi import APIRouter,Depends,HTTPException,Request
from webauthn import generate_registration_options,generate_authentication_options,verify_registration_response,verify_authentication_response
from webauthn.helpers import bytes_to_base64url,base64url_to_bytes,options_to_json
from webauthn.helpers.structs import PublicKeyCredentialDescriptor,AuthenticatorSelectionCriteria,UserVerificationRequirement,ResidentKeyRequirement
from .db import connect,find,put
from .dependencies import user,require,set_request_actor
from .accounts import session,verify_password
from .site_domains import configured_origins

router=APIRouter(prefix='/api/v1/auth/passkeys')
_LOCAL_ORIGINS = ('http://localhost:5173', 'http://localhost:8000', 'https://localhost')


def _legacy_rp():
    default_host = urlsplit(configured_origins()[0]).hostname
    return os.getenv('OMP_RP_ID', default_host).strip().lower()


def migrate_legacy_credentials():
    """Stamp pre-domain credentials with the RP ID used by the previous release."""
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        rows = db.execute("""
            SELECT id,body FROM objects WHERE kind='passkey' AND deleted=0
            AND json_extract(body,'$.rp_id') IS NULL
        """).fetchall()
        rp = _legacy_rp() if rows else None
        for row in rows:
            item = json.loads(row['body'])
            item['rp_id'] = rp
            db.execute('UPDATE objects SET body=? WHERE id=?',
                       (json.dumps(item, ensure_ascii=False), row['id']))


def _origin(value):
    try:
        parsed = urlsplit(value)
        scheme, host, port = parsed.scheme, parsed.hostname, parsed.port
    except ValueError:
        return None
    if (not host or scheme not in ('https', 'http') or parsed.username is not None
            or port == 0 or parsed.path or parsed.query or parsed.fragment
            or (scheme == 'http' and host != 'localhost')):
        return None
    authority = f'[{host}]' if ':' in host else host
    if port not in (None, 443 if scheme == 'https' else 80):
        authority += f':{port}'
    return f'{scheme}://{authority}'


def _allowed_origins():
    public = configured_origins()
    rp = _legacy_rp()
    defaults = _LOCAL_ORIGINS if rp == 'localhost' else public[:1]
    explicit = os.getenv('OMP_WEBAUTHN_ORIGINS')
    legacy = tuple(filter(None, (_origin(value.strip()) for value in explicit.split(',')))) if explicit is not None else defaults
    allowed = {}
    for origin in legacy:
        host = urlsplit(origin).hostname
        if host and rp and (host == rp or host.endswith('.' + rp)):
            allowed[origin] = rp
    for origin in public:
        host = urlsplit(origin).hostname
        if origin not in allowed and (explicit is None or host != rp):
            allowed[origin] = host
    return allowed


def _request_domain(request):
    allowed = _allowed_origins()
    hosts, origins = request.headers.getlist('host'), request.headers.getlist('origin')
    try:
        host = urlsplit('//' + hosts[0]) if len(hosts) == 1 else None
        if not host or not host.hostname or host.username is not None or host.path or host.query or host.fragment:
            raise ValueError
        hostname, port = host.hostname, host.port
        if port == 0:
            raise ValueError
    except ValueError:
        raise HTTPException(403, '当前地址未启用通行密钥') from None
    if len(origins) > 1:
        raise HTTPException(403, '当前地址未启用通行密钥')
    candidates = (_origin(origins[0]),) if origins else allowed
    for origin in candidates:
        if origin in allowed:
            parsed = urlsplit(origin)
            default_port = 443 if parsed.scheme == 'https' else 80
            if parsed.hostname == hostname and (parsed.port or default_port) == (port or default_port):
                return allowed[origin], origin
    raise HTTPException(403, '当前地址未启用通行密钥')


def _credentials(db, user_id, rp):
    legacy_rp = _legacy_rp()
    return [item for item in find(db, 'passkey', user_id=user_id)
            if not item.get('revoked') and item.get('rp_id', legacy_rp) == rp]


def should_recommend_passkey(db, user_id, request):
    try:
        rp, _ = _request_domain(request)
    except HTTPException:
        return False
    return not _credentials(db, user_id, rp)


def challenge(db,person,kind,options,rp,origin,portal=None):
    item=put(db,'auth-challenge',{'user_id':person['id'],'ceremony':kind,'challenge':bytes_to_base64url(options.challenge),'expires':time.time()+300,'used':False,'portal':portal,'rp_id':rp,'origin':origin})
    return {'challenge_id':item['id'],'options':json.loads(options_to_json(options))}


def pending(db,body,kind,rp,origin):
    item=require(db,body.get('challenge_id'),'auth-challenge')
    if (item['used'] or item['expires']<time.time() or item['ceremony']!=kind
            or (item.get('rp_id'), item.get('origin')) != (rp, origin)):
        raise HTTPException(401,'通行密钥请求已过期，请重试')
    if len(json.dumps(body.get('credential',{})))>100000:raise HTTPException(422,'凭据过大')
    return item


@router.get('')
def credentials(request:Request,current=Depends(user)):
    rp,_=_request_domain(request)
    with connect() as db:return [{k:v for k,v in item.items() if k in ('id','name','created_at')} for item in _credentials(db,current['id'],rp)]


@router.post('/register/options')
def register_options(body:dict,request:Request,current=Depends(user)):
    rp,origin=_request_domain(request)
    with connect() as db:
        verify_password(db,current,body.get('password',''))
        existing=[PublicKeyCredentialDescriptor(id=base64url_to_bytes(p['credential_id'])) for p in _credentials(db,current['id'],rp)]
        options=generate_registration_options(rp_id=rp,rp_name='Open Marking Platform',user_name=current['username'],user_id=current['id'].encode(),user_display_name=current['name'],exclude_credentials=existing,authenticator_selection=AuthenticatorSelectionCriteria(user_verification=UserVerificationRequirement.REQUIRED,resident_key=ResidentKeyRequirement.PREFERRED))
        return challenge(db,current,'register',options,rp,origin)


@router.post('/register/verify')
def register_verify(body:dict,request:Request,current=Depends(user)):
    rp,origin=_request_domain(request)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE');item=pending(db,body,'register',rp,origin)
        if item['user_id']!=current['id']:raise HTTPException(403,'请求不属于当前账号')
        try:verified=verify_registration_response(credential=body['credential'],expected_challenge=base64url_to_bytes(item['challenge']),expected_rp_id=rp,expected_origin=origin,require_user_verification=True)
        except Exception:raise HTTPException(401,'通行密钥注册验证失败')
        identifier=bytes_to_base64url(verified.credential_id)
        if find(db,'passkey',credential_id=identifier):raise HTTPException(409,'通行密钥已经登记')
        result=put(db,'passkey',{'user_id':current['id'],'credential_id':identifier,'public_key':bytes_to_base64url(verified.credential_public_key),'sign_count':verified.sign_count,'name':str(body.get('name','通行密钥'))[:100],'created_at':time.time(),'rp_id':rp},current['id'])
        item['used']=True;put(db,'auth-challenge',item,current['id'])
        return {'id':result['id'],'name':result['name']}


@router.post('/login/options')
def login_options(body:dict,request:Request):
    rp,origin=_request_domain(request)
    with connect() as db:
        person=db.execute('SELECT id,username,name,role FROM users WHERE username=?',(str(body.get('username','')),)).fetchone()
        portal=body.get('portal')
        if portal not in (None,'admin','marking'):raise HTTPException(422,'登录入口无效')
        if person and portal=='admin' and person['role']!='admin':raise HTTPException(403,'仅系统管理员可访问管理后台')
        available=_credentials(db,person['id'],rp) if person else []
        if not available:raise HTTPException(401,'该账号在此域名没有可用通行密钥')
        options=generate_authentication_options(rp_id=rp,allow_credentials=[PublicKeyCredentialDescriptor(id=base64url_to_bytes(p['credential_id'])) for p in available],user_verification=UserVerificationRequirement.REQUIRED)
        return challenge(db,dict(person),'login',options,rp,origin,portal)


@router.post('/login/verify')
def login_verify(body:dict,request:Request):
    rp,origin=_request_domain(request)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE');item=pending(db,body,'login',rp,origin)
        credential=next((p for p in _credentials(db,item['user_id'],rp) if p['credential_id']==body.get('credential',{}).get('id')),None)
        if not credential:raise HTTPException(401,'通行密钥不匹配')
        try:verified=verify_authentication_response(credential=body['credential'],expected_challenge=base64url_to_bytes(item['challenge']),expected_rp_id=rp,expected_origin=origin,credential_public_key=base64url_to_bytes(credential['public_key']),credential_current_sign_count=credential['sign_count'],require_user_verification=True)
        except Exception:raise HTTPException(401,'通行密钥登录验证失败')
        credential['sign_count']=verified.new_sign_count;put(db,'passkey',credential,item['user_id'])
        item['used']=True;put(db,'auth-challenge',item,item['user_id'])
        person=db.execute('SELECT id,username,name,role FROM users WHERE id=?',(item['user_id'],)).fetchone()
        if item.get('portal')=='admin' and person['role']!='admin':raise HTTPException(403,'仅系统管理员可访问管理后台')
        set_request_actor(request, dict(person))
        return session(db,dict(person),'passkey')


@router.post('/{identifier}/revoke')
def revoke(identifier:str,body:dict,request:Request,current=Depends(user)):
    rp,_=_request_domain(request)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        verify_password(db,current,body.get('password',''))
        item=require(db,identifier,'passkey')
        if item['user_id']!=current['id'] or item.get('rp_id',_legacy_rp())!=rp:raise HTTPException(403,'无权撤销')
        item['revoked']=True;put(db,'passkey',item,current['id'])
    return {'status':'revoked'}
