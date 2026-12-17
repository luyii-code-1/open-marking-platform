import asyncio
import threading
import unittest
from unittest.mock import patch

from fastapi import BackgroundTasks, FastAPI, Response
from fastapi.testclient import TestClient
from pydantic import BaseModel
from starlette.responses import JSONResponse

from server.nonblocking_json import NonBlockingJSONResponse, install


class ResponseEncodingTests(unittest.TestCase):
    def test_application_routes_keep_authentication_and_public_health(self):
        from server import db
        db.initialize()
        from server.main import app
        self.assertGreater(app.state.nonblocking_json_routes, 100)
        client = TestClient(app)
        self.assertEqual(client.get('/api/v1/health').json(), {'status':'ok'})
        self.assertEqual(client.get('/api/v1/paper-workbench/items').status_code,401)
        self.assertEqual(client.post('/api/v1/tasks/release',json={}).status_code,401)
        self.assertEqual(client.post('/api/v1/score-conversions/workbook-columns').status_code,401)
        schema=app.openapi()
        self.assertIn('200',schema['paths']['/api/v1/health']['get']['responses'])
        self.assertIn('/api/v1/tasks/release',schema['paths'])

    def test_headers_status_cookies_validation_and_background_tasks(self):
        app = FastAPI()
        done = []
        class Public(BaseModel):
            name: str

        @app.get('/value', response_model=Public, status_code=201)
        def value(response: Response, background: BackgroundTasks):
            response.headers['Cache-Control'] = 'private, no-store'
            response.set_cookie('sample', 'ok', httponly=True)
            background.add_task(done.append, 'ran')
            return {'name': '学生', 'private': 'removed'}

        @app.get('/direct')
        def direct():
            return Response('plain', media_type='text/plain')
        @app.get('/empty', status_code=204)
        def empty(): return None

        self.assertEqual(install(app), 3)
        client = TestClient(app)
        response = client.get('/value')
        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.json(), {'name': '学生'})
        self.assertEqual(response.headers['cache-control'], 'private, no-store')
        self.assertEqual(int(response.headers['content-length']), len(response.content))
        self.assertIn('HttpOnly', response.headers['set-cookie'])
        self.assertEqual(done, ['ran'])
        self.assertEqual(client.get('/direct').text, 'plain')
        self.assertEqual(client.get('/empty').content, b'')
        schema=app.openapi()
        self.assertIn('201',schema['paths']['/value']['get']['responses'])
        self.assertIn('200',schema['paths']['/direct']['get']['responses'])
        self.assertIn('204',schema['paths']['/empty']['get']['responses'])

    def test_encoding_occurs_outside_event_loop_thread(self):
        async def check():
            loop_thread = threading.get_ident()
            encoded_threads = []
            original = JSONResponse.render
            def render(response, payload):
                encoded_threads.append(threading.get_ident())
                return original(response, payload)
            response = NonBlockingJSONResponse({'items': list(range(2000))})
            sent = []
            async def send(message): sent.append(message)
            async def receive(): return {'type': 'http.request'}
            with patch.object(JSONResponse, 'render', render):
                await response({'type': 'http'}, receive, send)
            self.assertTrue(encoded_threads)
            self.assertTrue(all(t != loop_thread for t in encoded_threads))
            self.assertEqual(sent[0]['status'], 200)
        asyncio.run(check())
