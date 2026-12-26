import hashlib
import json
import time
from uuid import UUID,uuid4
import cv2
import numpy as np
from fastapi import APIRouter,Depends,HTTPException
from fastapi.responses import Response
from .lifecycle import RESULTS_REVIEW_GUIDE
from . import paper
from .compatible_omr import UncertainMarks, profile
from .db import connect,put,find
from .dependencies import admin,require,operation_note
from .storage import local_path,materialize
from .scan_files import normalized_relative

router=APIRouter(prefix='/api/v1')


def load(identifier,rotation):
    if type(rotation) is not int or not 0<=rotation<=3:raise HTTPException(422,'旋转方向无效')
    with connect() as db:
        page=require(db,identifier,'pages');batch=require(db,page['batch_id'],'scan-batches');template=require(db,batch['template_id'],'templates')
    raw_rel = 'pages/' + page['id'] + '.image'
    norm_rel = normalized_relative(page)
    if page.get('upload_format') == 'jpeg-sheet-1':
        candidates = [('normalized', norm_rel)]
    elif page.get('alignment_request_id'):
        candidates = [('normalized', norm_rel), ('original', raw_rel)]
    else:
        candidates = [('original', raw_rel), ('normalized', norm_rel)]
    raw_bytes = None
    source_kind = None
    last_error = None
    for kind, rel in candidates:
        try:
            raw_bytes = materialize(rel).read_bytes()
            source_kind = kind
            break
        except FileNotFoundError as error:
            last_error = error
    if raw_bytes is None:
        raise HTTPException(409, str(last_error or '扫描图像不存在'))
    source_version = f'{source_kind}:{hashlib.sha256(raw_bytes).hexdigest()[:16]}'
    try:image,value=paper.decode(raw_bytes,template if profile(template) else None,keep_color=True)
    except ValueError as error:raise HTTPException(409,str(error))
    if rotation:image=np.ascontiguousarray(np.rot90(image,-rotation))
    return page,batch,template,image,value,source_kind,source_version


def _current_source_version_in_tx(page):
    raw_rel = 'pages/' + page['id'] + '.image'
    norm_rel = normalized_relative(page)
    if page.get('upload_format') == 'jpeg-sheet-1' or page.get('alignment_request_id'):
        if page.get('normalized_sha256'):
            return f"normalized:{page['normalized_sha256'][:16]}"
        candidates = [('normalized', norm_rel)]
    else:
        candidates = [('original', raw_rel), ('normalized', norm_rel)]
    for kind, rel in candidates:
        try:
            raw_bytes = materialize(rel).read_bytes()
            return f'{kind}:{hashlib.sha256(raw_bytes).hexdigest()[:16]}'
        except FileNotFoundError:
            continue
    return None


def repeated(db,operation,identifier,fingerprint):
    row=db.execute('SELECT kind,body,deleted FROM objects WHERE id=?',(operation,)).fetchone()
    if not row:return False
    previous=json.loads(row['body'])
    if row['deleted'] or row['kind']!='page-alignments' or previous.get('page_id')!=identifier or previous.get('fingerprint')!=fingerprint:raise HTTPException(409,'操作UUID已用于其他内容')
    return True


@router.get('/pages/{identifier}/alignment')
def alignment_info(identifier:str,rotation:int=0,current=Depends(admin)):
    page,_,template,image,value,source_kind,source_version=load(identifier,rotation)
    return {
        'id':identifier,
        'rotation':rotation,
        'width':image.shape[1],
        'height':image.shape[0],
        'paper':template['paper'],
        'side':page['side'],
        'status':page['status'],
        'compatible':bool(profile(template)),
        'source_kind':source_kind,
        'source_version':source_version,
        'qr_readable':bool(value),
        'qr_matches':value==paper.code(template,page['side']),
        'qr_conflict':value.startswith('OMP1:') and value!=paper.code(template,page['side']),
        'image_url':f'/api/v1/pages/{identifier}/alignment-source?rotation={rotation}&v={source_version}',
    }


@router.get('/pages/{identifier}/alignment-source')
def alignment_source(identifier:str,rotation:int=0,v:str|None=None,current=Depends(admin)):
    _,_,_,image,_,_,source_version=load(identifier,rotation)
    if v is not None and v != source_version:
        raise HTTPException(409, '页面图像已更新，请重新载入校正信息')
    return Response(cv2.imencode('.png',image)[1].tobytes(),media_type='image/png',headers={'Cache-Control':'private, no-store'})


@router.post('/pages/{identifier}/align')
def align_page(identifier:str,body:dict,current=Depends(admin)):
    body = {**body, 'reason': operation_note(body)}
    if not isinstance(body.get('corners'),list) or len(body['corners'])!=4:raise HTTPException(422,'请选择四个定位点')
    try:UUID(body.get('request_id',''))
    except (ValueError,TypeError,AttributeError):raise HTTPException(422,'需要有效的操作UUID')
    fingerprint_data = {k:body.get(k) for k in ('corners','rotation','reason','confirm_template')}
    if 'source_version' in body and body['source_version'] is not None:
        fingerprint_data['source_version'] = body['source_version']
    fingerprint=hashlib.sha256(json.dumps(fingerprint_data,sort_keys=True).encode()).hexdigest()
    with connect() as db:
        if repeated(db,body['request_id'],identifier,fingerprint):return require(db,identifier,'pages')
    page,batch,template,image,value,_,source_version=load(identifier,body.get('rotation',0))
    loaded_alignment_request_id = page.get('alignment_request_id')
    loaded_normalized_sha256 = page.get('normalized_sha256')
    expected_version = body.get('source_version')
    if expected_version is not None and expected_version != source_version:
        raise HTTPException(409, '页面图像已更新，请重新在最新图像上选择定位点')
    if value.startswith('OMP1:') and value!=paper.code(template,page['side']):raise HTTPException(409,'原图二维码属于其他考卷或面，请排除混卷后处理')
    if value!=paper.code(template,page['side']) and body.get('confirm_template') is not True:raise HTTPException(422,'缺少可匹配的题卡二维码，需人工确认所选考卷和正反面')
    uncertain=None
    try:normalized,candidate,selections=paper.recognize(image,template,page['side'],body['corners'])
    except UncertainMarks as error:
        uncertain=error
        normalized,candidate,selections=error.image,error.candidate,error.selections
    except (ValueError,KeyError,TypeError) as error:raise HTTPException(422,str(error))
    suffix='.jpg' if page.get('upload_format')=='jpeg-sheet-1' else '.png'
    encode_params = []
    if suffix == '.jpg':
        encode_params = [cv2.IMWRITE_JPEG_QUALITY, 90, cv2.IMWRITE_JPEG_OPTIMIZE, 1]
        if normalized.ndim == 3 and hasattr(cv2, 'IMWRITE_JPEG_SAMPLING_FACTOR') and hasattr(cv2, 'IMWRITE_JPEG_SAMPLING_FACTOR_444'):
            encode_params.extend([cv2.IMWRITE_JPEG_SAMPLING_FACTOR, cv2.IMWRITE_JPEG_SAMPLING_FACTOR_444])
    content=cv2.imencode(suffix,normalized,encode_params)[1].tobytes();path=local_path(normalized_relative(page))
    temporary=path.parent/(uuid4().hex+'.tmp.png')
    old_asset=None;old_content=None;replaced=False
    try:
        temporary.parent.mkdir(parents=True,exist_ok=True)
        with temporary.open('xb') as stream:
            stream.write(content)
        with connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if repeated(db,body['request_id'],identifier,fingerprint):return require(db,identifier,'pages')
            page=require(db,identifier,'pages');batch=require(db,page['batch_id'],'scan-batches');group=require(db,batch['group_id'],'groups')
            from .lifecycle import writable
            writable(db,'pages',page)
            if group.get('frozen'):raise HTTPException(409, RESULTS_REVIEW_GUIDE)
            if batch['status']=='paired' or page.get('linked_submission_id') or any(identifier in (s.get('pages') or []) for s in find(db,'submissions',group_id=group['id'])):
                raise HTTPException(409,'页面已配对或已关联答卷，请在题卡的「扫描与补扫 → 纠正与补扫」中选择答卷并替换扫描页。')
            if page['status']=='received':raise HTTPException(425,'页面正在识别，请稍后再调整')
            if (page.get('alignment_request_id') != loaded_alignment_request_id
                    or page.get('normalized_sha256') != loaded_normalized_sha256):
                raise HTTPException(409, '页面图像已更新，请重新在最新图像上选择定位点')
            if expected_version is not None and _current_source_version_in_tx(page) != expected_version:
                raise HTTPException(409, '页面图像已更新，请重新在最新图像上选择定位点')
            if path.exists():
                old_content=path.read_bytes();asset_id=str(uuid4());asset_path=local_path('assets/'+asset_id+'.png');asset_path.parent.mkdir(parents=True,exist_ok=True)
                history_img=cv2.imdecode(np.frombuffer(old_content,np.uint8),cv2.IMREAD_UNCHANGED)
                if history_img is not None and history_img.dtype==np.uint16:
                    history_img=(history_img>>8).astype(np.uint8)
                history_content=cv2.imencode('.png',history_img)[1].tobytes() if suffix=='.jpg' else old_content
                asset_path.write_bytes(history_content)
                old_asset=put(db,'assets',{'id':asset_id,'width':normalized.shape[1],'height':normalized.shape[0],'sha256':hashlib.sha256(history_content).hexdigest(),'purpose':'alignment_history','image_url':f'/api/v1/assets/{asset_id}'},current['id'])
            temporary.replace(path);replaced=True
            put(db,'page-alignments',{'id':body['request_id'],'page_id':identifier,'fingerprint':fingerprint,'corners':body['corners'],'rotation':body.get('rotation',0),'reason':body['reason'],'previous_asset_id':old_asset['id'] if old_asset else None,'previous_recognition':{k:page.get(k) for k in ('candidate_number','selections','absent_mark','status')},'created_at':time.time()},current['id'])
            page.update(status='needs_review' if uncertain else 'recognized',candidate_number=candidate,selections=selections,absent_mark=paper.absent_mark(normalized,page['side'],template),normalized_sha256=hashlib.sha256(content).hexdigest(),alignment_request_id=body['request_id'],alignment_reason=body['reason'])
            if uncertain:
                page['external_mark_review']={'questions':uncertain.questions,'absent':uncertain.absent_uncertain}
                put(db,'exceptions',{'page_id':identifier,'batch_id':batch['id'],'kind':'recognition','status':'open','reason':str(uncertain)},current['id'])
            else:page.pop('external_mark_review',None)
            if old_asset:page.setdefault('alignment_history',[]).append(old_asset['id'])
            rel_norm = normalized_relative(page)
            prev_remote_assets = [
                a for a in find(db, 'storage-assets', relative=rel_norm)
                if a.get('status') == 'stored' and a.get('key') and a.get('key') != rel_norm
            ]
            for prev_asset in prev_remote_assets:
                put(db, 'scanner-upload-intents', {
                    'status': 'cleanup_pending',
                    'capture_id': identifier,
                    'batch_id': batch['id'],
                    'project_id': prev_asset.get('project_id'),
                    'connection_id': prev_asset.get('connection_id'),
                    'backend': prev_asset.get('backend'),
                    'location': prev_asset.get('location'),
                    'relative': rel_norm,
                    'staging_key': None,
                    'stale_staging_keys': [],
                    'pending_final_keys': [prev_asset['key']],
                    'reclaim_after': time.time() + 60,
                }, current['id'])
            result=put(db,'pages',page,current['id'])
            for issue in find(db,'exceptions',page_id=identifier):
                if not uncertain and issue['status']=='open' and issue['kind'] in ('recognition','wrong_paper'):
                    issue.update(status='resolved',resolution='人工确认考卷并完成四点定位和重新识读',resolved_at=time.time());put(db,'exceptions',issue,current['id'])
            from .anomalies import check_candidate
            check_candidate(db,page,current['id'])
    except Exception:
        if replaced:
            if old_content is None:path.unlink(missing_ok=True)
            else:temporary.write_bytes(old_content);temporary.replace(path)
        raise
    finally:temporary.unlink(missing_ok=True)
    from .jobs import queue, project_for_page
    from .scan_files import discard_original_image
    discard_original_image(identifier)
    with connect() as db:project_id=project_for_page(db,result)
    queue('mirror',{'relative':normalized_relative(result),'project_id':project_id})
    if old_asset:queue('mirror',{'relative':'assets/'+old_asset['id']+'.png','project_id':project_id})
    return result
