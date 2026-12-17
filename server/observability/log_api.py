from typing import Annotated
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from ..db import connect, put
from ..dependencies import system_admin
from . import log_settings as settings

router = APIRouter(prefix='/api/v1/system/logging', tags=['logging'])
Admin = Annotated[dict, Depends(system_admin)]


@router.get('')
def logging_settings(response: Response, current: Admin):
    response.headers['Cache-Control'] = 'private, no-store'
    with connect() as db:
        return settings.read(db).model_dump(mode='json')


@router.put('')
def save_logging_settings(config: settings.LogSettings, request: Request, current: Admin):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        old = settings.read(db)
        if config.revision != old.revision:
            raise HTTPException(409, '日志设置已修改，请刷新后重试')
        config.revision += 1
        body = config.model_dump(mode='json')
        put(db, settings.SETTINGS_KIND, {'id': settings.SETTINGS_ID, **body}, current['id'],
            audit_action='logging.configure', audit_details={'request_retention_days':config.request_retention_days})
    retention = getattr(request.app.state, 'log_retention', None)
    if retention:
        retention.next_purge = 0
        retention.wake.set()
    return body
