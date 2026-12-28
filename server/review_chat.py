"""Per-question review chatroom: global setting, persisted messages, anonymous attachment images, HTTP relay, and lock purge."""
from __future__ import annotations

import json
import math
import time
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .db import connect, get, put
from .dependencies import require, system_admin, user


router = APIRouter(prefix='/api/v1', tags=['review-chat'])
_SETTING_ID = '9c3a7d1e-5b20-4f8b-9e6a-41c8b0f2d110'
_SETTING_KIND = 'review-chat-setting'
_HEADERS = {'Cache-Control': 'private, no-store'}


class ChatSettingUpdate(BaseModel):
    model_config = ConfigDict(extra='forbid')
    enabled: bool
    text_enabled: bool | None = None
    voice_enabled: bool | None = None
    screen_share_enabled: bool | None = None
    force_webrtc: bool | None = None


def _validate_finite_score(value: float | None, label: str) -> float | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f'{label}必须是有限数字')
    if value < -1000 or value > 10000:
        raise ValueError(f'{label}超出允许范围')
    return float(value)


class ChatAttachmentInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    task_id: str = Field(min_length=1, max_length=128)
    score: float | None = None
    sub_scores: dict[str, float] | None = None
    comment: str = Field(default='', max_length=300)

    @field_validator('score', mode='before')
    @classmethod
    def _check_score(cls, v):
        return _validate_finite_score(v, '分值')

    @field_validator('sub_scores', mode='before')
    @classmethod
    def _check_sub_scores(cls, v):
        if v is None:
            return None
        if not isinstance(v, dict) or len(v) > 100:
            raise ValueError('分项分值格式无效')
        cleaned = {}
        for k, item_val in v.items():
            if not isinstance(k, str) or not 1 <= len(k) <= 64:
                raise ValueError('分项键名无效')
            cleaned[k] = _validate_finite_score(item_val, f'分项 {k} 分值')
            if cleaned[k] is None:
                raise ValueError(f'分项 {k} 分值不能为空')
        return cleaned


class ChatMessageCreate(BaseModel):
    model_config = ConfigDict(extra='forbid')
    template_id: str = Field(min_length=1, max_length=128)
    question_id: str = Field(min_length=1, max_length=128)
    text: str = Field(default='', max_length=1000)
    attachment: ChatAttachmentInput | None = None


class RtcSignalRelayInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    template_id: str = Field(min_length=1, max_length=128)
    question_id: str = Field(min_length=1, max_length=128)
    sender_client_id: str = Field(min_length=4, max_length=64)
    target_client_id: str = Field(min_length=4, max_length=64)
    signal: dict


class VoiceRelayInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    template_id: str = Field(min_length=1, max_length=128)
    question_id: str = Field(min_length=1, max_length=128)
    sender_client_id: str = Field(min_length=4, max_length=64)
    target_client_ids: list[str] | None = Field(default=None, max_length=64)
    mime: str = Field(min_length=3, max_length=64)
    data: str = Field(min_length=4, max_length=56000)
    seq: int | None = Field(default=None, ge=0, le=2147483647)


def read_setting(db) -> dict:
    row = get(db, _SETTING_ID, _SETTING_KIND) or {}
    return {
        'enabled': bool(row.get('enabled', True)),
        'text_enabled': bool(row.get('text_enabled', True)),
        'voice_enabled': bool(row.get('voice_enabled', True)),
        'screen_share_enabled': bool(row.get('screen_share_enabled', True)),
        'force_webrtc': bool(row.get('force_webrtc', False)),
        'updated_at': row.get('updated_at'),
        'updated_by': str(row.get('updated_by') or ''),
        'updated_by_name': str(row.get('updated_by_name') or ''),
    }


def public_setting_payload(data: dict) -> dict:
    return {
        'enabled': bool(data.get('enabled', True)),
        'text_enabled': bool(data.get('text_enabled', True)),
        'voice_enabled': bool(data.get('voice_enabled', True)),
        'screen_share_enabled': bool(data.get('screen_share_enabled', True)),
        'force_webrtc': bool(data.get('force_webrtc', False)),
    }


def is_any_module_enabled(setting: dict) -> bool:
    return bool(
        setting.get('enabled', False)
        and (
            setting.get('text_enabled', False)
            or setting.get('voice_enabled', False)
            or setting.get('screen_share_enabled', False)
        )
    )


def get_chat_setting(db=None) -> dict:
    if db is not None:
        return read_setting(db)
    from .cache import cached_json

    def _compute():
        with connect() as conn:
            return read_setting(conn)

    return dict(cached_json('review-chat-setting-v2', 'public', (_SETTING_KIND,), 30, _compute))


def is_chat_enabled(db=None) -> bool:
    return bool(get_chat_setting(db)['enabled'])


def purge_group_chat(db, group_id: str) -> int:
    if not group_id:
        return 0
    cursor = db.execute('DELETE FROM review_chat_messages WHERE group_id=?', (group_id,))
    return int(cursor.rowcount or 0)


def purge_template_chat(db, template_id: str) -> int:
    if not template_id:
        return 0
    cursor = db.execute('DELETE FROM review_chat_messages WHERE template_id=?', (template_id,))
    return int(cursor.rowcount or 0)


def has_chat_question_permission(db, person: dict, template: dict, question_id: str) -> bool:
    if person['role'] == 'admin':
        return True
    from .allocation import participants
    from .review import delegated_questions
    from .review_pools import assignment_for_question, pool_effective_config
    tid = template['id']
    assignment = assignment_for_question(db, tid, question_id)
    pool_cfg = pool_effective_config(template, assignment) if assignment else None
    target_qid = pool_cfg['anchor_id'] if pool_cfg else question_id
    if assignment and person['id'] in participants(assignment):
        return True
    return (tid, target_qid) in delegated_questions(db, person['id'], template_id=tid, question_id=target_qid)


def authorize_chat_scope(db, current: dict, template_id: str, question_id: str, *, allow_locked: bool = False):
    if not is_chat_enabled(db):
        raise HTTPException(403, '阅卷聊天室已关闭')
    template = require(db, template_id, 'templates')
    group = require(db, template['group_id'], 'groups')
    if group.get('frozen'):
        purge_group_chat(db, group['id'])
        if not allow_locked:
            raise HTTPException(409, '题卡成绩已锁定，聊天记录已自动清理')
    question = next((q for q in template.get('questions', []) if q['id'] == question_id), None)
    if question is None:
        raise HTTPException(404, '题目不存在')
    if not has_chat_question_permission(db, current, template, question_id):
        raise HTTPException(403, '未分配此题，无法进入该题聊天室')
    return template, group, question


def _is_task_shared_in_chat(db, template_id: str, question_id: str, task_id: str) -> bool:
    row = db.execute(
        """SELECT 1 FROM review_chat_messages
           WHERE template_id=? AND question_id=?
             AND attachment_json IS NOT NULL
             AND attachment_json::jsonb #>> '{task_id}'=?
           LIMIT 1""",
        (template_id, question_id, task_id),
    ).fetchone()
    return row is not None


def _sanitize_attachment(attachment):
    if not isinstance(attachment, dict):
        return None
    clean = dict(attachment)
    raw_score = clean.get('score')
    if raw_score is not None:
        if isinstance(raw_score, bool) or not isinstance(raw_score, (int, float)) or not math.isfinite(raw_score):
            clean['score'] = None
    raw_sub = clean.get('sub_scores')
    if isinstance(raw_sub, dict):
        clean['sub_scores'] = {
            k: v for k, v in raw_sub.items()
            if isinstance(k, str) and not isinstance(v, bool) and isinstance(v, (int, float)) and math.isfinite(v)
        }
    return clean


def _serialize_message(row) -> dict:
    raw_att = row['attachment_json']
    attachment = _sanitize_attachment(json.loads(raw_att)) if raw_att else None
    return {
        'id': row['id'],
        'template_id': row['template_id'],
        'question_id': row['question_id'],
        'user_id': row['user_id'],
        'user_name': row['user_name'],
        'text': row['text'],
        'attachment': attachment,
        'created_at': row['created_at'],
    }


@router.get('/public/review-chat-setting')
def get_public_setting(current=Depends(user)):
    with connect() as db:
        data = read_setting(db)
    return JSONResponse(public_setting_payload(data), headers=_HEADERS)


@router.get('/system/review-chat-setting')
def get_system_setting(current=Depends(system_admin)):
    with connect() as db:
        data = read_setting(db)
    return JSONResponse(data, headers=_HEADERS)


@router.put('/system/review-chat-setting')
def update_system_setting(body: ChatSettingUpdate, request: Request, current=Depends(system_admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        prev = read_setting(db)
        payload = {
            'id': _SETTING_ID,
            'enabled': bool(body.enabled),
            'text_enabled': prev['text_enabled'] if body.text_enabled is None else bool(body.text_enabled),
            'voice_enabled': prev['voice_enabled'] if body.voice_enabled is None else bool(body.voice_enabled),
            'screen_share_enabled': prev['screen_share_enabled'] if body.screen_share_enabled is None else bool(body.screen_share_enabled),
            'force_webrtc': prev['force_webrtc'] if body.force_webrtc is None else bool(body.force_webrtc),
            'updated_at': time.time(),
            'updated_by': current['id'],
            'updated_by_name': current.get('name') or current.get('username') or '',
        }
        put(db, _SETTING_KIND, payload, current['id'], audit_action='review-chat-setting.update')
        data = read_setting(db)
    hub = getattr(request.app.state, 'event_hub', None)
    if hub is not None and hasattr(hub, 'apply_chat_settings'):
        hub.apply_chat_settings(public_setting_payload(data))
    elif not data['enabled'] and hub is not None and hasattr(hub, 'evict_all_chat'):
        hub.evict_all_chat('阅卷聊天室已关闭')
    return JSONResponse(data, headers=_HEADERS)


@router.get('/review-chat/messages')
def list_messages(template_id: str, question_id: str, limit: int = 120, current=Depends(user)):
    bounded = max(1, min(200, int(limit or 120)))
    with connect() as db:
        db.execute('BEGIN')
        authorize_chat_scope(db, current, template_id, question_id)
        if not read_setting(db)['text_enabled']:
            raise HTTPException(403, '文字聊天已关闭')
        rows = db.execute(
            """SELECT id, template_id, question_id, user_id, user_name, text, attachment_json, created_at
               FROM review_chat_messages
               WHERE template_id=? AND question_id=?
               ORDER BY created_at DESC LIMIT ?""",
            (template_id, question_id, bounded),
        ).fetchall()
    items = [_serialize_message(r) for r in reversed(rows)]
    return JSONResponse({'items': items}, headers=_HEADERS)


@router.post('/review-chat/messages')
def create_message(body: ChatMessageCreate, request: Request, current=Depends(user)):
    cleaned_text = body.text.strip()
    if not cleaned_text and body.attachment is None:
        raise HTTPException(422, '请输入消息内容或附加当前作答')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        template, group, question = authorize_chat_scope(db, current, body.template_id, body.question_id)
        if not read_setting(db)['text_enabled']:
            raise HTTPException(403, '文字聊天已关闭')
        attachment_obj = None
        if body.attachment is not None:
            task = require(db, body.attachment.task_id, 'tasks')
            if task.get('template_id') != body.template_id or task.get('question_id') != body.question_id:
                raise HTTPException(422, '附加的作答与当前题目不匹配')
            if current['role'] != 'admin' and task.get('user_id') != current['id']:
                if not _is_task_shared_in_chat(db, body.template_id, body.question_id, task['id']):
                    raise HTTPException(403, '仅可附加本人作答或聊天室内已分享的作答')
            from .merged_questions import label as question_label
            attachment_obj = {
                'task_id': task['id'],
                'question_label': task.get('pool_label') or question_label(question),
                'score': body.attachment.score,
                'sub_scores': body.attachment.sub_scores,
                'comment': body.attachment.comment.strip()[:300],
            }
        msg_id = str(uuid4())
        now = time.time()
        user_name = current.get('name') or current.get('username') or '阅卷教师'
        att_json = json.dumps(attachment_obj, ensure_ascii=False, allow_nan=False) if attachment_obj is not None else None
        db.execute(
            """INSERT INTO review_chat_messages(id, template_id, question_id, group_id, user_id, user_name, text, attachment_json, created_at)
               VALUES(?,?,?,?,?,?,?,?,?)""",
            (msg_id, body.template_id, body.question_id, group['id'], current['id'], user_name, cleaned_text, att_json, now),
        )
        saved = {
            'id': msg_id,
            'template_id': body.template_id,
            'question_id': body.question_id,
            'user_id': current['id'],
            'user_name': user_name,
            'text': cleaned_text,
            'attachment': attachment_obj,
            'created_at': now,
        }
    hub = getattr(request.app.state, 'event_hub', None)
    if hub is not None and hasattr(hub, 'broadcast_chat_message'):
        hub.broadcast_chat_message(body.template_id, body.question_id, saved)
    return JSONResponse(saved, headers=_HEADERS)


@router.post('/review-chat/rtc-signal')
def relay_rtc_signal(body: RtcSignalRelayInput, request: Request, current=Depends(user)):
    raw_len = len(json.dumps(body.signal, ensure_ascii=False))
    if raw_len > 32768:
        raise HTTPException(422, '信令数据过大')
    with connect() as db:
        db.execute('BEGIN')
        authorize_chat_scope(db, current, body.template_id, body.question_id)
        setting = read_setting(db)
        if not setting['voice_enabled'] and not setting['screen_share_enabled']:
            raise HTTPException(403, '实时语音与阅卷共享已关闭')
    hub = getattr(request.app.state, 'event_hub', None)
    if hub is None or not hasattr(hub, 'relay_chat_rtc_signal'):
        return JSONResponse({'delivered': False}, headers=_HEADERS)
    delivered = hub.relay_chat_rtc_signal(
        body.template_id,
        body.question_id,
        current['id'],
        body.sender_client_id,
        body.target_client_id,
        body.signal,
    )
    return JSONResponse({'delivered': delivered}, headers=_HEADERS)


@router.post('/review-chat/voice-relay')
def relay_voice_chunk(body: VoiceRelayInput, request: Request, current=Depends(user)):
    with connect() as db:
        db.execute('BEGIN')
        authorize_chat_scope(db, current, body.template_id, body.question_id)
        setting = read_setting(db)
        if not setting['voice_enabled']:
            raise HTTPException(403, '实时语音已关闭')
        if setting['force_webrtc']:
            raise HTTPException(409, '已启用强制 WebRTC，禁止 HTTP 语音中继')
    hub = getattr(request.app.state, 'event_hub', None)
    if hub is None or not hasattr(hub, 'relay_chat_voice_chunk'):
        return JSONResponse({'delivered': 0}, headers=_HEADERS)
    count = hub.relay_chat_voice_chunk(
        body.template_id,
        body.question_id,
        current['id'],
        body.sender_client_id,
        body.target_client_ids,
        body.mime,
        body.data,
        body.seq,
    )
    return JSONResponse({'delivered': count}, headers=_HEADERS)


def _shared_task_sources(task_id: str, current: dict, request: Request):
    from .review_images import answer_sources
    from .review_pools import assignment_for_question, pool_questions
    with connect() as db:
        task = require(db, task_id, 'tasks')
        template, _, question = authorize_chat_scope(db, current, task['template_id'], task['question_id'])
        setting = read_setting(db)
        if not setting['text_enabled'] and not setting['screen_share_enabled']:
            raise HTTPException(403, '文字聊天与阅卷共享已关闭')
        if current['role'] != 'admin' and task.get('user_id') != current['id']:
            shared_in_msg = setting['text_enabled'] and _is_task_shared_in_chat(db, task['template_id'], task['question_id'], task_id)
            hub = getattr(request.app.state, 'event_hub', None)
            live_permitted = bool(
                setting['screen_share_enabled']
                and hub is not None
                and hasattr(hub, 'can_view_shared_task')
                and hub.can_view_shared_task(task['template_id'], task['question_id'], current['id'], task_id, task.get('user_id')),
            )
            if not shared_in_msg and not live_permitted:
                raise HTTPException(403, '该作答未在聊天室分享或未获观看授权')
        submission = require(db, task['submission_id'], 'submissions')
        assignment = assignment_for_question(db, task['template_id'], task['question_id'])
        members = pool_questions(template, assignment) if assignment else [question]
        answer = get(db, task.get('answer_slice_id'), 'answer-slices')
        if len(members) > 1:
            answer = None
        return answer_sources(db, submission, template, question, answer, member_questions=members)


@router.get('/review-chat/tasks/{task_id}/image-manifest')
def shared_image_manifest(task_id: str, request: Request, current=Depends(user)):
    from .review_images import manifest_for
    mode, rows = _shared_task_sources(task_id, current, request)
    return JSONResponse(manifest_for(mode, rows, f'/review-chat/tasks/{task_id}'), headers=_HEADERS)


@router.get('/review-chat/tasks/{task_id}/image-source/{index}')
def shared_image_source(task_id: str, index: int, request: Request, version: str = '', current=Depends(user)):
    from .review_images import proxy_for
    _, rows = _shared_task_sources(task_id, current, request)
    return proxy_for(rows, index, version)
