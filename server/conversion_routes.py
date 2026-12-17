from copy import deepcopy
from uuid import uuid4
from fastapi import APIRouter,Body,Depends,HTTPException,File,Form,UploadFile
from .lifecycle import RESULTS_REVIEW_GUIDE
from .db import connect,objects,put
from .dependencies import system_admin,admin,require,operation_note
from .review import results_for
from .conversion import validate_conversion,apply,import_table

router=APIRouter(prefix='/api/v1')


def validate_existing(db,group,config,current):
    try:apply(results_for(db,group['id'],current,convert_scores=False),config)
    except ValueError as error:raise HTTPException(422,f"{group['name']}：{error}")


@router.post('/score-conversions/import-preview')
def preview_table(file:UploadFile=File(),name:str=Form('外部对照表'),precision:int=Form(2),current=Depends(system_admin)):
    if not 1<=len(name.strip())<=100:raise HTTPException(422,'请填写100字以内方案名称')
    try:config=import_table(file.file.read(2*1024*1024+1),name.strip(),precision)
    except ValueError as error:raise HTTPException(422,str(error))
    rows=[{'raw':raw,'converted':target} for raw,target in config['table'].items()]
    rows.sort(key=lambda r:float(r['raw']))
    return {'config':config,'row_count':len(rows),'sample':rows[:20]}


@router.put('/score-conversions/{identifier}')
def edit_conversion(identifier:str,body:dict,current=Depends(system_admin)):
    reason=operation_note(body)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        old=require(db,identifier,'score-conversions')
        if body.get('base_revision')!=old.get('revision',1):raise HTTPException(409,'方案已变化，请重新载入再编辑')
        from .conversion_bindings import resolve
        groups=[g for g in objects(db,'groups') if resolve(db,g).get('conversion_id')==identifier]
        if any(g.get('frozen') for g in groups):raise HTTPException(409,'请将赋分方案另存为副本。' + RESULTS_REVIEW_GUIDE + '复核开启后可绑定副本。')
        value={k:deepcopy(v) for k,v in body.items() if k in ('name','mode','table','segments','precision','boundary','rounding','step','table_match','table_bounds','table_floor','table_ceiling','project_id')}
        if not isinstance(value.get('name'),str) or not 1<=len(value['name'].strip())<=100:raise HTTPException(422,'请填写100字以内方案名称')
        try:validate_conversion(value)
        except ValueError as error:raise HTTPException(422,str(error))
        for group in groups:validate_existing(db,group,value,current)
        value.setdefault('project_id',old.get('project_id'))
        for field in ('subject_id', 'subject_name', 'table_bounds', 'table_floor', 'table_ceiling'):
            if field in old:value.setdefault(field,old[field])
        value.update(id=identifier,revision=old.get('revision',1)+1,change_reason=reason.strip())
        saved=put(db,'score-conversions',value,current['id'])
        for group in groups:
            group['conversion_revision']=saved['revision'];put(db,'groups',group,current['id'])
        return saved


def _collect_conversion_references(db, identifier: str) -> list[dict]:
    from .conversion_bindings import resolve

    projects = objects(db, 'projects')
    subjects = objects(db, 'subjects')
    groups = objects(db, 'groups')
    grades = {g['id']: g for g in objects(db, 'grades')}
    projects_by_id = {p['id']: p for p in projects}
    subjects_by_id = {s['id']: s for s in subjects}

    refs: list[dict] = []

    for project in projects:
        if project.get('conversion_id') == identifier and project.get('conversion_mode') != 'none':
            refs.append({
                'kind': 'project',
                'scope': '考试项目',
                'binding_kind': 'direct',
                'target_kind': 'project',
                'target_section': 'conversions',
                'project_id': project['id'],
                'project_name': project.get('name', ''),
                'label': project.get('name') or project['id'],
                'reason': '项目默认赋分',
            })

    for subject in subjects:
        project = projects_by_id.get(subject.get('project_id')) or {}
        project_name = project.get('name', '')
        subject_name = subject.get('name') or subject['id']
        if subject.get('conversion_id') == identifier and subject.get('conversion_mode') != 'none':
            refs.append({
                'kind': 'subject',
                'scope': '科目',
                'binding_kind': 'direct',
                'target_kind': 'subject',
                'target_section': 'conversions',
                'project_id': project.get('id'),
                'project_name': project_name,
                'subject_id': subject['id'],
                'subject_name': subject_name,
                'label': ' / '.join(part for part in (project_name, subject_name) if part),
                'reason': '科目默认赋分',
            })
        for grade_id, cid in (subject.get('grade_conversions') or {}).items():
            if cid != identifier:
                continue
            grade_name = (grades.get(grade_id) or {}).get('name') or grade_id
            refs.append({
                'kind': 'grade',
                'scope': '年级',
                'binding_kind': 'direct',
                'target_kind': 'grade',
                'target_section': 'conversions',
                'project_id': project.get('id'),
                'project_name': project_name,
                'subject_id': subject['id'],
                'subject_name': subject_name,
                'grade_id': grade_id,
                'grade_name': grade_name,
                'label': ' / '.join(part for part in (project_name, subject_name, grade_name) if part),
                'reason': '科目年级赋分设置',
            })

    source_kind_map = {'题卡': 'group', '年级': 'grade', '科目': 'subject', '考试项目': 'project'}
    for group in groups:
        subject = subjects_by_id.get(group.get('subject_id')) or {}
        project = projects_by_id.get(subject.get('project_id')) or {}
        project_name = project.get('name', '')
        subject_name = subject.get('name', '')
        grade_name = (grades.get(group.get('grade_id')) or {}).get('name') or ''
        card_name = (
            f"{subject_name}题卡"
            if (group.get('is_default') or group.get('name') == 'Default')
            else (group.get('name') or group['id'])
        )
        direct = group.get('conversion_id') == identifier and group.get('conversion_mode') != 'none'
        frozen_legacy = bool(group.get('frozen')) and group.get('conversion_id') == identifier
        snapshot = group.get('conversion_snapshot')
        snapshot_match = isinstance(snapshot, dict) and snapshot.get('id') == identifier
        resolved = resolve(db, group)
        inherited_match = (not group.get('frozen')) and resolved.get('conversion_id') == identifier and not direct
        if not (frozen_legacy or direct or snapshot_match or inherited_match):
            continue
        if group.get('frozen'):
            binding_kind = 'frozen'
            target_kind = 'group'
            target_section = 'results'
            reason = '已发布题卡锁定（含发布快照），需先在成绩页发起复核后再解绑'
        elif direct:
            binding_kind = 'direct'
            target_kind = 'group'
            target_section = 'conversions'
            reason = '题卡直接绑定'
        elif inherited_match:
            source = resolved.get('conversion_source') or '上级'
            binding_kind = 'inherited'
            target_kind = source_kind_map.get(source, 'project')
            target_section = 'conversions'
            reason = f'继承自{source}赋分（点击直达生效上级解绑）'
        else:
            binding_kind = 'snapshot'
            target_kind = 'group'
            target_section = 'results'
            reason = '复核中保留的历史发布快照（重新发布后自动更新）'
        refs.append({
            'kind': 'group',
            'scope': '题卡',
            'binding_kind': binding_kind,
            'target_kind': target_kind,
            'target_section': target_section,
            'project_id': project.get('id'),
            'project_name': project_name,
            'subject_id': subject.get('id'),
            'subject_name': subject_name,
            'grade_id': group.get('grade_id'),
            'grade_name': grade_name,
            'group_id': group['id'],
            'group_name': card_name,
            'frozen': bool(group.get('frozen')),
            'label': ' / '.join(part for part in (project_name, subject_name, grade_name, card_name) if part),
            'reason': reason,
        })

    return refs


@router.get('/score-conversions/{identifier}/references')
def conversion_references(identifier: str, current=Depends(system_admin)):
    with connect() as db:
        scheme = require(db, identifier, 'score-conversions')
        refs = _collect_conversion_references(db, identifier)
        return {
            'id': scheme['id'],
            'name': scheme.get('name', ''),
            'revision': scheme.get('revision', 1),
            'in_use': len(refs) > 0,
            'deletable': len(refs) == 0,
            'references': refs,
        }


@router.delete('/score-conversions/{identifier}')
def delete_conversion(
    identifier: str,
    base_revision: int | None = None,
    body: dict | None = Body(default=None),
    current=Depends(system_admin),
):
    expected_revision = base_revision if base_revision is not None else (body or {}).get('base_revision')
    if isinstance(expected_revision, bool) or not isinstance(expected_revision, int):
        raise HTTPException(422, '删除赋分方案需提供当前版本号')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        old = require(db, identifier, 'score-conversions')
        actual_revision = old.get('revision', 1)
        if expected_revision != actual_revision:
            raise HTTPException(409, '赋分方案版本已变化，请刷新后再确认删除')
        refs = _collect_conversion_references(db, identifier)
        if refs:
            preview = '；'.join(ref['label'] for ref in refs[:3])
            more = f' 等共 {len(refs)} 处' if len(refs) > 3 else ''
            raise HTTPException(409, f'赋分方案正在被使用（{preview}{more}），请先解除绑定后再删除')
        db.execute(
            "INSERT INTO audit(id,actor,action,object_id,body) SELECT ?,?,'delete',id,body FROM objects WHERE id=?",
            (str(uuid4()), current['id'], identifier),
        )
        db.execute('UPDATE objects SET deleted=1 WHERE id=?', (identifier,))
        return {'status': 'deleted', 'id': identifier}
