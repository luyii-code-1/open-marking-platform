"""Read-only image audit. Candidate flags are review hints, not corrected answers.

No answer key is used to infer student marks. No database or network is accessed.
"""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from pathlib import Path

import cv2
import numpy as np

from scan_core import omr


def native_metrics(image, template, side):
    entries, stacks = [], {}
    paper = omr._estimate_paper_level(image)
    threshold = omr._resolve_calibrated_threshold(image, template)
    for q in template['questions']:
        if q['type'] == 'subjective':
            continue
        for region in q['regions']:
            if int(region['page']) != (1 if side == 'front' else 2):
                continue
            style = q.get('choice_style')
            options = omr._registered_choice_bubbles(image, q, region)
            crops = {}
            for label, x, y in options:
                crop = omr._ink_crop(image, x, y, 1.5 if style == 'compact' else 1.1,
                                     half_height=.85 if style == 'compact' else .75)
                crops[label] = crop
                stacks.setdefault((style, label), []).append(crop)
            entries.append((q, region, options, crops))
    templates = omr._build_blank_templates(stacks, paper)
    result = []
    for q, region, options, crops in entries:
        style = q.get('choice_style')
        metrics = {label: omr._bubble_metrics(crop, threshold if style else 135, paper,
                                             templates.get((style, label)))
                   for label, crop in crops.items()}
        result.append((q, region, options, metrics))
    return result


def probe_votes(image, options):
    """Independent darkness outside central printed letters, at small offsets.

    Votes only expose instability; they never establish a correct answer.
    """
    votes, details = [], []
    offsets = ((0, 0), (-.5, 0), (.5, 0), (0, -.5), (0, .5), (0, -1), (0, 1))
    if not options:
        return {}, []
    cx = np.array([[round((x + dx) * 4) for dx, dy in offsets] for _, x, y in options])
    cy = np.array([[round((y + dy) * 4) for dx, dy in offsets] for _, x, y in options])
    ys = np.clip(cy[:, :, None, None] + np.arange(-3, 4)[None, None, :, None], 0, image.shape[0]-1)
    xs = np.clip(cx[:, :, None, None] + np.array([-6,-5,-4,3,4,5])[None, None, None, :], 0, image.shape[1]-1)
    ink = np.clip((245-image[ys, xs].astype(np.float32))/245, 0, 1)
    strengths = ink.mean(axis=(2,3))
    for index, (dx, dy) in enumerate(offsets):
        scores = {label: float(strengths[i, index]) for i, (label, _, _) in enumerate(options)}
        ranked = sorted(scores, key=scores.get, reverse=True)
        top = ranked[0]
        gap = scores[top] - scores[ranked[1]] if len(ranked) > 1 else 0
        votes.append(top if scores[top] >= .16 and gap >= .065 else '?')
        details.append({'dx': dx, 'dy': dy, 'scores': scores})
    return dict(Counter(votes)), details


def audit_page(page, template, submissions, images):
    result = {'id': page['id'], 'template_id': template['id'], 'side': page['side'],
              'items': [], 'flags': []}
    try:
        suffix = '.jpg' if page.get('upload_format') == 'jpeg-sheet-1' else '.image'
        data = (images / 'pages' / (page['id'] + suffix)).read_bytes()
        actual = hashlib.sha256(data).hexdigest()
        expected = page.get('normalized_sha256' if suffix == '.jpg' else 'sha256')
        if expected and expected != actual:
            raise ValueError('image hash mismatch')
        image, _ = omr.decode(data, template)
        source_bitonal = omr._bitonal_image(image)
        if suffix != '.jpg':
            image = omr.normalize_scan(image, template, page['side'])
        result['sha256'] = actual
        external = bool(omr.compatible_omr.profile(template))
        result['external'] = external
        no_candidate = {**template, 'candidate_length': 0}
        if external:
            try:
                _, selections = omr.compatible_omr.read(image, template, page['side'])
            except omr.compatible_omr.UncertainMarks as error:
                selections = error.selections
                result['existing_uncertain'] = error.questions
            entries = []
            for q in template['questions']:
                if q['type'] == 'subjective' or int(q['regions'][0]['page']) != (1 if page['side'] == 'front' else 2):
                    continue
                samples = {chr(65 + i): omr.compatible_omr._mark_sample(image, box)
                           for i, box in enumerate(q['external_options'])}
                metrics = {label: {'ink_mean': raw, 'ink_area': float(np.mean(binary)),
                                    'darkness': raw, 'has_tmpl': False}
                           for label, (raw, binary) in samples.items()}
                entries.append((q, q['regions'][0], [], metrics))
        else:
            # This deliberately removes the production 'only recover blanks' guard.
            _, selections = omr._read_normalized(image, no_candidate, page['side'],
                                                bitonal=source_bitonal, register_rows=True)
            entries = native_metrics(image, template, page['side'])
        owners = submissions.get(page['id'], [])
        owner = owners[0] if len(owners) == 1 else {}
        overrides = owner.get('objective_overrides', {})
        for q, region, options, metrics in entries:
            stored = sorted(page.get('selections', {}).get(q['id'], []))
            current = sorted(overrides.get(q['id'], stored))
            alternate = sorted(selections.get(q['id'], []))
            manual = q['id'] in overrides
            scores = {label: value['ink_mean'] for label, value in metrics.items()}
            ranked = sorted(scores, key=scores.get, reverse=True)
            top = ranked[0] if ranked else None
            reasons = []
            if current and alternate != current:
                reasons.append('unrestricted_recognition_diff')
            if manual:
                reasons.append('manual_override')
            if current and top:
                selected_strength = max((scores.get(label, 0) for label in current), default=0)
                if top not in current and scores[top] >= .16 and scores[top] - selected_strength >= .07:
                    reasons.append('different_dominant_ink')
                if selected_strength < (.20 if external else .065):
                    reasons.append('weak_selected_ink')
                extra = [label for label in ranked if label not in current and
                         scores[label] >= max(.23 if external else .17, selected_strength * .60)
                         and metrics[label]['ink_area'] >= .25]
                if extra:
                    reasons.append('extra_mark_or_erasure')
                if q['type'] == 'single' and len(current) > 1:
                    reasons.append('multiple_marks_observed')
            elif not current and alternate:
                reasons.append('blank_recovery')
            votes, probes = probe_votes(image, options) if options and current else ({}, [])
            if any(label != '?' and label not in current and count >= 4 for label, count in votes.items()):
                reasons.append('stable_different_probe_winner')
            item = {'question_id': q['id'], 'number': q['number'], 'type': q['type'],
                    'stored': stored, 'current': current, 'alternate': alternate,
                    'manual_override': manual, 'reasons': reasons,
                    'scores': {k: round(v, 4) for k, v in scores.items()}, 'probe_votes': votes}
            result['items'].append(item)
            if not reasons:
                continue
            record = {**item, 'page_id': page['id'], 'template_id': template['id'],
                      'candidate_number': owner.get('candidate_number', page.get('candidate_number')),
                      'submission_id': owner.get('id'), 'owner_count': len(owners),
                      'group_id': owner.get('group_id'), 'options': options,
                      'region': region, 'external_options': q.get('external_options'),
                      'metrics': metrics, 'probe_votes': votes, 'probes': probes,
                      'review_status': 'unreviewed'}
            result['flags'].append(record)
        return result
    except Exception as error:
        result['error'] = type(error).__name__ + ': ' + str(error)
        return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--snapshot', type=Path, required=True)
    parser.add_argument('--images', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--workers', type=int, default=3)
    args = parser.parse_args()
    cv2.setNumThreads(1)
    snapshot = json.loads(args.snapshot.read_text(encoding='utf-8'))
    templates = {t['id']: t for t in snapshot['templates']}
    batches = {b['id']: b for b in snapshot['batches']}
    submissions = {}
    for submission in snapshot['submissions']:
        for pid in submission.get('pages', []):
            submissions.setdefault(pid, []).append(submission)
    rows = []
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        for row in pool.map(lambda p: audit_page(p, templates[batches[p['batch_id']]['template_id']],
                                                submissions, args.images), snapshot['pages']):
            rows.append(row)
            if len(rows) % 250 == 0:
                print('audited', len(rows), '/', len(snapshot['pages']), flush=True)
    summary = {'pages': len(rows), 'errors': sum('error' in r for r in rows),
               'objective_items': sum(len(r['items']) for r in rows),
               'nonempty_items': sum(bool(q['current']) for r in rows for q in r['items']),
               'flags': sum(len(r['flags']) for r in rows),
               'reasons': dict(Counter(reason for r in rows for q in r['flags'] for reason in q['reasons']))}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps({'snapshot_sha256': hashlib.sha256(args.snapshot.read_bytes()).hexdigest(),
                                       'audit_source_sha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
                                       'summary': summary, 'pages': rows}, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps(summary, indent=2))


if __name__ == '__main__':
    main()
