import io
import unittest
import json
from uuid import uuid4

from fastapi import HTTPException, UploadFile
from server import db

from server.conversion import convert, import_table
from server.conversion_workbooks import extract_schemes, read_workbook
from server.conversion_workbooks import import_workbook


class WorkbookConversionTests(unittest.TestCase):
    def test_assigned_left_subject_raw_right_precision_and_empty_ranks(self):
        self.assertIn('97.363', import_table('原始分,赋分\n97.363,100'.encode(),'threshold')['table'])
        wb = read_workbook('赋分,物理,化学\n100,97.363,97.4\n99,90.318,90.334\n40,9.267,—\n'.encode(),'school.csv')
        result = extract_schemes(wb,[{'raw_column':1,'name':'物理'},{'raw_column':2,'name':'化学'}],match='down',bounds='clamp')
        self.assertEqual(result[0]['config']['table']['97.363'],'100')
        self.assertEqual(result[1]['skipped'],1)
        self.assertEqual(convert(95,result[0]['config']),99)
        self.assertEqual(convert(100,result[0]['config']),100)
        self.assertEqual(convert(0,result[0]['config']),40)
        self.assertEqual(convert(97.363,result[0]['config']),100)
        self.assertEqual(convert(0,result[1]['config']),40)

    def test_exact_and_upper_matching_remain_explicit(self):
        wb = read_workbook('赋分,物理\n100,97.363\n99,90.318\n40,9.267\n'.encode(),'school.csv')
        exact = extract_schemes(wb,[{'raw_column':1}])[0]['config']
        with self.assertRaises(ValueError):convert(95,exact)
        upper = extract_schemes(wb,[{'raw_column':1}],match='up')[0]['config']
        self.assertEqual(convert(95,upper),100)

    def test_duplicate_conflicting_scores_and_inverted_table_are_rejected(self):
        for text in ['赋分,物理\n100,90\n99,90\n','赋分,物理\n100,80\n99,90\n']:
            wb=read_workbook(text.encode(),'school.csv')
            with self.assertRaises(ValueError):extract_schemes(wb,[{'raw_column':1}])

    def test_multiple_sheets_and_title_rows_can_be_selected(self):
        from openpyxl import Workbook
        book=Workbook();book.active.title='说明';sheet=book.create_sheet('赋分表')
        sheet.append(['考试赋分方案']);sheet.append(['赋分','物理']);sheet.append([100,97.363]);sheet.append([40,9.267])
        data=io.BytesIO();book.save(data);book.close()
        wb=read_workbook(data.getvalue(),'school.xlsx',sheet='赋分表')
        self.assertEqual(wb['header_row'],2)
        self.assertEqual(wb['sheets'],['说明','赋分表'])
        self.assertEqual(extract_schemes(wb,[{'raw_column':1}])[0]['row_count'],2)


class WorkbookPersistenceTests(unittest.TestCase):
    def test_batch_preview_is_read_only_save_is_atomic_and_retry_is_idempotent(self):
        db.initialize()
        actor = {'id':str(uuid4()),'role':'admin'}
        with db.connect() as con:
            project = db.put(con,'projects',{'name':'exam','category':'exam'})
            db.put(con,'subjects',{'name':'物理','project_id':project['id']})
        raw = '赋分,物理,化学\n100,97.363,97.4\n40,9.267,3.244\n'.encode()
        settings = {'mappings':json.dumps([{'raw_column':1},{'raw_column':2}]),'sheet':'','header_row':0,
            'project_id':project['id'],'match':'down','bounds':'clamp','precision':2,
            'preview_sha':'','import_key':str(uuid4()),'current':actor}
        def invoke(action, **extra):
            return import_workbook(file=UploadFile(io.BytesIO(raw),filename='school.csv'),action=action,**{**settings,**extra})
        preview = invoke('preview')
        with db.connect() as con:self.assertFalse(db.objects(con,'score-conversions'))
        first = invoke('import',preview_sha=preview['preview_sha'])
        again = invoke('import',preview_sha=preview['preview_sha'])
        self.assertEqual([s['id'] for s in first['schemes']],[s['id'] for s in again['schemes']])
        self.assertEqual(first['created'],2)
        with self.assertRaises(HTTPException):invoke('import',preview_sha='stale')
        with db.connect() as con:
            self.assertEqual(len(db.objects(con,'score-conversions')),2)
            self.assertIsNone(db.get(con,project['id'],'projects').get('conversion_id'))
