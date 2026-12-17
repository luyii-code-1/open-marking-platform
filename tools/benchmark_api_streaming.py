"""Small local HTTP comparison in a disposable PostgreSQL schema (no business rows)."""
import json
import os
import socket
import threading
import time
from uuid import uuid4

import httpx
import psycopg
from psycopg import sql
from psycopg.conninfo import make_conninfo
import uvicorn
from fastapi import FastAPI
from fastapi.responses import StreamingResponse
from server.nonblocking_json import NonBlockingJSONResponse


def main():
    base = os.environ['OMP_DATABASE_URL']
    schema = 'omp_stream_probe_' + uuid4().hex
    with psycopg.connect(base, autocommit=True) as admin:
        admin.execute(sql.SQL('CREATE SCHEMA {}').format(sql.Identifier(schema)))
        dsn = make_conninfo(base, options='-csearch_path=' + schema)
        server = None
        try:
            with psycopg.connect(dsn) as con:
                con.execute('CREATE TABLE sample_rows(id integer PRIMARY KEY, body text NOT NULL)')
                with con.cursor() as cursor:
                    cursor.executemany('INSERT INTO sample_rows VALUES(%s,%s)',
                        [(i,json.dumps({'id':i,'content':'sample'*200})) for i in range(2000)])
            app = FastAPI()
            def rows():
                with psycopg.connect(dsn) as con:
                    con.execute('SET TRANSACTION READ ONLY')
                    return [json.loads(r[0]) for r in con.execute('SELECT body FROM sample_rows ORDER BY id')]
            @app.get('/json')
            def ordinary(): return rows()
            @app.get('/worker-json', response_class=NonBlockingJSONResponse)
            def worker(): return rows()
            @app.get('/sse')
            def streamed():
                def generate():
                    with psycopg.connect(dsn) as con:
                        con.execute('SET TRANSACTION READ ONLY')
                        with con.cursor(name='conversion_probe') as cursor:
                            cursor.execute('SELECT body FROM sample_rows ORDER BY id')
                            while batch := cursor.fetchmany(100):
                                yield 'event: rows\ndata: '+json.dumps({'items':[json.loads(r[0]) for r in batch]})+'\n\n'
                    yield 'event: complete\ndata: {}\n\n'
                return StreamingResponse(generate(),media_type='text/event-stream',headers={'X-Accel-Buffering':'no'})
            @app.get('/ping')
            async def ping(): return {'ok':True}
            sock = socket.socket();sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
            server = uvicorn.Server(uvicorn.Config(app,log_level='error',access_log=False))
            thread = threading.Thread(target=lambda:server.run(sockets=[sock]),daemon=True);thread.start()
            deadline=time.monotonic()+5
            while not server.started and time.monotonic()<deadline:time.sleep(.01)
            if not server.started:raise RuntimeError('Isolated HTTP probe did not start')
            results={}
            with httpx.Client(base_url=f'http://127.0.0.1:{port}',trust_env=False,timeout=15) as client:
                for path in ['/json','/worker-json','/sse']:
                    samples=[]
                    for repeat in range(4):
                        start=time.perf_counter();first=None;size=0;count=0;content=[]
                        with client.stream('GET',path) as response:
                            response.raise_for_status()
                            for block in response.iter_bytes():
                                if first is None:first=time.perf_counter()-start
                                size+=len(block);content.append(block)
                        elapsed=time.perf_counter()-start
                        raw=b''.join(content)
                        count=(sum(len(json.loads(line[6:]).get('items',[])) for line in raw.decode().splitlines() if line.startswith('data: '))
                               if path=='/sse' else len(json.loads(raw)))
                        if count!=2000:raise RuntimeError('Probe lost rows')
                        if repeat:samples.append({'first_data_ms':round(first*1000,2),'total_ms':round(elapsed*1000,2),'bytes':size,'rows':count})
                    results[path]=samples
            print(json.dumps({'fixture_rows':2000,'fixture':'synthetic, disposable schema; localhost HTTP',
                              'samples':results,'note':'SSE is an experiment. Its event envelope is not a drop-in replacement for existing JSON clients.'}))
            server.should_exit=True;thread.join(timeout=5)
        finally:
            if server:server.should_exit=True
            admin.execute(sql.SQL('DROP SCHEMA {} CASCADE').format(sql.Identifier(schema)))


if __name__=='__main__':main()
