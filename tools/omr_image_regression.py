"""Compare two OMR implementations against an offline scan inventory; never writes DB.

Snapshot JSON contains pages, batches and templates (lists of object bodies).
Images live below <images>/pages, using the server's .jpg/.image convention.
The baseline source must be an explicitly saved scan_core/omr.py revision.
"""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import hashlib
import importlib.util
import json
from pathlib import Path
import time

import cv2

from scan_core import omr


def load_baseline(path):
    spec = importlib.util.spec_from_file_location('scan_core._omr_baseline', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def recognize(engine, image, template, page):
    start = time.perf_counter()
    try:
        # Uploaded corrected external sheets bypass anchor normalization in the
        # production objective-reprocess path as well.
        if page.get('upload_format') == 'jpeg-sheet-1' and engine.compatible_omr.profile(template):
            candidate, selections = engine.compatible_omr.read(image, template, page['side'])
        else:
            _, candidate, selections = engine.recognize(image, template, page['side'])
        return {'candidate': candidate, 'selections': selections,
                'seconds': time.perf_counter() - start}
    except Exception as error:
        result = {'error': type(error).__name__ + ': ' + str(error),
                  'seconds': time.perf_counter() - start}
        if hasattr(error, 'selections'):
            result.update(selections=error.selections, candidate=error.candidate)
        return result


def run_page(page, templates, batches, root, baseline):
    row = {'id': page['id'], 'side': page['side']}
    try:
        template_id = batches[page['batch_id']]['template_id']
        row['template_id'] = template_id
        template = templates[template_id]
        suffix = '.jpg' if page.get('upload_format') == 'jpeg-sheet-1' else '.image'
        data = (root / 'pages' / (page['id'] + suffix)).read_bytes()
        expected = page.get('normalized_sha256' if suffix == '.jpg' else 'sha256')
        if expected and hashlib.sha256(data).hexdigest() != expected:
            raise ValueError('image hash mismatch')
        image, _ = omr.decode(data, template)
        row['baseline'] = recognize(baseline, image, template, page)
        row['current'] = recognize(omr, image, template, page)
        old = row['baseline'].get('selections', {})
        new = row['current'].get('selections', {})
        row['algorithm_diff'] = {
            qid: {'old': old.get(qid), 'new': new.get(qid)}
            for qid in old.keys() | new.keys() if old.get(qid) != new.get(qid)
        }
        stored = page.get('selections', {})
        row['stored_diff'] = {
            qid: {'old': stored.get(qid), 'new': value}
            for qid, value in new.items() if stored.get(qid) != value
        }
    except Exception as error:
        row['input_error'] = type(error).__name__ + ': ' + str(error)
    return row


def summarize(rows):
    return {
        'pages': len(rows),
        'input_errors': sum('input_error' in row for row in rows),
        'baseline_errors': Counter(row['baseline']['error'] for row in rows if row.get('baseline', {}).get('error')),
        'current_errors': Counter(row['current']['error'] for row in rows if row.get('current', {}).get('error')),
        'algorithm_changed_pages': sum(bool(row.get('algorithm_diff')) for row in rows),
        'algorithm_changed_items': sum(len(row.get('algorithm_diff', {})) for row in rows),
        'stored_changed_pages': sum(bool(row.get('stored_diff')) for row in rows),
        'stored_changed_items': sum(len(row.get('stored_diff', {})) for row in rows),
        'candidate_changes': sum(row['baseline'].get('candidate') != row['current'].get('candidate')
                                 for row in rows if 'current' in row),
        **{name + '_blank_items': sum(not value for row in rows
                                      for value in row.get(name, {}).get('selections', {}).values())
           for name in ('baseline', 'current')},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--snapshot', required=True, type=Path)
    parser.add_argument('--images', required=True, type=Path)
    parser.add_argument('--baseline-source', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--workers', type=int, default=3)
    args = parser.parse_args()
    snapshot = json.loads(args.snapshot.read_text(encoding='utf-8'))
    templates = {item['id']: item for item in snapshot['templates']}
    batches = {item['id']: item for item in snapshot['batches']}
    baseline = load_baseline(args.baseline_source)
    cv2.setNumThreads(1)
    rows = []
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        for row in pool.map(lambda page: run_page(page, templates, batches, args.images, baseline), snapshot['pages']):
            rows.append(row)
            if len(rows) % 250 == 0:
                print('processed', len(rows), '/', len(snapshot['pages']), flush=True)
    report = {'source_hashes': {
        'baseline': hashlib.sha256(args.baseline_source.read_bytes()).hexdigest(),
        'current': hashlib.sha256(Path(omr.__file__).read_bytes()).hexdigest(),
        'snapshot': hashlib.sha256(args.snapshot.read_bytes()).hexdigest(),
    }, 'summary': summarize(rows), 'templates': {
        tid: summarize([row for row in rows if row.get('template_id') == tid])
        for tid in sorted({row.get('template_id') for row in rows} - {None})
    }, 'pages': rows}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps(report['summary'], ensure_ascii=True, indent=2))


if __name__ == '__main__':
    main()
