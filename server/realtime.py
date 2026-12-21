"""Authenticated refresh hints from committed audit rows; no business payloads."""
import asyncio
import hashlib
import json
import logging
import os
import time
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
    if kind in ('workspace-feedback', 'site-title', 'maintenance-mode'):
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


@dataclass(eq=False)
class Client:
    digest:str
    person:dict
    scope:dict
    start_cursor:int=0
    queue:asyncio.Queue=field(default_factory=lambda:asyncio.Queue(maxsize=8))

    def offer(self,value):
        if self.queue.full():
            merged_roots = set()
            saw_sync = False
            while not self.queue.empty():
                dropped = self.queue.get_nowait()
                if dropped.get('type') == 'invalidate':
                    merged_roots.update(dropped.get('roots') or ())
                elif dropped.get('type') == 'sync':
                    saw_sync = True
            if value.get('type') == 'invalidate':
                if saw_sync:
                    value = {'type': 'sync'}
                else:
                    merged_roots.update(value.get('roots') or ())
                    value = {'type': 'invalidate', 'roots': sorted(merged_roots)}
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


class Hub:
    def __init__(self):self.clients=set();self.cursor=0;self.task=None;self.read_task=None

    async def start(self):
        def latest():
            with connect() as db:return db.execute('SELECT COALESCE(MAX(rowid),0) FROM audit').fetchone()[0]
        self.cursor=await asyncio.to_thread(latest)
        self.task=asyncio.create_task(self.run())
        return self

    async def stop(self):
        for client in tuple(self.clients):client.offer({'type':'closing','code':1001})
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
            task_templates, task_owners = set(), set()
            for row in rows:
                if not row['kind']:
                    continue
                body = json.loads(row['body'])
                if row['kind'] == 'tasks':
                    task_templates.add(body.get('template_id'))
                    task_owners.add(body.get('user_id'))
                else:
                    events.append((row['kind'], body))
            from .browser_sessions import lookup_revoked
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
                changes.append((client,person,scope,roots))
            return rows[-1]['rowid'] if rows else self.cursor,changes

    async def run(self):
        while True:
            await asyncio.sleep(POLL_SECONDS)
            clients=tuple(self.clients)
            if not clients:continue
            try:
                self.read_task=asyncio.create_task(asyncio.to_thread(self.collect,clients))
                cursor,changes=await asyncio.shield(self.read_task)
            except Exception:
                logger.warning('实时通知读取暂时失败，保留位置后重试',exc_info=False);continue
            self.cursor=cursor
            for client,person,scope,roots in changes:
                if client not in self.clients:continue
                if person is None:
                    closing={'type':'closing','code':4401}
                    if roots:closing.update(ended_reason=roots[0],ended_detail=roots[1])
                    client.offer(closing);self.clients.discard(client)
                else:
                    client.person=person;client.scope=scope
                    if roots:client.offer({'type':'invalidate','roots':sorted(roots)})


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
                if value!='{"type":"pong"}':await socket.close(code=1008);return
        workers=[asyncio.create_task(sender()),asyncio.create_task(receiver())]
        done,_=await asyncio.wait(workers,return_when=asyncio.FIRST_COMPLETED)
        for task in done:task.result()
    except (WebSocketDisconnect,asyncio.TimeoutError,KeyError,UnicodeDecodeError):
        with suppress(RuntimeError,WebSocketDisconnect):await socket.close(code=1008)
    finally:
        if client:socket.app.state.event_hub.clients.discard(client)
        for task in workers:task.cancel()
        if workers:await asyncio.gather(*workers,return_exceptions=True)
