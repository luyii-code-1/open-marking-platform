"""Validated changes proposed by the homepage assistant for browser approval."""

import re
from time import time
from typing import Literal
from uuid import UUID, uuid4

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, UUID4, ValidationError, field_validator

from .db import get, put
from .dependencies import is_manager, require
from .lifecycle import project_for, writable


_PENDING = 'pending_approval'
_MAX_PENDING = 8
_MAX_PROPOSALS = 20
_CREDENTIAL = re.compile(r'omp_(?:assist|ai)_[A-Za-z0-9_-]{43}|Bearer\s+[A-Za-z0-9._~+/-]{32,}')


class _ProposalArguments(BaseModel):
    model_config = ConfigDict(extra='forbid', str_strip_whitespace=True)
    request_id: UUID4 = Field(description='本提案的新建请求编号。相同内容重试时沿用该编号。')

    @field_validator('name', 'reason', check_fields=False)
    @classmethod
    def protect_text(cls, value):
        if _CREDENTIAL.search(value):
            raise ValueError('操作文字不得包含会话凭据')
        return value


class _CreateExam(_ProposalArguments):
    name: str = Field(min_length=1, max_length=100)
    category: Literal['exam', 'statistics']


class _CreateSubject(_ProposalArguments):
    project_id: UUID
    name: str = Field(min_length=1, max_length=100)


class _ReportException(_ProposalArguments):
    task_id: UUID
    reason: str = Field(default='', max_length=500)


_OPERATIONS = {
    'management': {
        'create_exam': ('准备创建一个普通考试或统计项目草稿', _CreateExam),
        'create_subject': ('准备在指定考试项目中新建一个科目', _CreateSubject),
    },
    'teaching': {
        'report_exception': ('准备为你名下的阅卷作答提交异常报告', _ReportException),
    },
}


def proposal_operations(portal):
    return [{'id': action, 'description': description, 'type': 'proposal', 'arguments': model.model_json_schema()}
            for action, (description, model) in _OPERATIONS.get(portal, {}).items()]


def is_proposal(portal, action):
    return action in _OPERATIONS.get(portal, {})


def _authorize(session, current, action):
    if session['owner_id'] != current['id']:
        raise HTTPException(404, '助手操作提案不存在')
    portal = session['portal']
    if not is_proposal(portal, action) or (portal == 'management' and not is_manager(current)):
        raise HTTPException(403, '当前入口无权执行该操作')
    return _OPERATIONS[portal][action][1]


def _public(proposal):
    return {key: proposal[key] for key in ('id', 'action', 'summary', 'status', 'created_at', 'decided_at', 'url')
            if key in proposal}


def _outcome(proposal):
    return {'status': proposal['status'], 'proposal': _public(proposal)}


def _preview(db, current, action, arguments):
    if action == 'create_exam':
        category_name = '普通考试' if arguments['category'] == 'exam' else '统计项目'
        return f'创建{category_name}草稿《{arguments["name"]}》', None
    if action == 'create_subject':
        project = require(db, arguments['project_id'], 'projects')
        writable(db, 'projects', project)
        return f'在《{project["name"]}》中新建科目「{arguments["name"]}」', project

    from .review import _ensure_group_unlocked, open_exception_report, own_task, question_for, question_label
    task = get(db, arguments['task_id'], 'tasks')
    if task is None or task.get('user_id') != current['id']:
        raise HTTPException(404, '当前阅卷任务不存在')
    task = own_task(db, task['id'], current)
    template, question = question_for(db, task['template_id'], task['question_id'])
    _ensure_group_unlocked(require(db, template['group_id'], 'groups'))
    if open_exception_report(db, task['id']):
        raise HTTPException(409, '当前作答已有待处理的异常报告')
    summary = f'报告《{template["name"]}》第 {question_label(question)} 题的异常作答'
    if arguments['reason']:
        summary += f'。说明：{arguments["reason"]}'
    return summary, task


def stage_proposal(db, session, current, action, arguments):
    model = _authorize(session, current, action)
    try:
        arguments = model.model_validate(arguments).model_dump(mode='json')
    except ValidationError as error:
        raise HTTPException(422, '操作参数不符合该提案的格式') from error
    request_id = arguments.pop('request_id')
    proposals = session.get('proposals', [])
    previous = next((item for item in proposals if item['request_id'] == request_id), None)
    if previous is not None:
        if previous['action'] != action or previous['arguments'] != arguments:
            raise HTTPException(409, '该请求编号已用于其他提案')
        return _outcome(previous)
    if len(proposals) >= _MAX_PROPOSALS or sum(item['status'] == _PENDING for item in proposals) >= _MAX_PENDING:
        raise HTTPException(409, '提案数量已达上限，请先处理待确认提案或重新复制提示词')
    summary, _ = _preview(db, current, action, arguments)
    proposal = {'id': str(uuid4()), 'request_id': request_id, 'action': action, 'arguments': arguments,
                'summary': summary, 'status': _PENDING, 'created_at': time()}
    session['proposals'] = [*proposals, proposal]
    from .home_ai import save_session
    save_session(db, session)
    return _outcome(proposal)


def list_proposals(db, session):
    return [_public(item) for item in reversed(session.get('proposals', []))]


def _execute(db, current, action, arguments, target):
    if action == 'create_exam':
        project = put(db, 'projects', {'name': arguments['name'], 'category': arguments['category'],
                                       'status': 'draft', 'exam_status_mode': 'auto', 'created_at': time()}, current['id'])
        return f'#/exams/{project["id"]}'
    if action == 'create_subject':
        from .electives import subject_tag
        tag = subject_tag(db, arguments['name'], current['id'])
        subject = put(db, 'subjects', {'project_id': target['id'], 'name': tag['name'],
                                       'subject_tag_id': tag['id'], 'group_mode': 'custom'}, current['id'])
        return f'#/exams/{target["id"]}/subjects/{subject["id"]}'

    from .review import report_exception_in_db
    report_exception_in_db(db, target, arguments['reason'], current['id'])
    project_id = project_for(db, 'tasks', target)
    if project_id:
        return f'#/marking/projects/{project_id}/review/{target["template_id"]}/{target["question_id"]}'
    return '#/marking'


def decide_proposal(db, session, current, proposal_id, decision):
    proposal = next((item for item in session.get('proposals', []) if item['id'] == proposal_id), None)
    if proposal is None:
        raise HTTPException(404, '助手操作提案不存在')
    action = proposal['action']
    _authorize(session, current, action)
    if decision not in ('approve', 'reject'):
        raise HTTPException(422, '提案处理方式无效')
    status = 'approved' if decision == 'approve' else 'rejected'
    if proposal['status'] == status:
        return _outcome(proposal)
    if proposal['status'] != _PENDING:
        raise HTTPException(409, '提案已处理')
    if decision == 'approve':
        arguments = proposal['arguments']
        summary, target = _preview(db, current, action, arguments)
        if summary != proposal['summary']:
            raise HTTPException(409, '相关记录已变化，请让 AI 重新准备提案')
        proposal['url'] = _execute(db, current, action, arguments, target)
    proposal.update(status=status, decided_at=time())
    from .home_ai import save_session
    save_session(db, session)
    return _outcome(proposal)
