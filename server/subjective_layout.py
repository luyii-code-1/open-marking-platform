"""Measure and place whole subjective prompts in printable millimetres."""
from copy import deepcopy
import math
from reportlab.lib.units import mm
from . import sheet_style
from .omr import dimensions,panels,manual_binding
from .question_numbers import question_number_str, question_sort_key
from .richtext import layout
from .template_errors import TemplateValidationError


import re

_EMPTY_INLINE_TAG_RE = r'(?:</?(?:span|font|b|strong|i|em|u|s|strike|del|sub|sup)\b(?![^>]*\bdata-(?:answer-line|inline-gap|enclosed-text)\b)[^>]*>)'
_EMPTY_INNER_RE = r'(?:[ \t\r\n\f\v\xa0]|&nbsp;|<br\s*/?>|' + _EMPTY_INLINE_TAG_RE + r')*'
_LEADING_EMPTY_BLOCK_RE = re.compile(
    r'^[ \t\r\n\f\v\xa0]*(?:<(?:p|div)\b[^>]*>' + _EMPTY_INNER_RE + r'</(?:p|div)>|<br\s*/?>)',
    re.I,
)
_TRAILING_EMPTY_BLOCK_RE = re.compile(
    r'(?:<(?:p|div)\b[^>]*>' + _EMPTY_INNER_RE + r'</(?:p|div)>|<br\s*/?>)[ \t\r\n\f\v\xa0]*$',
    re.I,
)
_CLOSE_BLOCK_RE = re.compile(r'</(?:p|div)>', re.I)
_WS_CHARS = frozenset(' \t\r\n\f\v\xa0')


def _strip_trailing_br_before_close(html: str) -> str:
    """Linear-time removal of trailing <br> tags immediately before </p> or </div>."""
    out: list[str] = []
    pos = 0
    for match in _CLOSE_BLOCK_RE.finditer(html):
        chunk = html[pos:match.start()]
        end = len(chunk)
        while end > 0:
            ws_end = end
            while ws_end > 0 and chunk[ws_end - 1] in _WS_CHARS:
                ws_end -= 1
            if ws_end == 0 or chunk[ws_end - 1] != '>':
                break
            lt = chunk.rfind('<', 0, ws_end)
            if lt < 0:
                break
            tag_inner = chunk[lt + 1:ws_end - 1].strip()
            if tag_inner.endswith('/'):
                tag_inner = tag_inner[:-1].strip()
            if tag_inner.lower() != 'br':
                break
            end = lt
        out.append(chunk[:end])
        out.append(match.group(0))
        pos = match.end()
    out.append(html[pos:])
    return ''.join(out)


def is_overlay_note(note):
    return isinstance(note, dict) and note.get('overlay', True) is not False


def trim_note_html(html):
    clean = str(html or '').strip()
    if not clean:
        return ''
    # Strip browser-inserted trailing <br> right before </p> or </div> so validation matches visual rendering.
    clean = _strip_trailing_br_before_close(clean)
    while True:
        m = _LEADING_EMPTY_BLOCK_RE.match(clean)
        if not m or m.end() == 0:
            break
        clean = clean[m.end():]
    while True:
        m = _TRAILING_EMPTY_BLOCK_RE.search(clean)
        if not m or m.start() >= len(clean):
            break
        clean = clean[:m.start()]
    return clean.strip()


AUTO_FORBIDDEN_MIN_GAP_MM = 34.0  # > 4 lines at 8.5mm/line
LINE_BOTTOM_PAD_MM = 1.2

REGION_CONFIG_KEYS = (
    'style',
    'line_fill',
    'line_spacing',
    'lines',
    'cell_size',
    'content_html',
    'note',
    'show_number',
    'image_asset_id',
    'image_height',
    'image_box',
)


def _attrs_to_str(attrs):
    parts = []
    for k, v in (attrs or {}).items():
        if v is None:
            parts.append(k)
        else:
            esc = str(v).replace('&', '&amp;').replace('"', '&quot;')
            parts.append(f'{k}="{esc}"')
    return (' ' + ' '.join(parts)) if parts else ''


def _serialize_node(node):
    if isinstance(node, str):
        return node.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')
    tag, attrs, children = node
    void_tags = {'br', 'hr', 'img', 'meta', 'input', 'link'}
    attr_s = _attrs_to_str(attrs)
    if tag in void_tags:
        return f'<{tag}{attr_s}/>'
    inner = ''.join(_serialize_node(c) for c in children)
    return f'<{tag}{attr_s}>{inner}</{tag}>'


def _node_has_visible_content(node):
    if isinstance(node, str):
        return bool(node.replace('\xa0', '').strip())
    tag, attrs, children = node
    if tag in ('hr', 'img', 'table'):
        return True
    if tag == 'span' and any(k in (attrs or {}) for k in ('data-answer-line', 'data-enclosed-text', 'data-inline-gap')):
        return True
    if tag == 'br':
        return False
    return any(_node_has_visible_content(c) for c in children)


def split_rich_html_blocks(html):
    """Split rich HTML into atomic top-level block strings (splitting <p>/<div> on top-level <br>)."""
    clean = trim_note_html(html)
    if not clean:
        return []
    from .richtext import Parser
    parser = Parser()
    parser.feed(clean)
    parser.close()
    raw_blocks = []
    inline_buf = []

    def _flush_inline():
        nonlocal inline_buf
        if not inline_buf:
            return
        if any(_node_has_visible_content(n) for n in inline_buf):
            raw_blocks.append('<p>' + ''.join(_serialize_node(n) for n in inline_buf) + '</p>')
        inline_buf = []

    block_tags = {'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'table', 'blockquote', 'pre', 'hr'}
    for child in parser.root[2]:
        if isinstance(child, str) or child[0] not in block_tags:
            if isinstance(child, list) and child[0] == 'br':
                _flush_inline()
            else:
                inline_buf.append(child)
            continue
        _flush_inline()
        tag, attrs, sub = child
        if tag in ('p', 'div') and any(isinstance(sc, list) and sc[0] == 'br' for sc in sub):
            chunk = []
            for sc in sub:
                if isinstance(sc, list) and sc[0] == 'br':
                    if chunk:
                        inner_s = ''.join(_serialize_node(c) for c in chunk)
                        if any(_node_has_visible_content(c) for c in chunk):
                            raw_blocks.append(f'<{tag}{_attrs_to_str(attrs)}>{inner_s}</{tag}>')
                        chunk = []
                else:
                    chunk.append(sc)
            if chunk and any(_node_has_visible_content(c) for c in chunk):
                inner_s = ''.join(_serialize_node(c) for c in chunk)
                raw_blocks.append(f'<{tag}{_attrs_to_str(attrs)}>{inner_s}</{tag}>')
        else:
            raw_blocks.append(_serialize_node(child))
    _flush_inline()
    return [b for b in raw_blocks if b and b.strip()]


def distribute_auto_split_html(question, q_regions, template, *, background_id=None, strict=True):
    """Distribute multi-block rich HTML across auto_split regions when not pre-split."""
    if (
        not isinstance(question, dict)
        or question.get('type') != 'subjective'
        or question.get('parts')
        or not isinstance(q_regions, list)
        or len(q_regions) < 2
        or not any(isinstance(r, dict) and r.get('auto_split') for r in q_regions[1:])
        or any(isinstance(r, dict) and r.get('split_content') for r in q_regions)
    ):
        return None
    first = q_regions[0] if isinstance(q_regions[0], dict) else {}
    rcfg0 = resolve_region_config(question, first, 0, background_id=background_id)
    blocks = split_rich_html_blocks(rcfg0.get('content_html') or '')
    if len(blocks) < 2:
        return None

    from .objective_groups import subjective_header_height
    from .paper import _safe_text_layout_options, resolve_typography, text_layout_options

    typo = resolve_typography(template)
    inset_x = typo['subjective_padding_x']
    text_options = text_layout_options(template, 'subjective') if strict else _safe_text_layout_options(template, 'subjective')

    show_num0 = bool(rcfg0.get('show_number', True))
    num_label0 = str(question.get('print_label') or question.get('number') or '') if show_num0 else ''
    header_top0, note_extra0 = subjective_header_height(
        show_num0,
        num_label0,
        rcfg0.get('note') or '',
        float(first.get('width') or 186),
        typo['subjective_number_size'],
        typo['subjective_number_font'],
        typo['subjective_font'],
    )
    reserved_v0 = header_top0 + 2.5 + note_extra0
    r_img_box = rcfg0.get('image_box')
    r_img_id = rcfg0.get('image_asset_id')
    r_img_h = float(rcfg0.get('image_height') or 25)
    custom_box = r_img_box if isinstance(r_img_box, dict) else None
    img_h0 = 0.0 if (custom_box or not r_img_id) else min(max(0.0, float(first.get('height') or 0) - reserved_v0), r_img_h)

    def _measure(slice_blocks, width_mm):
        cand = ''.join(slice_blocks)
        try:
            return layout(cand, max(1.0, float(width_mm) - 2 * inset_x) * mm, 10000 * mm, **text_options, allow_overflow=not strict) / mm
        except Exception:
            if strict:
                raise
            return 0.0

    # Fast check: if everything already fits in segment 0, no split distribution needed.
    avail0 = max(0.0, float(first.get('height') or 0) - reserved_v0 - img_h0)
    if _measure(blocks, float(first.get('width') or 186)) <= avail0 + 0.01:
        return None

    distributed = [''] * len(q_regions)
    pos = 0
    for idx, reg in enumerate(q_regions):
        if pos >= len(blocks):
            break
        if idx == len(q_regions) - 1:
            distributed[idx] = ''.join(blocks[pos:])
            pos = len(blocks)
            break
        rw = float(reg.get('width') or 186)
        rh = float(reg.get('height') or 0)
        avail = avail0 if idx == 0 else max(0.0, rh - 4.5)
        rem = blocks[pos:]
        lo, hi, best_k = 1, len(rem), 0
        while lo <= hi:
            mid = (lo + hi) // 2
            if _measure(rem[:mid], rw) <= avail + 0.01:
                best_k = mid
                lo = mid + 1
            else:
                hi = mid - 1
        if best_k > 0:
            distributed[idx] = ''.join(rem[:best_k])
            pos += best_k
    return distributed


def resolve_region_config(question, region, region_index, *, background_id=None):
    """Resolve independent styling, prompt content, and media for one subjective region."""
    q = question if isinstance(question, dict) else {}
    r = region if isinstance(region, dict) else {}
    regions = q.get('regions') or []
    is_auto_cont = (
        q.get('type', 'subjective') == 'subjective'
        and region_index > 0
        and bool(r.get('auto_split'))
    )
    if is_auto_cont:
        first = regions[0] if regions and isinstance(regions[0], dict) else {}
        first_has_style = 'style' in first and first.get('style') is not None
        style = first['style'] if first_has_style else q.get('style', 'none' if background_id else 'line')
        if 'line_fill' in first and first.get('line_fill') is not None:
            line_fill = bool(first['line_fill'])
        elif first_has_style:
            line_fill = style == 'line'
        else:
            line_fill = q.get('line_fill') is True
        line_spacing = (
            first['line_spacing']
            if 'line_spacing' in first and first.get('line_spacing') is not None
            else (8.5 if first_has_style else q.get('line_spacing', 8.5))
        )
        if 'lines' in r and r.get('lines') is not None:
            lines = r['lines']
        else:
            lines = (
                first['lines']
                if 'lines' in first and first.get('lines') is not None
                else (5 if first_has_style else q.get('lines', 5))
            )
        cell_size = (
            first['cell_size']
            if 'cell_size' in first and first.get('cell_size') is not None
            else (8 if first_has_style else q.get('cell_size', 8))
        )
        cont_html = str(r.get('content_html') or '') if (r.get('split_content') or r.get('content_html')) else ''
        return {
            'is_auto_cont': True,
            'style': style,
            'line_fill': line_fill,
            'line_spacing': line_spacing,
            'lines': lines,
            'cell_size': cell_size,
            'show_number': False,
            'note': '',
            'content_html': cont_html,
            'image_asset_id': None,
            'image_height': 0,
            'image_box': None,
        }

    has_own_style = 'style' in r and r.get('style') is not None
    style = r['style'] if has_own_style else q.get('style', 'none' if background_id else 'line')
    if 'line_fill' in r and r.get('line_fill') is not None:
        line_fill = bool(r['line_fill'])
    elif has_own_style:
        line_fill = style == 'line'
    else:
        line_fill = q.get('line_fill') is True
    line_spacing = (
        r['line_spacing']
        if 'line_spacing' in r and r.get('line_spacing') is not None
        else (8.5 if has_own_style else q.get('line_spacing', 8.5))
    )
    lines = (
        r['lines']
        if 'lines' in r and r.get('lines') is not None
        else (5 if has_own_style else q.get('lines', 5))
    )
    cell_size = (
        r['cell_size']
        if 'cell_size' in r and r.get('cell_size') is not None
        else (8 if has_own_style else q.get('cell_size', 8))
    )
    has_own_region_config = any(
        k in r and r.get(k) is not None
        for k in ('style', 'line_fill', 'line_spacing', 'cell_size', 'note', 'content_html', 'image_asset_id')
    )
    show_number = (
        bool(r['show_number'])
        if 'show_number' in r and r.get('show_number') is not None
        else (False if (region_index > 0 and has_own_region_config) else q.get('show_number', True))
    )
    note = (
        str(r['note'])
        if 'note' in r and r.get('note') is not None
        else ('' if region_index > 0 else str(q.get('note') or ''))
    )
    content_html = (
        str(r['content_html'])
        if 'content_html' in r and r.get('content_html') is not None
        else ('' if region_index > 0 else str(q.get('content_html') or ''))
    )
    if 'image_asset_id' in r:
        image_asset_id = r.get('image_asset_id') or None
    else:
        image_asset_id = None if region_index > 0 else (q.get('image_asset_id') or None)
    if 'image_height' in r and r.get('image_height') is not None:
        image_height = r['image_height']
    else:
        image_height = 25 if region_index > 0 else q.get('image_height', 25)
    if 'image_box' in r:
        image_box = r.get('image_box')
    else:
        image_box = None if region_index > 0 else q.get('image_box')
    return {
        'is_auto_cont': False,
        'style': style,
        'line_fill': line_fill,
        'line_spacing': line_spacing,
        'lines': lines,
        'cell_size': cell_size,
        'show_number': show_number,
        'note': note,
        'content_html': content_html,
        'image_asset_id': image_asset_id,
        'image_height': image_height,
        'image_box': image_box,
    }


def _allocate_fixed_lines(total_lines: int, usable_heights: list[float], *, min_pitch: float = 7.2) -> list[int]:
    """Distribute fixed rule lines across auto-split segments proportionally to each segment's usable height."""
    n = len(usable_heights)
    if n == 0:
        return []
    if n == 1:
        return [int(total_lines)]
    clean_h = [max(0.0, float(h)) for h in usable_heights]
    total_h = sum(clean_h)
    if total_h <= 0.0:
        out = [0] * n
        out[-1] = int(total_lines)
        return out
    caps = [max(0, int(math.floor((h + 0.05) / min_pitch))) for h in clean_h]
    if sum(caps) >= total_lines:
        pos_h = sum(h for h, c in zip(clean_h, caps) if c > 0)
        if pos_h <= 0.0:
            out = [0] * n
            out[-1] = int(total_lines)
            return out
        ideals = [total_lines * (h / pos_h) if c > 0 else 0.0 for h, c in zip(clean_h, caps)]
        alloc = [min(c, int(math.floor(v))) for v, c in zip(ideals, caps)]
        rem = int(total_lines) - sum(alloc)
        while rem > 0:
            best = max(
                (i for i in range(n) if alloc[i] < caps[i]),
                key=lambda i: (ideals[i] - alloc[i], clean_h[i], i),
            )
            alloc[best] += 1
            rem -= 1
        return alloc
    ideals = [total_lines * (h / total_h) for h in clean_h]
    alloc = [int(math.floor(v)) for v in ideals]
    rem = int(total_lines) - sum(alloc)
    while rem > 0:
        best = max(range(n), key=lambda i: (ideals[i] - alloc[i], clean_h[i], i))
        alloc[best] += 1
        rem -= 1
    return alloc


def _segment_usable_line_height(prompt_for_req, template, slot_w: float, seg_h: float, seg_order: int, seg_html: str | None = None) -> float:
    """Measure height available for ruled lines inside one auto-split segment, matching paper.py."""
    from .objective_groups import subjective_header_height
    from .paper import resolve_typography, subjective_rich_top_pad_mm, text_layout_options
    typo = resolve_typography(template)
    inset_x = typo['subjective_padding_x']
    subj_opts = text_layout_options(template, 'subjective')
    raw_html = prompt_for_req.get('content_html', '') if seg_html is None else seg_html
    trimmed = trim_note_html(raw_html)
    text_h = 0.0
    top_pad = 0.0
    if trimmed:
        text_h = layout(trimmed, max(1.0, slot_w - 2 * inset_x) * mm, 10000 * mm, **subj_opts) / mm
        top_pad = subjective_rich_top_pad_mm(trimmed, subj_opts['font_size'], subj_opts['leading'])
    if seg_order == 0:
        show_num = prompt_for_req.get('show_number', True)
        num_label = str(prompt_for_req.get('print_label') or prompt_for_req.get('number') or '')
        header_top, note_extra = subjective_header_height(
            show_num,
            num_label,
            prompt_for_req.get('note', ''),
            slot_w,
            typo['subjective_number_size'],
            typo['subjective_number_font'],
            typo['subjective_font'],
        )
        has_img = bool(prompt_for_req.get('image_asset_id'))
        custom_bottom = _custom_image_bottom_mm(prompt_for_req) if has_img else None
        img_h = 0.0 if (not has_img or custom_bottom is not None) else max(0.0, float(prompt_for_req.get('image_height', 25) or 0))
        area_top = header_top + note_extra + top_pad + text_h
        body_bottom = seg_h - LINE_BOTTOM_PAD_MM - img_h
        return max(0.0, body_bottom - area_top)
    area_top = 2.0 + top_pad + text_h
    body_bottom = seg_h - LINE_BOTTOM_PAD_MM
    return max(0.0, body_bottom - area_top)


def _line_spacing_mm(question):
    raw = question.get('line_spacing', 8.5)
    if isinstance(raw, (int, float)) and not isinstance(raw, bool) and math.isfinite(raw):
        return max(5.0, min(20.0, float(raw)))
    return 8.5


def _custom_image_bottom_mm(question):
    box = question.get('image_box')
    if isinstance(box, dict) and all(isinstance(box.get(k), (int, float)) and math.isfinite(box[k]) for k in ('x', 'y', 'width', 'height')):
        return max(0.0, float(box['y']) + float(box['height']))
    return None


def required_height(question,width,template,*,for_validation=False,has_region=True):
    from .objective_groups import subjective_header_height
    from .paper import resolve_typography, subjective_rich_top_pad_mm, text_layout_options
    if width<=6:raise TemplateValidationError('主观题区域过窄')
    typo = resolve_typography(template)
    inset_x = typo['subjective_padding_x']
    show_number = question.get('show_number', True)
    number_label = str(question.get('print_label') or question.get('number') or '')
    header_top, note_extra = subjective_header_height(
        show_number,
        number_label,
        question.get('note', ''),
        width,
        typo['subjective_number_size'],
        typo['subjective_number_font'],
        typo['subjective_font'],
    )
    content_html = trim_note_html(question.get('content_html', ''))
    subj_opts = text_layout_options(template, 'subjective')
    text=layout(content_html,max(1.0,width-2*inset_x)*mm,10000*mm,**subj_opts)/mm if content_html else 0
    top_pad = 0.0 if for_validation else subjective_rich_top_pad_mm(content_html, subj_opts['font_size'], subj_opts['leading'])
    has_image = bool(question.get('image_asset_id'))
    custom_bottom = _custom_image_bottom_mm(question) if has_image else None
    image=0 if (not has_image or custom_bottom is not None) else question.get('image_height',25)
    if not isinstance(image,(int,float)) or not math.isfinite(image) or image<0:raise TemplateValidationError('插图高度无效')
    base_h = header_top + 2.5 + note_extra + top_pad + text + image
    if custom_bottom is not None:
        base_h = max(base_h, custom_bottom + 1.5)
    style=question.get('style','line')
    answer=0
    if style=='line':
        line_base_h = header_top + note_extra + top_pad + text + image
        if custom_bottom is not None:
            line_base_h = max(line_base_h, custom_bottom + LINE_BOTTOM_PAD_MM)
        spacing = _line_spacing_mm(question)
        if question.get('line_fill') is True:
            if for_validation or has_region:
                answer = spacing
            else:
                lines = question.get('lines', 5)
                if type(lines) is not int or not 1 <= lines <= 100:
                    lines = 5
                answer = lines * spacing
        else:
            lines=question.get('lines',5)
            if type(lines) is not int or not 0<=lines<=100:raise TemplateValidationError('横线行数应为1至100')
            if lines == 0:
                answer = 0
            else:
                answer=(lines-1)*min(7.2, spacing) if for_validation else lines*spacing
        return math.ceil((line_base_h+answer+LINE_BOTTOM_PAD_MM)*1000)/1000
    elif style=='grid':answer=question.get('cell_size',8)
    return math.ceil((base_h+answer)*1000)/1000


def content_min_height(question, width, template):
    """Minimum height of the first segment so rich prompt text and illustrations are never bisected."""
    from .objective_groups import subjective_header_height
    from .paper import resolve_typography, subjective_rich_top_pad_mm, text_layout_options
    typo = resolve_typography(template)
    inset_x = typo['subjective_padding_x']
    show_number = question.get('show_number', True)
    number_label = str(question.get('print_label') or question.get('number') or '')
    header_top, note_extra = subjective_header_height(
        show_number,
        number_label,
        question.get('note', ''),
        width,
        typo['subjective_number_size'],
        typo['subjective_number_font'],
        typo['subjective_font'],
    )
    content_html = trim_note_html(question.get('content_html', ''))
    subj_opts = text_layout_options(template, 'subjective')
    text = layout(content_html, max(1.0, width - 2 * inset_x) * mm, 10000 * mm, **subj_opts) / mm if content_html else 0
    top_pad = subjective_rich_top_pad_mm(content_html, subj_opts['font_size'], subj_opts['leading'])
    has_image = bool(question.get('image_asset_id'))
    custom_bottom = _custom_image_bottom_mm(question) if has_image else None
    image = 0 if (not has_image or custom_bottom is not None) else max(0.0, float(question.get('image_height', 25) or 0))
    is_line = question.get('style', 'line') == 'line'
    pad = LINE_BOTTOM_PAD_MM if is_line else 2.5
    base_h = header_top + (0.0 if is_line else 2.5) + note_extra + top_pad + text + image
    if custom_bottom is not None:
        base_h = max(base_h, custom_bottom + (LINE_BOTTOM_PAD_MM if is_line else 1.5))
    min_answer = _line_spacing_mm(question) if is_line else (float(question.get('cell_size', 8) or 8) if question.get('style') == 'grid' else 6.0)
    return max(18.0, math.ceil((base_h + min_answer + (pad if is_line else 0.0)) * 1000) / 1000)


def compute_auto_forbidden_regions(template):
    """Generate auto forbidden regions in column gaps taller than 4 lines (> 34mm)."""
    width, _ = dimensions(template)
    count = panels(template)
    sides = int(template.get('sides') or 1)
    panel_width = (width - 24 - (count - 1) * 8) / count
    slots = [
        {
            'page': page,
            'x': math.ceil((12 + column * (panel_width + 8) - 1e-8) * 1000) / 1000,
            'top': sheet_style.body_top(template, page, column),
            'width': math.floor((panel_width + 1e-8) * 10) / 10,
            'bottom': sheet_style.BODY_BOTTOM,
        }
        for page in range(1, sides + 1)
        for column in range(count)
    ]
    questions = template.get('questions') or []
    fixed = (
        [r for q in questions for r in (q.get('regions') or []) if isinstance(r, dict)]
        + [g for g in (template.get('objective_groups') or []) if isinstance(g, dict)]
        + [n for n in (template.get('print_notes') or []) if isinstance(n, dict) and not is_overlay_note(n)]
        + [r for r in (template.get('forbidden_regions') or []) if isinstance(r, dict) and not r.get('auto')]
    )
    auto_regions = []
    for slot in slots:
        s_left, s_right, s_top, s_bot = slot['x'], slot['x'] + slot['width'], slot['top'], slot['bottom']
        spans = []
        for item in fixed:
            if int(item.get('page', 0) or 0) != slot['page']:
                continue
            ix = float(item.get('x', 0) or 0)
            iw = float(item.get('width', 0) or 0)
            iy = float(item.get('y', 0) or 0)
            ih = float(item.get('height', 0) or 0)
            if iw <= 0 or ih <= 0 or ix >= s_right - 0.05 or ix + iw <= s_left + 0.05:
                continue
            y0 = max(s_top, iy)
            y1 = min(s_bot, iy + ih)
            if y1 > y0:
                spans.append((y0, y1))
        spans.sort()
        merged = []
        for y0, y1 in spans:
            if merged and y0 <= merged[-1][1] + 0.5:
                merged[-1] = (merged[-1][0], max(merged[-1][1], y1))
            else:
                merged.append((y0, y1))
        cursor = s_top
        gaps = []
        for y0, y1 in merged:
            if y0 > cursor:
                gaps.append((cursor, y0))
            cursor = max(cursor, y1)
        if s_bot > cursor:
            gaps.append((cursor, s_bot))
        for g0, g1 in gaps:
            if g1 - g0 > AUTO_FORBIDDEN_MIN_GAP_MM:
                pad_top = 1.0 if g0 <= s_top + 0.05 else 1.5
                pad_bot = 1.0 if g1 >= s_bot - 0.05 else 1.5
                fy = round(g0 + pad_top, 3)
                fh = round(g1 - pad_bot - fy, 3)
                if fh >= 8.0 and slot['width'] >= 10.0:
                    auto_regions.append({
                        'page': slot['page'],
                        'x': slot['x'],
                        'y': fy,
                        'width': slot['width'],
                        'height': fh,
                        'auto': True,
                    })
    return auto_regions


def note_required_height(note, width, template):
    from .paper import text_layout_options
    raw = note.get('html', '') if isinstance(note, dict) else ''
    html = trim_note_html(raw)
    if not html:
        return 5.5
    measured = layout(html, max(6.0, float(width)) * mm, 10000 * mm, **text_layout_options(template, 'note')) / mm
    return round(max(5.5, measured + 0.3), 3)


def reflow(template, *, strict=True):
    from .objective_groups import column_bounds, ensure_objective_groups
    value=deepcopy(template)
    if strict and value.get('status') in ('published','superseded'):raise ValueError('请先新建分支切换为草稿后再调整题区')
    if value.get('paper') not in ('A3','A4') or value.get('sides') not in (1,2):raise ValueError('纸型或面数无效')
    if strict:
        ensure_objective_groups(value, repack=False)
    else:
        ensure_objective_groups(value, repack=(value.get('status', 'draft') == 'draft'))
    width,_=dimensions(value);count=panels(value)
    if type(count) is not int or count not in ((2,3) if value['paper']=='A3' else (1,)):raise ValueError('分栏数量无效')
    panel_width=(width-24-(count-1)*8)/count
    slots=[{'page':page,'x':math.ceil((12+column*(panel_width+8)-1e-8)*1000)/1000,
            'top':sheet_style.body_top(value,page,column),
            'width':math.floor((panel_width+1e-8)*10)/10,'bottom':sheet_style.BODY_BOTTOM}
           for page in range(1,value['sides']+1) for column in range(count)]
    def slot_for(region):
        column=max(0,min(count-1,int((region.get('anchor_x',region.get('x',12))-12+.01)/(panel_width+8))))
        return (int(region.get('anchor_page',region.get('page',1)))-1)*count+column
    if not strict and value.get('print_notes'):
        for note in value['print_notes']:
            bounds = column_bounds(value, int(note.get('page', 1) or 1), x=note.get('x', 12))
            note['x'] = bounds['left']
            note['width'] = bounds['width']
            note['height'] = note_required_height(note, bounds['width'], value)
            if is_overlay_note(note):
                note['y'] = round(max(0.0, min(max(0.0, 297.0 - note['height']), float(note.get('y', 0) or 0))), 3)
            else:
                note['y'] = round(max(bounds['top'], float(note.get('y', bounds['top']) or bounds['top'])), 3)
    questions=value.get('questions',[])
    movable=[q for q in questions if q['type']=='subjective' and not q.get('print_parts')]
    group_obstacles=[
        {'page':g['page'],'x':g['x'],'y':g['y'],'width':g['width'],'height':g['height']}
        for g in value.get('objective_groups',[]) if isinstance(g,dict)
    ]
    manual_forbidden = [r for r in (value.get('forbidden_regions') or []) if isinstance(r, dict) and not r.get('auto')]
    obstacles=group_obstacles+[r for q in questions if q['type']!='subjective' or q.get('print_parts') for r in q.get('regions',[])]+[n for n in value.get('print_notes',[]) if not is_overlay_note(n)]+manual_forbidden
    auto_split_enabled = value.get('auto_split_across_pages') is not False
    blocks=[]
    for question in movable:
        parts=question.get('parts') or [question]
        for part in parts:
            regions=[r for r in question.get('regions',[]) if not question.get('parts') or question_number_str(r.get('part_number'))==question_number_str(part['number'])]
            can_merge_auto_split = (
                auto_split_enabled
                and not question.get('parts')
                and len(regions) > 1
                and all(bool(r.get('auto_split')) for r in regions)
            )
            if can_merge_auto_split:
                first = deepcopy(regions[0])
                has_split_content = any(r.get('split_content') for r in regions)
                if has_split_content:
                    joined_html = ''.join(str(r.get('content_html') or '') for r in regions if r.get('content_html'))
                    q_html_trimmed = trim_note_html(question.get('content_html') or '')
                    source_is_region = (
                        first.get('split_content_source') == 'region'
                        or (
                            bool(joined_html)
                            and bool(q_html_trimmed)
                            and trim_note_html(joined_html) != q_html_trimmed
                        )
                    )
                    if source_is_region:
                        first['content_html'] = joined_html
                    else:
                        if joined_html and not q_html_trimmed:
                            question['content_html'] = joined_html
                        first.pop('content_html', None)
                has_split_lines = (
                    first.get('split_total_lines') is not None
                    or any(r.get('split_content_only') for r in regions)
                    or (len(regions) > 1 and all('lines' in r and r.get('lines') is not None for r in regions))
                )
                if has_split_lines:
                    restored_lines = first.get('split_total_lines')
                    if restored_lines is None:
                        if has_split_content and first.get('lines') == 0 and question.get('lines') is not None:
                            restored_lines = question.get('lines')
                        elif all(isinstance(r.get('lines'), int) for r in regions):
                            restored_lines = sum(int(r.get('lines') or 0) for r in regions)
                    if isinstance(restored_lines, int) and restored_lines > 0:
                        if first.get('split_lines_source') == 'region':
                            first['lines'] = restored_lines
                        elif question.get('lines') is not None:
                            first.pop('lines', None)
                        else:
                            first['lines'] = restored_lines
                elif has_split_content and 'lines' in first and first.get('lines') == 0 and question.get('lines') is not None:
                    first['lines'] = question.get('lines')
                for derived_key in (
                    'split_content',
                    'split_content_source',
                    'split_content_only',
                    'split_total_lines',
                    'split_lines_source',
                    'auto_split',
                    'total_height',
                ):
                    first.pop(derived_key, None)
                raw_total = regions[0].get('total_height')
                if isinstance(raw_total, (int, float)) and math.isfinite(raw_total) and raw_total > 0 and not has_split_content:
                    minimum = float(raw_total)
                else:
                    rcfg_merged = resolve_region_config(question, first, 0)
                    prompt_merged = {**question, **{k: rcfg_merged[k] for k in REGION_CONFIG_KEYS}}
                    minimum = required_height(prompt_merged, float(first.get('width') or panel_width), value, has_region=True)
                blocks.append({'owner':question,'prompt':part,'first':first,'region_index':0,'minimum':minimum,'source_order':(question_sort_key(part['number']),0),
                               'slot':slot_for(first),'y':first.get('anchor_y',first['y'])})
                continue
            # Existing hand-drawn continuations retain their boundaries and stitch order.
            for region_index,first in enumerate(regions or [None]):
                minimum=first.get('min_height',first['height']) if first else 22
                if not isinstance(minimum,(int,float)) or not math.isfinite(minimum) or minimum<=0:
                    if strict:raise ValueError('题区手动高度无效')
                    minimum=22
                blocks.append({'owner':question,'prompt':part,'first':first,'region_index':region_index,'minimum':minimum,'source_order':(question_sort_key(part['number']),region_index),
                               'slot':slot_for(first) if first else len(slots),'y':first.get('anchor_y',first['y']) if first else 0})
    blocks.sort(key=lambda block:(block['slot'],block['y'],question_sort_key(block['prompt']['number'])))
    for question in movable:
        question['regions']=[]
    cursor_slot=0;cursor_y=slots[0]['top'];placed=[];by_question={id(q):[] for q in movable}
    overflow_errors=[]

    def _slot_obstacles(slot):
        return sorted(
            [r for r in obstacles if r['page'] == slot['page'] and r['x'] < slot['x'] + slot['width'] and r['x'] + r['width'] > slot['x']],
            key=lambda r: r['y'],
        )

    def _first_available_band(slot, start_y, min_h):
        y = max(slot['top'], start_y)
        obs = _slot_obstacles(slot)
        for obstacle in obs:
            if obstacle['y'] < y + min_h and obstacle['y'] + obstacle['height'] > y:
                y = obstacle['y'] + obstacle['height'] + 1.0
        next_obs_top = slot['bottom']
        for obstacle in obs:
            if obstacle['y'] >= y:
                next_obs_top = min(next_obs_top, obstacle['y'])
                break
        avail = next_obs_top - y
        return y, avail

    for block in blocks:
        preferred=min(block['slot'],len(slots)-1) if block['first'] else cursor_slot
        start=max(cursor_slot,preferred)
        rcfg = resolve_region_config(block['prompt'], block['first'], block.get('region_index', 0)) if not block['owner'].get('parts') else {}
        prompt_for_req = {
            **block['prompt'],
            **({k: rcfg[k] for k in REGION_CONFIG_KEYS if k in rcfg} if rcfg else {}),
        }
        height=required_height(prompt_for_req, slots[0]['width'], value, has_region=bool(block['first']))
        height=max(height,block['minimum'])
        found=None
        if not (auto_split_enabled and not block['owner'].get('parts')):
            for index in range(start,len(slots)):
                slot=slots[index]
                y=max(slot['top'],cursor_y if index==cursor_slot else slot['top'],block['y'] if index==preferred and block['first'] else slot['top'])
                for obstacle in _slot_obstacles(slot):
                    if obstacle['y']<y+height and obstacle['y']+obstacle['height']>y:y=obstacle['y']+obstacle['height']+1.0
                if y+height<=slot['bottom']+.0001:
                    found=(index,slot,y);break
        else:
            slot=slots[start]
            y=max(slot['top'],cursor_y if start==cursor_slot else slot['top'],block['y'] if start==preferred and block['first'] else slot['top'])
            for obstacle in _slot_obstacles(slot):
                if obstacle['y']<y+height and obstacle['y']+obstacle['height']>y:y=obstacle['y']+obstacle['height']+1.0
            if y+height<=slot['bottom']+.0001:
                found=(start,slot,y)
        if found is not None:
            index,slot,y=found;first=block['first'] or {}
            region={'page':slot['page'],'x':slot['x'],'y':round(y,3),'width':slot['width'],'height':round(height,3),'min_height':round(block['minimum'],3),
                    'anchor_page':first.get('anchor_page',first.get('page',slot['page'])),
                    'anchor_x':first.get('anchor_x',first.get('x',slot['x'])),'anchor_y':first.get('anchor_y',first.get('y',y))}
            for rkey in REGION_CONFIG_KEYS:
                if rkey in first and first[rkey] is not None:
                    region[rkey] = deepcopy(first[rkey])
            if block['owner'].get('parts'):region['part_number']=block['prompt']['number']
            by_question[id(block['owner'])].append((block['source_order'],region));placed.append({'number':block['prompt']['number'],**region})
            cursor_slot=index;cursor_y=round(y+height+1.0,3)
            continue

        # Try cross-column / cross-page auto split when enabled for non-merged subjective questions.
        if auto_split_enabled and not block['owner'].get('parts'):
            first_cfg = block['first'] or {}
            html_blocks = split_rich_html_blocks(prompt_for_req.get('content_html') or '')
            if len(html_blocks) >= 2:
                from .objective_groups import subjective_header_height
                from .paper import resolve_typography, subjective_rich_top_pad_mm, text_layout_options
                typo = resolve_typography(value)
                inset_x = typo['subjective_padding_x']
                subj_opts = text_layout_options(value, 'subjective')
                show_num = prompt_for_req.get('show_number', True)
                num_label = str(prompt_for_req.get('print_label') or prompt_for_req.get('number') or '')
                header_top, note_extra = subjective_header_height(
                    show_num,
                    num_label,
                    prompt_for_req.get('note', ''),
                    slots[0]['width'],
                    typo['subjective_number_size'],
                    typo['subjective_number_font'],
                    typo['subjective_font'],
                )
                has_img = bool(prompt_for_req.get('image_asset_id'))
                custom_bottom = _custom_image_bottom_mm(prompt_for_req) if has_img else None
                img_h = 0.0 if (not has_img or custom_bottom is not None) else max(0.0, float(prompt_for_req.get('image_height', 25) or 0))
                is_fill = prompt_for_req.get('style', 'line') == 'line' and bool(prompt_for_req.get('line_fill'))
                trailing_prompt = {
                    **prompt_for_req,
                    'content_html': '',
                    'show_number': False,
                    'note': '',
                    'image_asset_id': None,
                    'image_height': 0,
                    'image_box': None,
                }
                base_empty_prompt = {**trailing_prompt, 'style': 'none'}
                trailing_answer_h = max(0.0, required_height(trailing_prompt, slots[0]['width'], value, has_region=True) - required_height(base_empty_prompt, slots[0]['width'], value, has_region=True))
                first_block_prompt = {
                    **prompt_for_req,
                    'content_html': html_blocks[0],
                    **({'style': 'none'} if not is_fill else {}),
                }
                min_first_rich_h = max(18.0, required_height(first_block_prompt, slots[0]['width'], value, has_region=True))

                def _measure_slice(blocks_slice, slot_w):
                    cand = ''.join(blocks_slice)
                    h_mm = layout(cand, max(1.0, slot_w - 2 * inset_x) * mm, 10000 * mm, **subj_opts) / mm
                    top_p = subjective_rich_top_pad_mm(cand, subj_opts['font_size'], subj_opts['leading'])
                    return h_mm + top_p

                pos = 0
                split_segments = []
                search_idx = start
                placed_h_total = 0.0
                while pos < len(html_blocks) and search_idx < len(slots):
                    slot = slots[search_idx]
                    base_y = max(slot['top'], cursor_y if search_idx == cursor_slot else slot['top'], block['y'] if search_idx == preferred and block['first'] else slot['top'])
                    need_min = min_first_rich_h if not split_segments else 14.0
                    seg_y, avail = _first_available_band(slot, base_y, need_min)
                    if avail + 0.001 < need_min:
                        search_idx += 1
                        continue
                    overhead = (header_top + 2.5 + note_extra + img_h) if not split_segments else 4.5
                    if not split_segments and custom_bottom is not None:
                        overhead = max(overhead, custom_bottom + 1.5 - 0.0)
                    budget = max(0.0, avail - overhead)
                    rem_blocks = html_blocks[pos:]
                    lo, hi, best_k = 1, len(rem_blocks), 0
                    while lo <= hi:
                        mid = (lo + hi) // 2
                        if _measure_slice(rem_blocks[:mid], slot['width']) <= budget + 0.001:
                            best_k = mid
                            lo = mid + 1
                        else:
                            hi = mid - 1
                    if best_k == 0:
                        if search_idx < len(slots) - 1:
                            search_idx += 1
                            continue
                        break
                    seg_blocks = rem_blocks[:best_k]
                    seg_html = ''.join(seg_blocks)
                    seg_text_h = _measure_slice(seg_blocks, slot['width'])
                    pos += best_k
                    is_last_text_seg = (pos >= len(html_blocks))
                    if not is_last_text_seg:
                        seg_h = round(avail, 3)
                        split_segments.append((search_idx, slot, seg_y, seg_h, seg_html, False))
                        placed_h_total += seg_h
                        search_idx += 1
                    else:
                        min_last_h = math.ceil((overhead + seg_text_h + trailing_answer_h) * 1000) / 1000
                        desired_last_h = max(min_last_h, round(height - placed_h_total, 3))
                        if desired_last_h <= avail + 0.001:
                            seg_h = round(desired_last_h, 3)
                            split_segments.append((search_idx, slot, seg_y, seg_h, seg_html, True))
                            placed_h_total += seg_h
                            remaining_h = 0.0
                        elif len(split_segments) == 0 and desired_last_h > avail + 0.001:
                            # Fits all rich text here; spill trailing blank answer space to next slot.
                            seg_h = round(avail, 3)
                            split_segments.append((search_idx, slot, seg_y, seg_h, seg_html, False))
                            placed_h_total += seg_h
                            remaining_h = round(max(12.0, desired_last_h - seg_h), 3)
                            search_idx += 1
                            while remaining_h > 0.001 and search_idx < len(slots):
                                nslot = slots[search_idx]
                                nbase_y = max(nslot['top'], cursor_y if search_idx == cursor_slot else nslot['top'])
                                n_y, n_avail = _first_available_band(nslot, nbase_y, min(12.0, remaining_h))
                                if n_avail + 0.001 < min(12.0, remaining_h):
                                    search_idx += 1
                                    continue
                                n_h = round(min(remaining_h, n_avail), 3)
                                split_segments.append((search_idx, nslot, n_y, n_h, '', True))
                                placed_h_total += n_h
                                remaining_h = round(remaining_h - n_h, 3)
                                search_idx += 1
                        else:
                            # Leave trailing answer space inside this last segment or spill remainder
                            fill_h = round(avail, 3)
                            rem_after = round(max(0.0, desired_last_h - fill_h), 3)
                            if rem_after > 0.001 and search_idx < len(slots) - 1:
                                split_segments.append((search_idx, slot, seg_y, fill_h, seg_html, False))
                                placed_h_total += fill_h
                                remaining_h = max(12.0, rem_after)
                                search_idx += 1
                                while remaining_h > 0.001 and search_idx < len(slots):
                                    nslot = slots[search_idx]
                                    nbase_y = max(nslot['top'], cursor_y if search_idx == cursor_slot else nslot['top'])
                                    n_y, n_avail = _first_available_band(nslot, nbase_y, min(12.0, remaining_h))
                                    if n_avail + 0.001 < min(12.0, remaining_h):
                                        search_idx += 1
                                        continue
                                    n_h = round(min(remaining_h, n_avail), 3)
                                    split_segments.append((search_idx, nslot, n_y, n_h, '', True))
                                    placed_h_total += n_h
                                    remaining_h = round(remaining_h - n_h, 3)
                                    search_idx += 1
                            elif desired_last_h <= avail + 0.001:
                                split_segments.append((search_idx, slot, seg_y, round(desired_last_h, 3), seg_html, True))
                                placed_h_total += split_segments[-1][3]
                                remaining_h = 0.0
                            else:
                                remaining_h = round(desired_last_h - avail, 3)
                        break
                else:
                    remaining_h = 1.0
                if pos >= len(html_blocks) and split_segments and remaining_h <= 0.001:
                    is_multi = len(split_segments) > 1
                    total_h_val = round(sum(seg[3] for seg in split_segments), 3)
                    content_source = 'region' if ('content_html' in first_cfg and first_cfg.get('content_html') is not None) else 'question'
                    is_fixed_line = prompt_for_req.get('style', 'line') == 'line' and not is_fill
                    total_lines_val = prompt_for_req.get('lines', 5) if is_fixed_line else None
                    lines_source = 'region' if ('lines' in first_cfg and first_cfg.get('lines') is not None) else 'question'
                    trailing_line_alloc: dict[int, int] = {}
                    if is_multi and is_fixed_line and isinstance(total_lines_val, int) and total_lines_val > 0:
                        trailing_indices = [idx for idx, seg in enumerate(split_segments) if seg[5]]
                        if len(trailing_indices) == 1:
                            trailing_line_alloc[trailing_indices[0]] = total_lines_val
                        elif len(trailing_indices) > 1:
                            t_usable = [
                                _segment_usable_line_height(prompt_for_req, value, split_segments[idx][1]['width'], split_segments[idx][3], idx, split_segments[idx][4])
                                for idx in trailing_indices
                            ]
                            for idx, cnt in zip(trailing_indices, _allocate_fixed_lines(total_lines_val, t_usable)):
                                trailing_line_alloc[idx] = cnt
                    for seg_order, (seg_slot_idx, slot, seg_y, seg_h, seg_html, is_trailing_answer) in enumerate(split_segments):
                        region = {
                            'page': slot['page'],
                            'x': slot['x'],
                            'y': round(seg_y, 3),
                            'width': slot['width'],
                            'height': seg_h,
                            'min_height': seg_h,
                            'anchor_page': first_cfg.get('anchor_page', first_cfg.get('page', slot['page'])) if seg_order == 0 else slot['page'],
                            'anchor_x': first_cfg.get('anchor_x', first_cfg.get('x', slot['x'])) if seg_order == 0 else slot['x'],
                            'anchor_y': first_cfg.get('anchor_y', first_cfg.get('y', round(seg_y, 3))) if seg_order == 0 else round(seg_y, 3),
                        }
                        if seg_order == 0:
                            for rkey in REGION_CONFIG_KEYS:
                                if rkey in first_cfg and first_cfg[rkey] is not None:
                                    region[rkey] = deepcopy(first_cfg[rkey])
                        if is_multi:
                            region['auto_split'] = True
                            region['split_content'] = True
                            if seg_order == 0:
                                region['split_content_source'] = content_source
                            region['total_height'] = total_h_val
                            region['content_html'] = seg_html
                            if is_fixed_line and isinstance(total_lines_val, int) and total_lines_val > 0:
                                if seg_order == 0:
                                    region['split_total_lines'] = total_lines_val
                                    region['split_lines_source'] = lines_source
                                if not is_trailing_answer:
                                    region['lines'] = 0
                                    region['split_content_only'] = True
                                else:
                                    seg_lines = trailing_line_alloc.get(seg_order, total_lines_val)
                                    region['lines'] = seg_lines
                                    if seg_lines == 0:
                                        region['split_content_only'] = True
                        by_question[id(block['owner'])].append(((block['source_order'][0], seg_order), region))
                        placed.append({'number': block['prompt']['number'], **region})
                        cursor_slot = seg_slot_idx
                        cursor_y = round(seg_y + seg_h + 1.0, 3)
                    continue

            min_first_h = max(18.0, min(height, content_min_height(prompt_for_req, slots[0]['width'], value)))
            split_segments = []
            remaining_h = height
            search_idx = start
            first_cfg = block['first'] or {}
            while remaining_h > 0.001 and search_idx < len(slots):
                slot = slots[search_idx]
                base_y = max(slot['top'], cursor_y if search_idx == cursor_slot else slot['top'], block['y'] if search_idx == preferred and block['first'] else slot['top'])
                need_min = min_first_h if not split_segments else min(12.0, remaining_h)
                seg_y, avail = _first_available_band(slot, base_y, need_min)
                if avail + 0.001 < need_min:
                    search_idx += 1
                    continue
                seg_h = round(min(remaining_h, avail), 3)
                # Avoid leaving a tiny sliver (< 12mm) for the next slot unless this is the final segment.
                if remaining_h - seg_h > 0.001 and remaining_h - seg_h < 12.0 and seg_h - (12.0 - (remaining_h - seg_h)) >= need_min:
                    seg_h = round(remaining_h - 12.0, 3)
                split_segments.append((search_idx, slot, seg_y, seg_h))
                remaining_h = round(remaining_h - seg_h, 3)
                search_idx += 1
            if remaining_h <= 0.001 and len(split_segments) >= 1:
                total_h_val = round(height, 3)
                is_multi = len(split_segments) > 1
                is_fixed_line = prompt_for_req.get('style', 'line') == 'line' and not bool(prompt_for_req.get('line_fill'))
                total_lines_val = prompt_for_req.get('lines', 5) if is_fixed_line else None
                lines_source = 'region' if ('lines' in first_cfg and first_cfg.get('lines') is not None) else 'question'
                seg_line_counts: list[int] | None = None
                if is_multi and is_fixed_line and isinstance(total_lines_val, int) and total_lines_val > 0:
                    usable = [
                        _segment_usable_line_height(
                            prompt_for_req,
                            value,
                            slot['width'],
                            seg_h,
                            seg_order,
                            prompt_for_req.get('content_html', '') if seg_order == 0 else '',
                        )
                        for seg_order, (_, slot, _, seg_h) in enumerate(split_segments)
                    ]
                    seg_line_counts = _allocate_fixed_lines(total_lines_val, usable)
                for seg_order, (seg_slot_idx, slot, seg_y, seg_h) in enumerate(split_segments):
                    region = {
                        'page': slot['page'],
                        'x': slot['x'],
                        'y': round(seg_y, 3),
                        'width': slot['width'],
                        'height': seg_h,
                        'min_height': seg_h,
                        'anchor_page': first_cfg.get('anchor_page', first_cfg.get('page', slot['page'])) if seg_order == 0 else slot['page'],
                        'anchor_x': first_cfg.get('anchor_x', first_cfg.get('x', slot['x'])) if seg_order == 0 else slot['x'],
                        'anchor_y': first_cfg.get('anchor_y', first_cfg.get('y', round(seg_y, 3))) if seg_order == 0 else round(seg_y, 3),
                        **({'auto_split': True, 'total_height': total_h_val} if is_multi else {}),
                    }
                    if seg_order == 0:
                        for rkey in REGION_CONFIG_KEYS:
                            if rkey in first_cfg and first_cfg[rkey] is not None:
                                region[rkey] = deepcopy(first_cfg[rkey])
                    if is_multi and seg_line_counts is not None:
                        if seg_order == 0:
                            region['split_total_lines'] = total_lines_val
                            region['split_lines_source'] = lines_source
                        region['lines'] = seg_line_counts[seg_order]
                        if seg_line_counts[seg_order] == 0:
                            region['split_content_only'] = True
                    by_question[id(block['owner'])].append(((block['source_order'][0], seg_order), region))
                    placed.append({'number': block['prompt']['number'], **region})
                    cursor_slot = seg_slot_idx
                    cursor_y = round(seg_y + seg_h + 1.0, 3)
                continue

        msg = f"第{block['prompt']['number']}题没有足够的完整栏空间，请减少内容或行数、缩小手动高度，或增加面数/分栏"
        if strict:
            raise ValueError(msg)
        overflow_errors.append(msg)
        last_slot_idx = max(start, min(preferred, len(slots) - 1)) if block['first'] else min(cursor_slot, len(slots) - 1)
        slot = slots[last_slot_idx]
        y = max(slot['top'], cursor_y if last_slot_idx == cursor_slot else slot['top'])
        first=block['first'] or {}
        region={'page':slot['page'],'x':slot['x'],'y':round(y,3),'width':slot['width'],'height':round(height,3),'min_height':round(block['minimum'],3),
                'anchor_page':first.get('anchor_page',first.get('page',slot['page'])),
                'anchor_x':first.get('anchor_x',first.get('x',slot['x'])),'anchor_y':first.get('anchor_y',first.get('y',y))}
        for rkey in REGION_CONFIG_KEYS:
            if rkey in first and first[rkey] is not None:
                region[rkey] = deepcopy(first[rkey])
        if block['owner'].get('parts'):region['part_number']=block['prompt']['number']
        by_question[id(block['owner'])].append((block['source_order'],region));placed.append({'number':block['prompt']['number'],**region})
        cursor_slot=last_slot_idx;cursor_y=round(y+height+1.0,3)
    for question in movable:
        question['regions']=[area for _,area in sorted(by_question[id(question)],key=lambda item:item[0])]
    if value.get('auto_forbidden_regions'):
        value['forbidden_regions'] = manual_forbidden + compute_auto_forbidden_regions(value)
    else:
        value['forbidden_regions'] = manual_forbidden
    if strict:
        from .template_checks import issues
        errors=issues(value,require_answers=False)
        if errors:raise ValueError('；'.join(errors))
    return value,placed
