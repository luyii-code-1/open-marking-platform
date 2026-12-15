"""Measure and place whole subjective prompts in printable millimetres."""
from copy import deepcopy
import math
from reportlab.lib.units import mm
from . import sheet_style
from .omr import dimensions,panels,manual_binding
from .question_numbers import question_number_str, question_sort_key
from .richtext import layout
from .template_errors import TemplateValidationError


_EMPTY_BLOCK_RE = r'(?:<(?:p|div)\b[^>]*>(?:\s|&nbsp;|\xa0|<br\s*/?>)*</(?:p|div)>|<br\s*/?>)+'


def is_overlay_note(note):
    return isinstance(note, dict) and note.get('overlay', True) is not False


def trim_note_html(html):
    import re
    clean = str(html or '').strip()
    if not clean:
        return ''
    clean = re.sub(r'^(?:' + _EMPTY_BLOCK_RE + r'\s*)+', '', clean, flags=re.I)
    clean = re.sub(r'(?:\s*' + _EMPTY_BLOCK_RE + r')+$', '', clean, flags=re.I)
    return clean.strip()


def required_height(question,width,template,*,for_validation=False):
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
    image=question.get('image_height',25) if question.get('image_asset_id') else 0
    if not isinstance(image,(int,float)) or not math.isfinite(image) or image<0:raise TemplateValidationError('插图高度无效')
    style=question.get('style','line')
    answer=0
    if style=='line':
        lines=question.get('lines',5)
        if type(lines) is not int or not 1<=lines<=100:raise TemplateValidationError('横线行数应为1至100')
        answer=(lines-1)*7.2 if for_validation else lines*8.5
    elif style=='grid':answer=question.get('cell_size',8)
    return math.ceil((header_top+2.5+note_extra+top_pad+text+image+answer)*1000)/1000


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
    if strict and value.get('status') in ('published','superseded'):raise ValueError('请先将已发布版式复制为草稿再调整题区')
    if value.get('paper') not in ('A3','A4') or value.get('sides') not in (1,2):raise ValueError('纸型或面数无效')
    if strict:
        ensure_objective_groups(value, repack=False)
    else:
        ensure_objective_groups(value, repack=(value.get('status', 'draft') == 'draft'))
    width,_=dimensions(value);count=panels(value)
    if type(count) is not int or count not in ((2,3) if value['paper']=='A3' else (1,)):raise ValueError('分栏数量无效')
    panel_width=(width-24-(count-1)*8)/count
    slots=[{'page':page,'x':math.ceil((12+column*(panel_width+8)-1e-8)*1000)/1000,
            'top':100 if not manual_binding(value) or page==1 and column==0 else 35,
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
    obstacles=group_obstacles+[r for q in questions if q['type']!='subjective' or q.get('print_parts') for r in q.get('regions',[])]+[n for n in value.get('print_notes',[]) if not is_overlay_note(n)]+value.get('forbidden_regions',[])
    blocks=[]
    for question in movable:
        parts=question.get('parts') or [question]
        for part in parts:
            regions=[r for r in question.get('regions',[]) if not question.get('parts') or question_number_str(r.get('part_number'))==question_number_str(part['number'])]
            # Existing hand-drawn continuations retain their boundaries and stitch order.
            for region_index,first in enumerate(regions or [None]):
                minimum=first.get('min_height',first['height']) if first else 22
                if not isinstance(minimum,(int,float)) or not math.isfinite(minimum) or minimum<=0:
                    if strict:raise ValueError('题区手动高度无效')
                    minimum=22
                blocks.append({'owner':question,'prompt':part,'first':first,'minimum':minimum,'source_order':(question_sort_key(part['number']),region_index),
                               'slot':slot_for(first) if first else len(slots),'y':first.get('anchor_y',first['y']) if first else 0})
    blocks.sort(key=lambda block:(block['slot'],block['y'],question_sort_key(block['prompt']['number'])))
    for question in movable:
        question['regions']=[]
    cursor_slot=0;cursor_y=slots[0]['top'];placed=[];by_question={id(q):[] for q in movable}
    overflow_errors=[]
    for block in blocks:
        preferred=min(block['slot'],len(slots)-1) if block['first'] else cursor_slot
        start=max(cursor_slot,preferred)
        height=required_height({**block['prompt'],**({'lines':block['first']['lines']} if block['first'] and isinstance(block['first'].get('lines'),int) and 1<=block['first']['lines']<=100 else {})},slots[0]['width'],value)
        height=max(height,block['minimum'])
        found=None
        for index in range(start,len(slots)):
            slot=slots[index]
            y=max(slot['top'],cursor_y if index==cursor_slot else slot['top'],block['y'] if index==preferred and block['first'] else slot['top'])
            for obstacle in sorted([r for r in obstacles if r['page']==slot['page'] and r['x']<slot['x']+slot['width'] and r['x']+r['width']>slot['x']],key=lambda r:r['y']):
                if obstacle['y']<y+height and obstacle['y']+obstacle['height']>y:y=obstacle['y']+obstacle['height']+1.0
            if y+height<=slot['bottom']+.0001:
                found=(index,slot,y);break
        if found is None:
            msg = f"第{block['prompt']['number']}题没有足够的完整栏空间，请减少内容或行数、缩小手动高度，或增加面数/分栏"
            if strict:
                raise ValueError(msg)
            overflow_errors.append(msg)
            last_slot_idx = max(start, min(preferred, len(slots) - 1)) if block['first'] else min(cursor_slot, len(slots) - 1)
            slot = slots[last_slot_idx]
            y = max(slot['top'], cursor_y if last_slot_idx == cursor_slot else slot['top'])
            found = (last_slot_idx, slot, y)
        index,slot,y=found;first=block['first'] or {}
        region={'page':slot['page'],'x':slot['x'],'y':round(y,3),'width':slot['width'],'height':round(height,3),'min_height':block['minimum'],
                'anchor_page':first.get('anchor_page',first.get('page',slot['page'])),
                'anchor_x':first.get('anchor_x',first.get('x',slot['x'])),'anchor_y':first.get('anchor_y',first.get('y',y))}
        if isinstance(first.get('lines'), int) and 1 <= first['lines'] <= 100:
            region['lines'] = first['lines']
        if block['owner'].get('parts'):region['part_number']=block['prompt']['number']
        by_question[id(block['owner'])].append((block['source_order'],region));placed.append({'number':block['prompt']['number'],**region})
        cursor_slot=index;cursor_y=round(y+height+1.0,3)
    for question in movable:
        question['regions']=[area for _,area in sorted(by_question[id(question)],key=lambda item:item[0])]
    if strict:
        from .template_checks import issues
        errors=issues(value,require_answers=False)
        if errors:raise ValueError('；'.join(errors))
    return value,placed
