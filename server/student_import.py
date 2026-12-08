"""Bulk import global student identities from school spreadsheets."""
import csv
import io
import json
import re
import zipfile
from collections import defaultdict
from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from openpyxl import load_workbook
from .db import connect, objects, put
from .candidate_numbers import all_numbers, by_number, clean_extra_numbers
from .dependencies import admin

router = APIRouter(prefix='/api/v1/student-import')
LIMIT = 20000


def cell_text(cell):
    value = cell.value
    if value is None:
        return ''
    if cell.data_type == 'f':
        return '=' + str(value).lstrip('=')
    if isinstance(value, (int, float)) and not isinstance(value, bool) and value == int(value):
        digits = str(int(value))
        if re.fullmatch(r'0{1,32}', cell.number_format or ''):
            return digits.zfill(len(cell.number_format))
        return digits
    return str(value).strip()


def read_file(file):
    data = file.file.read(8 * 1024 * 1024 + 1)
    if len(data) > 8 * 1024 * 1024:
        raise HTTPException(413, '文件超过 8 MB')
    tables = {}
    total = 0

    def collect(title, rows):
        nonlocal total
        headers = None
        records = []
        for line, row in enumerate(rows, 1):
            if line > LIMIT + 100 or len(row) > 128:
                raise HTTPException(422, '表格超出支持范围')
            if not any(row):
                continue
            if headers is None:
                headers = row
                continue
            total += 1
            if total > LIMIT:
                raise HTTPException(422, '每批最多导入两万行')
            records.append((line, row))
        if headers and records:
            tables[title] = headers, records

    try:
        if file.filename.lower().endswith('.csv'):
            try:
                source = data.decode('utf-8-sig')
            except UnicodeDecodeError:
                source = data.decode('gb18030')
            collect('CSV', ([v.strip() for v in row] for row in csv.reader(io.StringIO(source))))
        elif file.filename.lower().endswith('.xlsx'):
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                if sum(item.file_size for item in archive.infolist()) > 40 * 1024 * 1024:
                    raise HTTPException(413, '工作簿展开后超过 40 MB')
            book = load_workbook(io.BytesIO(data), read_only=True, keep_links=False)
            try:
                for sheet in book:
                    if sheet.sheet_state == 'visible':
                        if (sheet.max_column or 0) > 128:
                            raise HTTPException(422, '工作表最多支持 128 列')
                        collect(sheet.title, ([cell_text(c) for c in row] for row in sheet.rows))
            finally:
                book.close()
        else:
            raise HTTPException(422, '请选择 Excel (.xlsx) 或 CSV 文件')
    except HTTPException:
        raise
    except Exception as error:
        raise HTTPException(422, '文件无法解析，请检查表格格式') from error
    if not tables:
        raise HTTPException(422, '未找到含表头和学生记录的工作表')
    return tables


@router.post('/inspect')
def inspect(file: UploadFile = File(), current=Depends(admin)):
    return {'sheets': [{'name': name, 'columns': [v for v in headers if v], 'rows': len(rows)}
                       for name, (headers, rows) in read_file(file).items()]}


def _ensure_school_tag(db, name: str, actor: str) -> str:
    clean = str(name or '').strip()
    if not clean:
        return ''
    if len(clean) > 30:
        raise HTTPException(422, '学校标签名称不能超过 30 字')
    existing = next((t for t in objects(db, 'tags') if t.get('name') == clean), None)
    if existing:
        if existing.get('category') != 'school':
            existing['category'] = 'school'
            put(db, 'tags', existing, actor)
    else:
        put(db, 'tags', {
            'name': clean,
            'category': 'school',
            'color': 'geekblue',
            'description': '多校联考学校标签',
            'student_ids': [],
        }, actor)
    return clean


def plan(db, tables, settings, commit, actor):
    from .school import school_tag_names
    grades = {g['name']: g for g in objects(db, 'grades') if not g.get('archived')}
    fixed_grade = next((g for g in grades.values() if g['id'] == settings.get('grade_id')), None)
    all_students = objects(db, 'students')
    existing = by_number(all_students)
    classes = defaultdict(list)
    def class_key(name):
        cleaned = re.sub(r'^(?:高[一二三]|初[一二三]|[一二三四五六七八九十]+年级)\s*', '', str(name).strip())
        number = re.fullmatch(r'[（(]?0*(\d+)[）)]?(?:班)?', cleaned)
        return str(int(number[1])) + '班' if number else str(name).strip()
    for cls in objects(db, 'classes'):
        classes[(cls.get('grade_id'), class_key(cls['name']))].append(cls)
    school_names = school_tag_names(db)
    students_by_class_name = defaultdict(list)
    for s in all_students:
        students_by_class_name[(s.get('class_id'), s.get('name'))].append(s)

    policy = settings.get('conflicts', 'block')
    selected = settings.get('sheets')
    mapping = settings.get('mapping', {})
    fixed_school = str(settings.get('school_tag') or '').strip()
    merge_same_name = bool(settings.get('merge_same_name_in_class', False))
    if len(fixed_school) > 30:
        raise HTTPException(422, '学校标签名称不能超过 30 字')
    if policy not in ('block', 'skip', 'update') or not isinstance(selected, list) or not selected or any(n not in tables for n in selected) or not isinstance(mapping, dict):
        raise HTTPException(422, '请检查工作表和导入选项')
    report = dict(new=0, updated=0, skipped=0, duplicates=0, classes=0, errors=[], conflicts=[], sample=[])
    seen, actions, new_classes = {}, [], {}
    pending_by_id = {}
    class_schools_to_add = defaultdict(set)
    schools_to_ensure = set()
    if fixed_school:
        schools_to_ensure.add(fixed_school)

    for sheet in dict.fromkeys(selected):
        headers, rows = tables[sheet]
        required_fields = ['name', 'candidate_number']
        if not settings.get('class_name'):
            required_fields.append('class_name')
        if not fixed_grade:
            required_fields.append('grade')
        optional_fields = [f for f in ('extra_candidate_numbers', 'school') if mapping.get(f)]
        mapped_fields = required_fields + optional_fields
        if any(not mapping.get(f) or headers.count(mapping[f]) != 1 for f in required_fields) or any(headers.count(mapping[f]) != 1 for f in optional_fields) or len({mapping[f] for f in mapped_fields}) != len(mapped_fields):
            report['errors'].append(f'{sheet}：请为各字段选择唯一对应列')
            continue
        indices = {f: headers.index(mapping[f]) for f in mapped_fields}
        for line, row in rows:
            values = {f: row[i] if i < len(row) else '' for f, i in indices.items()}
            name, candidate = values['name'], values['candidate_number']
            cls_name = settings.get('class_name') or values.get('class_name')
            grade = fixed_grade or grades.get(values.get('grade'))
            row_school = str(values.get('school') or fixed_school or '').strip()
            source = f'{sheet} 第 {line} 行'
            if not grade or not name or not cls_name or not re.fullmatch('[0-9]+', candidate) or name.startswith('=') or cls_name.startswith('=') or len(row_school) > 30 or row_school.startswith('='):
                report['errors'].append(source + '：请检查姓名、班级、已有年级、数字准考证号与学校名称')
                continue
            try:
                extras = clean_extra_numbers(values.get('extra_candidate_numbers'), primary=candidate)
            except HTTPException as exc:
                report['errors'].append(f'{source}：{exc.detail}')
                continue
            if row_school:
                schools_to_ensure.add(row_school)

            key = grade['id'], class_key(cls_name)
            identity = candidate, name, key
            row_numbers = [candidate, *extras]
            conflict_in_file = False
            for num in row_numbers:
                if num in seen and seen[num] != identity:
                    report['errors'].append(source + f'：文件内准考证号 {num} 对应不同学生资料')
                    conflict_in_file = True
                    break
            if conflict_in_file:
                continue
            if candidate in seen and all(num in seen for num in row_numbers):
                report['duplicates'] += 1
                continue
            for num in row_numbers:
                seen[num] = identity

            matches = classes[key]
            if len(matches) > 1:
                report['errors'].append(source + '：同年级有多个同名班级')
                continue
            cls = matches[0] if matches else None

            matched_owners = {}
            multi_owner_err = False
            for num in row_numbers:
                if num in existing:
                    owner = existing[num]
                    if owner is None:
                        report['errors'].append(source + f'：准考证号 {num} 对应多个学生，请先核对学生资料')
                        multi_owner_err = True
                        break
                    matched_owners[owner['id']] = owner
            if multi_owner_err:
                continue
            if len(matched_owners) > 1:
                report['errors'].append(source + '：主考号与附加准考证号分别对应了不同的已有学生')
                continue
            old = next(iter(matched_owners.values()), None)

            merged_by_name = False
            if old is None and merge_same_name and cls is not None:
                same_name_candidates = students_by_class_name.get((cls['id'], name), [])
                if row_school:
                    same_name_candidates = [
                        s for s in same_name_candidates
                        if (row_school in (cls.get('tags') or []) or row_school in (s.get('tags') or []))
                        or not (set(cls.get('tags') or []) & school_names) and not (set(s.get('tags') or []) & school_names)
                    ]
                if len(same_name_candidates) > 1:
                    report['errors'].append(source + f'：同班级存在多名「{name}」，无法自动追加准考证号')
                    continue
                if len(same_name_candidates) == 1:
                    old = same_name_candidates[0]
                    merged_by_name = True

            sample = dict(
                name=name,
                candidate_number=candidate,
                extra_candidate_numbers='、'.join(extras),
                grade=grade['name'],
                class_name=cls['name'] if cls else key[1],
                school=row_school,
            )
            if len(report['sample']) < 10:
                report['sample'].append(sample)

            if old:
                queued_idx = pending_by_id.get(old['id'])
                effective_old = actions[queued_idx][0] if queued_idx is not None else old
                effective_extras = actions[queued_idx][4] if queued_idx is not None else list(old.get('extra_candidate_numbers') or [])
                effective_primary = actions[queued_idx][3] if queued_idx is not None else old['candidate_number']
                queued_school = actions[queued_idx][5] if queued_idx is not None else ''
                if merged_by_name:
                    old_all = all_numbers({**old, 'candidate_number': effective_primary, 'extra_candidate_numbers': effective_extras})
                    added = [n for n in row_numbers if n not in old_all]
                    old_school_tags = (set(cls.get('tags') or []) | set(old.get('tags') or [])) & school_names if cls else set()
                    need_school_update = bool(row_school and row_school not in old_school_tags and row_school != queued_school)
                    if not added and not need_school_update:
                        report['skipped'] += 1
                        continue
                    merged_extras = clean_extra_numbers([*effective_extras, *row_numbers], primary=effective_primary)
                    if queued_idx is not None:
                        prev = actions[queued_idx]
                        actions[queued_idx] = (prev[0], prev[1], prev[2], prev[3], merged_extras, prev[5] or row_school, prev[6])
                    else:
                        report['updated'] += 1
                        pending_by_id[old['id']] = len(actions)
                        actions.append((old, key, name, effective_primary, merged_extras, row_school, True))
                    continue

                old_extras = effective_extras
                merged_extras = clean_extra_numbers([*old_extras, *extras, candidate], primary=effective_primary) if policy == 'update' else extras
                old_cls = next((c for c_list in classes.values() for c in c_list if c['id'] == old.get('class_id')), None)
                old_schools = ((set(old_cls.get('tags') or []) if old_cls else set()) | set(old.get('tags') or [])) & school_names
                cur_all = all_numbers({**old, 'candidate_number': effective_primary, 'extra_candidate_numbers': old_extras})
                if cls and old['class_id'] == cls['id'] and old['name'] == name and set(row_numbers).issubset(set(cur_all)) and (not row_school or row_school in old_schools or row_school == queued_school):
                    report['skipped'] += 1
                    continue
                if cls and old['class_id'] == cls['id'] and old['name'] == name and (not set(row_numbers).issubset(set(cur_all)) or (row_school and row_school not in old_schools and row_school != queued_school)):
                    # Same student with additional candidate numbers or school tag; update directly.
                    next_extras = clean_extra_numbers([*old_extras, *row_numbers], primary=effective_primary)
                    if queued_idx is not None:
                        prev = actions[queued_idx]
                        actions[queued_idx] = (prev[0], prev[1], prev[2], prev[3], next_extras, prev[5] or row_school, prev[6])
                    else:
                        report['updated'] += 1
                        pending_by_id[old['id']] = len(actions)
                        actions.append((old, key, name, effective_primary, next_extras, row_school, True))
                    continue
                report['conflicts'].append(source + '：' + candidate + ' 已有不同姓名或班级')
                if policy != 'update':
                    report['skipped'] += 1
                    continue
                if not cls:
                    new_classes[key] = grade
                if row_school:
                    class_schools_to_add[key].add(row_school)
                merged_update_extras = clean_extra_numbers([*old_extras, effective_primary, *extras, candidate], primary=candidate)
                if queued_idx is not None:
                    prev = actions[queued_idx]
                    actions[queued_idx] = (prev[0], key, name, candidate, clean_extra_numbers([*prev[4], *merged_update_extras, prev[3]], primary=candidate), row_school or prev[5], False)
                else:
                    pending_by_id[old['id']] = len(actions)
                    actions.append((old, key, name, candidate, merged_update_extras, row_school, False))
                    report['updated'] += 1
                continue

            if not cls:
                new_classes[key] = grade
            if row_school:
                class_schools_to_add[key].add(row_school)
            report['new'] += 1
            actions.append((None, key, name, candidate, extras, row_school, False))

    report['classes'] = len(new_classes)
    report['can_import'] = not report['errors'] and not (policy == 'block' and report['conflicts'])
    if commit:
        if not report['can_import']:
            raise HTTPException(409, '名单存在错误或冲突，请重新预览')
        for sname in sorted(schools_to_ensure):
            _ensure_school_tag(db, sname, actor)
        for key, grade in new_classes.items():
            cls_schools = sorted(class_schools_to_add.get(key, set()))
            cls_tags = [cls_schools[0]] if len(cls_schools) == 1 else []
            classes[key] = [put(db, 'classes', {'name': key[1], 'grade_id': grade['id'], 'grade': grade['name'], 'tags': cls_tags, 'teacher_ids': []}, actor)]
        for key, sset in class_schools_to_add.items():
            if len(sset) == 1 and key in classes and classes[key]:
                cls = classes[key][0]
                sname = next(iter(sset))
                existing_cls_schools = [t for t in (cls.get('tags') or []) if t in school_names or t in schools_to_ensure]
                if not existing_cls_schools and sname not in (cls.get('tags') or []):
                    cls['tags'] = [*(cls.get('tags') or []), sname]
                    put(db, 'classes', cls, actor)
        classes_by_id = {c['id']: c for c_list in classes.values() for c in c_list}
        for old, key, name, candidate, extras, row_school, _ in actions:
            target_cls = classes[key][0]
            old_cls_obj = classes_by_id.get(old.get('class_id')) if old else None
            old_grade_id = old_cls_obj.get('grade_id') if old_cls_obj else None
            new_grade_id = target_cls.get('grade_id')
            student_tags = list((old or {}).get('tags') or [])
            if row_school and row_school not in (target_cls.get('tags') or []) and row_school not in student_tags:
                student_tags.append(row_school)
            saved_student = put(db, 'students', {
                **(old or {}),
                'name': name,
                'candidate_number': candidate,
                'extra_candidate_numbers': extras,
                'class_id': target_cls['id'],
                **({'tags': student_tags} if student_tags else {}),
            }, actor)
            if old and old_grade_id and old_grade_id != new_grade_id:
                from .electives import sync_student_electives
                sync_student_electives(db, saved_student['id'], new_grade_id, None, actor, previous_grade_id=old_grade_id)
    return report


@router.post('/{action}')
def import_file(action: str, file: UploadFile = File(), options: str = Form(), current=Depends(admin)):
    if action not in ('preview','commit'):
        raise HTTPException(404)
    try:
        settings=json.loads(options)
        if not isinstance(settings,dict):
            raise ValueError()
    except ValueError:
        raise HTTPException(422,'导入选项无效')
    tables = read_file(file)
    with connect() as db:
        db.execute('BEGIN IMMEDIATE' if action == 'commit' else 'BEGIN')
        return plan(db, tables, settings, action == 'commit', current['id'])
