"""A single scoring item may print several individually numbered prompts."""
import math

from .identifiers import InvalidIdentifier, canonical
from .question_numbers import format_number_ranges, is_valid_question_number, question_number_str, question_sort_key
from .scoring import cents
from .template_errors import TemplateValidationError

PRINT_FIELDS=('number','points','style','lines','cell_size','content_html','image_asset_id','image_height','image_box','print_label','note','show_number')
BLOCK_FIELDS=(*PRINT_FIELDS[2:], 'print_label', 'note', 'show_number')


def label(question):
    if question.get('_pool_label'):
        return question['_pool_label']
    group_items=question.get('group_items')
    if isinstance(group_items, list) and len(group_items) >= 2:
        return format_number_ranges([item.get('number') for item in group_items], range_sep='～') or str(question.get('number', ''))
    parts=question.get('parts')
    if not parts:return str(question['number'])
    return format_number_ranges([p.get('number') for p in parts], range_sep='～') or str(question.get('number', ''))


def _validate_print_label(value):
    if not isinstance(value,str) or not 1<=len(value.strip())<=64 or any(ord(char)<32 for char in value):
        raise TemplateValidationError('印刷题号应为1至64个可见字符')


def _validate_note(value):
    if value is None:
        return
    if not isinstance(value,str) or len(value)>500 or any(ord(char)<32 and char not in ('\n','\r','\t') for char in value):
        raise TemplateValidationError('说明文字应为500字以内有效文字')


def _validate_block(part):
    if 'print_label' in part:
        _validate_print_label(part['print_label'])
    if 'note' in part:
        _validate_note(part['note'])
    style=part.get('style','line')
    if style not in ('line','grid','rich','none'):
        raise TemplateValidationError('大题答题区样式无效')
    if style=='line' and 'lines' in part and (type(part['lines']) is not int or not 1<=part['lines']<=100):
        raise TemplateValidationError('横线行数应为1至100')
    if style=='grid' and (type(part.get('cell_size',8)) not in (int,float) or not 4<=part.get('cell_size',8)<=20):
        raise TemplateValidationError('作文格大小应为4至20毫米')
    if 'content_html' in part and not isinstance(part['content_html'],str):
        raise TemplateValidationError('大题富文本内容应为文字')
    if part.get('image_asset_id'):
        try:
            canonical(part['image_asset_id'])
        except InvalidIdentifier:
            raise TemplateValidationError('图片编号必须是标准小写UUID') from None
        height=part.get('image_height',25)
        if type(height) not in (int,float) or not math.isfinite(height) or height<=0:
            raise TemplateValidationError('插图高度应为有限正数')
        if (box:=part.get('image_box')) is not None:
            if (not isinstance(box,dict) or any(type(box.get(k)) not in (int,float) or not math.isfinite(box[k])
                for k in ('x','y','width','height')) or min(box['x'],box['y'])<0 or min(box['width'],box['height'])<=0):
                raise TemplateValidationError('插图位置或尺寸无效')


def print_blocks(question):
    """Expand print-only areas while retaining the original scoring identity."""
    if 'print_label' in question:
        _validate_print_label(question['print_label'])
    if 'note' in question:
        _validate_note(question['note'])
    if 'print_parts' not in question:
        yield question
        return
    parts=question['print_parts']
    if question.get('type')!='subjective' or 'parts' in question or not isinstance(parts,list) or not 1<=len(parts)<=64:
        raise TemplateValidationError('大题印刷区应包含1至64项主观作答区')
    if any(not isinstance(part,dict) or set(part)-set(BLOCK_FIELDS) for part in parts):
        raise TemplateValidationError('大题印刷区只接受印刷字段')
    regions=question.get('regions',[])
    if not isinstance(regions,list) or any(not isinstance(r,dict) or type(r.get('print_part')) is not int
        or not 1<=r['print_part']<=len(parts) for r in regions):
        raise TemplateValidationError('答题区缺少所属大题印刷序号')
    base={k:v for k,v in question.items() if k not in BLOCK_FIELDS and k not in ('print_parts','regions')}
    for index,part in enumerate(parts,1):
        _validate_block(part)
        matched=[region for region in regions if region['print_part']==index]
        if not matched:
            raise TemplateValidationError(f'第{question["number"]}题缺少第{index}项印刷作答区')
        item={**base,**part,'regions':matched}
        if len(parts)>1:
            item['_shared_major_frame']=question['id']
        if index==1 and 'print_label' in question:
            item.setdefault('print_label',question['print_label'])
        if index==1 and 'note' in question:
            item.setdefault('note',question['note'])
        yield item


def print_questions(template):
    for q in template.get('questions',[]):
        if 'print_parts' in q:
            yield from print_blocks(q)
            continue
        if 'parts' not in q:
            yield from print_blocks(q)
            continue
        parts=q['parts']
        if q.get('type')!='subjective' or not isinstance(parts,list) or len(parts)<2:
            raise TemplateValidationError('合并题目至少包含两道主观题')
        if any(not isinstance(p,dict) or not is_valid_question_number(p.get('number')) for p in parts):
            raise TemplateValidationError('合并题目的子题号无效')
        numbers=[p['number'] for p in parts]
        keys=[question_number_str(n) for n in numbers]
        if len(keys)!=len(set(keys)) or numbers!=sorted(numbers,key=question_sort_key) or question_number_str(numbers[0])!=question_number_str(q.get('number')):
            raise TemplateValidationError('合并题目的题号应唯一并按顺序排列')
        regions=q.get('regions',[])
        if any(not isinstance(r,dict) or question_number_str(r.get('part_number')) not in keys for r in regions):
            raise TemplateValidationError('答题区缺少所属子题号')
        if any(cents(p.get('points',0))<=0 for p in parts):
            raise TemplateValidationError('合并题目的各子题分值应为正数')
        if sum(cents(p['points']) for p in parts)!=cents(q.get('points',0)):
            raise TemplateValidationError('合并题目的满分应等于各题满分之和')
        for p in parts:
            item={k:v for k,v in q.items() if k not in PRINT_FIELDS and k!='parts'}
            item.update({k:p[k] for k in PRINT_FIELDS if k in p})
            item['regions']=[r for r in regions if question_number_str(r.get('part_number'))==question_number_str(p['number'])]
            yield item
