"""Regression checks for stale workbench links without touching an application database."""
from contextlib import ExitStack
from copy import deepcopy
import unittest
from unittest.mock import MagicMock, patch

from fastapi import HTTPException
from server import paper_workbench as workbench


class WorkbenchAdmissionSafetyTests(unittest.TestCase):
    def setUp(self):
        self.rows = {
            'scan-batches': [{'id': 'batch', 'group_id': 'group', 'template_id': 'template', 'status': 'front'}],
            'groups': [{'id': 'group', 'template_id': 'template'}],
            'templates': [{'id': 'template', 'sides': 1, 'candidate_length': 3}],
            'pages': [{'id': 'page', 'batch_id': 'batch', 'sequence': 1, 'side': 'front', 'status': 'recognized'}],
            'submissions': [], 'statistics-responses': [],
        }
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        connection = MagicMock()
        connection.__enter__.return_value = connection
        self.stack.enter_context(patch.object(workbench, 'connect', return_value=connection))
        self.stack.enter_context(patch.object(workbench, 'writable'))
        self.stack.enter_context(patch.object(workbench, 'require', side_effect=self.get))
        self.writes = self.stack.enter_context(patch.object(workbench, 'put'))
        for module in ('server.paper_workbench', 'server.workflow'):
            self.stack.enter_context(patch(module + '.find', side_effect=self.find))
            self.stack.enter_context(patch(module + '.get', side_effect=self.get))
        self.stack.enter_context(patch.object(workbench, 'objects', side_effect=lambda db, kind: deepcopy(self.rows.get(kind, []))))

    def find(self, db, kind, **filters):
        return deepcopy([r for r in self.rows.get(kind, []) if all(r.get(k) == v for k, v in filters.items())])

    def get(self, db, identifier, kind=None):
        return next((deepcopy(r) for k, rows in self.rows.items() if kind is None or kind == k
                     for r in rows if r['id'] == identifier), None)

    def assert_stale_sheet_is_protected(self):
        with self.assertRaises(HTTPException) as error:
            workbench.save_and_admit_unpaired_sheet({'batch_id': 'batch', 'sequence': 1}, {'id': 'admin'})
        self.assertEqual(error.exception.status_code, 404)
        with self.assertRaises(HTTPException) as error:
            workbench.get_workbench_sheet('unpaired:batch:1', {'id': 'admin'})
        self.assertEqual(error.exception.status_code, 404)
        result = workbench.exclude_unpaired_sheets({'items': ['unpaired:batch:1']}, {'id': 'admin'})
        self.assertEqual(result['excluded_pages'], 0)
        self.assertFalse(any(call.args[1] == 'pages' for call in self.writes.call_args_list))

    def test_legacy_admitted_original_cannot_be_readmitted_or_excluded(self):
        self.rows['submissions'] = [{'id': 'submission', 'group_id': 'group', 'pages': ['page']}]
        self.assert_stale_sheet_is_protected()

    def test_statistics_original_cannot_be_readmitted_or_excluded(self):
        self.rows['templates'][0]['statistics_sheet'] = True
        self.rows['statistics-responses'] = [{'id': 'response', 'batch_id': 'batch', 'pages': ['page']}]
        self.assert_stale_sheet_is_protected()

    def test_explicit_admission_link_is_still_protected(self):
        self.rows['pages'][0]['linked_submission_id'] = 'submission'
        self.assert_stale_sheet_is_protected()

    def test_duplicate_fronts_cannot_be_silently_attached_to_one_submission(self):
        self.rows['pages'].append({**self.rows['pages'][0], 'id': 'duplicate'})
        with self.assertRaises(HTTPException) as error:
            workbench.save_and_admit_unpaired_sheet({'batch_id': 'batch'}, {'id': 'admin'})
        self.assertEqual(error.exception.status_code, 409)
        self.writes.assert_not_called()

    def test_linked_reassignment_respects_published_results(self):
        with self.assertRaises(HTTPException) as error:
            workbench._reassign_submission_in_tx(None, {}, {'frozen': True}, {}, '123', 'fix', 'admin')
        self.assertEqual(error.exception.status_code, 409)
        self.writes.assert_not_called()


if __name__ == '__main__':
    unittest.main()
