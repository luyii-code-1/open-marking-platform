"""Shared result filters, applied only after the caller resolves visibility."""
from dataclasses import dataclass
from fastapi import HTTPException

STATUS_NAMES={'completed':'已完成','pending':'待结分','absent':'缺考','unscanned':'未扫描','duplicate_subject':'同科答卷重复'}


def summary_school(row, project_schools=()):
    """A legacy school list may be the entire joint examination, not membership."""
    schools = set(row.get('school_tags') or project_schools)
    return next(iter(schools)) if len(schools) == 1 else None


def unique_answer_rows(rows):
    """Drop copies projected into several classes, keeping distinct submissions."""
    unique = {}
    for index, row in enumerate(rows):
        if row.get('submission_id'):
            key = ('submission', row['submission_id'])
        elif row.get('student_id'):
            key = ('student', row['student_id'])
        else:
            key = ('row', index)
        unique.setdefault(key, row)
    return list(unique.values())


def has_answer(row):
    return row.get('status') in ('completed', 'pending')


def selected(value):
    return frozenset(item.strip() for item in value.split(',') if item.strip())


@dataclass(frozen=True)
class ResultFilters:
    class_ids:frozenset[str]=frozenset()
    student_ids:frozenset[str]=frozenset()
    statuses:frozenset[str]=frozenset()
    q:str=''
    group_ids:frozenset[str]=frozenset()
    school_tags:frozenset[str]=frozenset()

    def matches(self,row,project_schools=()):
        if self.class_ids and row.get('class_id') not in self.class_ids:
            return False
        if self.student_ids and row.get('student_id') not in self.student_ids:
            return False
        if self.statuses and row.get('status') not in self.statuses:
            return False
        if self.school_tags and summary_school(row, project_schools) not in self.school_tags:
            return False
        if self.q:
            haystacks = [
                row.get('name', ''),
                row.get('candidate_number', ''),
                row.get('scanned_candidate_number', ''),
                *(row.get('extra_candidate_numbers') or []),
            ]
            if not any(self.q in str(val).casefold() for val in haystacks if val is not None):
                return False
        return True


def result_filter_query(class_ids:str='',student_ids:str='',statuses:str='',q:str='',group_ids:str='',school_tags:str=''):
    states=selected(statuses)
    if states-set(STATUS_NAMES):raise HTTPException(422,'成绩状态筛选无效')
    return ResultFilters(selected(class_ids),selected(student_ids),states,q.strip().casefold(),selected(group_ids),selected(school_tags))


def question_export_scope(db, current, group_id, class_ids):
    from .dependencies import require
    from .review import result_class_scope
    if not group_id:
        raise HTTPException(422,'请在题卡成绩中导出小题分')
    group=require(db,group_id,'groups')
    if current['role'] not in ('admin','manager'):
        if len(class_ids)!=1:
            raise HTTPException(422,'请选择一个班级导出小题分')
        allowed=result_class_scope(db,group,current)
        if allowed is not None and not class_ids.issubset(allowed):
            raise HTTPException(403,'无权导出该班级的小题分')
    return group


def filter_rows(rows,filters=None,room_tag_id=None,project_schools=()):
    from .room_tags import includes
    filters=filters or ResultFilters()
    from .class_memberships import class_rows
    rows=class_rows(rows,filters.class_ids)
    return [row for row in rows if filters.matches(row,project_schools) and includes(row,room_tag_id)]


def filter_options(rows, project_schools=()):
    classes={};students={};states=set();schools=set()
    for row in rows:
        cid=row.get('class_id')
        row_schools = [school] if (school := summary_school(row, project_schools)) else []
        schools.update(row_schools)
        if cid:
            classes[cid]={'id':cid,'name':row.get('class_name',cid),'class_name':row.get('class_name',cid),'grade':row.get('grade'),'grade_name':row.get('grade'),'grade_id':row.get('grade_id'),'tags':row.get('class_tags',[]),'schools':row_schools}
        sid=row.get('student_id')
        if sid:
            students[sid]={'id':sid,'name':row.get('name',sid),'class_id':cid,'candidate_number':row.get('candidate_number',''),'extra_candidate_numbers':list(row.get('extra_candidate_numbers') or [])}
        if row.get('status') in STATUS_NAMES:states.add(row['status'])
    return {'classes':sorted(classes.values(),key=lambda row:(str(row.get('grade') or ''),row['name'])),
            'students':sorted(students.values(),key=lambda row:(classes.get(row['class_id'],{}).get('name',''),row['candidate_number'])),
            'statuses':[{'id':status,'name':name} for status,name in STATUS_NAMES.items() if status in states],
            'schools':[{'id':s,'name':s} for s in sorted(schools)]}
