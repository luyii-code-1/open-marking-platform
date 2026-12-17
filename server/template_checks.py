"""Shared draft/print/publish checks for answer-sheet definitions."""
from decimal import Decimal, InvalidOperation
import math
from . import paper
from .question_numbers import is_major_question_number, is_valid_question_number, question_number_str, question_sort_key
from .scoring import cents
from .review_layout import frame_errors
from .subject_sections import validate_subject_sections
from .template_errors import TemplateValidationError


def _has_at_most_two_decimals(value) -> bool:
    if isinstance(value, bool):
        return False
    try:
        dec = Decimal(str(value))
    except (InvalidOperation, ValueError, TypeError):
        return False
    if not dec.is_finite():
        return False
    exp = dec.normalize().as_tuple().exponent
    return not isinstance(exp, int) or exp >= -2


def _layout_issues(template):
    try:
        paper.validate(template)
    except TemplateValidationError as error:
        return [error.public_message]
    except (ValueError, TypeError, KeyError, OverflowError, AttributeError):
        return ['题卡版式配置无效']
    return []


def issues(template,complete=False,*,require_answers=True):
    errors=[]
    if template.get('paper') not in ('A3','A4'):errors.append('纸型应为A3或A4')
    if type(template.get('sides')) is not int or template['sides'] not in (1,2):errors.append('请选择单面或双面')
    if not isinstance(template.get('name'),str) or not template['name'].strip():errors.append('请填写题卡标题')
    if template.get('notice_template','none') not in ('none','standard-v1'):errors.append('内置须知模板无效')
    if template.get('notice_layout',1) not in (1,2):errors.append('须知排版无效')
    if template.get('print_style') not in (None,'standard-v2'):errors.append('印刷版式无效')
    if type(template.get('column_frame',False)) is not bool:errors.append('分栏底版设置无效')
    for bool_key, bool_label in (
        ('auto_split_across_pages', '自动截断跨页设置无效'),
        ('auto_forbidden_regions', '自动添加禁答区设置无效'),
    ):
        if bool_key in template and template[bool_key] is not None and type(template[bool_key]) is not bool:
            errors.append(bool_label)
    if 'typography' in template and template['typography'] is not None:
        try:
            paper.validate_typography(template['typography'])
        except TemplateValidationError as error:
            errors.append(error.public_message)
    questions=template.get('questions',[])
    if not isinstance(questions,list) or any(not isinstance(q,dict) for q in questions):return errors+['题目应为对象列表']
    if complete and not questions:errors.append('至少创建一道题')
    if template.get('statistics_sheet') or template.get('statistics_mode'):
        if len(questions)>150:
            return errors+['统计题卡最多支持 150 道题']
        numbers=set()
        for q in questions:
            number,options,title=q.get('number'),q.get('options'),q.get('title','')
            if type(number) is not int or number<1 or number in numbers:
                return errors+['统计题号应为互不重复的正整数']
            numbers.add(number)
            if (q.get('type') not in ('single','multiple') or type(options) is not int or not 2<=options<=26
                    or not isinstance(title,str) or len(title)>64 or any(ord(c)<32 for c in title)):
                return errors+[f'第 {number} 题需设置单选或多选、2 至 26 个选项及 64 字以内的题目说明']
            if template.get('statistics_mode') and complete and len(q.get('regions', [])) != 1:
                errors.append(f'请为第 {number} 题设置一个答题区域')
        if (template.get('external_sheet') or template.get('statistics_mode')) and not errors:
            errors.extend(_layout_issues(template))
        return errors
    if any('parts' in q for q in questions):
        from .merged_questions import print_questions
        try:
            expanded=[block for q in questions for block in
                      (print_questions({'questions':[q]}) if 'parts' in q else [q])]
            errors.extend(issues({**template,'questions':expanded},complete,require_answers=require_answers))
        except TemplateValidationError as error:
            errors.append(error.public_message)
        except (ValueError, TypeError, KeyError, InvalidOperation):
            errors.append('合并题目配置无效')
    numbers=set()
    for index,q in enumerate(questions,1):
        label=f"第{q.get('number',index)}题："
        number=q.get('number')
        if not is_valid_question_number(number):errors.append(label+'题号应为正整数或小数形式（如 1.1）')
        elif question_number_str(number) in numbers:errors.append(label+'题号重复')
        else:numbers.add(question_number_str(number))
        if 'show_number' in q and q['show_number'] is not None and type(q['show_number']) is not bool:
            errors.append(label+'显示题号设置无效')
        if 'note' in q and q['note'] is not None:
            note_val=q['note']
            if not isinstance(note_val,str) or len(note_val)>500 or any(ord(c)<32 and c not in ('\n','\r','\t') for c in note_val):
                errors.append(label+'说明文字应为500字以内有效文字')
        if q.get('type') not in ('single','multiple','subjective'):errors.append(label+'题型无效')
        regions=q.get('regions',[])
        if not isinstance(regions,list) or any(not isinstance(r,dict) for r in regions):errors.append(label+'答题区应为区域列表')
        elif complete and not regions:errors.append(label+'请设置答题区域')
        try:
            if not _has_at_most_two_decimals(q.get('points', 0)):
                raise ValueError()
            points=cents(q.get('points',0))
            if points<0 or (complete and points==0):raise ValueError()
        except (ValueError,TypeError,InvalidOperation,OverflowError):errors.append(label+'分值应为最多两位小数的有限正数');points=None
        if q.get('group_items') is not None:
            gitems = q['group_items']
            if q.get('type') != 'subjective' or 'parts' in q or not isinstance(gitems, list) or len(gitems) < 2:
                errors.append(label+'主观题组至少包含两道主观小题')
            else:
                gnums = []
                gpts_sum = 0
                valid_gitems = True
                for gi in gitems:
                    if not isinstance(gi, dict) or not is_valid_question_number(gi.get('number')):
                        errors.append(label+'主观题组内含无效小数或整数题号')
                        valid_gitems = False
                        break
                    gnums.append(gi['number'])
                    try:
                        gp = cents(gi.get('points', 0))
                        if gp <= 0:
                            raise ValueError()
                        gpts_sum += gp
                    except (ValueError, TypeError, InvalidOperation, OverflowError):
                        errors.append(label+'主观题组各小题分值应为有限正数')
                        valid_gitems = False
                        break
                if valid_gitems:
                    is_draft = template.get('status', 'draft') == 'draft'
                    if is_draft and any(not is_major_question_number(n) for n in gnums):
                        errors.append(label+'主观题组仅用于大题间合组给分（请使用正整数题号）；大题内小问请配置「得分点」')
                    gkeys = [question_number_str(n) for n in gnums]
                    if len(gkeys) != len(set(gkeys)) or gnums != sorted(gnums, key=question_sort_key):
                        errors.append(label+'主观题组的小题号应唯一并按自然顺序排列')
                    elif question_number_str(gnums[0]) != question_number_str(number):
                        errors.append(label+'主观题组主框题号应与首个小题号一致')
                    elif points is not None and gpts_sum != points:
                        errors.append(label+'主观题组总分应等于各小题满分之和')
                    for gk in gkeys[1:]:
                        if gk in numbers:
                            errors.append(label+f'题组内小题号 {gk} 与其他题目重复')
                            break
                        numbers.add(gk)
        if q.get('scoring_points') is not None:
            sp_list = q['scoring_points']
            if q.get('type') != 'subjective' or 'parts' in q or q.get('group_items') is not None:
                errors.append(label+'仅普通主观大题支持配置得分点')
            elif not isinstance(sp_list, list) or not 1 <= len(sp_list) <= 50:
                errors.append(label+'得分点应为 1 至 50 项')
            else:
                seen_sp_ids = set()
                seen_sp_labels = set()
                sp_sum = 0
                for sp_idx, sp in enumerate(sp_list, 1):
                    if not isinstance(sp, dict):
                        errors.append(label+f'第 {sp_idx} 个得分点配置无效')
                        break
                    sp_id = str(sp.get('id') or '').strip()
                    sp_label = str(sp.get('label') or '').strip()
                    if not 1 <= len(sp_id) <= 64 or sp_id in seen_sp_ids:
                        errors.append(label+f'第 {sp_idx} 个得分点编号无效或重复')
                        break
                    if not 1 <= len(sp_label) <= 64 or any(ord(c) < 32 for c in sp_label) or sp_label in seen_sp_labels:
                        errors.append(label+f'得分点名称“{sp_label or sp_idx}”无效或重复')
                        break
                    seen_sp_ids.add(sp_id)
                    seen_sp_labels.add(sp_label)
                    try:
                        if not _has_at_most_two_decimals(sp.get('max_points', 0)):
                            raise ValueError()
                        sp_pts = cents(sp.get('max_points', 0))
                        if sp_pts <= 0:
                            raise ValueError()
                        sp_step_val = sp.get('step', q.get('step', 0.5))
                        if not _has_at_most_two_decimals(sp_step_val):
                            raise ValueError()
                        sp_step = cents(sp_step_val)
                        if sp_step <= 0 or sp_pts % sp_step != 0:
                            raise ValueError()
                        sp_sum += sp_pts
                    except (ValueError, TypeError, InvalidOperation, OverflowError):
                        errors.append(label+f'得分点“{sp_label}”满分或步长无效，或满分不能被步长整除')
                        break
                else:
                    if points is not None and sp_sum != points:
                        errors.append(label+f'各得分点满分之和（{sp_sum / 100:g}）须等于本题满分（{q.get("points")}）')
        if q.get('type')=='subjective':
            if template.get('paper') in ('A3','A4'):
                errors.extend(label+error for error in frame_errors(template,q))
            if q.get('review_mode','single') not in ('single','double'):errors.append(label+'评阅方式无效')
            if q.get('review_mode')=='double':
                try:
                    threshold=cents(q.get('threshold',0))
                    inclusive=q.get('threshold_inclusive',True)
                    if type(inclusive) is not bool or threshold<0 or (not inclusive and threshold==0) or (points is not None and threshold>points):raise ValueError()
                except (ValueError,TypeError,InvalidOperation,OverflowError):errors.append(label+'最大分差应大于0且不超过满分；原有含边界规则可设0')
            if q.get('style','line') not in ('line','grid','rich','none'):errors.append(label+'答题区样式无效')
            if q.get('style','line')=='line':
                if 'lines' in q and q['lines'] is not None and (type(q['lines']) is not int or not 1<=q['lines']<=100):errors.append(label+'横线行数应为1至100')
                if 'line_fill' in q and q['line_fill'] is not None and type(q['line_fill']) is not bool:errors.append(label+'横线铺满开关无效')
                if 'line_spacing' in q and q['line_spacing'] is not None:
                    lsp = q['line_spacing']
                    if type(lsp) not in (int,float) or not math.isfinite(lsp) or not 5<=lsp<=20:
                        errors.append(label+'横线行距应为5至20毫米')
            if q.get('style')=='grid':
                cell=q.get('cell_size',8)
                if type(cell) not in (int,float) or not math.isfinite(cell) or not 4<=cell<=20:errors.append(label+'作文格大小应为4至20毫米')
            for r_idx, r in enumerate(regions, 1):
                is_auto_zero_line = bool(
                    r.get('auto_split')
                    and (r.get('split_content') or r.get('split_content_only'))
                )
                min_region_lines = 0 if is_auto_zero_line else 1
                if 'lines' in r and r['lines'] is not None and (type(r['lines']) is not int or not min_region_lines <= r['lines'] <= 100):
                    errors.append(label+f'第 {r_idx} 区域横线行数应为1至100')
                    break
                r_style = r.get('style')
                if r_style is not None and r_style not in ('line', 'grid', 'rich', 'none'):
                    errors.append(label+f'第 {r_idx} 区域样式无效')
                    break
                if 'line_fill' in r and r['line_fill'] is not None and type(r['line_fill']) is not bool:
                    errors.append(label+f'第 {r_idx} 区域横线铺满开关无效')
                    break
                if 'line_spacing' in r and r['line_spacing'] is not None:
                    rlsp = r['line_spacing']
                    if type(rlsp) not in (int, float) or not math.isfinite(rlsp) or not 5 <= rlsp <= 20:
                        errors.append(label+f'第 {r_idx} 区域横线行距应为5至20毫米')
                        break
                if 'cell_size' in r and r['cell_size'] is not None:
                    rcell = r['cell_size']
                    if type(rcell) not in (int, float) or not math.isfinite(rcell) or not 4 <= rcell <= 20:
                        errors.append(label+f'第 {r_idx} 区域作文格大小应为4至20毫米')
                        break
                if 'show_number' in r and r['show_number'] is not None and type(r['show_number']) is not bool:
                    errors.append(label+f'第 {r_idx} 区域显示题号设置无效')
                    break
                if 'note' in r and r['note'] is not None:
                    rn = r['note']
                    if not isinstance(rn, str) or len(rn) > 500 or any(ord(c) < 32 and c not in ('\n', '\r', '\t') for c in rn):
                        errors.append(label+f'第 {r_idx} 区域说明文字应为500字以内有效文字')
                        break
                if 'content_html' in r and r['content_html'] is not None and not isinstance(r['content_html'], str):
                    errors.append(label+f'第 {r_idx} 区域富文本内容应为文字')
                    break
                if r.get('image_asset_id'):
                    rih = r.get('image_height', 25)
                    if type(rih) not in (int, float) or not math.isfinite(rih) or rih <= 0:
                        errors.append(label+f'第 {r_idx} 区域插图高度应为有限正数')
                        break
                    if 'image_box' in r and r['image_box'] is not None:
                        rbox = r['image_box']
                        if not isinstance(rbox, dict) or any(type(rbox.get(k)) not in (int, float) or not math.isfinite(rbox[k]) for k in ('x', 'y', 'width', 'height')) or rbox['x'] < 0 or rbox['y'] < 0 or rbox['width'] <= 0 or rbox['height'] <= 0:
                            errors.append(label+f'第 {r_idx} 区域插图位置或尺寸无效')
                            break
            try:
                step_val = q.get('step', 0.5)
                step_cents = cents(step_val)
                if step_cents<=0:raise ValueError()
                if points is not None and points > 0 and points % step_cents != 0:
                    errors.append(label+f'满分（{q.get("points")}）不能被评分步长（{step_val}）整除，请调整步长使满分可达')
            except (ValueError,TypeError,InvalidOperation,OverflowError):errors.append(label+'评分步长应为有限正数')
        if 'content_html' in q and not isinstance(q['content_html'],str):errors.append(label+'富文本内容应为文字')
        if q.get('image_asset_id'):
            value=q.get('image_height',25)
            if type(value) not in (int,float) or not math.isfinite(value) or value<=0:errors.append(label+'插图高度应为有限正数')
            if 'image_box' in q and q['image_box'] is not None:
                box=q['image_box']
                if not isinstance(box,dict) or any(type(box.get(k)) not in (int,float) or not math.isfinite(box[k]) for k in ('x','y','width','height')) or box['x']<0 or box['y']<0 or box['width']<=0 or box['height']<=0:
                    errors.append(label+'插图位置或尺寸无效')
        if q.get('type')!='subjective':
            answers=q.get('answer',[]);count=q.get('options',4)
            rule=q.get('rule') if q.get('rule') is not None else {'mode':'exact'}
            is_single_any_of = q.get('type')=='single' and isinstance(rule,dict) and rule.get('mode')=='any_of'
            if type(count) is not int or count not in (3,4,5,6,7):errors.append(label+'选项数量应为3至7项')
            elif not isinstance(answers,list) or any(not isinstance(a,str) or a not in 'ABCDEFG'[:count] or len(a)!=1 for a in answers):errors.append(label+'标准答案含无效选项')
            elif len(set(answers))!=len(answers):errors.append(label+'标准答案重复')
            elif q.get('type')=='single' and len(answers)>1 and not is_single_any_of:errors.append(label+'单选题未开启异常模式时只能设置一个标准答案')
            elif complete and require_answers and not answers:errors.append(label+'请设置标准答案')
            if not isinstance(rule,dict) or rule.get('mode','exact') not in ('exact','any_of','partial','per_option','proportional','tiered'):errors.append(label+'给分规则无效')
            else:
                if rule.get('mode')=='any_of' and q.get('type')!='single':errors.append(label+'异常模式（任一答案给分）仅适用于单选题')
                if rule.get('wrong_action','deduct') not in ('deduct','zero'):errors.append(label+'错选处理应为扣分或整题归零')
                if rule.get('rounding','exact') not in ('exact','floor_half','floor_int','round_half','round_int'):errors.append(label+'比例给分取整方式无效')
                allowed={'mode','partial_points','correct_points','wrong_penalty','wrong_action','rounding','scores'}
                if set(rule)-allowed:errors.append(label+'含不支持的规则字段')
                for key in {'partial':('partial_points',),'per_option':('correct_points','wrong_penalty')}.get(rule.get('mode'),()):
                    try:
                        raw_val = rule.get(key,0 if key=='partial_points' else 1)
                        if not _has_at_most_two_decimals(raw_val):
                            raise ValueError()
                        value=cents(raw_val)
                        if value<0 or (key=='correct_points' and value==0):raise ValueError()
                    except (ValueError,TypeError,InvalidOperation,OverflowError):errors.append(label+key+'应为最多两位小数的非负分值')
                if rule.get('mode')=='tiered':
                    scores=rule.get('scores',{})
                    if not isinstance(scores,dict):
                        errors.append(label+'分档得分应为字典对象')
                    else:
                        for key,val in scores.items():
                            if not isinstance(key,str) or not key.isdigit() or not 1<=int(key)<=6 or str(int(key))!=key:
                                errors.append(label+'分档键应为 1 至 6 的整数文本')
                                break
                            try:
                                if type(val) is bool or not _has_at_most_two_decimals(val):raise ValueError()
                                if cents(val)<0:raise ValueError()
                            except (ValueError,TypeError,InvalidOperation,OverflowError):
                                errors.append(label+f'选对 {key} 项得分应为最多两位小数的非负分值')
                                break
    errors.extend(validate_subject_sections(template, complete=complete))
    if complete:
        obj_groups=template.get('objective_groups',[])
        if isinstance(obj_groups,list):
            for grp in obj_groups:
                if isinstance(grp,dict) and not any(q.get('type')!='subjective' and q.get('choice_group')==grp.get('id') for q in questions):
                    errors.append('存在未添加选择题的空选择题组，请添加题目或删除空题组')
                    break
    if not errors:
        errors.extend(_layout_issues(template))
    return errors


def asset_ids(template):
    backgrounds=template.get('background_assets',{})
    if not isinstance(backgrounds,dict):raise TemplateValidationError('题卡底图配置无效')
    if any(key not in [str(p) for p in range(1,template['sides']+1)] for key in backgrounds):raise TemplateValidationError('底图页码超出题卡范围')
    values=list(backgrounds.values())
    if template.get('background_asset_id'):values.append(template['background_asset_id'])
    from .merged_questions import print_questions
    values.extend(q['image_asset_id'] for q in print_questions(template) if q.get('image_asset_id'))
    if any(not isinstance(v,str) for v in values):raise TemplateValidationError('图片编号无效')
    return values
