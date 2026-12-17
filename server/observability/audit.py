from ..beijing_time import bjt_iso
import json
from fastapi import APIRouter,Depends,Query,Request
from ..db import connect
from ..dependencies import system_admin,admin

router=APIRouter(prefix='/api/v1/system')
HIDDEN={'password','new_password','token','token_hash','digest','public_key','private_key','challenge','nonce','credential_id','secret','secret_key'}


def redact(value):
    if isinstance(value,dict):return {k:'[已隐藏]' if k.lower() in HIDDEN else redact(v) for k,v in value.items()}
    if isinstance(value,list):return [redact(v) for v in value]
    return value


def filters(actor,object_id):
    clauses=[];params=[]

    if actor:clauses.append('a.actor=?');params.append(actor)
    if object_id:clauses.append('a.object_id=?');params.append(object_id)
    return clauses,params


@router.get('/audit')
def audits(before:int|None=Query(None,ge=1),limit:int=Query(50,ge=1,le=200),actor:str=Query('',max_length=100),object_id:str=Query('',max_length=100),kind:str=Query('',max_length=100),action:str=Query('',max_length=100),q:str=Query('',max_length=120),review:bool=False,current=Depends(system_admin)):
    clauses,params=filters(actor,object_id)
    if review:
        clauses.append("""(a.action LIKE 'review.%' OR (o.kind='tasks' AND a.action IN ('create','update')
            AND json_extract(a.body,'$.status')='completed' AND json_extract(a.body,'$.score_cents') IS NOT NULL))""")
    if kind:clauses.append('o.kind=?');params.append(kind)
    if action:clauses.append('a.action=?');params.append(action)
    if q.strip():
        fields=['u.name', 'a.actor', 'a.object_id', 'o.kind', 'a.action', "to_char(a.created::timestamp AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS')"]
        clauses.append('('+' OR '.join("instr(lower(COALESCE("+field+",'')),lower(?))>0" for field in fields)+')')
        params.extend([q.strip()]*len(fields))
    where=' WHERE '+' AND '.join(clauses) if clauses else ''
    source='audit a LEFT JOIN objects o ON o.id=a.object_id LEFT JOIN users u ON u.id=a.actor'
    with connect() as db:
        total=db.execute('SELECT count(*) FROM '+source+where,params).fetchone()[0]
        if before:
            where+=(' AND ' if where else ' WHERE ')+'a.rowid<?'
            params.append(before)
        rows=db.execute('SELECT a.rowid AS cursor,a.*,o.kind,u.name AS actor_name FROM audit a LEFT JOIN objects o ON o.id=a.object_id LEFT JOIN users u ON u.id=a.actor'+where+' ORDER BY a.rowid DESC LIMIT ?',[*params,limit+1]).fetchall()
    items=[{**dict(row),'created':bjt_iso(row['created']),'body':redact(json.loads(row['body']))} for row in rows[:limit]]
    return {'items':items,'total':total,'next_before':items[-1]['cursor'] if len(rows)>limit else None}


@router.get('/requests')
def requests(request:Request,before:int|None=Query(None,ge=1),limit:int=Query(50,ge=1,le=200),actor:str=Query('',max_length=100),object_id:str=Query('',max_length=100),status:int|None=Query(None,ge=100,le=599),q:str=Query('',max_length=120),current=Depends(system_admin)):
    journal=request.app.state.request_journal;journal.flush()
    clauses,params=filters(actor,object_id)
    if status is not None:clauses.append('a.status=?');params.append(status)
    if q.strip():
        fields=['u.name', 'a.actor', 'a.object_id', 'a.route', 'a.method', 'a.status', "to_char(a.created::timestamptz AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS')", 'a.peer', 'a.user_agent']
        clauses.append('('+' OR '.join("instr(lower(COALESCE(CAST("+field+" AS TEXT),'')),lower(?))>0" for field in fields)+')')
        params.extend([q.strip()]*len(fields))
    where=' WHERE '+' AND '.join(clauses) if clauses else ''
    source='request_log a LEFT JOIN users u ON u.id=a.actor'
    with connect() as db:
        total=db.execute('SELECT count(*) FROM '+source+where,params).fetchone()[0]
        if before:
            where+=(' AND ' if where else ' WHERE ')+'a.seq<?'
            params.append(before)
        rows=db.execute('SELECT a.seq AS cursor,a.*,u.name AS actor_name FROM request_log a LEFT JOIN users u ON u.id=a.actor'+where+' ORDER BY a.seq DESC LIMIT ?',[*params,limit+1]).fetchall()
    items=[{**dict(row),'created':bjt_iso(row['created'])} for row in rows[:limit]]
    return {'items':items,'total':total,'next_before':items[-1]['cursor'] if len(rows)>limit else None,'writer_errors':journal.errors,'queued':journal.queue.qsize()}
