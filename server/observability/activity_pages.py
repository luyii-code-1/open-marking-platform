"""Resolve allowlisted Web activity into page labels visible to system administrators."""
from .. import db as database
from ..merged_questions import label as question_label


PAGES = {
    'dashboard': '工作概览',
    'account': '个人账号',
    'about': '关于',
    'assistant-oauth': '外部 AI 授权',
    'api-docs': 'API 文档',
    'exam-progress': '考试阅卷进度',
    'marking': '阅卷中心',
    'marking/project': '阅卷任务',
    'marking/review': '在线阅卷',
    'teacher-templates': '制卡中心',
    'teacher-templates/admin': '教师制卡审核',
    'teacher-templates/review': '教师制卡审核 · 题卡详情',
    'teacher-templates/edit': '制卡中心 · 题卡工作台',
    'teacher-templates/handoff': '制卡中心 · 切换桌面版',
    'lesson': '试卷讲评',
    'results': '成绩总览',
    'results/class': '班级成绩',
    'results/project': '考试成绩总览',
    'exams': '考试项目',
    'exams/subjects': '科目与题卡',
    'exams/summary': '成绩总览',
    'exams/archives': '项目文件管理',
    'exams/storage': '项目存储设置',
    'exams/overview': '题卡工作台',
    'exams/template': '制版工作台',
    'exams/answers': '答案设置',
    'exams/roster': '应考名单',
    'exams/scans': '扫描与补扫 · 扫描记录',
    'exams/correct': '扫描与补扫 · 纠正与补扫',
    'exams/sheets': '答题卡查询',
    'exams/marking': '阅卷分配',
    'exams/exceptions': '异常卷核查',
    'exams/objective': '客观题核查与重批',
    'exams/results': '单科成绩',
    'exams/conversions': '赋分方案',
    'exceptions': '异常卷核查',
    'exceptions/objective': '客观题核查与重批',
    'scanner': '扫描台',
    'scanner/logs': '扫描台 · 设备日志',
    'archives': '文件管理',
    'conversions': '赋分方案',
    'people/users': '人员与班级 · 教师账号',
    'people/grades': '人员与班级 · 年级',
    'people/classes': '人员与班级 · 班级',
    'people/students': '人员与班级 · 学生',
    'people/tags': '人员与班级 · 标签',
    'settings/login': '系统设置 · 登录页面',
    'settings/title': '系统设置 · 网站标题',
    'settings/domain': '系统设置 · 网站域名',
    'settings/feedback': '系统设置 · 意见反馈',
    'settings/messages': '系统设置 · 站内信',
    'settings/api': '系统设置 · API 接入',
    'settings/oauth': '系统设置 · OAuth 授权',
    'settings/devices': '系统设置 · 扫描设备',
    'settings/storage': '系统设置 · 存储连接',
    'settings/space': '系统设置 · 存储空间与日志',
    'settings/backups': '系统设置 · 数据库备份',
    'settings/audit': '系统设置 · 操作记录',
    'settings/logging': '系统设置 · 日志设置',
    'site-traffic/overview': '站点访问统计 · 访问概览',
    'site-traffic/traffic': '站点访问统计 · 访问统计',
    'site-traffic/accounts': '站点访问统计 · 账号统计',
    'site-traffic/review': '站点访问统计 · 阅卷统计',
    'site-traffic/events': '站点访问统计 · 访问日志',
    'site-traffic/performance': '站点访问统计 · 接口性能',
}


def _catalog(pages):
    # Load each object once, in at most four batches: template → group → subject → project.
    references = [page.get('refs') or {} for page in pages]
    pending = {value for refs in references for key, value in refs.items() if key != 'question' and value}
    if not pending:
        return {}
    questions = list({refs['question'] for refs in references if refs.get('question')})
    records, seen = {}, set()
    with database.connect() as db:
        for _ in range(4):
            if not pending:
                break
            seen.update(pending)
            # Project only display fields. Question content and answers stay in PostgreSQL.
            rows = db.execute("""
                WITH selected AS MATERIALIZED (
                    SELECT id, kind, body::jsonb AS doc FROM objects
                    WHERE deleted=0 AND id=ANY(?) AND kind IN
                        ('projects','subjects','grades','groups','classes','templates','teacher-templates')
                )
                SELECT id, kind, doc->>'name' AS name, doc->>'category' AS category,
                       doc->>'project_id' AS project, doc->>'subject_id' AS subject,
                       doc->>'grade_id' AS grade, doc->>'is_default' AS is_default,
                       COALESCE(doc->>'group_id', doc->>'target_group_id') AS card,
                       CASE WHEN kind='templates' AND jsonb_typeof(doc->'questions')='array' THEN (
                           SELECT jsonb_agg(jsonb_build_object('id', q->>'id', 'number', q->'number',
                               'numbers', jsonb_path_query_array(q, '$.parts[*].number')))
                           FROM jsonb_array_elements(doc->'questions') q WHERE q->>'id'=ANY(?)
                       ) END AS questions
                FROM selected
            """, (list(pending), questions))
            pending = set()
            for row in rows:
                records[row['kind'], row['id']] = dict(row)
                pending.update(row[key] for key in ('project', 'subject', 'grade', 'card') if row[key])
            pending -= seen
    return records


def _title(page, records):
    view = page.get('view')
    title = PAGES.get(view, '其他页面')
    refs = page.get('refs') or {}
    if not refs or view not in PAGES:
        return title
    kind = 'teacher-templates' if view.startswith('teacher-templates/') else 'templates'
    template = records.get((kind, refs.get('template')), {})
    group = records.get(('groups', template.get('card') or refs.get('group')), {})
    subject = records.get(('subjects', group.get('subject') or refs.get('subject')), {})
    project = records.get(('projects', subject.get('project') or refs.get('project')), {})
    cls = records.get(('classes', refs.get('cls')), {})
    grade = records.get(('grades', cls.get('grade') or refs.get('grade') or group.get('grade')), {})
    if project.get('category') == 'statistics':
        title = {'exams/summary': '统计总览', 'exams/results': '统计结果'}.get(view, title)
    names = [item.get('name') for item in (project, subject, grade, cls)]
    if group.get('is_default') != 'true' and group.get('name') != 'Default':
        names.append(group.get('name'))
    if template.get('name') not in (*names, 'Default'):
        names.append(template.get('name'))
    if view == 'marking/review':
        for q in template.get('questions') or []:
            if q['id'] != refs.get('question'):
                continue
            numbers = q['numbers'] or [q['number']]
            if all(type(n) is int for n in numbers):
                label = question_label({'number': q['number'], 'parts': [{'number': n} for n in q['numbers']]})
                names.append(f'第 {label} 题')
            break
    return ' / '.join([*(name for name in names if name), title])


def page_titles(pages: list[dict]) -> list[str]:
    records = _catalog(pages)
    return [_title(page, records) for page in pages]
