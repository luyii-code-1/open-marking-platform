"""Authorized full-page delivery and client display regions for review tasks."""
import io
from fastapi import HTTPException
from fastapi.responses import FileResponse, Response
from PIL import Image, ImageDraw
from .db import connect,get,find
from .dependencies import require
from .storage import expected_hash,for_reference,materialize
from .scan_files import normalized_relative
from .review_layout import display_sources, pixel_box


def sources(identifier,current):
    from .review import own_task,question_for
    with connect() as db:
        task=own_task(db,identifier,current)
        submission=require(db,task['submission_id'],'submissions')
        template,question=question_for(db,task['template_id'],task['question_id'])
        answer=get(db,task.get('answer_slice_id'),'answer-slices')
        return answer_sources(db,submission,template,question,answer)


def answer_sources(db,submission,template,question,answer):
    from .omr import dimensions
    override=submission.get('region_overrides',{}).get(question['id'],{})
    asset=answer.get('asset_id') if answer else override.get('asset_id')
    group=require(db,template['group_id'],'groups');subject=require(db,group['subject_id'],'subjects')
    project=require(db,subject['project_id'],'projects')
    mode=project.get('review_image_delivery','direct')
    rows=[]
    if asset:rows=[{'relative':'assets/'+asset+'.png','rect':None}]
    else:
        regions=display_sources(submission,template,question,answer)
        width,height=dimensions(template)
        for source in regions:
            region=source['region'];index=int(region['page'])-1
            if not 0<=index<len(submission['pages']):raise HTTPException(409,'答卷缺页')
            page_id=source.get('page_id',submission['pages'][index]);page=require(db,page_id,'pages')
            expected=source.get('normalized_sha256')
            if expected and page.get('normalized_sha256')!=expected:raise HTTPException(409,'答卷图片已更新，请重新领取任务')
            x,y,right,bottom=pixel_box(region)
            rows.append({'relative':normalized_relative(page),'rect':[x,y,right-x,bottom-y],'width':width*4,'height':height*4,'masks':source.get('masks',[])})
    if not rows:raise HTTPException(409,'题目没有答题区')
    for row in rows:row['sha256']=expected_hash(db,row['relative'])
    return mode,rows


def manifest(identifier,current):
    mode,rows=sources(identifier,current)
    return manifest_for(mode,rows,f'/tasks/{identifier}')


def manifest_for(mode,rows,base,source_suffix='/image-source'):
    pages=[];regions=[];indexes={}
    for row in rows:
        key=(row['relative'],row['sha256'])
        if key not in indexes:
            index=len(pages);indexes[key]=index
            from urllib.parse import urlencode
            item={k:row[k] for k in ('width','height','sha256') if k in row}
            item['proxy_url']=f'{base}{source_suffix}/{index}?'+urlencode({'version':row['sha256'] or ''})
            item['key']=row['relative']+':'+(row['sha256'] or '')
            if mode=='direct' and row['sha256']:
                with connect() as db:references=[r for r in find(db,'storage-assets',relative=row['relative']) if r.get('status')=='stored' and r.get('sha256')==row['sha256']]
                for reference in references:
                    try:
                        url=for_reference(reference).signed_url(reference['key'],expires=120)
                        if url:item.update(direct_url=url,expires_in=120);break
                    except Exception:continue
            pages.append(item)
        region={'page':indexes[key],'rect':row.get('rect',[0,0,row.get('width',0),row.get('height',0)])}
        if row.get('masks'):region['masks']=row['masks']
        regions.append(region)
    return {'delivery':mode,'pages':pages,'regions':regions}


def proxy(identifier,index,version,current):
    _,rows=sources(identifier,current)
    return proxy_for(rows,index,version)


def proxy_for(rows,index,version):
    unique=list({(r['relative'],r['sha256']):r for r in rows}.values())
    if index<0 or index>=len(unique):raise HTTPException(404,'题图不存在')
    row=unique[index]
    if version!=(row['sha256'] or ''):raise HTTPException(409,'答卷图片已更新，请重新加载')
    try:path=materialize(row['relative'])
    except FileNotFoundError:raise HTTPException(409,'校正图尚未就绪')
    return FileResponse(path,media_type='image/jpeg' if path.suffix=='.jpg' else 'image/png',headers={'Cache-Control':'private, no-store'})


def _mm_rect_to_px(rect, w_px, h_px):
    if not isinstance(rect, dict):
        return None
    try:
        x = float(rect.get('x'))
        y = float(rect.get('y'))
        width = float(rect.get('width'))
        height = float(rect.get('height'))
    except (TypeError, ValueError):
        return None
    if width <= 0 or height <= 0:
        return None
    min_x = max(0, int(x * 4))
    min_y = max(0, int(y * 4))
    max_x = min(w_px, int((x + width) * 4))
    max_y = min(h_px, int((y + height) * 4))
    if max_x <= min_x or max_y <= min_y:
        return None
    return [min_x, min_y, max_x - min_x, max_y - min_y]


def full_sheet_redact_boxes(template, page_num):
    """Return pixel rectangles [x, y, width, height] (at 4px/mm) covering student identity areas."""
    from . import compatible_omr, sheet_style
    from .omr import dimensions, panels
    width, height = dimensions(template)
    w_px, h_px = width * 4, height * 4
    boxes = []
    for region in (template.get('redact_regions') or []):
        if isinstance(region, dict) and region.get('page', 1) == page_num:
            px_box = _mm_rect_to_px(region, w_px, h_px)
            if px_box:
                boxes.append(px_box)
    if compatible_omr.profile(template):
        if page_num == 1:
            boxes.append([0, 0, w_px, min(h_px, int(52 * 4))])
        face = (template.get('external_sheet') or {}).get('pages', {}).get(str(page_num)) or {}
        for key in ('redact_regions', 'identity_regions'):
            for region in (face.get(key) or []):
                px_box = _mm_rect_to_px(region, w_px, h_px)
                if px_box:
                    boxes.append(px_box)
        for key in ('header', 'barcode', 'qr'):
            item = face.get(key)
            if isinstance(item, dict):
                px_box = _mm_rect_to_px(item, w_px, h_px)
                if px_box:
                    boxes.append(px_box)
        candidate = face.get('candidate')
        if isinstance(candidate, list) and candidate:
            cells = [cell for column in candidate for cell in (column if isinstance(column, list) else []) if isinstance(cell, dict)]
            if cells:
                min_x = max(0, int((min(c['x'] for c in cells) - 10) * 4))
                min_y = max(0, int((min(c['y'] for c in cells) - 12) * 4))
                max_x = min(w_px, int((max(c['x'] + c['width'] for c in cells) + 10) * 4))
                max_y = min(h_px, int((max(c['y'] + c['height'] for c in cells) + 6) * 4))
                if max_x > min_x and max_y > min_y:
                    boxes.append([min_x, min_y, max_x - min_x, max_y - min_y])
        return boxes

    if page_num != 1:
        return boxes
    count = panels(template)
    if count <= 1 or template.get('layout_version', 2) < 3:
        top_mm = sheet_style.body_top(template, 1, 0)
        boxes.append([0, 0, w_px, min(h_px, int(top_mm * 4))])
        return boxes
    panel_width = (width - 24 - (count - 1) * 8) / count
    header_right = min(w_px, int((12 + panel_width + 4) * 4))
    header_bottom = min(h_px, int(sheet_style.body_top(template, 1, 0) * 4))
    boxes.append([0, 0, header_right, header_bottom])
    return boxes


def _full_sheet_sources(identifier, current):
    from .omr import dimensions
    from .review import own_task, question_for
    with connect() as db:
        task = own_task(db, identifier, current)
        submission = require(db, task['submission_id'], 'submissions')
        template, _ = question_for(db, task['template_id'], task['question_id'])
        group = require(db, template['group_id'], 'groups')
        subject = require(db, group['subject_id'], 'subjects')
        project = require(db, subject['project_id'], 'projects')
        mode = project.get('review_image_delivery', 'direct')
        width, height = dimensions(template)
        rows = []
        for idx, page_id in enumerate(submission.get('pages', []), 1):
            page = require(db, page_id, 'pages')
            relative = normalized_relative(page)
            page_num = 1 if page.get('side') == 'front' else (2 if page.get('side') == 'back' else idx)
            rows.append({
                'relative': relative,
                'sha256': expected_hash(db, relative),
                'width': width * 4,
                'height': height * 4,
                'side': page.get('side') or ('front' if page_num == 1 else 'back'),
                'page_num': page_num,
                'redact_boxes': full_sheet_redact_boxes(template, page_num),
            })
        if not rows:
            raise HTTPException(409, '该答卷暂无扫描页')
        return mode, rows


def full_sheet_manifest(identifier, current):
    mode, rows = _full_sheet_sources(identifier, current)
    data = manifest_for(mode, rows, f'/tasks/{identifier}/full-sheet-source', source_suffix='')
    for page_item, row in zip(data['pages'], rows):
        page_item['side'] = row['side']
        page_item['page_num'] = row['page_num']
        page_item['redact_boxes'] = row['redact_boxes']
        page_item['server_redacted'] = bool(row['redact_boxes'])
        if row['redact_boxes']:
            page_item.pop('direct_url', None)
            page_item.pop('expires_in', None)
            page_item.pop('sha256', None)
    return data


def _render_redacted_sheet(path, boxes):
    with Image.open(path) as img:
        canvas = img.convert('RGB')
        draw = ImageDraw.Draw(canvas)
        for rx, ry, rw, rh in boxes:
            x0, y0 = max(0, int(rx)), max(0, int(ry))
            x1, y1 = min(canvas.width - 1, int(rx + rw)), min(canvas.height - 1, int(ry + rh))
            if x1 > x0 and y1 > y0:
                draw.rectangle([x0, y0, x1, y1], fill=(255, 255, 255), outline=(203, 213, 225), width=2)
        out = io.BytesIO()
        canvas.save(out, format='JPEG', quality=92)
        return out.getvalue()


def full_sheet_proxy(identifier, index, version, current):
    _, rows = _full_sheet_sources(identifier, current)
    unique = list({(r['relative'], r['sha256']): r for r in rows}.values())
    if index < 0 or index >= len(unique):
        raise HTTPException(404, '题图不存在')
    row = unique[index]
    if version != (row['sha256'] or ''):
        raise HTTPException(409, '答卷图片已更新，请重新加载')
    try:
        path = materialize(row['relative'])
    except FileNotFoundError:
        raise HTTPException(409, '校正图尚未就绪')
    boxes = row.get('redact_boxes') or []
    if boxes:
        return Response(
            content=_render_redacted_sheet(path, boxes),
            media_type='image/jpeg',
            headers={'Cache-Control': 'private, no-store'},
        )
    return FileResponse(path, media_type='image/jpeg' if path.suffix == '.jpg' else 'image/png', headers={'Cache-Control': 'private, no-store'})
