import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Alert, App, Drawer, Empty, Progress, Space, Tag, Typography } from 'antd'
import { BellOutlined, CloseOutlined, ReloadOutlined, RightOutlined } from '@ant-design/icons'
import { Button } from './Button'
import { ErrorNotice } from './ErrorNotice'
import { jobDetailText, jobKindLabel, jobStatusColor, jobStatusLabel } from './jobDisplay'
import { currentSession, OVERVIEW_REFRESH_INTERVAL_MS, request, send, watchChanges, type Row } from './api'
import { serviceIsSlow, setServiceSlow } from './networkPolicy'
import { dismissalStorageKey, noticeKey, readDismissals, saveDismissals, visibleNotices } from './workspaceNoticeState'
import { supportsPasskeys } from './passkeys'

type WorkspaceActivity = { exams: Row[]; events: Row[]; jobs: Row[] }
type NotificationsContextValue = {
  slow: boolean
  jobs: Row[]
  templateNotices: Row[]
  siteMessages: Row[]
  exams: Row[]
  events: Row[]
  activityLoaded: boolean
  activityLoading: boolean
  activityError: string
  canViewActivity: boolean
  open: boolean
  setOpen: (open: boolean) => void
  reloadActivity: () => Promise<void>
  dismissPasskeyAdvice: () => void
}

export function noticeLabel(item: Row) {
  if (item.kind === 'login_advice') return '账号安全'
  if (item.kind === 'assigned_template') return item.status === 'rejected' ? '退回修改' : '制卡任务'
  return item.status === 'reviewing' ? '已审核-待采用' : '待审核'
}

function accountNotices(userId: string): Row[] {
  const session = currentSession()
  const login = session?.loginAdvice
  if (session?.user_id !== userId || !login) return []
  const items: Row[] = []
  const add = (id: string, title: string, detail: string, action_label: string) => items.push({
    id: `account-${id}`, kind: 'login_advice', notice_key: `account:${id}:${login.issuedAt}`,
    title, detail, href: `#/account/${id}`, action_label,
  })
  if (login.advice.change_password) add('password', '首次登录建议修改密码', '建议设置一个仅你知道的密码。', '修改密码')
  if (login.advice.enable_passkey && supportsPasskeys()) add('passkeys', '建议启用通行密钥', '下次可使用设备验证登录。', '管理通行密钥')
  return items
}

function jobTargetHref(job: Row) {
  if (!job.project_id) return '#/dashboard'
  if (['archive-project', 'preview-release', 'release-project', 'restore-archive'].includes(job.kind)) {
    return `#/exams/${encodeURIComponent(job.project_id)}/archives`
  }
  return `#/exams/${encodeURIComponent(job.project_id)}`
}

function formatJobTime(timestamp?: number) {
  if (!timestamp) return ''
  const seconds = Math.max(0, Math.floor(Date.now() / 1000 - timestamp))
  if (seconds < 60) return '刚刚'
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`
  return new Date(timestamp * 1000).toLocaleString()
}

const fallbackContext: NotificationsContextValue = {
  slow: false,
  jobs: [],
  templateNotices: [],
  siteMessages: [],
  exams: [],
  events: [],
  activityLoaded: false,
  activityLoading: false,
  activityError: '',
  canViewActivity: false,
  open: false,
  setOpen: () => {},
  reloadActivity: async () => {},
  dismissPasskeyAdvice: () => {},
}

const NotificationsContext = createContext<NotificationsContextValue | null>(null)

export function useWorkspaceNotifications(): NotificationsContextValue {
  return useContext(NotificationsContext) ?? fallbackContext
}

export type NotificationsDrawerProps = {
  open: boolean
  setOpen: (open: boolean) => void
  slow: boolean
  templateNotices: Row[]
  siteMessages: Row[]
  activityLoading: boolean
  reloadActivity: () => Promise<void>
  count: number
  dismissOne: (item: Row) => void
  markSiteMessageRead: (id: string) => void
  dismissSlow: () => void
  dismissAll: () => void
}

export function WorkspaceNotificationsProvider({ userId, isAdmin, offline = false, renderDrawer, children }: { userId: string; isAdmin: boolean; offline?: boolean; renderDrawer?: (props: NotificationsDrawerProps) => ReactNode; children: ReactNode }) {
  const storageKey = dismissalStorageKey(userId)
  const [open, setOpen] = useState(false)
  const [incident, setIncident] = useState('')
  const [jobs, setJobs] = useState<Row[]>([])
  const [templates, setTemplates] = useState<Row[]>([])
  const [rawSiteMessages, setRawSiteMessages] = useState<Row[]>([])
  const [exams, setExams] = useState<Row[]>([])
  const [events, setEvents] = useState<Row[]>([])
  const [dismissed, setDismissed] = useState(() => readDismissals(storageKey))
  const [advice] = useState(() => accountNotices(userId))
  const [retryingId, setRetryingId] = useState('')
  const [activityLoaded, setActivityLoaded] = useState(false)
  const [activityLoading, setActivityLoading] = useState(false)
  const [activityError, setActivityError] = useState('')
  const { notification, message } = App.useApp()
  const mounted = useRef(true)
  const templateRequest = useRef(0)
  const activityRequest = useRef(0)
  const lastTemplateLoadAt = useRef(0)
  const lastActivityLoadAt = useRef(0)
  const activityInFlight = useRef(false)
  const announcedAdvice = useRef('')

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null) setDismissed(readDismissals(storageKey))
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [storageKey])

  const loadTemplateNotices = useCallback(async (force = false) => {
    if (offline) return
    const now = Date.now()
    if (!force && now - lastTemplateLoadAt.current < OVERVIEW_REFRESH_INTERVAL_MS) return
    lastTemplateLoadAt.current = now
    const sequence = ++templateRequest.current
    try {
      const [items, inbox] = await Promise.all([
        request<Row[]>('/teacher-templates/notifications'),
        request<Row[]>('/site-messages/inbox').catch(() => null),
      ])
      if (mounted.current && sequence === templateRequest.current) {
        if (Array.isArray(items)) setTemplates(items)
        if (Array.isArray(inbox)) setRawSiteMessages(inbox)
      }
    } catch {
      /* Ignore offline or transient errors. */
    }
  }, [offline])

  const loadActivity = useCallback(async () => {
    if (offline) return
    const now = Date.now()
    if (activityInFlight.current || now - lastActivityLoadAt.current < OVERVIEW_REFRESH_INTERVAL_MS) return
    lastActivityLoadAt.current = now
    activityInFlight.current = true
    const sequence = ++activityRequest.current
    setActivityLoading(true)
    setActivityError('')
    const notices = loadTemplateNotices(false)
    const service = request<{ state: string; incident_id: string }>('/system/service-status').then(status => {
      if (!mounted.current || sequence !== activityRequest.current) return
      const isSlow = status.state === 'slow'
      setIncident(isSlow ? `slow:${status.incident_id || 'current'}` : '')
      // Clearing an alert must leave network backoff in effect.
      setServiceSlow(isSlow)
    }).catch(() => { /* Retain the last known service state on a transient failure. */ })
    try {
      if (!isAdmin) return
      const value = await request<WorkspaceActivity>('/workspace/activity')
      if (!mounted.current || sequence !== activityRequest.current) return
      setJobs(value.jobs || [])
      setExams(value.exams || [])
      setEvents(value.events || [])
      setActivityLoaded(true)
    } catch (e) {
      if (mounted.current && sequence === activityRequest.current) setActivityError(e instanceof Error ? e.message : '工作区状态加载失败')
    } finally {
      await Promise.all([notices, service])
      if (sequence === activityRequest.current) activityInFlight.current = false
      if (mounted.current && sequence === activityRequest.current) setActivityLoading(false)
    }
  }, [isAdmin, offline, loadTemplateNotices])

  useEffect(() => watchChanges((roots, source) => {
    if (!offline && (!roots || roots.includes('teacher-templates') || roots.includes('site-messages'))) {
      void loadTemplateNotices(source !== 'realtime')
    }
  }), [offline, loadTemplateNotices])

  useEffect(() => {
    mounted.current = true
    if (!isAdmin || offline) {
      setJobs([])
      setExams([])
      setEvents([])
      setActivityLoaded(false)
      setActivityLoading(false)
      setActivityError('')
    }
    if (offline) {
      setIncident('')
      setTemplates([])
      setRawSiteMessages([])
      return () => {
        mounted.current = false
      }
    }
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    async function tick() {
      if (document.visibilityState === 'visible' && navigator.onLine) await loadActivity()
      if (!stopped) {
        timer = setTimeout(tick, document.visibilityState === 'visible' ? (serviceIsSlow() ? 60000 : 30000) : 90000)
      }
    }
    void tick()
    return () => {
      mounted.current = false
      stopped = true
      templateRequest.current++
      activityRequest.current++
      clearTimeout(timer)
      setServiceSlow(false)
    }
  }, [isAdmin, offline, loadActivity])

  const { visibleJobs, templateNotices, slowKey, keys } = useMemo(
    () => visibleNotices(jobs, offline ? templates : [...advice, ...templates], incident, dismissed),
    [jobs, templates, advice, incident, dismissed, offline],
  )
  const siteMessages = useMemo(
    () => (offline ? [] : rawSiteMessages.filter(m => !m.read && !dismissed.has(noticeKey(m)))),
    [rawSiteMessages, dismissed, offline],
  )
  const slow = !!slowKey
  const examNames = useMemo(() => new Map(exams.map(e => [e.id, e.name])), [exams])

  useEffect(() => {
    if (!slowKey) return
    notification.warning({
      key: 'service-slow',
      message: '服务器响应较慢',
      description: '请求会自动降低频率并重试，请保留当前页面。',
      duration: 8,
    })
    return () => notification.destroy('service-slow')
  }, [slowKey, notification])

  useEffect(() => {
    const items = templateNotices.filter(item => item.kind === 'login_advice')
    const toastSeenKey = `omp-notice-toast-shown:${userId}`
    if (!items.length) {
      notification.destroy('login-advice')
      try { sessionStorage.removeItem(toastSeenKey) } catch {}
      return
    }
    const timer = window.setTimeout(() => {
      const marker = noticeKey(advice[0])
      try { if (sessionStorage.getItem(toastSeenKey) === '1') return } catch {}
      if (announcedAdvice.current === marker) return
      announcedAdvice.current = marker
      try { sessionStorage.setItem(toastSeenKey, '1') } catch {}
      notification.info({
        key: 'login-advice',
        message: items.length === 1 ? items[0].title : '账号安全建议',
        description: items.length > 1 ? items.map(item => item.title).join('，') + '。' : items[0].detail,
        actions: <Button type="link" size="small" onClick={() => { setOpen(true); notification.destroy('login-advice') }}>查看建议</Button>,
      })
    }, 0)
    return () => window.clearTimeout(timer)
  }, [advice, notification, templateNotices, userId])

  useEffect(() => () => notification.destroy('login-advice'), [notification])

  const dismiss = (additions: string[]) => {
    const active = [...jobs.map(noticeKey), ...templates.map(noticeKey), ...advice.map(noticeKey), incident]
    const next = saveDismissals(storageKey, dismissed, additions, active)
    setDismissed(next.keys)
    if (!next.saved) message.warning('浏览器无法保存清理记录，本次清理仅在当前页面生效。')
  }
  const markSiteMessageRead = (id: string) => {
    const item = rawSiteMessages.find(m => m.id === id)
    setRawSiteMessages(prev => prev.map(m => (m.id === id ? { ...m, read: true } : m)))
    if (item) dismiss([noticeKey(item)])
    void send(`/site-messages/${id}/read`, {}).catch(() => {})
  }
  const dismissOne = (item: Row) => dismiss([noticeKey(item)])
  const dismissSlow = () => dismiss([slowKey])
  const dismissAll = () => {
    const msgKeys = siteMessages.map(noticeKey)
    if (siteMessages.length) {
      setRawSiteMessages(prev => prev.map(m => ({ ...m, read: true })))
      void send('/site-messages/read-all', {}).catch(() => {})
    }
    dismiss([...keys, ...msgKeys])
  }
  const dismissPasskeyAdvice = () => {
    const item = advice.find(row => row.id === 'account-passkeys')
    if (item) dismissOne(item)
  }

  const retryJob = async (job: Row) => {
    if (retryingId) return
    setRetryingId(job.id)
    try {
      await send(`/jobs/${job.id}/retry`)
      message.success('已重新提交后台任务')
      await loadActivity()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '重试失败')
    } finally {
      setRetryingId('')
    }
  }

  const count = keys.length + siteMessages.length
  return (
    <NotificationsContext.Provider
      value={{
        slow,
        jobs: visibleJobs,
        templateNotices,
        siteMessages,
        exams,
        events,
        activityLoaded,
        activityLoading,
        activityError,
        canViewActivity: isAdmin,
        open,
        setOpen,
        reloadActivity: loadActivity,
        dismissPasskeyAdvice,
      }}
    >
      {children}
      {renderDrawer ? renderDrawer({ open, setOpen, slow, templateNotices, siteMessages, count, dismissOne, markSiteMessageRead, dismissSlow, dismissAll, activityLoading, reloadActivity: loadActivity }) : (
      <Drawer
        title={`重要通知${count > 0 ? `（${count}）` : ''}`}
        open={open}
        onClose={() => setOpen(false)}
        width={460}
        extra={
          <Space size={4}>
            {count > 0 && (
              <Button size="small" type="text" onClick={dismissAll}>
                清空全部
              </Button>
            )}
            <Button size="small" icon={<ReloadOutlined />} loading={activityLoading} onClick={() => void loadActivity()}>
              刷新
            </Button>
          </Space>
        }
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          {slow && <Alert type="warning" showIcon message="服务器响应较慢" description="正在自动降低状态查询频率，请稍候。"
            action={<Button size="small" type="text" icon={<CloseOutlined />} aria-label="清理慢响应通知" title="清理通知" onClick={dismissSlow} />} />}
          {isAdmin && <ErrorNotice error={activityError} retry={loadActivity} />}

          {siteMessages.length > 0 && (
            <div className="notification-card-list">
              {siteMessages.map(item => (
                <article key={`msg-${item.id}`} className={`notification-card ${item.level === 'warning' ? 'is-failed' : 'is-running'}`}>
                  <div className="notification-card-head">
                    <Space size={6} wrap>
                      <Tag color={item.level === 'warning' ? 'red' : item.level === 'important' ? 'gold' : 'blue'} style={{ marginInlineEnd: 0 }}>
                        {item.level === 'warning' ? '紧急提醒' : item.level === 'important' ? '重要公告' : '站内信'}
                      </Tag>
                      <strong className="notification-card-title">{item.title}</strong>
                    </Space>
                    <Space size={4}>
                      {item.created_at && <span className="notification-card-time">{formatJobTime(item.created_at)}</span>}
                      <Button type="text" size="small" className="notification-card-close" icon={<CloseOutlined />}
                        aria-label={`标记${item.title}已读`} title="标记已读" onClick={() => markSiteMessageRead(item.id)} />
                    </Space>
                  </div>
                  {(item.sender_name || item.scope_label) && (
                    <div className="notification-card-scope">
                      {[item.sender_name && `发送人：${item.sender_name}`, item.scope_label].filter(Boolean).join(' · ')}
                    </div>
                  )}
                  <Typography.Paragraph className="notification-card-detail" style={{ marginBottom: 0, whiteSpace: 'pre-wrap' }}>
                    {item.content}
                  </Typography.Paragraph>
                  <div className="notification-card-actions">
                    {item.href ? (
                      <Button size="small" type="primary" onClick={() => { markSiteMessageRead(item.id); setOpen(false); window.location.hash = item.href }}>
                        前往查看
                      </Button>
                    ) : <span />}
                    <Button size="small" onClick={() => markSiteMessageRead(item.id)}>
                      标记已读
                    </Button>
                  </div>
                </article>
              ))}
            </div>
          )}

          {templateNotices.length > 0 && (
            <div className="notification-card-list">
              {templateNotices.map(item => (
                <article key={`tpl-${item.id}`} className="notification-card is-running">
                  <div className="notification-card-head">
                    <Space size={6} wrap>
                      <Tag color={item.kind === 'submitted_template' ? 'orange' : 'blue'} style={{ marginInlineEnd: 0 }}>
                        {noticeLabel(item)}
                      </Tag>
                      <strong className="notification-card-title">{item.title}</strong>
                    </Space>
                    <Space size={4}>
                      {item.created_at && <span className="notification-card-time">{formatJobTime(item.created_at)}</span>}
                      <Button type="text" size="small" className="notification-card-close" icon={<CloseOutlined />}
                        aria-label={`清理${item.title}通知`} title="清理通知" onClick={() => dismissOne(item)} />
                    </Space>
                  </div>
                  {item.scope && <div className="notification-card-scope">{item.scope}</div>}
                  {item.detail && (
                    <Typography.Paragraph className="notification-card-detail" type="secondary" style={{ marginBottom: 0 }}>
                      {item.detail}
                    </Typography.Paragraph>
                  )}
                  <div className="notification-card-actions">
                    <Button
                      size="small"
                      type="primary"
                      onClick={() => {
                        setOpen(false)
                        window.location.hash = item.href
                      }}
                    >
                      {item.action_label || '一键进入制卡'}
                    </Button>
                  </div>
                </article>
              ))}
            </div>
          )}

          {visibleJobs.length > 0 ? (
            <div className="notification-card-list">
              {visibleJobs.map(job => {
                const detail = jobDetailText(job)
                const projectName = job.project_id ? examNames.get(job.project_id) : ''
                const percent =
                  job.status === 'running' && job.progress_total
                    ? Math.round((100 * (job.progress_current || 0)) / job.progress_total)
                    : null
                return (
                  <article key={job.id} className={`notification-card is-${job.status || 'pending'}`}>
                    <div className="notification-card-head">
                      <Space size={6} wrap>
                        <Tag color={jobStatusColor(job.status)} style={{ marginInlineEnd: 0 }}>
                          {jobStatusLabel(job.status)}
                        </Tag>
                        <strong className="notification-card-title">{jobKindLabel(job.kind)}</strong>
                      </Space>
                      <Space size={4}>
                        {job.created_at && <span className="notification-card-time">{formatJobTime(job.created_at)}</span>}
                        <Button
                          type="text"
                          size="small"
                          className="notification-card-close"
                          icon={<CloseOutlined />}
                          aria-label={`清理${jobKindLabel(job.kind)}通知`}
                          title="清理通知"
                          onClick={() => dismissOne(job)}
                        />
                      </Space>
                    </div>
                    {projectName && <div className="notification-card-scope">考试项目：{projectName}</div>}
                    {detail && (
                      <Typography.Paragraph
                        className="notification-card-detail"
                        type={job.status === 'failed' ? 'danger' : 'secondary'}
                        style={{ marginBottom: 0 }}
                      >
                        {detail}
                      </Typography.Paragraph>
                    )}
                    {percent !== null && <Progress percent={percent} size="small" status="active" style={{ margin: 0 }} />}
                    <div className="notification-card-actions">
                      <a href={jobTargetHref(job)} className="notification-card-link" onClick={() => setOpen(false)}>
                        <span>前往查看</span>
                        <RightOutlined />
                      </a>
                      {job.status === 'failed' && !job.cancelled_by_deletion && (
                        <Button
                          size="small"
                          loading={retryingId === job.id}
                          disabled={!!retryingId && retryingId !== job.id}
                          onClick={() => void retryJob(job)}
                        >
                          重试任务
                        </Button>
                      )}
                    </div>
                  </article>
                )
              })}
            </div>
          ) : (
            !activityLoading && count === 0 && !activityError && (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无通知" />
            )
          )}
        </Space>
      </Drawer>
      )}
      <span className="sr-only" aria-live="polite" data-notification-count={count} />
    </NotificationsContext.Provider>
  )
}

export function WorkspaceNotificationButton({ compact = false, onlyWhenActive = false }: { compact?: boolean; onlyWhenActive?: boolean }) {
  const { slow, jobs, templateNotices, siteMessages, setOpen } = useWorkspaceNotifications()
  const count = jobs.length + templateNotices.length + siteMessages.length + (slow ? 1 : 0)
  if (onlyWhenActive && count === 0) return null
  return (
    <Button
      size={compact ? 'small' : 'middle'}
      className={count > 0 ? 'topbar-notify-btn has-count' : 'topbar-notify-btn'}
      icon={<BellOutlined />}
      aria-label={count > 0 ? `通知（${count} 条）` : '通知'}
      onClick={() => setOpen(true)}
    >
      <span>{compact && slow ? '服务较慢' : '通知'}</span>
      {count > 0 && <span className="topbar-notify-count">{count > 99 ? '99+' : count}</span>}
    </Button>
  )
}
