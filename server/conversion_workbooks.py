"""Preview wide conversion workbooks: a shared assigned-score column and subject raw-score columns."""
import csv
import hashlib
import io
import json
import zipfile
from decimal import DecimalException

from fastapi import Depends, File, Form, HTTPException, UploadFile

from .conversion import key, number, validate_conversion
from .conversion_routes import router
from .db import connect, find, objects, put
from .dependencies import require, system_admin

MAX_BYTES = 8 * 1024 * 1024
MAX_ROWS = 50000
MAX_COLUMNS = 200
MAX_CELLS = 250000
EMPTY = {'', '-', '—', '–', '－', '/'}


def read_workbook(data, filename, sheet='', header_row=0):
    if len(data) > MAX_BYTES:
        raise ValueError('工作簿超过8MB')
    if data.startswith(b'PK'):
        from openpyxl import load_workbook
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                if sum(i.file_size for i in archive.infolist()) > 64 * 1024 * 1024:
                    raise ValueError('Excel解压后超过64MB')
            book = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
            try:
                sheets = book.sheetnames
                selected = sheet or book.active.title
                if selected not in sheets:
                    raise ValueError('工作表不存在，请重新选择')
                ws = book[selected]
                if ws.max_column and ws.max_column > MAX_COLUMNS:
                    raise ValueError('工作表最多200列')
                rows = []
                for row in ws.iter_rows(values_only=True):
                    if len(rows) >= MAX_ROWS:
                        raise ValueError('工作表最多50000行')
                    if (len(rows)+1)*len(row) > MAX_CELLS:
                        raise ValueError('工作表最多250000个单元格，请移除多余空白行列后导入')
                    rows.append(['' if v is None else str(v).strip() for v in row])
            finally:
                book.close()
        except ValueError:
            raise
        except Exception as error:
            raise ValueError('Excel无法读取，请使用xlsx或CSV') from error
    else:
        try: text = data.decode('utf-8-sig')
        except UnicodeDecodeError:
            try: text = data.decode('gb18030')
            except UnicodeDecodeError as error: raise ValueError('CSV编码应为UTF-8或GB18030') from error
        delimiter = '\t' if '\t' in text.split('\n', 1)[0] else ','
        try: rows = list(csv.reader(io.StringIO(text), delimiter=delimiter, strict=True))
        except csv.Error as error: raise ValueError('CSV格式无效') from error
        if len(rows) > MAX_ROWS or any(len(r) > MAX_COLUMNS for r in rows):
            raise ValueError('工作表最多50000行、200列')
        if sum(len(r) for r in rows) > MAX_CELLS:
            raise ValueError('工作表最多250000个单元格')
        sheets = [filename or 'CSV']; selected = sheets[0]
    if not rows:
        raise ValueError('工作簿为空')
    if not header_row:
        header_row = next((i+1 for i, r in enumerate(rows[:20]) if any(str(c).strip() in ('赋分', '赋分值', '转换分', 'converted_score') for c in r)), 1)
    if not 1 <= header_row <= min(len(rows), 100):
        raise ValueError('表头行应为1至100之间的有效行号')
    headers = [str(v).strip() or f'第{i+1}列' for i,v in enumerate(rows[header_row-1])]
    body = rows[header_row:]
    width = len(headers)
    body = [r + ['']*(width-len(r)) for r in body if any(str(v).strip() for v in r)]
    converted = next((i for i,h in enumerate(headers) if h in ('赋分','赋分值','转换分','converted_score')), 0)
    return {'sheets':sheets,'sheet':selected,'header_row':header_row,'headers':headers,
            'converted_column':converted,'rows':body}


def extract_schemes(workbook, mappings, *, match='exact', bounds='error', precision=2):
    if not isinstance(mappings,list) or not 1 <= len(mappings) <= 100:
        raise ValueError('请选择1至100个科目列')
    configs = []
    names = set()
    width = len(workbook['headers'])
    for mapping in mappings:
        if not isinstance(mapping,dict): raise ValueError('科目列配置无效')
        raw_col, target_col = mapping.get('raw_column'), mapping.get('converted_column', workbook['converted_column'])
        if any(type(c) is not int or not 0 <= c < width for c in (raw_col,target_col)) or raw_col == target_col:
            raise ValueError('原始分列和赋分列须分别选择')
        name = str(mapping.get('name') or workbook['headers'][raw_col]).strip()
        if not 1 <= len(name) <= 100 or name in names:
            raise ValueError('方案名称应为100字以内且互不重复')
        names.add(name)
        table = {}; skipped = duplicates = 0
        for line,row in enumerate(workbook['rows'],workbook['header_row']+1):
            raw = str(row[raw_col]).strip(); target = str(row[target_col]).strip()
            if raw in EMPTY:
                skipped += 1; continue
            try:
                a,b = number(raw),number(target)
                if a < 0 or a != a.quantize(number('.000001')) or b < 40:
                    raise ValueError('原始分应非负且最多六位小数，赋分从40分起')
            except (ValueError,DecimalException) as error:
                raise ValueError(f'{name} 第{line}行：{error}') from error
            canonical = key(a)
            if canonical in table:
                if table[canonical] != key(b):
                    raise ValueError(f'{name} 第{line}行：同一原始分对应不同赋分，请核对原表')
                duplicates += 1; continue
            table[canonical] = key(b)
        targets=[]
        for row in workbook['rows']:
            try:value=number(str(row[target_col]).strip())
            except ValueError:continue
            if value>=40:targets.append(value)
        config = {'name':name,'mode':'table','table':table,'precision':precision,'boundary':'lower',
                  **({'table_floor':key(min(targets)),'table_ceiling':key(max(targets))} if targets else {}),
                  'table_match':match,'table_bounds':bounds,'subject_name':workbook['headers'][raw_col]}
        validate_conversion(config)
        configs.append({'config':config,'row_count':len(table),'skipped':skipped,'duplicates':duplicates,
                        'sample':[{'raw':r,'converted':v} for r,v in sorted(table.items(),key=lambda item:number(item[0]))[:12]]})
    return configs


def _read(file, sheet, header_row):
    try: return read_workbook(file.file.read(MAX_BYTES+1), file.filename or '', sheet, header_row)
    except ValueError as error: raise HTTPException(422,str(error)) from error


@router.post('/score-conversions/workbook-columns')
def workbook_columns(file:UploadFile=File(),sheet:str=Form(''),header_row:int=Form(0),current=Depends(system_admin)):
    wb = _read(file,sheet,header_row)
    return {k:v for k,v in wb.items() if k!='rows'} | {'sample':wb['rows'][:12],'row_count':len(wb['rows'])}


@router.post('/score-conversions/workbook-import')
def import_workbook(file:UploadFile=File(),mappings:str=Form(...),sheet:str=Form(''),header_row:int=Form(0),
                    project_id:str=Form(''),match:str=Form('down'),bounds:str=Form('clamp'),precision:int=Form(2),
                    action:str=Form('preview'),preview_sha:str=Form(''),import_key:str=Form(''),current=Depends(system_admin)):
    if action not in ('preview','import'):raise HTTPException(422,'导入动作无效')
    wb = _read(file,sheet,header_row)
    try:
        configs = extract_schemes(wb,json.loads(mappings),match=match,bounds=bounds,precision=precision)
    except (ValueError,TypeError) as error: raise HTTPException(422,str(error)) from error
    fingerprint = hashlib.sha256(json.dumps({'schemes':configs,'project_id':project_id},sort_keys=True,ensure_ascii=False).encode()).hexdigest()
    if action=='preview':return {'preview_sha':fingerprint,'schemes':configs}
    if preview_sha != fingerprint:raise HTTPException(409,'工作表或导入设置已变化，请重新预览')
    if not 16 <= len(import_key) <= 80:raise HTTPException(422,'缺少有效的导入编号，请重新打开批量导入')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        previous = find(db,'score-conversions',source_import_key=import_key)
        if previous:
            if len(previous)!=len(configs) or any(row.get('source_preview_sha')!=fingerprint for row in previous):
                raise HTTPException(409,'该导入编号已用于不同的赋分方案，请重新预览')
            return {'created':len(previous),'schemes':previous}
        if project_id:
            project = require(db,project_id,'projects')
            if project.get('category')=='statistics':raise HTTPException(422,'请选择考试项目')
        subject_names = {s.get('name'):s['id'] for s in objects(db,'subjects') if s.get('project_id')==project_id}
        saved = [put(db,'score-conversions',{**entry['config'],'revision':1,
                    'source_import_key':import_key,'source_preview_sha':fingerprint,
                    **({'project_id':project_id} if project_id else {}),
                    **({'subject_id':subject_names[entry['config']['subject_name']]} if entry['config']['subject_name'] in subject_names else {})},
                    current['id'],audit_action='conversion.workbook-import') for entry in configs]
        return {'created':len(saved),'schemes':saved}
