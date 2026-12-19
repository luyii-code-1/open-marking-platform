"""Download a project object manifest for packaging in the administrator's browser."""
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal
import re
import time

from fastapi import Depends, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel
from starlette.background import BackgroundTask

from .db import connect, objects, put
from .dependencies import admin, require
from .release import scope
from .storage import for_reference, safe_key


ArchiveScope = Literal['all_objects', 'ros_originals']


def object_manifest(db, project_id, archive_scope: ArchiveScope = 'all_objects'):
    pages = scope(db, project_id)
    originals = {
        f"pages/{page['id']}.image" for page in pages
        if page.get('upload_format') != 'jpeg-sheet-1'
    } if archive_scope == 'ros_originals' else set()
    refs = [r for r in objects(db, 'storage-assets') if r.get('status') == 'stored' and r.get('backend') != 'local']
    by_location = {}
    for ref in refs:
        key = (ref.get('location'), ref.get('key'))
        by_location.setdefault(key, []).append(ref)
    items = []
    for ref in refs:
        if ref.get('project_id') != project_id:
            continue
        if archive_scope == 'ros_originals' and (ref.get('backend') != 'ros' or ref.get('relative') not in originals):
            continue
        if not re.fullmatch(r'[a-f0-9]{64}', ref.get('sha256') or ''):
            raise HTTPException(409, '有对象缺少完整性摘要，请先核对存储记录')
        key = (ref.get('location'), ref.get('key'))
        if any(other.get('project_id') != project_id or
               (archive_scope == 'ros_originals' and
                (other.get('backend') != 'ros' or other.get('relative') not in originals))
               for other in by_location[key]):
            raise HTTPException(409, '存在共用的远端对象，请先核对存储记录')
        path = safe_key(ref['relative'])
        items.append({'relative': path, 'remote_id': ref['id'], 'sha256': ref['sha256'],
                      'size': ref.get('size'), 'local': False,
                      'archive_path': f"objects/{ref['id']}/{path}",
                      'key': ref['key'], 'location': ref.get('location'), 'backend': ref.get('backend'),
                      'connection_id': ref.get('connection_id')})
    return sorted(items, key=lambda item: item['remote_id'])


def check_browser_plan(db, plan):
    if not plan.get('browser_confirmed_at'):
        raise HTTPException(409, '请先下载并确认浏览器归档')
    planned = {entry['remote_id']: entry for entry in plan['files']}
    for entry in object_manifest(db, plan['project_id'], plan.get('archive_scope', 'all_objects')):
        if planned.get(entry['remote_id']) != entry:
            raise HTTPException(409, '对象清单已变化，请重新下载归档')


def create_browser_plan(identifier: str, archive_scope: ArchiveScope = 'all_objects', current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        files = object_manifest(db, identifier, archive_scope)
        if not files:
            raise HTTPException(409, '本考试没有单独存放在 ROS 的扫描原图' if archive_scope == 'ros_originals'
                                else '本考试没有可归档的远端对象')
        plan = put(db, 'release-plans', {'project_id': identifier, 'actor': current['id'],
            'action': 'browser-archive', 'mode': 'remote', 'archive_scope': archive_scope, 'files': files,
            'expires_at': time.time() + 86400, 'status': 'preview'}, current['id'])
    return {'id': plan['id'], 'archive_scope': archive_scope, 'files': [{k: entry[k] for k in ('remote_id', 'archive_path', 'sha256', 'size')} for entry in files]}


def download_browser_object(identifier: str, plan_id: str, asset_id: str, current=Depends(admin)):
    with connect() as db:
        plan = require(db, plan_id, 'release-plans')
        if plan['project_id'] != identifier or plan['actor'] != current['id']:
            raise HTTPException(403, '归档清单不属于当前操作')
        if plan['expires_at'] < time.time() or plan['status'] != 'preview':
            raise HTTPException(409, '归档清单已失效')
        reference = require(db, asset_id, 'storage-assets')
        expected = next((item for item in plan['files'] if item['remote_id'] == asset_id), None)
        if not expected or reference.get('status') != 'stored' or any(
            reference.get(field) != expected[field] for field in ('sha256', 'key', 'location', 'backend', 'connection_id')
        ):
            raise HTTPException(409, '对象与归档清单不一致')
    directory = TemporaryDirectory(prefix='omp-browser-archive-')
    path = Path(directory.name) / 'object'
    try:
        for_reference(reference).download(reference['key'], path, expected['sha256'])
        return FileResponse(path, media_type='application/octet-stream', headers={'Cache-Control': 'private, no-store'},
                            background=BackgroundTask(directory.cleanup))
    except Exception as error:
        directory.cleanup()
        raise HTTPException(409, '读取或核验对象失败') from error


class BrowserArchiveConfirmation(BaseModel):
    plan_id: str
    files: dict[str, str]
    confirm: bool


def confirm_browser_archive(identifier: str, body: BrowserArchiveConfirmation, current=Depends(admin)):
    if body.confirm is not True:
        raise HTTPException(422, '请确认归档文件已保存')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        plan = require(db, body.plan_id, 'release-plans')
        if plan['project_id'] != identifier or plan['actor'] != current['id'] or plan.get('action') != 'browser-archive':
            raise HTTPException(403, '归档清单不属于当前操作')
        if plan['status'] != 'preview' or plan['expires_at'] < time.time():
            raise HTTPException(409, '请重新生成当前归档清单')
        if body.files != {entry['remote_id']: entry['sha256'] for entry in plan['files']}:
            raise HTTPException(409, '浏览器校验结果与对象清单不一致')
        if object_manifest(db, identifier, plan.get('archive_scope', 'all_objects')) != plan['files']:
            raise HTTPException(409, '对象清单已变化，请重新下载归档')
        plan['browser_confirmed_at'] = time.time()
        put(db, 'release-plans', plan, current['id'])
    from .storage_jobs import submit
    return submit(identifier, 'release-project', {'plan_id': plan['id'], 'confirm': True}, current)
