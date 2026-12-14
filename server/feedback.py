"""Site-owned Zoho Desk feedback widget for signed-in workspaces."""
from html import unescape
from html.parser import HTMLParser
import json
import re
from urllib.parse import parse_qsl, urlsplit

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import JSONResponse
import httpx
from pydantic import BaseModel, ConfigDict, Field, StrictBool

from .db import connect, get, put
from .dependencies import system_admin, user


router = APIRouter(prefix='/api/v1', tags=['feedback'])
_ID = 'fac80117-69a8-48ba-bfeb-624df78ad959'
_KIND = 'workspace-feedback'
_ORIGIN = 'https://desk.zoho.com.cn'
_PRIVATE = {'Cache-Control': 'private, no-store'}


class FeedbackSettings(BaseModel):
    model_config = ConfigDict(extra='forbid')
    enabled: StrictBool
    url: str = Field(max_length=4096)


def _parts(url):
    invalid = HTTPException(422, '请填写 Zoho Desk 中国站的反馈小部件地址或嵌入代码')
    try:
        parts = urlsplit(url)
        items = parse_qsl(parts.query, strict_parsing=True, keep_blank_values=True, max_num_fields=10)
    except ValueError:
        raise invalid from None
    if (parts.scheme != 'https' or parts.netloc.lower() != 'desk.zoho.com.cn' or parts.fragment
            or len(dict(items)) != len(items)):
        raise invalid
    return parts.path, dict(items)


def _iframe_url(url):
    path, params = _parts(url)
    widget, key = params.get('fbwId', ''), params.get('xnQsjsdp', '')
    if (path != '/support/fbw' or params.get('formType') != 'AdvancedWebForm'
            or params.get('mode') != 'showNewWidget' or params.get('displayType') != 'iframe'
            or not all(re.fullmatch(r'[A-Za-z0-9_-]{8,512}', value) for value in (widget, key))):
        raise HTTPException(422, '请复制反馈小部件的 iframe 地址')
    return (f'{_ORIGIN}/support/fbw?formType=AdvancedWebForm&fbwId={widget}'
            f'&xnQsjsdp={key}&mode=showNewWidget&displayType=iframe')


class _EmbedSrcParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.src = None
        self._done = False

    def handle_starttag(self, tag, attrs):
        if self._done:
            return
        self._done = True
        if tag.lower() not in ('iframe', 'script'):
            return
        for name, val in attrs:
            if name.lower() == 'src' and val is not None and not any(ch in val for ch in '<>"\''):
                self.src = val
                return


def _extract_embed_src(value):
    lowered = value.lower()
    if not (lowered.startswith(('<iframe', '<script')) and len(value) > 7 and value[7].isspace()):
        return None
    parser = _EmbedSrcParser()
    parser.feed(value)
    parser.close()
    return parser.src


def resolve_url(value):
    value = value.strip()
    if not value:
        return ''
    # Extract only the src. Never execute markup or fetch an admin-supplied URL directly.
    embedded_src = _extract_embed_src(value)
    url = embedded_src if embedded_src is not None else unescape(value)
    path, params = _parts(url)
    if path == '/support/fbw':
        return _iframe_url(url)
    org = params.get('orgId', '')
    if not re.fullmatch(r'/portal/api/feedbackwidget/[0-9]{1,30}', path) or not re.fullmatch(r'[0-9]{1,30}', org):
        raise HTTPException(422, '请使用 Zoho Desk 的反馈小部件链接')
    try:
        response = httpx.get(_ORIGIN + path, params={'orgId': org, 'displayType': 'iframe'},
                             timeout=6, follow_redirects=False, trust_env=False)
        response.raise_for_status()
        match = re.search(r'"fbURL"\s*:\s*("(?:[^"\\]|\\.)*")', response.text)
        if match:
            return _iframe_url(json.loads(match[1]))
    except (httpx.HTTPError, ValueError):
        pass
    raise HTTPException(422, '无法获取 Zoho Desk 表单，请检查组件地址或直接粘贴 iframe 代码')


def read_settings(db):
    saved = get(db, _ID, _KIND) or {}
    return {'enabled': saved.get('enabled', False), 'url': saved.get('url', '')}


def save_settings(body: FeedbackSettings, actor):
    url = resolve_url(body.url)
    if body.enabled and not url:
        raise HTTPException(422, '请先填写 Zoho Desk 反馈地址')
    settings = {'enabled': body.enabled, 'url': url}
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        if read_settings(db) != settings:
            put(db, _KIND, {'id': _ID, **settings}, actor, audit_details={'url': None})
    return settings


@router.get('/system/feedback')
def feedback_settings(current=Depends(system_admin)):
    with connect() as db:
        return JSONResponse(read_settings(db), headers=_PRIVATE)


@router.put('/system/feedback')
def update_feedback(body: FeedbackSettings, current=Depends(system_admin)):
    return JSONResponse(save_settings(body, current['id']), headers=_PRIVATE)


@router.get('/workspace-feedback')
def workspace_feedback(current=Depends(user)):
    with connect() as db:
        settings = read_settings(db)
    return JSONResponse({'url': settings['url'] if settings['enabled'] else ''}, headers=_PRIVATE)
