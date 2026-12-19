import { bjtFormatter } from './beijingTime'
import { useMemo, useState } from 'react'
import { Card, Empty, Input, Select, Space, Tag } from 'antd'
import { ErrorNotice } from './ErrorNotice'
import { ExamName } from './ExamName'
import { Gradebook } from './Gradebook'
import { UnpublishedResultsNotice } from './UnpublishedResultsNotice'
import { SingleSubjectOverview } from './SingleSubjectOverview'
import { cardName, ExamScoreOverview } from './ExamScoreOverview'
import { ListActionButton } from './ListActions'
import { examResultsPath, resultViewPath, examStatuses, examStatusMeta } from './examNavigation'
import { useResource, type Row } from './api'
import type { FilterField } from './recordFilters'

const statusField: FilterField<Row> = {
  key: 'exam_status',
  label: '考试状态',
  options: Object.entries(examStatuses).map(([value, status]) => ({ value, label: status.label })),
  values: row => [row.exam_status],
}
const examDate = bjtFormatter({ dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' })

export function ExamResultsList({ projectId, groupId, classId, averages, teacher, combined }: { projectId?: string; combined?: boolean; groupId?: string; classId?: string; averages?: boolean; teacher?: boolean }) {
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState('')
  const projects = useResource<Row[]>('/analysis/exams', [])
  const exams = useMemo(() => [...projects.data].sort((a, b) =>
    examStatusMeta(a.exam_status).order - examStatusMeta(b.exam_status).order || (b.created_at || 0) - (a.created_at || 0)
  ), [projects.data])
  const listedExams = status === 'archived' ? exams : exams.filter(exam => exam.exam_status !== 'archived')
  const project = exams.find(exam => exam.id === projectId)
  return (
    <>
      <ErrorNotice error={projects.error} retry={projects.reload} />
      {!projectId && <>
        <div className="results-list-toolbar"><Input.Search aria-label="搜索考试" placeholder="搜索考试名称或学校" allowClear value={search} onChange={event => setSearch(event.target.value)} /><Select aria-label="考试状态" placeholder="全部状态" allowClear value={status || undefined} onChange={value => setStatus(value || '')} options={statusField.options} /><ListActionButton onClick={projects.reload} loading={projects.loading}>刷新</ListActionButton></div>
        {projects.loading && !projects.loaded && <Card loading aria-label="正在加载考试" />}
        <div className="results-exam-grid" aria-busy={projects.loading}>
          {listedExams.filter(exam => (!status || exam.exam_status === status) && (!search.trim() || [exam.name, ...(exam.school_tags || [])].join(' ').toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))).map(exam => <Card key={exam.id} className="results-exam-card">
            <Tag color={examStatusMeta(exam.exam_status).color}>{examStatusMeta(exam.exam_status).label}</Tag>
            <h2><a href={examResultsPath(exam.id)}><ExamName name={exam.name} id={exam.id} /></a></h2>
            <p>{(exam.school_tags || []).join(' · ') || '考试成绩'}</p>
            <p>已发布 {exam.published}/{exam.cards} · {exam.created_at ? examDate.format(new Date(exam.created_at * 1000)) : '—'}</p>
            <ListActionButton href={examResultsPath(exam.id)}>查看成绩 →</ListActionButton>
          </Card>)}
        </div>
        {!projects.loading && !listedExams.some(exam => (!status || exam.exam_status === status) && (!search.trim() || [exam.name, ...(exam.school_tags || [])].join(' ').toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))) && !projects.error && <Empty description={search || status ? '没有匹配的考试，请调整搜索或筛选条件' : '暂无可查看的考试'} />}
      </>}
      {projectId && (
        <div>
          <Space wrap style={{ marginBottom: 12 }}>
            <ListActionButton href={examResultsPath(!teacher && groupId ? projectId : undefined)}>{!teacher && groupId ? '返回考试总览' : '返回考试列表'}</ListActionButton>
            {project && !teacher && !groupId && <ListActionButton href={resultViewPath('details', project.id)}>查看全科成绩</ListActionButton>}
            {project && <strong>{project.name}</strong>}
            {project && <ListActionButton href={combined ? examResultsPath(project.id) : resultViewPath('combined', project.id, classId)}>
              {combined ? '查看单科成绩' : '查看总成绩'}
            </ListActionButton>}
          </Space>
          {project && combined ? (
            <section aria-label="总成绩">
              <div className="subject-results-heading"><h2>总成绩</h2></div>
              <TeacherClassGradebook teacher={teacher} projectId={project.id} classId={classId} />
            </section>
          ) : project ? (
            <ExamScoreOverview key={project.id} projectId={project.id} detailsFirst={teacher} initialGroupId={groupId} onFocusGroup={id => { window.location.hash = examResultsPath(project.id, id) }}
              renderCard={(card, cards) => (
                <section>
                  {teacher && averages && <UnpublishedResultsNotice key={card.group_id} incomplete={card.published === false} />}
                  <div className="subject-results-heading">
                    {teacher && cards.length > 1 ? (
                      <label className="subject-results-picker">
                        <span>科目</span>
                        <select value={card.group_id} onChange={event => {
                          window.location.hash = examResultsPath(project.id, event.target.value, averages)
                        }}>
                          {cards.map(option => (
                            <option key={option.group_id} value={option.group_id}>
                              {cards.some(other => other.group_id !== option.group_id && other.subject_name === option.subject_name)
                                ? cardName(option) : option.subject_name}
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : <h2>{cardName(card)}</h2>}
                    <ListActionButton href={examResultsPath(project.id, card.group_id, !averages, classId)}>
                      {averages ? '查看成绩明细' : '查看班均分'}
                    </ListActionButton>
                  </div>
                  {averages ? <SingleSubjectOverview key={card.group_id} groupId={card.group_id} title="班均分与统计" />
                    : teacher ? <TeacherClassGradebook teacher key={card.group_id} projectId={project.id} card={card} classId={classId} />
                      : <Gradebook key={card.group_id} projectId={project.id} subjectId={card.subject_id} groupId={card.group_id} compact />}
                </section>
              )} />
          ) : projects.loaded && !projects.error && <Empty description="暂无此考试的可见成绩" />}
        </div>
      )}
    </>
  )
}

function TeacherClassGradebook({ projectId, card, classId, teacher }: { projectId: string; card?: Row; classId?: string; teacher?: boolean }) {
  const classPath = (id?: string) => card
    ? examResultsPath(projectId, card.group_id, false, id)
    : resultViewPath('combined', projectId, id)
  const options = useResource<{ classes: Row[] }>(
    '/analysis/filter-options?' + new URLSearchParams(card ? { group_id: card.group_id } : { project_id: projectId }),
    { classes: [] },
  )
  if (options.error) return <ErrorNotice error={options.error} retry={options.reload} />
  if (!options.loaded) return <Card loading aria-label="正在加载可见班级" />
  const classes = [...options.data.classes].sort((a, b) =>
    String(a.name).localeCompare(String(b.name), 'zh-CN', { numeric: true }) ||
    String(a.grade || '').localeCompare(String(b.grade || ''), 'zh-CN', { numeric: true }),
  )
  if (!classes.length) return <Empty description="此范围暂无可查看的班级成绩" />
  const selected = classes.find(cls => cls.id === classId)
  if (!selected) {
    return <TeacherClassPicker classes={classes} classPath={classPath}
      unavailable={!!classId} />
  }
  return <>
    <div className="subject-results-heading">
      <label className="subject-results-picker">
        <span>班级</span>
        <select value={selected.id} onChange={event => {
          window.location.hash = classPath(event.target.value || undefined)
        }}>
          <option value="">查看班级列表</option>
          {classes.map(cls => (
            <option key={cls.id} value={cls.id}>{[cls.grade, cls.name].filter(Boolean).join(' · ')}</option>
          ))}
        </select>
      </label>
    </div>
    <Gradebook projectId={projectId} subjectId={card?.subject_id} groupId={card?.group_id} classId={selected.id} combined={!card} compact teacher={teacher} />
  </>
}

function TeacherClassPicker({ classes, classPath, unavailable }: {
  classes: Row[]
  classPath: (id: string) => string
  unavailable: boolean
}) {
  const [search, setSearch] = useState('')
  const term = search.trim().toLocaleLowerCase()
  const grades = new Map<string, Row[]>()
  for (const cls of classes) {
    const grade = cls.grade || '其他班级'
    const schools: string[] = cls.schools || []
    const label = [cls.name, grade, ...schools].join(' ').toLocaleLowerCase()
    if (term && !label.includes(term)) continue
    const entries = grades.get(grade)
    if (entries) entries.push(cls)
    else grades.set(grade, [cls])
  }

  return <section className="teacher-class-panel" aria-labelledby="teacher-class-heading">
    <div className="teacher-class-panel-heading">
      <div>
        <h2 id="teacher-class-heading">选择班级</h2>
        <p>可查看 {classes.length} 个班级</p>
      </div>
      {classes.length >= 8 && (
        <Input type="search" aria-label="搜索班级" placeholder="搜索班级、年级或学校" allowClear
          value={search} onChange={event => setSearch(event.target.value)} />
      )}
    </div>
    {unavailable && <p className="teacher-class-notice" role="status">请选择当前可查看的班级</p>}
    {[...grades].map(([grade, entries]) => (
      <section key={grade} className="teacher-class-group" aria-label={grade}>
        <h3>{grade}</h3>
        <ul className="teacher-class-grid">
          {entries.map(cls => (
            <li key={cls.id}>
              <a href={classPath(cls.id)} className="teacher-class-link">
                <span>
                  <strong>{cls.name}</strong>
                  {!!cls.schools?.length && <small>{cls.schools.join(' · ')}</small>}
                </span>
                <span className="teacher-class-arrow" aria-hidden="true" />
              </a>
            </li>
          ))}
        </ul>
      </section>
    ))}
    {!grades.size && <Empty description="没有匹配的班级" />}
  </section>
}
