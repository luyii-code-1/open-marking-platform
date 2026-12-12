from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response

from ..db import connect, put
from ..dependencies import system_admin
from . import log_settings as settings
from . import syslog


router = APIRouter(prefix='/api/v1/system/logging', tags=['logging'])
Admin = Annotated[dict, Depends(system_admin)]


@router.get('')
def logging_settings(response: Response, current: Admin):
    response.headers['Cache-Control'] = 'private, no-store'
    with connect() as db:
        config = settings.read(db).model_dump(mode='json')
        state = settings.delivery_state(db)
    delivery = {key: state.get(key) for key in ('last_attempt_at', 'last_success_at', 'last_error', 'expired_unsent')}
    return {**config, 'delivery': delivery}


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
            audit_action='logging.configure', audit_details={'syslog': {**body['syslog'], 'ca_pem': '[已隐藏]' if config.syslog.ca_pem else ''}})
        syslog.settings_changed(db, old, config)
    forwarder = getattr(request.app.state, 'log_forwarder', None)
    if forwarder:
        forwarder.next_purge = 0
        forwarder.wake.set()
    return body


@router.post('/syslog/test')
def test_syslog(config: settings.SyslogConfig, current: Admin):
    if not config.host:
        raise HTTPException(422, '请填写 Syslog 接收地址')
    try:
        syslog.send(config, [syslog.message(config, 'probe', 5, {'created': syslog.now(), 'event': 'omp.syslog.test'})])
    except OSError as error:
        raise HTTPException(502, syslog.error_message(error)) from None
    return {'sent': True}
