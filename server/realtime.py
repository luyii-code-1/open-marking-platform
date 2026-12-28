"""Authenticated refresh hints from committed audit rows; no business payloads."""
import asyncio
import hashlib
import json
import logging
import math
import os
import time
from uuid import uuid4
from contextlib import suppress
from dataclasses import dataclass,field
from fastapi import APIRouter,WebSocket,WebSocketDisconnect
from .db import connect

router=APIRouter(prefix='/api/v1')
logger=logging.getLogger(__name__)
POLL_SECONDS=1
RESULT_ACCESS_ROOTS={'teaching','groups','subjects','projects','results','analysis','gradebook','comparison','workspace','room-tags','dashboard','conversion-bindings'}
ADMIN_ROOTS={
    'tags':RESULT_ACCESS_ROOTS | {'users','classes','students','tags'},
    'teacher-profiles':RESULT_ACCESS_ROOTS | {'users','tags'},
    'grades':{'grades','classes','students','groups','room-tags','tasks','results','analysis','gradebook','comparison','workspace','conversion-bindings'},
    'classes':RESULT_ACCESS_ROOTS | {'classes','students','tags'},
    'students':{'students','groups','results','analysis','gradebook','comparison','workspace','conversion-bindings','room-tags'},
    'room-tags':{'room-tags','groups','scan-batches','submissions','exceptions','tasks','results','analysis','gradebook','comparison','workspace','conversion-bindings'},
    'tasks':{'tasks','review-progress','dashboard','results','analysis','gradebook','comparison','workspace','conversion-bindings'},
    'assignments':{'assignments','templates','groups','subjects','projects','review-progress','dashboard'},
    'groups':{'groups','projects','exam-catalog','results','analysis','gradebook','comparison','workspace','conversion-bindings','review-progress','dashboard'},
    'subjects':{'subjects','projects','exam-catalog','gradebook','comparison','conversion-bindings'},
    'projects':{'projects','exam-catalog','gradebook','comparison','workspace','conversion-bindings','teacher-templates'},
    'pages':{'scan-batches','submissions','exceptions','review-progress','results','analysis','gradebook','comparison','workspace','conversion-bindings','dashboard'},
    'scan-batches':{'scan-batches','dashboard'},
    'submissions':{'submissions','scan-batches','exceptions','review-progress','results','analysis','gradebook','comparison','workspace','conversion-bindings','dashboard'},
    'exceptions':{'exceptions','dashboard'},
    'jobs':{'jobs','archives','release-plans','projects','workspace'},
    'account-events':{'users','auth'},
    'templates':{'templates','groups','review-progress'},
    'score-conversions':{'score-conversions','groups','analysis','gradebook','comparison','workspace','conversion-bindings','results'},
}


def permissions(db,people):
    scopes={uid:{k:set() for k in ('templates','groups','subjects','projects','classes')} for uid in people}
    if not scopes:
        return scopes
    users=list(scopes)
    assignments=db.execute("""SELECT p.uid,a.body::jsonb->>'template_id',t.body::jsonb->>'group_id',
                       g.body::jsonb->>'subject_id',s.body::jsonb->>'project_id'
        FROM objects a CROSS JOIN LATERAL jsonb_array_elements_text(
            COALESCE(a.body::jsonb->'user_ids','[]'::jsonb) ||
            COALESCE(a.body::jsonb->'arbitrator_ids','[]'::jsonb)) AS p(uid)
        LEFT JOIN objects t ON t.id=a.body::jsonb->>'template_id' AND t.kind='templates' AND t.deleted=0
        LEFT JOIN objects g ON g.id=t.body::jsonb->>'group_id' AND g.kind='groups' AND g.deleted=0
        LEFT JOIN objects s ON s.id=g.body::jsonb->>'subject_id' AND s.kind='subjects' AND s.deleted=0
        WHERE a.kind='assignments' AND a.deleted=0 AND p.uid=ANY(?)""",(users,))
    for uid,template,group,subject,project in assignments:
        scope=scopes[uid]
        for key,value in zip(('templates','groups','subjects','projects'),(template,group,subject,project)):
            if value:
                scope[key].add(value)
    for uid,cls in db.execute("""SELECT p.uid,c.id FROM objects c
        CROSS JOIN LATERAL jsonb_array_elements_text(c.body::jsonb->'teacher_ids') AS p(uid)
        WHERE c.kind='classes' AND c.deleted=0 AND p.uid=ANY(?)""",(users,)):
        scopes[uid]['classes'].add(cls)
    return scopes


def task_topics(person, scope, previous, templates, owners):
    if person['role'] == 'admin':
        return ADMIN_ROOTS['tasks']
    if person['role']=='manager':
        return ADMIN_ROOTS['tasks']
    own = person['id'] in owners
    assigned = not templates.isdisjoint(scope['templates']) or not templates.isdisjoint(previous['templates'])
    if not (own or assigned):
        return set()
    roots = {'review-progress', 'dashboard', 'results', 'analysis','gradebook','comparison','workspace','conversion-bindings'}
    if own:
        roots.add('tasks')
    return roots


def topics(person,scope,previous,kind,body):
    if kind in ('workspace-feedback', 'site-title', 'maintenance-mode', 'review-chat-setting'):
        return {kind}
    if kind=='tasks':
        return task_topics(person, scope, previous, {body.get('template_id')}, {body.get('user_id')})
    if person['role']=='admin':return ADMIN_ROOTS.get(kind,{kind})
    if kind=='teacher-profiles':
        return RESULT_ACCESS_ROOTS if body.get('id')==person['id'] else set()
    if kind in ('tags','classes'):
        # A teacher may have access solely via a class label, with no teaching assignment.
        return RESULT_ACCESS_ROOTS | {kind}
    if kind == 'electives' or (kind == 'students' and not (scope.get('classes') or scope.get('templates'))):
        return {'teaching'}
    if person['role']=='manager' and kind in ('groups','submissions','projects','subjects','score-conversions'):
        return {'results','analysis','gradebook','comparison','workspace','review-records'}
    uid=person['id'];merged={k:scope[k]|previous[k] for k in scope}
    tid=body.get('template_id') if kind!='templates' else body.get('id')
    assigned=tid in merged['templates'];own=body.get('user_id')==uid
    if kind=='account-events' and own:return {'auth'}
    if kind=='teacher-templates' and (body.get('owner_id')==uid or uid in (body.get('collaborator_ids') or [])):
        return {'teacher-templates','workspace'}
    if kind=='assignments' and (assigned or uid in body.get('user_ids',[])+body.get('arbitrator_ids',[])):
        return ADMIN_ROOTS['assignments']
    if kind in ('submissions','templates') and assigned:return {'templates','review-progress','dashboard','results','analysis','gradebook','comparison','workspace','conversion-bindings'}
    if kind=='groups' and (body.get('id') in merged['groups'] or scope['classes']):return {'groups','subjects','projects','review-progress','results','analysis','gradebook','comparison','workspace','conversion-bindings'}
    if kind in ('subjects','projects') and body.get('id') in merged[kind]:return {kind}
    if kind in ('students','grades','room-tags') and (scope['classes'] or scope['templates']):
        roots = {'groups','subjects','projects','tasks','results','analysis','gradebook','comparison','workspace','conversion-bindings','room-tags'}
        if kind == 'students':
            roots.add('teaching')
        return roots
    if kind=='score-conversions' and scope['classes']:return {'results','analysis','gradebook','comparison','workspace','conversion-bindings'}
    return set()


_CONTROL_EVENT_TYPES = frozenset({
    'closing',
    'chat_kicked',
    'chat_watch_revoked',
    'chat_watch_invite',
    'chat_watch_invite_response',
    'chat_denied',
    'chat_voice_denied',
    'chat_screen_state_failed',
    'chat_settings_updated',
    'session_ended',
})


def _reject_json_constant(token: str):
    raise ValueError(f'不允许的非标准 JSON 常量: {token}')


def _parse_ws_json(text: str):
    return json.loads(text, parse_constant=_reject_json_constant)


def _safe_nonneg_int(value, default: int = 0) -> int | None:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return max(0, min(10_000_000, int(value)))


@dataclass(eq=False)
class Client:
    digest:str
    person:dict
    scope:dict
    start_cursor:int=0
    client_id:str=field(default_factory=lambda:uuid4().hex[:16])
    review_scope:tuple[str,str]|None=None
    claim_session:str|None=None
    chat_scope:tuple[str,str]|None=None
    chat_state:dict=field(default_factory=lambda:{'status':'marking','completed_count':0,'sharing':False,'voice_joined':False,'muted':True,'speaking':False})
    current_shared_task_id:str|None=None
    watch_viewers:set[str]=field(default_factory=set)
    pending_watch_requests:set[str]=field(default_factory=set)
    pending_watch_invites:set[str]=field(default_factory=set)
    queue:asyncio.Queue=field(default_factory=lambda:asyncio.Queue(maxsize=64))

    def offer(self,value):
        if self.queue.full():
            merged_roots = set()
            saw_sync = False
            latest_review_progress = None
            latest_roster = None
            control_events = []
            keep_events = []
            while not self.queue.empty():
                dropped = self.queue.get_nowait()
                dtype = dropped.get('type')
                if dtype == 'invalidate':
                    merged_roots.update(dropped.get('roots') or ())
                elif dtype == 'sync':
                    saw_sync = True
                elif dtype == 'review_progress':
                    latest_review_progress = dropped
                elif dtype == 'chat_roster':
                    latest_roster = dropped
                elif dtype in ('chat_screen_state', 'chat_voice_chunk'):
                    continue
                elif dtype in _CONTROL_EVENT_TYPES:
                    control_events.append(dropped)
                else:
                    keep_events.append(dropped)
            for ev in control_events[-16:]:
                if not self.queue.full():
                    self.queue.put_nowait(ev)
            for ev in keep_events[-36:]:
                if not self.queue.full():
                    self.queue.put_nowait(ev)
            if latest_roster is not None and value.get('type') != 'chat_roster' and not self.queue.full():
                self.queue.put_nowait(latest_roster)
            vtype = value.get('type')
            if vtype == 'invalidate':
                if saw_sync:
                    value = {'type': 'sync'}
                else:
                    merged_roots.update(value.get('roots') or ())
                    value = {'type': 'invalidate', 'roots': sorted(merged_roots)}
                if latest_review_progress is not None and not self.queue.full():
                    self.queue.put_nowait(latest_review_progress)
            elif vtype == 'sync':
                if latest_review_progress is not None and not self.queue.full():
                    self.queue.put_nowait(latest_review_progress)
            elif vtype == 'review_progress':
                if saw_sync and not self.queue.full():
                    self.queue.put_nowait({'type': 'sync'})
                elif merged_roots and not self.queue.full():
                    self.queue.put_nowait({'type': 'invalidate', 'roots': sorted(merged_roots)})
            else:
                if saw_sync and not self.queue.full():
                    self.queue.put_nowait({'type': 'sync'})
                elif merged_roots and not self.queue.full():
                    self.queue.put_nowait({'type': 'invalidate', 'roots': sorted(merged_roots)})
                if latest_review_progress is not None and not self.queue.full():
                    self.queue.put_nowait(latest_review_progress)
        if not self.queue.full():
            self.queue.put_nowait(value)


def authenticate(token):
    digest=hashlib.sha256(token.encode()).hexdigest()
    with connect() as db:
        row=db.execute('SELECT u.id,u.name,u.role,(SELECT COALESCE(MAX(rowid),0) FROM audit) AS cursor FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>?',(digest,time.time())).fetchone()
        if not row or row['role'] not in ('admin','manager','teacher'):return None
        person=dict(row)
        cursor=person.pop('cursor')
        scope=permissions(db,{person['id']})[person['id']]
        return Client(digest,person,scope,start_cursor=cursor)


def can_subscribe_review(person, template_id: str, question_id: str) -> bool:
    if not template_id or not question_id:
        return False
    if person['role'] in ('admin', 'manager'):
        return True
    with connect() as db:
        from .review import delegated_questions
        from .review_pools import assignment_for_question, pool_effective_config
        from .allocation import participants
        from .db import get
        template = get(db, template_id, 'templates')
        if not template:
            return False
        assignment = assignment_for_question(db, template_id, question_id)
        if assignment and person['id'] in participants(assignment):
            return True
        cfg = pool_effective_config(template, assignment) if assignment else None
        target_qid = cfg['anchor_id'] if cfg else question_id
        return (template_id, target_qid) in delegated_questions(db, person['id'], template_id=template_id, question_id=target_qid)


def can_join_review_chat(person, template_id: str, question_id: str) -> bool:
    if not template_id or not question_id:
        return False
    with connect() as db:
        from .db import get
        from .review_chat import get_chat_setting, has_chat_question_permission, is_any_module_enabled
        if not is_any_module_enabled(get_chat_setting(db)):
            return False
        template = get(db, template_id, 'templates')
        if not template:
            return False
        group = get(db, template.get('group_id'), 'groups')
        if not group or group.get('frozen'):
            return False
        if not any(q['id'] == question_id for q in template.get('questions', [])):
            return False
        return has_chat_question_permission(db, person, template, question_id)


def _active_claiming_users(db, template_id: str, target_qid: str) -> set[str]:
    rows = db.execute("""
        SELECT DISTINCT json_extract(task.body,'$.user_id')
        FROM objects task
        JOIN objects s ON s.id=json_extract(task.body,'$.submission_id')
          AND s.kind='submissions' AND s.deleted=0 AND json_extract(s.body,'$.status')='ready'
        LEFT JOIN review_results r ON r.submission_id=s.id AND r.question_id=?
        WHERE task.kind='tasks' AND task.deleted=0
          AND json_extract(task.body,'$.template_id')=?
          AND json_extract(task.body,'$.question_id')=?
          AND json_extract(task.body,'$.status')='claimed'
          AND COALESCE(json_extract(task.body,'$.expires_at')::double precision,0)>?
          AND r.final_cents IS NULL
    """, (target_qid, template_id, target_qid, time.time())).fetchall()
    return {row[0] for row in rows if row[0]}


def review_scope_snapshot(template_id: str, question_id: str, online_user_ids: set[str]) -> dict | None:
    with connect() as db:
        from .db import get
        from .allocation import allocation_mode, progress as allocation_progress
        from .progress_cache import SharedProgress
        from .review_pools import assignment_for_question, pool_effective_config
        template = get(db, template_id, 'templates')
        if not template:
            return None
        question = next((q for q in template.get('questions', []) if q['id'] == question_id), None)
        if question is None:
            return None
        assignment = assignment_for_question(db, template_id, question_id)
        pool_cfg = pool_effective_config(template, assignment) if assignment else None
        effective_q = {**question, **pool_cfg} if pool_cfg else question
        target_qid = effective_q['id']
        alloc_mode = allocation_mode(assignment) if assignment else 'equal'
        shared = SharedProgress(db, template_id, target_qid)
        count, finalized, all_final = shared.counts(db)
        claiming_users = _active_claiming_users(db, template_id, target_qid)
        active_online_count = len(online_user_ids & claiming_users)
        online_count = len(online_user_ids)
        objective = sum(1 for q in template['questions'] if q['type'] != 'subjective' and q.get('answer'))
        paper_progress = round(100 * (all_final + objective * count) / (len(template['questions']) * count), 1) if count and template['questions'] else 0
        payload = {
            'template_id': template_id,
            'question_id': question_id,
            'allocation_mode': alloc_mode,
            'total_submissions': count,
            'question_completed': finalized,
            'question_progress': round(100 * finalized / count, 1) if count else 0,
            'paper_progress': paper_progress,
            'online_reviewers': max(0, int(online_count)),
            'ts': time.time(),
        }
        if alloc_mode == 'free' and assignment:
            rows = allocation_progress(db, template_id, target_qid, assignment, review_mode=effective_q.get('review_mode', 'single'))
            first = rows[0] if rows else {}
            pool_total = int(first.get('pool_total', 0))
            pool_completed = int(first.get('pool_completed', 0))
            pool_pending = max(0, pool_total - pool_completed)
            in_progress = min(pool_pending, active_online_count)
            pool_limit = 100 if pool_completed >= pool_total else 99.9
            payload.update({
                'pool_total': pool_total,
                'pool_completed': pool_completed,
                'pool_pending': pool_pending,
                'pool_in_progress': in_progress,
                'online_in_progress': in_progress,
                'my_progress': min(pool_limit, round(100 * pool_completed / pool_total, 1)) if pool_total else 0,
            })
        else:
            remaining = max(0, count - finalized)
            in_progress = min(remaining, active_online_count)
            payload.update({
                'question_in_progress': in_progress,
                'online_in_progress': in_progress,
            })
        return payload


class Hub:
    def __init__(self):
        self.clients=set();self.cursor=0;self.task=None;self.read_task=None
        self.loop=None
        self._review_notify_tasks:dict[tuple[str,str],asyncio.Task]={}
        self._review_notify_gen:dict[tuple[str,str],int]={}

    def online_review_users(self, template_id: str, question_id: str) -> set[str]:
        scope = (template_id, question_id)
        return {c.person['id'] for c in tuple(self.clients) if c.review_scope == scope}

    def online_review_count(self, template_id: str, question_id: str) -> int:
        return len(self.online_review_users(template_id, question_id))

    def _is_authorized_viewer(self, sharer: Client, viewer: Client) -> bool:
        if sharer is viewer or sharer.chat_scope is None or sharer.chat_scope != viewer.chat_scope:
            return False
        return viewer.client_id in sharer.watch_viewers

    def _revoke_watch_viewers(self, sharer: Client, scope: tuple[str, str] | None):
        sharer.pending_watch_invites.clear()
        if not sharer.watch_viewers:
            return
        revoked_ids = list(sharer.watch_viewers)
        sharer.watch_viewers.clear()
        sharer.current_shared_task_id = None
        sharer.chat_state = {**sharer.chat_state, 'sharing': False}
        if scope is None:
            return
        payload = {
            'type': 'chat_watch_revoked',
            'from_client_id': sharer.client_id,
            'from_user_id': sharer.person['id'],
            'from_user_name': sharer.person.get('name') or '阅卷教师',
        }
        for peer_id in revoked_ids:
            peer = self.find_chat_peer(scope, peer_id)
            if peer is not None:
                peer.offer(payload)

    def _prune_viewer_from_sharers(self, viewer_client_id: str, scope: tuple[str, str] | None = None):
        touched_scopes = set()
        for c in tuple(self.clients):
            was_viewer = viewer_client_id in c.watch_viewers
            c.watch_viewers.discard(viewer_client_id)
            c.pending_watch_requests.discard(viewer_client_id)
            c.pending_watch_invites.discard(viewer_client_id)
            if was_viewer:
                has_viewers = bool(c.watch_viewers)
                c.chat_state = {**c.chat_state, 'sharing': has_viewers}
                if not has_viewers:
                    c.current_shared_task_id = None
                if scope is None or c.chat_scope == scope:
                    if c.chat_scope is not None:
                        touched_scopes.add(c.chat_scope)
        return touched_scopes

    def _clear_client_watch_state(self, client: Client, old_scope: tuple[str, str] | None):
        self._revoke_watch_viewers(client, old_scope)
        client.pending_watch_requests.clear()
        client.pending_watch_invites.clear()
        return self._prune_viewer_from_sharers(client.client_id)

    def _apply_chat_settings_on_loop(self, settings: dict):
        from .review_chat import is_any_module_enabled, public_setting_payload
        clean = public_setting_payload(settings)
        broadcast = {'type': 'chat_settings_updated', 'settings': clean}
        for c in tuple(self.clients):
            c.offer(broadcast)
        if not is_any_module_enabled(clean):
            reason = '阅卷聊天室已关闭' if not clean['enabled'] else '阅卷聊天室功能已全部关闭'
            self._evict_clients_on_loop(lambda _c: True, reason)
            return
        touched_scopes = set()
        if not clean['voice_enabled']:
            for c in tuple(self.clients):
                if c.chat_scope and (c.chat_state.get('voice_joined') or not c.chat_state.get('muted', True) or c.chat_state.get('speaking')):
                    c.chat_state = {**c.chat_state, 'voice_joined': False, 'muted': True, 'speaking': False}
                    touched_scopes.add(c.chat_scope)
        if not clean['screen_share_enabled']:
            for c in tuple(self.clients):
                if c.chat_scope:
                    had_state = bool(c.watch_viewers or c.pending_watch_invites or c.pending_watch_requests or c.chat_state.get('sharing'))
                    self._revoke_watch_viewers(c, c.chat_scope)
                    c.pending_watch_requests.clear()
                    c.pending_watch_invites.clear()
                    c.current_shared_task_id = None
                    c.chat_state = {**c.chat_state, 'sharing': False}
                    if had_state:
                        touched_scopes.add(c.chat_scope)
        for scope in touched_scopes:
            self.broadcast_chat_roster(*scope)

    def apply_chat_settings(self, settings: dict):
        try:
            self.loop = asyncio.get_running_loop()
            self._apply_chat_settings_on_loop(settings)
        except RuntimeError:
            loop = self.loop
            if loop is not None and not loop.is_closed():
                loop.call_soon_threadsafe(self._apply_chat_settings_on_loop, settings)

    def can_view_shared_task(self, template_id: str, question_id: str, viewer_user_id: str, task_id: str, owner_user_id: str | None) -> bool:
        scope = (template_id, question_id)
        clients = tuple(self.clients)
        viewer_clients = [c for c in clients if c.chat_scope == scope and c.person['id'] == viewer_user_id]
        if not viewer_clients:
            return False
        for sharer in clients:
            if sharer.chat_scope != scope:
                continue
            if owner_user_id and sharer.person['id'] != owner_user_id:
                continue
            if sharer.current_shared_task_id != task_id:
                continue
            if any(self._is_authorized_viewer(sharer, vc) for vc in viewer_clients):
                return True
        return False

    def _evict_clients_on_loop(self, predicate, reason: str):
        touched_scopes = set()
        for c in tuple(self.clients):
            if c.chat_scope and predicate(c):
                old_scope = c.chat_scope
                self._clear_client_watch_state(c, old_scope)
                c.chat_scope = None
                c.current_shared_task_id = None
                c.chat_state = {**c.chat_state, 'sharing': False, 'voice_joined': False, 'muted': True, 'speaking': False}
                c.offer({'type': 'chat_kicked', 'template_id': old_scope[0], 'question_id': old_scope[1], 'reason': reason})
                touched_scopes.add(old_scope)
        for scope in touched_scopes:
            self.broadcast_chat_roster(*scope)

    def evict_all_chat(self, reason: str = '阅卷聊天室已关闭'):
        def _run():
            self._evict_clients_on_loop(lambda _c: True, reason)
        try:
            self.loop = asyncio.get_running_loop()
            _run()
        except RuntimeError:
            loop = self.loop
            if loop is not None and not loop.is_closed():
                loop.call_soon_threadsafe(_run)

    def evict_templates_chat(self, template_ids: list[str] | set[str], reason: str = '题卡成绩已锁定'):
        tset = set(template_ids)
        def _run():
            self._evict_clients_on_loop(lambda c: c.chat_scope is not None and c.chat_scope[0] in tset, reason)
        try:
            self.loop = asyncio.get_running_loop()
            _run()
        except RuntimeError:
            loop = self.loop
            if loop is not None and not loop.is_closed():
                loop.call_soon_threadsafe(_run)

    def _relay_rtc_on_loop(self, template_id: str, question_id: str, sender_user_id: str, sender_client_id: str, target_client_id: str, signal: dict) -> bool:
        from .review_chat import get_chat_setting
        setting = get_chat_setting()
        if not setting['enabled'] or (not setting['voice_enabled'] and not setting['screen_share_enabled']):
            return False
        scope = (template_id, question_id)
        sender = self.find_chat_peer(scope, sender_client_id)
        if sender is None or sender.person['id'] != sender_user_id:
            return False
        peer = self.find_chat_peer(scope, target_client_id)
        if peer is None:
            return False
        peer.offer({
            'type': 'chat_rtc_signal',
            'from_client_id': sender.client_id,
            'from_user_id': sender.person['id'],
            'from_user_name': sender.person.get('name') or '阅卷教师',
            'signal': signal,
        })
        return True

    def relay_chat_rtc_signal(self, template_id: str, question_id: str, sender_user_id: str, sender_client_id: str, target_client_id: str, signal: dict) -> bool:
        try:
            self.loop = asyncio.get_running_loop()
            return self._relay_rtc_on_loop(template_id, question_id, sender_user_id, sender_client_id, target_client_id, signal)
        except RuntimeError:
            loop = self.loop
            if loop is not None and not loop.is_closed():
                loop.call_soon_threadsafe(self._relay_rtc_on_loop, template_id, question_id, sender_user_id, sender_client_id, target_client_id, signal)
                return True
            return False

    def _relay_voice_on_loop(self, template_id: str, question_id: str, sender_user_id: str, sender_client_id: str, target_client_ids: list[str] | None, mime: str, data: str, seq: int | None = None) -> int:
        from .review_chat import get_chat_setting
        setting = get_chat_setting()
        if not setting['enabled'] or not setting['voice_enabled'] or setting['force_webrtc']:
            return 0
        scope = (template_id, question_id)
        sender = self.find_chat_peer(scope, sender_client_id)
        if sender is None or sender.person['id'] != sender_user_id:
            return 0
        if not sender.chat_state.get('voice_joined') or sender.chat_state.get('muted'):
            return 0
        target_set = set(target_client_ids) if isinstance(target_client_ids, list) else None
        outbound = {
            'type': 'chat_voice_chunk',
            'from_client_id': sender.client_id,
            'from_user_id': sender.person['id'],
            'from_user_name': sender.person.get('name') or '阅卷教师',
            'mime': mime[:64],
            'data': data,
            **({'seq': seq} if seq is not None else {}),
        }
        delivered = 0
        for peer in tuple(self.clients):
            if peer is sender or peer.chat_scope != scope or not peer.chat_state.get('voice_joined'):
                continue
            if target_set is not None and peer.client_id not in target_set:
                continue
            peer.offer(outbound)
            delivered += 1
        return delivered

    def relay_chat_voice_chunk(self, template_id: str, question_id: str, sender_user_id: str, sender_client_id: str, target_client_ids: list[str] | None, mime: str, data: str, seq: int | None = None) -> int:
        try:
            self.loop = asyncio.get_running_loop()
            return self._relay_voice_on_loop(template_id, question_id, sender_user_id, sender_client_id, target_client_ids, mime, data, seq)
        except RuntimeError:
            loop = self.loop
            if loop is not None and not loop.is_closed():
                loop.call_soon_threadsafe(self._relay_voice_on_loop, template_id, question_id, sender_user_id, sender_client_id, target_client_ids, mime, data, seq)
                return 1
            return 0

    def chat_room_members(self, template_id: str, question_id: str) -> list[dict]:
        scope = (template_id, question_id)
        members = []
        for c in tuple(self.clients):
            if c.chat_scope == scope:
                st = c.chat_state or {}
                members.append({
                    'client_id': c.client_id,
                    'user_id': c.person['id'],
                    'user_name': c.person.get('name') or '阅卷教师',
                    'status': st.get('status', 'marking'),
                    'completed_count': int(st.get('completed_count') or 0),
                    'sharing': bool(c.watch_viewers),
                    'voice_joined': bool(st.get('voice_joined', False)),
                    'muted': bool(st.get('muted', True)),
                    'speaking': bool(st.get('speaking', False)),
                })
        return members

    def broadcast_chat_roster(self, template_id: str, question_id: str):
        scope = (template_id, question_id)
        roster = self.chat_room_members(template_id, question_id)
        payload = {'type': 'chat_roster', 'template_id': template_id, 'question_id': question_id, 'members': roster}
        for c in tuple(self.clients):
            if c.chat_scope == scope:
                c.offer(payload)

    def _broadcast_chat_message_on_loop(self, template_id: str, question_id: str, message: dict):
        scope = (template_id, question_id)
        payload = {'type': 'chat_message', 'data': message}
        for c in tuple(self.clients):
            if c.chat_scope == scope:
                c.offer(payload)

    def broadcast_chat_message(self, template_id: str, question_id: str, message: dict):
        try:
            running = asyncio.get_running_loop()
            self.loop = running
            self._broadcast_chat_message_on_loop(template_id, question_id, message)
        except RuntimeError:
            loop = self.loop
            if loop is not None and not loop.is_closed():
                loop.call_soon_threadsafe(self._broadcast_chat_message_on_loop, template_id, question_id, message)

    def find_chat_peer(self, scope: tuple[str, str], target_client_id: str) -> Client | None:
        for c in tuple(self.clients):
            if c.chat_scope == scope and c.client_id == target_client_id:
                return c
        return None

    def _schedule_on_loop(self, scope: tuple[str, str], delay: float):
        if not any(c.review_scope == scope for c in tuple(self.clients)):
            return
        self._review_notify_gen[scope] = self._review_notify_gen.get(scope, 0) + 1
        existing = self._review_notify_tasks.get(scope)
        if existing and not existing.done():
            return
        self._review_notify_tasks[scope] = asyncio.create_task(self._push_review_progress(scope, delay))

    def schedule_review_progress(self, template_id: str, question_id: str, delay: float = 0.08):
        if not template_id or not question_id:
            return
        scope = (template_id, question_id)
        try:
            running = asyncio.get_running_loop()
            self.loop = running
            self._schedule_on_loop(scope, delay)
        except RuntimeError:
            loop = self.loop
            if loop is not None and not loop.is_closed():
                loop.call_soon_threadsafe(self._schedule_on_loop, scope, delay)

    async def _push_review_progress(self, scope: tuple[str, str], delay: float):
        try:
            if delay > 0:
                await asyncio.sleep(delay)
            while True:
                gen = self._review_notify_gen.get(scope, 0)
                subscribers = [c for c in tuple(self.clients) if c.review_scope == scope]
                if not subscribers:
                    return
                online_user_ids = {c.person['id'] for c in subscribers}
                snapshot = await asyncio.to_thread(review_scope_snapshot, scope[0], scope[1], online_user_ids)
                if snapshot:
                    message = {'type': 'review_progress', 'data': snapshot}
                    for client in [c for c in tuple(self.clients) if c.review_scope == scope]:
                        client.offer(message)
                if self._review_notify_gen.get(scope, 0) == gen:
                    return
                await asyncio.sleep(0.02)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.warning('实时阅卷进度推送失败，将由下次变更重试', exc_info=False)
        finally:
            if self._review_notify_tasks.get(scope) is asyncio.current_task():
                self._review_notify_tasks.pop(scope, None)

    async def start(self):
        self.loop = asyncio.get_running_loop()
        def latest():
            with connect() as db:return db.execute('SELECT COALESCE(MAX(rowid),0) FROM audit').fetchone()[0]
        self.cursor=await asyncio.to_thread(latest)
        self.task=asyncio.create_task(self.run())
        return self

    async def stop(self):
        for client in tuple(self.clients):client.offer({'type':'closing','code':1001})
        for notify_task in list(self._review_notify_tasks.values()):
            notify_task.cancel()
        if self._review_notify_tasks:
            await asyncio.gather(*self._review_notify_tasks.values(), return_exceptions=True)
            self._review_notify_tasks.clear()
        if self.task:
            self.task.cancel()
            with suppress(asyncio.CancelledError):await self.task
        if self.read_task:
            with suppress(Exception):await self.read_task

    def collect(self,clients):
        with connect() as db:
            people={}
            digests=list({c.digest for c in clients})
            for offset in range(0,len(digests),400):
                chunk=digests[offset:offset+400]
                sql='SELECT s.token,u.id,u.name,u.role FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.expires>? AND s.token IN ('+','.join('?' for _ in chunk)+')'
                for row in db.execute(sql,[time.time(),*chunk]):people[row['token']]={k:row[k] for k in ('id','name','role')}
            rows=db.execute('SELECT a.rowid,a.body,o.kind FROM audit a LEFT JOIN objects o ON o.id=a.object_id WHERE a.rowid>? ORDER BY a.rowid LIMIT 1500',(self.cursor,)).fetchall()
            scopes=permissions(db,{p['id'] for p in people.values()}) if rows else {}
            changes=[]
            events = []
            task_templates, task_owners, touched_review_scopes = set(), set(), set()
            chat_recheck_needed = False
            for row in rows:
                if not row['kind']:
                    continue
                body = json.loads(row['body'])
                if row['kind'] == 'tasks':
                    tid = body.get('template_id')
                    qid = body.get('question_id')
                    task_templates.add(tid)
                    task_owners.add(body.get('user_id'))
                    if body.get('exception_assignment'):
                        chat_recheck_needed = True
                    if tid and qid:
                        touched_review_scopes.add((tid, qid))
                else:
                    events.append((row['kind'], body))
                    if row['kind'] in ('assignments', 'groups', 'review-chat-setting'):
                        chat_recheck_needed = True
                    if row['kind'] in ('assignments', 'submissions'):
                        tid = body.get('template_id')
                        qid = body.get('question_id')
                        if tid and qid:
                            touched_review_scopes.add((tid, qid))
                        elif tid:
                            touched_review_scopes.add((tid, '*'))
            from .browser_sessions import lookup_revoked
            revoked_chat_clients = []
            for client in clients:
                person=people.get(client.digest)
                if not person or person['role']!=client.person['role']:
                    revoked=lookup_revoked(db,client.digest) if not person else None
                    changes.append((client,None,None,revoked));continue
                scope=scopes.get(person['id'],client.scope);roots=set()
                if task_templates:
                    roots.update(task_topics(person, scope, client.scope, task_templates, task_owners))
                if person['name']!=client.person['name']:roots.add('auth')
                for kind,body in events:roots.update(topics(person,scope,client.scope,kind,body))
                if chat_recheck_needed and client.chat_scope:
                    from .review_chat import get_chat_setting, has_chat_question_permission, is_any_module_enabled
                    from .db import get as db_get
                    c_tid, c_qid = client.chat_scope
                    tpl = db_get(db, c_tid, 'templates')
                    grp = db_get(db, tpl.get('group_id'), 'groups') if tpl else None
                    still_ok = bool(
                        is_any_module_enabled(get_chat_setting(db))
                        and tpl and grp and not grp.get('frozen')
                        and has_chat_question_permission(db, person, tpl, c_qid)
                    )
                    if not still_ok:
                        revoked_chat_clients.append(client)
                changes.append((client,person,scope,roots))
            return rows[-1]['rowid'] if rows else self.cursor,changes,touched_review_scopes,revoked_chat_clients

    async def run(self):
        while True:
            await asyncio.sleep(POLL_SECONDS)
            clients=tuple(self.clients)
            if not clients:continue
            try:
                self.read_task=asyncio.create_task(asyncio.to_thread(self.collect,clients))
                cursor,changes,touched_review_scopes,revoked_chat_clients=await asyncio.shield(self.read_task)
            except Exception:
                logger.warning('实时通知读取暂时失败，保留位置后重试',exc_info=False);continue
            self.cursor=cursor
            for client,person,scope,roots in changes:
                if client not in self.clients:continue
                if person is None:
                    old_review_scope = client.review_scope
                    old_chat_scope = client.chat_scope
                    touched = set()
                    if old_chat_scope:
                        touched = self._clear_client_watch_state(client, old_chat_scope)
                        touched.add(old_chat_scope)
                    client.review_scope = None
                    client.chat_scope = None
                    client.current_shared_task_id = None
                    client.watch_viewers.clear()
                    client.pending_watch_requests.clear()
                    client.pending_watch_invites.clear()
                    closing={'type':'closing','code':4401}
                    if roots:closing.update(ended_reason=roots[0],ended_detail=roots[1])
                    client.offer(closing);self.clients.discard(client)
                    if old_review_scope:
                        self.schedule_review_progress(*old_review_scope, delay=0.02)
                    for scope in touched:
                        self.broadcast_chat_roster(*scope)
                else:
                    client.person=person;client.scope=scope
                    if roots:client.offer({'type':'invalidate','roots':sorted(roots)})
            if revoked_chat_clients:
                revoked_set = set(revoked_chat_clients)
                self._evict_clients_on_loop(lambda c: c in revoked_set, '阅卷聊天室权限已变更或题卡已锁定')
            if touched_review_scopes:
                active_scopes = {c.review_scope for c in tuple(self.clients) if c.review_scope}
                for active_tid, active_qid in active_scopes:
                    if (active_tid, active_qid) in touched_review_scopes or (active_tid, '*') in touched_review_scopes:
                        self.schedule_review_progress(active_tid, active_qid, delay=0.05)


def allowed_origin(origin):
    from .site_domains import configured_origins

    allowed = set(configured_origins())
    explicit = os.getenv('OMP_WS_ORIGINS')
    if explicit is not None:
        allowed.update(value.strip() for value in explicit.split(',') if value.strip())
    elif 'https://localhost' in allowed:
        allowed.update(f'http://{host}:{port}' for host in ('localhost', '127.0.0.1') for port in (5173, 8000))
    return origin in allowed


@router.websocket('/events')
async def events(socket:WebSocket):
    if not allowed_origin(socket.headers.get('origin')) or socket.query_params:
        await socket.close(code=1008);return
    await socket.accept()
    client=None;workers=[]
    try:
        text=await asyncio.wait_for(socket.receive_text(),timeout=5)
        if len(text)>2048:await socket.close(code=1009);return
        try:body=json.loads(text)
        except (ValueError,TypeError,RecursionError):await socket.close(code=1008);return
        if not isinstance(body,dict) or body.get('type')!='auth' or not isinstance(body.get('token'),str) or not 1<=len(body['token'])<=256:
            await socket.close(code=4401);return
        client=await asyncio.to_thread(authenticate,body['token'])
        if not client:await socket.close(code=4401);return
        hub=socket.app.state.event_hub
        if not hub.clients:hub.cursor=max(hub.cursor,client.start_cursor)
        hub.clients.add(client)
        await socket.send_json({'type':'ready'})
        async def sender():
            while True:
                try:value=await asyncio.wait_for(client.queue.get(),timeout=20)
                except asyncio.TimeoutError:value={'type':'ping'}
                if value['type']=='closing':
                    if value.get('ended_reason'):
                        with suppress(Exception):
                            await asyncio.wait_for(socket.send_json({'type':'session_ended','reason':value['ended_reason'],'detail':value.get('ended_detail','')}),timeout=2)
                    await socket.close(code=value['code']);return
                await asyncio.wait_for(socket.send_json(value),timeout=5)
        async def receiver():
            while True:
                value=await socket.receive_text()
                if len(value)>2048:await socket.close(code=1009);return
                if value=='{"type":"pong"}':
                    continue
                try:
                    msg = _parse_ws_json(value)
                except (ValueError, TypeError, RecursionError):
                    await socket.close(code=1008);return
                if not isinstance(msg, dict):
                    await socket.close(code=1008);return
                mtype = msg.get('type')
                if mtype == 'pong':
                    continue
                if mtype == 'ping':
                    ts = msg.get('ts')
                    if ts is not None and (isinstance(ts, bool) or not isinstance(ts, (int, float)) or not math.isfinite(ts)):
                        await socket.close(code=1008);return
                    client.offer({'type': 'pong', **({'ts': ts} if ts is not None else {})})
                    continue
                if mtype == 'subscribe_review':
                    tid = msg.get('template_id')
                    qid = msg.get('question_id')
                    cs = msg.get('claim_session')
                    if (not isinstance(tid, str) or not isinstance(qid, str)
                            or not 1 <= len(tid) <= 128 or not 1 <= len(qid) <= 128
                            or (cs is not None and (not isinstance(cs, str) or not 16 <= len(cs) <= 80))):
                        await socket.close(code=1008);return
                    allowed = await asyncio.to_thread(can_subscribe_review, client.person, tid, qid)
                    if not allowed:
                        continue
                    old_scope = client.review_scope
                    client.review_scope = (tid, qid)
                    client.claim_session = cs
                    if old_scope and old_scope != client.review_scope:
                        hub.schedule_review_progress(*old_scope, delay=0.02)
                    hub.schedule_review_progress(tid, qid, delay=0.02)
                    continue
                if mtype == 'unsubscribe_review':
                    old_scope = client.review_scope
                    client.review_scope = None
                    client.claim_session = None
                    if old_scope:
                        hub.schedule_review_progress(*old_scope, delay=0.02)
                    continue
                if mtype == 'chat_join':
                    tid = msg.get('template_id')
                    qid = msg.get('question_id')
                    if not isinstance(tid, str) or not isinstance(qid, str) or not 1 <= len(tid) <= 128 or not 1 <= len(qid) <= 128:
                        await socket.close(code=1008);return
                    allowed = await asyncio.to_thread(can_join_review_chat, client.person, tid, qid)
                    if not allowed:
                        client.offer({'type': 'chat_denied', 'template_id': tid, 'question_id': qid})
                        continue
                    from .review_chat import get_chat_setting, public_setting_payload
                    settings = public_setting_payload(await asyncio.to_thread(get_chat_setting))
                    old_chat = client.chat_scope
                    touched_old = hub._clear_client_watch_state(client, old_chat) if old_chat else set()
                    client.chat_scope = (tid, qid)
                    client.current_shared_task_id = None
                    completed_count = _safe_nonneg_int(msg.get('completed_count'), 0)
                    if completed_count is None:
                        completed_count = 0
                    want_voice = bool(msg.get('voice_joined', False))
                    voice_joined = want_voice and settings['voice_enabled']
                    if want_voice and not settings['voice_enabled']:
                        client.offer({'type': 'chat_voice_denied', 'reason': '实时语音已关闭'})
                    client.chat_state = {
                        'status': str(msg.get('status') or 'marking')[:20],
                        'completed_count': completed_count,
                        'sharing': False,
                        'voice_joined': voice_joined,
                        'muted': bool(msg.get('muted', True)) if voice_joined else True,
                        'speaking': False,
                    }
                    if old_chat and old_chat != client.chat_scope:
                        touched_old.add(old_chat)
                    for scope in touched_old:
                        if scope != client.chat_scope:
                            hub.broadcast_chat_roster(*scope)
                    client.offer({
                        'type': 'chat_joined',
                        'client_id': client.client_id,
                        'template_id': tid,
                        'question_id': qid,
                        'settings': settings,
                        'members': hub.chat_room_members(tid, qid),
                    })
                    hub.broadcast_chat_roster(tid, qid)
                    continue
                if mtype == 'chat_leave':
                    old_chat = client.chat_scope
                    touched = hub._clear_client_watch_state(client, old_chat)
                    client.chat_scope = None
                    client.current_shared_task_id = None
                    if old_chat:
                        touched.add(old_chat)
                    for scope in touched:
                        hub.broadcast_chat_roster(*scope)
                    continue
                if mtype == 'chat_presence':
                    if not client.chat_scope:
                        continue
                    from .review_chat import get_chat_setting
                    settings = await asyncio.to_thread(get_chat_setting)
                    st = dict(client.chat_state)
                    if 'status' in msg and isinstance(msg['status'], str):
                        st['status'] = msg['status'][:20]
                    if 'completed_count' in msg:
                        parsed_count = _safe_nonneg_int(msg['completed_count'])
                        if parsed_count is not None:
                            st['completed_count'] = parsed_count
                    for flag in ('voice_joined', 'muted', 'speaking'):
                        if flag in msg:
                            st[flag] = bool(msg[flag])
                    if st.get('voice_joined') and (not settings['enabled'] or not settings['voice_enabled']):
                        st['voice_joined'] = False
                        st['muted'] = True
                        st['speaking'] = False
                        client.offer({'type': 'chat_voice_denied', 'reason': '实时语音已关闭'})
                    elif not settings['enabled'] or not settings['voice_enabled']:
                        st['voice_joined'] = False
                        st['muted'] = True
                        st['speaking'] = False
                    if msg.get('revoke_viewers'):
                        hub._revoke_watch_viewers(client, client.chat_scope)
                    st['sharing'] = bool(client.watch_viewers)
                    if not client.watch_viewers:
                        client.current_shared_task_id = None
                    elif 'current_task_id' in msg:
                        cur_tid = msg.get('current_task_id')
                        client.current_shared_task_id = cur_tid if isinstance(cur_tid, str) and 1 <= len(cur_tid) <= 128 else None
                    client.chat_state = st
                    hub.broadcast_chat_roster(*client.chat_scope)
                    continue
                if mtype == 'chat_watch_request':
                    if not client.chat_scope:
                        continue
                    from .review_chat import get_chat_setting
                    settings = await asyncio.to_thread(get_chat_setting)
                    if not settings['enabled'] or not settings['screen_share_enabled']:
                        client.offer({'type': 'chat_screen_state_failed', 'code': 'screen_share_disabled', 'reason': '阅卷共享已关闭'})
                        continue
                    target_id = msg.get('target_client_id')
                    if isinstance(target_id, str):
                        peer = hub.find_chat_peer(client.chat_scope, target_id)
                        if peer is not None and peer is not client:
                            peer.pending_watch_requests.add(client.client_id)
                            peer.offer({
                                'type': 'chat_watch_request',
                                'from_client_id': client.client_id,
                                'from_user_id': client.person['id'],
                                'from_user_name': client.person.get('name') or '阅卷教师',
                            })
                    continue
                if mtype == 'chat_watch_response':
                    if not client.chat_scope:
                        continue
                    target_id = msg.get('target_client_id')
                    accepted = bool(msg.get('accepted', False))
                    if isinstance(target_id, str):
                        peer = hub.find_chat_peer(client.chat_scope, target_id)
                        was_requested = peer is not None and peer.client_id in client.pending_watch_requests
                        if peer is not None:
                            client.pending_watch_requests.discard(peer.client_id)
                        if peer is not None and peer is not client:
                            if accepted:
                                from .review_chat import get_chat_setting
                                settings = await asyncio.to_thread(get_chat_setting)
                                if not settings['enabled'] or not settings['screen_share_enabled']:
                                    client.offer({'type': 'chat_screen_state_failed', 'code': 'screen_share_disabled', 'reason': '阅卷共享已关闭'})
                                    continue
                                if not was_requested:
                                    continue
                                client.watch_viewers.add(peer.client_id)
                                client.chat_state = {**client.chat_state, 'sharing': True}
                                cur_tid = msg.get('current_task_id')
                                if isinstance(cur_tid, str) and 1 <= len(cur_tid) <= 128:
                                    client.current_shared_task_id = cur_tid
                            else:
                                client.watch_viewers.discard(peer.client_id)
                                has_viewers = bool(client.watch_viewers)
                                client.chat_state = {**client.chat_state, 'sharing': has_viewers}
                                if not has_viewers:
                                    client.current_shared_task_id = None
                            peer.offer({
                                'type': 'chat_watch_response',
                                'from_client_id': client.client_id,
                                'from_user_id': client.person['id'],
                                'from_user_name': client.person.get('name') or '阅卷教师',
                                'accepted': accepted,
                            })
                            hub.broadcast_chat_roster(*client.chat_scope)
                    continue
                if mtype == 'chat_watch_invite':
                    if not client.chat_scope:
                        continue
                    from .review_chat import get_chat_setting
                    settings = await asyncio.to_thread(get_chat_setting)
                    if not settings['enabled'] or not settings['screen_share_enabled']:
                        client.offer({'type': 'chat_screen_state_failed', 'code': 'screen_share_disabled', 'reason': '阅卷共享已关闭'})
                        continue
                    target_id = msg.get('target_client_id')
                    if isinstance(target_id, str):
                        peer = hub.find_chat_peer(client.chat_scope, target_id)
                        if peer is not None and peer is not client:
                            client.pending_watch_invites.add(peer.client_id)
                            cur_tid = msg.get('current_task_id')
                            if isinstance(cur_tid, str) and 1 <= len(cur_tid) <= 128:
                                client.current_shared_task_id = cur_tid
                            peer.offer({
                                'type': 'chat_watch_invite',
                                'from_client_id': client.client_id,
                                'from_user_id': client.person['id'],
                                'from_user_name': client.person.get('name') or '阅卷教师',
                            })
                    continue
                if mtype == 'chat_watch_invite_response':
                    if not client.chat_scope:
                        continue
                    target_id = msg.get('target_client_id')
                    accepted = bool(msg.get('accepted', False))
                    if isinstance(target_id, str):
                        peer = hub.find_chat_peer(client.chat_scope, target_id)
                        was_invited = peer is not None and client.client_id in peer.pending_watch_invites
                        if peer is not None:
                            peer.pending_watch_invites.discard(client.client_id)
                        if peer is not None and peer is not client:
                            if accepted:
                                from .review_chat import get_chat_setting
                                settings = await asyncio.to_thread(get_chat_setting)
                                if not settings['enabled'] or not settings['screen_share_enabled']:
                                    client.offer({'type': 'chat_screen_state_failed', 'code': 'screen_share_disabled', 'reason': '阅卷共享已关闭'})
                                    continue
                                if not was_invited:
                                    continue
                                peer.watch_viewers.add(client.client_id)
                                peer.chat_state = {**peer.chat_state, 'sharing': True}
                                peer.offer({
                                    'type': 'chat_watch_invite_response',
                                    'from_client_id': client.client_id,
                                    'from_user_id': client.person['id'],
                                    'from_user_name': client.person.get('name') or '阅卷教师',
                                    'accepted': True,
                                })
                                client.offer({
                                    'type': 'chat_watch_response',
                                    'from_client_id': peer.client_id,
                                    'from_user_id': peer.person['id'],
                                    'from_user_name': peer.person.get('name') or '阅卷教师',
                                    'accepted': True,
                                    'from_invite': True,
                                })
                            else:
                                peer.watch_viewers.discard(client.client_id)
                                has_viewers = bool(peer.watch_viewers)
                                peer.chat_state = {**peer.chat_state, 'sharing': has_viewers}
                                if not has_viewers:
                                    peer.current_shared_task_id = None
                                peer.offer({
                                    'type': 'chat_watch_invite_response',
                                    'from_client_id': client.client_id,
                                    'from_user_id': client.person['id'],
                                    'from_user_name': client.person.get('name') or '阅卷教师',
                                    'accepted': False,
                                })
                            hub.broadcast_chat_roster(*client.chat_scope)
                    continue
                if mtype == 'chat_watch_revoke':
                    if not client.chat_scope:
                        continue
                    target_id = msg.get('target_client_id')
                    if isinstance(target_id, str):
                        client.pending_watch_invites.discard(target_id)
                        removed = target_id in client.watch_viewers
                        client.watch_viewers.discard(target_id)
                        has_viewers = bool(client.watch_viewers)
                        client.chat_state = {**client.chat_state, 'sharing': has_viewers}
                        if not has_viewers:
                            client.current_shared_task_id = None
                        if removed:
                            peer = hub.find_chat_peer(client.chat_scope, target_id)
                            if peer is not None:
                                peer.offer({
                                    'type': 'chat_watch_revoked',
                                    'from_client_id': client.client_id,
                                    'from_user_id': client.person['id'],
                                    'from_user_name': client.person.get('name') or '阅卷教师',
                                })
                            hub.broadcast_chat_roster(*client.chat_scope)
                    else:
                        hub._revoke_watch_viewers(client, client.chat_scope)
                        hub.broadcast_chat_roster(*client.chat_scope)
                    continue
                if mtype == 'chat_watch_stop':
                    if not client.chat_scope:
                        continue
                    target_id = msg.get('target_client_id')
                    if isinstance(target_id, str):
                        peer = hub.find_chat_peer(client.chat_scope, target_id)
                        if peer is not None:
                            removed = client.client_id in peer.watch_viewers
                            peer.watch_viewers.discard(client.client_id)
                            peer.pending_watch_invites.discard(client.client_id)
                            has_viewers = bool(peer.watch_viewers)
                            peer.chat_state = {**peer.chat_state, 'sharing': has_viewers}
                            if not has_viewers:
                                peer.current_shared_task_id = None
                            if removed:
                                peer.offer({
                                    'type': 'chat_watch_revoked',
                                    'from_client_id': client.client_id,
                                    'from_user_id': client.person['id'],
                                    'from_user_name': client.person.get('name') or '阅卷教师',
                                    'reason': 'viewer_stopped',
                                })
                                hub.broadcast_chat_roster(*client.chat_scope)
                    else:
                        touched = hub._prune_viewer_from_sharers(client.client_id, client.chat_scope)
                        for scope in touched:
                            hub.broadcast_chat_roster(*scope)
                    continue
                if mtype == 'chat_screen_state':
                    if not client.chat_scope:
                        continue
                    from .review_chat import get_chat_setting
                    settings = await asyncio.to_thread(get_chat_setting)
                    if not settings['enabled'] or not settings['screen_share_enabled']:
                        client.offer({'type': 'chat_screen_state_failed', 'code': 'screen_share_disabled', 'reason': '阅卷共享已关闭'})
                        continue
                    if settings['force_webrtc']:
                        client.offer({'type': 'chat_screen_state_failed', 'code': 'force_webrtc', 'reason': '已启用强制 WebRTC，禁止通过 WebSocket 转发同屏状态'})
                        continue
                    if not client.watch_viewers:
                        continue
                    state_payload = msg.get('state')
                    if not isinstance(state_payload, dict):
                        continue
                    tid_in_state = state_payload.get('task_id')
                    client.current_shared_task_id = tid_in_state if isinstance(tid_in_state, str) and tid_in_state else None
                    outbound = {
                        'type': 'chat_screen_state',
                        'from_client_id': client.client_id,
                        'from_user_id': client.person['id'],
                        'from_user_name': client.person.get('name') or '阅卷教师',
                        'state': state_payload,
                    }
                    target_id = msg.get('target_client_id')
                    if isinstance(target_id, str):
                        peer = hub.find_chat_peer(client.chat_scope, target_id)
                        if peer is not None and hub._is_authorized_viewer(client, peer):
                            peer.offer(outbound)
                    else:
                        for peer in tuple(hub.clients):
                            if hub._is_authorized_viewer(client, peer):
                                peer.offer(outbound)
                    continue
                await socket.close(code=1008);return
        workers=[asyncio.create_task(sender()),asyncio.create_task(receiver())]
        done,_=await asyncio.wait(workers,return_when=asyncio.FIRST_COMPLETED)
        for task in done:task.result()
    except (WebSocketDisconnect,asyncio.TimeoutError,KeyError,UnicodeDecodeError):
        with suppress(RuntimeError,WebSocketDisconnect):await socket.close(code=1008)
    finally:
        if client:
            old_scope = client.review_scope
            old_chat = client.chat_scope
            client.review_scope = None
            client.chat_scope = None
            socket.app.state.event_hub.clients.discard(client)
            if old_scope:
                socket.app.state.event_hub.schedule_review_progress(*old_scope, delay=0.02)
            if old_chat:
                touched = socket.app.state.event_hub._clear_client_watch_state(client, old_chat)
                touched.add(old_chat)
                for scope in touched:
                    socket.app.state.event_hub.broadcast_chat_roster(*scope)
        for task in workers:task.cancel()
        if workers:await asyncio.gather(*workers,return_exceptions=True)
