"""Multi-question grading pools, flexible split scoring, and score attribution."""
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import json
import math

from fastapi import HTTPException

from .db import find
from .merged_questions import label as question_label
from .question_numbers import format_number_ranges, question_all_numbers
from .scoring import cents


def _half_up_avg(left_cents, right_cents):
    return int(((Decimal(left_cents) + Decimal(right_cents)) / 2).quantize(Decimal('1'), rounding=ROUND_HALF_UP))


def pool_question_ids(assignment):
    if not isinstance(assignment, dict):
        return []
    raw = assignment.get('question_ids')
    if isinstance(raw, list) and raw:
        return list(dict.fromkeys(str(q) for q in raw if isinstance(q, str) and q))
    qid = assignment.get('question_id')
    return [qid] if isinstance(qid, str) and qid else []


def pool_questions(template, assignment):
    q_map = {q['id']: q for q in (template or {}).get('questions', []) if isinstance(q, dict) and q.get('id')}
    return [q_map[qid] for qid in pool_question_ids(assignment) if qid in q_map]


def pool_label(template, assignment):
    custom = str((assignment or {}).get('pool_name') or '').strip()
    if custom:
        return custom
    members = pool_questions(template, assignment)
    if not members:
        return ''
    if len(members) == 1:
        return question_label(members[0])
    all_nums = [n for q in members for n in question_all_numbers(q)]
    return format_number_ranges(all_nums, range_sep='～') or '、'.join(question_label(q) for q in members)


def question_scoring_point_items(question, *, include_question_prefix=False):
    """Expand `question['scoring_points']` into normalized `split_items` entries."""
    raw = question.get('scoring_points') if isinstance(question, dict) else None
    if not isinstance(raw, list) or not raw:
        return []
    qlabel = question_label(question)
    default_step = question.get('step', 0.5)
    out = []
    for idx, sp in enumerate(raw, 1):
        if not isinstance(sp, dict):
            continue
        sp_id = str(sp.get('id') or f'sp-{idx}').strip()
        sp_label = str(sp.get('label') or f'得分点{idx}').strip()
        if include_question_prefix and qlabel:
            display_label = f'{qlabel}{sp_label}' if sp_label.startswith(('(', '（')) else f'{qlabel}·{sp_label}'
        else:
            display_label = sp_label
        out.append({
            'id': f"{question['id']}:sp:{sp_id}" if include_question_prefix else sp_id,
            'label': display_label,
            'max_points': float(sp.get('max_points', 0)),
            'step': float(sp.get('step', default_step)),
            'question_ids': [question['id']],
            'scoring_point_id': sp_id,
        })
    return out


def _auto_split_items_for_members(members):
    if not any(isinstance(q.get('scoring_points'), list) and q['scoring_points'] for q in members):
        return []
    multi = len(members) > 1
    out = []
    for q in members:
        sp_items = question_scoring_point_items(q, include_question_prefix=multi)
        if sp_items:
            out.extend(sp_items)
        else:
            out.append({
                'id': f"q-{q['id']}",
                'label': question_label(q),
                'max_points': float(q.get('points', 0)),
                'step': float(q.get('step', 0.5)),
                'question_ids': [q['id']],
            })
    return out


def pool_effective_config(template, assignment, *, db=None, has_scores=None):
    members = pool_questions(template, assignment)
    if not members:
        return None
    anchor = members[0]
    total_cents = sum(cents(q.get('points', 0)) for q in members)
    total_points = round(total_cents / 100, 2)
    if len(members) == 1:
        review_mode = anchor.get('review_mode', 'single')
        threshold = anchor.get('threshold', 0)
        threshold_inclusive = anchor.get('threshold_inclusive', True)
        step = anchor.get('step', 0.5)
    else:
        review_mode = assignment.get('review_mode') if assignment.get('review_mode') in ('single', 'double') else anchor.get('review_mode', 'single')
        raw_thresh = assignment.get('threshold') if assignment.get('threshold') is not None else anchor.get('threshold', 2)
        threshold = min(total_points, float(raw_thresh)) if isinstance(raw_thresh, (int, float)) else min(total_points, 2.0)
        threshold_inclusive = assignment.get('threshold_inclusive') if type(assignment.get('threshold_inclusive')) is bool else anchor.get('threshold_inclusive', False)
        step_cents_list = [cents(q.get('step', 0.5)) for q in members if cents(q.get('step', 0.5)) > 0]
        step_cents = math.gcd(*step_cents_list) if step_cents_list else 50
        if step_cents <= 0 or total_cents % step_cents != 0:
            step_cents = 50 if total_cents % 50 == 0 else 100 if total_cents % 100 == 0 else 1
        step = round(step_cents / 100, 2)
    scoring_mode = assignment.get('scoring_mode', 'unified')
    if scoring_mode not in ('unified', 'split'):
        scoring_mode = 'unified'
    split_items = list(assignment.get('split_items') or []) if scoring_mode == 'split' else []
    if assignment.get('scoring_point_source') == 'off':
        scoring_mode = 'unified'
        split_items = []
    elif assignment.get('scoring_point_source') == 'template':
        locked = has_scores if has_scores is not None else (
            pool_has_scores(db, template.get('id'), [q['id'] for q in members])
            if db is not None and template.get('id')
            else None
        )
        if locked is False:
            auto_items = _auto_split_items_for_members(members)
            if auto_items:
                scoring_mode = 'split'
                split_items = auto_items
            else:
                scoring_mode = 'unified'
                split_items = []
        elif locked is None and (scoring_mode == 'unified' or not split_items):
            auto_items = _auto_split_items_for_members(members)
            if auto_items:
                scoring_mode = 'split'
                split_items = auto_items
    elif assignment.get('scoring_point_source') != 'off' and (scoring_mode == 'unified' or not split_items):
        auto_items = _auto_split_items_for_members(members)
        if auto_items:
            scoring_mode = 'split'
            split_items = auto_items
    if scoring_mode == 'split' and split_items:
        sp_steps = [cents(it.get('step', 0.5)) for it in split_items if cents(it.get('step', 0.5)) > 0]
        if sp_steps:
            g = math.gcd(*sp_steps)
            if g > 0 and total_cents % g == 0:
                step = round(g / 100, 2)
    regions = []
    for q in members:
        for r in q.get('regions', []):
            regions.append({**r, '_source_question_id': q['id']})
    return {
        'id': anchor['id'],
        'anchor_id': anchor['id'],
        'type': anchor.get('type', 'subjective'),
        'number': anchor.get('number'),
        'question_ids': [q['id'] for q in members],
        'members': members,
        'label': pool_label(template, assignment),
        'points': total_points,
        'points_cents': total_cents,
        'step': step,
        'review_mode': review_mode,
        'threshold': threshold,
        'threshold_inclusive': threshold_inclusive,
        'scoring_mode': scoring_mode,
        'split_items': split_items,
        'regions': regions,
    }


def assignment_for_question(db, template_id, question_id):
    """Find the assignment owning `question_id` (either as anchor or packed pool member)."""
    all_rows = find(db, 'assignments', template_id=template_id)
    direct = [a for a in all_rows if a.get('question_id') == question_id]
    if direct:
        return direct[-1]
    packed = [a for a in all_rows if question_id in pool_question_ids(a)]
    return packed[-1] if packed else None


def expand_pool_question_ids(db, template_id, question_ids):
    """Expand any anchor or member ID to every question ID belonging to touched pools."""
    expanded = set(question_ids or ())
    if not expanded or not template_id:
        return expanded
    for assignment in find(db, 'assignments', template_id=template_id):
        qids = pool_question_ids(assignment)
        if qids and (expanded & set(qids)):
            expanded.update(qids)
    return expanded


def clear_pool_results(db, submission_id, question, final_cents=None, *, clear_sub_scores=True):
    """Update anchor `review_results` (clearing stale `sub_scores_json`) and remove sibling member rows."""
    anchor_id = question.get('anchor_id', question['id']) if isinstance(question, dict) else question
    if clear_sub_scores:
        db.execute(
            'INSERT INTO review_results(submission_id,question_id,final_cents,sub_scores_json) VALUES(?,?,?,NULL) '
            'ON CONFLICT(submission_id,question_id) DO UPDATE SET final_cents=excluded.final_cents, sub_scores_json=NULL',
            (submission_id, anchor_id, final_cents),
        )
    else:
        db.execute(
            'INSERT INTO review_results(submission_id,question_id,final_cents) VALUES(?,?,?) '
            'ON CONFLICT(submission_id,question_id) DO UPDATE SET final_cents=excluded.final_cents',
            (submission_id, anchor_id, final_cents),
        )
    if isinstance(question, dict):
        for member_id in question.get('question_ids') or ():
            if member_id != anchor_id:
                db.execute('DELETE FROM review_results WHERE submission_id=? AND question_id=?', (submission_id, member_id))


def pool_has_scores(db, template_id: str, question_ids: list[str] | tuple[str, ...]) -> bool:
    """Return True if any completed task or review result exists for any question in this pool."""
    qids = [qid for qid in dict.fromkeys(question_ids or ()) if qid]
    if not qids:
        return False
    has_task = db.execute(
        """SELECT 1 FROM objects WHERE kind='tasks' AND deleted=0
           AND json_extract(body,'$.template_id')=?
           AND json_extract(body,'$.question_id')=ANY(?::text[])
           AND json_extract(body,'$.status')='completed' LIMIT 1""",
        (template_id, qids),
    ).fetchone()
    if has_task:
        return True
    has_result = db.execute(
        """SELECT 1 FROM review_results r
           JOIN objects s ON s.id=r.submission_id AND s.kind='submissions' AND s.deleted=0
           WHERE json_extract(s.body,'$.template_id')=? AND r.question_id=ANY(?::text[])
             AND (r.final_cents IS NOT NULL OR r.sub_scores_json IS NOT NULL) LIMIT 1""",
        (template_id, qids),
    ).fetchone()
    return has_result is not None


def sync_unscored_claimed_tasks(db, template_id: str, pool_cfg: dict, actor: str) -> int:
    """Propagate scoring_mode / split_items changes to live unscored claimed tasks."""
    from .db import put, mark_db_dirty
    anchor_id = pool_cfg['anchor_id']
    live_mode = pool_cfg['scoring_mode']
    live_splits = pool_cfg.get('split_items') or []
    updated = 0
    for task in find(db, 'tasks', template_id=template_id, question_id=anchor_id):
        if task.get('status') != 'claimed':
            continue
        changed = False
        if task.get('scoring_mode') != live_mode:
            task['scoring_mode'] = live_mode
            changed = True
        if live_mode == 'split':
            if task.get('split_items') != live_splits:
                task['split_items'] = live_splits
                changed = True
        elif 'split_items' in task:
            task.pop('split_items', None)
            changed = True
        if changed:
            put(db, 'tasks', task, actor, audit_action='review.sync-scoring-mode')
            updated += 1
    if updated:
        mark_db_dirty(db, 'tasks')
    return updated


def validate_pool_assignment(db, template, assignment):
    """Validate multi-question pool structure & split items; returns `(pool_cfg, absorbed_assignment_ids)`."""
    tid = template['id']
    qids = pool_question_ids(assignment)
    if not qids:
        raise HTTPException(422, '请选择至少一道主观题')
    q_map = {q['id']: q for q in template.get('questions', [])}
    members = []
    for qid in qids:
        q = q_map.get(qid)
        if q is None:
            raise HTTPException(422, '题目不存在')
        if q.get('type') != 'subjective':
            raise HTTPException(422, '客观题无需分配教师')
        members.append(q)
    assignment['question_ids'] = qids
    assignment['question_id'] = qids[0]

    qset = set(qids)
    absorbed_ids = []
    current_id = assignment.get('id')
    for other in find(db, 'assignments', template_id=tid):
        if current_id and other['id'] == current_id:
            continue
        other_qids = set(pool_question_ids(other))
        if not (other_qids & qset):
            continue
        active_tasks = [
            t for t in find(db, 'tasks', template_id=tid, question_id=other['question_id'])
            if t.get('status') in ('claimed', 'completed', 'reported') or t.get('exception_assignment')
        ]
        if active_tasks:
            raise HTTPException(409, '待合并的题目中已有评阅或领卷记录，无法重组分配池')
        if not other_qids <= qset:
            raise HTTPException(409, '所选题目已属于其他合并分配池，请先编辑或解散原分配池')
        absorbed_ids.append(other['id'])

    if 'pool_name' in assignment and assignment['pool_name'] is not None:
        pname = str(assignment['pool_name']).strip()
        if len(pname) > 64 or any(ord(c) < 32 for c in pname):
            raise HTTPException(422, '分配池名称应为 64 字以内的有效文字')
        assignment['pool_name'] = pname

    scoring_mode = assignment.get('scoring_mode', 'unified')
    if scoring_mode not in ('unified', 'split'):
        raise HTTPException(422, '给分方式无效')
    source = assignment.get('scoring_point_source')
    if source not in (None, 'off', 'template', 'custom'):
        raise HTTPException(422, '分点给分来源无效')
    if source == 'off':
        scoring_mode = 'unified'
    elif source == 'template':
        items = _auto_split_items_for_members(members)
        if not items:
            raise HTTPException(422, '所选题目没有题卡得分点')
        assignment['split_items'] = items
        scoring_mode = 'split'
    elif source == 'custom':
        scoring_mode = 'split'
    assignment['scoring_mode'] = scoring_mode

    from .subject_sections import question_sections
    member_sections = {q['id']: {s['key'] for s in question_sections(template, q)} for q in members}
    crosses_sections = len(set().union(*member_sections.values())) > 1
    if crosses_sections and scoring_mode != 'split':
        raise HTTPException(422, '跨技术分科的合并池须使用分项给分并绑定题目')
    total_cents = sum(cents(q['points']) for q in members)
    if scoring_mode == 'split':
        raw_items = assignment.get('split_items')
        has_sp_source = any(isinstance(raw, dict) and raw.get('scoring_point_id') for raw in (raw_items or ()))
        min_items = 1 if has_sp_source else 2
        if not isinstance(raw_items, list) or len(raw_items) < min_items or len(raw_items) > 100:
            raise HTTPException(422, f'独立分项给分至少需要 {min_items} 个给分项')
        seen_ids = set()
        seen_whole_qids = set()
        sp_cents_by_qid = {}
        seen_bound_qids = set()
        cleaned_items = []
        sum_cents = 0
        for idx, raw in enumerate(raw_items, 1):
            if not isinstance(raw, dict):
                raise HTTPException(422, '给分项配置无效')
            sid = str(raw.get('id') or f'part-{idx}').strip()
            slabel = str(raw.get('label') or '').strip()
            if not 1 <= len(sid) <= 64 or sid in seen_ids:
                raise HTTPException(422, f'第 {idx} 个给分项编号无效或重复')
            if not 1 <= len(slabel) <= 64 or any(ord(c) < 32 for c in slabel):
                raise HTTPException(422, f'第 {idx} 个给分项名称无效')
            seen_ids.add(sid)
            try:
                max_cents = cents(raw.get('max_points'))
                if max_cents <= 0:
                    raise ValueError()
                step_val = raw.get('step', 0.5)
                step_cents = cents(step_val)
                if step_cents <= 0 or max_cents % step_cents != 0:
                    raise ValueError()
            except (ValueError, TypeError, InvalidOperation, OverflowError):
                raise HTTPException(422, f'给分项“{slabel}”满分与步长无效，或满分不能被步长整除') from None
            item = {
                'id': sid,
                'label': slabel,
                'max_points': round(max_cents / 100, 2),
                'step': round(step_cents / 100, 2),
            }
            sp_id = str(raw.get('scoring_point_id') or '').strip()
            if sp_id:
                item['scoring_point_id'] = sp_id
            if raw.get('question_ids'):
                bqids = list(dict.fromkeys(str(x) for x in raw['question_ids'] if isinstance(x, str)))
                if any(qid not in qset for qid in bqids):
                    raise HTTPException(422, f'给分项“{slabel}”关联的题目不在当前分配池内')
                if sp_id:
                    if len(bqids) != 1:
                        raise HTTPException(422, f'得分点“{slabel}”须关联单个所属大题')
                    target_qid = bqids[0]
                    if target_qid in seen_whole_qids:
                        raise HTTPException(422, '同一题目不能既整题关联又拆分为得分点')
                    sp_cents_by_qid[target_qid] = sp_cents_by_qid.get(target_qid, 0) + max_cents
                    seen_bound_qids.add(target_qid)
                else:
                    if any(qid in seen_bound_qids or qid in sp_cents_by_qid for qid in bqids):
                        raise HTTPException(422, '同一题目不能重复关联到多个给分项')
                    seen_whole_qids.update(bqids)
                    seen_bound_qids.update(bqids)
                    if sum(cents(q_map[qid]['points']) for qid in bqids) != max_cents:
                        raise HTTPException(422, f'给分项“{slabel}”的分值须与关联题目满分一致')
                item['question_ids'] = bqids
            if raw.get('item_numbers'):
                item['item_numbers'] = list(raw['item_numbers'])
            cleaned_items.append(item)
            sum_cents += max_cents
        for target_qid, sp_sum in sp_cents_by_qid.items():
            if sp_sum != cents(q_map[target_qid]['points']):
                raise HTTPException(422, f'第 {q_map[target_qid].get("number")} 题各得分点满分之和须等于该题满分')
        if sum_cents != total_cents:
            raise HTTPException(422, f'各给分项满分之和（{sum_cents / 100:g}）须等于分配池总满分（{total_cents / 100:g}）')
        if crosses_sections:
            if seen_bound_qids != qset or any(not it.get('question_ids') or len(set().union(*(member_sections[qid] for qid in it['question_ids']))) != 1 for it in cleaned_items):
                raise HTTPException(422, '跨分科池的每个给分项须绑定同一分科的题目并覆盖全部成员')
        assignment['split_items'] = cleaned_items
    else:
        assignment.pop('split_items', None)

    cfg = pool_effective_config(template, assignment, db=db)
    # Lock scoring_mode & split_items once any score has been produced for this pool.
    existing_row = None
    if current_id:
        existing_row = next((a for a in find(db, 'assignments', template_id=tid) if a['id'] == current_id), None)
    if existing_row is not None and pool_has_scores(db, tid, qids):
        prev_cfg = pool_effective_config(template, existing_row, has_scores=True)
        if prev_cfg:
            prev_mode = prev_cfg.get('scoring_mode', 'unified')
            new_mode = cfg.get('scoring_mode', 'unified')
            prev_splits = prev_cfg.get('split_items') or []
            new_splits = cfg.get('split_items') or []
            if prev_mode != new_mode or (new_mode == 'split' and prev_splits != new_splits):
                raise HTTPException(409, '该题已产生评分，总分/分点模式已锁定，不可修改')
    if cfg['review_mode'] == 'double':
        try:
            th = cents(cfg['threshold'])
            inc = cfg['threshold_inclusive']
            if type(inc) is not bool or th < 0 or (not inc and th == 0) or th > total_cents:
                raise ValueError()
        except (ValueError, TypeError, InvalidOperation, OverflowError):
            raise HTTPException(422, '合并池双评最大分差配置无效') from None
    return cfg, absorbed_ids


def validate_sub_scores(pool_cfg, raw_sub_scores, total_amount_cents):
    """Validate split item scores and ensure their sum equals `total_amount_cents`."""
    if pool_cfg['scoring_mode'] != 'split':
        return None
    items = pool_cfg['split_items']
    if not isinstance(raw_sub_scores, dict):
        raise HTTPException(422, '请填写所有分项得分')
    expected_ids = {it['id'] for it in items}
    if set(raw_sub_scores.keys()) != expected_ids:
        raise HTTPException(422, '提交的分项得分与分配池配置不一致')
    sub_cents = {}
    for it in items:
        raw_val = raw_sub_scores.get(it['id'])
        try:
            val_cents = cents(raw_val)
            if Decimal(str(raw_val)) != Decimal(val_cents) / 100:
                raise ValueError()
        except (ValueError, TypeError, ArithmeticError, InvalidOperation):
            raise HTTPException(422, f'分项“{it["label"]}”分值无效') from None
        max_c = cents(it['max_points'])
        step_c = cents(it.get('step', 0.5))
        if not 0 <= val_cents <= max_c:
            raise HTTPException(422, f'分项“{it["label"]}”超出范围（0～{it["max_points"]}）')
        if step_c <= 0 or val_cents % step_c != 0:
            raise HTTPException(422, f'分项“{it["label"]}”分值不符合步长要求')
        sub_cents[it['id']] = val_cents
    if sum(sub_cents.values()) != total_amount_cents:
        raise HTTPException(422, '各分项得分之和与提交总分不一致')
    return sub_cents


def compute_final_pool_scores(pool_cfg, completed_tasks):
    """Compute `(final_total_cents, final_sub_cents)` judging double-marking strictly by total score (A3)."""
    ordinary = [t for t in completed_tasks if t.get('review_round') != 3]
    arbitration = [t for t in completed_tasks if t.get('review_round') == 3]
    review_mode = pool_cfg.get('review_mode', 'single')
    is_split = pool_cfg.get('scoring_mode') == 'split'
    items = pool_cfg.get('split_items', [])

    if review_mode == 'single':
        if not ordinary:
            return None, None
        chosen = ordinary[0]
        return chosen['score_cents'], (chosen.get('sub_scores_cents') if is_split else None)

    if len(ordinary) < 2:
        return None, None
    v0, v1 = ordinary[0]['score_cents'], ordinary[1]['score_cents']
    limit = cents(pool_cfg.get('threshold', 0))
    inclusive = pool_cfg.get('threshold_inclusive', True)
    within = abs(v0 - v1) <= limit if inclusive else abs(v0 - v1) < limit
    if not within:
        if arbitration:
            chosen = arbitration[0]
            return chosen['score_cents'], (chosen.get('sub_scores_cents') if is_split else None)
        return None, None

    final_total = _half_up_avg(v0, v1)
    if not is_split or not items:
        return final_total, None

    s0 = ordinary[0].get('sub_scores_cents') or {}
    s1 = ordinary[1].get('sub_scores_cents') or {}
    if not (s0 and s1):
        return final_total, None

    final_sub = {}
    for it in items:
        iid = it['id']
        final_sub[iid] = _half_up_avg(int(s0.get(iid, 0)), int(s1.get(iid, 0)))

    # Reconcile 1-cent rounding drift deterministically 1 cent at a time so sum(sub) strictly equals final_total.
    diff = final_total - sum(final_sub.values())
    if diff != 0:
        step = 1 if diff > 0 else -1
        indexed_items = list(enumerate(items))
        while diff != 0:
            if step > 0:
                candidates = [
                    (idx, it)
                    for idx, it in indexed_items
                    if final_sub[it['id']] + 1 <= cents(it['max_points'])
                ]
                candidates.sort(
                    key=lambda pair: (
                        -(cents(pair[1]['max_points']) - final_sub[pair[1]['id']]),
                        -cents(pair[1]['max_points']),
                        pair[0],
                    )
                )
            else:
                candidates = [
                    (idx, it)
                    for idx, it in indexed_items
                    if final_sub[it['id']] - 1 >= 0
                ]
                candidates.sort(
                    key=lambda pair: (
                        -final_sub[pair[1]['id']],
                        -cents(pair[1]['max_points']),
                        pair[0],
                    )
                )
            if not candidates:
                raise ValueError('无法在分项满分边界内摊平舍入差额')
            for _, it in candidates:
                if diff == 0:
                    break
                final_sub[it['id']] += step
                diff -= step
    if sum(final_sub.values()) != final_total:
        raise ValueError('分项得分汇总与总分不一致')
    return final_total, final_sub


def persist_pool_results(db, submission_id, template, assignment, pool_cfg, final_total, final_sub):
    """Store final total/split scores and sync 1-to-1 question rows under their authored question IDs (A2)."""
    anchor_qid = pool_cfg['anchor_id']
    sub_json = json.dumps(final_sub, ensure_ascii=False) if final_sub is not None else None
    db.execute(
        'INSERT INTO review_results(submission_id, question_id, final_cents, sub_scores_json) VALUES(?,?,?,?) '
        'ON CONFLICT(submission_id,question_id) DO UPDATE SET final_cents=excluded.final_cents, sub_scores_json=excluded.sub_scores_json',
        (submission_id, anchor_qid, final_total, sub_json),
    )
    if pool_cfg.get('scoring_mode') == 'split' and len(pool_cfg['question_ids']) > 1:
        member_totals = {}
        member_has_parts = {}
        for it in pool_cfg['split_items']:
            bqids = it.get('question_ids') or []
            if len(bqids) == 1 and bqids[0] != anchor_qid:
                qid = bqids[0]
                if final_sub is not None and it['id'] in final_sub:
                    member_totals[qid] = member_totals.get(qid, 0) + int(final_sub[it['id']])
                    member_has_parts[qid] = True
                elif final_sub is None:
                    member_totals.setdefault(qid, None)
        for qid, val in member_totals.items():
            db.execute(
                'INSERT INTO review_results(submission_id, question_id, final_cents, sub_scores_json) VALUES(?,?,?,NULL) '
                'ON CONFLICT(submission_id,question_id) DO UPDATE SET final_cents=excluded.final_cents',
                (submission_id, qid, val if (member_has_parts.get(qid) or final_sub is None) else None),
            )


def _legacy_split_unit_label(cfg, it, idx, used_labels):
    """Reproduce pre-64327eb split column label generation for legacy frozen snapshot compatibility."""
    raw_lbl = str(it.get('label') or '').strip()
    pool_lbl = str(cfg.get('label') or '').strip()
    is_explicit_num = bool(raw_lbl) and raw_lbl[0].isdigit() and not any(w in raw_lbl for w in ('问', '空', '步', '项'))
    if is_explicit_num and (not pool_lbl or raw_lbl == pool_lbl or pool_lbl in raw_lbl or raw_lbl not in used_labels):
        candidate = raw_lbl
    elif raw_lbl and raw_lbl.startswith(('(', '（')) and pool_lbl and not raw_lbl.startswith(pool_lbl):
        candidate = f'{pool_lbl}{raw_lbl}'
    elif raw_lbl:
        candidate = f'{pool_lbl}·{raw_lbl}' if pool_lbl and raw_lbl != pool_lbl else raw_lbl
    else:
        candidate = f'{pool_lbl}·第{idx}项' if pool_lbl else f'评分单元{idx}'
    if candidate in used_labels:
        suffix = 2
        while f'{candidate}({suffix})' in used_labels:
            suffix += 1
        candidate = f'{candidate}({suffix})'
    used_labels.add(candidate)
    return candidate


def _split_unit_label(cfg, it, idx, used_labels, reserved_labels=frozenset()):
    raw_lbl = str(it.get('label') or '').strip()
    pool_lbl = str(cfg.get('label') or '').strip()
    is_scoring_point = bool(it.get('scoring_point_id'))
    is_explicit_num = (
        not is_scoring_point
        and bool(raw_lbl)
        and raw_lbl[0].isdigit()
        and not any(w in raw_lbl for w in ('问', '空', '步', '项'))
    )
    if (
        is_explicit_num
        and raw_lbl not in reserved_labels
        and raw_lbl not in used_labels
        and (not pool_lbl or raw_lbl == pool_lbl or pool_lbl in raw_lbl)
    ):
        candidate = raw_lbl
    elif raw_lbl and raw_lbl.startswith(('(', '（')) and pool_lbl and not raw_lbl.startswith(pool_lbl):
        candidate = f'{pool_lbl}{raw_lbl}'
    elif raw_lbl:
        if is_scoring_point and pool_lbl:
            if raw_lbl == pool_lbl or raw_lbl in reserved_labels:
                candidate = f'{pool_lbl}·{raw_lbl}'
            elif raw_lbl.startswith((f'{pool_lbl}·', f'{pool_lbl}(', f'{pool_lbl}（')):
                candidate = raw_lbl
            else:
                candidate = f'{pool_lbl}·{raw_lbl}'
        elif pool_lbl and (raw_lbl != pool_lbl or raw_lbl in reserved_labels):
            candidate = f'{pool_lbl}·{raw_lbl}'
        else:
            candidate = raw_lbl
    else:
        candidate = f'{pool_lbl}·第{idx}项' if pool_lbl else f'评分单元{idx}'
    if candidate in used_labels or candidate in reserved_labels:
        suffix = 2
        while f'{candidate}({suffix})' in used_labels or f'{candidate}({suffix})' in reserved_labels:
            suffix += 1
        candidate = f'{candidate}({suffix})'
    used_labels.add(candidate)
    return candidate


def row_score_for_column(row, col_or_q):
    """Read a score column from `row['scores']` using its disambiguated key with safe legacy fallback."""
    scores = (row or {}).get('scores') or {}
    key = col_or_q.get('_score_key') or col_or_q.get('_pool_label') or col_or_q.get('label') or question_label(col_or_q)
    if key in scores:
        return scores.get(key)
    for legacy_key in col_or_q.get('_legacy_score_keys') or col_or_q.get('legacy_labels') or ():
        if legacy_key in scores:
            return scores.get(legacy_key)
    return None


def snapshot_column_descriptors(cols):
    """Compact serializable column metadata stored alongside frozen result snapshots."""
    out = []
    for c in cols or ():
        mids = c.get('member_ids') or (
            [q['id'] for q in c.get('questions') or ()]
            if c.get('kind') == 'pool'
            else ([c['question']['id']] if c.get('question') else [])
        )
        out.append({
            'unit_id': c.get('unit_id') or (c['question']['id'] if c.get('question') else c.get('anchor_id')),
            'kind': c.get('kind'),
            'label': c.get('label'),
            'anchor_id': c.get('anchor_id'),
            'split_item_id': c.get('split_item_id'),
            'member_ids': list(mids),
            'points': c.get('points') if c.get('points') is not None else (c.get('question') or {}).get('points'),
        })
    return out


def bind_snapshot_score_members(row, cols):
    """Adapt `_score_members` keys for legacy frozen rows whose stored score keys used older labels."""
    scores = (row or {}).get('scores') or {}
    members = {}
    for c in cols or ():
        mids = c.get('member_ids') or (
            [q['id'] for q in c.get('questions') or ()]
            if c.get('kind') == 'pool'
            else ([c['question']['id']] if c.get('question') else [])
        )
        lbl = c['label']
        if lbl in scores:
            members[lbl] = mids
            continue
        matched = next((old for old in (c.get('legacy_labels') or ()) if old in scores), None)
        members[matched or lbl] = mids
    return members


def result_columns_for_template(template, assignments, *, db=None):
    """Build score column descriptors by scoring unit (single question, unified pool, or split item)."""
    assign_by_member = {}
    for a in assignments or ():
        if a.get('template_id') != template.get('id'):
            continue
        for qid in pool_question_ids(a):
            assign_by_member[qid] = a

    handled_pools = set()
    used_labels = set()
    legacy_used_labels = set()
    reserved_question_labels = {question_label(q) for q in template.get('questions', [])}
    entries = []
    for q in template.get('questions', []):
        qid = q['id']
        a = assign_by_member.get(qid)
        if a is None:
            sp_items = question_scoring_point_items(q, include_question_prefix=False)
            if sp_items:
                fake_cfg = {'anchor_id': qid, 'label': question_label(q)}
                for idx, it in enumerate(sp_items, 1):
                    col_id = f"{qid}:split:{it['id']}"
                    col_label = _split_unit_label(fake_cfg, it, idx, used_labels, reserved_question_labels)
                    legacy_label = _legacy_split_unit_label(fake_cfg, it, idx, legacy_used_labels)
                    q_obj = {
                        **q,
                        'id': col_id,
                        'points': it['max_points'],
                        '_pool_label': col_label,
                        '_score_key': col_label,
                        '_pool_note': '得分点',
                        '_split_item_id': it['id'],
                        '_split_index': idx,
                    }
                    entries.append({
                        'kind': 'split_question',
                        'unit_id': col_id,
                        'question': q_obj,
                        'label': col_label,
                        '_raw_legacy_label': legacy_label,
                        'anchor_id': qid,
                        'split_item_id': it['id'],
                        'member_ids': [qid],
                        'points': it['max_points'],
                        'assignment': None,
                    })
                continue
            lbl = question_label(q)
            legacy_lbl = lbl
            legacy_used_labels.add(legacy_lbl)
            if lbl in used_labels:
                suffix = 2
                while f'{lbl}({suffix})' in used_labels:
                    suffix += 1
                lbl = f'{lbl}({suffix})'
            used_labels.add(lbl)
            entries.append({
                'kind': 'question',
                'unit_id': qid,
                'question': q,
                'label': lbl,
                '_raw_legacy_label': legacy_lbl,
                'anchor_id': qid,
                'assignment': None,
            })
            continue
        if a['id'] in handled_pools:
            continue
        handled_pools.add(a['id'])
        cfg = pool_effective_config(template, a, db=db)
        if not cfg:
            continue
        if cfg['scoring_mode'] == 'split' and len(cfg['split_items']) >= 1:
            for idx, it in enumerate(cfg['split_items'], 1):
                bqids = it.get('question_ids') or []
                member_ids = bqids if bqids else list(cfg['question_ids'])
                base_q = next((m for m in cfg['members'] if m['id'] == member_ids[0]), cfg['members'][0])
                is_direct_single = (
                    len(bqids) == 1
                    and not it.get('scoring_point_id')
                    and not base_q.get('group_items')
                    and question_label(base_q) not in used_labels
                )
                if is_direct_single:
                    col_id = base_q['id']
                    col_label = question_label(base_q)
                    legacy_label = col_label
                    used_labels.add(col_label)
                    legacy_used_labels.add(legacy_label)
                    q_obj = {**base_q, 'points': it['max_points'], '_score_key': col_label, '_split_index': idx}
                else:
                    col_id = f"{cfg['anchor_id']}:split:{it['id']}"
                    col_label = _split_unit_label(cfg, it, idx, used_labels, reserved_question_labels)
                    legacy_label = _legacy_split_unit_label(cfg, it, idx, legacy_used_labels)
                    q_obj = {
                        **base_q,
                        'id': col_id,
                        'points': it['max_points'],
                        '_pool_label': col_label,
                        '_score_key': col_label,
                        '_pool_note': '评分单元',
                        '_split_item_id': it['id'],
                        '_split_index': idx,
                    }
                entries.append({
                    'kind': 'split_question',
                    'unit_id': col_id,
                    'question': q_obj,
                    'label': col_label,
                    '_raw_legacy_label': legacy_label,
                    'anchor_id': cfg['anchor_id'],
                    'split_item_id': it['id'],
                    'member_ids': member_ids,
                    'points': it['max_points'],
                    'assignment': a,
                })
            continue
        if len(cfg['question_ids']) <= 1:
            lbl = question_label(q)
            legacy_lbl = lbl
            legacy_used_labels.add(legacy_lbl)
            if lbl in used_labels:
                suffix = 2
                while f'{lbl}({suffix})' in used_labels:
                    suffix += 1
                lbl = f'{lbl}({suffix})'
            used_labels.add(lbl)
            entries.append({
                'kind': 'question',
                'unit_id': qid,
                'question': q,
                'label': lbl,
                '_raw_legacy_label': legacy_lbl,
                'anchor_id': qid,
                'assignment': a,
            })
            continue
        pool_lbl = cfg['label']
        legacy_pool_lbl = pool_lbl
        legacy_used_labels.add(legacy_pool_lbl)
        own_member_labels = {question_label(m) for m in cfg['members']}
        other_reserved = reserved_question_labels - own_member_labels
        if pool_lbl in used_labels or pool_lbl in other_reserved:
            suffix = 2
            while f'{pool_lbl}({suffix})' in used_labels or f'{pool_lbl}({suffix})' in other_reserved:
                suffix += 1
            pool_lbl = f'{pool_lbl}({suffix})'
        used_labels.add(pool_lbl)
        entries.append({
            'kind': 'pool',
            'unit_id': f"pool:{cfg['anchor_id']}",
            'anchor_id': cfg['anchor_id'],
            'label': pool_lbl,
            '_raw_legacy_label': legacy_pool_lbl,
            'points': cfg['points'],
            'questions': cfg['members'],
            'assignment': a,
        })

    # Attach only unambiguous legacy keys that do not collide with any active column label
    # or another column's legacy alias.
    all_labels = {e['label'] for e in entries}
    legacy_counts = {}
    for e in entries:
        raw_old = e.get('_raw_legacy_label')
        if raw_old and raw_old != e['label'] and raw_old not in all_labels:
            legacy_counts[raw_old] = legacy_counts.get(raw_old, 0) + 1
    for e in entries:
        raw_old = e.pop('_raw_legacy_label', None)
        if raw_old and raw_old != e['label'] and raw_old not in all_labels and legacy_counts.get(raw_old) == 1:
            e['legacy_labels'] = [raw_old]
            if isinstance(e.get('question'), dict):
                e['question'] = {**e['question'], '_legacy_score_keys': [raw_old]}
        else:
            e['legacy_labels'] = []
    return entries
