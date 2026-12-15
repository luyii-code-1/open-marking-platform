"""Technology subject split configuration (信息技术 / 通用技术) and section-level score projection."""
from decimal import Decimal
from fastapi import HTTPException

from .merged_questions import label as question_label
from .question_numbers import (
    format_number_ranges,
    is_valid_question_number,
    normalize_question_number,
    question_all_numbers,
    question_number_str,
    question_sort_key,
)
from .subject_scope import TECHNOLOGY_SUBJECTS

TECH_SECTIONS = (
    ('it', '信息技术'),
    ('gt', '通用技术'),
)
TECH_SECTION_KEYS = frozenset(key for key, _ in TECH_SECTIONS)
TECH_SECTION_LABELS = dict(TECH_SECTIONS)


def is_technology_subject(name: str | None) -> bool:
    return bool(name and (name.strip() in TECHNOLOGY_SUBJECTS or '技术' in name.strip()))


def normalize_subject_sections(raw) -> list[dict]:
    """Return canonical sorted sections `[{'key', 'label', 'question_numbers'}]` or `[]` when empty."""
    if not isinstance(raw, list):
        return []
    by_key: dict[str, dict[str, object]] = {}
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        key = entry.get('key')
        if key not in TECH_SECTION_KEYS:
            continue
        bucket = by_key.setdefault(key, {})
        nums = entry.get('question_numbers')
        if not isinstance(nums, list):
            continue
        for item in nums:
            norm = normalize_question_number(item)
            if norm is not None:
                bucket[question_number_str(norm)] = norm
    result = []
    for key, label in TECH_SECTIONS:
        bucket = by_key.get(key)
        if not bucket:
            continue
        ordered = sorted(bucket.values(), key=question_sort_key)
        result.append({'key': key, 'label': label, 'question_numbers': ordered})
    return result if any(item['question_numbers'] for item in result) else []


def active_sections(template: dict | None) -> list[dict]:
    if not isinstance(template, dict):
        return []
    return normalize_subject_sections(template.get('subject_sections'))


def section_map_for_template(template: dict | None) -> dict[str, dict]:
    mapping: dict[str, dict] = {}
    for sec in active_sections(template):
        info = {'key': sec['key'], 'label': sec['label']}
        for num in sec['question_numbers']:
            mapping[question_number_str(num)] = info
    return mapping


def question_sections(template: dict | None, question: dict | None) -> list[dict]:
    """Return distinct configured sections touched by `question` (in canonical order)."""
    if not template or not question:
        return []
    smap = section_map_for_template(template)
    if not smap:
        return []
    found: dict[str, dict] = {}
    for num in question_all_numbers(question):
        info = smap.get(question_number_str(num))
        if info:
            found[info['key']] = info
    return [found[key] for key, _ in TECH_SECTIONS if key in found]


def question_section(template: dict | None, question: dict | None) -> dict | None:
    matched = question_sections(template, question)
    return matched[0] if len(matched) == 1 else None


def questions_for_section(template: dict, section_key: str) -> list[dict]:
    if section_key not in TECH_SECTION_KEYS:
        raise HTTPException(422, '技术分科筛选参数无效')
    sections = active_sections(template)
    target = next((s for s in sections if s['key'] == section_key), None)
    if not target or not target['question_numbers']:
        raise HTTPException(422, f'当前题卡尚未配置{TECH_SECTION_LABELS[section_key]}题号')
    num_keys = {question_number_str(n) for n in target['question_numbers']}
    return [
        q
        for q in template.get('questions', [])
        if any(question_number_str(n) in num_keys for n in question_all_numbers(q))
    ]


def section_summary(template: dict | None) -> list[dict]:
    """Return per-section metadata (`key`, `label`, `question_count`, `points`, `question_numbers`) if active."""
    if not isinstance(template, dict):
        return []
    sections = active_sections(template)
    if not sections:
        return []
    out = []
    for sec in sections:
        num_keys = {question_number_str(n) for n in sec['question_numbers']}
        matched = [
            q
            for q in template.get('questions', [])
            if any(question_number_str(n) in num_keys for n in question_all_numbers(q))
        ]
        total_points = sum((Decimal(str(q.get('points', 0))) for q in matched), Decimal('0'))
        out.append({
            'key': sec['key'],
            'label': sec['label'],
            'question_count': len(matched),
            'points': float(round(total_points, 2)),
            'question_numbers': list(sec['question_numbers']),
        })
    return out


def validate_subject_sections(template: dict, *, complete: bool = False) -> list[str]:
    """Validate optional `subject_sections`. When configured and `complete=True`, enforce full coverage."""
    raw = template.get('subject_sections')
    if raw is None or raw == []:
        return []
    if not isinstance(raw, list):
        return ['特殊设定配置格式无效']
    if all(isinstance(entry, dict) and not entry.get('question_numbers') for entry in raw):
        return []

    errors: list[str] = []
    seen_keys: set[str] = set()
    by_key: dict[str, dict[str, object]] = {}
    for entry in raw:
        if not isinstance(entry, dict):
            return ['特殊设定分科条目格式无效']
        key = entry.get('key')
        if key not in TECH_SECTION_KEYS:
            errors.append('特殊设定仅支持信息技术与通用技术两个分科')
            continue
        if key in seen_keys:
            errors.append(f'特殊设定中「{TECH_SECTION_LABELS[key]}」重复配置')
            continue
        seen_keys.add(key)
        nums = entry.get('question_numbers', [])
        if not isinstance(nums, list):
            errors.append(f'特殊设定中「{TECH_SECTION_LABELS[key]}」题号列表无效')
            continue
        bucket: dict[str, object] = {}
        for item in nums:
            if not is_valid_question_number(item):
                errors.append(f'特殊设定中「{TECH_SECTION_LABELS[key]}」含无效题号：{item}')
                continue
            bucket[question_number_str(item)] = item
        by_key[key] = bucket

    if errors:
        return errors

    if not any(by_key.values()):
        return []

    it_nums = by_key.get('it', {})
    gt_nums = by_key.get('gt', {})

    overlap_keys = sorted(set(it_nums) & set(gt_nums), key=question_sort_key)
    if overlap_keys:
        formatted = format_number_ranges([it_nums[k] for k in overlap_keys])
        errors.append(f'特殊设定中信息技术和通用技术题号不能重复：{formatted}')

    questions = template.get('questions', [])
    existing_keys: dict[str, object] = {}
    for q in questions:
        for num in question_all_numbers(q):
            existing_keys[question_number_str(num)] = num

    for key, label in TECH_SECTIONS:
        bucket = by_key.get(key, {})
        unknown = [bucket[k] for k in bucket if k not in existing_keys]
        if unknown:
            errors.append(f'特殊设定「{label}」包含题卡中不存在的题号：{format_number_ranges(unknown)}')

    for q in questions:
        nums = question_all_numbers(q)
        if len(nums) <= 1:
            continue
        keys = [question_number_str(n) for n in nums]
        in_it = [k for k in keys if k in it_nums]
        in_gt = [k for k in keys if k in gt_nums]
        if in_it and in_gt:
            errors.append(f'特殊设定中第 {question_label(q)} 题组不能拆分到不同分科')
        elif (in_it or in_gt) and len(in_it) + len(in_gt) != len(keys):
            errors.append(f'特殊设定中第 {question_label(q)} 题组需整组归入同一分科')

    if complete and not errors:
        if not it_nums or not gt_nums:
            missing_sec = '通用技术' if it_nums else '信息技术'
            errors.append(f'已启用技术分科设定，请至少为「{missing_sec}」分配 1 道题')
        assigned = set(it_nums) | set(gt_nums)
        unassigned = [existing_keys[k] for k in existing_keys if k not in assigned]
        if unassigned:
            ordered_unassigned = sorted(unassigned, key=question_sort_key)
            preview = format_number_ranges(ordered_unassigned[:12])
            suffix = ' 等' if len(ordered_unassigned) > 12 else ''
            errors.append(f'特殊设定尚未覆盖全部题目，未归类题号：{preview}{suffix}')

    return errors


def project_row_to_section(row: dict, section_questions: list[dict], section_key=None) -> dict:
    """Project one student's score row onto a technology section (raw scores only, never converted)."""
    ids = set(row['_section_member_ids'].get(section_key, [])) if section_key and '_section_member_ids' in row else {q['id'] for q in section_questions}
    members = row.get('_score_members')
    labels = ([label for label, qids in members.items() if qids and set(qids) <= ids]
              if members is not None else [question_label(q) for q in section_questions])
    unsplittable = [label for label, qids in (members or {}).items() if set(qids) & ids and not set(qids) <= ids]
    raw_scores = row.get('scores') or {}
    sub_scores = row.get('sub_scores') or {}
    sec_scores = {lbl: raw_scores.get(lbl) for lbl in labels if lbl in raw_scores or row.get('status') in ('completed', 'pending')}
    sec_sub_scores = {lbl: sub_scores[lbl] for lbl in labels if lbl in sub_scores}

    base = {
        **row,
        'converted_score': None,
        'scores': sec_scores,
        'total_questions': len(labels) + len(unsplittable),
        'unsplittable_pools': unsplittable,
    }
    if sec_sub_scores:
        base['sub_scores'] = sec_sub_scores
    else:
        base.pop('sub_scores', None)

    status = row.get('status')
    if status in ('duplicate_subject', 'unscanned'):
        base.update(
            total=None,
            scored_total=None,
            scored_questions=0,
            partial=False,
            scores={} if status == 'duplicate_subject' else {lbl: None for lbl in labels},
        )
        return base

    if status == 'absent':
        base.update(
            total=0 if row.get('total') == 0 else None,
            scored_total=0 if row.get('scored_total') == 0 else None,
            scored_questions=len(labels) if row.get('total') == 0 else 0,
            partial=False,
            scores={lbl: 0 for lbl in labels} if row.get('total') == 0 else {lbl: None for lbl in labels},
        )
        return base

    present = [raw_scores.get(lbl) for lbl in labels if raw_scores.get(lbl) is not None]
    if labels and len(present) == len(labels) and not unsplittable:
        total = round(sum(float(v) for v in present), 2)
        base.update(
            status='completed',
            total=total,
            scored_total=total,
            scored_questions=len(present),
            partial=False,
        )
    elif present:
        scored_total = round(sum(float(v) for v in present), 2)
        base.update(
            status='pending',
            total=None,
            scored_total=scored_total,
            scored_questions=len(present),
            partial=True,
        )
    else:
        base.update(
            status='pending',
            total=None,
            scored_total=None,
            scored_questions=0,
            partial=False,
        )
    return base


def score_projection(template, assignments):
    """Attach score-column ownership using only IDs, with no answer-key data."""
    from .review_pools import result_columns_for_template
    cols = result_columns_for_template(template, assignments)
    members = {c['label']: c.get('member_ids') or ([q['id'] for q in c['questions']] if c['kind'] == 'pool' else [c['question']['id']]) for c in cols}
    sections = {sec['key']: [q['id'] for q in questions_for_section(template, sec['key'])] for sec in active_sections(template)}
    unsplittable = [label for label, ids in members.items() if len([key for key, qids in sections.items() if set(ids) & set(qids)]) > 1]
    return {'_score_members': members, '_section_member_ids': sections, 'unsplittable_pools': unsplittable}
