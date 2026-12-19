import { bjtDateTime } from './beijingTime'
import { useMemo, useState } from 'react'
import { Alert, Card, Input, InputNumber, Modal, Radio, Select, Space, Tag, Tooltip, Typography } from 'antd'
import { Table } from './DataTable'
import { Button } from './Button'
import { useResource, type Row } from './api'

type LogView = 'audit' | 'review' | 'requests' | 'scanner' | 'user_agents'
type Filters = {
  q: string
  actor: string
  object_id: string
  kind: string
  action: string
  status: number | null
  device_id: string
  level: string
  role: string
}

const emptyFilters: Filters = {
  q: '',
  actor: '',
  object_id: '',
  kind: '',
  action: '',
  status: null,
  device_id: '',
  level: '',
  role: '',
}

const ACTION_LABELS: Record<string, string> = {
  create: '新建',
  update: '修改',
  delete: '删除',
  publish: '发布',
  unassign: '退回未分配',
  pair: '配页入库',
  restore: '恢复',
  revoke: '取消授权',
  approve: '审核通过',
  reject: '审核退回',
  adopt: '采用到考试',
  submit: '提交审核',
  'assignments.allocation-mode': '切换分配模式',
  'review.score': '提交评分',
  'review.regrade': '发回重评',
  'review.regrade-request': '教师发起重阅',
  'review.change': '修改评分',
  'review.restore': '恢复历史分',
  'review.batch.regrade': '批量回评',
  'review.batch.change': '批量改分',
  'review.batch.restore': '恢复历史评分批次',
  'review.force-final': '核定采用分',
  'review.batch.force': '批量核定采用分',
  'review.reset-round': '重置评次',
  'review.reset-answer': '整题重置',
  'review.batch.reset_round': '批量重置评次',
  'review.batch.reset_answer': '批量整题重置',
  'review.withdraw-arbitration': '撤回待评仲裁',
  'review.sync-scoring-mode': '同步分点模式',
  workbench_admit_sheet: '纠错工作台核对入库',
  submission_reassign_candidate: '纠正易名登记（改绑考生）',
  submission_swap_candidates: '双卷互换考生绑定',
  batch_delete_submissions: '批量删除未批阅答卷',
  scanner_edit_admitted_page: '扫描端更正已入库页',
}

const KIND_LABELS: Record<string, string> = {
  projects: '考试项目',
  subjects: '学科',
  groups: '题卡',
  grades: '年级',
  classes: '班级',
  students: '学生',
  users: '账号',
  'teacher-profiles': '教师档案',
  templates: '题卡版式',
  'teacher-templates': '教师制卡',
  'template-snapshots': '题卡快照',
  'template-version-settings': '题卡版本设置',
  'template-library': '题卡模板库',
  assignments: '阅卷分配',
  tasks: '阅卷任务',
  submissions: '答卷',
  'scan-batches': '扫描批次',
  pages: '扫描页',
  'page-alignments': '人工定位校正',
  'answer-slices': '切题切片',
  exceptions: '异常卷',
  'score-conversions': '赋分方案',
  'room-tags': '考场标签',
  tags: '标签规则',
  'scanner-devices': '扫描设备',
  'scanner-sessions': '扫描会话',
  'scanner-pairings': '设备配对',
  'scanner-downloads': '客户端下载',
  'scanner-reviews': '扫描复核',
  'scanner-upload-intents': '扫描上传任务',
  'storage-connections': '存储连接',
  'storage-assets': '存储文件',
  assets: '素材图片',
  jobs: '后台任务',
  archives: '归档包',
  feedback: '意见反馈',
  'site-messages': '站内信',
  'site-title': '站点标题',
  'site-domains': '站点域名',
  'login-footer': '登录页配置',
  'oauth-clients': 'OAuth 客户端',
  'oauth-tokens': 'OAuth 令牌',
}

const SCANNER_EVENT_LABELS: Record<string, string> = {
  client_started: '客户端启动',
  connection_failed: '连接失败',
  capture_started: '开始扫描',
  capture_progress: '扫描进度',
  capture_completed: '扫描完成',
  capture_stopped: '停止扫描',
  capture_auto_stopped: '纸张致命错误自动停纸',
  capture_failed: '采集失败',
  recognition_completed: '本地识读完成',
  recognition_failed: '本地识读失败',
  upload_started: '开始上传',
  upload_completed: '上传完成',
  upload_failed: '上传失败',
}

const SCANNER_REASON_LABELS: Record<string, string> = {
  device_not_selected: '未选择扫描仪',
  device_offline: '扫描仪离线',
  device_busy: '扫描仪繁忙',
  paper_jam: '卡纸',
  no_pages: '进纸器无纸',
  timeout: '等待超时',
  cancelled: '已取消',
  driver_error: '驱动错误',
  disk_write_error: '本地写盘或入队失败',
  missing_binding: '缺少版式绑定',
  missing_qr: '未识别二维码',
  wrong_paper: '二维码与题卡不符',
  multiple_qr: '检测到多个二维码',
  missing_markers: '四角定位方块缺失',
  low_resolution: '分辨率不足',
  low_dpi: '分辨率不足',
  blur: '图像模糊',
  blurry: '图像模糊',
  too_large: '文件过大',
  recognition_error: '识读引擎失败',
  candidate_issue: '考号填涂或重号异常',
  fatal_paper_error: '纸张致命错误停纸',
  offline: '网络离线',
  server_rejected: '服务端拒收',
  upload_error: '上传失败',
  storage_error: '对象存储写入失败',
  transient_error: '服务端暂时繁忙',
}

const ROLE_LABELS: Record<string, string> = {
  admin: '系统管理员',
  manager: '管理教师',
  teacher: '阅卷教师',
}

function describeAction(action?: string): string {
  if (!action) return '—'
  if (ACTION_LABELS[action]) return ACTION_LABELS[action]
  if (action.startsWith('review.')) return `阅卷操作（${action.slice(7)}）`
  return action
}

function describeKind(kind?: string): string {
  if (!kind) return '系统记录'
  return KIND_LABELS[kind] || kind
}

function summarizeUA(ua?: string): string {
  if (!ua) return '—'
  const lower = ua.toLowerCase()
  const os = lower.includes('windows')
    ? 'Windows'
    : lower.includes('iphone') || lower.includes('ipad')
      ? 'iOS'
      : lower.includes('android')
        ? 'Android'
        : lower.includes('mac os')
          ? 'macOS'
          : lower.includes('linux')
            ? 'Linux'
            : '其他系统'
  const browser = lower.includes('micromessenger')
    ? '微信'
    : lower.includes('edg/')
      ? 'Edge'
      : lower.includes('chrome/')
        ? 'Chrome'
        : lower.includes('firefox/')
          ? 'Firefox'
          : lower.includes('safari/')
            ? 'Safari'
            : lower.includes('omp') || lower.includes('python')
              ? '客户端/工具'
              : '浏览器'
  return `${os} · ${browser}`
}

function formatTs(ts?: number | string | null): string { return ts ? bjtDateTime(ts) : '—' }

export function AuditLog({ objectId = '' }: { objectId?: string }) {
  const initial = { ...emptyFilters, object_id: objectId }
  const [view, setView] = useState<LogView>(objectId ? 'review' : 'audit')
  const [draft, setDraft] = useState<Filters>(initial)
  const [applied, setApplied] = useState<Filters>(initial)
  const [before, setBefore] = useState<number | string | undefined>()
  const [history, setHistory] = useState<(number | string)[]>([])
  const [detail, setDetail] = useState<Row | null>(null)

  const query = new URLSearchParams({
    limit: '50',
    ...(applied.q.trim() ? { q: applied.q.trim() } : {}),
    ...(before !== undefined ? { before: String(before) } : {}),
    ...(applied.actor.trim() ? { actor: applied.actor.trim() } : {}),
    ...(applied.object_id.trim() ? { object_id: applied.object_id.trim() } : {}),
    ...(view === 'review' ? { review: 'true' } : {}),
    ...(view === 'audit' && applied.kind ? { kind: applied.kind } : {}),
    ...(view === 'audit' && applied.action ? { action: applied.action } : {}),
    ...(view === 'requests' && applied.status ? { status: String(applied.status) } : {}),
    ...(view === 'scanner' && applied.device_id ? { device_id: applied.device_id } : {}),
    ...(view === 'scanner' && applied.level ? { level: applied.level } : {}),
  })

  const endpoint =
    view === 'requests'
      ? `/system/requests?${query}`
      : view === 'scanner'
        ? `/scanner/diagnostic-logs?${query}`
        : view === 'user_agents'
          ? null
          : `/system/audit?${query}`

  const resource = useResource<{
    items: Row[]
    total?: number
    next_before?: number | null
    next_cursor?: string | null
    writer_errors?: number
  }>(endpoint, { items: [], next_before: null, next_cursor: null }, { live: false })

  const uaResource = useResource<Row[]>(view === 'user_agents' ? '/users/user-agents' : null, [], { live: false })
  const devicesResource = useResource<Row[]>(view === 'scanner' ? '/scanner/devices' : null, [], { live: false })

  const filteredUAs = useMemo(() => {
    const term = applied.q.trim().toLowerCase()
    return uaResource.data.filter(row => {
      if (applied.role && row.role !== applied.role) return false
      if (!term) return true
      return [row.name, row.username, row.last_user_agent, ROLE_LABELS[row.role] || row.role]
        .filter(Boolean)
        .some(v => String(v).toLowerCase().includes(term))
    })
  }, [uaResource.data, applied.q, applied.role])

  function resetPage() {
    setBefore(undefined)
    setHistory([])
  }

  function applyFilters() {
    setApplied({ ...draft })
    resetPage()
  }

  function clearFilters() {
    setDraft(emptyFilters)
    setApplied(emptyFilters)
    resetPage()
  }

  const nextCursor = view === 'scanner' ? resource.data.next_cursor : resource.data.next_before

  const actorCol = {
    title: '操作人',
    width: 120,
    dataIndex: 'actor_name',
    ellipsis: true,
    render: (value: string, row: Row) => value || row.actor || '系统 / 未登录',
  }

  const columns =
    view === 'audit' || view === 'review'
      ? [
          { title: '时间', dataIndex: 'created', width: 158, render: (v: string) => <span style={{ fontVariantNumeric: 'tabular-nums' }}>{formatTs(v)}</span> },
          actorCol,
          {
            title: '操作',
            dataIndex: 'action',
            width: 128,
            render: (action: string) => (
              <Tooltip title={action}>
                <Tag color={action === 'delete' || action === 'revoke' ? 'red' : action === 'create' || action === 'publish' ? 'green' : 'blue'}>
                  {describeAction(action)}
                </Tag>
              </Tooltip>
            ),
          },
          {
            title: '业务类型',
            dataIndex: 'kind',
            width: 112,
            render: (kind: string) => (
              <Tooltip title={kind || 'system'}>
                <span>{describeKind(kind)}</span>
              </Tooltip>
            ),
          },
          {
            title: '记录编号',
            dataIndex: 'object_id',
            width: 120,
            ellipsis: true,
            render: (id: string) => (id ? <Typography.Text code style={{ fontSize: 11.5 }}>{id.slice(0, 8)}</Typography.Text> : '—'),
          },
          {
            title: '详情',
            width: 84,
            render: (_: unknown, row: Row) => (
              <Button size="small" onClick={() => setDetail(row)}>
                查看快照
              </Button>
            ),
          },
        ]
      : view === 'requests'
        ? [
            { title: '时间', dataIndex: 'created', width: 156, render: (v: string) => <span style={{ fontVariantNumeric: 'tabular-nums' }}>{formatTs(v)}</span> },
            actorCol,
            { title: '方法', dataIndex: 'method', width: 64, render: (m: string) => <Tag>{m}</Tag> },
            { title: '接口路径', dataIndex: 'route', ellipsis: true },
            { title: '状态', dataIndex: 'status', width: 66, render: (value: number) => <Tag color={value >= 400 ? 'red' : 'green'}>{value}</Tag> },
            { title: '耗时ms', dataIndex: 'duration_ms', width: 74 },
            { title: '来源 IP', dataIndex: 'peer', width: 118, ellipsis: true },
            {
              title: '终端 / UA',
              dataIndex: 'user_agent',
              width: 180,
              ellipsis: true,
              render: (ua: string) =>
                ua ? (
                  <Tooltip title={ua}>
                    <span>{summarizeUA(ua)}</span>
                  </Tooltip>
                ) : (
                  '—'
                ),
            },
          ]
        : view === 'scanner'
          ? [
              { title: '时间', dataIndex: 'occurred_at', width: 156, render: (v: number) => <span style={{ fontVariantNumeric: 'tabular-nums' }}>{formatTs(v)}</span> },
              {
                title: '扫描设备',
                width: 140,
                ellipsis: true,
                render: (_: unknown, row: Row) => row.device_label || (row.device_id ? String(row.device_id).slice(0, 8) : '—'),
              },
              {
                title: '级别',
                dataIndex: 'level',
                width: 72,
                render: (lv: string) => (
                  <Tag color={lv === 'error' ? 'red' : lv === 'warning' ? 'orange' : 'blue'}>
                    {lv === 'error' ? '错误' : lv === 'warning' ? '警告' : '信息'}
                  </Tag>
                ),
              },
              {
                title: '事件',
                dataIndex: 'event',
                width: 120,
                render: (ev: string) => SCANNER_EVENT_LABELS[ev] || ev,
              },
              {
                title: '原因',
                dataIndex: 'reason',
                width: 130,
                render: (r: string) => (r ? <Tag color="orange">{SCANNER_REASON_LABELS[r] || r}</Tag> : '—'),
              },
              {
                title: '页数 / 失败',
                width: 96,
                render: (_: unknown, row: Row) =>
                  row.pages != null || row.failed != null ? `${row.pages ?? 0} / ${row.failed ?? 0}` : '—',
              },
              {
                title: '诊断详情',
                dataIndex: 'detail',
                ellipsis: true,
                render: (d: string) => (d ? <Tooltip title={d}><span>{d}</span></Tooltip> : '—'),
              },
              { title: '版本', dataIndex: 'client_version', width: 76 },
            ]
          : [
              { title: '姓名', dataIndex: 'name', width: 110 },
              { title: '账号', dataIndex: 'username', width: 120 },
              { title: '角色', dataIndex: 'role', width: 96, render: (r: string) => <Tag color={r === 'admin' ? 'blue' : 'default'}>{ROLE_LABELS[r] || r}</Tag> },
              { title: '终端类型', width: 130, render: (_: unknown, row: Row) => <Tag>{summarizeUA(row.last_user_agent)}</Tag> },
              {
                title: '原始 User-Agent',
                dataIndex: 'last_user_agent',
                ellipsis: true,
                render: (ua: string) => (ua ? <Tooltip title={ua}><span style={{ fontSize: 12 }}>{ua}</span></Tooltip> : '暂无记录'),
              },
              { title: '最近请求时间', dataIndex: 'last_request_at', width: 162, render: (ts: number) => formatTs(ts) },
            ]

  const activeError = view === 'user_agents' ? uaResource.error : resource.error
  const activeLoading = view === 'user_agents' ? uaResource.loading : resource.loading

  return (
    <Card
      title="日志查询"
      extra={
        <Space wrap>
          <Button href="#/settings/logging">存储与保留策略</Button>
          <Button onClick={() => void (view === 'user_agents' ? uaResource.reload() : resource.reload())}>刷新</Button>
        </Space>
      }
    >
      <Space direction="vertical" style={{ width: '100%' }} size="small">
        <Radio.Group
          value={view}
          optionType="button"
          buttonStyle="solid"
          size="small"
          onChange={e => {
            const next = e.target.value as LogView
            setView(next)
            const nextFilters = { ...emptyFilters, object_id: next === 'review' ? objectId : '' }
            setDraft(nextFilters)
            setApplied(nextFilters)
            resetPage()
          }}
          options={[
            { label: '业务审计', value: 'audit' },
            { label: '阅卷操作', value: 'review' },
            { label: 'HTTP 访问', value: 'requests' },
            { label: '扫描诊断', value: 'scanner' },
            { label: '账号终端', value: 'user_agents' },
          ]}
        />

        <Space wrap size={6}>
          <Input
            size="small"
            aria-label="搜索日志"
            placeholder={
              view === 'requests'
                ? '搜索路径、来源 IP、UA 或操作人'
                : view === 'scanner'
                  ? '搜索设备、原因、角位诊断或版本号'
                  : view === 'user_agents'
                    ? '搜索姓名、账号或 User-Agent'
                    : '搜索操作人、编号或内容'
            }
            style={{ width: 230 }}
            value={draft.q}
            onPressEnter={applyFilters}
            onChange={e => setDraft(v => ({ ...v, q: e.target.value }))}
          />
          {(view === 'audit' || view === 'review' || view === 'requests') && (
            <>
              <Input
                size="small"
                aria-label="按操作人编号筛选"
                placeholder="操作人 UUID"
                value={draft.actor}
                style={{ width: 170 }}
                onChange={e => setDraft(v => ({ ...v, actor: e.target.value }))}
              />
              <Input
                size="small"
                aria-label="按记录编号筛选"
                placeholder="记录 UUID"
                value={draft.object_id}
                style={{ width: 170 }}
                onChange={e => setDraft(v => ({ ...v, object_id: e.target.value }))}
              />
            </>
          )}
          {view === 'audit' && (
            <>
              <Select
                size="small"
                allowClear
                placeholder="全部业务类型"
                style={{ width: 140 }}
                value={draft.kind || undefined}
                onChange={kind => setDraft(v => ({ ...v, kind: kind || '' }))}
                options={Object.entries(KIND_LABELS).map(([value, label]) => ({ value, label }))}
              />
              <Select
                size="small"
                allowClear
                placeholder="全部操作"
                style={{ width: 136 }}
                value={draft.action || undefined}
                onChange={action => setDraft(v => ({ ...v, action: action || '' }))}
                options={Object.entries(ACTION_LABELS).map(([value, label]) => ({ value, label }))}
              />
            </>
          )}
          {view === 'requests' && (
            <InputNumber
              size="small"
              aria-label="按HTTP状态筛选"
              placeholder="HTTP状态如403"
              min={100}
              max={599}
              style={{ width: 130 }}
              value={draft.status}
              onChange={status => setDraft(v => ({ ...v, status }))}
            />
          )}
          {view === 'scanner' && (
            <>
              <Select
                size="small"
                allowClear
                placeholder="全部扫描设备"
                style={{ width: 165 }}
                value={draft.device_id || undefined}
                onChange={device_id => setDraft(v => ({ ...v, device_id: device_id || '' }))}
                options={devicesResource.data.map(d => ({ value: d.id, label: d.label || d.id.slice(0, 8) }))}
              />
              <Select
                size="small"
                allowClear
                placeholder="全部级别"
                style={{ width: 105 }}
                value={draft.level || undefined}
                onChange={level => setDraft(v => ({ ...v, level: level || '' }))}
                options={[
                  { value: 'error', label: '错误' },
                  { value: 'warning', label: '警告' },
                  { value: 'info', label: '信息' },
                ]}
              />
            </>
          )}
          {view === 'user_agents' && (
            <Select
              size="small"
              allowClear
              placeholder="全部角色"
              style={{ width: 120 }}
              value={draft.role || undefined}
              onChange={role => setDraft(v => ({ ...v, role: role || '' }))}
              options={Object.entries(ROLE_LABELS).map(([value, label]) => ({ value, label }))}
            />
          )}
          <Button size="small" type="primary" onClick={applyFilters}>
            筛选
          </Button>
          <Button size="small" onClick={clearFilters}>
            清除
          </Button>
        </Space>

        {activeError && (
          <Alert
            type="error"
            showIcon
            message={activeError}
            action={<Button size="small" onClick={() => void (view === 'user_agents' ? uaResource.reload() : resource.reload())}>重试</Button>}
          />
        )}
        {view === 'requests' && !!resource.data.writer_errors && (
          <Alert type="warning" message={`累计 ${resource.data.writer_errors} 批访问日志写入失败，请检查服务器日志`} />
        )}

        <Table
          className="audit-compact-table"
          rowKey={row => String(row.cursor || row.id || `${row.device_id}-${row.occurred_at}`)}
          size="small"
          query=""
          exportable={false}
          columnChooser={false}
          loading={activeLoading}
          dataSource={view === 'user_agents' ? filteredUAs : resource.data.items}
          columns={columns as any}
          pagination={view === 'user_agents' ? { defaultPageSize: 30, size: 'small', showSizeChanger: true } : false}
          scroll={{ x: 860 }}
        />

        {view !== 'user_agents' && (
          <Space>
            <Button
              size="small"
              disabled={!history.length}
              onClick={() => {
                setBefore(history[history.length - 1])
                setHistory(items => items.slice(0, -1))
              }}
            >
              上一页
            </Button>
            <Button
              size="small"
              disabled={!nextCursor}
              onClick={() => {
                if (!nextCursor) return
                setHistory(items => (before !== undefined ? [...items, before] : items))
                setBefore(nextCursor)
              }}
            >
              下一页
            </Button>
            {resource.data.total != null && (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                共 {resource.data.total} 条
              </Typography.Text>
            )}
          </Space>
        )}
      </Space>

      <Modal
        title={detail ? `操作快照 · ${describeAction(detail.action)}（${describeKind(detail.kind)}）` : '操作快照'}
        open={!!detail}
        onCancel={() => setDetail(null)}
        footer={null}
        width={680}
      >
        <pre style={{ maxHeight: '60vh', overflow: 'auto', fontSize: 12, margin: 0 }}>
          {JSON.stringify(detail?.body ?? detail, null, 2)}
        </pre>
      </Modal>
    </Card>
  )
}
