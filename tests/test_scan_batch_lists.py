from time import perf_counter
from uuid import uuid4

from fastapi.testclient import TestClient
from server import db
from server.main import app
from test_scanner_auth import initialize, enroll, connect as connect_device


def test_500_batches_scoped_receipts_legacy_clients_and_room_labels(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        admin,_=initialize(client)
        key,device,_=enroll(client,admin)
        scanner,_=connect_device(client,key,device)
        with db.connect() as con:
            grade=db.put(con,'grades',{'name':'高二'})
            groups=[db.put(con,'groups',{'name':str(i),'statistics_group':i==1}) for i in range(2)]
            room=db.put(con,'room-tags',{'group_id':groups[0]['id'],'grade_id':grade['id'],'name':'03'})
            for i in range(500):
                group=groups[i%2]
                batch=db.put(con,'scan-batches',{'group_id':group['id'],'scanner_device_id':device['id'],
                    'room_tags':[{'id':room['id'],'name':'原名'}] if i%2==0 else []})
                page=db.put(con,'pages',{'batch_id':batch['id'],'status':'recognized','side':'front'})
                db.put(con,'statistics-responses' if i%2 else 'submissions',{'group_id':group['id'],
                    'batch_id':batch['id'],'pages':[page['id']]})
            foreign=db.put(con,'scan-batches',{'group_id':groups[0]['id'],'scanner_device_id':str(uuid4())})
        counter=[]
        execute=db.Connection.execute
        def counted(self,query,*args,**kwargs):
            counter.append(query)
            return execute(self,query,*args,**kwargs)
        monkeypatch.setattr(db.Connection,'execute',counted)
        def read(path,headers):
            counter.clear()
            before=perf_counter()
            response=client.get('/api/v1/'+path,headers=headers)
            assert response.status_code==200,response.text
            print(path.split('?')[0],len(counter),'SQL',round((perf_counter()-before)*1000,1),'ms')
            assert len(counter)<=16
            return response.json()
        rows=read('scan-batches',admin)
        assert len(rows)==501 and sum(b['linked_pages'] for b in rows)==500
        assert all('admitted_page_ids' not in b for b in rows)
        assert next(b for b in rows if b['room_tags'])['room_tags'][0]['label']=='高二－03'
        for group in groups:
            path='scan-batches?group_id='+group['id']
            default=read(path,scanner)
            receipts=read(path+'&include_receipts=true',scanner)
            assert len(default)==len(receipts)==250
            assert all(row['linked_pages']==1 and 'admitted_page_ids' not in row for row in default)
            assert all(len(row['admitted_page_ids'])==1 and row['id']!=foreign['id'] for row in receipts)
        workflow=read('groups/'+groups[1]['id']+'/workflow',admin)
        assert sum(row['linked_pages'] for row in workflow['batches'])==250
