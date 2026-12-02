"""Business operations available to the homepage assistant."""

from uuid import UUID

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .db import find, get, objects
from .dependencies import require
from .exam_status import project_views
from .school import group_grade_ids
from .home_ai_proposals import is_proposal, proposal_operations, stage_proposal


class Arguments(BaseModel):
    model_config = ConfigDict(extra='forbid', str_strip_whitespace=True)


class ExamSearch(Arguments):
    query: str = Field(default='', max_length=100)
    limit: int = Field(default=20, ge=1, le=50, strict=True)
    offset: int = Field(default=0, ge=0, le=5000, strict=True)


class ExamRef(Arguments):
    project_id: UUID


class CardRef(Arguments):
    group_id: UUID


class ReviewFilter(Arguments):
    project_id: UUID | None = None
    limit: int = Field(default=25, ge=1, le=50, strict=True)
    offset: int = Field(default=0, ge=0, le=5000, strict=True)


def _select(row, keys):
    return {key: row[key] for key in keys if key in row}


def _page(rows, args):
    return {'items': rows[args.offset:args.offset + args.limit], 'total': len(rows)}


def _exam_list(db, session, current, args):
    teaching = session['portal'] == 'teaching'
    if teaching:
        from .review import review_projects
        projects = review_projects(current)
    else:
        projects = project_views(db, objects(db, 'projects'))
    projects = [project for project in projects if args.query.casefold() in project['name'].casefold()]
    return _page([
        {**_select(project, ('id', 'name', 'category', 'exam_status', 'subjects', 'question_count')),
         'link': f"#/marking/projects/{project['id']}" if teaching else f"#/exams/{project['id']}"}
        for project in projects
    ], args)


def _exam_overview(db, _session, _current, args):
    project = require(db, str(args.project_id), 'projects')
    subjects = find(db, 'subjects', project_id=project['id'])
    cards = [card for subject in subjects for card in find(db, 'groups', subject_id=subject['id'])]
    project, = project_views(db, [project], subjects, cards)
    grades = {grade['id']: grade['name'] for grade in objects(db, 'grades')}
    return {
        'project': _select(project, ('id', 'name', 'category', 'exam_status')),
        'subjects': [_select(subject, ('id', 'name')) for subject in subjects],
        'units': [
            {**_select(card, ('id', 'name', 'subject_id', 'frozen')), 'published': bool(card.get('template_id')),
             'grades': [grades[identifier] for identifier in group_grade_ids(card) if identifier in grades]}
            for card in cards
        ],
        'link': f"#/exams/{project['id']}",
    }


def _scan_progress(db, _session, current, args):
    from .workflow import overview
    group = require(db, str(args.group_id), 'groups')
    subject = require(db, group.get('subject_id'), 'subjects')
    project = require(db, subject.get('project_id'), 'projects')
    state = overview(db, group, current)
    return {
        'unit': _select(group, ('id', 'name')),
        'scan': state['scan'],
        **_select(state, ('open_batches', 'open_exceptions', 'scan_closed')),
        'link': f"#/exams/{project['id']}/subjects/{subject['id']}/groups/{group['id']}/scans",
    }


def _review_progress(db, _session, current, args):
    from .allocation import PreparationRequired, check_prepared
    from .review import personal_task_summary
    project_id = str(args.project_id) if args.project_id else None
    pending = set()

    def inspect_progress(db, template, question, assignment):
        try:
            check_prepared(db, template, question, assignment)
        except PreparationRequired:
            pending.add((template['id'], question['id']))

    rows = personal_task_summary(db, current, project_id, inspect_progress)
    for row in rows:
        row.pop('user_id', None)
        if (row['template_id'], row['question_id']) in pending:
            row['allocation_pending'] = True
    return _page(rows, args)


def _review_tasks(db, _session, current, args):
    from .merged_questions import label
    tasks = [task for task in find(db, 'tasks', user_id=current['id'])
             if task.get('status') in ('claimed', 'completed')]
    templates = {identifier: get(db, identifier, 'templates') for identifier in {task.get('template_id') for task in tasks}}
    groups = {identifier: get(db, identifier, 'groups') for identifier in {template.get('group_id') for template in templates.values() if template}}
    subjects = {identifier: get(db, identifier, 'subjects') for identifier in {group.get('subject_id') for group in groups.values() if group}}
    allowed_project = str(args.project_id) if args.project_id else None
    rows = []
    for task in tasks:
        template = templates.get(task.get('template_id'))
        group = groups.get((template or {}).get('group_id'))
        subject = subjects.get((group or {}).get('subject_id'))
        project_id = (subject or {}).get('project_id')
        if not project_id or (allowed_project and allowed_project != project_id) or group.get('frozen'):
            continue
        question = next((item for item in template['questions'] if item['id'] == task.get('question_id')), None)
        if question:
            rows.append({
                'id': task['id'], 'status': task['status'], 'project_id': project_id,
                'subject': subject.get('name'), 'unit': group.get('name'), 'question': label(question),
                'link': f"#/marking/projects/{project_id}/review/{template['id']}/{question['id']}",
            })
    return _page(rows, args)


_EXAMS = ('按名称查找可见考试，返回考试编号和页面链接。', ExamSearch, _exam_list)
_QUERIES = {
    'management': {
        'list_exams': _EXAMS,
        'exam_overview': ('查看指定考试的科目、扫描单位、适用年级和收集状态。', ExamRef, _exam_overview),
        'scan_progress': ('按扫描单位查看入库、待扫描和异常数量。', CardRef, _scan_progress),
    },
    'teaching': {
        'list_exams': _EXAMS,
        'review_progress': ('查看本人的阅卷任务、待评进度和仲裁范围，可指定考试。', ReviewFilter, _review_progress),
        'list_review_tasks': ('查找本人已领取或已评分的作答编号，用于提交异常报告。', ReviewFilter, _review_tasks),
    },
}


def operations(portal):
    queries = [{'id': action, 'description': description, 'type': 'query', 'arguments': model.model_json_schema()}
               for action, (description, model, _) in _QUERIES[portal].items()]
    return queries + proposal_operations(portal)


def execute_action(db, session, current, action, arguments):
    if is_proposal(session['portal'], action):
        return stage_proposal(db, session, current, action, arguments)
    operation = _QUERIES[session['portal']].get(action)
    if operation is None:
        raise HTTPException(403, '此会话未开放该操作')
    _, model, handler = operation
    try:
        values = model.model_validate(arguments)
    except ValidationError as error:
        fields = sorted({item['loc'][0] for item in error.errors()
                         if item['loc'] and item['loc'][0] in model.model_fields})
        details = '请按操作目录检查参数' + ('：' + '、'.join(fields) if fields else '')
        raise HTTPException(422, details) from error
    return {'status': 'ok', 'data': handler(db, session, current, values)}
