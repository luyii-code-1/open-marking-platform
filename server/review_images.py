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
from . import ros_review_images


def sources(identifier,current):
    from .review import own_task,question_for
    from .review_pools import assignment_for_question, pool_questions
    with connect() as db:
        task=own_task(db,identifier,current)
        submission=require(db,task['submission_id'],'submissions')
        template,question=question_for(db,task['template_id'],task['question_id'])
        assignment=assignment_for_question(db,task['template_id'],task['question_id'])
        members=pool_questions(template,assignment) if assignment else [question]
        answer=get(db,task.get('answer_slice_id'),'answer-slices')
        if len(members) > 1:
            answer = None
        return answer_sources(db,submission,template,question,answer,member_questions=members)


def answer_sources(db,submission,template,question,answer,*,member_questions=None):
    from .omr import dimensions
    members=member_questions if member_questions else [question]
    override=submission.get('region_overrides',{}).get(question['id'],{})
    asset=(answer.get('asset_id') if answer else override.get('asset_id')) if len(members)==1 else None
    group=require(db,template['group_id'],'groups');subject=require(db,group['subject_id'],'subjects')
    project=require(db,subject['project_id'],'projects')
    mode=project.get('review_image_delivery','direct')
    rows=[]
    if asset:rows=[{'relative':'assets/'+asset+'.png','rect':None}]
    else:
        regions=display_sources(submission,template,question,answer,member_questions=members)
        width,height=dimensions(template)
        for source in regions:
            region=source['region'];index=int(region['page'])-1
            if not 0<=index<len(submission['pages']):raise HTTPException(409,'答卷缺页')
            page_id=source.get('page_id',submission['pages'][index]);page=require(db,page_id,'pages')
            expected=source.get('normalized_sha256')
            if expected and page.get('normalized_sha256')!=expected:raise HTTPException(409,'答卷图片已更新，请重新领取任务')
            x,y,right,bottom=pixel_box(region)
            masks = list(source.get('masks', []))
            if page.get('ros_scan_only'):
                masks.extend(full_sheet_redact_boxes(template, index + 1))
            rows.append({'relative':normalized_relative(page),'rect':[x,y,right-x,bottom-y],'width':width*4,'height':height*4,'masks':masks,
                         'ros_scan_only': page.get('ros_scan_only'), 'project_id': project['id']})
    if not rows:raise HTTPException(409,'题目没有答题区')
    for row in rows:row['sha256']=expected_hash(db,row['relative'])
    return mode,rows


def manifest(identifier,current):
    mode,rows=sources(identifier,current)
    return manifest_for(mode,rows,f'/tasks/{identifier}')


def manifest_for(mode,rows,base,source_suffix='/image-source'):
    pages=[];regions=[];indexes={}
    for row in rows:
        if row.get('ros_scan_only'):
            identity = ros_review_images.crop_id(row)
            key = (identity, row['sha256'])
            if key not in indexes:
                index = len(pages)
                indexes[key] = index
                _, _, width, height = row.get('rect') or (0, 0, row['width'], row['height'])
                item = {'key': identity, 'width': width, 'height': height,
                        'proxy_url': f"{base}{source_suffix}/{index}?version={identity}"}
                if mode == 'direct':
                    try:
                        item.update(ros_review_images.direct(row))
                    except Exception:
                        # A failed ROS write or signing must not issue a full-page URL.
                        pass
                pages.append(item)
            regions.append({'page': indexes[key], 'rect': None})
            continue
        key=(row['relative'],row['sha256'])
        if key not in indexes:
            index=len(pages);indexes[key]=index
            from urllib.parse import urlencode
            item={k:row[k] for k in ('width','height','sha256') if k in row}
            item['proxy_url']=f'{base}{source_suffix}/{index}?'+urlencode({'version':row['sha256'] or ''})
            item['key']=row['relative']+':'+(row['sha256'] or '')
            # Never issue direct unredacted remote URLs when the page requires identity redaction.
            if mode=='direct' and row['sha256'] and not row.get('redact_boxes'):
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


def _prefetch_sources(rec, current):
    from .review import authorize_prefetch_record
    from .review_pools import assignment_for_question, pool_questions
    with connect() as db:
        submission, template, question, assignment = authorize_prefetch_record(db, rec, current)
        members = pool_questions(template, assignment) if assignment else [question]
        answer = get(db, rec.get('answer_slice_id'), 'answer-slices')
        if len(members) > 1:
            answer = None
        return answer_sources(db, submission, template, question, answer, member_questions=members)


def prefetch_manifest(rec, current):
    mode, rows = _prefetch_sources(rec, current)
    return manifest_for(mode, rows, f"/tasks/prefetch/{rec['token']}")


def prefetch_proxy(rec, index, version, current):
    _, rows = _prefetch_sources(rec, current)
    return proxy_for(rows, index, version)


def proxy_for(rows,index,version):
    unique=list({(ros_review_images.crop_id(r) if r.get('ros_scan_only') else r['relative'], r['sha256']):r for r in rows}.values())
    if index<0 or index>=len(unique):raise HTTPException(404,'题图不存在')
    row=unique[index]
    if row.get('ros_scan_only'):
        if version != ros_review_images.crop_id(row):
            raise HTTPException(409, '答卷图片已更新，请重新加载')
        try:
            content = ros_review_images.render(row)
        except (FileNotFoundError, ValueError):
            raise HTTPException(409, 'ROS 题图尚未就绪') from None
        return Response(content, media_type='image/png', headers={'Cache-Control': 'private, no-store'})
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
        from .osd import build_osd_geometry, sanitize_anonymous_osd_geometry, sanitize_anonymous_recognition_osd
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
                'ros_scan_only': page.get('ros_scan_only'),
                'project_id': project['id'],
                'recognition_osd': sanitize_anonymous_recognition_osd(page.get('recognition_osd')),
                'selections': page.get('selections') or {},
            })
        if not rows:
            raise HTTPException(409, '该答卷暂无扫描页')
        return mode, rows, sanitize_anonymous_osd_geometry(build_osd_geometry(template))


def full_sheet_manifest(identifier, current):
    mode, rows, osd_geometry = _full_sheet_sources(identifier, current)
    data = manifest_for(mode, rows, f'/tasks/{identifier}/full-sheet-source', source_suffix='')
    for page_item, row in zip(data['pages'], rows):
        page_item['side'] = row['side']
        page_item['page_num'] = row['page_num']
        page_item['redact_boxes'] = row['redact_boxes']
        page_item['recognition_osd'] = row.get('recognition_osd')
        page_item['selections'] = row.get('selections') or {}
    data['osd_geometry'] = osd_geometry
    return data


def _apply_redact_boxes_bytes(raw_bytes: bytes, redact_boxes: list, suffix: str) -> bytes:
    """Paint [x, y, width, height] identity regions solid white in memory without altering dimensions."""
    with Image.open(io.BytesIO(raw_bytes)) as img:
        work = img.copy()
        if work.mode == 'P':
            work = work.convert('RGB')
        draw = ImageDraw.Draw(work)
        fill = (255, 255, 255) if work.mode in ('RGB', 'RGBA') else 255
        w_img, h_img = work.size
        for box in redact_boxes:
            if not isinstance(box, (list, tuple)) or len(box) != 4:
                continue
            bx, by, bw, bh = int(box[0]), int(box[1]), int(box[2]), int(box[3])
            if bw <= 0 or bh <= 0 or bx >= w_img or by >= h_img or bx + bw <= 0 or by + bh <= 0:
                continue
            x1 = max(0, bx)
            y1 = max(0, by)
            x2 = min(w_img - 1, bx + bw - 1)
            y2 = min(h_img - 1, by + bh - 1)
            if x2 >= x1 and y2 >= y1:
                draw.rectangle([x1, y1, x2, y2], fill=fill)
        buf = io.BytesIO()
        if suffix == '.jpg':
            if work.mode == 'RGBA':
                work = work.convert('RGB')
            work.save(buf, format='JPEG', quality=90)
        else:
            work.save(buf, format='PNG')
        return buf.getvalue()


def full_sheet_proxy(identifier, index, version, current):
    _, rows, _ = _full_sheet_sources(identifier, current)
    unique = list({(ros_review_images.crop_id(r) if r.get('ros_scan_only') else r['relative'], r['sha256']): r for r in rows}.values())
    if index < 0 or index >= len(unique):
        raise HTTPException(404, '题图不存在')
    row = unique[index]
    if row.get('ros_scan_only'):
        return proxy_for(rows, index, version)
    if version != (row['sha256'] or ''):
        raise HTTPException(409, '答卷图片已更新，请重新加载')
    try:
        path = materialize(row['relative'])
    except FileNotFoundError:
        raise HTTPException(409, '校正图尚未就绪')
    redact_boxes = row.get('redact_boxes') or []
    media_type = 'image/jpeg' if path.suffix == '.jpg' else 'image/png'
    if redact_boxes:
        redacted = _apply_redact_boxes_bytes(path.read_bytes(), redact_boxes, path.suffix)
        return Response(redacted, media_type=media_type, headers={'Cache-Control': 'private, no-store'})
    return FileResponse(path, media_type=media_type, headers={'Cache-Control': 'private, no-store'})
