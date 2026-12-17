import asyncio
import unittest
from server.heavy_reads import HeavyReadMiddleware


class HeavyReadTests(unittest.TestCase):
    def test_waiters_do_not_block_scoring_timeout_and_release_on_error(self):
        async def run():
            entered=asyncio.Event();finish=asyncio.Event();events=[]
            async def app(scope,receive,send):
                events.append(scope['path'])
                if scope['path']=='/api/v1/gradebook':
                    entered.set();await finish.wait()
                if scope.get('fail'):raise ValueError('compute failed')
                await send({'type':'http.response.start','status':200,'headers':[]})
                await send({'type':'http.response.body','body':b'ok'})
            gate=HeavyReadMiddleware(app,concurrency=1,timeout=.03)
            async def receive():return {'type':'http.request'}
            async def call(path,method='GET',**extras):
                messages=[]
                async def send(message):messages.append(message)
                await gate({'type':'http','method':method,'path':path,**extras},receive,send)
                return messages
            first=asyncio.create_task(call('/api/v1/gradebook'))
            await entered.wait()
            self.assertEqual((await call('/api/v1/tasks/score','POST'))[0]['status'],200)
            limited=await call('/api/v1/gradebook')
            self.assertEqual(limited[0]['status'],429)
            self.assertIn((b'retry-after',b'2'),limited[0]['headers'])
            finish.set();await first
            with self.assertRaises(ValueError):await call('/api/v1/comparison',fail=True)
            self.assertEqual((await call('/api/v1/comparison'))[0]['status'],200)
            self.assertEqual(gate.slots._value,1)
        asyncio.run(run())
