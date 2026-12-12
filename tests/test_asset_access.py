from io import BytesIO
from uuid import uuid4
from fastapi.testclient import TestClient
from PIL import Image
from server import db
from server.main import app
from test_scanner_auth import initialize


def test_teacher_artwork_ownership_and_private_correction_images(tmp_path,monkeypatch):
    monkeypatch.setattr(db,'ROOT',tmp_path)
    with TestClient(app) as client:
        admin,actor=initialize(client)
        def teacher(name):
            body={'username':name,'name':name,'role':'teacher','password':'a-long-test-password'}
            user=client.post('/api/v1/users',json=body,headers=admin).json()
            login=client.post('/api/v1/auth/login',json=body).json()
            return user['id'],{'Authorization':'Bearer '+login['token']}
        owner,alice=teacher('art-owner')
        collaborator,bob=teacher('art-other')
        _,outsider=teacher('art-outsider')
        png=BytesIO()
        Image.new('RGB',(90,90),'white').save(png,'PNG')
        def upload(headers):
            resp=client.post('/api/v1/assets',headers=headers,files={'file':('sample.png',png.getvalue(),'image/png')})
            resp.raise_for_status()
            return resp.json()['id']
        own=upload(alice)
        shared=upload(admin)
        def definition(asset):
            return {'name':'测试','sides':1,'paper':'A4','questions':[],'background_asset_id':asset}
        with db.connect() as con:
            historic=db.put(con,'assets',{'purpose':'alignment_history'},actor)['id']
            legacy=db.put(con,'assets',{},owner)['id']
            db.put(con,'submissions',{'region_overrides':{str(uuid4()):{'asset_id':legacy}}})
            db.put(con,'teacher-templates',{'owner_id':owner,'definition':definition(shared)})
        for aid in (historic,legacy):
            (tmp_path/'assets'/(aid+'.png')).write_bytes(png.getvalue())
        def get(aid,headers):
            return client.get('/api/v1/assets/'+aid,headers=headers)
        assert get(own,alice).content==get(shared,alice).content
        assert get(shared,bob).status_code==get(own,bob).status_code==404
        with db.connect() as con:
            for aid in (own,historic,legacy):
                card=db.put(con,'teacher-templates',{'owner_id':owner,'collaborator_ids':[collaborator],'definition':definition(aid)})
                if aid==own:
                    collaborative_card=card
        assert get(own,bob).status_code==200
        assert get(shared,bob).status_code==get(own,outsider).status_code==404
        for aid in (historic,legacy):
            assert get(aid,admin).status_code==200
            assert get(aid,alice).status_code==get(aid,bob).status_code==404
            assert client.post('/api/v1/templates/preview',json=definition(aid),headers=alice).status_code==404
            assert client.post('/api/v1/teacher-templates',json={'definition':definition(aid)},headers=bob).status_code==404
        assert client.post('/api/v1/teacher-templates',json={'definition':definition(own)},headers=alice).status_code==201
        assert get(own,alice).headers['cache-control']=='private, no-store'
        with db.connect() as con:
            con.execute('UPDATE objects SET deleted=1 WHERE id=?',(collaborative_card['id'],))
        assert get(own,bob).status_code==404
