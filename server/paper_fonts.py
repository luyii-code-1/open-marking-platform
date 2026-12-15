from pathlib import Path
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from fastapi import APIRouter,HTTPException
from fastapi.responses import FileResponse

FONT = 'OMP-Paper'
pdfmetrics.registerFont(TTFont(FONT, str(Path(__file__).parent / 'fonts/OMPPaperSans-Regular.ttf')))
DIRECTORY=Path(__file__).parent/'fonts'
FAMILIES={'OMP Sans':FONT,'OMP Serif':'OMP-Paper-Serif'}
for family,regular in FAMILIES.items():
    label='Sans' if family=='OMP Sans' else 'Serif'
    if regular!=FONT:pdfmetrics.registerFont(TTFont(regular,str(DIRECTORY/f'OMPPaper{label}-Regular.ttf')))
    bold=regular+'-Bold'
    pdfmetrics.registerFont(TTFont(bold,str(DIRECTORY/f'OMPPaper{label}-Bold.ttf')))
    italic=regular+'-Italic';bold_italic=regular+'-BoldItalic'
    pdfmetrics.registerFont(TTFont(italic,str(DIRECTORY/f'OMPPaper{label}-Italic.ttf')))
    pdfmetrics.registerFont(TTFont(bold_italic,str(DIRECTORY/f'OMPPaper{label}-BoldItalic.ttf')))
    pdfmetrics.registerFontFamily(regular,normal=regular,bold=bold,italic=italic,boldItalic=bold_italic)

def font_name(family):
    value=str(family or '').strip().strip('\"\'').split(',')[0].strip().strip('\"\'').lower()
    return FAMILIES['OMP Serif'] if value in ('omp serif','serif','times new roman','times','simsun','宋体','仿宋') else FONT


def normalize_font_family(family, default='OMP Sans'):
    value=str(family or '').strip().strip('\"\'').split(',')[0].strip().strip('\"\'').lower()
    if not value:
        return default
    if value in ('times new roman','times'):
        return 'Times New Roman'
    if value in ('omp serif','serif','simsun','宋体','仿宋'):
        return 'OMP Serif'
    if value in ('omp sans','sans','arial','helvetica','simhei','黑体'):
        return 'OMP Sans'
    return default


def is_times_family(family):
    value=str(family or '').strip().strip('\"\'').split(',')[0].strip().strip('\"\'').lower()
    return value in ('times new roman','times')


def times_face(bold=False, italic=False):
    if bold and italic:
        return 'Times-BoldItalic'
    if bold:
        return 'Times-Bold'
    if italic:
        return 'Times-Italic'
    return 'Times-Roman'


def split_latin_cjk(text):
    value=str(text or '')
    if not value:
        return []
    parts=[]
    cur=[]
    cur_latin=None
    for ch in value:
        is_latin=(0x20<=ord(ch)<=0x7E) or ch=='\xa0'
        if cur_latin is None or is_latin==cur_latin:
            cur.append(ch)
            cur_latin=is_latin
        else:
            parts.append((''.join(cur), cur_latin))
            cur=[ch]
            cur_latin=is_latin
    if cur:
        parts.append((''.join(cur), bool(cur_latin)))
    return parts


def _face_for_family(family, bold=False, italic=False, *, latin=False):
    if is_times_family(family) and latin:
        return times_face(bold, italic)
    base=font_name(family)
    if bold and italic:
        return base+'-BoldItalic'
    if bold:
        return base+'-Bold'
    if italic:
        return base+'-Italic'
    return base


def measure_text_width(text, family='OMP Sans', size=9.0, bold=False, italic=False):
    value=str(text or '')
    if not value:
        return 0.0
    if is_times_family(family):
        total=0.0
        for chunk, is_latin in split_latin_cjk(value):
            face=_face_for_family(family, bold, italic, latin=is_latin)
            total+=pdfmetrics.stringWidth(chunk, face, size)
        return total
    return pdfmetrics.stringWidth(value, _face_for_family(family, bold, italic), size)


def draw_text(canvas, x, y, text, family='OMP Sans', size=9.0, align='left', bold=False, italic=False):
    value=str(text or '')
    if not value:
        return
    if not is_times_family(family):
        face=_face_for_family(family, bold, italic)
        canvas.setFont(face, size)
        if align=='center':
            canvas.drawCentredString(x, y, value)
        elif align=='right':
            canvas.drawRightString(x, y, value)
        else:
            canvas.drawString(x, y, value)
        return
    chunks=split_latin_cjk(value)
    if len(chunks)==1:
        face=_face_for_family(family, bold, italic, latin=chunks[0][1])
        canvas.setFont(face, size)
        if align=='center':
            canvas.drawCentredString(x, y, value)
        elif align=='right':
            canvas.drawRightString(x, y, value)
        else:
            canvas.drawString(x, y, value)
        return
    total_w=sum(pdfmetrics.stringWidth(chunk, _face_for_family(family, bold, italic, latin=is_latin), size) for chunk, is_latin in chunks)
    cursor=x-total_w/2 if align=='center' else x-total_w if align=='right' else x
    for chunk, is_latin in chunks:
        face=_face_for_family(family, bold, italic, latin=is_latin)
        canvas.setFont(face, size)
        canvas.drawString(cursor, y, chunk)
        cursor+=pdfmetrics.stringWidth(chunk, face, size)

router=APIRouter(prefix='/api/v1/paper-fonts')
@router.get('/{family}/{weight}')
def paper_font(family:str,weight:int,italic:bool=False):
    if family not in ('sans','serif') or weight not in (400,700):raise HTTPException(404,'字体不存在')
    style=('Italic' if weight==400 else 'BoldItalic') if italic else ('Regular' if weight==400 else 'Bold')
    path=DIRECTORY/f'OMPPaper{family.title()}-{style}.ttf'
    return FileResponse(path,media_type='font/ttf',headers={'Cache-Control':'public, max-age=86400'})
