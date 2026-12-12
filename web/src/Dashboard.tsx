import { useEffect, useState } from 'react'
import { Alert, Card, Empty, List, Progress, Space, Statistic, Tag, Typography } from 'antd'
import { Button } from './Button'
import { Table } from './DataTable'
import { ErrorNotice } from './ErrorNotice'
import { ExamName } from './ExamName'
import { HomeAiAssistant } from './HomeAiAssistant'
import type { HomeAiPortal } from './homeAiPrompt'
import { TeacherWorkspacePanel, type TeacherWorkspaceData } from './TeacherWorkspacePanel'
import { useWorkspaceNotifications } from './WorkspaceNotifications'
import { WorkspaceFeedback } from './WorkspaceFeedback'
import { useResource, type Row } from './api'
import { examPath, examResultsPath, examStatusMeta } from './examNavigation'

const EMPTY_TEACHER_WORKSPACE: TeacherWorkspaceData = {
  summary: {
    class_count: 0,
    homeroom_count: 0,
    student_count: 0,
    exam_count: 0,
    assigned_groups: 0,
    pending_tasks: 0,
  },
  subjects: [],
  classes: [],
  recent_exams: [],
}

const eventKinds: Record<string, string> = {
  tasks: '评阅任务',
  scores: '评分',
  groups: '题卡',
  projects: '考试项目',
  subjects: '科目',
  'score-conversions': '赋分方案',
  pages: '扫描页',
  jobs: '后台任务',
}

export function Dashboard({ onNavigate, admin, aiPortal }: { onNavigate: (value: string) => void; admin: boolean; aiPortal?: HomeAiPortal }) {
  const { exams, events, activityLoaded, activityLoading, activityError, canViewActivity, reloadActivity } = useWorkspaceNotifications()
  const [clock, setClock] = useState(Date.now())
  useEffect(() => {
    if (!events.length) return
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') setClock(Date.now())
    }, 30000)
    return () => clearInterval(timer)
  }, [events.length])
  const ago = (value: string) => {
    const seconds = Math.max(0, Math.floor((clock - new Date(value.replace(' ', 'T') + 'Z').getTime()) / 1000))
    return seconds < 60 ? `${seconds}秒前` : seconds < 3600 ? `${Math.floor(seconds / 60)}分钟前` : `${Math.floor(seconds / 3600)}小时前`
  }
  const resource = useResource<Partial<Record<'projects' | 'groups' | 'students' | 'exceptions' | 'pending_tasks', number>> & {
    pending_card?: { project_id: string; subject_id: string; grade_id: string; group_id: string } | null
  }>('/dashboard', {})
  const { pending_card: pendingCard, pending_tasks: pendingTasks = 0, exceptions: pendingExceptions = 0 } = resource.data
  const teacherWorkspace = useResource<TeacherWorkspaceData>(admin ? null : '/teaching/my-workspace', EMPTY_TEACHER_WORKSPACE)
  const managerExams = useResource<Row[]>(admin && !canViewActivity ? '/analysis/exams' : null, [])
  const reloadDashboard = () => {
    void resource.reload()
    if (!admin) void teacherWorkspace.reload()
  }
  const shortcuts: [string, string, string][] = admin
    ? [
        ['exams', '管理考试题卡', '名单、考场与阅卷分配'],
        ['scanner', '打开扫描台', '设备配对、扫描记录与补扫'],
        ['exceptions', '核查异常', '待处理记录与原卷'],
        ['results', '成绩总览', '多次对比与成绩导出'],
      ]
    : [
        ['marking', '阅卷中心', '按考试领取主观题评阅与仲裁任务'],
        ['lesson', '讲评试卷', '按班逐题查看得分率、选项分布与课堂讲解'],
        ['results', '成绩总览', '查看和导出授权范围内的成绩'],
        ['teacher-templates', '制卡中心', '独立设计或导入答题卡并提交审核'],
      ]
  const progressExams = canViewActivity ? exams : managerExams.data
  const progressError = canViewActivity ? activityError : managerExams.error
  const progressLoading = canViewActivity ? activityLoading : managerExams.loading
  const reloadProgress = canViewActivity ? reloadActivity : managerExams.reload
  const activeExams = [
    ...progressExams.filter(e => e.exam_status === 'pending_review'),
    ...progressExams.filter(e => e.exam_status === 'in_progress'),
  ]
  const quickActionsCard = (
    <Card title="快捷操作" extra={<Button onClick={reloadDashboard} loading={resource.loading || (!admin && teacherWorkspace.loading)}>刷新</Button>}>
      <div className="workflow-grid">
        {shortcuts.map(([key, label, detail]) => (
          <button type="button" className="workflow-item" key={key} onClick={() => onNavigate(key)}>
            <strong>{label}</strong>
            <span className="help-text" style={{ marginTop: 0 }}>{detail}</span>
          </button>
        ))}
      </div>
    </Card>
  )
  const teacherPending = teacherWorkspace.loaded ? teacherWorkspace.data.summary.pending_tasks : (resource.data.pending_tasks ?? 0)
  const metrics = admin
    ? [
        { key: 'projects', label: '考试项目', value: resource.data.projects ?? '—', loading: resource.loading },
        { key: 'groups', label: '题卡', value: resource.data.groups ?? '—', loading: resource.loading },
        { key: 'students', label: '学生', value: resource.data.students ?? '—', loading: resource.loading },
        { key: 'pending_tasks', label: '待评作答', value: resource.data.pending_tasks ?? '—', loading: resource.loading },
        { key: 'exceptions', label: '待处理异常', value: resource.data.exceptions ?? '—', loading: resource.loading },
      ]
    : [
        { key: 'class_count', label: '任教班级', value: teacherWorkspace.loaded ? teacherWorkspace.data.summary.class_count : '—', loading: teacherWorkspace.loading },
        { key: 'student_count', label: '覆盖学生', value: teacherWorkspace.loaded ? teacherWorkspace.data.summary.student_count : '—', loading: teacherWorkspace.loading },
        { key: 'exam_count', label: '历史已发布考试', value: teacherWorkspace.loaded ? (teacherWorkspace.data.summary.published_exam_count ?? teacherWorkspace.data.summary.exam_count) : '—', loading: teacherWorkspace.loading },
        { key: 'groups', label: '分配给我的题卡', value: teacherWorkspace.loaded ? teacherWorkspace.data.summary.assigned_groups : (resource.data.groups ?? '—'), loading: resource.loading && teacherWorkspace.loading },
        { key: 'pending_tasks', label: '我的待评作答', value: teacherWorkspace.loaded ? teacherWorkspace.data.summary.pending_tasks : (resource.data.pending_tasks ?? '—'), loading: resource.loading && teacherWorkspace.loading },
      ]
  const statGrid = (
    <div className="stat-grid">
      {metrics.map(item => (
        <Card key={item.key}>
          <Statistic loading={item.loading} title={item.label} value={item.value} />
        </Card>
      ))}
    </div>
  )
  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <ErrorNotice error={resource.error || (!admin ? teacherWorkspace.error : '')} retry={reloadDashboard} />
      {admin && (pendingExceptions > 0 || pendingTasks > 0) && (
        <Alert
          type="info"
          showIcon
          message={[pendingExceptions > 0 ? `${pendingExceptions} 项异常待核查` : '', pendingTasks > 0 ? `${pendingTasks} 份答卷待评阅` : ''].filter(Boolean).join(' · ')}
          action={
            <Space wrap>
              {pendingExceptions > 0 && <Button size="small" onClick={() => onNavigate('exceptions')}>前往异常总览</Button>}
              {pendingCard && <Button size="small" href={examPath({projectId: pendingCard.project_id, subjectId: pendingCard.subject_id, gradeId: pendingCard.grade_id, groupId: pendingCard.group_id, section: 'marking'})}>前往阅卷分配</Button>}
            </Space>
          }
        />
      )}
      {!admin && teacherPending > 0 && (
        <Alert
          type="info"
          showIcon
          message={`当前有 ${teacherPending} 份作答待评阅`}
          action={<Button size="small" onClick={() => onNavigate('marking')}>前往阅卷中心</Button>}
        />
      )}
      {aiPortal && <HomeAiAssistant key={aiPortal} portal={aiPortal} />}
      {statGrid}
      {!admin && (
        <TeacherWorkspacePanel
          data={teacherWorkspace.data}
          loading={teacherWorkspace.loading}
          onReload={() => void teacherWorkspace.reload()}
          onNavigate={onNavigate}
        />
      )}
      {quickActionsCard}
      {admin && (
        <>
          <ErrorNotice error={progressError} retry={reloadProgress} />
          <Card title={canViewActivity ? '考试与阅卷进度' : '考试进度'} extra={<Button size="small" loading={progressLoading} onClick={() => void reloadProgress()}>刷新</Button>}>
            <Table
              rowKey="id"
              loading={progressLoading}
              dataSource={activeExams}
              locale={{ emptyText: progressError ? '无法加载考试进度' : '暂无进行中或待复核的考试' }}
              columns={[
                { title: '考试', dataIndex: 'name', render: (name: string, row: Row) => <a href={examPath({ projectId: row.id })}><ExamName name={name} id={row.id} /></a> },
                { title: '考试状态', dataIndex: 'exam_status', render: (status: string) => {
                  const meta = examStatusMeta(status)
                  return <Tag color={meta.color}>{meta.label}</Tag>
                } },
                { title: '已发布题卡', render: (_: unknown, row: any) => `${row.published} / ${row.cards}` },
                ...(canViewActivity ? [{ title: '阅卷进度', render: (_: unknown, row: Row) => <Progress percent={row.total ? Math.round((100 * row.completed) / row.total) : 0} format={() => `${row.completed} / ${row.total}`} /> }] : []),
                { title: '操作', render: (_: unknown, row: any) => row.category === 'statistics'
                  ? <a href={examPath({ projectId: row.id })}>查看统计</a>
                  : <a href={examResultsPath(row.id)}>查看成绩</a> },
              ]}
            />
          </Card>
          {canViewActivity && <Card title="最近操作" extra={<a href="#/settings/audit">查看全部</a>}>
            <List
              size="small"
              loading={activityLoading && !activityLoaded}
              dataSource={events.slice(0, 10)}
              locale={{ emptyText: activityError ? '无法加载操作记录' : '暂无可见操作' }}
              renderItem={(event: any) => (
                <List.Item>
                  <Space wrap>
                    <Typography.Text type="secondary">{ago(event.created)}</Typography.Text>
                    <strong>{event.actor_name || '系统'}</strong>
                    <Tag>{event.action === 'create' ? '新增' : event.action === 'delete' ? '删除' : '更新'}</Tag>
                    <span>{event.detail || eventKinds[event.kind] || event.kind || '记录'}</span>
                  </Space>
                </List.Item>
              )}
            />
          </Card>}
        </>
      )}
      {admin && !resource.loading && !Object.keys(resource.data).length && !resource.error && <Empty description="尚无工作数据" />}
      <WorkspaceFeedback />
    </Space>
  )
}
