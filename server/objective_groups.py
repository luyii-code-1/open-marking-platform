"""Full-column objective question groups, note wrapping, and migration helpers."""
from copy import deepcopy
import json
import math
from uuid import uuid4

from reportlab.lib.units import mm
from reportlab.lib.utils import simpleSplit
from reportlab.pdfbase import pdfmetrics

from . import sheet_style
from .omr import dimensions, manual_binding, panels
from .paper_fonts import FONT, measure_text_width, normalize_font_family
from .question_numbers import format_number_ranges as _format_qnum_ranges, question_sort_key

CHOICE_ROW_HEIGHT = 4.4
CHOICE_ROW_PITCH = 4.4
CHOICE_GROUP_PITCH = 22.8
CHOICE_COLUMN_GAP = 1.8
GROUP_INNER_PAD_X = 0.8
GROUP_PAD_TOP = 0.8
GROUP_PAD_BOTTOM = 0.8
HEADER_LINE_STEP = 3.4


def column_bounds(template, page, x=None, panel=None):
    """Return exact column bounds in millimetres matching frontend columnBounds."""
    width, _ = dimensions(template)
    columns = panels(template)
    size = (width - 24 - (columns - 1) * 8) / columns
    if panel is None:
        anchor = 12.0 if x is None else float(x)
        panel = max(0, min(columns - 1, math.floor((anchor - 12 + 4) / (size + 8))))
    edge = 12 + panel * (size + 8)
    left = math.ceil((edge - 1e-8) * 1000) / 1000
    col_width = math.floor((size + 1e-8) * 10) / 10
    return {
        'panel': panel,
        'left': left,
        'right': round(left + col_width, 3),
        'width': round(col_width, 3),
        'top': sheet_style.body_top(template, page, panel),
        'bottom': sheet_style.BODY_BOTTOM,
    }


def format_number_ranges(numbers):
    """Compress sorted question numbers into concise ranges like 1–10、12 or 26.1–26.3."""
    return _format_qnum_ranges(numbers, range_sep='–')


def wrap_header_note(
    number_label,
    note,
    max_width_mm,
    number_font_size=8.0,
    note_font_size=8.5,
    number_font_family='Times New Roman',
    note_font_family='Times New Roman',
):
    """Wrap optional note text right after a question/group number label.

    Returns ``(first_line_note, extra_lines, note_x_offset_mm)``.
    """
    clean_note = ' '.join(str(note or '').split())
    label_text = str(number_label or '')
    num_w_mm = measure_text_width(label_text, number_font_family, number_font_size) / mm if label_text else 0.0
    gap_mm = 2.2 if label_text else 0.0
    if not clean_note:
        return '', [], num_w_mm + (2.0 if label_text else 0.0)

    note_face = FONT if normalize_font_family(note_font_family) == 'OMP Sans' else 'OMP-Paper-Serif'
    first_avail_mm = max_width_mm - num_w_mm - gap_mm
    if first_avail_mm >= 14.0:
        first_lines = simpleSplit(clean_note, note_face, note_font_size, first_avail_mm * mm)
        first_line = first_lines[0] if first_lines else ''
        rest_text = clean_note[len(first_line):].lstrip() if first_line else clean_note
    else:
        first_line = ''
        rest_text = clean_note
    extra_lines = simpleSplit(rest_text, note_face, note_font_size, max(12.0, max_width_mm) * mm) if rest_text else []
    return first_line, extra_lines, num_w_mm + gap_mm


def group_header_metrics(
    number_label,
    note,
    group_width_mm,
    number_font_size=8.0,
    number_font_family='Times New Roman',
    note_font_family='Times New Roman',
):
    """Compute wrapped header layout and vertical height inside an objective group."""
    clean_note = ' '.join(str(note or '').split())
    if not clean_note:
        return {'label': number_label, 'first_line': '', 'extra_lines': [], 'x_offset': 0.0, 'height': 0.0}
    avail = max(16.0, float(group_width_mm) - 2.0)
    first_line, extra_lines, x_offset = wrap_header_note(
        number_label,
        clean_note,
        avail,
        number_font_size,
        8.5,
        number_font_family,
        note_font_family,
    )
    # 0.8 top pad + 3.6 first line + extra_lines * 3.4 + 0.6 gap below header
    height = round(0.8 + 3.6 + len(extra_lines) * HEADER_LINE_STEP + 0.6, 3)
    return {
        'label': number_label,
        'first_line': first_line,
        'extra_lines': extra_lines,
        'x_offset': x_offset,
        'height': height,
    }


def subjective_note_extra_height(
    number_label,
    note,
    region_width_mm,
    number_font_size=8.0,
    number_font_family='Times New Roman',
    note_font_family='Times New Roman',
):
    """Return additional vertical space consumed below the single header baseline."""
    clean_note = ' '.join(str(note or '').split())
    if not clean_note:
        return 0.0
    avail = max(16.0, float(region_width_mm) - 3.0)
    _, extra_lines, _ = wrap_header_note(
        number_label,
        clean_note,
        avail,
        number_font_size,
        8.5,
        number_font_family,
        note_font_family,
    )
    return round(len(extra_lines) * HEADER_LINE_STEP, 3)


def subjective_header_height(
    show_number,
    number_label,
    note,
    region_width_mm,
    number_font_size=8.0,
    number_font_family='Times New Roman',
    note_font_family='Times New Roman',
):
    """Return `(header_top_offset_mm, note_extra_mm)` aligned across PDF and editor layout."""
    clean_note = ' '.join(str(note or '').split())
    if not show_number and not clean_note:
        return 2.0, 0.0
    effective_label = str(number_label or '') if show_number else ''
    return 6.0, subjective_note_extra_height(
        effective_label,
        clean_note,
        region_width_mm,
        number_font_size,
        number_font_family,
        note_font_family,
    )


def _choice_min_width(question):
    options = max(2, int(question.get('options', 4) or 4))
    return 12.0 + (options - 1) * 5.0


def _detect_order(members):
    if len(members) <= 1:
        return 'column'
    ordered = sorted(members, key=lambda q: (question_sort_key(q.get('number', 0)), q.get('id', '')))
    first_r = (ordered[0].get('regions') or [None])[0]
    second_r = (ordered[1].get('regions') or [None])[0]
    if first_r and second_r and abs(first_r.get('y', 0) - second_r.get('y', 0)) < 1.0 and second_r.get('x', 0) > first_r.get('x', 0):
        return 'row'
    return 'column'


def layout_objective_group(template, group, members):
    """Deterministically pack sorted member choices inside a full-width group box."""
    sides = int(template.get('sides', 1) or 1)
    page = int(group.get('page', 1) or 1)
    page = max(1, min(sides, page))
    bounds = column_bounds(template, page, x=group.get('x', 12), panel=group.get('panel'))
    group['page'] = page
    group['panel'] = bounds['panel']
    group['x'] = bounds['left']
    group['width'] = bounds['width']
    y_val = group.get('y', bounds['top'])
    if not isinstance(y_val, (int, float)) or not math.isfinite(y_val):
        y_val = bounds['top']
    group['y'] = round(max(bounds['top'], float(y_val)), 3)
    if group.get('order') not in ('column', 'row'):
        group['order'] = 'column'
    if type(group.get('columns')) is not int or group['columns'] < 0 or group['columns'] > 10:
        group['columns'] = 0

    sorted_members = sorted(members, key=lambda q: (question_sort_key(q.get('number', 0)), str(q.get('id', ''))))
    number_label = format_number_ranges(q.get('number') for q in sorted_members)
    header = group_header_metrics(number_label, group.get('note', ''), group['width'])
    pad_top = header['height'] if header['height'] > 0 else GROUP_PAD_TOP

    if group.get('locked_regions') and sorted_members and all(q.get('regions') for q in sorted_members):
        rects = [r for q in sorted_members for r in q.get('regions', []) if int(r.get('page', 0) or 0) == page]
        if rects:
            min_y = min(r['y'] for r in rects)
            max_y = max(r['y'] + r['height'] for r in rects)
            group['y'] = round(min_y - pad_top, 3)
            group['height'] = round(max_y - group['y'] + GROUP_PAD_BOTTOM, 3)
            return group

    group.pop('locked_regions', None)
    style = 'statistics' if template.get('statistics_sheet') else 'compact'
    for q in sorted_members:
        q['choice_group'] = group['id']
        q['shared_choice_frame'] = True
        q['choice_style'] = style

    if not sorted_members:
        group['height'] = round(max(9.0, pad_top + 5.5), 3)
        return group

    inner_left = group['x'] + GROUP_INNER_PAD_X
    inner_width = max(12.0, group['width'] - 2 * GROUP_INNER_PAD_X)
    order = group['order']
    forced_cols = group['columns']

    if order == 'row':
        widest = max(_choice_min_width(q) for q in sorted_members)
        max_fit = max(1, math.floor((inner_width + CHOICE_COLUMN_GAP) / (widest + CHOICE_COLUMN_GAP)))
        cols = forced_cols if forced_cols > 0 else min(len(sorted_members), max_fit)
        cols = max(1, min(cols, len(sorted_members)))
        col_w = round((inner_width - (cols - 1) * CHOICE_COLUMN_GAP) / cols, 3)
        for index, question in enumerate(sorted_members):
            col_idx = index % cols
            row_idx = index // cols
            rx = round(inner_left + col_idx * (col_w + CHOICE_COLUMN_GAP), 3)
            ry = round(group['y'] + pad_top + row_idx * CHOICE_ROW_PITCH, 3)
            question['regions'] = [{'page': page, 'x': rx, 'y': ry, 'width': col_w, 'height': CHOICE_ROW_HEIGHT}]
        total_rows = math.ceil(len(sorted_members) / cols)
        grid_height = (total_rows - 1) * CHOICE_ROW_PITCH + CHOICE_ROW_HEIGHT
        group['height'] = round(pad_top + grid_height + GROUP_PAD_BOTTOM, 3)
        return group

    # Default 'column' order: 5 rows per vertical stack, packed across full width.
    chunks = [sorted_members[start:start + 5] for start in range(0, len(sorted_members), 5)]
    bands = []
    idx = 0
    while idx < len(chunks):
        band = []
        used = 0.0
        while idx < len(chunks):
            chunk = chunks[idx]
            min_w = max(_choice_min_width(q) for q in chunk)
            needed = min_w if not band else used + CHOICE_COLUMN_GAP + min_w
            if band and ((forced_cols > 0 and len(band) >= forced_cols) or needed > inner_width + 1e-8):
                break
            band.append((chunk, min_w))
            used = needed
            idx += 1
        bands.append((band, used))

    prev_cols = None
    band_y = group['y'] + pad_top
    for band_idx, (band, used) in enumerate(bands):
        is_last = band_idx == len(bands) - 1
        if (prev_cols and is_last and len(band) < len(prev_cols)
                and all(min_w <= prev_cols[col_i][1] + 1e-8 for col_i, (_, min_w) in enumerate(band))):
            placements = prev_cols[:len(band)]
        else:
            extra = max(0.0, inner_width - used)
            add = extra / len(band)
            placements = []
            cursor = 0.0
            for col_i, (_, min_w) in enumerate(band):
                col_w = round(inner_width - cursor, 3) if col_i == len(band) - 1 else round(min_w + add, 3)
                placements.append((round(inner_left + cursor, 3), col_w))
                cursor += col_w + CHOICE_COLUMN_GAP
            prev_cols = placements
        for (chunk, _), (col_x, col_w) in zip(band, placements):
            for row_idx, question in enumerate(chunk):
                ry = round(band_y + row_idx * CHOICE_ROW_PITCH, 3)
                question['regions'] = [{'page': page, 'x': col_x, 'y': ry, 'width': col_w, 'height': CHOICE_ROW_HEIGHT}]
        if not is_last:
            band_y += CHOICE_GROUP_PITCH

    last_rows = max(len(chunk) for chunk, _ in bands[-1][0])
    grid_height = (len(bands) - 1) * CHOICE_GROUP_PITCH + (last_rows - 1) * CHOICE_ROW_PITCH + CHOICE_ROW_HEIGHT
    group['height'] = round(pad_top + grid_height + GROUP_PAD_BOTTOM, 3)
    return group


def ensure_objective_groups(template, *, repack=False):
    """Ensure every objective question belongs to an ObjectiveGroup.

    Returns ``True`` when the template dictionary was modified.
    """
    if not isinstance(template, dict) or template.get('external_sheet'):
        return False
    questions = template.get('questions')
    if not isinstance(questions, list):
        return False

    before = json.dumps({
        'objective_groups': template.get('objective_groups'),
        'questions': template.get('questions'),
    }, sort_keys=True, ensure_ascii=False)

    objective_questions = [q for q in questions if isinstance(q, dict) and q.get('type') != 'subjective']
    raw_groups = template.get('objective_groups')
    valid_groups = []
    seen_ids = set()
    if isinstance(raw_groups, list):
        for g in raw_groups:
            if not isinstance(g, dict):
                continue
            gid = str(g.get('id') or uuid4())
            if gid in seen_ids:
                continue
            seen_ids.add(gid)
            valid_groups.append({**g, 'id': gid})

    if not objective_questions and not valid_groups:
        if 'objective_groups' not in template:
            template['objective_groups'] = []
            return True
        return False

    group_by_id = {g['id']: g for g in valid_groups}
    ungrouped = [q for q in objective_questions if not q.get('choice_group') or q['choice_group'] not in group_by_id]

    is_locked_card = template.get('status') in ('published', 'superseded')
    if ungrouped:
        if valid_groups:
            fallback = valid_groups[0]
            for q in ungrouped:
                q['choice_group'] = fallback['id']
        else:
            # Cluster ungrouped choices by (page, panel), splitting only across vertical obstacles.
            obstacles = [
                r for q in questions if isinstance(q, dict) and q.get('type') == 'subjective' for r in q.get('regions', [])
                if isinstance(r, dict)
            ] + [r for r in template.get('print_notes', []) if isinstance(r, dict) and r.get('overlay') is False] + [r for r in template.get('forbidden_regions', []) if isinstance(r, dict)]

            def sort_key(q):
                r = (q.get('regions') or [{}])[0]
                page = int(r.get('page', 1) or 1)
                bounds = column_bounds(template, page, x=r.get('x', 12))
                return (page, bounds['panel'], float(r.get('y', bounds['top']) or bounds['top']), question_sort_key(q.get('number', 0)))

            ordered = sorted(ungrouped, key=sort_key)
            clusters = []
            for q in ordered:
                r = (q.get('regions') or [None])[0]
                page = int((r or {}).get('page', 1) or 1)
                bounds = column_bounds(template, page, x=(r or {}).get('x', 12))
                qy = float((r or {}).get('y', bounds['top']) or bounds['top'])
                qbot = qy + float((r or {}).get('height', CHOICE_ROW_HEIGHT) or CHOICE_ROW_HEIGHT)
                if not clusters or clusters[-1]['page'] != page or clusters[-1]['panel'] != bounds['panel']:
                    clusters.append({'page': page, 'panel': bounds['panel'], 'bounds': bounds, 'min_y': qy, 'max_y': qbot, 'items': [q]})
                    continue
                cur = clusters[-1]
                new_top = min(cur['min_y'], qy)
                new_bot = max(cur['max_y'], qbot)
                blocked = any(
                    int(obs.get('page', 0) or 0) == page
                    and obs.get('x', 0) < bounds['right'] and obs.get('x', 0) + obs.get('width', 0) > bounds['left']
                    and obs.get('y', 0) < new_bot and obs.get('y', 0) + obs.get('height', 0) > new_top
                    for obs in obstacles
                )
                if blocked:
                    clusters.append({'page': page, 'panel': bounds['panel'], 'bounds': bounds, 'min_y': qy, 'max_y': qbot, 'items': [q]})
                else:
                    cur['min_y'] = new_top
                    cur['max_y'] = new_bot
                    cur['items'].append(q)

            for cluster in clusters:
                items = cluster['items']
                base_gid = f"group-{items[0]['id']}" if items and items[0].get('id') else str(uuid4())
                gid = f"{base_gid}-{len(valid_groups) + 1}" if base_gid in seen_ids else base_gid
                seen_ids.add(gid)
                preserve_legacy = is_locked_card or any(
                    q.get('choice_style') in ('bracket', None) and template.get('layout_version', 2) < 3 for q in items
                )
                grp = {
                    'id': gid,
                    'page': cluster['page'],
                    'panel': cluster['panel'],
                    'x': cluster['bounds']['left'],
                    'y': round(max(cluster['bounds']['top'], cluster['min_y']), 3),
                    'width': cluster['bounds']['width'],
                    'height': round(max(12.0, cluster['max_y'] - cluster['min_y'] + 2.0), 3),
                    'order': _detect_order(items),
                    'columns': 0,
                    **({'locked_regions': True} if preserve_legacy else {}),
                }
                for q in items:
                    q['choice_group'] = gid
                valid_groups.append(grp)
                group_by_id[gid] = grp

    template['objective_groups'] = valid_groups
    for grp in valid_groups:
        members = [q for q in objective_questions if q.get('choice_group') == grp['id']]
        if repack or not is_locked_card:
            layout_objective_group(template, grp, members)
        elif grp.get('locked_regions') or all(q.get('regions') for q in members):
            layout_objective_group(template, {**grp, 'locked_regions': True}, members)
            grp_bounds = column_bounds(template, grp['page'], x=grp.get('x', 12), panel=grp.get('panel'))
            grp['x'] = grp_bounds['left']
            grp['width'] = grp_bounds['width']

    after = json.dumps({
        'objective_groups': template.get('objective_groups'),
        'questions': template.get('questions'),
    }, sort_keys=True, ensure_ascii=False)
    return before != after


def migrate_objective_groups():
    """Backfill objective_groups across existing templates, teacher-templates, and library entries."""
    from .db import connect

    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        rows = db.execute(
            "SELECT id, kind, body FROM objects WHERE deleted=0 AND kind IN ('templates', 'teacher-templates', 'template-library')"
        ).fetchall()
        for row in rows:
            body = json.loads(row['body'])
            kind = row['kind']
            if kind == 'templates':
                changed = ensure_objective_groups(body, repack=(body.get('status') == 'draft'))
            elif kind in ('teacher-templates', 'template-library'):
                definition = body.get('definition')
                if not isinstance(definition, dict):
                    continue
                is_draft = kind == 'template-library' or body.get('status') in ('draft', 'rejected')
                changed = ensure_objective_groups(definition, repack=is_draft)
            else:
                changed = False
            if changed:
                db.execute('UPDATE objects SET body=? WHERE id=?', (json.dumps(body, ensure_ascii=False), row['id']))
