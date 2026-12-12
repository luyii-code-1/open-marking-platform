"""Subject equivalence for result access. Exam subjects and scores stay distinct."""

TECHNOLOGY_DIRECTIONS = ('信息技术', '通用技术')
TECHNOLOGY_SUBJECTS = frozenset(('技术', *TECHNOLOGY_DIRECTIONS))


def covers_subject(granted, subject: str) -> bool:
    return bool(subject) and (
        subject in granted or
        (subject in TECHNOLOGY_SUBJECTS and not TECHNOLOGY_SUBJECTS.isdisjoint(granted))
    )


def matches_teaching_class(cls, subject: str) -> bool:
    return cls.get('class_type') != 'teaching' or covers_subject((cls.get('subject'),), subject)


def subject_labels(subjects, fallback=(), *, title=False):
    """Collapse the technology group while keeping the teacher's stated direction."""
    directions = [s for s in TECHNOLOGY_DIRECTIONS if s in subjects]
    if not directions:
        directions = [s for s in TECHNOLOGY_DIRECTIONS if s in fallback]
    technology = '技术'
    if directions:
        if title:
            technology = '、'.join(s.removesuffix('技术') for s in directions)
        else:
            technology = '技术（' + '、'.join(directions) + '方向）'
    return list(dict.fromkeys(technology if s in TECHNOLOGY_SUBJECTS else s for s in subjects))
