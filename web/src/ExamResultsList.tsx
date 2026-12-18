import { bjtFormatter } from './beijingTime'
import { useMemo, useState } from 'react'
import { Card, Empty, Input, Progress, Select, Space, Tag } from 'antd'
import { ErrorNotice } from './ErrorNotice'
import { ExamName } from './ExamName'
import { ExamScoreOverview } from './ExamScoreOverview'
import { ListActionButton } from './ListActions'
import { examPath, examResultsPath, resultViewPath, examStatuses, examStatusMeta } from './examNavigation'
import { useResource, type Row } from './api'
import type { FilterField } from './recordFilters'

const statusField: FilterField<Row> = {
  key: 'exam_status',
  label: '考试状态',
  options: Object.entries(examStatuses).map(([value, status]) => ({ value, label: status.label })),
  values: row => [row.exam_status],
}
const examDate = bjtFormatter({ dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' })

export function ExamResultsList({ projectId, groupId, admin }: { projectId?: string; groupId?: string; admin: boolean }) {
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
            <Progress percent={exam.cards ? Math.round(exam.published * 100 / exam.cards) : 0} format={() => `${exam.published} / ${exam.cards}`} />
            <p>题卡成绩发布 · {exam.created_at ? examDate.format(new Date(exam.created_at * 1000)) : '—'}</p>
            <ListActionButton href={examResultsPath(exam.id)}>查看成绩 →</ListActionButton>
          </Card>)}
        </div>
        {!projects.loading && !exams.some(exam => (!status || exam.exam_status === status) && (!search.trim() || [exam.name, ...(exam.school_tags || [])].join(' ').toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))) && !projects.error && <Empty description={search || status ? '没有匹配的考试，请调整搜索或筛选条件' : '暂无可查看的考试'} />}
      </>}
      {projectId && (
        <div>
          <Space wrap style={{ marginBottom: 12 }}>
            <ListActionButton href={examResultsPath()}>返回考试列表</ListActionButton>
            {project && <ListActionButton href={resultViewPath('details', project.id)}>成绩明细与导出</ListActionButton>}
            {admin && project && <ListActionButton href={examPath({ projectId: project.id })}>打开考试项目</ListActionButton>}
          </Space>
          {project ? (
            <ExamScoreOverview key={project.id} projectId={project.id} initialGroupId={groupId} onFocusGroup={id => { window.location.hash = examResultsPath(project.id, id) }}
              onOpenCard={admin ? () => { window.location.hash = examPath({ projectId: project.id, section: 'summary' }) } : undefined} />
          ) : projects.loaded && !projects.error && <Empty description="暂无此考试的可见成绩" />}
        </div>
      )}
    </>
  )
}
