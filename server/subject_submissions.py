"""Use confirmed submissions, not overlapping rosters, for subject-level conflicts."""
from .db import find


def submitted_students(db, group, student_ids, *, include_current=False):
    """A subject belongs to one project. Ignore presentation and permission filters."""
    if not student_ids:
        return set()
    # A legacy standalone card has no siblings, even if another card also lacks a subject.
    group_ids = [
        g['id'] for g in find(db, 'groups', subject_id=group['subject_id'])
        if include_current or g['id'] != group['id']
    ] if group.get('subject_id') else ([group['id']] if include_current else [])
    if not group_ids:
        return set()
    # Absent sheets and records retained after file cleanup still count. There is
    # no submission for an unscanned student, even on a published roster.
    rows = db.execute(
        """SELECT DISTINCT json_extract(body,'$.student_id')
           FROM objects WHERE kind='submissions' AND deleted=0
             AND json_extract(body,'$.group_id')=ANY(?)
             AND json_extract(body,'$.student_id')=ANY(?)""",
        (group_ids, list(student_ids)),
    )
    return {row[0] for row in rows}
