import { asInstant } from './beijingTime'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  AuditOutlined,
  BarChartOutlined,
  BookOutlined,
  CheckCircleOutlined,
  ExclamationCircleOutlined,
  FileSearchOutlined,
  FileTextOutlined,
  FolderOpenOutlined,
  HistoryOutlined,
  ProjectOutlined,
  ReadOutlined,
  ReloadOutlined,
  RightOutlined,
  ScanOutlined,
  TeamOutlined,
} from '@ant-design/icons'
import { App, Card, Empty, Progress, Space, Spin, Tag, Typography } from 'antd'
import { Button } from './Button'
import { Table } from './DataTable'
import { ErrorNotice } from './ErrorNotice'
import { ExamName } from './ExamName'
import { HomeAiAssistant } from './HomeAiAssistant'
import type { HomeAiPortal } from './homeAiPrompt'
import { TeacherWorkspacePanel, type TeacherWorkspaceData } from './TeacherWorkspacePanel'
import { useWorkspaceNotifications } from './WorkspaceNotifications'
import { WorkspaceFeedback } from './WorkspaceFeedback'
import { ServerLoadOverviewCard } from './ServerLoadIndicator'
import { markingPath } from './examNavigation'
import { OVERVIEW_REFRESH_INTERVAL_MS, useResource, type Row } from './api'
import { examPath, examResultsPath, examStatusMeta } from './examNavigation'

const { Text } = Typography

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
  'account-events': '账号会话',
  'teacher-templates': '教师制卡',
  'teacher-profiles': '教师档案',
  tasks: '评阅任务',
  scores: '评分',
  groups: '题卡',
  projects: '考试项目',
  subjects: '科目',
  'subject-tags': '学科标签',
  'score-conversions': '赋分方案',
  pages: '扫描页',
  jobs: '后台任务',
  students: '学生名单',
  classes: '班级',
  grades: '年级',
  templates: '题卡模板',
  'template-library': '公共题卡库',
  submissions: '答卷',
  'answer-slices': '切题图片',
  'scan-batches': '扫描批次',
  'scanner-devices': '扫描设备',
  'scanner-pairings': '设备配对',
  'scanner-pair-attempts': '设备配对',
  'scanner-sessions': '扫描会话',
  'scanner-challenges': '设备验证',
  'scanner-upload-intents': '扫描上传',
  'scanner-downloads': '扫描端下载',
  exceptions: '异常卷',
  'regrade-events': '复核改分',
  'result-snapshots': '成绩快照',
  'publication-events': '成绩发布',
  archives: '项目归档',
  'archive-files': '归档文件',
  'deletion-plans': '清理计划',
  electives: '选科名单',
  rosters: '考场名单',
  assignments: '阅卷分配',
  tags: '权限标签',
  'tag-meta': '标签分组',
  'room-tags': '考场标签',
  'site-settings': '站点设置',
  'site-title': '网站标题',
  'system-settings': '系统设置',
  'system-log-settings': '日志设置',
  'storage-connections': '存储连接',
  'database-backups': '数据备份',
  'backup-policy': '备份策略',
  'backup-deletions': '备份清理',
  'workspace-feedback': '意见反馈',
  passkey: '通行密钥',
  'statistics-responses': '统计填报',
  'release-plans': '发布计划',
  'review-batches': '批量评阅',
  'scan-cleanups': '原卷清理',
  'download-tickets': '下载凭据',
  'auth-challenge': '登录验证',
  assets: '题卡素材',
}

function eventActionMeta(action?: string): { label: string; dot: string } {
  if (action === 'create') return { label: '新增', dot: 'action-create' }
  if (action === 'delete' || action === 'review.reset-answer' || action === 'review.batch.reset_answer') {
    return { label: action === 'delete' ? '删除' : '重置', dot: 'action-delete' }
  }
  if (action === 'review.score') return { label: '评分', dot: 'action-update' }
  if (action === 'review.force-final' || action === 'review.batch.force') return { label: '核定', dot: 'action-update' }
  if (action === 'review.regrade-request') return { label: '复核', dot: 'action-update' }
  if (action === 'review.assign-exception' || action === 'review.exception-score') return { label: '异常', dot: 'action-update' }
  if (action === 'logging.configure') return { label: '配置', dot: 'action-update' }
  return { label: '更新', dot: 'action-update' }
}

type MetricCard = {
  key: string
  label: string
  value: number | string
  loading: boolean
  icon: ReactNode
  tone?: 'blue' | 'amber' | 'red' | 'green' | 'slate'
  onClick?: () => void
  hint?: string
  mutedHint?: boolean
}

type ShortcutItem = {
  key: string
  label: string
  detail: string
  icon: ReactNode
  tone: 'blue' | 'teal' | 'amber' | 'violet'
}

export function Dashboard({ onNavigate, admin, aiPortal }: { onNavigate: (value: string) => void; admin: boolean; aiPortal?: HomeAiPortal }) {
  const { exams, events, activityLoaded, activityLoading, activityError, canViewActivity, reloadActivity } = useWorkspaceNotifications()
  const { message } = App.useApp()
  const lastManualRefreshRef = useRef(0)
  const [clock, setClock] = useState(Date.now())

  useEffect(() => {
    if (!events.length) return
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') setClock(Date.now())
    }, 30000)
    return () => clearInterval(timer)
  }, [events.length])

  const ago = (value: string) => {
    const seconds = Math.max(0, Math.floor((clock - (asInstant(value)?.getTime() ?? NaN)) / 1000))
    return seconds < 60 ? `${seconds}秒前` : seconds < 3600 ? `${Math.floor(seconds / 60)}分钟前` : `${Math.floor(seconds / 3600)}小时前`
  }

  const resource = useResource<
    Partial<Record<'projects' | 'groups' | 'students' | 'exceptions' | 'pending_tasks', number>> & {
      pending_card?: { project_id: string; subject_id: string; grade_id: string; group_id: string } | null
    }
  >('/dashboard', {}, { minIntervalMs: OVERVIEW_REFRESH_INTERVAL_MS })
  const { pending_card: pendingCard, pending_tasks: pendingTasks = 0, exceptions: pendingExceptions = 0 } = resource.data
  const teacherWorkspace = useResource<TeacherWorkspaceData>(admin ? null : '/teaching/my-workspace', EMPTY_TEACHER_WORKSPACE, { minIntervalMs: OVERVIEW_REFRESH_INTERVAL_MS })
  const teacherReviewProjects = useResource<Row[]>(admin ? null : '/review-projects', [], { minIntervalMs: OVERVIEW_REFRESH_INTERVAL_MS })
  const managerExams = useResource<Row[]>(admin && !canViewActivity ? '/analysis/exams' : null, [], { minIntervalMs: OVERVIEW_REFRESH_INTERVAL_MS })

  const reloadDashboard = () => {
    const now = Date.now()
    if (now - lastManualRefreshRef.current < OVERVIEW_REFRESH_INTERVAL_MS) {
      message.info('数据概览每 5 秒最多刷新一次，请稍候')
      return
    }
    lastManualRefreshRef.current = now
    void resource.reload()
    if (!admin) {
      void teacherWorkspace.reload()
      void teacherReviewProjects.reload()
    }
    if (admin) void reloadProgress()
  }

  const shortcuts: ShortcutItem[] = admin
    ? [
        { key: 'exams', label: '管理考试题卡', detail: '名单、考场与阅卷分配', icon: <BookOutlined />, tone: 'blue' },
        { key: 'scanner', label: '打开扫描台', detail: '设备配对、扫描记录与补扫', icon: <ScanOutlined />, tone: 'teal' },
        { key: 'exceptions', label: '核查异常', detail: '待处理记录与原卷', icon: <FileSearchOutlined />, tone: 'amber' },
        { key: 'results', label: '成绩总览', detail: '多次对比与成绩导出', icon: <BarChartOutlined />, tone: 'violet' },
      ]
    : [
        { key: 'marking', label: '阅卷中心', detail: '领取主观题评阅与仲裁任务', icon: <AuditOutlined />, tone: 'blue' },
        { key: 'lesson', label: '讲评试卷', detail: '按班查看得分率与课堂讲解', icon: <ReadOutlined />, tone: 'teal' },
        { key: 'results', label: '成绩总览', detail: '查看与导出授权范围成绩', icon: <BarChartOutlined />, tone: 'violet' },
        { key: 'teacher-templates', label: '制卡中心', detail: '设计或导入答题卡并提交审核', icon: <FileTextOutlined />, tone: 'amber' },
      ]

  const progressExams = canViewActivity ? exams : managerExams.data
  const progressError = canViewActivity ? activityError : managerExams.error
  const progressLoading = canViewActivity ? activityLoading : managerExams.loading
  const reloadProgress = canViewActivity ? reloadActivity : managerExams.reload
  const activeExams = [
    ...progressExams.filter(e => e.exam_status === 'pending_review'),
    ...progressExams.filter(e => e.exam_status === 'in_progress'),
  ]
  const teacherOngoingExams = !admin
    ? teacherReviewProjects.data.filter(
        p => p.exam_status === 'in_progress' || p.exam_status === 'pending_review' || Number(p.pending_count || 0) > 0,
      )
    : []
  const ongoingList = admin ? activeExams : teacherOngoingExams

  const ongoingExamsStrip = (
    <Card
      size="small"
      className="dash-panel-card dash-ongoing-card"
      title={
        <Space size={8}>
          <span>进行中的考试</span>
          <Tag color={ongoingList.length > 0 ? 'processing' : 'default'} style={{ marginInlineEnd: 0 }}>
            {ongoingList.length} 场
          </Tag>
        </Space>
      }
      extra={
        <Button size="small" type="link" style={{ paddingInline: 4 }} onClick={() => onNavigate(admin ? 'exams' : 'marking')}>
          {admin ? '管理全部考试' : '进入阅卷中心'}
        </Button>
      }
    >
      {ongoingList.length === 0 ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={admin ? '当前暂无进行中的考试项目' : '当前暂无进行中的阅卷考试'}
          style={{ marginBlock: 8 }}
        />
      ) : (
        <div className="dash-ongoing-grid">
          {ongoingList.slice(0, 6).map((row: Row) => {
            const meta = examStatusMeta(row.exam_status)
            const total = Number(row.total ?? row.total_count ?? 0)
            const completed = Number(row.completed ?? row.completed_count ?? 0)
            const pct = total > 0 ? Math.round((100 * completed) / total) : 0
            const href = admin ? examPath({ projectId: row.id }) : markingPath(row.id)
            return (
              <a key={row.id} href={href} className="dash-ongoing-item">
                <div className="dash-ongoing-top">
                  <strong className="dash-ongoing-name" title={row.name}>
                    <ExamName name={row.name} id={row.id} />
                  </strong>
                  <Tag color={meta.color} style={{ marginInlineEnd: 0, flexShrink: 0 }}>
                    {meta.label}
                  </Tag>
                </div>
                <div className="dash-ongoing-meta">
                  {admin ? (
                    <span>已发布题卡 {row.published ?? 0}/{row.cards ?? 0}</span>
                  ) : (
                    <span>{(row.subjects || []).join('、') || '我的阅卷'}{row.question_count ? ` · ${row.question_count} 题` : ''}</span>
                  )}
                  {total > 0 && <span>{completed}/{total}</span>}
                </div>
                {total > 0 && (
                  <Progress size="small" percent={pct} showInfo={false} strokeColor="#1677ff" style={{ marginBottom: 0 }} />
                )}
              </a>
            )
          })}
        </div>
      )}
    </Card>
  )

  const teacherPending = teacherWorkspace.loaded ? teacherWorkspace.data.summary.pending_tasks : (resource.data.pending_tasks ?? 0)
  const pendingMarkingPath = pendingCard
    ? examPath({ projectId: pendingCard.project_id, subjectId: pendingCard.subject_id, gradeId: pendingCard.grade_id, groupId: pendingCard.group_id, section: 'marking' }).replace(/^#\//, '')
    : undefined

  const metrics: MetricCard[] = admin
    ? [
        {
          key: 'projects',
          label: '考试项目',
          value: resource.data.projects ?? '—',
          loading: resource.loading,
          icon: <ProjectOutlined />,
          tone: 'blue',
          onClick: () => onNavigate('exams'),
          hint: '查看全部考试',
        },
        {
          key: 'groups',
          label: '题卡总数',
          value: resource.data.groups ?? '—',
          loading: resource.loading,
          icon: <FileTextOutlined />,
          tone: 'slate',
          onClick: () => onNavigate('exams'),
          hint: '进入题卡管理',
        },
        {
          key: 'students',
          label: '在籍学生',
          value: resource.data.students ?? '—',
          loading: resource.loading,
          icon: <TeamOutlined />,
          tone: 'green',
          onClick: () => onNavigate('people'),
          hint: '人员与班级',
        },
        {
          key: 'pending_tasks',
          label: '待评作答',
          value: resource.data.pending_tasks ?? '—',
          loading: resource.loading,
          icon: <AuditOutlined />,
          tone: pendingTasks > 0 ? 'amber' : 'slate',
          onClick: pendingMarkingPath ? () => onNavigate(pendingMarkingPath) : () => onNavigate('exams'),
          hint: pendingTasks > 0 ? '前往阅卷分配' : '暂无待评任务',
          mutedHint: pendingTasks === 0,
        },
        {
          key: 'exceptions',
          label: '待处理异常',
          value: resource.data.exceptions ?? '—',
          loading: resource.loading,
          icon: <ExclamationCircleOutlined />,
          tone: pendingExceptions > 0 ? 'red' : 'slate',
          onClick: () => onNavigate('exceptions'),
          hint: pendingExceptions > 0 ? '前往核查' : '异常中心',
          mutedHint: pendingExceptions === 0,
        },
      ]
    : [
        {
          key: 'class_count',
          label: '任教班级',
          value: teacherWorkspace.loaded ? teacherWorkspace.data.summary.class_count : '—',
          loading: teacherWorkspace.loading,
          icon: <TeamOutlined />,
          tone: 'blue',
          hint: '当前学期覆盖',
          mutedHint: true,
        },
        {
          key: 'student_count',
          label: '覆盖学生',
          value: teacherWorkspace.loaded ? teacherWorkspace.data.summary.student_count : '—',
          loading: teacherWorkspace.loading,
          icon: <FolderOpenOutlined />,
          tone: 'slate',
          hint: '任教与授权名单',
          mutedHint: true,
        },
        {
          key: 'exam_count',
          label: '已发布考试',
          value: teacherWorkspace.loaded ? (teacherWorkspace.data.summary.published_exam_count ?? teacherWorkspace.data.summary.exam_count) : '—',
          loading: teacherWorkspace.loading,
          icon: <BookOutlined />,
          tone: 'green',
          onClick: () => onNavigate('results'),
          hint: '成绩总览',
        },
        {
          key: 'groups',
          label: '分配题卡',
          value: teacherWorkspace.loaded ? teacherWorkspace.data.summary.assigned_groups : (resource.data.groups ?? '—'),
          loading: resource.loading && teacherWorkspace.loading,
          icon: <FileTextOutlined />,
          tone: 'slate',
          onClick: () => onNavigate('marking'),
          hint: '前往阅卷中心',
        },
        {
          key: 'pending_tasks',
          label: '我的待评作答',
          value: teacherWorkspace.loaded ? teacherWorkspace.data.summary.pending_tasks : (resource.data.pending_tasks ?? '—'),
          loading: resource.loading && teacherWorkspace.loading,
          icon: <AuditOutlined />,
          tone: teacherPending > 0 ? 'amber' : 'slate',
          onClick: () => onNavigate('marking'),
          hint: teacherPending > 0 ? '前往评阅' : '暂无待评任务',
          mutedHint: teacherPending === 0,
        },
      ]

  const hasPendingTodo = admin ? pendingExceptions > 0 || pendingTasks > 0 : teacherPending > 0

  const headerStrip = (
    <Card size="small" className="dash-header-card">
      <div className="dash-header">
        <div className="dash-header-main">
          <div className="dash-header-title-row">
            <h2 className="dash-title">{admin ? '考务与阅卷概览' : '教学与阅卷工作台'}</h2>
            {admin ? (
              hasPendingTodo ? (
                <Tag color={pendingExceptions > 0 ? 'warning' : 'processing'} style={{ marginInlineEnd: 0 }}>
                  {[pendingExceptions > 0 ? `${pendingExceptions} 项异常待核查` : '', pendingTasks > 0 ? `${pendingTasks} 份待评` : '']
                    .filter(Boolean)
                    .join(' · ')}
                </Tag>
              ) : (
                !resource.loading && (
                  <Tag color="success" icon={<CheckCircleOutlined />} style={{ marginInlineEnd: 0 }}>
                    当前无待办异常
                  </Tag>
                )
              )
            ) : teacherPending > 0 ? (
              <Tag color="processing" style={{ marginInlineEnd: 0 }}>
                当前有 {teacherPending} 份作答待评阅
              </Tag>
            ) : (
              !teacherWorkspace.loading && (
                <Tag color="success" icon={<CheckCircleOutlined />} style={{ marginInlineEnd: 0 }}>
                  待评任务已清零
                </Tag>
              )
            )}
          </div>
          <Text type="secondary" className="dash-subtitle">
            {admin
              ? `当前有 ${activeExams.length} 场进行中或待复核考试，点击下方指标或快捷入口可直达对应工作区。`
              : '集中处理个人阅卷任务，快速查看任教班级学生名单、成绩分析与课堂讲评。'}
          </Text>
        </div>
        <Space wrap size={8} className="dash-header-actions">
          {admin && pendingExceptions > 0 && (
            <Button type="primary" size="small" onClick={() => onNavigate('exceptions')}>
              处理异常
            </Button>
          )}
          {admin && pendingCard && (
            <Button
              size="small"
              type={pendingExceptions > 0 ? 'default' : 'primary'}
              href={examPath({ projectId: pendingCard.project_id, subjectId: pendingCard.subject_id, gradeId: pendingCard.grade_id, groupId: pendingCard.group_id, section: 'marking' })}
            >
              前往阅卷分配
            </Button>
          )}
          {!admin && teacherPending > 0 && (
            <Button type="primary" size="small" onClick={() => onNavigate('marking')}>
              开始阅卷
            </Button>
          )}
          <Button
            size="small"
            icon={<ReloadOutlined />}
            loading={resource.loading || (!admin && teacherWorkspace.loading)}
            onClick={reloadDashboard}
          >
            刷新
          </Button>
        </Space>
      </div>
    </Card>
  )

  const statGrid = (
    <div className="dash-kpi-grid">
      {metrics.map(item => {
        const clickable = !!item.onClick
        const TagEl = clickable ? 'button' : 'div'
        return (
          <TagEl
            key={item.key}
            {...(clickable ? { type: 'button' as const, onClick: item.onClick } : {})}
            className={`dash-kpi-card tone-${item.tone || 'slate'}${clickable ? ' is-clickable' : ''}`}
          >
            <div className="dash-kpi-top">
              <span className="dash-kpi-label">{item.label}</span>
              <span className="dash-kpi-icon">{item.icon}</span>
            </div>
            <div className="dash-kpi-value">{item.loading ? <Spin size="small" /> : item.value}</div>
            {item.hint && (
              <div className={`dash-kpi-hint${item.mutedHint ? ' is-muted' : ''}`}>
                <span>{item.hint}</span>
                {clickable && <RightOutlined style={{ fontSize: 10 }} />}
              </div>
            )}
          </TagEl>
        )
      })}
    </div>
  )

  const quickActionsStrip = (
    <div className={`dash-shortcut-grid${admin ? ' is-two-col' : ''}`}>
      {shortcuts.map(item => (
        <button type="button" className={`dash-shortcut-card tone-${item.tone}`} key={item.key} onClick={() => onNavigate(item.key)}>
          <span className="dash-shortcut-icon">{item.icon}</span>
          <span className="dash-shortcut-body">
            <strong>{item.label}</strong>
            <span>{item.detail}</span>
          </span>
          <RightOutlined className="dash-shortcut-arrow" />
        </button>
      ))}
    </div>
  )

  const quickActionsCard = (
    <Card size="small" className="dash-panel-card" title="常用入口">
      {quickActionsStrip}
    </Card>
  )

  const progressCard = (
    <Card
      className="dash-panel-card"
      title={
        <Space size={8}>
          <span>{canViewActivity ? '考试与阅卷进度' : '考试进度'}</span>
          {activeExams.length > 0 && <Tag style={{ marginInlineEnd: 0 }}>{activeExams.length} 场</Tag>}
        </Space>
      }
      extra={
        <Space size={8}>
          <Button size="small" type="link" style={{ paddingInline: 4 }} onClick={() => onNavigate('exams')}>
            全部项目
          </Button>
          <Button size="small" icon={<ReloadOutlined />} loading={progressLoading} onClick={() => void reloadProgress()}>
            刷新
          </Button>
        </Space>
      }
    >
      <ErrorNotice error={progressError} retry={reloadProgress} />
      <Table
        rowKey="id"
        size="small"
        exportable={false}
        columnChooser={false}
        loading={progressLoading}
        dataSource={activeExams}
        pagination={activeExams.length > 8 ? { defaultPageSize: 8, size: 'small' } : false}
        locale={{
          emptyText: (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={progressError ? '无法加载考试进度' : '暂无进行中或待复核的考试'}
            >
              {!progressError && (
                <Button size="small" onClick={() => onNavigate('exams')}>
                  进入考试项目
                </Button>
              )}
            </Empty>
          ),
        }}
        columns={[
          {
            title: '考试',
            dataIndex: 'name',
            render: (name: string, row: Row) => (
              <a href={examPath({ projectId: row.id })} style={{ fontWeight: 500 }}>
                <ExamName name={name} id={row.id} />
              </a>
            ),
          },
          {
            title: '状态',
            dataIndex: 'exam_status',
            render: (status: string) => {
              const meta = examStatusMeta(status)
              return (
                <Tag color={meta.color} style={{ marginInlineEnd: 0 }}>
                  {meta.label}
                </Tag>
              )
            },
          },
          {
            title: '已发布题卡',
            render: (_: unknown, row: Row) => (
              <span style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                {row.published} / {row.cards}
              </span>
            ),
          },
          ...(canViewActivity
            ? [
                {
                  title: '阅卷进度',
                  render: (_: unknown, row: Row) => (
                    <div style={{ minWidth: 120 }}>
                      <Progress
                        size="small"
                        percent={row.total ? Math.round((100 * row.completed) / row.total) : 0}
                        format={() => `${row.completed}/${row.total}`}
                      />
                    </div>
                  ),
                },
              ]
            : []),
          {
            title: '操作',
            className: 'row-actions',
            render: (_: unknown, row: Row) =>
              row.category === 'statistics' ? (
                <a href={examPath({ projectId: row.id })}>查看统计</a>
              ) : (
                <a href={examResultsPath(row.id)}>查看成绩</a>
              ),
          },
        ]}
      />
    </Card>
  )

  const recentActivityCard = canViewActivity ? (
    <Card
      className="dash-panel-card"
      title={
        <Space size={6}>
          <HistoryOutlined />
          <span>最近操作</span>
        </Space>
      }
      extra={<a href="#/settings/audit">查看全部</a>}
    >
      <div className="dash-activity-list">
        {activityLoading && !activityLoaded ? (
          <div style={{ padding: '24px 0', textAlign: 'center' }}>
            <Spin size="small" />
          </div>
        ) : events.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={activityError ? '无法加载操作记录' : '暂无可见操作'} />
        ) : (
          events.slice(0, 6).map((event: any, idx: number) => {
            const actionMeta = eventActionMeta(event.action)
            return (
              <div key={event.id || idx} className="dash-activity-item">
                <span className={`dash-activity-dot ${actionMeta.dot}`} />
                <div className="dash-activity-content">
                  <div className="dash-activity-top">
                    <span className="dash-activity-actor">{event.actor_name || '系统'}</span>
                    <Tag style={{ marginInlineEnd: 0, fontSize: 11, lineHeight: '16px', paddingInline: 5 }}>
                      {actionMeta.label}
                    </Tag>
                    <span className="dash-activity-kind">{event.detail || eventKinds[event.kind] || event.kind || '记录'}</span>
                    <span className="dash-activity-time">{ago(event.created)}</span>
                  </div>
                </div>
              </div>
            )
          })
        )}
      </div>
    </Card>
  ) : null

  return (
    <div className="dash-root">
      <ErrorNotice error={resource.error || (!admin ? teacherWorkspace.error : '')} retry={reloadDashboard} />
      {headerStrip}
      <ServerLoadOverviewCard />
      {ongoingExamsStrip}
      {statGrid}
      {!admin && quickActionsStrip}

      {!admin && (
        <TeacherWorkspacePanel
          data={teacherWorkspace.data}
          loading={teacherWorkspace.loading}
          onReload={() => void teacherWorkspace.reload()}
          onNavigate={onNavigate}
        />
      )}

      {!admin && aiPortal && <HomeAiAssistant key={aiPortal} portal={aiPortal} />}

      {admin && (
        <div className="dash-main-grid">
          <div className="dash-main-primary">
            {progressCard}
            {quickActionsCard}
          </div>
          {(recentActivityCard || aiPortal) && (
            <div className="dash-main-side">
              {aiPortal && <HomeAiAssistant key={aiPortal} portal={aiPortal} />}
              {recentActivityCard}
            </div>
          )}
        </div>
      )}

      {admin && !resource.loading && !Object.keys(resource.data).length && !resource.error && <Empty description="尚无工作数据" />}
      <WorkspaceFeedback />
    </div>
  )
}
