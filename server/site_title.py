"""Site-wide plain-text title for the public shell and signed-in workspaces."""
from fastapi import APIRouter, Depends
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from .db import connect, get, put
from .dependencies import system_admin


router = APIRouter(prefix='/api/v1', tags=['site-title'])
_ID = 'e9afeb82-17dd-41b5-b42c-878bbc7c3a83'
_KIND = 'site-title'
_HEADERS = {'Cache-Control': 'no-store'}


class SiteTitle(BaseModel):
    model_config = ConfigDict(extra='forbid', str_strip_whitespace=True)
    title: str = Field(max_length=80, pattern=r'^[^\x00-\x1f\x7f-\x9f\u2028\u2029]*$')


def read_title(db):
    return (get(db, _ID, _KIND) or {}).get('title', '')


@router.get('/public/site-title')
@router.get('/system/site-title', dependencies=[Depends(system_admin)])
def site_title():
    from .cache import cached_json

    def _compute():
        with connect() as db:
            return {'title': read_title(db)}

    payload = cached_json('site-title-v1', 'public', (_KIND,), 300, _compute)
    return JSONResponse(payload, headers=_HEADERS)


@router.put('/system/site-title')
def save_site_title(body: SiteTitle, current=Depends(system_admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        if read_title(db) != body.title:
            put(db, _KIND, {'id': _ID, 'title': body.title}, current['id'])
    return JSONResponse({'title': body.title}, headers=_HEADERS)
