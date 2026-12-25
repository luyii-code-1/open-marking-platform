from reportlab.pdfgen.canvas import Canvas
from .paper_fonts import FONT,font_name,is_times_family,split_latin_cjk,times_face
import base64
import copy
import math
import re
from dataclasses import dataclass
from html import escape
from html.parser import HTMLParser
from reportlab.lib.enums import TA_LEFT,TA_CENTER,TA_RIGHT,TA_JUSTIFY
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.lib.utils import ImageReader
from reportlab.pdfbase import pdfmetrics
from PIL import Image
from reportlab.platypus import Flowable,Paragraph,Table,TableStyle,Spacer
from .template_errors import TemplateValidationError


class Parser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.root=['root',{},[]];self.stack=[self.root];self.blocked=0
    def handle_starttag(self,tag,attrs):
        if tag in ('script','style','iframe','object'):self.blocked+=1
        if self.blocked:return
        node=[tag,dict(attrs),[]];self.stack[-1][2].append(node)
        if tag not in ('br','hr','img','meta','input','link'):self.stack.append(node)
    def handle_endtag(self,tag):
        if tag in ('script','style','iframe','object'):
            self.blocked=max(0,self.blocked-1);return
        if self.blocked:return
        for index in range(len(self.stack)-1,0,-1):
            if self.stack[index][0]==tag:self.stack=self.stack[:index];break
    def handle_data(self,data):
        if not self.blocked:self.stack[-1][2].append(data)


def _expand_box_shorthand(raw: str) -> tuple[str, str, str, str] | None:
    parts = str(raw or '').split()
    if len(parts) == 1:
        return (parts[0], parts[0], parts[0], parts[0])
    if len(parts) == 2:
        return (parts[0], parts[1], parts[0], parts[1])
    if len(parts) == 3:
        return (parts[0], parts[1], parts[2], parts[1])
    if len(parts) == 4:
        return (parts[0], parts[1], parts[2], parts[3])
    return None


def css(attrs):
    out = {}
    for part in attrs.get('style', '').split(';'):
        if ':' not in part:
            continue
        key, value = part.split(':', 1)
        k = key.strip().lower()
        v = value.strip()
        if k in ('margin', 'padding'):
            expanded = _expand_box_shorthand(v)
            if expanded is not None:
                for side, side_val in zip(('top', 'right', 'bottom', 'left'), expanded):
                    out[f'{k}-{side}'] = side_val
        else:
            out[k] = v
    return out


def points(value,minimum,maximum,label,*,em_size=10.0):
    raw=str(value).strip()
    if raw.lower() in ('0','auto','normal'):
        number=0.0
    else:
        match=re.fullmatch(r'([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*(pt|px|mm|em)?',raw,re.I)
        if not match:raise TemplateValidationError(label+'无效')
        unit=(match[2] or 'pt').lower()
        factor={'pt':1.0,'px':0.75,'mm':72.0/25.4,'em':float(em_size)}[unit]
        number=float(match[1])*factor
    if not minimum<=number<=maximum:raise TemplateValidationError(f'{label}须介于 {minimum:g} 与 {maximum:g} 磅之间')
    return number


def hex_color(value):
    value = str(value).strip().lower()
    if value in ('', 'transparent', 'initial', 'inherit', 'none'):
        return None
    if re.fullmatch(r'rgba\(\s*[0-9]{1,3}\s*,\s*[0-9]{1,3}\s*,\s*[0-9]{1,3}\s*,\s*0(?:\.0+)?\s*\)', value):
        return None
    named = {
        'black': '#000000', 'white': '#ffffff', 'red': '#ff0000', 'blue': '#0000ff',
        'green': '#008000', 'gray': '#808080', 'grey': '#808080', 'yellow': '#ffff00',
    }
    if value in named:
        return named[value]
    if re.fullmatch(r'#[0-9a-f]{3}', value):
        return '#' + ''.join(ch * 2 for ch in value[1:])
    if re.fullmatch(r'#[0-9a-f]{6}', value):
        return value

    # CSSOM serializes the editor's opaque hex colors as rgb().
    rgb = re.fullmatch(r'rgb\(\s*([0-9]{1,3})\s*,\s*([0-9]{1,3})\s*,\s*([0-9]{1,3})\s*\)', value)
    if not rgb:
        rgb = re.fullmatch(r'rgba\(\s*([0-9]{1,3})\s*,\s*([0-9]{1,3})\s*,\s*([0-9]{1,3})\s*,\s*1(?:\.0+)?\s*\)', value)
    if rgb:
        channels = tuple(map(int, rgb.groups()))
        if max(channels) <= 255:
            return '#' + ''.join(f'{channel:02x}' for channel in channels)
    raise TemplateValidationError('文字和底色须使用不透明的 RGB 或十六进制色值')


INLINE_PROPERTIES={'font-family','font-size','color','background-color','font-weight','font-style','text-decoration','text-decoration-line','vertical-align'}
INHERITED_PROPERTIES=INLINE_PROPERTIES|{'text-align','text-indent','data-line-leading','line-height'}

_SAFE_HTML_TAGS = {
    'p', 'div', 'span', 'br', 'hr',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del', 'sub', 'sup',
    'ul', 'ol', 'li',
    'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th',
    'font',
}
_DROP_HTML_TAGS = {
    'script', 'style', 'iframe', 'object', 'embed', 'svg', 'math',
    'noscript', 'template', 'textarea', 'title', 'head', 'meta', 'link', 'base',
}
_VOID_HTML_TAGS = {'br', 'hr'}
_SAFE_HTML_ATTRS = {
    'style', 'data-answer-line', 'data-line-leading', 'data-inline-gap',
    'data-enclosed-text', 'colspan', 'rowspan', 'align', 'type', 'start',
}
_SAFE_CSS_PROPS = INLINE_PROPERTIES | {
    'text-decoration-line', 'text-align', 'text-indent', 'line-height',
    'list-style-type',
    'width', 'min-width', 'max-width', 'height',
    'border', 'border-bottom', 'border-top', 'border-left', 'border-right', 'border-color',
    'display', 'padding', 'padding-left', 'padding-right', 'padding-top', 'padding-bottom',
    'margin', 'margin-left', 'margin-right', 'margin-top', 'margin-bottom',
}
_UNSAFE_CSS_RE = re.compile(r'url\s*\(|expression\s*\(|@import|javascript\s*:|vbscript\s*:|behavior\s*:|-moz-binding', re.I)


def _sanitize_css_value(raw: str) -> str:
    parts = []
    for decl in str(raw or '').split(';'):
        if ':' not in decl:
            continue
        prop, val = decl.split(':', 1)
        prop = prop.strip().lower()
        val = val.strip()
        if prop not in _SAFE_CSS_PROPS or not val or _UNSAFE_CSS_RE.search(val):
            continue
        parts.append(f'{prop}: {val}')
    return '; '.join(parts)


class _WhitelistSanitizer(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out: list[str] = []
        self.drop_depth = 0
        self.open_tags: list[str] = []

    def handle_starttag(self, tag, attrs):
        t = tag.lower()
        if t in _DROP_HTML_TAGS:
            if t not in ('meta', 'link', 'base'):
                self.drop_depth += 1
            return
        if self.drop_depth > 0 or t not in _SAFE_HTML_TAGS:
            return
        safe_attrs = []
        for k, v in attrs:
            key = (k or '').lower()
            val = '' if v is None else str(v)
            if key.startswith('on') or key not in _SAFE_HTML_ATTRS:
                continue
            if key == 'style':
                cleaned = _sanitize_css_value(val)
                if cleaned:
                    safe_attrs.append(f'style="{escape(cleaned, quote=True)}"')
                continue
            if key in ('colspan', 'rowspan') and not re.fullmatch(r'\d{1,3}', val.strip()):
                continue
            if key == 'align' and not re.fullmatch(r'(left|center|right|justify)', val.strip(), re.I):
                continue
            if key == 'type' and not re.fullmatch(r'(1|a|A|i|I|disc|circle|square)', val.strip()):
                continue
            if key == 'start' and not re.fullmatch(r'-?\d{1,4}', val.strip()):
                continue
            safe_attrs.append(f'{key}="{escape(val, quote=True)}"')
        attr_str = (' ' + ' '.join(safe_attrs)) if safe_attrs else ''
        self.out.append(f'<{t}{attr_str}>')
        if t not in _VOID_HTML_TAGS:
            self.open_tags.append(t)

    def handle_endtag(self, tag):
        t = tag.lower()
        if t in _DROP_HTML_TAGS:
            if t not in ('meta', 'link', 'base'):
                self.drop_depth = max(0, self.drop_depth - 1)
            return
        if self.drop_depth > 0 or t not in _SAFE_HTML_TAGS or t in _VOID_HTML_TAGS:
            return
        if t in self.open_tags:
            while self.open_tags:
                top = self.open_tags.pop()
                self.out.append(f'</{top}>')
                if top == t:
                    break

    def handle_data(self, data):
        if self.drop_depth == 0:
            self.out.append(escape(data, quote=False))

    def finish(self) -> str:
        while self.open_tags:
            self.out.append(f'</{self.open_tags.pop()}>')
        return ''.join(self.out)


def sanitize_html(raw: str | None) -> str:
    """Strictly whitelist-sanitize sheet rich text HTML for safe storage and rendering."""
    if not raw or not isinstance(raw, str):
        return ''
    parser = _WhitelistSanitizer()
    parser.feed(raw)
    parser.close()
    return parser.finish()


def sanitize_template_html(definition: dict) -> dict:
    """In-place whitelist sanitization of all HTML fields inside a template definition."""
    if not isinstance(definition, dict):
        return definition
    for note in definition.get('print_notes') or []:
        if isinstance(note, dict) and isinstance(note.get('html'), str):
            note['html'] = sanitize_html(note['html'])
    for q in definition.get('questions') or []:
        if not isinstance(q, dict):
            continue
        if isinstance(q.get('content_html'), str):
            q['content_html'] = sanitize_html(q['content_html'])
        for container_key in ('regions', 'parts', 'print_parts'):
            for item in q.get(container_key) or []:
                if isinstance(item, dict) and isinstance(item.get('content_html'), str):
                    item['content_html'] = sanitize_html(item['content_html'])
    return definition


def _safe_points(value, minimum, maximum, fallback, label, *, allow_overflow=False, em_size=10.0):
    if not allow_overflow:
        return points(value, minimum, maximum, label, em_size=em_size)
    raw = str(value).strip()
    if raw.lower() in ('0', 'auto', 'normal'):
        return max(minimum, min(maximum, 0.0))
    match = re.fullmatch(r'([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*(pt|px|mm|em)?', raw, re.I)
    if not match:
        return fallback
    unit = (match[2] or 'pt').lower()
    factor = {'pt': 1.0, 'px': 0.75, 'mm': 72.0 / 25.4, 'em': float(em_size)}[unit]
    number = float(match[1]) * factor
    if not math.isfinite(number):
        return fallback
    return max(minimum, min(maximum, number))


def _resolve_line_height(raw_value, font_size, default_leading, *, allow_overflow=False):
    raw = str(raw_value or '').strip()
    if not raw or raw.lower() in ('normal', 'inherit', 'initial', 'unset'):
        return default_leading, False
    pct = re.fullmatch(r'(\+?(?:\d+(?:\.\d*)?|\.\d+))\s*%', raw)
    if pct:
        val = float(pct[1]) * float(font_size) / 100.0
        if not allow_overflow and not (6 <= val <= 72):
            raise TemplateValidationError('单行行距须介于 6 与 72 磅之间')
        return max(6.0, min(72.0, val)), True
    unitless = re.fullmatch(r'(\+?(?:\d+(?:\.\d*)?|\.\d+))', raw)
    if unitless:
        val = float(unitless[1]) * float(font_size)
        if not allow_overflow and not (6 <= val <= 72):
            raise TemplateValidationError('单行行距须介于 6 与 72 磅之间')
        return max(6.0, min(72.0, val)), True
    return _safe_points(raw, 6, 72, default_leading, '单行行距', allow_overflow=allow_overflow, em_size=font_size), True


_OL_LIST_STYLE_MAP = {
    'decimal': '1',
    'decimal-leading-zero': '1',
    'lower-alpha': 'a',
    'lower-latin': 'a',
    'upper-alpha': 'A',
    'upper-latin': 'A',
    'lower-roman': 'i',
    'upper-roman': 'I',
    '1': '1',
    'a': 'a',
    'A': 'A',
    'i': 'i',
    'I': 'I',
}


def _safe_hex_color(value, *, allow_overflow=False):
    if not allow_overflow:
        return hex_color(value)
    try:
        return hex_color(value)
    except TemplateValidationError:
        return None


def styled_markup(content,style,*,allow_overflow=False):
    weight=style.get('font-weight','').lower()
    if weight in ('bold','bolder','600','700','800','900'):content='<b>'+content+'</b>'
    if style.get('font-style','').lower() in ('italic','oblique'):content='<i>'+content+'</i>'
    decoration=(style.get('text-decoration','')+' '+style.get('text-decoration-line','')).lower()
    if 'underline' in decoration:content='<u>'+content+'</u>'
    if 'line-through' in decoration:content='<strike>'+content+'</strike>'
    if style.get('vertical-align','').lower() in ('super','sup'):content='<sup>'+content+'</sup>'
    if style.get('vertical-align','').lower()=='sub':content='<sub>'+content+'</sub>'
    attributes=[]
    if 'font-family' in style:attributes.append('name="'+font_name(style['font-family'])+'"')
    if 'font-size' in style:
        sz=_safe_points(style['font-size'],6,36,None,'字号',allow_overflow=allow_overflow)
        if sz is not None:attributes.append('size="'+str(sz)+'"')
    if 'color' in style:
        c=_safe_hex_color(style['color'],allow_overflow=allow_overflow)
        if c:attributes.append('color="'+c+'"')
    if 'background-color' in style:
        bg=_safe_hex_color(style['background-color'],allow_overflow=allow_overflow)
        if bg:attributes.append('backColor="'+bg+'"')
    return '<font '+' '.join(attributes)+'>'+content+'</font>' if attributes else content


# Indivisible inline boxes are painted by PaperCanvas as vectors.
_RULE_PIXEL=ImageReader(Image.new('RGB',(1,1),'black'))
_GAP_PIXEL=object()


@dataclass
class EnclosedText:
    text:str
    font:str
    size:float
    color:object
    background:object=None


class PaperCanvas(Canvas):
    def drawImage(self,image,x,y,width=None,height=None,**kwargs):
        if image is _GAP_PIXEL:
            return width,height
        if image is not _RULE_PIXEL and not isinstance(image,EnclosedText):
            return super().drawImage(image,x,y,width,height,**kwargs)
        self.saveState()
        if image is _RULE_PIXEL:
            self.setFillGray(0);self.rect(x,y,width,height,stroke=0,fill=1)
        else:
            self.setLineWidth(.65);self.setStrokeColor(image.color)
            if image.background is not None:
                self.setFillColor(image.background);self.ellipse(x+.35,y+.35,x+width-.35,y+height-.35,stroke=0,fill=1)
            self.ellipse(x+.35,y+.35,x+width-.35,y+height-.35,stroke=1,fill=0)
            self.setFillColor(image.color);self.setFont(image.font,image.size)
            ascent,descent=pdfmetrics.getAscentDescent(image.font,image.size)
            baseline=y+(height-ascent+descent)/2-descent
            self.drawCentredString(x+width/2,baseline,image.text)
        self.restoreState()
        return width,height


def rule_markup(length,width):
    size=min(width,max(mm,min(400,float(length))*mm))
    return f'<onDraw name="answerLine" label="{size:.4f}"/>'


def gap_markup(length,width):
    size=min(width,max(0.0,min(200.0,float(length))*mm))
    if size<=0.01:
        return ''
    return f'<onDraw name="inlineGap" label="{size:.4f}"/>'


def _preserve_spaces_xml(text):
    """Preserve consecutive, leading, and trailing spaces so ReportLab never swallows them."""
    if not text:
        return ''
    escaped = escape(text).replace('\xa0', '&#160;')
    # Convert runs of 2+ ASCII spaces into non-breaking spaces so indentation/gaps survive XML parsing.
    escaped = re.sub(r' {2,}', lambda m: '&#160;' * len(m.group(0)), escaped)
    if escaped.startswith(' '):
        escaped = '&#160;' + escaped[1:]
    if escaped.endswith(' '):
        escaped = escaped[:-1] + '&#160;'
    return escaped


def _escape_times_text(text, bold=False, italic=False):
    out=[]
    face=times_face(bold, italic)
    for chunk, is_latin in split_latin_cjk(text):
        escaped=_preserve_spaces_xml(chunk)
        if is_latin and chunk:
            out.append(f'<font name="{face}">{escaped}</font>')
        else:
            out.append(escaped)
    return ''.join(out)


def inline(node,width,underlined=False,family='OMP Sans',bold=False,italic=False,*,allow_overflow=False):
    if isinstance(node,str):
        pattern=r'(_(?:[ \t\xa0]*_)+|[ \t\xa0]{2,})' if underlined else r'(_(?:[ \t\xa0]*_)+)'
        use_times=is_times_family(family)
        return ''.join(rule_markup(len(part)*(1.42 if '_' in part else .71),width) if i%2 else (_escape_times_text(part, bold, italic) if use_times else _preserve_spaces_xml(part))
                       for i,part in enumerate(re.split(pattern,node)))
    tag,attrs,children=node
    if tag=='span' and 'data-answer-line' in attrs:
        raw=attrs['data-answer-line'] or ''
        if raw=='end':return '<onDraw name="answerLine" label="end"/>'
        if not re.fullmatch(r'\d{1,3}(?:\.\d{1,2})?',raw):
            if allow_overflow:
                raw_num=re.search(r'\d+(?:\.\d+)?',raw)
                return rule_markup(min(400.0,max(1.0,float(raw_num.group(0)))) if raw_num else 20.0,width)
            raise TemplateValidationError('答题线长度无效')
        return rule_markup(raw,width)
    if tag=='span' and 'data-inline-gap' in attrs:
        raw=str(attrs['data-inline-gap'] or '').strip()
        if not re.fullmatch(r'\d{1,3}(?:\.\d{1,2})?',raw):
            if allow_overflow:
                raw_num=re.search(r'\d+(?:\.\d+)?',raw)
                return gap_markup(min(200.0,max(0.0,float(raw_num.group(0)))) if raw_num else 4.0,width)
            raise TemplateValidationError('元素间距无效')
        val=float(raw)
        if not 0.0<=val<=200.0:
            if allow_overflow:
                return gap_markup(min(200.0,max(0.0,val)),width)
            raise TemplateValidationError('元素间距须介于 0 与 200 毫米之间')
        return gap_markup(val,width)
    if tag=='span' and 'data-enclosed-text' in attrs:
        text=attrs['data-enclosed-text'] or ''
        if not text.strip() or len(text)>8 or any(ord(ch)<32 for ch in text):
            if allow_overflow:
                clean=escape(text.strip()[:8])
                return styled_markup(clean,css(attrs),allow_overflow=True) if clean else ''
            raise TemplateValidationError('带圈文字须为 1 至 8 个可见字符')
        encoded=base64.urlsafe_b64encode(text.encode()).decode()
        return styled_markup(f'<onDraw name="circledText" label="{encoded}"/>',css(attrs),allow_overflow=allow_overflow)
    style=css(attrs)
    next_family=style.get('font-family', family)
    next_bold=bold or tag in ('b','strong','th') or style.get('font-weight','').lower() in ('bold','bolder','600','700','800','900')
    next_italic=italic or tag in ('i','em') or style.get('font-style','').lower() in ('italic','oblique')
    underline=tag=='u' or 'underline' in (style.get('text-decoration','')+' '+style.get('text-decoration-line','')).lower()
    content=''.join(inline(child,width,underlined or underline,next_family,next_bold,next_italic,allow_overflow=allow_overflow) for child in children)
    if tag=='br':return '<br/>'
    if tag in ('b','strong','th'):content='<b>'+content+'</b>'
    if tag in ('i','em'):content='<i>'+content+'</i>'
    if tag in ('u','sup','sub'):content=f'<{tag}>'+content+f'</{tag}>'
    if tag in ('s','strike','del'):content='<strike>'+content+'</strike>'
    return styled_markup(content,style,allow_overflow=allow_overflow)


_OPEN_BRACKETS='（([【《「『“‘'


def _word_width(word):
    cb=getattr(word,'cbDefn',None)
    if cb is not None:
        w=getattr(cb,'width',None)
        if isinstance(w,(int,float)):return float(w)
    return float(pdfmetrics.stringWidth(getattr(word,'text','') or '',word.fontName,word.fontSize))


def _rebreak_overflowing_lines(lines, maxWidths):
    out=[]
    for line in lines:
        words=getattr(line,'words',None) or []
        if getattr(line,'extraSpace',0)>=-.1 or len(words)<=1:
            out.append(line)
            continue
        remaining=list(words)
        orig_break=getattr(line,'lineBreak',False)
        while remaining:
            line_max=float(maxWidths[0] if not out else (maxWidths[1] if len(maxWidths)>1 else maxWidths[0]))
            widths=[_word_width(w) for w in remaining]
            if len(remaining)==1 or sum(widths)<=line_max+.05:
                chunk=remaining
                chunk_widths=widths
                remaining=[]
            else:
                k=1
                acc=widths[0]
                for idx in range(1,len(remaining)):
                    if acc+widths[idx]<=line_max+.05:
                        acc+=widths[idx];k=idx+1
                    else:
                        break
                # Avoid splitting opening bracket or "(2分)" style prefix from its suffix when moving to next line.
                while k>1:
                    prev_word=remaining[k-1]
                    prev_txt=getattr(prev_word,'text','') or ''
                    if getattr(prev_word,'cbDefn',None) is None and len(prev_txt)==1 and prev_txt in _OPEN_BRACKETS:
                        if sum(widths[k-1:])<=line_max+.05 or k>2:
                            k-=1;continue
                    if k>2 and getattr(prev_word,'cbDefn',None) is None and re.fullmatch(r'[A-Za-z0-9]{1,3}',prev_txt):
                        opener=remaining[k-2]
                        opener_txt=getattr(opener,'text','') or ''
                        if getattr(opener,'cbDefn',None) is None and len(opener_txt)==1 and opener_txt in _OPEN_BRACKETS and sum(widths[k-2:])<=line_max+.05:
                            k-=2;continue
                    break
                chunk=remaining[:k]
                chunk_widths=widths[:k]
                remaining=remaining[k:]
            frag_line=copy.copy(line)
            frag_line.words=chunk
            cur_w=sum(chunk_widths)
            frag_line.currentWidth=cur_w
            frag_line.maxWidth=line_max
            frag_line.extraSpace=line_max-cur_w
            frag_line.wordCount=1
            frag_line.lineBreak=orig_break if not remaining else False
            frag_line.fontSize=max((getattr(w,'fontSize',getattr(line,'fontSize',10)) for w in chunk),default=getattr(line,'fontSize',10))
            frag_line.ascent=max((getattr(w,'ascent',None) if getattr(w,'ascent',None) is not None else pdfmetrics.getAscent(w.fontName,w.fontSize) for w in chunk),default=getattr(line,'ascent',0))
            frag_line.descent=min((getattr(w,'descent',None) if getattr(w,'descent',None) is not None else pdfmetrics.getDescent(w.fontName,w.fontSize) for w in chunk),default=getattr(line,'descent',0))
            out.append(frag_line)
    return out


class AnswerParagraph(Paragraph):
    def __init__(self,*args,allow_overflow=False,**kwargs):
        self._allow_overflow=allow_overflow
        super().__init__(*args,**kwargs)

    def breakLinesCJK(self,maxWidths):
        result=super().breakLinesCJK(maxWidths)
        if result.kind==1:
            result.lines=_rebreak_overflowing_lines(result.lines,maxWidths)
            for line in result.lines:
                for word in line.words:
                    rule=getattr(word,'cbDefn',None)
                    if rule and getattr(rule,'name',None)=='answerLine' and rule.label=='end':
                        word.cbDefn=rule.clone(width=max(0,line.extraSpace));line.extraSpace=0;break
        return result

    def wrap(self,availWidth,availHeight):
        result=super().wrap(availWidth,availHeight)
        if not self._allow_overflow:
            for line in self.blPara.lines:
                extra=line[0] if self.blPara.kind==0 else line.extraSpace
                if extra<-.1:raise TemplateValidationError('富文本超过答题区域，请扩大区域或精简内容')
        return result


class InsetBlock(Flowable):
    def __init__(self,children,left=0,right=0,before=0,after=0,*,allow_overflow=False):
        super().__init__();self.children=children;self.left=left;self.right=right;self.before=before;self.after=after;self._allow_overflow=allow_overflow
    def wrap(self,availWidth,availHeight):
        width=availWidth-self.left-self.right
        if width<=0:
            if not self._allow_overflow:raise TemplateValidationError('段落缩进超出答题区域')
            left=max(0.0,min(self.left,availWidth*0.25))
            right=max(0.0,min(self.right,availWidth*0.25))
            self.left,self.right=left,right
            width=max(1.0,availWidth-left-right)
        self.boxes=[(flow,flow.wrap(width,1000000)[1]) for flow in self.children]
        self.width=availWidth;self.height=self.before+self.after+sum(height for _,height in self.boxes)
        return self.width,self.height
    def draw(self):
        used=self.before
        for flow,height in self.boxes:
            flow.drawOn(self.canv,self.left,self.height-used-height);used+=height


def list_label(number,kind):
    if kind=='1' or number<=0:return str(number)+'.'
    if kind in ('a','A'):
        out='';value=number
        while value:value,remainder=divmod(value-1,26);out=chr(97+remainder)+out
    else:
        out='';value=number
        for amount,letter in [(1000,'m'),(900,'cm'),(500,'d'),(400,'cd'),(100,'c'),(90,'xc'),(50,'l'),(40,'xl'),(10,'x'),(9,'ix'),(5,'v'),(4,'iv'),(1,'i')]:
            count,value=divmod(value,amount);out+=letter*count
    return (out.upper() if kind in ('A','I') else out)+'.'


def _default_spacer(points):
    """Create a trailing default spacer that layout() strips at the document end."""
    spacer=Spacer(1,points)
    spacer._default_after=True
    return spacer


def flowables(html,width,font_size=9,leading=13,font_family='OMP Sans',*,allow_overflow=False):
    if len(html)>100000:
        if not allow_overflow:raise TemplateValidationError('单题富文本过长')
        html=html[:100000]
    if not math.isfinite(width) or width<=0:
        if not allow_overflow:raise TemplateValidationError('富文本区域宽度无效')
        width=max(1.0,width if math.isfinite(width) else 10.0)
    parser=Parser();parser.feed(html)
    base=ParagraphStyle('answer',fontName=font_name(font_family),fontSize=font_size,leading=leading,wordWrap='CJK',autoLeading='max')
    blocks={'p','div','table','ul','ol','li','h1','h2','h3','h4','h5','h6'}
    def paragraph(node,available,inherited=None,bullet=None,indent=0):
        inherited=inherited or {};attrs={} if isinstance(node,str) else node[1];own=css(attrs)
        combined={**inherited,**own}
        size=_safe_points(combined['font-size'],6,36,font_size,'字号',allow_overflow=allow_overflow,em_size=font_size) if 'font-size' in combined else font_size
        raw_family=combined.get('font-family') or font_family
        family=font_name(raw_family)
        margin_left=_safe_points(own.get('margin-left','0'),0,144,0,'左缩进',allow_overflow=allow_overflow,em_size=size)
        padding_left=_safe_points(own.get('padding-left','0'),0,144,0,'左缩进',allow_overflow=allow_overflow,em_size=size)
        left=margin_left+padding_left+indent
        margin_right=_safe_points(own.get('margin-right','0'),0,144,0,'右缩进',allow_overflow=allow_overflow,em_size=size)
        padding_right=_safe_points(own.get('padding-right','0'),0,144,0,'右缩进',allow_overflow=allow_overflow,em_size=size)
        right=margin_right+padding_right
        first=_safe_points(combined.get('text-indent','0'),-72,144,0,'首行缩进',allow_overflow=allow_overflow,em_size=size)
        if left+first<-.01 or available-left-right<=0 or available-left-right-first<=0:
            if not allow_overflow:raise TemplateValidationError('段落缩进超出答题区域')
            left=max(0.0,min(left,max(0.0,available*0.25)))
            right=max(0.0,min(right,max(0.0,available*0.25)))
            first=max(-left,min(first,max(0.0,available-left-right-1.0)))
        align_raw=combined.get('text-align','left').lower()
        align={'start':'left','-webkit-left':'left','end':'right','-webkit-right':'right','-webkit-center':'center'}.get(align_raw,align_raw)
        if align not in ('left','center','right','justify'):
            if not allow_overflow:raise TemplateValidationError('段落对齐方式无效')
            align='left'
        data_leading=attrs.get('data-line-leading',combined.get('data-line-leading'))
        if data_leading is not None:
            exact=True
            line_height=_safe_points(data_leading,6,72,leading,'单行行距',allow_overflow=allow_overflow,em_size=size)
        elif 'line-height' in combined:
            line_height,exact=_resolve_line_height(combined['line-height'],size,leading,allow_overflow=allow_overflow)
        else:
            exact=False
            line_height=leading
        style=ParagraphStyle('row',parent=base,fontName=family,fontSize=size,leading=line_height,autoLeading='' if exact else 'max',
                             alignment={'left':TA_LEFT,'center':TA_CENTER,'right':TA_RIGHT,'justify':TA_JUSTIFY}[align],leftIndent=left,rightIndent=right,firstLineIndent=first,
                             bulletFontName=family,bulletFontSize=size,bulletIndent=max(0,left-indent))
        inline_bold=combined.get('font-weight','').lower() in ('bold','bolder','600','700','800','900')
        inline_italic=combined.get('font-style','').lower() in ('italic','oblique')
        content=styled_markup(inline(node,available-left-right,'underline' in inherited.get('text-decoration',''),raw_family,inline_bold,inline_italic,allow_overflow=allow_overflow), {key:value for key,value in inherited.items() if key in INLINE_PROPERTIES}, allow_overflow=allow_overflow)
        result=AnswerParagraph(content or ' ',style,bulletText=bullet,allow_overflow=allow_overflow)
        for i,frag in enumerate(result.frags):
            cb=getattr(frag,'cbDefn',None)
            if not cb:continue
            if getattr(cb,'name',None)=='answerLine':
                cb.kind='img';cb.image=_RULE_PIXEL;cb.height=.38;cb.valign=-1
                if cb.label=='end':
                    cb.width=0
                    if i+1==len(result.frags) or not hasattr(result.frags[i+1],'lineBreak'):frag.lineBreak=True
                else:cb.width=float(cb.label)
                frag.text='\ufffc'
            elif getattr(cb,'name',None)=='inlineGap':
                cb.kind='img';cb.image=_GAP_PIXEL;cb.width=float(cb.label);cb.height=0.01;cb.valign=0
                frag.text='\ufffc'
            elif getattr(cb,'name',None)=='circledText':
                text=base64.urlsafe_b64decode(cb.label.encode()).decode()
                cb.kind='img';cb.width=max(frag.fontSize*1.3,pdfmetrics.stringWidth(text,frag.fontName,frag.fontSize)+frag.fontSize*.5);cb.height=frag.fontSize*1.5;cb.valign=-frag.fontSize*.25
                if cb.width>available-left-right+.01:
                    if not allow_overflow:raise TemplateValidationError('带圈文字超过答题区域，请缩短文字或扩大区域')
                    cb.width=max(1.0,available-left-right)
                cb.image=EnclosedText(text,frag.fontName,frag.fontSize,frag.textColor,getattr(frag,'backColor',None));frag.text='\ufffc'
        before=_safe_points(own.get('margin-top','0'),0,72,0,'段前间距',allow_overflow=allow_overflow,em_size=size)+_safe_points(own.get('padding-top','0'),0,72,0,'段前间距',allow_overflow=allow_overflow,em_size=size)
        tag='' if isinstance(node,str) else node[0]
        has_explicit_after=('margin-bottom' in own) or ('padding-bottom' in own)
        default_after=(not has_explicit_after) and (tag in ('p','li','h1','h2','h3','h4','h5','h6'))
        if has_explicit_after:
            after=_safe_points(own.get('margin-bottom','0'),0,72,0,'段后间距',allow_overflow=allow_overflow,em_size=size)+_safe_points(own.get('padding-bottom','0'),0,72,0,'段后间距',allow_overflow=allow_overflow,em_size=size)
        else:
            after=_safe_points('3' if tag in ('p','li','h1','h2','h3','h4','h5','h6') else '0',0,72,0,'段后间距',allow_overflow=allow_overflow,em_size=size)
        tail=[_default_spacer(after) if default_after else Spacer(1,after)] if after else []
        return ([Spacer(1,before)] if before else [])+[result]+tail
    def inherited_style(attrs,parent):
        combined={**parent,**{key:value for key,value in css(attrs).items() if key in INHERITED_PROPERTIES}}
        if 'data-line-leading' in attrs:combined['data-line-leading']=attrs['data-line-leading']
        return combined
    def visit(node,available=width,inherited=None,bullet=None,indent=0):
        inherited=inherited or {}
        if isinstance(node,str):return paragraph(node,available,inherited,bullet,indent) if node.strip() else []
        tag,attrs,children=node;own=css(attrs);child_style=inherited_style(attrs,inherited)
        if tag=='table':
            rows=[]
            def collect(n):
                if isinstance(n,str):return
                if n[0]=='tr':rows.append([cell for cell in n[2] if not isinstance(cell,str) and cell[0] in ('td','th')])
                elif n[0]!='table' or n is node:
                    for child in n[2]:collect(child)
            collect(node);rows=[row for row in rows if row]
            if not rows:return []
            columns=max(map(len,rows))
            if columns>30 or len(rows)>100:
                if not allow_overflow:raise TemplateValidationError('表格过大')
                rows=rows[:100]
                columns=min(columns,30)
                rows=[row[:columns] for row in rows]
            if any(cell[1].get('colspan','1')!='1' or cell[1].get('rowspan','1')!='1' for row in rows for cell in row):
                if not allow_overflow:raise TemplateValidationError('表格仅支持独立等宽单元格')
            cell_width=max(1,available/columns-8)
            def cell_content(cell):
                cell_style=inherited_style(cell[1],child_style)
                if cell[0]=='th':cell_style['font-weight']='bold'
                return visit(['root',{},cell[2]],cell_width,cell_style)
            cells=[[cell_content(cell) for cell in row]+['']*(columns-len(row)) for row in rows]
            table=Table(cells,colWidths=[available/columns]*columns)
            table.setStyle(TableStyle([('GRID',(0,0),(-1,-1),.4,'#555555'),('VALIGN',(0,0),(-1,-1),'TOP'),('LEFTPADDING',(0,0),(-1,-1),4),('RIGHTPADDING',(0,0),(-1,-1),4)]))
            return [table,_default_spacer(3)]
        if tag in ('ol','ul'):
            raw_list_style=own.get('list-style-type','').strip()
            if tag=='ol' and raw_list_style:
                marker=_OL_LIST_STYLE_MAP.get(raw_list_style.lower(),_OL_LIST_STYLE_MAP.get(raw_list_style,attrs.get('type','1')))
            else:
                marker=attrs.get('type','1')
            start=str(attrs.get('start','1'))
            if tag=='ol' and (marker not in ('1','a','A','i','I') or not re.fullmatch(r'-?\d{1,4}',start)):
                if not allow_overflow:raise TemplateValidationError('列表编号无效')
                marker='1';start='1'
            counter=int(start) if tag=='ol' else 1;result=[]
            bullet_type=own.get('list-style-type',attrs.get('type','disc')) if tag=='ul' else ''
            if tag=='ul' and bullet_type not in ('disc','circle','square'):
                if not allow_overflow:raise TemplateValidationError('项目符号无效')
                bullet_type='disc'
            for item in children:
                if isinstance(item,str) or item[0]!='li':continue
                label=list_label(counter,marker) if tag=='ol' else {'disc':'•','circle':'○','square':'▪'}[bullet_type]
                marker_style=inherited_style(item[1],child_style)
                marker_size=_safe_points(marker_style['font-size'],6,36,font_size,'字号',allow_overflow=allow_overflow,em_size=font_size) if 'font-size' in marker_style else font_size
                marker_width=pdfmetrics.stringWidth(label,font_name(marker_style.get('font-family')),marker_size)
                result.extend(visit(item,available,child_style,label,max(18,marker_width+6)));counter+=1
            return result
        has_blocks=any(not isinstance(child,str) and child[0] in blocks for child in children)
        if not has_blocks:return paragraph(node,available,inherited,bullet,indent) if tag in blocks or inline(node,available,allow_overflow=allow_overflow).strip() else []
        container_size=_safe_points(child_style['font-size'],6,36,font_size,'字号',allow_overflow=allow_overflow,em_size=font_size) if 'font-size' in child_style else font_size
        left=_safe_points(own.get('margin-left','0'),0,144,0,'左缩进',allow_overflow=allow_overflow,em_size=container_size)+_safe_points(own.get('padding-left','0'),0,144,0,'左缩进',allow_overflow=allow_overflow,em_size=container_size)
        right=_safe_points(own.get('margin-right','0'),0,144,0,'右缩进',allow_overflow=allow_overflow,em_size=container_size)+_safe_points(own.get('padding-right','0'),0,144,0,'右缩进',allow_overflow=allow_overflow,em_size=container_size)
        before=_safe_points(own.get('margin-top','0'),0,72,0,'段前间距',allow_overflow=allow_overflow,em_size=container_size)+_safe_points(own.get('padding-top','0'),0,72,0,'段前间距',allow_overflow=allow_overflow,em_size=container_size)
        after=_safe_points(own.get('margin-bottom','0'),0,72,0,'段后间距',allow_overflow=allow_overflow,em_size=container_size)+_safe_points(own.get('padding-bottom','0'),0,72,0,'段后间距',allow_overflow=allow_overflow,em_size=container_size)
        inner=available-left-right
        if inner<=0:
            if not allow_overflow:raise TemplateValidationError('段落缩进超出答题区域')
            left=max(0.0,min(left,max(0.0,available*0.25)))
            right=max(0.0,min(right,max(0.0,available*0.25)))
            inner=max(1.0,available-left-right)
        result=[];run=[];first_bullet=bullet
        def flush():
            nonlocal run,first_bullet
            if run and any(not isinstance(child,str) or child.strip() for child in run):
                result.extend(paragraph(['div',{},run],inner,child_style,first_bullet,indent));first_bullet=None
            run=[]
        for child in children:
            if not isinstance(child,str) and child[0] in blocks:
                flush()
                if tag=='li' and child[0] in ('ul','ol'):
                    if first_bullet is not None:result.extend(paragraph(['div',{},[]],inner,child_style,first_bullet,indent));first_bullet=None
                    result.append(InsetBlock(visit(child,inner-indent,child_style),left=indent,allow_overflow=allow_overflow))
                else:
                    result.extend(visit(child,inner,child_style,first_bullet,indent));first_bullet=None
            else:run.append(child)
        flush()
        return [InsetBlock(result,left,right,before,after,allow_overflow=allow_overflow)] if left or right or before or after else result
    return visit(parser.root)


def layout(html,width,height,canvas=None,x=0,top=0,*,font_size=9,leading=13,font_family='OMP Sans',allow_overflow=False):
    if not math.isfinite(height) or height<0:
        if not allow_overflow:raise TemplateValidationError('富文本区域高度无效')
        height=0
    used=0
    avail_h=10000*mm if allow_overflow else height
    flows=flowables(html,width,font_size,leading,font_family,allow_overflow=allow_overflow)
    while flows and isinstance(flows[-1],Spacer) and getattr(flows[-1],'_default_after',False):
        flows.pop()
    for flow in flows:
        _,needed=flow.wrap(width,avail_h if allow_overflow else max(0,height-used))
        if not allow_overflow and used+needed>height+.01:raise TemplateValidationError('富文本超过答题区域，请扩大区域或精简内容')
        if canvas is not None:flow.drawOn(canvas,x,top-used-needed)
        used+=needed
    return used
