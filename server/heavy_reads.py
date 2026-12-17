"""Queue expensive result reads before they allocate workers and database state."""
import asyncio
import os
from starlette.responses import JSONResponse

PATHS = frozenset('/api/v1/'+p for p in (
    'review-monitor/progress','review-monitor/questions','review-monitor/statistics','gradebook','comparison','analysis/group','analysis/project','analysis/project/class-summary',
    'analysis/overview','analysis/overview/detail','analysis/project-overview','analysis/reports',
    'analysis/reports/export','analysis/overview/export','analysis/group/export',
    'analysis/project/export','results/export'))


class HeavyReadMiddleware:
    def __init__(self, app, concurrency=None, timeout=5):
        self.app = app
        self.concurrency = max(1, int(concurrency if concurrency is not None else os.getenv('OMP_HEAVY_READ_CONCURRENCY','2')))
        self.timeout = timeout
        self.slots = None

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http' or scope['method'] != 'GET' or scope['path'] not in PATHS:
            return await self.app(scope, receive, send)
        if self.slots is None: self.slots = asyncio.Semaphore(self.concurrency)
        try:
            await asyncio.wait_for(self.slots.acquire(), timeout=self.timeout)
        except TimeoutError:
            return await JSONResponse({'detail':'成绩统计繁忙，请稍后重试'},status_code=429,
                headers={'Retry-After':'2','Cache-Control':'private, no-store'})(scope,receive,send)
        try:
            await self.app(scope,receive,send)
        finally:
            self.slots.release()
