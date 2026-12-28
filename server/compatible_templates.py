"""Import and test external answer-sheet geometry without ingesting answer sheets."""
import base64
import hashlib
import io
import json
import re
import shutil
import subprocess
import tempfile
import threading
from pathlib import Path

import cv2
import numpy as np
from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import JSONResponse
from PIL import Image, ImageOps

from . import compatible_omr as omr, statistics_sheet
from .db import connect, put
from .dependencies import admin, require
from .lifecycle import writable
from .omr import dimensions, recognize_with_osd, absent_mark, resolve_fiducial_mode
from .templates import require_replaceable

router = APIRouter()
MAX_UPLOAD = 30 * 1024 * 1024
_slots = threading.BoundedSemaphore(3)


def picture(image, extension='.png'):
    return 'data:image/' + ('jpeg' if extension == '.jpg' else 'png') + ';base64,' + base64.b64encode(cv2.imencode(extension, image)[1]).decode()


def input_pages(content, width, height):
    if content.startswith(b'%PDF-'):
        renderer, info = shutil.which('pdftoppm'), shutil.which('pdfinfo')
        if not renderer or not info:
            raise HTTPException(503, 'PDF 导入工具不可用，请上传扫描图片')
        with tempfile.TemporaryDirectory(prefix='omp-external-sheet-') as directory:
            source = Path(directory, 'sample.pdf')
            source.write_bytes(content)
            details = subprocess.run([info, '-f', '1', '-l', '2', str(source)], capture_output=True, timeout=15, check=True)
            count = re.search(rb'^Pages:\s+(\d+)', details.stdout, re.M)
            if count is None or int(count[1]) not in (1, 2):
                raise ValueError('题卡 PDF 应为一页或两页')
            sizes = re.findall(rb'^Page(?:\s+\d+)?\s+size:\s+([\d.]+) x ([\d.]+)', details.stdout, re.M)
            expected = sorted((width / omr.SCALE, height / omr.SCALE))
            if len(sizes) != int(count[1]) or any(any(abs(d * 25.4 / 72 - e) > 3 for d, e in zip(sorted(map(float, size)), expected)) for size in sizes):
                raise ValueError('PDF 页面尺寸与所选纸型不符')
            target = Path(directory, 'page')
            subprocess.run([renderer, '-f', '1', '-l', count[1].decode(), '-scale-to', str(max(width, height) * 2), '-gray', '-png', str(source), str(target)], capture_output=True, timeout=20, check=True)
            images = [cv2.imdecode(np.frombuffer(path.read_bytes(), np.uint8), cv2.IMREAD_GRAYSCALE) for path in sorted(Path(directory).glob('page-*.png'))]
            if len(images) != int(count[1]) or any(image is None for image in images):
                raise ValueError('无法渲染 PDF 纸面')
            return images
    with Image.open(io.BytesIO(content)) as source:
        count = getattr(source, 'n_frames', 1)
        if source.format not in ('JPEG', 'PNG', 'TIFF', 'BMP') or not 1 <= count <= 2:
            raise ValueError('请选择单面或双面 PDF、JPG、PNG、TIFF 或 BMP')
        images = []
        for frame in range(count):
            source.seek(frame)
            if source.width * source.height > 40_000_000 or min(source.size) < 150:
                raise ValueError('题卡图片尺寸无效或超过 4000 万像素')
            gray = ImageOps.exif_transpose(source).convert('L')
            gray.thumbnail((2200, 2200), Image.Resampling.LANCZOS)
            images.append(np.array(gray))
        return images


def read_file(file):
    content = file.file.read(MAX_UPLOAD + 1)
    if len(content) > MAX_UPLOAD:
        raise HTTPException(413, '单个文件超过 30 MB')
    return content


def box_from_pixels(x, y, w, h):
    return dict(zip(('x', 'y', 'width', 'height'), (v / omr.SCALE for v in (x, y, w, h))))


def _boxes_overlap(a, b, pad=0.0):
    return (
        a['x'] - pad < b['x'] + b['width']
        and a['x'] + a['width'] + pad > b['x']
        and a['y'] - pad < b['y'] + b['height']
        and a['y'] + a['height'] + pad > b['y']
    )


def _orientation_distinctiveness(pattern):
    """Score how well a patch distinguishes both layout and 180-degree rotation."""
    f = np.float32(pattern)
    detail = float(cv2.cornerMinEigenVal(f, 3).sum())
    if detail <= 0:
        return 0.0
    rotated = np.rot90(f, 2)
    diff_ratio = float(np.mean(np.abs(f - rotated)))
    density = float(f.mean())
    # Favor rich printed text/titles (10%-45% ink) that look clearly different when flipped 180 deg.
    density_weight = 1.0 if 0.08 <= density <= 0.48 else 0.55
    return detail * (0.25 + diff_ratio) * density_weight


def _printed_line_anchor(page, x, y, width, height):
    dark = np.uint8(page[y:y + height, x:x + width] < 160)
    if not .045 <= dark.mean() <= .40:
        return None
    _, _, stats, _ = cv2.connectedComponentsWithStats(dark)
    glyphs = [(top + h, area) for left, top, w, h, area in stats[1:]
              if 6 <= h <= 36 and 2 <= w <= 1.8 * h and area >= 8
              and left > 0 and top > 0 and left + w < width and top + h < height]
    # A row of separate glyphs on a common baseline is more reliable than a
    # single freehand stroke or alternating fragments of a dashed line.
    strongest_line = max((sum(ink for bottom, ink in glyphs if abs(bottom - baseline) <= 4)
                          for baseline, _ in glyphs
                          if sum(abs(bottom - baseline) <= 4 for bottom, _ in glyphs) >= 2), default=0)
    if strongest_line < .62 * dark.sum():
        return None
    try:
        anchor = omr.make_anchor(page, box_from_pixels(x, y, width, height))
    except ValueError:
        return None
    pattern = omr.patch_data(anchor)
    if not omr.distinctive(pattern):
        return None
    return _orientation_distinctiveness(pattern) * strongest_line / dark.sum(), anchor


def _best_printed_anchor(page, locations, avoid):
    best = None
    for x, y, w, h in locations:
        if x + w > page.shape[1] or y + h > page.shape[0]:
            continue
        box = box_from_pixels(x, y, w, h)
        if any(_boxes_overlap(box, other, pad=1.5) for other in avoid):
            continue
        candidate = _printed_line_anchor(page, x, y, w, h)
        if candidate is not None and (best is None or candidate[0] > best[0]):
            best = candidate
    return best[1] if best else None


def ensure_distinctive_anchor(page, anchors, avoid_boxes=None):
    """Supplement corner marks with a fixed printed line that distinguishes the layout."""
    anchors = list(anchors or [])
    if any(omr.distinctive(omr.patch_data(a)) for a in anchors):
        return anchors, False
    height, width = page.shape
    avoid = [*anchors, *(avoid_boxes or [])]

    def search(y_values, step):
        return _best_printed_anchor(
            page,
            ((x, y, w, h) for w, h in ((96, 44), (80, 40), (64, 36))
             for y in y_values for x in range(20, width - w - 20, step)),
            avoid)

    header_end = max(44, int(height * .24))
    chosen = (search(range(18, header_end, 20), 32)
              or search(range(header_end, height - 48, 32), 48))
    if not chosen:
        return anchors, False
    return [*anchors[:7], chosen], True


def _solid_corner_candidates(page, avoid):
    height, width = page.shape
    dark = np.uint8(page < 160)
    # Detach thin fold lines and handwritten tails before measuring the marker.
    opened = cv2.morphologyEx(dark, cv2.MORPH_OPEN, np.ones((5, 5), np.uint8))
    _, _, stats, _ = cv2.connectedComponentsWithStats(opened)
    quadrants = [[], [], [], []]
    for x, y, w, h, ink in stats[1:]:
        if not (7 <= w <= 38 and 7 <= h <= 38 and .52 <= w / h <= 1.92 and ink >= .78 * w * h):
            continue
        cx, cy = (x + w / 2) / width, (y + h / 2) / height
        if not (.007 <= cx <= .23 or .77 <= cx <= .993) or not (.007 <= cy <= .22 or .78 <= cy <= .993):
            continue
        candidate_box = box_from_pixels(x, y, w, h)
        if any(_boxes_overlap(candidate_box, box, pad=1.0) for box in avoid):
            continue
        index = (0 if cx < .5 else 1) if cy < .5 else (3 if cx < .5 else 2)
        quadrants[index].append((x, y, w, h, cx, cy, ink / (w * h)))
    return quadrants


def suggest_anchors(page, avoid_boxes=None):
    height, width = page.shape
    avoid = list(avoid_boxes or [])
    quadrants = _solid_corner_candidates(page, avoid)
    anchors = []
    for index, (tx, ty) in enumerate(((.07, .07), (.93, .07), (.93, .93), (.07, .93))):
        same_column = (0, 3) if tx < .5 else (1, 2)
        same_row = (0, 1) if ty < .5 else (2, 3)

        def rank(candidate):
            _, _, w, h, cx, cy, fill = candidate
            support = sum(
                any(.74 <= other[2] / w <= 1.35 and .74 <= other[3] / h <= 1.35
                    and (j not in same_column or abs(other[4] - cx) <= .044)
                    and (j not in same_row or abs(other[5] - cy) <= .044)
                    for other in options)
                for j, options in enumerate(quadrants) if j != index)
            if not support and (abs(cx - tx) > .045 or abs(cy - ty) > .060):
                return -1
            return .27 * support + .15 * fill - 4 * ((cx - tx) ** 2 + (cy - ty) ** 2)

        accepted = None
        ranked = sorted(((rank(item), item) for item in quadrants[index]), reverse=True)
        for confidence, (x, y, w, h, *_) in ranked:
            if confidence < 0:
                break
            pad = max(3, min(6, round(min(w, h) * .28)))
            # Keep the ROI around the opened marker. Tighten independently for detached lines.
            left, top = max(0, x - pad), max(0, y - pad)
            right, bottom = min(width, x + w + pad), min(height, y + h + pad)
            box = box_from_pixels(left, top, right - left, bottom - top)
            if any(_boxes_overlap(box, other, pad=1.0) for other in avoid):
                continue
            try:
                accepted = omr.make_anchor(page, box, tighten=True)
                break
            except ValueError:
                continue
        if not accepted:
            horizontal = range(12, int(width * .24), 24) if tx < .5 else range(int(width * .71), width - 80, 24)
            vertical = range(12, int(height * .19), 20) if ty < .5 else range(int(height * .80), height - 48, 20)
            accepted = _best_printed_anchor(
                page, ((x, y, w, h) for w, h in ((80, 48), (104, 56)) for y in vertical for x in horizontal), avoid)
        if accepted:
            anchors.append(accepted)
    anchors, _ = ensure_distinctive_anchor(page, anchors, avoid_boxes=avoid)
    return anchors


def suggest_regions(page, anonymous=False, statistics=False):
    adaptive = cv2.adaptiveThreshold(page, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY_INV, 21, 10)
    mask = np.uint8((page < 165) | (adaptive > 0))
    contours, _ = cv2.findContours(mask, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
    # Light horizontal closing helps merge open-bracket OMR cells such as [A].
    closed_cells = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((1, 5), np.uint8))
    bracket_contours, _ = cv2.findContours(closed_cells, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    small, frames = [], []
    height, width = page.shape
    for contour in sorted(contours, key=cv2.contourArea, reverse=True)[:3500]:
        x, y, w, h = cv2.boundingRect(contour)
        if w >= width * .15 and h >= 44 and w < width * .95 and h < height * .83:
            points = cv2.approxPolyDP(contour, .013 * cv2.arcLength(contour, True), True)
            if len(points) == 4 and cv2.contourArea(contour) >= .84 * w * h:
                if not any(abs(x - a) < 8 and abs(y - b) < 8 and abs(w - c) < 14 and abs(h - d) < 14 for a, b, c, d in frames):
                    frames.append((x, y, w, h))
        elif 9 <= w <= 44 and 6 <= h <= 28 and w / h <= 3.2 and cv2.contourArea(contour) > .48 * w * h:
            if not any(abs(x + w / 2 - a - c / 2) < 3 and abs(y + h / 2 - b - d / 2) < 3 for a, b, c, d in small):
                small.append((x, y, w, h))
    for contour in bracket_contours:
        x, y, w, h = cv2.boundingRect(contour)
        if 10 <= w <= 42 and 6 <= h <= 24 and 0.8 <= w / h <= 3.2 and cv2.contourArea(contour) > .30 * w * h:
            if not any(abs(x + w / 2 - a - c / 2) < 4 and abs(y + h / 2 - b - d / 2) < 4 for a, b, c, d in small):
                small.append((x, y, w, h))
    rows = []
    for cell in sorted(small, key=lambda c: c[1] + c[3] / 2):
        center = cell[1] + cell[3] / 2
        if not rows or abs(center - (rows[-1][0][1] + rows[-1][0][3] / 2)) > 5:
            rows.append([])
        rows[-1].append(cell)
    runs = []
    for row in rows:
        ordered = sorted(row)
        start = 0
        for i, (left, right) in enumerate(zip(ordered, ordered[1:]), 1):
            if right[0] - left[0] > max(34, 2.8 * left[2]):
                runs.append(ordered[start:i])
                start = i
        runs.append(ordered[start:])
    grid = []
    for i, run in enumerate(runs):
        if not 1 <= len(run) <= 20:
            continue
        similar = [other for other in runs[i:] if len(other) == len(run) and all(abs(a[0] - b[0]) <= 4 for a, b in zip(run, other))]
        if len(similar) < 10:
            continue
        offsets = np.diff([row[0][1] for row in similar[:10]])
        if offsets.min() >= 8 and offsets.max() - offsets.min() <= 7:
            grid = similar[:10]
            break
    minimum, maximum = (2, 26) if anonymous or statistics else (3, 7)
    choice = [[box_from_pixels(*cell) for cell in row] for row in runs
              if minimum <= len(row) <= maximum and (anonymous or row not in grid)]
    candidate = [[box_from_pixels(*cell) for cell in column] for column in zip(*grid)] if grid else []
    return {'candidate': candidate, 'choices': choice[:150], 'frames': [box_from_pixels(*frame) for frame in frames[:45]]}


def _anchor_exclusions(regions, page):
    """Keep unstable filling and handwriting areas out of automatic anchor suggestions."""
    height, width = (side / omr.SCALE for side in page.shape)
    excluded = [frame for frame in regions['frames']
                if frame['width'] < .8 * width or frame['height'] < .60 * height]
    groups = [[cell for column in regions['candidate'] for cell in column], *regions['choices']]
    for boxes in (group for group in groups if group):
        x, y = min(box['x'] for box in boxes), min(box['y'] for box in boxes)
        right = max(box['x'] + box['width'] for box in boxes)
        bottom = max(box['y'] + box['height'] for box in boxes)
        excluded.append({'x': x, 'y': y, 'width': right - x, 'height': bottom - y})
    return excluded


def prep_dimensions(paper):
    if paper not in ('A3', 'A4'):
        raise ValueError('请选择 A3 或 A4')
    return tuple(d * omr.SCALE for d in dimensions({'paper': paper}))


def draft_in_group(db, group_id, current):
    group = require(db, group_id, 'groups')
    writable(db, 'groups', group)
    if group.get('frozen'):
        raise HTTPException(409, '已冻结的题卡组无法制版')
    require_replaceable(db, group_id)
    return group


def _calibration_source(image, rotation=0):
    # Preview dimensions are the same coordinate space accepted by the corner transform.
    factor = min(1, 1800 / max(image.shape))
    image = np.ascontiguousarray(np.rot90(image, rotation))
    return cv2.resize(image, None, fx=factor, fy=factor, interpolation=cv2.INTER_AREA) if factor < 1 else image


def process_reference(*, files: list[UploadFile], paper: str, rotation: int = 0, corners: str = '',
                      combine: bool = False, already_corrected: bool = False, apply_grayscale: bool = True,
                      source_only: bool = False, corner_sets: str = '', anonymous: bool = False, statistics: bool = False):
    if not 1 <= len(files) <= (5 if combine else 2) or not 0 <= rotation <= 3:
        raise HTTPException(422, '请选择有效的题卡样张和旋转方向')
    if not _slots.acquire(blocking=False):
        raise HTTPException(503, '题卡导入较繁忙，请稍后重试')
    try:
        if ((source_only and (corners or corner_sets or already_corrected))
                or (corner_sets and (corners or already_corrected or rotation))):
            raise ValueError('请选择一种纸面校正方式')
        width, height = prep_dimensions(paper)
        images = [image for file in files for image in input_pages(read_file(file), width, height)]
        if len(images) > (5 if combine else 2) or (corners or already_corrected) and len(images) != 1:
            raise ValueError('每次最多导入两面，手动校正或引用校正图请逐面处理')
        per_image_corners = None
        if corner_sets:
            per_image_corners = json.loads(corner_sets)
            if not isinstance(per_image_corners, list) or len(per_image_corners) != len(images):
                raise ValueError('每张样张都需要一组四角坐标')
        if source_only:
            sources = [_calibration_source(image, rotation) for image in images]
            return JSONResponse({'pages': [
                {'source': picture(image, '.jpg'), 'width': image.shape[1], 'height': image.shape[0]}
                for image in sources
            ]}, headers={'Cache-Control': 'private, no-store'})
        result, pages = {}, []
        for index, image in enumerate(images):
            image = _calibration_source(image, rotation)
            if already_corrected:
                page = image if image.shape == (height, width) else cv2.resize(image, (width, height), interpolation=cv2.INTER_AREA if image.shape[1] > width else cv2.INTER_CUBIC)
            elif per_image_corners is not None:
                page = omr.warp(image, per_image_corners[index], width, height)
            elif corners:
                page = omr.warp(image, json.loads(corners), width, height)
            else:
                try:
                    page, image = omr.reference_page(image, width, height)
                except ValueError as error:
                    if (image.shape[1] > image.shape[0]) != (width > height):
                        image = np.ascontiguousarray(np.rot90(image))
                    result[index] = {'source': picture(image, '.jpg'), 'error': str(error)}
                    continue
            pages.append((index, page, image))
        combined_count = 1
        if combine and len(pages) > 1:
            reference_page = omr.grayscale(pages[0][1])
            regions = suggest_regions(reference_page, anonymous, statistics)
            anchors = suggest_anchors(reference_page, _anchor_exclusions(regions, reference_page))
            aligned = [pages[0][1]]
            for _, page, _ in pages[1:]:
                match = omr.registration(omr.grayscale(page), anchors)
                if match and match[0] >= .54:
                    aligned.append(omr.warp_match(page, match[1], width, height))
            combined_count = len(aligned)
            pages = [(pages[0][0], np.quantile(aligned, .70, axis=0).astype(np.uint8), pages[0][2])]
        if combine:
            if not pages:
                result = {min(result): result[min(result)]}
            else:
                result = {}
                pages = pages[:1]
        for index, page, source in pages:
            normalized = omr.grayscale(page)
            rendered = normalized if apply_grayscale else page
            regions = suggest_regions(normalized, anonymous, statistics)
            result[index] = {'source': picture(source, '.jpg'), 'image': picture(rendered),
                             'anchors': suggest_anchors(normalized, _anchor_exclusions(regions, normalized)),
                             **regions}
            if combine:
                result[index]['combined_count'] = combined_count
        return JSONResponse({'pages': [result[index] for index in sorted(result)]}, headers={'Cache-Control': 'private, no-store'})
    except (ValueError, TypeError, OSError, cv2.error, subprocess.SubprocessError) as error:
        raise HTTPException(422, f'无法导入题卡：{error}') from error
    finally:
        _slots.release()


@router.post('/groups/{group_id}/compatible/reference')
def reference(group_id: str, files: list[UploadFile] = File(), paper: str = Form(),
              rotation: int = Form(0), corners: str = Form(''), combine: bool = Form(False),
              already_corrected: bool = Form(False), apply_grayscale: bool = Form(True),
              source_only: bool = Form(False), corner_sets: str = Form(''), current=Depends(admin)):
    with connect() as db:
        group = draft_in_group(db, group_id, current)
        from .statistics_projects import is_statistics_group
        statistics = is_statistics_group(db, group)
    anonymous = bool(group.get('statistics_group'))
    return process_reference(
        files=files, paper=paper, rotation=rotation, corners=corners, combine=combine,
        already_corrected=already_corrected, apply_grayscale=apply_grayscale,
        source_only=source_only, corner_sets=corner_sets, anonymous=anonymous, statistics=statistics,
    )


def _decode_page_for_anchor(content, width, height, apply_grayscale=True):
    image = cv2.imdecode(np.frombuffer(content, np.uint8), cv2.IMREAD_GRAYSCALE)
    if image is None:
        raise ValueError('请先校正并载入当前纸面的样张')
    if image.shape != (height, width):
        ratio = (image.shape[1] / image.shape[0]) / (width / height)
        if not .96 <= ratio <= 1.04:
            raise ValueError('请先校正并载入当前纸面的样张')
        image = cv2.resize(image, (width, height), interpolation=cv2.INTER_AREA if image.shape[1] > width else cv2.INTER_CUBIC)
    return omr.grayscale(image) if apply_grayscale else image


def process_anchor(*, file: UploadFile, box: str, paper: str, tighten: bool = True):
    try:
        width, height = prep_dimensions(paper)
        normalized = _decode_page_for_anchor(read_file(file), width, height)
        return omr.make_anchor(normalized, json.loads(box), tighten=tighten)
    except (ValueError, cv2.error) as error:
        raise HTTPException(422, str(error)) from error


@router.post('/groups/{group_id}/compatible/anchor')
def anchor(group_id: str, file: UploadFile = File(), box: str = Form(), paper: str = Form(),
           tighten: bool = Form(True), current=Depends(admin)):
    with connect() as db:
        draft_in_group(db, group_id, current)
    return process_anchor(file=file, box=box, paper=paper, tighten=tighten)


def process_reextract_anchors(*, file: UploadFile, boxes: str, paper: str, tighten: bool = True,
                              lenient: bool = False, ensure_distinctive: bool = True, avoid_boxes: str = ''):
    try:
        width, height = prep_dimensions(paper)
        normalized = _decode_page_for_anchor(read_file(file), width, height)
        raw_boxes = json.loads(boxes)
        if not isinstance(raw_boxes, list) or len(raw_boxes) > 8 or (not lenient and len(raw_boxes) < 1):
            raise ValueError('定位参照数量应为 1 至 8 个')
        anchors = []
        avoid = json.loads(avoid_boxes) if avoid_boxes else []
        if not isinstance(avoid, list):
            raise ValueError('需避开的区域应为列表')
        avoid = [item for item in avoid if omr.valid_box(item, width / omr.SCALE, height / omr.SCALE)]
        skipped = 0
        for item in raw_boxes:
            box = {k: item[k] for k in ('x', 'y', 'width', 'height')}
            if not lenient:
                anchors.append(omr.make_anchor(normalized, box, tighten=tighten))
                continue
            try:
                sampled = omr.make_anchor(normalized, box, tighten=tighten, snap_nearby=True)
            except ValueError:
                skipped += 1
                continue
            cx, cy = sampled['x'] + sampled['width'] / 2, sampled['y'] + sampled['height'] / 2
            if any(abs((a['x'] + a['width'] / 2) - cx) < 4 and abs((a['y'] + a['height'] / 2) - cy) < 4 for a in anchors):
                skipped += 1
                continue
            anchors.append(sampled)
        if lenient and len(anchors) < 4:
            auto = suggest_anchors(normalized, avoid)
            for cand in auto:
                cx, cy = cand['x'] + cand['width'] / 2, cand['y'] + cand['height'] / 2
                if not any(abs((a['x'] + a['width'] / 2) - cx) < 6 and abs((a['y'] + a['height'] / 2) - cy) < 6 for a in anchors):
                    anchors.append(cand)
                if len(anchors) >= 5:
                    break
        distinctive_added = False
        if ensure_distinctive and anchors:
            anchors, distinctive_added = ensure_distinctive_anchor(normalized, anchors, avoid_boxes=avoid)
        return {'anchors': anchors, 'skipped': skipped, 'distinctive_added': distinctive_added}
    except (ValueError, KeyError, TypeError, cv2.error) as error:
        raise HTTPException(422, str(error)) from error


@router.post('/groups/{group_id}/compatible/reextract-anchors')
def reextract_anchors(group_id: str, file: UploadFile = File(), boxes: str = Form(), paper: str = Form(),
                      tighten: bool = Form(True), lenient: bool = Form(False),
                      ensure_distinctive: bool = Form(True), avoid_boxes: str = Form(''), current=Depends(admin)):
    with connect() as db:
        draft_in_group(db, group_id, current)
    return process_reextract_anchors(
        file=file, boxes=boxes, paper=paper, tighten=tighten, lenient=lenient,
        ensure_distinctive=ensure_distinctive, avoid_boxes=avoid_boxes,
    )


def process_rectify(*, file: UploadFile, paper: str, corners: str = '', anchors: str = '',
                    apply_grayscale: bool = True, detect_regions: bool = True,
                    already_rectified: bool = False, anonymous: bool = False, statistics: bool = False):
    if not _slots.acquire(blocking=False):
        raise HTTPException(503, '题卡校正较繁忙，请稍后重试')
    try:
        width, height = prep_dimensions(paper)
        raw_content = read_file(file)
        mapped_boxes = None
        if corners:
            images = input_pages(raw_content, width, height)
            if len(images) != 1:
                raise ValueError('四角校正请逐面处理')
            image = _calibration_source(images[0])
            warped = omr.warp(image, json.loads(corners), width, height)
            cleaned = omr.grayscale(warped) if apply_grayscale else warped
            normalized = cleaned if apply_grayscale else omr.grayscale(warped)
        elif anchors:
            page = _decode_page_for_anchor(raw_content, width, height, apply_grayscale=False)
            raw_anchors = json.loads(anchors)
            cleaned, mapped_boxes = omr.rectify_by_anchors(page, raw_anchors, apply_grayscale=apply_grayscale)
            normalized = cleaned if apply_grayscale else omr.grayscale(cleaned)
        elif already_rectified:
            page = _decode_page_for_anchor(raw_content, width, height, apply_grayscale=False)
            cleaned = omr.grayscale(page) if apply_grayscale else page
            normalized = cleaned if apply_grayscale else omr.grayscale(page)
        else:
            images = input_pages(raw_content, width, height)
            if len(images) != 1:
                raise ValueError('自动矩形校正请逐面处理')
            image = images[0]
            warped, _ = omr.reference_page(image, width, height)
            cleaned = omr.grayscale(warped) if apply_grayscale else warped
            normalized = cleaned if apply_grayscale else omr.grayscale(warped)
        detected = suggest_regions(normalized, anonymous, statistics)
        avoid = _anchor_exclusions(detected, normalized)
        if mapped_boxes is None:
            found_anchors = suggest_anchors(normalized, avoid)
        else:
            found_anchors = [omr.make_anchor(normalized, box, tighten=True, snap_nearby=True) for box in mapped_boxes]
            found_anchors, _ = ensure_distinctive_anchor(normalized, found_anchors, avoid_boxes=avoid)
        regions = detected if detect_regions else {'candidate': [], 'choices': [], 'frames': []}
        return JSONResponse({'image': picture(cleaned), 'anchors': found_anchors, **regions}, headers={'Cache-Control': 'private, no-store'})
    except (ValueError, KeyError, TypeError, OSError, cv2.error) as error:
        raise HTTPException(422, f'灰度与矩形校正失败：{error}') from error
    finally:
        _slots.release()


@router.post('/groups/{group_id}/compatible/rectify')
def rectify(group_id: str, file: UploadFile = File(), paper: str = Form(),
            corners: str = Form(''), anchors: str = Form(''),
            apply_grayscale: bool = Form(True), detect_regions: bool = Form(True),
            already_rectified: bool = Form(False), current=Depends(admin)):
    """Run grayscale + rectangular perspective correction first, then detect regions on the clean sheet."""
    with connect() as db:
        group = draft_in_group(db, group_id, current)
        from .statistics_projects import is_statistics_group
        statistics = is_statistics_group(db, group)
    return process_rectify(
        file=file, paper=paper, corners=corners, anchors=anchors,
        apply_grayscale=apply_grayscale, detect_regions=detect_regions,
        already_rectified=already_rectified, anonymous=bool(group.get('statistics_group')), statistics=statistics,
    )


def _fingerprint_base(template):
    geometry = {k: template.get(k) for k in ('paper', 'sides', 'candidate_length', 'external_sheet', 'background_assets')}
    if template.get('candidate_enabled') is False:
        geometry['candidate_enabled'] = False
    if template.get('fiducial_mode') is not None:
        geometry['fiducial_mode'] = template.get('fiducial_mode')
    if template.get('positioning_markers') is not None:
        geometry['positioning_markers'] = template.get('positioning_markers')
    return geometry


def geometry_fingerprint(template):
    """Geometry-only trial signature independent of internal question UUIDs."""
    geometry = _fingerprint_base(template)
    geometry['questions'] = [
        {k: q.get(k) for k in ('number', 'type', 'options', 'regions', 'external_options')}
        for q in template['questions']
    ]
    return hashlib.sha256(json.dumps(geometry, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def fingerprint(template):
    """Legacy trial signature including question IDs (kept for backward compatibility with existing drafts)."""
    geometry = _fingerprint_base(template)
    geometry['questions'] = [
        {k: q.get(k) for k in ('id', 'number', 'type', 'options', 'regions', 'external_options')}
        for q in template['questions']
    ]
    return hashlib.sha256(json.dumps(geometry, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def trials_current(template):
    valid = {geometry_fingerprint(template), fingerprint(template)}
    return all(template.get('external_trials', {}).get(side) in valid for side in ('front', 'back')[:template['sides']])


@router.post('/templates/{identifier}/compatible/trial')
def trial(identifier: str, file: UploadFile = File(), side: str = Form(), current=Depends(admin)):
    from .template_checks import issues

    with connect() as db:
        template = require(db, identifier, 'templates')
        draft_in_group(db, template['group_id'], current)
    if not omr.profile(template) or template['status'] != 'draft' or side not in ('front', 'back')[:template['sides']]:
        raise HTTPException(422, '请选择兼容草稿中的有效纸面')
    errors = issues(template, complete=True, require_answers=False)
    if errors:
        raise HTTPException(422, '；'.join(errors))
    try:
        images = input_pages(read_file(file), *prep_dimensions(template['paper']))
        if len(images) != 1:
            raise ValueError('试扫时请逐面上传样张')
        normalized, candidate, selections, osd = recognize_with_osd(images[0], template, side)
        missing = absent_mark(normalized, side, template)
        if side == 'front' and statistics_sheet.uses_candidate_number(template) and omr.profile(template)['mode'] == 'completed' and (not candidate or '?' in candidate):
            raise ValueError('试扫件存在无法识读的考号，请核对考号格或使用填涂清晰的试扫件')
    except (ValueError, OSError, cv2.error, subprocess.SubprocessError) as error:
        raise HTTPException(422, str(error)) from error
    signature = geometry_fingerprint(template)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        latest = require(db, identifier, 'templates')
        if latest['status'] != 'draft' or geometry_fingerprint(latest) != signature:
            raise HTTPException(409, '试扫期间题卡已修改，请按最新配置重试')
        draft_in_group(db, latest['group_id'], current)
        put(db, 'templates', {**latest, 'external_trials': {**latest.get('external_trials', {}), side: signature}}, current['id'])
    return JSONResponse({'image': picture(normalized, '.jpg'), 'candidate': candidate, 'selections': selections,
                         'absent': missing, 'fiducial_mode': resolve_fiducial_mode(template),
                         'recognition_osd': osd}, headers={'Cache-Control': 'private, no-store'})
