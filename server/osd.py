from __future__ import annotations

from scan_core import compatible_omr, omr, omr_v4, statistics_sheet
from scan_core.geometry import dimensions, manual_binding, panels
from . import sheet_style


def _sanitize_external_sheet(template: dict) -> dict | None:
    ext = compatible_omr.profile(template)
    if not isinstance(ext, dict):
        return None
    raw_pages = ext.get('pages') if isinstance(ext.get('pages'), dict) else {}
    clean_pages: dict[str, dict] = {}
    for p_key, p_val in raw_pages.items():
        if not isinstance(p_val, dict):
            continue
        anchors = []
        for a in (p_val.get('anchors') or []):
            if isinstance(a, dict) and all(k in a for k in ('x', 'y', 'width', 'height')):
                anchors.append({
                    'x': round(float(a['x']), 2),
                    'y': round(float(a['y']), 2),
                    'width': round(float(a['width']), 2),
                    'height': round(float(a['height']), 2),
                })
        page_entry: dict = {'anchors': anchors}
        if isinstance(p_val.get('candidate'), list):
            page_entry['candidate'] = p_val['candidate']
        if isinstance(p_val.get('absent'), dict):
            page_entry['absent'] = p_val['absent']
        if isinstance(p_val.get('redact_regions'), list):
            page_entry['redact_regions'] = p_val['redact_regions']
        if isinstance(p_val.get('positioning_markers'), list):
            page_entry['positioning_markers'] = p_val['positioning_markers']
        clean_pages[str(p_key)] = page_entry
    result: dict = {
        'version': ext.get('version', 1),
        'mode': ext.get('mode'),
        'fiducial_mode': omr_v4.resolve_fiducial_mode(template),
        'pages': clean_pages,
    }
    if isinstance(ext.get('positioning_markers'), list):
        result['positioning_markers'] = ext['positioning_markers']
    return result


def _gray_strip_geometry(template: dict, width_mm: float, height_mm: float, fid_mode: str) -> list[dict]:
    is_ext = bool(compatible_omr.profile(template))
    is_v4 = omr_v4.is_v4(template)
    if is_ext:
        if fid_mode != 'v4':
            return []
        y_mm = round(height_mm - 4.6 - 1.5, 2)
        return [
            {'x_mm': round(width_mm - 44.0 + i * 5.0, 2), 'y_mm': y_mm, 'width_mm': 4.0, 'height_mm': 1.5, 'index': i}
            for i in range(5)
        ]
    if manual_binding(template):
        gray_y = 4.6 if is_v4 else (height_mm - 7.5)
        y_mm = round(height_mm - gray_y - 1.5, 2)
        return [
            {'x_mm': round(width_mm - 44.0 + i * 5.0, 2), 'y_mm': y_mm, 'width_mm': 4.0, 'height_mm': 1.5, 'index': i}
            for i in range(5)
        ]
    if any(q.get('choice_style') in ('bracket', 'compact') for q in (template.get('questions') or []) if isinstance(q, dict)):
        return [
            {'x_mm': round(62.0 + i * 8.0, 2), 'y_mm': round(height_mm - 29.0 - 5.0, 2), 'width_mm': 6.0, 'height_mm': 5.0, 'index': i}
            for i in range(5)
        ]
    return []


def _candidate_grid_geometry(template: dict) -> dict | None:
    if compatible_omr.profile(template) or not statistics_sheet.uses_candidate_number(template):
        return None
    count = int(template.get('candidate_length', 9) or 0)
    if count <= 0:
        return None
    styled = sheet_style.enabled(template)
    standard_notices = template.get('notice_template') == 'standard-v1' and int(template.get('layout_version', 2) or 2) >= 3
    if styled:
        header = sheet_style.header_geometry(template)
        top_mm = float(header['top'])
        bottom_mm = float(header['bottom'])
        title_bottom_mm = 43.0
        write_bottom_mm = 52.0
    elif standard_notices or template.get('statistics_layout') == 1:
        top_mm, bottom_mm, title_bottom_mm, write_bottom_mm = 35.0, 94.0, 43.0, 52.0
    else:
        top_mm, bottom_mm, title_bottom_mm, write_bottom_mm = 41.0, 94.0, 47.0, 53.0
    return {
        'left_mm': 15.0,
        'top_mm': top_mm,
        'right_mm': round(15.0 + count * 6.0, 2),
        'bottom_mm': bottom_mm,
        'title_bottom_mm': title_bottom_mm,
        'write_bottom_mm': write_bottom_mm,
        'cols': count,
        'digit_x0_mm': 18.0,
        'digit_dx_mm': 6.0,
        'digit_y0_mm': 57.0,
        'digit_dy_mm': 3.5,
    }


def _absent_box_geometry(template: dict) -> dict | None:
    if not statistics_sheet.uses_absence_mark(template):
        return None
    ext = compatible_omr.profile(template)
    if ext:
        p1 = (ext.get('pages') or {}).get('1') if isinstance(ext.get('pages'), dict) else None
        box = p1.get('absent') if isinstance(p1, dict) else None
        if isinstance(box, dict) and all(k in box for k in ('x', 'y', 'width', 'height')):
            return {
                'x_mm': round(float(box['x']) + float(box['width']) / 2.0, 2),
                'y_mm': round(float(box['y']) + float(box['height']) / 2.0, 2),
                'width_mm': round(float(box['width']), 2),
                'height_mm': round(float(box['height']), 2),
            }
        return None
    if int(template.get('layout_version', 1) or 1) < 2:
        return None
    ax, ay = omr.absent_position(template)
    return {'x_mm': round(float(ax), 2), 'y_mm': round(float(ay), 2), 'width_mm': 4.0, 'height_mm': 3.0}


def _question_bubbles(question: dict) -> list[dict]:
    if question.get('type') == 'subjective':
        return []
    regions = question.get('regions') or []
    ext_opts = question.get('external_options')
    if isinstance(ext_opts, list) and ext_opts:
        page_num = int(regions[0].get('page', 1)) if regions and isinstance(regions[0], dict) else 1
        out = []
        for idx, cell in enumerate(ext_opts):
            if not isinstance(cell, dict) or not all(k in cell for k in ('x', 'y', 'width', 'height')):
                continue
            hw = float(cell['width']) / 2.0
            hh = float(cell['height']) / 2.0
            out.append({
                'page': page_num,
                'label': chr(65 + idx),
                'x_mm': round(float(cell['x']) + hw, 2),
                'y_mm': round(float(cell['y']) + hh, 2),
                'half_w_mm': round(hw, 2),
                'half_h_mm': round(hh, 2),
            })
        return out
    style = question.get('choice_style')
    half_w = 2.6 if style == 'bracket' else 1.5 if style == 'compact' else 1.1
    half_h = 0.85 if style in ('compact', 'bracket') else 0.75
    out = []
    for region in regions:
        if not isinstance(region, dict):
            continue
        page_num = int(region.get('page', 1))
        for label, bx, by in omr.bubbles(question, region):
            out.append({
                'page': page_num,
                'label': label,
                'x_mm': round(float(bx), 2),
                'y_mm': round(float(by), 2),
                'half_w_mm': half_w,
                'half_h_mm': half_h,
            })
    return out


def _clean_scoring_points(question: dict) -> list[dict] | None:
    raw = question.get('scoring_points')
    if not isinstance(raw, list) or not raw:
        return None
    out = []
    for sp in raw:
        if isinstance(sp, dict) and sp.get('id') is not None:
            out.append({
                'id': sp['id'],
                'label': sp.get('label', ''),
                'max_points': sp.get('max_points'),
            })
    return out or None


def build_osd_geometry(template: dict | None) -> dict | None:
    if not isinstance(template, dict):
        return None
    w_mm, h_mm = dimensions(template)
    layout_version = int(template.get('layout_version', 2) or 2)
    fid_mode = omr_v4.resolve_fiducial_mode(template)
    positioning_markers = (
        omr_v4.simple_5pt_markers_mm(template, 1)
        if fid_mode == 'simple_5pt'
        else (template.get('positioning_markers') if isinstance(template.get('positioning_markers'), list) else None)
    )

    if fid_mode == 'v4' and (omr_v4.is_v4(template) or compatible_omr.profile(template)):
        fids = [
            {
                'id': fid_id,
                'x_mm': round(float(fx), 2),
                'y_mm': round(float(fy), 2),
                'role': 'corner' if (fx in (7.0, w_mm - 7.0) and fy in (7.0, h_mm - 5.5)) else 'side',
            }
            for fid_id, fx, fy in omr_v4.fiducials_mm(template)
        ]
        top_code_slots = [
            {'x_mm': round(float(sx), 2), 'y_mm': round(float(sy), 2), 'role': role}
            for sx, sy, role in omr_v4.top_timing_track_mm(template)
        ]
        bottom_code_slots = [
            {'x_mm': round(float(bx), 2), 'y_mm': round(float(by), 2), 'bit': bit_idx}
            for bx, by, bit_idx in omr_v4.bottom_code_bar_mm(template)
        ]
    elif fid_mode == 'simple_5pt':
        fids = [
            {'id': m['id'], 'x_mm': m['x_mm'], 'y_mm': m['y_mm'], 'role': m['role']}
            for m in (positioning_markers or omr_v4.simple_5pt_markers_mm(template, 1))
        ]
        top_code_slots = []
        bottom_code_slots = []
    else:
        fids = []
        top_code_slots = []
        bottom_code_slots = []

    questions_out = []
    for q in (template.get('questions') or []):
        if not isinstance(q, dict) or not q.get('id'):
            continue
        q_item = {
            'id': q['id'],
            'number': q.get('number'),
            'type': q.get('type'),
            'points': q.get('points'),
            'options': int(q.get('options', 4) or 4),
            'choice_style': q.get('choice_style'),
            'regions': q.get('regions') or [],
            'bubbles': _question_bubbles(q),
        }
        sp = _clean_scoring_points(q)
        if sp is not None:
            q_item['scoring_points'] = sp
        if isinstance(q.get('external_options'), list):
            q_item['external_options'] = q['external_options']
        questions_out.append(q_item)

    result = {
        'paper': template.get('paper', 'A4'),
        'sides': int(template.get('sides') or 1),
        'layout_version': layout_version,
        'fiducial_mode': fid_mode,
        'positioning_markers': positioning_markers,
        'sheet_columns': int(template.get('sheet_columns') or panels(template)),
        'candidate_length': int(template.get('candidate_length', 9) or 0),
        'candidate_enabled': template.get('candidate_enabled', True) is not False,
        'notice_template': template.get('notice_template'),
        'notice_layout': template.get('notice_layout'),
        'statistics_sheet': bool(template.get('statistics_sheet')),
        'statistics_mode': bool(template.get('statistics_mode')),
        'width_mm': float(w_mm),
        'height_mm': float(h_mm),
        'fiducials': fids,
        'top_code_slots': top_code_slots,
        'bottom_code_slots': bottom_code_slots,
        'gray_strip': _gray_strip_geometry(template, float(w_mm), float(h_mm), fid_mode),
        'candidate_grid': _candidate_grid_geometry(template),
        'absent_box': _absent_box_geometry(template),
        'questions': questions_out,
    }
    ext_clean = _sanitize_external_sheet(template)
    if ext_clean is not None:
        result['external_sheet'] = ext_clean
    return result


_ANON_RECOGNITION_OSD_ALLOWLIST = frozenset((
    'version',
    'positioning_mode',
    'paper',
    'sides',
    'expected_side',
    'detected_side',
    'detected_page',
    'side_verified',
    'rotated_180',
    'skew_deg',
    'fiducials_detected',
    'fiducials_total',
    'fiducials',
    'code_bar',
    'gray_strip_osd',
    'objective_osd',
    'anchors_osd',
))


def sanitize_anonymous_recognition_osd(osd: dict | None) -> dict | None:
    """Return a strict allowlisted copy of recognition_osd safe for anonymous marking."""
    if not isinstance(osd, dict):
        return None
    cleaned: dict = {}
    for key in _ANON_RECOGNITION_OSD_ALLOWLIST:
        if key in osd:
            cleaned[key] = osd[key]
    return cleaned


def sanitize_anonymous_osd_geometry(geometry: dict | None) -> dict | None:
    """Strip candidate/absent header geometry from osd_geometry for anonymous marking."""
    if not isinstance(geometry, dict):
        return None
    cleaned = {k: v for k, v in geometry.items() if k not in ('candidate_grid', 'absent_box')}
    cleaned['candidate_enabled'] = False
    ext = cleaned.get('external_sheet')
    if isinstance(ext, dict):
        safe_pages = {}
        for pkey, pval in (ext.get('pages') or {}).items():
            if not isinstance(pval, dict):
                continue
            safe_pages[pkey] = {
                pk: pv for pk, pv in pval.items() if pk not in ('candidate', 'absent')
            }
        cleaned['external_sheet'] = {**ext, 'pages': safe_pages}
    return cleaned
