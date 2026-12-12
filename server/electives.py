from fastapi import APIRouter, Depends, File, UploadFile, HTTPException
from typing import Literal
from pydantic import BaseModel
from .lifecycle import RESULTS_REVIEW_GUIDE
from .db import connect, objects, find, put, get
from .dependencies import admin, require, user
from .roster_import import read_rows, match_rows

router=APIRouter(prefix='/api/v1')


class Selection(BaseModel):
    grade_id: str
    subject: str
    student_ids: list[str]
    kind: Literal["required","elective"]="elective"


@router.get('/electives')
def list_electives(current=Depends(admin)):
    with connect() as db:
        return objects(db,'electives')


_LANGUAGE_HEADERS = ('外语', '语种', '外语语种')
_SUBJECT_HEADERS = frozenset((
    '语文', '数学', '英语', '日语', '物理', '化学', '生物', '政治', '历史', '地理',
    '技术', '通用技术', '信息技术', *_LANGUAGE_HEADERS,
))


def extract_elective_rows(data, filename, subject='', *, known_subjects=()):
    subject = (subject or '').strip()
    lower_name = (filename or '').lower()
    if lower_name.endswith('.xlsx') or lower_name.endswith('.csv'):
        import io
        from .student_import import read_file
        from .roster_import import HEADERS

        class _MemFile:
            def __init__(self, raw, name):
                self.file = io.BytesIO(raw)
                self.filename = name

        tables = read_file(_MemFile(data, filename))
        if subject and subject in tables:
            tables = {subject: tables[subject]}
        elif '应考名单' in tables:
            tables = {'应考名单': tables['应考名单']}

        # Decide the format before collecting any rows. A missing subject column
        # in a matrix must never turn that worksheet into an all-students list.
        subject_headers = _SUBJECT_HEADERS.union(known_subjects, (subject,))
        sheets = []
        matrix = False
        missing = []
        for title, (headers, records) in tables.items():
            mapped = [HEADERS.get(str(h).strip()) for h in headers]
            if 'candidate_number' not in mapped:
                continue
            if mapped.count('candidate_number') != 1 or mapped.count('name') > 1:
                raise HTTPException(422, f'工作表「{title}」的考号或姓名列重复，请核对表头')
            c_idx = mapped.index('candidate_number')
            n_idx = mapped.index('name') if 'name' in mapped else None
            subj_idx = headers.index(subject) if subject and subject in headers else None
            languages = [i for i, h in enumerate(headers) if h in _LANGUAGE_HEADERS]
            lang_idx = languages[0] if subject in ('日语', '英语') and languages else None
            if subject and not subject_headers.isdisjoint(headers):
                matrix = True
            if ((subj_idx is not None and headers.count(subject) > 1)
                    or (subj_idx is None and lang_idx is not None and len(languages) > 1)):
                raise HTTPException(422, f'工作表「{title}」的选科列重复，请核对表头')
            if subj_idx is None and lang_idx is None:
                missing.append(title)
            sheets.append((records, c_idx, n_idx, subj_idx, lang_idx))
        if not sheets:
            raise HTTPException(422, '请在应考名单或选科工作表中填写考号列')
        if matrix and missing:
            target = f'「{subject}」列' + ('或外语列' if subject in ('日语', '英语') else '')
            raise HTTPException(422, f'选科工作表「{"」、「".join(missing)}」缺少{target}，请补齐后导入，或单独上传应考名单')
        extracted = []
        for records, c_idx, n_idx, subj_idx, lang_idx in sheets:
            for line, row in records:
                if subj_idx is not None:
                    marker = (row[subj_idx] if subj_idx < len(row) else '').strip()
                    if marker not in ('选', '1', '是', '√', 'Y', 'y', 'true', 'True', subject):
                        continue
                elif lang_idx is not None:
                    lang = (row[lang_idx] if lang_idx < len(row) else '').strip()
                    is_jp = lang in ('日', '日语')
                    if (subject == '日语' and not is_jp) or (subject == '英语' and is_jp):
                        continue
                extracted.append({
                    'row': line,
                    'candidate_number': row[c_idx] if c_idx < len(row) else '',
                    'name': row[n_idx] if n_idx is not None and n_idx < len(row) else '',
                })
        return extracted
    return read_rows(data, filename)


@router.post('/electives/match')
def match(grade_id:str,subject:str='',file:UploadFile=File(),current=Depends(admin)):
    data=file.file.read(8*1024*1024+1)
    if len(data)>8*1024*1024: raise HTTPException(413,'文件超过8 MB')
    with connect() as db:
        require(db,grade_id,'grades')
        subjects = {tag['name'] for tag in objects(db, 'subject-tags') if tag.get('name')}
        rows = extract_elective_rows(data, file.filename, subject, known_subjects=subjects)
        report=match_rows(db,{'grade_id':grade_id},rows)
        issues=report['errors']+report['warnings']
        if issues: raise HTTPException(422,'；'.join(f"第{r['row']}行：{r['reason']}" for r in issues[:10]))
        return [s['id'] for s in report['students']]


def members(db, grade, ids):
    classes={c['id'] for c in objects(db,'classes') if c.get('grade_id')==grade}
    return [s for s in objects(db,'students') if s['id'] in ids and s['class_id'] in classes]


@router.put('/electives')
def store(body:Selection,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        require(db,body.grade_id,'grades')
        subject=body.subject.strip()
        if not subject: raise HTTPException(422,'请填写科目')
        subject_tag(db,subject,current['id'])
        ids=set(body.student_ids)
        if len(members(db,body.grade_id,ids))!=len(ids): raise HTTPException(422,'请选择该年级的学生')
        old=find(db,'electives',grade_id=body.grade_id,subject=subject)
        item=old[0] if old else {'grade_id':body.grade_id,'subject':subject}
        return put(db,'electives',{**item,'kind_of_subject':body.kind,'student_ids':sorted(ids) if body.kind=='elective' else []},current['id'])


def clean_elective_subjects(raw):
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise HTTPException(422, '选课标签列表无效')
    subjects = []
    for item in raw:
        if not isinstance(item, str):
            raise HTTPException(422, '选课标签名称无效')
        text = item.strip()
        if not text:
            continue
        if len(text) > 100:
            raise HTTPException(422, '科目名称不能超过 100 字')
        if text not in subjects:
            subjects.append(text)
    if len(subjects) > 30:
        raise HTTPException(422, '单个学生最多设置 30 个选课标签')
    return subjects


def sync_student_electives(db, student_id: str, target_grade_id: str | None, subjects, actor: str, previous_grade_id: str | None = None):
    """Synchronize a single student's elective memberships in the electives table."""
    if previous_grade_id and previous_grade_id != target_grade_id:
        for el in find(db, 'electives', grade_id=previous_grade_id):
            if el.get('kind_of_subject') == 'required':
                continue
            cur_ids = list(el.get('student_ids') or [])
            if student_id in cur_ids:
                put(db, 'electives', {**el, 'student_ids': sorted(i for i in cur_ids if i != student_id)}, actor)

    if subjects is None:
        return
    if not target_grade_id:
        raise HTTPException(422, '学生所属班级未关联年级，无法设置选课标签')
    require(db, target_grade_id, 'grades')

    desired = clean_elective_subjects(subjects)
    desired_set = set(desired)
    grade_electives = find(db, 'electives', grade_id=target_grade_id)
    by_subject = {}
    for el in grade_electives:
        subj_name = str(el.get('subject') or '').strip()
        if subj_name:
            by_subject[subj_name] = el

    for subj_name, el in by_subject.items():
        if el.get('kind_of_subject') == 'required':
            continue
        cur_ids = set(el.get('student_ids') or [])
        should_include = subj_name in desired_set
        if should_include and student_id not in cur_ids:
            cur_ids.add(student_id)
            put(db, 'electives', {**el, 'student_ids': sorted(cur_ids)}, actor)
        elif not should_include and student_id in cur_ids:
            cur_ids.discard(student_id)
            put(db, 'electives', {**el, 'student_ids': sorted(cur_ids)}, actor)

    for subj_name in desired:
        if subj_name in by_subject:
            continue
        subject_tag(db, subj_name, actor)
        put(
            db,
            'electives',
            {
                'grade_id': target_grade_id,
                'subject': subj_name,
                'kind_of_subject': 'elective',
                'student_ids': [student_id],
            },
            actor,
        )


@router.post('/groups/{identifier}/roster/elective')
def use_elective(identifier:str,current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        group=require(db,identifier,'groups')
        if group.get('frozen'):raise HTTPException(409,RESULTS_REVIEW_GUIDE)
        entry=card_catalog(db,group)
        if not entry:raise HTTPException(422,'该科目没有设置年级应考范围')
        from .db import get
        old=get(db,group.get('roster_id'),'rosters') or {}
        supplemental=set(old.get('supplemental_ids',[])) if old.get('source')=='elective' else set()
        ids=set(entry['student_ids']) if entry.get('kind_of_subject','elective')=='elective' else {s['id'] for s in objects(db,'students')}
        students=members(db,group['grade_id'],ids)
        included={s['id'] for s in students}
        students.extend(s for s in objects(db,'students') if s['id'] in supplemental and s['id'] not in included)
        return save_members(db,group,students,'elective',supplemental,current['id'])


def card_catalog(db,group):
    subject=require(db,group['subject_id'],'subjects')
    linked=subject.get('catalog_by_grade',{}).get(group.get('grade_id'))
    if linked:return require(db,linked,'electives')
    tag=get(db,subject.get('subject_tag_id'),'subject-tags') or subject
    matches=find(db,'electives',grade_id=group.get('grade_id'),subject=tag['name'].strip())
    return matches[0] if matches else None


def save_members(db,group,students,source,supplemental,actor):
    ids=[s['id'] for s in students]
    roster={'group_id':group['id'],'source':source,'class_ids':[],'students':students,'student_ids':ids,'supplemental_ids':sorted(set(ids)&supplemental)}
    if group.get('roster_id'):roster['id']=group['roster_id']
    saved=put(db,'rosters',roster,actor)
    put(db,'groups',{**group,'roster_mode':'selected','roster_id':saved['id'],'expected_students':len(ids)},actor)
    return {'count':len(ids)}


def initialize_roster(db,group,actor):
    entry=card_catalog(db,group)
    if not entry:return
    ids=set(entry['student_ids']) if entry.get('kind_of_subject','elective')=='elective' else {s['id'] for s in objects(db,'students')}
    save_members(db,group,members(db,group['grade_id'],ids),'elective',set(),actor)


@router.post('/groups/{identifier}/roster/add-students')
def supplement(identifier:str,body:dict,current=Depends(admin)):
    from .school import group_students, student_view
    from .db import get
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        group=require(db,identifier,'groups')
        if group.get('frozen'):raise HTTPException(409,RESULTS_REVIEW_GUIDE)
        ids=body.get('student_ids')
        if not isinstance(ids,list) or not ids or any(not isinstance(i,str) for i in ids):raise HTTPException(422,'请选择学生')
        all_students={s['id']:s for s in objects(db,'students')}
        added=[student_view(db,all_students[sid]) for sid in dict.fromkeys(ids) if sid in all_students]
        if len(added)!=len(set(ids)):raise HTTPException(422,'包含不存在的学生')
        old=get(db,group.get('roster_id'),'rosters') or {}
        students={s['id']:s for s in group_students(db,group) or []}
        new_ids=set(ids)-students.keys()
        if not new_ids:return {'count':len(students),'added':0}
        from .school import group_grade_ids
        grades=set(group_grade_ids(group))
        if grades and any(s['id'] in new_ids and s.get('grade_id') not in grades for s in added):
            raise HTTPException(422,'补加的学生超出题卡所选年级')
        extra=set(old.get('supplemental_ids',[]))|new_ids
        students.update({s['id']:s for s in added})
        return {**save_members(db,group,list(students.values()),old.get('source','manual'),extra,current['id']),'added':len(new_ids)}


class SubjectTag(BaseModel):
    name: str


def subject_tag(db, name, actor=None):
    name = name.strip()
    if not name:
        raise HTTPException(422, '请填写科目名称')
    existing = find(db, 'subject-tags', name=name)
    return existing[0] if existing else put(db, 'subject-tags', {'name': name}, actor)


@router.get('/subject-tags')
def list_tags(current=Depends(user)):
    with connect() as db:
        return sorted(objects(db, 'subject-tags'), key=lambda tag: tag['name'])


@router.post('/subject-tags')
def add_tag(body: SubjectTag, current=Depends(admin)):
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        return subject_tag(db, body.name, current['id'])


@router.put('/subject-tags/{identifier}')
def rename_subject_tag(identifier:str,body:SubjectTag,current=Depends(admin)):
    name=body.name.strip()
    if not 1<=len(name)<=100:raise HTTPException(422,'科目名称需1至100字')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE');tag=require(db,identifier,'subject-tags')
        if any(t['id']!=identifier and t['name']==name for t in objects(db,'subject-tags')):raise HTTPException(409,'已有同名科目')
        old=tag['name']
        if old!=name:
            for entry in find(db,'electives',subject=old):put(db,'electives',{**entry,'subject':name},current['id'])
            for subject in find(db,'subjects',name=old):
                if not subject.get('subject_tag_id'):put(db,'subjects',{**subject,'subject_tag_id':identifier},current['id'])
            for cls in objects(db,'classes'):
                teaching=cls.get('teaching',{});changed=False
                for relation in teaching.values():
                    if old in relation.get('subjects',[]):relation['subjects']=[name if s==old else s for s in relation['subjects']];changed=True
                if changed:put(db,'classes',cls,current['id'])
        return put(db,'subject-tags',{**tag,'name':name},current['id'])


def create_exam_subjects(db, project, ids, actor):
    if not isinstance(ids, list) or any(not isinstance(i, str) for i in ids):
        raise HTTPException(422, '科目选择无效')
    seen = set()
    for identifier in ids:
        tag = get(db, identifier, 'subject-tags')
        if not tag:
            legacy = require(db, identifier, 'electives')
            tag = subject_tag(db, legacy['subject'], actor)
        if tag['id'] not in seen:
            put(db, 'subjects', {'project_id': project['id'], 'name': tag['name'],
                'subject_tag_id': tag['id'], 'group_mode': 'custom'}, actor)
            seen.add(tag['id'])


@router.post('/subject-tags/import')
def import_tags(file:UploadFile=File(),current=Depends(admin)):
    from .roster_import import table_rows
    data=file.file.read(8*1024*1024+1)
    if len(data)>8*1024*1024: raise HTTPException(413,'文件超过8 MB')
    rows=table_rows(data,file.filename)
    if len(rows)<2 or rows[0][1].count('科目')!=1:
        raise HTTPException(422,'表格需要“科目”列和至少一行科目名称')
    column=rows[0][1].index('科目')
    with connect() as db:
        db.execute('BEGIN IMMEDIATE')
        existing={tag['name'] for tag in objects(db,'subject-tags')}
        created=0
        for number,row in rows[1:]:
            if column>=len(row) or not row[column]:
                raise HTTPException(422,f'第{number}行缺少科目名称')
            if row[column] not in existing:
                subject_tag(db,row[column],current['id'])
                existing.add(row[column])
                created+=1
        return {'created':created}
