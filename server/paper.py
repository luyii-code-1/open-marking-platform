import io
import math
import numpy as np
from reportlab.lib.units import mm
from reportlab.graphics.barcode import qr
from reportlab.graphics.shapes import Drawing
from reportlab.graphics import renderPDF
from reportlab.pdfbase import pdfmetrics
from .paper_fonts import FONT, draw_text, measure_text_width, normalize_font_family
import re
from reportlab.lib.utils import ImageReader
from . import db as database
from .richtext import PaperCanvas,layout as rich_layout
from . import compatible_omr, sheet_notices, sheet_style, statistics_sheet
from .merged_questions import print_blocks, print_questions
from .template_errors import TemplateValidationError

from .omr import ABSENT_X, ABSENT_Y, dimensions, code, bubbles, decode, align, manual_align, absent_mark, recognize, manual_binding, panels, absent_position






DEFAULT_SUBJECTIVE_INSET_X = 3.5
_ALLOWED_TYPO_FONTS = ('Times New Roman', 'OMP Serif', 'OMP Sans')


def _validate_typo_font(raw, field_label):
    if raw is None:
        return None
    val = normalize_font_family(raw, default='__invalid__')
    if val not in _ALLOWED_TYPO_FONTS:
        raise TemplateValidationError(f'{field_label}无效')
    return val


def _validate_typo_num(raw, minimum, maximum, field_label):
    if raw is None:
        return None
    if type(raw) not in (int, float) or not math.isfinite(raw) or not minimum <= float(raw) <= maximum:
        raise TemplateValidationError(f'{field_label}须介于 {minimum:g} 与 {maximum:g} 之间')
    return float(raw)


def validate_typography(raw):
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise TemplateValidationError('版面排版配置无效')
    rules = {
        'title_font': ('font', '标题字体'),
        'title_size': ('num', 10, 28, '标题字号'),
        'subtitle_font': ('font', '副标题字体'),
        'subtitle_size': ('num', 7, 20, '副标题字号'),
        'note_font': ('font', '版面文字字体'),
        'note_size': ('num', 6, 36, '版面文字字号'),
        'objective_number_font': ('font', '客观题题号字体'),
        'objective_number_size': ('num', 6, 14, '客观题题号字号'),
        'subjective_number_font': ('font', '主观题题号字体'),
        'subjective_number_size': ('num', 6, 14, '主观题题号字号'),
        'subjective_font': ('font', '主观题文字字体'),
        'subjective_size': ('num', 6, 36, '主观题文字字号'),
        'subjective_padding_x': ('num', 1.5, 12.0, '主观题左右留白'),
    }
    cleaned = {}
    for key, spec in rules.items():
        if key not in raw or raw[key] is None:
            continue
        if spec[0] == 'font':
            cleaned[key] = _validate_typo_font(raw[key], spec[1])
        else:
            cleaned[key] = _validate_typo_num(raw[key], spec[1], spec[2], spec[3])
    return cleaned


def resolve_typography(template):
    raw = template.get('typography') if isinstance(template.get('typography'), dict) else {}
    def _num(key, default, minimum, maximum):
        v = raw.get(key)
        if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v):
            return max(minimum, min(maximum, float(v)))
        return float(default)
    def _font(key, default):
        v = raw.get(key)
        if v is None or str(v).strip() == '':
            return default
        return normalize_font_family(v, default=default)

    base_size = _num('subjective_size', template.get('font_size', 8) if isinstance(template.get('font_size'), (int, float)) else 8, 6.0, 36.0)
    obj_num_font = _font('objective_number_font', 'Times New Roman')
    obj_num_size = _num('objective_number_size', 8.0, 6.0, 14.0)
    subj_num_font = _font('subjective_number_font', obj_num_font)
    subj_num_size = _num('subjective_number_size', obj_num_size, 6.0, 14.0)
    return {
        'title_font': _font('title_font', 'OMP Sans'),
        'title_size': _num('title_size', 16.0, 10.0, 28.0),
        'subtitle_font': _font('subtitle_font', 'OMP Sans'),
        'subtitle_size': _num('subtitle_size', 10.0, 7.0, 20.0),
        'note_font': _font('note_font', 'Times New Roman'),
        'note_size': _num('note_size', 13.0 if template.get('font_size') is None and raw.get('subjective_size') is None else base_size, 6.0, 36.0),
        'objective_number_font': obj_num_font,
        'objective_number_size': obj_num_size,
        'subjective_number_font': subj_num_font,
        'subjective_number_size': subj_num_size,
        'subjective_font': _font('subjective_font', 'Times New Roman'),
        'subjective_size': base_size,
        'subjective_padding_x': _num('subjective_padding_x', DEFAULT_SUBJECTIVE_INSET_X, 1.5, 12.0),
    }


def default_recommended_typography(base_size=8.0, *, note_size=13.0):
    subj_size = float(base_size)
    n_size = float(note_size if note_size is not None else subj_size)
    return {
        'title_font': 'OMP Sans',
        'title_size': 16.0,
        'subtitle_font': 'OMP Sans',
        'subtitle_size': 10.0,
        'note_font': 'Times New Roman',
        'note_size': n_size,
        'objective_number_font': 'Times New Roman',
        'objective_number_size': 8.0,
        'subjective_number_font': 'Times New Roman',
        'subjective_number_size': 8.0,
        'subjective_font': 'Times New Roman',
        'subjective_size': subj_size,
        'subjective_padding_x': DEFAULT_SUBJECTIVE_INSET_X,
    }


def _prefix_validation_error(prefix, error):
    msg = error.public_message
    if msg.startswith(prefix) or msg.startswith('第'):
        return error
    return TemplateValidationError(f'{prefix}{msg}')


def _record_warning(warnings, text):
    if warnings is not None and text and text not in warnings:
        warnings.append(text)


def _draw_preview_fallback(c, h, x, y, rw, rh, label):
    if rw <= 2 or rh <= 2:
        return
    c.saveState()
    c.setStrokeColorRGB(0.82, 0.25, 0.25)
    c.setLineWidth(0.25 * mm)
    c.setDash(2, 2)
    c.rect((x + 0.6) * mm, (h - y - rh + 0.6) * mm, max(1.0, rw - 1.2) * mm, max(1.0, rh - 1.2) * mm)
    c.setDash()
    c.setFillColorRGB(0.75, 0.18, 0.18)
    font_sz = min(7.5, max(5.5, rh * 0.45))
    c.setFont(FONT, font_sz)
    c.drawString((x + 1.5) * mm, (h - y - min(rh - 1.5, 5.5)) * mm, label)
    c.restoreState()


def subjective_rich_top_pad_mm(content_html, font_size=9.0, leading=13.0):
    html = str(content_html or '').strip()
    if not html:
        return 0.0
    first_leading = float(leading)
    m_attr = re.search(r'data-line-leading=["\'](\d+(?:\.\d+)?)["\']', html, re.I)
    if m_attr:
        first_leading = max(float(font_size), float(m_attr.group(1)))
    else:
        m_css = re.search(r'line-height\s*:\s*(\d+(?:\.\d+)?)\s*(pt|px)?', html, re.I)
        if m_css:
            val = float(m_css.group(1)) * (0.75 if (m_css.group(2) or '').lower() == 'px' else 1.0)
            first_leading = max(float(font_size), val)
    has_blank = ('data-answer-line' in html) or bool(re.search(r'_{2,}', html))
    pad_pt = max(0.0, (first_leading - float(font_size)) * 0.25)
    pad_mm = pad_pt * 25.4 / 72.0
    if has_blank:
        return round(max(1.0, min(2.5, pad_mm)), 3)
    return round(max(0.0, min(1.5, pad_mm)), 3)


def text_layout_options(template, kind='subjective'):
    typo = resolve_typography(template)
    size = typo['note_size'] if kind == 'note' else typo['subjective_size']
    if 'font_size' in template and kind == 'subjective':
        raw_size = template.get('font_size')
        if type(raw_size) not in (int, float) or not (6 <= raw_size <= 36):
            raise TemplateValidationError('字号须为 6 至 36 磅，行距须介于字号与 72 磅之间')
    raw_leading = template.get('leading')
    if raw_leading is None:
        leading = max(float(size), 18.0 if kind == 'subjective' else 13.0)
    else:
        if type(raw_leading) not in (int, float) or not (size <= raw_leading <= 72):
            raise TemplateValidationError('字号须为 6 至 36 磅，行距须介于字号与 72 磅之间')
        leading = float(raw_leading)
    font_family = typo['note_font'] if kind == 'note' else typo['subjective_font']
    return dict(font_size=float(size), leading=float(leading), font_family=font_family)


def validate(template):
    if 'external_sheet' in template:
        return compatible_omr.validate(template)
    text_options = text_layout_options(template, 'subjective')
    note_options = text_layout_options(template, 'note')
    typo = resolve_typography(template)
    inset_x = typo['subjective_padding_x']
    w,h=dimensions(template)
    compact=any(q.get('choice_style') in ('bracket','compact') for q in template.get('questions',[]))
    columns=panels(template)
    if type(columns) is not int or columns not in ((2,3) if template['paper']=='A3' and manual_binding(template) else (1,)):raise TemplateValidationError('A3请选择每面2栏或3栏，A4使用单栏模板')
    panel_width=(w-24-(columns-1)*8)/columns
    if manual_binding(template) and 18+(template.get('candidate_length',8)-1)*6+2>12+panel_width:raise TemplateValidationError('准考证号超出首栏，请减少位数或选择较宽的模板')
    is_historical = template.get('status') in ('published', 'superseded')
    maximum = (11 if sheet_style.enabled(template) else 20) if is_historical else 10
    if type(template.get('candidate_length',8)) is not int or not 1<=template.get('candidate_length',8)<=maximum: raise TemplateValidationError(f'准考证号长度应为1至{maximum}位')
    if sheet_notices.enabled(template):
        _,notice_width=sheet_notices.geometry(template)
        if notice_width<54:raise TemplateValidationError('当前考号位数与须知区域冲突，请选择较宽的分栏、减少考号位数或关闭内置须知')
        sheet_notices.fitted_notices(notice_width)
    occupied=[]
    printable=(block for question in template.get('questions',[]) for block in print_blocks(question))
    for question in printable:
        q_regions = question.get('regions', [])
        is_auto_split_q = (
            question['type'] == 'subjective'
            and len(q_regions) > 1
            and any(bool(r.get('auto_split')) for r in q_regions[1:])
        )
        auto_dist_html = None
        if is_auto_split_q and not question.get('parts'):
            from .subjective_layout import distribute_auto_split_html
            auto_dist_html = distribute_auto_split_html(question, q_regions, template, strict=True)
        for region_index, region in enumerate(q_regions):
            if not all(isinstance(region[k],(int,float)) and math.isfinite(region[k]) for k in ('x','y','width','height')): raise TemplateValidationError(q_prefix+'答题区坐标无效')
            if not 1<=int(region['page'])<=template['sides']:
                raise TemplateValidationError('答题区页码超出题卡范围')
            if min(region['x'],region['y'])<0 or min(region['width'],region['height'])<=0 or region['x']+region['width']>w-8 or region['y']+region['height']>(sheet_style.BODY_BOTTOM if sheet_style.enabled(template) else h-8):
                raise TemplateValidationError('答题区超出纸张有效范围')
            panel = 0 if region['x'] < 12 + panel_width else 1
            reserved = sheet_style.body_top(template, region['page'], panel)
            if region['y'] < reserved:
                raise TemplateValidationError(f'本栏答题区需从 {reserved} 毫米开始，保留页首区域')
            if manual_binding(template):
                panel=min(columns-1,max(0,int((region['x']-12+.01)/(panel_width+8))))
                left=12+panel*(panel_width+8)
                if region['x']<left-.01 or region['x']+region['width']>left+panel_width+.01:raise TemplateValidationError('答题区域不能跨越题卡分栏')
                if template.get('uniform_subjective') and question['type']=='subjective':
                    expected=math.floor((panel_width+1e-8)*10)/10
                    if abs(region['x']-left)>.011 or abs(region['width']-expected)>.011:
                        raise TemplateValidationError('主观题作答区应与本栏等宽，请重新载入草稿并保存')
            bracket=question.get('choice_style')=='bracket'
            tight=question.get('choice_style')=='compact'
            if question.get('choice_style') not in (None,'bracket','compact'):raise TemplateValidationError('选择题填涂样式无效')
            minimum_width=12+(question.get('options',4)-1)*5 if tight else 20+(question.get('options',4)-1)*9.5 if bracket else 12+question.get('options',4)*6
            if question['type']!='subjective' and (region['width']<minimum_width or region['height']<(4.4 if tight else 6 if bracket else 14)): raise TemplateValidationError('客观题区域不足以容纳选项')
            if compact and not manual_binding(template) and region['x']<110 and region['x']+region['width']>12 and region['y']<h-26 and region['y']+region['height']>h-38:raise TemplateValidationError('答题区与页脚灰度校准区域重叠')
            for previous in occupied:
                if previous['page']==region['page'] and region['x']<previous['x']+previous['width']-.002 and previous['x']<region['x']+region['width']-.002 and region['y']<previous['y']+previous['height']-.002 and previous['y']<region['y']+region['height']-.002: raise TemplateValidationError('答题区域重叠')
            occupied.append(region)
            if question['type'] == 'subjective' and not question.get('parts'):
                from .subjective_layout import REGION_CONFIG_KEYS, required_height, resolve_region_config
                rcfg = resolve_region_config(question, region, region_index)
                r_note = rcfg['note']
                if r_note and (len(r_note) > 500 or any(ord(ch) < 32 and ch not in ('\n', '\r', '\t') for ch in r_note)):
                    raise TemplateValidationError('题目说明文字应为500字以内有效文字')
                r_prompt = {**question, **{k: rcfg[k] for k in REGION_CONFIG_KEYS}}
            else:
                rcfg = None
                r_prompt = question
                if question.get('note') is not None:
                    n = question['note']
                    if not isinstance(n, str) or len(n) > 500 or any(ord(ch) < 32 and ch not in ('\n', '\r', '\t') for ch in n):
                        raise TemplateValidationError('题目说明文字应为500字以内有效文字')
            q_prefix = f"第{question.get('print_label') or question.get('number')}题："
            if template.get('auto_subjective_layout') and question['type']=='subjective' and not question.get('parts') and not is_auto_split_q:
                from .subjective_layout import required_height
                try:
                    req_h = required_height(r_prompt,region['width'],template,for_validation=True)
                except TemplateValidationError as error:
                    raise _prefix_validation_error(q_prefix, error) from error
                if region['height']+.001<req_h:
                    raise TemplateValidationError(f"第{question['number']}题内容或横线超过题区，请先按内容排版")
            check_html = (
                auto_dist_html[region_index]
                if auto_dist_html is not None
                else (rcfg['content_html'] if rcfg is not None else (question.get('content_html') if not question.get('parts') and region_index == 0 else ''))
            )
            from .subjective_layout import trim_note_html
            check_html = trim_note_html(check_html) if check_html else ''
            if check_html and not question.get('parts') and (rcfg is not None or region_index == 0):
                from .objective_groups import subjective_header_height
                show_num = rcfg['show_number'] if rcfg is not None else question.get('show_number', True)
                num_label = str(question.get('print_label') or question['number']) if show_num else ''
                header_top, note_extra = subjective_header_height(
                    show_num, num_label, rcfg['note'] if rcfg is not None else question.get('note', ''), region['width'],
                    typo['subjective_number_size'], typo['subjective_number_font'], typo['subjective_font'],
                )
                reserved_v = 4.5 if (rcfg is not None and rcfg.get('is_auto_cont')) else (header_top + 2.5 + note_extra)
                r_img_box = rcfg['image_box'] if rcfg is not None else question.get('image_box')
                r_img_id = rcfg['image_asset_id'] if rcfg is not None else question.get('image_asset_id')
                r_img_h = rcfg['image_height'] if rcfg is not None else question.get('image_height', 25)
                custom_box = r_img_box if isinstance(r_img_box, dict) else None
                image_height=0 if (custom_box or not r_img_id) else min(max(0.0,region['height']-reserved_v),r_img_h)
                try:
                    rich_layout(check_html,max(1.0,region['width']-2*inset_x)*mm,max(0.0,(region['height']-reserved_v-image_height)*mm),**text_options)
                except TemplateValidationError as error:
                    raise _prefix_validation_error(q_prefix, error) from error
        if is_auto_split_q and template.get('auto_subjective_layout') and not question.get('parts'):
            from .subjective_layout import REGION_CONFIG_KEYS, required_height, resolve_region_config
            q_prefix = f"第{question.get('print_label') or question.get('number')}题："
            try:
                if any(r.get('split_content') for r in q_regions):
                    req_h = required_height(question, q_regions[0]['width'], template, for_validation=True)
                else:
                    rcfg0 = resolve_region_config(question, q_regions[0], 0)
                    req_h = required_height({**question, **{k: rcfg0[k] for k in REGION_CONFIG_KEYS}}, q_regions[0]['width'], template, for_validation=True)
            except TemplateValidationError as error:
                raise _prefix_validation_error(q_prefix, error) from error
            if sum(r['height'] for r in q_regions) + .001 < req_h:
                raise TemplateValidationError(f"第{question['number']}题总高度不足以容纳内容，请调整或重新排版")
        if question['type']!='subjective':
            count=int(question.get('options',4))
            if template.get('statistics_mode'):
                if not 2<=count<=26:raise TemplateValidationError('统计题需设置 2 至 26 个选项')
            elif count not in (3,4,5,6,7) or not set(question.get('answer',[]))<=set('ABCDEFG'[:count]):
                raise TemplateValidationError('选项或标准答案无效')
    obj_groups=template.get('objective_groups',[])
    if obj_groups is not None:
        if not isinstance(obj_groups,list) or len(obj_groups)>200:
            raise TemplateValidationError('选择题组配置无效')
        subj_and_forbidden=[r for q in template.get('questions',[]) if q.get('type')=='subjective' for r in q.get('regions',[])]
        gids=set()
        for grp in obj_groups:
            if not isinstance(grp,dict) or not isinstance(grp.get('id'),str) or not grp['id'] or grp['id'] in gids:
                raise TemplateValidationError('选择题组编号无效')
            gids.add(grp['id'])
            if type(grp.get('page')) is not int or not 1<=grp['page']<=template['sides']:
                raise TemplateValidationError('选择题组页码超出题卡范围')
            if not all(type(grp.get(k)) in (int,float) and math.isfinite(grp[k]) for k in ('x','y','width','height')):
                raise TemplateValidationError('选择题组坐标无效')
            if grp.get('note') is not None:
                gn=grp['note']
                if not isinstance(gn,str) or len(gn)>500 or any(ord(ch)<32 and ch not in ('\n','\r','\t') for ch in gn):
                    raise TemplateValidationError('选择题组说明文字应为500字以内有效文字')
            gx,gy,gw,gh=(grp[k] for k in ('x','y','width','height'))
            panel=max(0,min(columns-1,int((gx-12+.01)/(panel_width+8))))
            left=12+panel*(panel_width+8);top=sheet_style.body_top(template,grp['page'],panel)
            if gx<left-.01 or gx+gw>left+panel_width+.01 or gy<top or gy+gh>(sheet_style.BODY_BOTTOM if sheet_style.enabled(template) else h-8) or min(gw,gh)<=0:
                raise TemplateValidationError('选择题组超出本栏可用范围')
            if any(other['page']==grp['page'] and gx<other['x']+other['width']-.002 and other['x']<gx+gw-.002 and gy<other['y']+other['height']-.002 and other['y']<gy+gh-.002 for other in subj_and_forbidden):
                raise TemplateValidationError('选择题组与主观题区重叠')
            for other_grp in obj_groups:
                if other_grp is grp:continue
                if other_grp.get('page')==grp['page'] and gx<other_grp.get('x',0)+other_grp.get('width',0)-.002 and other_grp.get('x',0)<gx+gw-.002 and gy<other_grp.get('y',0)+other_grp.get('height',0)-.002 and other_grp.get('y',0)<gy+gh-.002:
                    raise TemplateValidationError('选择题组相互重叠')
            occupied.append(grp)
    areas=template.get('forbidden_regions',[])
    if not isinstance(areas,list) or len(areas)>100:raise TemplateValidationError('禁答区应为不超过100项的区域列表')
    for area in areas:
        if not isinstance(area,dict) or not all(type(area.get(k)) in (int,float) and math.isfinite(area[k]) for k in ('x','y','width','height')):raise TemplateValidationError('禁答区坐标无效')
        if type(area.get('page')) is not int or not 1<=area['page']<=template['sides']:raise TemplateValidationError('禁答区页码超出题卡范围')
        if area['width']<10 or area['height']<8 or area['x']<12 or area['x']+area['width']>w-12 or area['y']+area['height']>sheet_style.BODY_BOTTOM:raise TemplateValidationError('禁答区超出有效范围或尺寸过小')
        panel=max(0,min(columns-1,int((area['x']-12+.01)/(panel_width+8))))
        left=12+panel*(panel_width+8);top=sheet_style.body_top(template,area['page'],panel)
        if area['y']<top or area['x']<left-.01 or area['x']+area['width']>left+panel_width+.01:raise TemplateValidationError('禁答区不能覆盖页首或跨越题卡分栏')
        for other in occupied:
            if other['page']==area['page'] and area['x']<other['x']+other['width'] and other['x']<area['x']+area['width'] and area['y']<other['y']+other['height'] and other['y']<area['y']+area['height']:raise TemplateValidationError('禁答区与已有区域重叠')
        occupied.append(area)
    notes=template.get('print_notes',[])
    if not isinstance(notes,list) or len(notes)>500:
        raise TemplateValidationError('版面文字最多可添加500项')
    protected=[r for q in template.get('questions',[]) if q['type']!='subjective' for r in q.get('regions',[])]+[g for g in (template.get('objective_groups') or []) if isinstance(g,dict)]+areas
    ids=set()
    for note in notes:
        if not isinstance(note,dict) or not isinstance(note.get('id'),str) or not note['id'] or note['id'] in ids:
            raise TemplateValidationError('版面文字编号无效')
        ids.add(note['id'])
        if 'overlay' in note and type(note['overlay']) is not bool:
            raise TemplateValidationError('版面文字覆盖模式设置无效')
        if not isinstance(note.get('html'),str) or type(note.get('page')) is not int or not 1<=note['page']<=template['sides']:
            raise TemplateValidationError('版面文字或页码无效')
        if not all(type(note.get(k)) in (int,float) and math.isfinite(note[k]) for k in ('x','y','width','height')):
            raise TemplateValidationError('版面文字坐标无效')
        x,y,width,height=(note[k] for k in ('x','y','width','height'))
        from .subjective_layout import is_overlay_note, trim_note_html
        if is_overlay_note(note):
            if x<-.01 or x+width>w+.01 or y<-.01 or y+height>h+.01 or min(width,height)<=0:
                raise TemplateValidationError('覆盖模式版面文字超出纸张范围')
        else:
            panel=max(0,min(columns-1,int((x-12+.01)/(panel_width+8))))
            left=12+panel*(panel_width+8)
            top=sheet_style.body_top(template,note['page'],panel)
            if x<left-.01 or x+width>left+panel_width+.01 or y<top or y+height>sheet_style.BODY_BOTTOM or min(width,height)<=0:
                raise TemplateValidationError('版面文字超出本栏可用范围')
            if any(r['page']==note['page'] and x<r['x']+r['width'] and r['x']<x+width and y<r['y']+r['height'] and r['y']<y+height for r in protected):
                raise TemplateValidationError('版面文字与选择题或禁答区重叠')
        try:
            rich_layout(trim_note_html(note['html']),width*mm,height*mm,**note_options)
        except TemplateValidationError as error:
            raise _prefix_validation_error(f"版面文字（第{note['page']}页）：", error) from error



def forbidden_regions(template,page):
    if sheet_style.enabled(template):return [r for r in template.get('forbidden_regions',[]) if r['page']==page]
    if not manual_binding(template):return []
    width,_=dimensions(template);count=panels(template);pw=(width-24-(count-1)*8)/count
    occupied=[r for q in template.get('questions',[]) for r in q.get('regions',[]) if r['page']==page]
    result=[]
    for panel in range(count):
        left=12+panel*(pw+8);right=left+pw;top=sheet_style.body_top(template,page,panel);bottom=280
        obstacles=[(max(left,r['x']-2),max(top,r['y']-5),min(right,r['x']+r['width']+2),min(bottom,r['y']+r['height']+2)) for r in occupied if r['x']<right and r['x']+r['width']>left]
        edges=sorted({top,bottom}|{v for x,y,ex,ey in obstacles for v in (y,ey) if top<=v<=bottom})
        active={}
        for y,ey in zip(edges,edges[1:]):
            spans=[(left,right)]
            for x,oy,ex,oey in obstacles:
                if oy>=ey or oey<=y:continue
                spans=[part for a,b in spans for part in ((a,min(b,x)),(max(a,ex),b)) if part[1]>part[0]]
            current={}
            for a,b in spans:
                key=(round(a,3),round(b,3))
                if key in active:
                    rect=active.pop(key);rect['height']=ey-rect['y']
                else:rect={'page':page,'x':a,'y':y,'width':b-a,'height':ey-y}
                current[key]=rect
            result.extend(active.values());active=current
        result.extend(active.values())
    return [r for r in result if r['width']>=30 and r['height']>=12]


def _safe_text_layout_options(template, kind='subjective'):
    try:
        return text_layout_options(template, kind)
    except TemplateValidationError:
        typo = resolve_typography(template)
        size = typo['note_size'] if kind == 'note' else typo['subjective_size']
        size = max(6.0, min(36.0, float(size)))
        leading = template.get('leading', 18 if kind == 'subjective' else 13)
        leading = float(leading) if isinstance(leading, (int, float)) and math.isfinite(leading) else (18.0 if kind == 'subjective' else 13.0)
        leading = max(size, min(72.0, leading))
        return dict(font_size=size, leading=leading, font_family=typo['note_font'] if kind == 'note' else typo['subjective_font'])


def _draw_header_note(
    c,
    page_h,
    x_mm,
    baseline_y_mm,
    number_text,
    note_text,
    max_width_mm,
    number_font_size=8.0,
    note_font_size=8.5,
    number_font_family='Times New Roman',
    note_font_family='Times New Roman',
):
    from .objective_groups import HEADER_LINE_STEP, wrap_header_note
    if number_text:
        draw_text(c, x_mm * mm, (page_h - baseline_y_mm) * mm, number_text, number_font_family, number_font_size)
    clean_note = ' '.join(str(note_text or '').split())
    if not clean_note:
        return 0.0
    first_line, extra_lines, x_offset = wrap_header_note(
        number_text, clean_note, max_width_mm, number_font_size, note_font_size, number_font_family, note_font_family
    )
    if first_line:
        draw_text(c, (x_mm + x_offset) * mm, (page_h - baseline_y_mm) * mm, first_line, note_font_family, note_font_size)
    for line_idx, line in enumerate(extra_lines, 1):
        draw_text(c, x_mm * mm, (page_h - (baseline_y_mm + line_idx * HEADER_LINE_STEP)) * mm, line, note_font_family, note_font_size)
    return len(extra_lines) * HEADER_LINE_STEP


def _draw_candidate_grid(c, template, h, *, standard_notices):
    """Draw exam number ('考号') table with connected handwriting cells, column dividers, and [0]-[9] brackets."""
    count = int(template.get('candidate_length', 8))
    if count <= 0:
        return
    styled = sheet_style.enabled(template)
    lv = template.get('layout_version', 1)
    table_left = 15.0
    table_right = 15.0 + count * 6.0
    table_width = table_right - table_left
    if styled:
        header = sheet_style.header_geometry(template)
        top = float(header['top'])
        bottom = float(header['bottom'])
        title_bottom = 43.0
        write_bottom = 52.0
    elif standard_notices or template.get('statistics_layout') == 1:
        top = 35.0
        bottom = 94.0
        title_bottom = 43.0
        write_bottom = 52.0
    else:
        top = 41.0
        bottom = 94.0
        title_bottom = 47.0
        write_bottom = 53.0

    c.saveState()
    c.setStrokeGray(0)
    c.setFillGray(0)
    c.setLineWidth(.20 * mm)
    # Draw outer frame, header/handwriting dividers, and vertical column lines exactly once.
    c.rect(table_left * mm, (h - bottom) * mm, table_width * mm, (bottom - top) * mm)
    c.line(table_left * mm, (h - title_bottom) * mm, table_right * mm, (h - title_bottom) * mm)
    c.line(table_left * mm, (h - write_bottom) * mm, table_right * mm, (h - write_bottom) * mm)
    for col in range(1, count):
        vx = table_left + col * 6.0
        c.line(vx * mm, (h - title_bottom) * mm, vx * mm, (h - bottom) * mm)

    title_text = '考号'
    base_title_pt = 8.5 if (title_bottom - top) >= 7.5 else 7.5
    title_w_mm = max(1.0, pdfmetrics.stringWidth(title_text, FONT, base_title_pt) / mm)
    title_pt = min(base_title_pt, base_title_pt * max(4.0, table_width - 1.5) / title_w_mm)
    title_center_y = (top + title_bottom) / 2.0
    title_baseline_y = title_center_y + (title_pt * 25.4 / 72.0) * 0.36
    c.setFont(FONT, title_pt)
    c.drawCentredString(((table_left + table_right) / 2.0) * mm, (h - title_baseline_y) * mm, title_text)

    # Preserve exact OMR digit centers at (18 + col * 6, 57 + digit * 3.5) mm.
    c.setLineWidth(.18 * mm)
    half_w = 1.65
    hook = 0.45
    half_h = 1.15
    for col in range(count):
        x = 18.0 + col * 6.0
        for digit in range(10):
            y = 57.0 + digit * 3.5
            for direction in (-1, 1):
                edge = x + direction * half_w
                inner = edge - direction * hook
                path = c.beginPath()
                path.moveTo(inner * mm, (h - y + half_h) * mm)
                path.lineTo(edge * mm, (h - y + half_h) * mm)
                path.lineTo(edge * mm, (h - y - half_h) * mm)
                path.lineTo(inner * mm, (h - y - half_h) * mm)
                c.drawPath(path)
            c.setFont('Helvetica', 5.8)
            c.drawCentredString(x * mm, (h - y - 0.73) * mm, str(digit))
    c.restoreState()

    if lv >= 2:
        ax, ay = absent_position(template)
        if not standard_notices and template.get('statistics_layout') != 1:
            c.saveState()
            c.setStrokeGray(0)
            c.setFillGray(0)
            c.setLineWidth(.20 * mm)
            c.setFont(FONT, 8 if standard_notices else 9)
            c.drawString((ax - 23) * mm, (h - 46) * mm, '缺考标记：')
            c.rect((ax - 2) * mm, (h - ay - 1.5) * mm, 4 * mm, 3 * mm)
            c.setFont(FONT, 7)
            c.drawString((ax - 24) * mm, (h - 51) * mm, '由监考教师填涂')
            c.restoreState()
    else:
        c.saveState()
        c.setFillGray(0)
        c.setFont(FONT, 9)
        c.drawString(max(table_right + 4.0, 65.0) * mm, (h - 46) * mm, '缺考标记：□（由监考教师填写）')
        c.restoreState()


def _draw_export_stamp(c, page_w_mm, stamp_text, *, v4=False):
    """Draw a compact export version stamp inside the bottom margin outside all fiducials and code bars."""
    text = str(stamp_text or '').strip()
    if not text:
        return
    if v4:
        # Place safely in the clear corridor between bottom-center fiducial (M8/M11) and bottom-right gray strip.
        left_mm = (277.5 if float(page_w_mm) >= 350.0 else 109.5)
        right_mm = float(page_w_mm) - 46.5
        max_w_mm = max(36.0, right_mm - left_mm)
        center_x_mm = (left_mm + right_mm) / 2.0
        y_mm = 4.5
        font_size = 5.6
    else:
        max_w_mm = max(60.0, float(page_w_mm) - 96.0)
        center_x_mm = float(page_w_mm) / 2.0
        y_mm = 3.2
        font_size = 6.2
    measured_mm = measure_text_width(text, 'OMP Sans', font_size) / mm
    if measured_mm > max_w_mm and measured_mm > 0:
        font_size = max(3.8, font_size * (max_w_mm / measured_mm))
    c.saveState()
    c.setFillGray(0.45)
    draw_text(c, center_x_mm * mm, y_mm * mm, text, 'OMP Sans', font_size, align='center')
    c.restoreState()


def pdf(template, only_page=None, *, strict=True, warnings=None, export_stamp=None):
    if statistics_sheet.enabled(template) and not compatible_omr.profile(template):
        return statistics_sheet.pdf(template, only_page)
    stamp_text = ''
    stamp_code = ''
    if isinstance(export_stamp, dict):
        stamp_text = str(export_stamp.get('text') or '').strip()
        stamp_code = str(export_stamp.get('code') or '').strip()
    elif isinstance(export_stamp, str):
        stamp_text = export_stamp.strip()
    try:
        expanded_questions = list(print_questions(template))
    except (TemplateValidationError, ValueError, TypeError, KeyError):
        if strict:
            raise
        expanded_questions = [q for q in (template.get('questions') or []) if isinstance(q, dict)]
        _record_warning(warnings, '部分题目合并结构异常，已按原题预览')
    template={**template,'questions':expanded_questions}
    if not strict:
        template.setdefault('id', template.get('id') or 'preview')
        template.setdefault('revision', 0)
    typo = resolve_typography(template)
    inset_x = typo['subjective_padding_x']
    if strict:
        validate(template)
        text_options = text_layout_options(template, 'subjective')
        note_options = text_layout_options(template, 'note')
    else:
        text_options = _safe_text_layout_options(template, 'subjective')
        note_options = _safe_text_layout_options(template, 'note')
    output=io.BytesIO()
    w,h=dimensions(template)
    c=PaperCanvas(output,pagesize=(w*mm,h*mm))
    if stamp_text:
        c.setSubject(stamp_text)
    if stamp_code:
        c.setKeywords(stamp_code)
    pages_to_draw=[only_page] if only_page is not None else range(1,max(1,int(template.get('sides',1) or 1))+1)
    for page in pages_to_draw:
        side='front' if page==1 else 'back'
        background_id=template.get('background_assets',{}).get(str(page)) or (template.get('background_asset_id') if page==1 else None)
        if compatible_omr.profile(template):
            if not background_id:
                raise ValueError('请使用同版空白原稿打印')
            from .storage import materialize
            try:background=materialize('assets/'+background_id+'.png')
            except FileNotFoundError:raise ValueError('题卡底图不存在')
            c.drawImage(str(background),0,0,width=w*mm,height=h*mm)
            from scan_core.omr_v4 import draw_simple_5pt_marks, draw_v4_omr_marks, resolve_fiducial_mode
            ext_fid_mode = resolve_fiducial_mode(template)
            if ext_fid_mode == 'simple_5pt':
                draw_simple_5pt_marks(c, template, page)
                if stamp_text:
                    _draw_export_stamp(c, w, stamp_text, v4=False)
            elif ext_fid_mode == 'v4':
                draw_v4_omr_marks(c, template, page)
                for index, gray in enumerate((255, 192, 128, 64, 0)):
                    c.setFillGray(gray / 255)
                    c.rect((w - 44 + index * 5) * mm, 4.6 * mm, 4 * mm, 1.5 * mm, fill=1, stroke=0)
                c.setFillGray(0)
                if stamp_text:
                    _draw_export_stamp(c, w, stamp_text, v4=True)
            c.showPage()
            continue
        if background_id:
            from .storage import materialize
            background=None
            try:background=materialize('assets/'+background_id+'.png')
            except FileNotFoundError:
                if strict:raise ValueError('题卡底图不存在')
            if background is not None and not background.exists():
                if strict:raise ValueError('题卡底图不存在')
                background=None
            if background is not None:
                bg_box=(template.get('background_boxes') or {}).get(str(page))
                if isinstance(bg_box,dict) and all(isinstance(bg_box.get(k),(int,float)) for k in ('x','y','width','height')):
                    bx=max(0.0,min(float(w)-5.0,float(bg_box['x'])))
                    by=max(0.0,min(float(h)-5.0,float(bg_box['y'])))
                    bw=max(5.0,min(float(w)-bx,float(bg_box['width'])))
                    bh=max(5.0,min(float(h)-by,float(bg_box['height'])))
                    try:
                        c.drawImage(str(background),bx*mm,(h-by-bh)*mm,width=bw*mm,height=bh*mm,preserveAspectRatio=True,anchor='c',mask='auto')
                    except Exception:
                        if strict:raise
                        _record_warning(warnings, f'第{page}面底图加载异常，已跳过')
                else:
                    try:
                        c.drawImage(str(background),0,0,width=w*mm,height=h*mm)
                        header_height = sheet_style.body_top(template, 1, 0)
                        c.setFillColorRGB(1,1,1);c.rect(0,(h-header_height)*mm,w*mm,header_height*mm,fill=1,stroke=0);c.setFillColorRGB(0,0,0)
                    except Exception:
                        if strict:raise
                        _record_warning(warnings, f'第{page}面底图加载异常，已跳过')
        title_width=(w-24-(panels(template)-1)*8)/panels(template) if manual_binding(template) else w-65
        base_title_size = typo['title_size']
        title_size=min(base_title_size,base_title_size*(title_width-6)/max(1,measure_text_width(template['name'],typo['title_font'],base_title_size,bold=True)/mm))
        if page==1 or not manual_binding(template):
            if manual_binding(template):draw_text(c,(12+title_width/2)*mm,(h-20)*mm,template['name'],typo['title_font'],title_size,align='center',bold=True)
            else:draw_text(c,15*mm,(h-20)*mm,template['name'],typo['title_font'],title_size,bold=True)
            if template.get('subtitle'):
                if manual_binding(template):draw_text(c,(12+title_width/2)*mm,(h-25)*mm,template['subtitle'],typo['subtitle_font'],typo['subtitle_size'],align='center')
                else:draw_text(c,15*mm,(h-25)*mm,template['subtitle'],typo['subtitle_font'],typo['subtitle_size'])
        c.setFont(FONT,9)
        if not manual_binding(template):c.drawString(15*mm,(h-29)*mm,f"第{page}面 · 按实际大小打印，保留定位标记")
        if not manual_binding(template):
            widget=qr.QrCodeWidget(code(template,side)); x0,y0,x1,y1=widget.getBounds()
            drawing=Drawing(26*mm,26*mm,transform=[26*mm/(x1-x0),0,0,26*mm/(y1-y0),0,0]); drawing.add(widget)
            renderPDF.draw(drawing,c,(w-42)*mm,(h-36)*mm)
        if manual_binding(template):
            count=panels(template);pw=(w-24-(count-1)*8)/count
            for panel in range(count):
                left=12+panel*(pw+8)
                if panel and not template.get('column_frame'):
                    c.setDash(1,3);c.setStrokeGray(.65);c.line((left-4)*mm,8*mm,(left-4)*mm,(h-15)*mm);c.setDash();c.setStrokeGray(0)
        from scan_core.omr_v4 import draw_simple_5pt_marks, draw_v4_omr_marks, is_v4, resolve_fiducial_mode
        native_fid_mode = resolve_fiducial_mode(template)
        if native_fid_mode == 'simple_5pt':
            draw_simple_5pt_marks(c, template, page)
        elif is_v4(template):
            draw_v4_omr_marks(c, template, page)
        else:
            for x,y in ((7,7),(w-7,7),(7,h-7),(w-7,h-7)):
                c.rect((x-2)*mm,(h-y-2)*mm,4*mm,4*mm,fill=1,stroke=0)
        if page==1:
            try:
                standard_notices=sheet_notices.enabled(template)
                if standard_notices:sheet_notices.fitted_notices(sheet_notices.geometry(template)[1])
            except TemplateValidationError:
                if strict:raise
                standard_notices=False
            c.setFont(FONT,8 if standard_notices else 9)
            baseline=(h-(33 if standard_notices else 39))*mm
            if template.get('statistics_layout') == 1:
                baseline = (h-32)*mm
                pitch = min(54, (title_width-6)/2)
                for index, label in enumerate(('姓名', '班级')):
                    x = 15 + index*pitch
                    c.drawString(x*mm, baseline, label)
                    c.line((x+9)*mm, baseline-1, (x+pitch-3)*mm, baseline-1)
            elif template.get('column_frame') and is_v4(template):
                info_fields = (('学校', 0.28), ('班级', 0.16), ('姓名', 0.18), ('考号', 0.22), ('考场', 0.16))
                total_w = title_width - 6
                cursor = 15.0
                for label, ratio in info_fields:
                    seg = total_w * ratio
                    c.drawString(cursor * mm, baseline, label)
                    c.line((cursor + 6.5) * mm, baseline - 1, (cursor + seg - 2.0) * mm, baseline - 1)
                    cursor += seg
            elif template.get('column_frame'):
                field_width=min(40,(title_width-6)/3)*mm
                for index,label in enumerate(('姓名','班级','考场')):
                    x=15*mm+index*field_width
                    c.drawString(x,baseline,label)
                    c.line(x+7*mm,baseline-1,x+field_width-2*mm,baseline-1)
            else:c.drawString(15*mm,baseline,'姓名：____________  班级：____________  考场：____________')
            candidate = statistics_sheet.uses_candidate_number(template)
            if candidate:
                _draw_candidate_grid(c, template, h, standard_notices=standard_notices)
            if standard_notices:sheet_notices.draw(c,template)
        from .objective_groups import format_number_ranges, subjective_note_extra_height
        objective_groups=[g for g in (template.get('objective_groups') or []) if isinstance(g,dict)]
        group_ids={g.get('id') for g in objective_groups if g.get('id')}
        for grp in objective_groups:
            if int(grp.get('page',1) or 1)!=page:continue
            gx,gy,gw,gh=(float(grp.get(k,0) or 0) for k in ('x','y','width','height'))
            if gw<=0 or gh<=0:continue
            c.saveState()
            c.setFillColorRGB(1,1,1);c.setStrokeGray(0);c.setLineWidth(.2*mm)
            c.rect(gx*mm,(h-gy-gh)*mm,gw*mm,gh*mm,fill=1,stroke=1)
            c.setFillColorRGB(0,0,0)
            members=[q for q in template.get('questions',[]) if q.get('type')!='subjective' and q.get('choice_group')==grp.get('id')]
            num_range=format_number_ranges(q.get('number') for q in members) or '选择题组'
            grp_note=' '.join(str(grp.get('note') or '').split())
            if grp_note:
                _draw_header_note(
                    c,h,gx+1.2,gy+3.9,num_range,grp_note,max(12.0,gw-2.4),
                    typo['objective_number_size'],8.5,typo['objective_number_font'],typo['note_font']
                )
            elif not members and not strict:
                c.setFillGray(.45);c.setFont(FONT,8.5)
                c.drawCentredString((gx+gw/2)*mm,(h-gy-gh/2-1)*mm,'空选择题组（请在左侧添加选择题）')
            c.restoreState()
        major_frames={}
        for question in template.get('questions',[]):
            shared_major=question.get('_shared_major_frame')
            in_managed_group=question.get('type')!='subjective' and question.get('choice_group') in group_ids
            q_regions = question.get('regions') or []
            auto_dist_html = None
            if question.get('type') == 'subjective' and not question.get('parts') and len(q_regions) > 1 and any(isinstance(r, dict) and r.get('auto_split') for r in q_regions[1:]):
                from .subjective_layout import distribute_auto_split_html
                try:
                    auto_dist_html = distribute_auto_split_html(question, q_regions, template, background_id=background_id, strict=strict)
                except Exception:
                    if strict:
                        raise
                    auto_dist_html = None
            for region_index,region in enumerate(q_regions):
                if not isinstance(region,dict) or not all(isinstance(region.get(k),(int,float)) and math.isfinite(region[k]) for k in ('page','x','y','width','height')):
                    if strict:raise TemplateValidationError('答题区坐标无效')
                    continue
                if int(region['page'])!=page: continue
                x,y,rw,rh=(region[k] for k in ('x','y','width','height'))
                c.setFont(FONT,9)
                if question['type']!='subjective':
                    c.setFillColorRGB(1,1,1);c.rect(x*mm,(h-y-rh)*mm,rw*mm,rh*mm,fill=1,stroke=0);c.setFillColorRGB(0,0,0)
                tight=question.get('choice_style')=='compact'
                bracket=question['type']!='subjective' and question.get('choice_style') in ('bracket','compact')
                rcfg = None
                if question['type'] == 'subjective':
                    from .subjective_layout import resolve_region_config
                    rcfg = resolve_region_config(question, region, region_index, background_id=background_id)
                subj_style = (rcfg['style'] if rcfg is not None else question.get('style','none' if background_id else 'line')) if question['type']=='subjective' else None
                defer_subj_frame = (
                    question['type'] == 'subjective'
                    and subj_style == 'line'
                    and (rcfg['line_fill'] if rcfg is not None else question.get('line_fill') is True)
                )
                if shared_major:
                    key=(shared_major,round(x,1))
                    box=major_frames.get(key)
                    major_frames[key]=(
                        min(box[0],x),min(box[1],y),max(box[2],x+rw),max(box[3],y+rh)
                    ) if box else (x,y,x+rw,y+rh)
                elif not bracket and not in_managed_group and not defer_subj_frame:
                    c.setLineWidth(1)
                    c.rect(x*mm,(h-y-rh)*mm,rw*mm,rh*mm)
                if bracket:c.setFont('Helvetica',2.8*mm)
                is_auto_cont = bool(rcfg['is_auto_cont']) if rcfg is not None else False
                show_num = bool(rcfg['show_number']) if rcfg is not None else True
                if question['type'] == 'subjective' and show_num:
                    from .merged_questions import label as _question_label
                    number = question.get('print_label') or _question_label(question)
                elif question['type'] != 'subjective':
                    number = str(question['number'])
                else:
                    number = ''
                if question['type']=='subjective' and region_index>0 and not is_auto_cont and show_num and number:
                    number='续'+number
                header_top = 6.0
                note_extra=0.0
                if question['type']=='subjective':
                    from .objective_groups import subjective_header_height
                    q_note = rcfg['note'] if rcfg is not None else ''
                    num_font=typo['subjective_number_size']
                    if show_num and question.get('print_label') and not q_note:
                        label_width=measure_text_width(number,typo['subjective_number_font'],num_font)
                        num_font=min(num_font,num_font*(rw-3)*mm/max(1,label_width))
                    if not is_auto_cont and (show_num or (q_note and q_note.strip())):
                        if q_note:
                            _draw_header_note(
                                c,h,x+1.5,y+4.1,number if show_num else '',q_note,max(12.0,rw-3.0),
                                num_font,8.5,typo['subjective_number_font'],typo['subjective_font']
                            )
                        elif number:
                            _draw_header_note(
                                c,h,x+1.0,y+4.1,number,'',max(12.0,rw-3.0),
                                num_font,8.5,typo['subjective_number_font'],typo['subjective_font']
                            )
                        header_top, note_extra = subjective_header_height(
                            show_num, number, q_note, rw,
                            num_font, typo['subjective_number_font'], typo['subjective_font'],
                        )
                    else:
                        header_top, note_extra = 2.0, 0.0
                else:
                    draw_text(
                        c,
                        (x+1)*mm,
                        (h-y-(3.2 if tight else 3.8 if bracket else 5))*mm,
                        number,
                        typo['objective_number_font'],
                        typo['objective_number_size'],
                    )
                if question['type']!='subjective':
                    for label,bx,by in bubbles(question,region):
                        if bracket:
                            c.setLineWidth(.17*mm)
                            for direction in (-1,1):
                                edge=bx+direction*(2 if tight else 4);inner=edge-direction*.5
                                path=c.beginPath();path.moveTo(inner*mm,(h-by+1.15)*mm);path.lineTo(edge*mm,(h-by+1.15)*mm);path.lineTo(edge*mm,(h-by-1.15)*mm);path.lineTo(inner*mm,(h-by-1.15)*mm);c.drawPath(path)
                            if template.get('statistics_mode'):
                                # Keep the printed letters above the ink-sampling area.
                                c.setFont('Helvetica',1.45*mm)
                                c.drawCentredString(bx*mm,(h-by+1.35)*mm,label)
                            else:
                                c.setFont('Helvetica',1.95*mm)
                                c.drawCentredString(bx*mm,(h-by-.6)*mm,label)
                            c.setLineWidth(1)
                        else:
                            c.rect((bx-2)*mm,(h-by-1.5)*mm,4*mm,3*mm)
                            c.setFont('Helvetica',6); c.drawCentredString(bx*mm,(h-by-.8)*mm,label)
                else:
                    from .subjective_layout import trim_note_html
                    c.setStrokeColorRGB(.7,.7,.7)
                    style = rcfg['style'] if rcfg is not None else question.get('style','none' if background_id else 'line')
                    raw_seg_html = (
                        auto_dist_html[region_index]
                        if auto_dist_html is not None
                        else (rcfg['content_html'] if rcfg is not None else ('' if is_auto_cont else question.get('content_html', '')))
                    )
                    trimmed_html = trim_note_html(raw_seg_html)
                    rich_failed = False
                    if trimmed_html:
                        try:
                            text_height=rich_layout(trimmed_html,max(1.0,(rw-2*inset_x))*mm,max(0.0,(rh-header_top-2.0-note_extra))*mm,**text_options,allow_overflow=not strict)/mm
                            desired_top_pad = subjective_rich_top_pad_mm(trimmed_html, text_options['font_size'], text_options['leading'])
                            avail_rich_h = max(0.0, rh - header_top - 2.5 - note_extra)
                            rich_top_pad = min(desired_top_pad, max(0.0, avail_rich_h - text_height))
                        except Exception:
                            if strict:raise
                            rich_failed = True
                            text_height = 0
                            rich_top_pad = 0.0
                            _record_warning(warnings, f"第{question.get('print_label') or question.get('number')}题富文本预览已降级")
                    else:
                        text_height=0
                        rich_top_pad=0.0
                    use_line_fill = (style == 'line' and (rcfg['line_fill'] if rcfg is not None else question.get('line_fill') is True))
                    r_img_id = rcfg['image_asset_id'] if rcfg is not None else question.get('image_asset_id')
                    r_img_box = rcfg['image_box'] if rcfg is not None else question.get('image_box')
                    r_img_h = rcfg['image_height'] if rcfg is not None else question.get('image_height', 25)
                    has_first_image = (not is_auto_cont) and bool(r_img_id)
                    custom_img_box = (
                        r_img_box
                        if has_first_image and isinstance(r_img_box,dict) and all(isinstance(r_img_box.get(k),(int,float)) for k in ('x','y','width','height'))
                        else None
                    )
                    line_pad = 1.2 if style == 'line' else 2.5
                    image_height = 0 if (not has_first_image or custom_img_box) else min(max(0.0,rh-header_top-line_pad-note_extra),r_img_h)
                    area_top=y+header_top+note_extra+rich_top_pad+text_height
                    body_bottom=y+rh-(1.2 if style=='line' else 1.5)-(image_height if not use_line_fill else 0)
                    raw_lsp = rcfg['line_spacing'] if rcfg is not None else question.get('line_spacing', 8.5)
                    spacing = max(5.0, min(20.0, float(raw_lsp))) if isinstance(raw_lsp, (int, float)) and math.isfinite(raw_lsp) else 8.5
                    if style=='line' and use_line_fill:
                        fill_top = y + header_top + note_extra
                        fill_bottom = y + rh - 1.2
                        c.setLineWidth(0.5)
                        ly = fill_top + spacing
                        while ly <= fill_bottom + 0.05:
                            c.line((x+inset_x)*mm,(h-ly)*mm,(x+rw-inset_x)*mm,(h-ly)*mm)
                            ly += spacing
                        c.setLineWidth(1)
                    elif style=='line' and area_top<body_bottom:
                        region_lines=rcfg['lines'] if rcfg is not None else region.get('lines')
                        lines=int(region_lines if region_lines is not None else question.get('lines',max(1,int((body_bottom-area_top)/spacing))))
                        if strict and not 0<=lines<=100:raise ValueError('横线行数应为0至100')
                        lines=max(0,min(100,lines))
                        if lines > 0:
                            step = spacing if area_top + lines * spacing <= body_bottom + 0.05 else (body_bottom - area_top) / lines
                            c.setLineWidth(0.5)
                            for idx in range(1,lines+1):
                                ly=area_top+step*idx
                                c.line((x+inset_x)*mm,(h-ly)*mm,(x+rw-inset_x)*mm,(h-ly)*mm)
                            c.setLineWidth(1)
                    elif style=='grid':
                        cell=float(rcfg['cell_size'] if rcfg is not None else question.get('cell_size',8))
                        if strict and not 4<=cell<=20:raise ValueError('作文格大小应为4至20毫米')
                        cell=max(4.0,min(20.0,cell))
                        grid_top=y+header_top+0.5+note_extra+rich_top_pad+text_height
                        cols=max(0,int((rw-2*inset_x)/cell));rows=max(0,int((body_bottom-grid_top+0.8)/cell) if template.get('column_frame') or text_height or note_extra or has_first_image else int((rh-header_top-2.0)/cell))
                        if rows > 0 and cols > 0:
                            c.setLineWidth(0.5)
                            gx0 = x + inset_x
                            gx1 = gx0 + cols * cell
                            gy0 = grid_top
                            gy1 = grid_top + rows * cell
                            for row in range(rows + 1):
                                ly = gy0 + row * cell
                                c.line(gx0 * mm, (h - ly) * mm, gx1 * mm, (h - ly) * mm)
                            for col in range(cols + 1):
                                lx = gx0 + col * cell
                                c.line(lx * mm, (h - gy0) * mm, lx * mm, (h - gy1) * mm)
                            c.setLineWidth(1)
                    c.setStrokeColorRGB(0,0,0)
                    if trimmed_html:
                        if use_line_fill and not rich_failed and text_height > 0:
                            mask_y0 = max(y + 0.4, y + header_top + note_extra - 0.3)
                            mask_h = min(max(0.0, rh - (mask_y0 - y) - 0.4), rich_top_pad + text_height + 1.2)
                            if mask_h > 0.2:
                                c.saveState()
                                c.setFillColorRGB(1, 1, 1)
                                c.rect((x + max(0.4, inset_x - 0.8)) * mm, (h - mask_y0 - mask_h) * mm, max(1.0, rw - 2 * max(0.4, inset_x - 0.8)) * mm, mask_h * mm, fill=1, stroke=0)
                                c.restoreState()
                        if rich_failed:
                            _draw_preview_fallback(c, h, x, y + header_top + note_extra, rw, max(4.0, rh - header_top - note_extra), '该题富文本预览异常，请检查内容或区宽')
                        else:
                            try:
                                rich_layout(trimmed_html,max(1.0,(rw-2*inset_x))*mm,max(0.0,(rh-header_top-2.5-note_extra-rich_top_pad-image_height))*mm,c,(x+inset_x)*mm,(h-y-header_top-note_extra-rich_top_pad)*mm,**text_options,allow_overflow=not strict)
                            except Exception:
                                if strict:raise
                                _record_warning(warnings, f"第{question.get('print_label') or question.get('number')}题富文本预览已降级")
                                _draw_preview_fallback(c, h, x, y + header_top + note_extra, rw, max(4.0, rh - header_top - note_extra), '该题富文本预览异常，请检查内容或区宽')
                    if has_first_image:
                        from .storage import materialize
                        asset=None
                        try:asset=materialize('assets/'+r_img_id+'.png')
                        except FileNotFoundError:
                            if strict:raise ValueError('题卡插图不存在')
                        if asset is not None and asset.exists():
                            try:
                                if custom_img_box:
                                    ix=max(0.0,min(float(rw)-4.0,float(custom_img_box['x'])))
                                    iy=max(0.0,min(float(rh)-4.0,float(custom_img_box['y'])))
                                    iw=max(4.0,min(float(rw)-ix,float(custom_img_box['width'])))
                                    ih=max(4.0,min(float(rh)-iy,float(custom_img_box['height'])))
                                    if use_line_fill:
                                        mx = max(0.4, ix - 1.0)
                                        my = max(0.4, iy - 1.0)
                                        mw = max(1.0, min(rw - 0.4, ix + iw + 1.0) - mx)
                                        mh = max(1.0, min(rh - 0.4, iy + ih + 1.0) - my)
                                        c.saveState(); c.setFillColorRGB(1, 1, 1)
                                        c.rect((x + mx) * mm, (h - (y + my + mh)) * mm, mw * mm, mh * mm, fill=1, stroke=0)
                                        c.restoreState()
                                    c.drawImage(str(asset),(x+ix)*mm,(h-(y+iy+ih))*mm,width=iw*mm,height=ih*mm,preserveAspectRatio=True,anchor='c',mask='auto')
                                else:
                                    ih = max(1.0,min(max(1.0,rh-header_top-2.5-note_extra),r_img_h))
                                    if use_line_fill:
                                        mx = max(0.4, 1.0)
                                        mw = max(1.0, rw - 2 * mx)
                                        my = max(0.4, rh - 1.5 - ih - 1.0)
                                        mh = min(rh - 0.4 - my, ih + 1.6)
                                        c.saveState(); c.setFillColorRGB(1, 1, 1)
                                        c.rect((x + mx) * mm, (h - (y + my + mh)) * mm, mw * mm, mh * mm, fill=1, stroke=0)
                                        c.restoreState()
                                    c.drawImage(str(asset),(x+1.5)*mm,(h-y-rh+1.5)*mm,width=max(1.0,(rw-3))*mm,height=ih*mm,preserveAspectRatio=True,anchor='c',mask='auto')
                            except Exception:
                                if strict:raise
                                _record_warning(warnings, f"第{question.get('print_label') or question.get('number')}题插图异常，已跳过")
                    if use_line_fill and not shared_major and not bracket and not in_managed_group:
                        c.setStrokeColorRGB(0, 0, 0)
                        c.setLineWidth(1)
                        c.rect(x*mm,(h-y-rh)*mm,rw*mm,rh*mm)
        if major_frames:
            c.saveState()
            c.setStrokeGray(0)
            c.setLineWidth(1)
            for left,top,right,bottom in major_frames.values():
                c.rect(left*mm,(h-bottom)*mm,(right-left)*mm,(bottom-top)*mm)
            c.restoreState()
        if template.get('column_frame'):
            sheet_style.draw_choice_frames(c,template,page,h,panels(template),w)
        printed_forbidden = forbidden_regions(template, page)
        sheet_style.draw_shared_choice_frames(c, template, page, h, panels(template), w, printed_forbidden)
        if sheet_style.enabled(template):
            c.saveState();c.setStrokeGray(.45);c.setLineWidth(.25*mm)
            count=panels(template);pw=(w-24-(count-1)*8)/count
            if template.get('column_frame'):
                c.setStrokeColorRGB(.73,.36,.32)
                frame_bottom = 10.0 if is_v4(template) else 8.0
                for panel in range(count):
                    left=12+panel*(pw+8)
                    top=sheet_style.body_top(template,page,panel)-(2 if page==1 and panel==0 else 2.5)
                    c.roundRect((left-0.8)*mm,frame_bottom*mm,(pw+1.6)*mm,(h-top-frame_bottom)*mm,2.0*mm)
            else:
                for left,top,right,bottom in major_frames.values():
                    c.roundRect((left-0.4)*mm,(h-bottom-0.4)*mm,(right-left+0.8)*mm,(bottom-top+0.8)*mm,1.2*mm)
                for q in template.get('questions',[]):
                    if q['type']!='subjective' or q.get('_shared_major_frame'):continue
                    for r in q['regions']:
                        if r['page']==page:c.roundRect((r['x']-0.4)*mm,(h-r['y']-r['height']-0.4)*mm,(r['width']+0.8)*mm,(r['height']+0.8)*mm,1.2*mm)
            size=min(8.5,(pw-4)*mm/pdfmetrics.stringWidth(sheet_style.FOOTER,FONT,1))
            c.setFillGray(.25);c.setFont(FONT,size)
            footer_y = 11.4 if is_v4(template) else 9.5
            for panel in range(count):c.drawCentredString((12+panel*(pw+8)+pw/2)*mm,footer_y*mm,sheet_style.FOOTER)
            c.restoreState()
        from .subjective_layout import is_overlay_note, trim_note_html
        for note in template.get('print_notes',[]):
            if note.get('page')==page and not is_overlay_note(note):
                trimmed = trim_note_html(note.get('html', ''))
                if trimmed:
                    try:
                        rich_layout(trimmed,max(1.0,note['width'])*mm,max(0.0,note['height'])*mm,c,note['x']*mm,(h-note['y'])*mm,**note_options,allow_overflow=not strict)
                    except Exception:
                        if strict:raise
                        _record_warning(warnings, f'第{page}面版面文字预览已降级')
                        _draw_preview_fallback(c, h, note['x'], note['y'], note['width'], note['height'], '版面文字预览异常')
        for area in printed_forbidden:
            x,y,rw,rh=(area[k] for k in ('x','y','width','height'))
            c.saveState();c.setStrokeGray(.7);c.setLineWidth(.15*mm);c.setDash(2,2)
            c.rect(x*mm,(h-y-rh)*mm,rw*mm,rh*mm)
            c.setDash();c.setStrokeGray(.88)
            c.line(x*mm,(h-y)*mm,(x+rw)*mm,(h-y-rh)*mm);c.line(x*mm,(h-y-rh)*mm,(x+rw)*mm,(h-y)*mm)
            label='该区域禁止答题';font_size=min(11,(rw-4)*mm/8);label_width=pdfmetrics.stringWidth(label,FONT,font_size)
            c.setFillGray(1);c.rect((x+rw/2)*mm-label_width/2-3,(h-y-rh/2)*mm-4,label_width+6,font_size+4,fill=1,stroke=0)
            c.setFillGray(.35);c.setFont(FONT,font_size);c.drawCentredString((x+rw/2)*mm,(h-y-rh/2)*mm,label);c.restoreState()
        if manual_binding(template) or any(q.get('choice_style') in ('bracket','compact') for q in template.get('questions',[])):
            if manual_binding(template):
                gray_y = 4.6 if is_v4(template) else (h - 7.5)
                for index,gray in enumerate((255,192,128,64,0)):
                    c.setFillGray(gray/255);c.rect((w-44+index*5)*mm,gray_y*mm,4*mm,1.5*mm,fill=1,stroke=0)
                c.setFillGray(0)
            else:
                c.setFillGray(1);c.rect(12*mm,26*mm,98*mm,12*mm,fill=1,stroke=0);c.setFillGray(0)
                c.setFont(FONT,8);c.drawString(12*mm,30*mm,'灰度校准 · 请勿填涂')
                for index,gray in enumerate((255,192,128,64,0)):
                    c.setFillGray(gray/255);c.rect((62+index*8)*mm,29*mm,6*mm,5*mm,fill=1,stroke=0)
                    c.setFillGray(0);c.setLineWidth(.12*mm);c.rect((62+index*8)*mm,29*mm,6*mm,5*mm,fill=0,stroke=1)
            c.setLineWidth(1)
        overlay_notes=[note for note in template.get('print_notes',[]) if note.get('page')==page and is_overlay_note(note)]
        if overlay_notes:
            c.saveState()
            c.setFillGray(0)
            c.setStrokeGray(0)
            for note in overlay_notes:
                trimmed = trim_note_html(note.get('html', ''))
                if trimmed:
                    try:
                        c.saveState()
                        c.setFillColorRGB(1, 1, 1)
                        c.rect((note['x'] + 0.4) * mm, (h - note['y'] - note['height']) * mm, max(1.0, note['width'] - 0.8) * mm, note['height'] * mm, fill=1, stroke=0)
                        c.restoreState()
                        rich_layout(trimmed,max(1.0,note['width'])*mm,max(0.0,note['height'])*mm,c,note['x']*mm,(h-note['y'])*mm,**note_options,allow_overflow=not strict)
                    except Exception:
                        if strict:raise
                        _record_warning(warnings, f'第{page}面版面文字预览已降级')
                        _draw_preview_fallback(c, h, note['x'], note['y'], note['width'], note['height'], '版面文字预览异常')
            c.restoreState()
        if stamp_text:
            _draw_export_stamp(c, w, stamp_text, v4=(native_fid_mode == 'v4' and is_v4(template)))
        c.showPage()
    c.save()
    return output.getvalue()
