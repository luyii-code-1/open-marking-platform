import { bjtFormatter } from './beijingTime'
import { useMemo, useState } from 'react'
import { Card, Empty, Input, Select, Space, Tag } from 'antd'
import { ErrorNotice } from './ErrorNotice'
import { ExamName } from './ExamName'
import { Gradebook } from './Gradebook'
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

export function ExamResultsList({ projectId, groupId, averages }: { projectId?: string; groupId?: string; averages?: boolean }) {
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState('')
  const projects = useResource<Row[]>('/analysis/exams', [])
  const exams = useMemo(() => [...projects.data].sort((a, b) =>
    examStatusMeta(a.exam_status).order - examStatusMeta(b.exam_status).order || (b.created_at || 0) - (a.created_at || 0)
  ), [projects.data])
  const project = exams.find(exam => exam.id === projectId)
  return (
    <>
      <ErrorNotice error={projects.error} retry={projects.reload} />
      {!projectId && <>
        <div className="results-list-toolbar"><Input.Search aria-label="搜索考试" placeholder="搜索考试名称或学校" allowClear value={search} onChange={event => setSearch(event.target.value)} /><Select aria-label="考试状态" placeholder="全部状态" allowClear value={status || undefined} onChange={value => setStatus(value || '')} options={statusField.options} /><ListActionButton onClick={projects.reload} loading={projects.loading}>刷新</ListActionButton></div>
        {projects.loading && !projects.loaded && <Card loading aria-label="正在加载考试" />}
        <div className="results-exam-grid" aria-busy={projects.loading}>
          {exams.filter(exam => (!status || exam.exam_status === status) && (!search.trim() || [exam.name, ...(exam.school_tags || [])].join(' ').toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))).map(exam => <Card key={exam.id} className="results-exam-card">
            <Tag color={examStatusMeta(exam.exam_status).color}>{examStatusMeta(exam.exam_status).label}</Tag>
            <h2><a href={examResultsPath(exam.id)}><ExamName name={exam.name} id={exam.id} /></a></h2>
            <p>{(exam.school_tags || []).join(' · ') || '考试成绩'}</p>
            <p>已发布 {exam.published}/{exam.cards} · {exam.created_at ? examDate.format(new Date(exam.created_at * 1000)) : '—'}</p>
            <ListActionButton href={examResultsPath(exam.id)}>查看成绩 →</ListActionButton>
          </Card>)}
        </div>
        {!projects.loading && !exams.some(exam => (!status || exam.exam_status === status) && (!search.trim() || [exam.name, ...(exam.school_tags || [])].join(' ').toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))) && !projects.error && <Empty description={search || status ? '没有匹配的考试，请调整搜索或筛选条件' : '暂无可查看的考试'} />}
      </>}
      {projectId && (
        <div>
          <Space wrap style={{ marginBottom: 12 }}>
            <ListActionButton href={examResultsPath(groupId ? projectId : undefined)}>{groupId ? '返回考试总览' : '返回考试列表'}</ListActionButton>
            {project && !groupId && <ListActionButton href={resultViewPath('details', project.id)}>查看全科成绩</ListActionButton>}
            {project && <strong>{project.name}</strong>}
          </Space>
          {project ? (
            <ExamScoreOverview key={project.id} projectId={project.id} initialGroupId={groupId} onFocusGroup={id => { window.location.hash = examResultsPath(project.id, id) }}
              renderCard={card => (
                <section>
                  <div className="subject-results-heading">
                    <h2>{cardName(card)}</h2>
                    <ListActionButton href={examResultsPath(project.id, card.group_id, !averages)}>
                      {averages ? '查看成绩明细' : '查看班均分'}
                    </ListActionButton>
                  </div>
                  {averages ? <SingleSubjectOverview key={card.group_id} groupId={card.group_id} title="班均分与统计" />
                    : <Gradebook key={card.group_id} projectId={project.id} subjectId={card.subject_id} groupId={card.group_id} compact />}
                </section>
              )} />
          ) : projects.loaded && !projects.error && <Empty description="暂无此考试的可见成绩" />}
        </div>
      )}
    </>
  )
}
