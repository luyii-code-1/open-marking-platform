"""Project-scoped labels with snapshots on scan batches and submissions."""
import csv
import io
import json
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from .db import connect, find, get, objects, put
from .dependencies import admin, scan_user, scan_admin, require, is_manager

router=APIRouter(prefix='/api/v1')


def project_for_group(db,group_id):
    group=require(db,group_id,'groups');subject=require(db,group['subject_id'],'subjects')
    return subject['project_id']


def format_tags(tags, lookup_tag, lookup_grade):
    result=[]
    for saved in tags:
        tag=lookup_tag(saved['id']) or saved
        if not tag.get('group_id'):
            result.append(saved);continue
        grade=lookup_grade(tag.get('grade_id')) or {}
        result.append({**tag,'grade_name':grade.get('name',''),'label':f"{grade.get('name','')}－{tag['name']}"})
    return result


def view(db,tags):
    return format_tags(tags,lambda identifier:get(db,identifier,'room-tags'),lambda identifier:get(db,identifier,'grades'))


def batch_tag_views(db,batches):
    def fetch(kind,ids):
        if not ids:
            return {}
        rows=db.execute('SELECT id,body FROM objects WHERE kind=? AND deleted=0 AND id=ANY(?)',(kind,list(ids)))
        return {identifier:json.loads(body) for identifier,body in rows}
    saved=[tag for batch in batches for tag in batch.get('room_tags',[])]
    tags=fetch('room-tags',{tag['id'] for tag in saved})
    effective=[tags.get(tag['id'],tag) for tag in saved]
    grades=fetch('grades',{tag['grade_id'] for tag in effective if tag.get('group_id') and tag.get('grade_id')})
    return {batch['id']:format_tags(batch.get('room_tags',[]),tags.get,grades.get) for batch in batches}


def progress(db,tag):
    submissions=[s for s in find(db,'submissions',group_id=tag['group_id']) if includes(s,tag['id'])] if tag.get('group_id') else []
    scanned_ids={s['student_id'] for s in submissions if s.get('status')!='absent' and s.get('pages')}
    scanned=len(scanned_ids)
    absent=len({s['student_id'] for s in submissions if s.get('status')=='absent'}-scanned_ids)
    batches={b['id'] for b in find(db,'scan-batches',group_id=tag['group_id']) if includes(b,tag['id'])} if tag.get('group_id') else set()
    pages=[p for p in objects(db,'pages') if p.get('batch_id') in batches and not p.get('excluded')]
    confirmed_pages={p for s in submissions for p in s.get('pages',[])}
    expected=tag.get('expected_students')
    return {'confirmed_sheets':sum(bool(s.get('pages')) for s in submissions),
            'scanned_students':scanned,'confirmed_absent':absent,'expected_students':expected,
            'remaining_students':max(0,expected-scanned-absent) if expected is not None else None,
            'over_expected':max(0,scanned+absent-expected) if expected is not None else 0,
            'pending_pages':sum(p['id'] not in confirmed_pages and not p.get('linked_submission_id') for p in pages),
            'exception_pages':sum(p.get('status') in ('error','exception','needs_review','quarantined') for p in pages)}


def snapshot(db,project_id,identifiers,group=None):
    if not isinstance(identifiers,list) or any(not isinstance(i,str) for i in identifiers) or len(set(identifiers))!=len(identifiers):raise HTTPException(422,'考场标签编号无效')
    if (get(db,project_id,'projects') or {}).get('category')=='statistics':return []
    if group and group.get('grade_id') and len(identifiers)>1:raise HTTPException(422,'每份答卷最多归属一个考场')
    result=[]
    for identifier in identifiers:
        tag=require(db,identifier,'room-tags')
        if tag['project_id']!=project_id or tag.get('archived'):raise HTTPException(422,'考场不属于当前考试或已停用')
        if tag.get('group_id') and (not group or tag['group_id']!=group['id'] or tag.get('grade_id')!=group.get('grade_id')):raise HTTPException(422,'考场与当前题卡组、年级不匹配')
        if group and group.get('grade_id') and not tag.get('group_id'):raise HTTPException(422,'请选择已归属当前题卡组的考场')
        result.append({k:tag[k] for k in ('id','name','group_id','grade_id','expected_students') if k in tag})
    return result


def includes(value,identifier):return not identifier or any(t['id']==identifier for t in value.get('room_tags',[]))


def from_pages(db,pages):
    labels={}
    for page_id in pages:
        page=require(db,page_id,'pages');batch=require(db,page['batch_id'],'scan-batches')
        labels.update((t['id'],t) for t in batch.get('room_tags',[]))
    return [labels[k] for k in sorted(labels)]


def exception_source(db,value):
    submission=get(db,value.get('submission_id'),'submissions')
    if not submission and value.get('task_id'):
        task=get(db,value['task_id'],'tasks') or {};submission=get(db,task.get('submission_id'),'submissions')
    if submission:return submission
    page=get(db,value.get('page_id'),'pages') or {}
    batch=get(db,value.get('batch_id',page.get('batch_id')),'scan-batches') or {}
    return batch


def exception_tags(db,value):return view(db,exception_source(db,value).get('room_tags',[]))


_ROOM_TAG_DOMAINS = (
    'room-tags', 'projects', 'groups', 'subjects', 'grades', 'scan-batches',
    'pages', 'submissions', 'exceptions', 'classes', 'students', 'rosters',
    'result-snapshots', 'tags', 'tag-meta', 'teacher-profiles', 'users',
)


@router.get('/room-tags')
def listing(project_id:str|None=None,group_id:str|None=None,grade_id:str|None=None,current=Depends(scan_user)):
    from .cache import cached_json
    role_key = f"role:{current['role']}" if (is_manager(current) or current['role']=='scanner') else f"user:{current['id']}"
    cache_key = f"{role_key}:{project_id or ''}:{group_id or ''}:{grade_id or ''}"

    def _compute():
        with connect() as db:
            values=find(db,'room-tags',project_id=project_id) if project_id else objects(db,'room-tags')
            statistics={p['id'] for p in find(db,'projects',category='statistics')}
            values=[v for v in values if v['project_id'] not in statistics]
            values=[v for v in values if (not group_id or v.get('group_id')==group_id) and (not grade_id or v.get('grade_id')==grade_id)]
            if not (is_manager(current) or current['role']=='scanner'):
                from .visibility import result_groups
                groups={g['id']:g for g in objects(db,'groups')};subjects={s['id']:s for s in objects(db,'subjects')}
                visible=result_groups(db,current['id'])
                projects={subjects.get(groups.get(g,{}).get('subject_id'),{}).get('project_id') for g in visible}
                values=[v for v in values if v.get('group_id') in visible or not v.get('group_id') and v['project_id'] in projects]
            return [{**view(db,[v])[0],**progress(db,v)} for v in values]

    return cached_json('room-tags-list-v1', cache_key, _ROOM_TAG_DOMAINS, 60, _compute)


def validate_room(db,project_id,body,old=None):
    if require(db,project_id,'projects').get('category')=='statistics':
        raise HTTPException(422,'请在考试项目设置考场')
    value={**(old or {}),**{k:v for k,v in body.items() if k in ('name','group_id','expected_students','archived')}}
    value['name']=str(value.get('name','')).strip();value.setdefault('archived',False)
    if not 1<=len(value['name'])<=60 or type(value['archived']) is not bool:raise HTTPException(422,'考场名称或状态无效')
    if value.get('group_id'):
        group=require(db,value['group_id'],'groups')
        if project_for_group(db,group['id'])!=project_id or not group.get('grade_id'):raise HTTPException(422,'请选择本考试已设置年级的题卡组')
        value['grade_id']=group['grade_id']
        if type(value.get('expected_students')) is not int or not 0<=value['expected_students']<=100000:raise HTTPException(422,'预期人数应为0至100000的整数')
        if old and old.get('group_id')!=value['group_id'] and any(includes(b,old['id']) for b in objects(db,'scan-batches')):raise HTTPException(409,'考场已有扫描记录，不能更换题卡组')
    if any(t['id']!=value.get('id') and t['name']==value['name'] and t.get('group_id')==value.get('group_id') for t in find(db,'room-tags',project_id=project_id)):raise HTTPException(409,'本题卡组已有同名考场')
    value['project_id']=project_id
    return value


@router.post('/projects/{identifier}/room-tags',status_code=201)
def create(identifier:str,body:dict,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE');require(db,identifier,'projects')
        return put(db,'room-tags',validate_room(db,identifier,body),current['id'])


@router.put('/room-tags/{identifier}')
def update(identifier:str,body:dict,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE');value=require(db,identifier,'room-tags')
        if value.get('group_id') and not body.get('group_id',value['group_id']):raise HTTPException(422,'考场必须保留所属题卡组')
        return put(db,'room-tags',validate_room(db,value['project_id'],body,value),current['id'])


def export_csv(headers,rows,filename):
    from .operations import csv_cell
    stream=io.StringIO(newline='');writer=csv.writer(stream);writer.writerow(headers)
    for row in rows:writer.writerow([csv_cell(c) for c in row])
    return Response('\ufeff'+stream.getvalue(),media_type='text/csv',headers={'Content-Disposition':f'attachment; filename="{filename}"','Cache-Control':'private, no-store'})


@router.get('/exports/scans')
def export_scans(project_id:str|None=None,room_tag_id:str|None=None,group_id:str|None=None,
                 statistics_grade_id:str|None=None,status:str|None=None,current=Depends(admin)):
    with connect() as db:
        batches=[b for b in objects(db,'scan-batches') if includes(b,room_tag_id)
                 and (not group_id or b['group_id']==group_id)
                 and (not project_id or project_for_group(db,b['group_id'])==project_id)
                 and (statistics_grade_id is None or b.get('statistics_grade_id')==statistics_grade_id)
                 and (not status or b.get('status')==status)]
        scoped_project=project_id or (project_for_group(db,group_id) if group_id else None)
        grade_names={g['id']:g['name'] for g in objects(db,'grades')}
        statistics_projects={p['id'] for p in find(db,'projects',category='statistics')}
        if scoped_project in statistics_projects:
            return export_csv(['批次编号','题卡组','年级','状态'],
                              [[b['id'],b['group_id'],grade_names.get(b.get('statistics_grade_id'),''),b.get('status','')]
                               for b in batches],'scan-batches.csv')
        statistics_groups=set()
        if not scoped_project:
            statistics_subjects={s['id'] for s in objects(db,'subjects') if s.get('project_id') in statistics_projects}
            statistics_groups={g['id'] for g in objects(db,'groups') if g.get('subject_id') in statistics_subjects}
        return export_csv(['批次编号','题卡组','年级','考场','考场备注','状态'],[
            [b['id'],b['group_id'],grade_names.get(b.get('statistics_grade_id' if b['group_id'] in statistics_groups else 'grade_id'),''),
             '、'.join(t.get('label',t['name']) for t in view(db,b.get('room_tags',[]))),b.get('room',''),b.get('status','')]
            for b in batches],'scan-batches.csv')


@router.get('/exports/exceptions')
def export_exceptions(group_id:str|None=None,room_tag_id:str|None=None,status:str|None=None,school_tag:str|None=None,
                      category:str|None=None,current=Depends(admin)):
    from .review import REPORT_CATEGORIES
    from .school import entity_school_tags, school_tag_names
    if category is not None and category not in (*REPORT_CATEGORIES,'unclassified'):
        raise HTTPException(422,'请选择异常类别')
    with connect() as db:
        school_names=school_tag_names(db)
        groups_map={g['id']:g for g in objects(db,'groups')}
        subjects_map={s['id']:s for s in objects(db,'subjects')}
        projects_map={p['id']:p for p in objects(db,'projects')}
        classes_map={c['id']:c for c in objects(db,'classes')}
        students_map={s['id']:s for s in objects(db,'students')}
        values=[]
        for v in objects(db,'exceptions'):
            if v.get('kind')=='excellent':continue
            if category and (v['kind']!='exception' or (v.get('category') or 'unclassified')!=category):continue
            source=exception_source(db,v)
            gid=v.get('group_id') or source.get('group_id')
            grp=groups_map.get(gid) or {}
            subj=subjects_map.get(grp.get('subject_id')) or {}
            proj=projects_map.get(subj.get('project_id')) or {}
            stu=students_map.get(source.get('student_id') or v.get('student_id')) or source.get('student_snapshot') or {}
            cls=classes_map.get(stu.get('class_id')) or {}
            entity_schools=list(dict.fromkeys([*entity_school_tags(cls.get('tags'),school_names),*entity_school_tags(stu.get('tags'),school_names)]))
            item_schools=entity_schools or list(proj.get('school_tags') or [])
            if school_tag and school_tag not in item_schools:continue
            values.append({**v,'room_tags':view(db,source.get('room_tags',[])),'group_id':gid})
        values=[v for v in values if includes(v,room_tag_id) and (not group_id or v.get('group_id')==group_id) and (not status or v['status']==status)]
        def category_label(value):
            return REPORT_CATEGORIES.get(value.get('category'),'未分类') if value['kind']=='exception' else ''
        if group_id and (get(db,project_for_group(db,group_id),'projects') or {}).get('category')=='statistics':
            return export_csv(['记录编号','类型','说明','状态','核查结论','异常类别'],
                              [[v['id'],v['kind'],v.get('reason',''),v['status'],v.get('resolution',''),category_label(v)] for v in values],'exceptions.csv')
        return export_csv(['记录编号','类型','考场标签','说明','状态','核查结论','异常类别'],[[v['id'],v['kind'],'、'.join(t.get('label',t['name']) for t in v['room_tags']),v.get('reason',''),v['status'],v.get('resolution',''),category_label(v)] for v in values],'exceptions.csv')

@router.post('/projects/{identifier}/room-tags/batch')
def create_batch(identifier:str,body:dict,current=Depends(admin)):
    names=body.get('names')
    if not isinstance(names,list) or not 1<=len(names)<=500 or not all(isinstance(n,str) and 1<=len(n.strip())<=60 for n in names):
        raise HTTPException(422,'每批可创建 1 至 500 个考场，每个名称限 60 字')
    if not body.get('group_id'):raise HTTPException(422,'请选择题卡')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        require(db,identifier,'projects')
        known={r['name'] for r in find(db,'room-tags',group_id=body['group_id'])}
        created=0
        skipped=[]
        for raw in names:
            name=raw.strip()
            if name in known:
                skipped.append(name)
                continue
            value=validate_room(db,identifier,{'name':name,'group_id':body['group_id'],'expected_students':body.get('expected_students')})
            put(db,'room-tags',value,current['id'])
            known.add(name)
            created+=1
        return {'created':created,'skipped':skipped}
