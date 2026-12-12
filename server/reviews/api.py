from decimal import Decimal
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, Field, StringConstraints

from ..db import connect, get
from ..dependencies import require, grade_admin, system_admin
from . import operations, records


router = APIRouter(prefix='/api/v1/templates/{template_id}/review-records', tags=['review-records'])
GradeReader = Annotated[dict, Depends(grade_admin)]
Admin = Annotated[dict, Depends(system_admin)]


class Item(BaseModel):
    task_id: UUID
    score: Decimal | None = None
    history_id: UUID | None = None
    answer_slice_id: UUID | None = None


class Batch(BaseModel):
    action: Literal['change', 'regrade', 'restore', 'force', 'reset_round', 'reset_answer']
    reason: Annotated[str, StringConstraints(strip_whitespace=True, max_length=1000)] = ''
    items: list[Item] = Field(min_length=1, max_length=200)


class Apply(Batch):
    operation_id: UUID
    preview_token: str = Field(pattern=r'^[0-9a-f]{64}$')


@router.get('')
def list_records(template_id: UUID, response: Response, current: GradeReader, page: int = Query(1, ge=1, le=1_000_000),
                 limit: int = Query(50, ge=1, le=100), question_id: UUID | None = None,
                 reviewer_id: UUID | None = None, round: int | None = Query(None, ge=1, le=3),
                 q: str = Query('', max_length=100)):
    response.headers['Cache-Control'] = 'private, no-store'
    with connect() as db:
        db.execute('BEGIN')
        template = require(db, str(template_id), 'templates')
        group = require(db, template['group_id'], 'groups')
        return records.query(db, template, group, page=page, limit=limit, question_id=str(question_id) if question_id else None,
                             reviewer_id=str(reviewer_id) if reviewer_id else None, round_number=round, text=q.strip())


@router.get('/{task_id}/history')
def history(template_id: UUID, task_id: UUID, response: Response, current: GradeReader):
    response.headers['Cache-Control'] = 'private, no-store'
    with connect() as db:
        task = get(db, str(task_id), 'tasks')
        if not task or task['template_id'] != str(template_id):
            raise HTTPException(404, '评卷记录不存在')
        return {'items': records.score_history(db, str(task_id))}


@router.post('/preview')
def preview(template_id: UUID, body: Batch, response: Response, current: Admin):
    response.headers['Cache-Control'] = 'private, no-store'
    with connect() as db:
        db.execute('BEGIN')
        return operations.preview(db, str(template_id), current['id'], body)


@router.post('/apply')
def apply(template_id: UUID, body: Apply, response: Response, current: Admin):
    response.headers['Cache-Control'] = 'private, no-store'
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        return operations.apply(db, str(template_id), current['id'], body)
