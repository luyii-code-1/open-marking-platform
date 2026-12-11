import { useMemo, useState } from 'react'
import { Card, Drawer, Empty, Progress, Space, Tag } from 'antd'
import { Table } from './DataTable'
import { ErrorNotice } from './ErrorNotice'
import { ExamName } from './ExamName'
import { ExamScoreOverview } from './ExamScoreOverview'
import { CardScoreManagement } from './CardScoreManagement'
import { ListActionButton } from './ListActions'
import { examPath, examResultsPath, examStatuses, examStatusMeta } from './examNavigation'
import { useResource, type Row } from './api'
import type { FilterField } from './recordFilters'

const statusField: FilterField<Row> = {
  key: 'exam_status',
  label: '考试状态',
  options: Object.entries(examStatuses).map(([value, status]) => ({ value, label: status.label })),
  values: row => [row.exam_status],
}
const examDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' })

export function ExamResultsList({ projectId, admin, manageScores }: { projectId?: string; admin: boolean; manageScores?: boolean }) {
  const projects = useResource<Row[]>('/analysis/exams', [])
  const exams = useMemo(() => [...projects.data].sort((a, b) =>
    examStatusMeta(a.exam_status).order - examStatusMeta(b.exam_status).order || (b.created_at || 0) - (a.created_at || 0)
  ), [projects.data])
  const schoolField: FilterField<Row> = {
    key: 'school_tags',
    label: '所属学校',
    options: [...new Set<string>(exams.flatMap(exam => exam.school_tags || []))].sort().map(value => ({ value, label: value })),
    values: row => row.school_tags || [],
  }
  const project = exams.find(exam => exam.id === projectId)
  const [scoreTarget, setScoreTarget] = useState<{ projectId: string; groupId: string }>()
  return (
    <>
      <ErrorNotice error={projects.error} retry={projects.reload} />
      <div hidden={!!projectId}>
        <Card title="考试列表" extra={<ListActionButton onClick={projects.reload} loading={projects.loading}>刷新</ListActionButton>}>
          <Table<Row>
            rowKey="id"
            loading={projects.loading}
            dataSource={exams}
            filterFields={schoolField.options.length ? [statusField, schoolField] : [statusField]}
            locale={{ emptyText: '暂无可查看的考试' }}
            columns={[
              { title: '考试名称', dataIndex: 'name', render: (name, row) => <a href={examResultsPath(row.id)}><ExamName name={name} id={row.id} /></a> },
              { title: '所属学校', dataIndex: 'school_tags', render: (tags: string[]) => tags.join('、') || '—' },
              { title: '考试状态', dataIndex: 'exam_status', render: status => {
                const meta = examStatusMeta(status)
                return <Tag color={meta.color}>{meta.label}</Tag>
              } },
              { title: '题卡成绩发布', width: 220, render: (_, row) => row.cards > 0 ? (
                <Progress size="small" percent={Math.round(row.published * 100 / row.cards)} format={() => `${row.published} / ${row.cards}`} />
              ) : '尚无题卡' },
              { title: '创建时间', dataIndex: 'created_at', render: value => value ? examDate.format(new Date(value * 1000)) : '—' },
              { title: '操作', className: 'row-actions', render: (_, row) => <ListActionButton href={examResultsPath(row.id)}>查看成绩</ListActionButton> },
            ]}
          />
        </Card>
      </div>
      {projectId && (
        <div>
          <Space style={{ marginBottom: 12 }}>
            <ListActionButton href={examResultsPath()}>返回考试列表</ListActionButton>
            {admin && project && <ListActionButton href={examPath({ projectId: project.id })}>打开考试项目</ListActionButton>}
          </Space>
          {project ? (
            <ExamScoreOverview key={project.id} projectId={project.id}
              onOpenCard={admin ? () => { window.location.hash = examPath({ projectId: project.id, section: 'summary' }) }
                : manageScores ? (projectId, groupId) => setScoreTarget({ projectId, groupId }) : undefined}
              openCardLabel={manageScores ? '管理成绩' : undefined} />
          ) : projects.loaded && !projects.error && <Empty description="暂无此考试的可见成绩" />}
        </div>
      )}
      {scoreTarget && scoreTarget.projectId === projectId && <Drawer title="管理题卡成绩" open onClose={() => setScoreTarget(undefined)} width="min(1100px, 100vw)">
        <CardScoreManagement key={scoreTarget.groupId} groupId={scoreTarget.groupId} />
      </Drawer>}
    </>
  )
}
