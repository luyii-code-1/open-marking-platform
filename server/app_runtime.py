import asyncio
from contextlib import asynccontextmanager
import os
import threading

from . import db as database
from .db import initialize


@asynccontextmanager
async def lifespan(app):
    import anyio
    try:
        tokens = max(16, int(os.getenv('OMP_THREADPOOL_TOKENS', '64')))
        anyio.to_thread.current_default_thread_limiter().total_tokens = tokens
    except Exception:
        pass
    initialize()
    from .passkeys import migrate_legacy_credentials
    migrate_legacy_credentials()
    from .school import migrate
    migrate()
    from .objective_groups import migrate_objective_groups
    migrate_objective_groups()
    from .question_numbers import migrate_subjective_numbers
    migrate_subjective_numbers()
    from .statistics_projects import restore_empty_project_workspaces
    restore_empty_project_workspaces()
    from .observability.requests import Journal
    app.state.request_journal=Journal(database.ROOT)
    from .realtime import Hub
    app.state.event_hub=await Hub().start()
    stop=threading.Event();recovery=None
    if os.getenv('OMP_TASK_MODE','inline')=='inline':
        from .jobs import recover
        recover()
        def resume_local():
            while not stop.wait(15):
                try:recover()
                except Exception:pass
        recovery=threading.Thread(target=resume_local,daemon=True,name='omp-local-recovery');recovery.start()
    from .review_writes import ReviewWriter
    review_writer = ReviewWriter(database.ROOT, persistent=True)
    from .observability.access import AccessLog
    access = AccessLog(database.ROOT)
    access.prepare_routes(app)
    await asyncio.to_thread(access.start)
    app.state.access_log = access
    from .observability.retention import Retention
    app.state.log_retention = Retention(database.ROOT)
    app.state.log_retention.start()
    try:yield {'review_writer': review_writer}
    finally:
        stop.set()
        if recovery:recovery.join(timeout=1)
        await review_writer.close()
        await app.state.event_hub.stop()
        await asyncio.to_thread(app.state.request_journal.close)
        await asyncio.to_thread(access.close)
        await asyncio.to_thread(app.state.log_retention.close)
        from .cache import close_cache
        close_cache()
