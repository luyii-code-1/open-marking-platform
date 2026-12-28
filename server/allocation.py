"""Persistent weighted allocations; caller holds the write transaction."""
import hashlib
import heapq
import json
import time

from fastapi import HTTPException
from .db import connect, find


def allocation_mode(assignment):
    return 'free' if (assignment or {}).get('allocation_mode') == 'free' else 'equal'


def is_free_mode(assignment):
    return allocation_mode(assignment) == 'free'


def config_signature(question, assignment):
    fields = ['pool-v4', allocation_mode(assignment), assignment, question.get('review_mode', 'single'), question.get('question_ids', [question['id']])]
    return hashlib.sha256(json.dumps(fields, sort_keys=True).encode()).hexdigest()


def allocation_current(db, question, assignment, signature):
    old = db.execute('SELECT signature FROM allocation_state WHERE question_id=?', (question['id'],)).fetchone()
    if not old:
        return False
    if old[0] == signature:
        return True
    if old[0] != 'retained:' + signature:
        return False
    # A removed teacher keeps an active paper until the lease ends.
    ordinary, arbiters = pools(assignment)
    stale = db.execute("""SELECT 1 FROM review_allocations a WHERE a.question_id=?
        AND ((a.round<3 AND a.user_id NOT IN (SELECT value FROM json_each(?)))
            OR (a.round=3 AND a.user_id NOT IN (SELECT value FROM json_each(?))))
        AND NOT EXISTS(SELECT 1 FROM objects t INDEXED BY object_task_answer WHERE t.kind='tasks' AND t.deleted=0
            AND json_extract(t.body,'$.submission_id')=+a.submission_id AND json_extract(t.body,'$.question_id')=+a.question_id
            AND json_extract(t.body,'$.user_id')=a.user_id AND (json_extract(t.body,'$.status') IN ('completed','reported')
                OR (json_extract(t.body,'$.exception_assignment') IS NOT NULL
                    AND json_extract(t.body,'$.status') IN ('assigned','skipped','expired','claimed'))
                OR (json_extract(t.body,'$.status')='claimed' AND json_extract(t.body,'$.expires_at')>?))) LIMIT 1""",
        (question['id'], json.dumps(ordinary), json.dumps(arbiters), time.time())).fetchone()
    return stale is None


def participants(assignment):
    return set(assignment.get('user_ids', [])) | set(assignment.get('arbitrator_ids', []))


def pools(assignment):
    ordinary = [u for u in assignment['user_ids'] if assignment.get('weights', {}).get(u, 1) > 0]
    mode = assignment.get('arbitration_mode', 'designated_random' if assignment.get('arbitrator_ids') else 'random')
    arbiters = assignment.get('arbitrator_ids', []) if mode != 'random' else ordinary
    return ordinary, [u for u in dict.fromkeys(arbiters) if assignment.get('arbitrator_weights', {}).get(u, 1) > 0]


def validate(assignment, question):
    raw_alloc_mode = assignment.get('allocation_mode')
    if raw_alloc_mode is not None and raw_alloc_mode not in ('equal', 'free'):
        raise HTTPException(422, '任务分配模式无效')
    ordinary, arbiters = pools(assignment)
    mode = assignment.get('arbitration_mode', 'designated_random' if assignment.get('arbitrator_ids') else 'random')
    if mode not in ('random', 'designated_random', 'fixed', 'weighted'):
        raise HTTPException(422, '仲裁方式无效')
    if mode == 'fixed' and len(arbiters) != 1:
        raise HTTPException(422, '固定仲裁需要指定一名教师')
    if not ordinary:
        raise HTTPException(422, '至少一名阅卷教师的权重需大于0')
    if question.get('review_mode', 'single') == 'double':
        if len(ordinary) < 2 or not arbiters or len(set(ordinary) | set(arbiters)) < 3:
            raise HTTPException(422, '双评需要两名有效阅卷教师及一名可回避前两评的仲裁教师')
        if mode == 'fixed' and len(set(ordinary) - set(arbiters)) < 2:
            raise HTTPException(422, '固定仲裁之外还需两名有效阅卷教师')


def save_allocations(db, template_id, question_id, rows):
    submissions, rounds, teachers = zip(*rows)
    db.execute("""INSERT INTO review_allocations (template_id, question_id, submission_id, round, user_id)
        SELECT ?, ?, supply.* FROM unnest(?::text[], ?::integer[], ?::text[]) AS supply""",
        (template_id, question_id, list(submissions), list(rounds), list(teachers)))


def ensure(db, template, question, assignment):
    """Build once per configuration or ready-submission change, preserving live work."""
    tid, qid = template['id'], question['id']
    signature = config_signature(question, assignment)
    if allocation_current(db, question, assignment, signature):
        return
    ordinary, arbiters = pools(assignment)
    validate(assignment, question)
    db.execute("""DELETE FROM regrade_queue q USING objects t
        WHERE q.question_id=? AND t.id=q.task_id AND t.kind='tasks'
          AND NOT (q.user_id=ANY(?::text[]))
          AND json_extract(t.body,'$.exception_assignment') IS NULL
          AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id=q.user_id AND u.role='admin')""",
               (qid, list(participants(assignment))))
    if is_free_mode(assignment):
        # Free mode uses a shared dynamic pool; clear static pre-allocations so any pool member can claim.
        db.execute('DELETE FROM review_allocations WHERE question_id=?', (qid,))
        db.execute('INSERT INTO allocation_state VALUES(?,?) ON CONFLICT(question_id) DO UPDATE SET signature=excluded.signature', (qid, signature))
        return
    slots = 2 if question.get('review_mode', 'single') == 'double' else 1
    rows = db.execute("SELECT id FROM objects INDEXED BY object_submission WHERE kind='submissions' AND deleted=0 AND json_extract(body,'$.template_id')=? AND json_extract(body,'$.status')='ready'", (tid,)).fetchall()
    # Randomized paper order with stable teacher quotas across restarts.
    submissions = sorted((r[0] for r in rows), key=lambda s: hashlib.sha256((qid+s).encode()).digest())
    tasks = find(db, 'tasks', template_id=tid, question_id=qid)
    active = {}
    now = time.time()
    for task in sorted(tasks, key=lambda t: t['created_at']):
        status=task['status']
        if (status in ('completed','reported') or (status=='claimed' and task['expires_at']>now)
            or (task.get('exception_assignment') and status in ('assigned','skipped','expired','claimed'))):
            active.setdefault(task['submission_id'], []).append(task)
    prev_rows = db.execute(
        'SELECT submission_id, round, user_id FROM review_allocations WHERE question_id=? AND round<3',
        (qid,),
    ).fetchall()
    prev_by_sub: dict[str, dict[int, str]] = {}
    prev_teachers: set[str] = set()
    for prow in prev_rows:
        prev_by_sub.setdefault(prow['submission_id'], {})[int(prow['round'])] = prow['user_id']
        prev_teachers.add(prow['user_id'])

    db.execute('DELETE FROM review_allocations WHERE question_id=?', (qid,))
    counts = {u: 0 for u in ordinary}
    records = []
    for sid in submissions:
        pinned = [task for task in active.get(sid, []) if task.get('review_round')!=3][:slots]
        for task in pinned:
            if task['user_id'] in counts:
                counts[task['user_id']] += 1
        records.append((sid, pinned))
    arbiter_ids = set(arbiters)
    ordinary_ids = set(ordinary)
    ordered_ordinary = list(dict.fromkeys(ordinary))
    new_teachers = [u for u in ordered_ordinary if u not in prev_teachers]
    existing_active = [u for u in ordered_ordinary if u in prev_teachers]
    retained = False
    allocations = []

    if prev_rows and new_teachers and existing_active:
        # New teacher(s) joined an active equal-mode pool: keep existing teachers'
        # pinned work and pending seats intact, then share a balanced slice from
        # every existing teacher's pending pool into the new teacher(s)' pool.
        weights_map = assignment.get('weights') or {}
        weight_of = {u: max(1.0, float(weights_map.get(u, 1))) for u in ordered_ordinary}
        seat_by_sub: dict[str, dict[int, str]] = {}
        pending_by_teacher: dict[str, list[tuple[str, int]]] = {u: [] for u in ordered_ordinary}
        unassigned_slots: list[tuple[str, int]] = []

        for sid, pinned in records:
            seats: dict[int, str] = {}
            pinned_users = [t['user_id'] for t in pinned]
            if any(uid not in ordinary_ids for uid in pinned_users):
                retained = True
            unseated_pinned = list(pinned_users)
            for task in pinned:
                number = task.get('review_round')
                if number in range(1, slots + 1) and number not in seats:
                    seats[number] = task['user_id']
                    unseated_pinned.remove(task['user_id'])
            for number in range(1, slots + 1):
                if number not in seats and unseated_pinned:
                    seats[number] = unseated_pinned.pop(0)
            prev_seats = prev_by_sub.get(sid, {})
            for number in range(1, slots + 1):
                if number in seats:
                    continue
                old_uid = prev_seats.get(number)
                used_set = set(seats.values())
                if old_uid and old_uid in ordinary_ids and old_uid not in used_set:
                    cand_used = used_set | {old_uid}
                    if slots == 1 or len(arbiter_ids - cand_used) > 0:
                        seats[number] = old_uid
                        pending_by_teacher[old_uid].append((sid, number))
                        continue
                unassigned_slots.append((sid, number))
            seat_by_sub[sid] = seats

        # Fill any brand-new or vacated slots first (naturally prioritizing low-count new teachers).
        for sid, number in unassigned_slots:
            seats = seat_by_sub[sid]
            used_set = set(seats.values())
            eligible = [
                u for u in ordered_ordinary
                if u not in used_set and (slots == 1 or len(arbiter_ids - (used_set | {u})) > 0)
            ]
            if not eligible:
                raise HTTPException(409, '现有评分与仲裁配置冲突，请调整教师范围')
            chosen_u = min(eligible, key=lambda u: (len(pending_by_teacher[u]) / weight_of[u], len(pending_by_teacher[u]), ordered_ordinary.index(u)))
            seats[number] = chosen_u
            pending_by_teacher[chosen_u].append((sid, number))

        # Rebalance pending pools: take one paper per round-robin turn from every
        # donor teacher who has surplus pending papers and transfer to new teacher(s).
        total_pending = sum(len(v) for v in pending_by_teacher.values())
        total_weight = sum(weight_of[u] for u in ordered_ordinary) or 1.0
        target_pending = {u: total_pending * weight_of[u] / total_weight for u in ordered_ordinary}
        for receiver in new_teachers:
            goal = int(target_pending[receiver])
            if len(pending_by_teacher[receiver]) >= goal:
                continue
            donors = [u for u in existing_active if len(pending_by_teacher[u]) > max(0, int(target_pending[u]))]
            if not donors:
                donors = [u for u in existing_active if len(pending_by_teacher[u]) > 1]
            # Sort donors by largest surplus first, then rotate one-by-one so every donor shares a bit.
            donors.sort(key=lambda u: (-(len(pending_by_teacher[u]) - target_pending[u]), ordered_ordinary.index(u)))
            while len(pending_by_teacher[receiver]) < goal and donors:
                progressed = False
                next_donors = []
                for donor in donors:
                    if len(pending_by_teacher[receiver]) >= goal:
                        next_donors.append(donor)
                        continue
                    floor_keep = max(0, int(target_pending[donor]))
                    if len(pending_by_teacher[donor]) <= floor_keep:
                        continue
                    # Pick from the tail of donor's pending queue to minimize churn on papers donor will claim next.
                    picked_idx = -1
                    dlist = pending_by_teacher[donor]
                    for idx in range(len(dlist) - 1, -1, -1):
                        sid, number = dlist[idx]
                        other_users = {u for r, u in seat_by_sub[sid].items() if r != number}
                        if receiver in other_users:
                            continue
                        if slots > 1 and len(arbiter_ids - (other_users | {receiver})) == 0:
                            continue
                        picked_idx = idx
                        break
                    if picked_idx >= 0:
                        sid, number = dlist.pop(picked_idx)
                        seat_by_sub[sid][number] = receiver
                        pending_by_teacher[receiver].append((sid, number))
                        progressed = True
                        if len(dlist) > floor_keep:
                            next_donors.append(donor)
                donors = next_donors
                if not progressed:
                    break

        for sid, _pinned in records:
            seats = seat_by_sub[sid]
            for number in range(1, slots + 1):
                allocations.append((sid, number, seats[number]))
            papers = active.get(sid, [])
            arbitration = next((task for task in papers if task.get('review_round') == 3), None)
            if not arbitration and slots == 2 and len(papers) > slots:
                arbitration = papers[2]
            if arbitration:
                uid = arbitration['user_id']
                if uid not in arbiter_ids:
                    retained = True
                allocations.append((sid, 3, uid))
            if len(allocations) >= 2048:
                save_allocations(db, tid, qid, allocations)
                allocations.clear()
    else:
        # Balance by current count; retain the original assignment order for ties.
        # Re-scanning the entire teacher roster for each paper made cold starts
        # particularly expensive when a large exam opened.
        ranked = [(counts[u], position, u) for position, u in enumerate(ordered_ordinary)]
        heapq.heapify(ranked)
        for sid, pinned in records:
            chosen = [t['user_id'] for t in pinned]
            if any(uid not in ordinary_ids for uid in chosen):
                retained = True
            while len(chosen) < slots:
                skipped = []
                available_arbiters = len(arbiter_ids) - len(arbiter_ids.intersection(chosen))
                while ranked:
                    count, position, teacher = heapq.heappop(ranked)
                    if teacher not in chosen and (slots == 1 or available_arbiters > int(teacher in arbiter_ids)):
                        break
                    skipped.append((count, position, teacher))
                else:
                    raise HTTPException(409, '现有评分与仲裁配置冲突，请调整教师范围')
                chosen.append(teacher)
                heapq.heappush(ranked, (count + 1, position, teacher))
                for entry in skipped:
                    heapq.heappush(ranked, entry)
            # A retained second reviewer may have claimed before the first. Rebuilding
            # quotas must preserve their seat and fill only the remaining rounds.
            seats = {}
            unseated = chosen.copy()
            for task in pinned:
                number = task.get('review_round')
                if number in range(1, slots + 1) and number not in seats:
                    seats[number] = task['user_id']
                    unseated.remove(task['user_id'])
            for number in range(1, slots + 1):
                allocations.append((sid, number, seats[number] if number in seats else unseated.pop(0)))
            papers=active.get(sid, [])
            arbitration=next((task for task in papers if task.get('review_round')==3),None)
            if not arbitration and slots==2 and len(papers)>slots:arbitration=papers[2]
            if arbitration:
                uid = arbitration['user_id']
                if uid not in arbiter_ids:
                    retained = True
                allocations.append((sid, 3, uid))
            if len(allocations) >= 2048:
                save_allocations(db, tid, qid, allocations)
                allocations.clear()
    if allocations:
        save_allocations(db, tid, qid, allocations)
    if retained:
        signature = 'retained:' + signature
    db.execute('INSERT INTO allocation_state VALUES(?,?) ON CONFLICT(question_id) DO UPDATE SET signature=excluded.signature', (qid, signature))


def arbitration_needed(db, template, question):
    return db.execute("""SELECT r.submission_id FROM review_results r JOIN objects s ON s.id=r.submission_id
        WHERE r.question_id=? AND r.final_cents IS NULL AND s.deleted=0
        AND json_extract(s.body,'$.template_id')=? AND json_extract(s.body,'$.status')='ready'
        AND NOT EXISTS(SELECT 1 FROM review_allocations a WHERE a.submission_id=r.submission_id AND a.question_id=r.question_id AND a.round=3)
        AND (SELECT COUNT(*) FROM objects t INDEXED BY object_task_answer
             WHERE t.kind='tasks' AND t.deleted=0 AND json_extract(t.body,'$.submission_id')=+r.submission_id
             AND json_extract(t.body,'$.question_id')=+r.question_id AND json_extract(t.body,'$.status')='completed')=2""",
        (question['id'], template['id']))


def allocate_arbitration(db, template, question, assignment):
    if question.get('review_mode', 'single') != 'double':
        return
    if is_free_mode(assignment):
        return
    _, arbiters = pools(assignment)
    rows = arbitration_needed(db, template, question).fetchall()
    if not rows:return
    counts=dict(db.execute('SELECT user_id,COUNT(*) FROM review_allocations WHERE question_id=? AND round=3 GROUP BY user_id',(question['id'],)))
    for row in rows:
        done = find(db, 'tasks', submission_id=row[0], question_id=question['id'], status='completed')
        if len(done) != 2:
            continue
        used = {t['user_id'] for t in done}
        eligible = set(arbiters) - used
        if not eligible:
            raise HTTPException(409, '仲裁教师均参与了前两评，请管理员调整分配')
        selected=min(eligible,key=lambda u:(counts.get(u,0),u))
        counts[selected]=counts.get(selected,0)+1
        db.execute('INSERT INTO review_allocations VALUES(?,?,?,?,?)', (template['id'], question['id'], row[0], 3, selected))


def _free_mode_progress(db, template_id, question_id, assignment, user_id=None, review_mode='single'):
    """Compute teacher progress and shared pool counts for free-mode assignments."""
    ordinary, arbiters = pools(assignment)
    ordinary_set = set(ordinary)
    arbiter_set = set(arbiters)
    slots = 2 if review_mode == 'double' else 1

    ready_rows = db.execute("""SELECT s.id,
            COALESCE(jsonb_exists(s.body::jsonb->'subjective_overrides', ?), false) AS overridden,
            (r.final_cents IS NOT NULL) AS finalized
        FROM objects s
        LEFT JOIN review_results r ON r.submission_id=s.id AND r.question_id=?
        WHERE s.kind='submissions' AND s.deleted=0
          AND json_extract(s.body,'$.template_id')=?
          AND json_extract(s.body,'$.status')='ready'""", (question_id, question_id, template_id)).fetchall()
    ready_ids = {r[0] for r in ready_rows}
    active_ids = {r[0] for r in ready_rows if not r[1]}
    finalized_ids = {r[0] for r in ready_rows if r[2] or r[1]}

    tasks = find(db, 'tasks', template_id=template_id, question_id=question_id)
    claims_by_sub: dict[str, set[str]] = {}
    now = time.time()
    ord_done_by_sub: dict[str, set[str]] = {}
    blocked_by_sub: dict[str, set[str]] = {}
    ord_done_by_user: dict[str, set[str]] = {}
    arb_done_by_user: dict[str, set[str]] = {}
    delegated_pending_by_user: dict[str, set[str]] = {}
    for task in tasks:
        sid = task.get('submission_id')
        if sid not in ready_ids:
            continue
        uid = task.get('user_id')
        status = task.get('status')
        rnd = task.get('review_round')
        if status == 'claimed' and rnd != 3 and (task.get('expires_at') or 0) > now:
            claims_by_sub.setdefault(sid, set()).add(uid)
        if status == 'completed':
            blocked_by_sub.setdefault(sid, set()).add(uid)
            if rnd == 3:
                arb_done_by_user.setdefault(uid, set()).add(sid)
            else:
                ord_done_by_sub.setdefault(sid, set()).add(uid)
                ord_done_by_user.setdefault(uid, set()).add(sid)
        elif status == 'reported':
            blocked_by_sub.setdefault(sid, set()).add(uid)
        elif task.get('exception_assignment') and status in ('assigned', 'skipped', 'expired', 'claimed') and sid not in finalized_ids:
            delegated_pending_by_user.setdefault(uid, set()).add(sid)

    pool_total = len(active_ids) * slots
    pool_completed = sum(min(slots, len(ord_done_by_sub.get(sid, ()))) for sid in active_ids)
    pool_pending = max(0, pool_total - pool_completed)
    pool_in_progress = sum(
        min(max(0, slots - len(ord_done_by_sub.get(sid, ()))), len(claims_by_sub.get(sid, ())))
        for sid in active_ids - finalized_ids
    )
    arb_subs = [
        sid for sid in active_ids
        if review_mode == 'double' and sid not in finalized_ids and len(ord_done_by_sub.get(sid, ())) >= 2
    ] if review_mode == 'double' else []
    pool_arb_pending = len(arb_subs)
    open_ord_subs = [
        sid for sid in active_ids
        if sid not in finalized_ids and len(ord_done_by_sub.get(sid, ())) < slots
    ]

    user_ids = set(participants(assignment)) | set(ord_done_by_user) | set(arb_done_by_user) | set(delegated_pending_by_user)
    if user_id is not None:
        user_ids.intersection_update([user_id])

    records = []
    for uid in sorted(user_ids):
        ord_done = len(ord_done_by_user.get(uid, ()))
        arb_done = len(arb_done_by_user.get(uid, ()))
        if uid in ordinary_set:
            claimable_ord = sum(
                1 for sid in open_ord_subs
                if uid not in blocked_by_sub.get(sid, ())
                and (slots == 1 or bool(arbiter_set - ord_done_by_sub.get(sid, set()) - {uid}))
            )
            claimable_ord = max(claimable_ord, len(delegated_pending_by_user.get(uid, ())))
        else:
            claimable_ord = len(delegated_pending_by_user.get(uid, ()))
        claimable_arb = (
            sum(1 for sid in arb_subs if uid not in blocked_by_sub.get(sid, ()))
            if uid in arbiter_set else 0
        )
        records.append({
            'user_id': uid,
            'allocation_mode': 'free',
            'ordinary_total': ord_done + claimable_ord,
            'ordinary_completed': ord_done,
            'ordinary_pending': claimable_ord,
            'arbitration_total': arb_done + claimable_arb,
            'arbitration_completed': arb_done,
            'arbitration_pending': claimable_arb,
            'pool_total': pool_total,
            'pool_completed': pool_completed,
            'pool_pending': pool_pending,
            'pool_in_progress': pool_in_progress,
            'pool_arbitration_pending': pool_arb_pending,
        })
    return records


def progress(db, template_id, question_id, assignment, user_id=None, review_mode=None):
    """Report ordinary and arbitration work separately, including retained work."""
    if is_free_mode(assignment):
        mode = review_mode
        if mode is None:
            tpl = db.execute("SELECT body FROM objects WHERE id=? AND kind='templates' AND deleted=0", (template_id,)).fetchone()
            if tpl:
                from .review_pools import pool_effective_config
                cfg = pool_effective_config(json.loads(tpl[0]), assignment, db=db)
                mode = cfg.get('review_mode', 'single') if cfg else 'single'
            else:
                mode = assignment.get('review_mode', 'single')
        return _free_mode_progress(db, template_id, question_id, assignment, user_id=user_id, review_mode=mode)
    done_sql = """SELECT json_extract(body,'$.submission_id'), json_extract(body,'$.user_id')
        FROM objects WHERE kind='tasks' AND deleted=0
          AND json_extract(body,'$.template_id')=?
          AND json_extract(body,'$.question_id')=?
          AND json_extract(body,'$.status')='completed'"""
    done_params = [template_id, question_id]
    if user_id is not None:
        done_sql += " AND json_extract(body,'$.user_id')=?"
        done_params.append(user_id)
    done = {(row[0], row[1]) for row in db.execute(done_sql, done_params)}

    alloc_sql = """SELECT a.user_id, a.round, a.submission_id,
        COALESCE(jsonb_exists(s.body::jsonb->'subjective_overrides', a.question_id), false) AS has_override,
        r.final_cents IS NOT NULL AS has_final
        FROM review_allocations a
        JOIN objects s ON s.id=a.submission_id AND s.deleted=0
        LEFT JOIN review_results r ON r.submission_id=a.submission_id AND r.question_id=a.question_id
        WHERE a.template_id=? AND a.question_id=? AND json_extract(s.body,'$.status')='ready'"""
    alloc_params = [template_id, question_id]
    if user_id is not None:
        alloc_sql += ' AND a.user_id=?'
        alloc_params.append(user_id)
    entries: set[tuple[str, int, str]] = set()
    for row in db.execute(alloc_sql, alloc_params):
        uid, round_val, sub_id = row[0], row[1], row[2]
        has_override, has_final = bool(row[3]), bool(row[4])
        if (round_val != 3 and not has_override) or not has_final or (sub_id, uid) in done:
            entries.add((uid, round_val, sub_id))

    # Completed arbitration scores can outlast their allocation in older data.
    arb_sql = """SELECT json_extract(t.body,'$.user_id'), 3, s.id FROM objects t
        JOIN objects s ON s.id=json_extract(t.body,'$.submission_id') AND s.kind='submissions' AND s.deleted=0
        WHERE t.kind='tasks' AND t.deleted=0 AND json_extract(t.body,'$.template_id')=?
          AND json_extract(t.body,'$.question_id')=? AND json_extract(t.body,'$.status')='completed'
          AND CAST(json_extract(t.body,'$.review_round') AS INTEGER)=3
          AND json_extract(s.body,'$.template_id')=? AND json_extract(s.body,'$.status')='ready'"""
    arb_params = [template_id, question_id, template_id]
    if user_id is not None:
        arb_sql += " AND json_extract(t.body,'$.user_id')=?"
        arb_params.append(user_id)
    for row in db.execute(arb_sql, arb_params):
        entries.add((row[0], row[1], row[2]))

    user_ids = participants(assignment)
    if user_id is not None:
        user_ids.intersection_update([user_id])
    teachers={uid:{'user_id':uid,'ordinary_total':0,'ordinary_completed':0,'arbitration_total':0,'arbitration_completed':0} for uid in user_ids}
    for uid, round_val, sub_id in entries:
        record=teachers.setdefault(uid,{'user_id':uid,'ordinary_total':0,'ordinary_completed':0,'arbitration_total':0,'arbitration_completed':0})
        kind='arbitration' if round_val==3 else 'ordinary'
        record[kind+'_total']+=1
        record[kind+'_completed']+=int((sub_id,uid) in done)
    for record in teachers.values():
        record['allocation_mode'] = 'equal'
        for kind in ('ordinary','arbitration'):
            record[kind+'_pending']=record[kind+'_total']-record[kind+'_completed']
    return list(teachers.values())


class PreparationRequired(Exception):
    """Retry the entire read against a current write snapshot."""


def check_prepared(db, template, question, assignment):
    if not allocation_current(db, question, assignment, config_signature(question, assignment)):
        raise PreparationRequired
    if not is_free_mode(assignment) and question.get('review_mode') == 'double' and arbitration_needed(db, template, question).fetchone():
        raise PreparationRequired


def prepare(db, template, question, assignment):
    ensure(db, template, question, assignment)
    allocate_arbitration(db, template, question, assignment)


def read_progress(reader):
    with connect() as db:
        db.execute('BEGIN')
        try:
            return reader(db, check_prepared)
        except PreparationRequired:
            db.rollback()
        # Re-read both permissions and configuration under the write lock;
        # the read snapshot may have become stale.
        db.execute('BEGIN IMMEDIATE')
        return reader(db, prepare)
