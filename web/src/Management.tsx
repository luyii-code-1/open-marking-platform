import { useEffect, useState } from 'react'
import { Card, Col, Row as AntRow, Space, Statistic, Tabs, Typography } from 'antd'
import { Button } from './Button'
import { paperWorkbenchPath, readExamContext, readLocation, rememberExamContext } from './examNavigation'
import { loadPage } from './loadPage'
import { useResource } from './api'

const ScanCapture = loadPage(() => import('./ScanCapture').then(module => ({ default: module.ScanCapture })))
const SheetLookup = loadPage(() => import('./SheetLookup').then(module => ({ default: module.SheetLookup })))
const ScannerDevices = loadPage(() => import('./ScannerDevices').then(module => ({ default: module.ScannerDevices })))
const AuditLog = loadPage(() => import('./AuditLog').then(module => ({ default: module.AuditLog })))
const LogSettings = loadPage(() => import('./LogSettings'))
const StorageConnections = loadPage(() => import('./StorageConnections').then(module => ({ default: module.StorageConnections })))
const SystemStorage = loadPage(() => import('./SystemStorage').then(module => ({ default: module.SystemStorage })))
const LoginPageSettings = loadPage(() => import('./LoginPageSettings').then(module => ({ default: module.LoginPageSettings })))
const SiteTitleSettings = loadPage(() => import('./SiteTitleSettings'))
const DatabaseBackups = loadPage(() => import('./DatabaseBackups').then(module => ({ default: module.DatabaseBackups })))
const MaintenanceSettings = loadPage(() => import('./MaintenanceSettings'))
const TemplateVersionSettings = loadPage(() => import('./TemplateVersionSettings'))
const ApiOAuthSettings = loadPage(() => import('./ApiOAuthSettings'))
const DomainSettings = loadPage(() => import('./DomainSettings'))
const FeedbackSettings = loadPage(() => import('./FeedbackSettings'))
const SiteMessagesSettings = loadPage(() => import('./SiteMessagesSettings'))

export function Scans({
  groupId,
  projectId,
  anonymous = false,
  frozen = false,
  tab,
  onTab,
}: {
  groupId?: string
  projectId?: string
  anonymous?: boolean
  frozen?: boolean
  tab?: string
  onTab?: (key: string) => void
}) {
  const showSheets = Boolean(projectId && !anonymous)
  const [activeTab, setActiveTab] = useState(tab || (showSheets ? 'sheets' : 'capture'))
  const [selectedGroup, setSelectedGroup] = useState(() => groupId || readExamContext().groupId)
  const [selectedBatch, setSelectedBatch] = useState('')
  const currentTab = tab || activeTab
  const group = groupId || selectedGroup
  function openWorkbench(batchId?: string) {
    const location = readLocation(window.location.hash)
    const target = location.correction
    window.location.hash = paperWorkbenchPath({ projectId, groupId: group || undefined,
      batchId: batchId || target?.batchId, pageId: target?.pageId, submissionId: target?.submissionId,
      view: target?.submissionId ? 'admitted' : 'pending',
      returnHash: window.location.hash.replace('/scans/correct', '/scans'),
    })
  }
  useEffect(() => {
    if (currentTab === 'correct') openWorkbench()
  }, [currentTab, group, projectId])
  const overview = useResource<{
    scanned_pages_24h: number
    scanned_sheets_24h: number
    exceptions_24h: number
    resolved_24h: number
    pending_exceptions: number
  }>(
    group ? `/scanner/overview-24h?group_id=${encodeURIComponent(group)}` : '/scanner/overview-24h',
    { scanned_pages_24h: 0, scanned_sheets_24h: 0, exceptions_24h: 0, resolved_24h: 0, pending_exceptions: 0 },
  )
  function changeTab(next: string) {
    setActiveTab(next)
    onTab?.(next)
  }
  function changeGroup(next: string) {
    setSelectedGroup(next)
    setSelectedBatch('')
    if (next) rememberExamContext({ groupId: next })
  }
  const ov = overview.data
  const items = [
    ...(showSheets
      ? [
          {
            key: 'sheets',
            label: '答题卡查询与管理',
            children: (
              <SheetLookup
                key={`${projectId}:${groupId || ''}`}
                projectId={projectId!}
                groupId={groupId}
                frozen={frozen}
                onOpenRescan={() => openWorkbench()}
              />
            ),
          },
        ]
      : []),
    {
      key: 'capture',
      label: '扫描记录',
      children: (
        <ScanCapture
          groupId={groupId}
          selectedGroup={group}
          onGroupChange={changeGroup}
          selectedBatch={selectedBatch}
          onBatchChange={setSelectedBatch}
          onOpenCorrection={batchId => {
            openWorkbench(batchId)
          }}
        />
      ),
    },
  ]
  const resolvedKey = items.some(i => i.key === currentTab) ? currentTab : items[0].key
  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Card
        size="small"
        extra={
          <Button
            size="small"
            type="primary"
            href={`#/paper-workbench?${new URLSearchParams({
              ...(projectId ? { project: projectId } : {}),
              ...(group ? { group } : {}),
              ...(window.location.hash.startsWith('#/') ? { return: window.location.hash } : {}),
            })}`}
          >
            答题卡异常与易名纠错工作台
          </Button>
        }
      >
        <AntRow gutter={[16, 8]}>
          <Col xs={12} sm={6}>
            <Statistic
              title="24H 扫描"
              value={ov.scanned_pages_24h}
              suffix={<Typography.Text type="secondary" style={{ fontSize: 12 }}>页（{ov.scanned_sheets_24h} 份）</Typography.Text>}
            />
          </Col>
          <Col xs={12} sm={6}>
            <Statistic title="24H 异常" value={ov.exceptions_24h} valueStyle={{ color: ov.exceptions_24h > 0 ? '#d97706' : undefined }} suffix="项" />
          </Col>
          <Col xs={12} sm={6}>
            <Statistic title="24H 已处理" value={ov.resolved_24h} valueStyle={{ color: '#16a34a' }} suffix="项" />
          </Col>
          <Col xs={12} sm={6}>
            <Statistic title="待处理异常" value={ov.pending_exceptions} valueStyle={{ color: ov.pending_exceptions > 0 ? '#dc2626' : '#16a34a' }} suffix="项" />
          </Col>
        </AntRow>
      </Card>
      <Tabs activeKey={resolvedKey} onChange={changeTab} items={items} />
    </Space>
  )
}
export function Settings({ tab, onTab, auditObjectId }: { tab?: string; onTab?: (key: string) => void; auditObjectId?: string } = {}) {
  const items = [
    { key: 'login', label: '登录页面', children: <LoginPageSettings /> },
    { key: 'title', label: '网站标题', children: tab === 'title' ? <SiteTitleSettings /> : null },
    { key: 'domain', label: '网站域名', children: <DomainSettings /> },
    { key: 'feedback', label: '意见反馈', children: tab === 'feedback' ? <FeedbackSettings /> : null },
    { key: 'messages', label: '站内信', children: tab === 'messages' ? <SiteMessagesSettings /> : null },
    { key: 'api', label: 'API 接入', children: tab === 'api' ? <ApiOAuthSettings view="api" /> : null },
    { key: 'oauth', label: 'OAuth 授权', children: tab === 'oauth' ? <ApiOAuthSettings view="oauth" /> : null },
    { key: 'devices', label: '扫描设备', children: <ScannerDevices /> },
    { key: 'storage', label: '存储连接', children: <StorageConnections /> },
    { key: 'space', label: '存储空间与日志', children: <SystemStorage /> },
    { key: 'backups', label: '数据库备份', children: <DatabaseBackups /> },
    { key: 'maintenance', label: '维护模式', children: tab === 'maintenance' ? <MaintenanceSettings /> : null },
    { key: 'template-versions', label: '题卡版本记录', children: tab === 'template-versions' ? <TemplateVersionSettings /> : null },
    { key: 'audit', label: '日志查询与操作记录', children: <AuditLog key={auditObjectId || 'audit'} objectId={auditObjectId} /> },
    { key: 'logging', label: '日志设置', children: <LogSettings /> },
  ]
  return <Tabs className="settings-tabs" tabPosition="left" activeKey={items.some(item => item.key === tab) ? tab : 'login'} onChange={onTab} items={items} />
}
