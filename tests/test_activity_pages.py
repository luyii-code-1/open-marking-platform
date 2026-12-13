from uuid import uuid4

from server import db
from server.observability.activity_pages import page_titles


def test_resolve_page_context_and_missing_references(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'ROOT', tmp_path)
    db.initialize()
    qid = str(uuid4())
    with db.connect() as conn:
        project = db.put(conn, 'projects', {'name': '期中考试'})['id']
        subject = db.put(conn, 'subjects', {'name': '数学', 'project_id': project})['id']
        grade = db.put(conn, 'grades', {'name': '高二'})['id']
        cls = db.put(conn, 'classes', {'name': '3 班', 'grade_id': grade})['id']
        group = db.put(conn, 'groups', {'name': 'A 卷', 'subject_id': subject, 'grade_id': grade})['id']
        template = db.put(conn, 'templates', {
            'name': 'A 卷', 'group_id': group,
            'questions': [{'id': qid, 'number': 18, 'parts': [{'number': 18}, {'number': 19}],
                           'answer': ['secret'], 'title': 'private'}],
        })['id']
        student = db.put(conn, 'students', {'name': 'private'})['id']

    review = {'view': 'marking/review', 'refs': {'template': template, 'question': qid}}
    lesson = {'view': 'lesson', 'refs': {'group': group, 'cls': cls}}
    assert page_titles([review, lesson, review]) == [
        '期中考试 / 数学 / 高二 / A 卷 / 第 18～19 题 / 在线阅卷',
        '期中考试 / 数学 / 高二 / 3 班 / A 卷 / 试卷讲评',
        '期中考试 / 数学 / 高二 / A 卷 / 第 18～19 题 / 在线阅卷',
    ]
    assert page_titles([
        {'view': 'settings/title', 'refs': {}},
        {'view': 'results/project', 'refs': {'project': student}},
        {'view': 'exams/template', 'refs': {'template': str(uuid4())}},
        {'view': 'missing/private', 'refs': {}},
    ]) == ['系统设置 · 网站标题', '考试成绩总览', '制版工作台', '其他页面']
    with db.connect() as conn:
        conn.execute('UPDATE objects SET deleted=1 WHERE id=?', (template,))
    assert page_titles([review]) == ['在线阅卷']
