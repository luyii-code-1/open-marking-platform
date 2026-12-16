import { useCallback, useEffect, useState } from 'react'
import {
  CopyOutlined,
  DeleteOutlined,
  DownloadOutlined,
  HistoryOutlined,
  ReloadOutlined,
  RollbackOutlined,
} from '@ant-design/icons'
import {
  App,
  Card,
  Col,
  Form,
  Input,
  InputNumber,
  Popconfirm,
  Row,
  Select,
  Space,
  Statistic,
  Switch,
  Table,
  Tag,
  Typography,
} from 'antd'
import { request, requestBlob, send } from './api'
import { Button } from './Button'
import { ErrorNotice } from './ErrorNotice'
import { useUnsavedChanges } from './useNavigation'

const { Text } = Typography

type VersionSettings = {
  pdf_stamp_enabled: boolean
  record_pdf_export_snapshot: boolean
  max_auto_snapshots_per_target: number
  pdf_stamp_prefix: string
}

type SnapshotStats = {
  total: number
  export_pdf: number
  publish: number
  manual: number
  save: number
  other: number
}

type GlobalSnapshotItem = {
  id: string
  version_code?: string
  scope: 'template' | 'teacher'
  target_id: string
  group_id?: string | null
  version_number: number
  label?: string
  trigger: string
  actor_name?: string
  created_at?: number
  name?: string
  paper?: string
  sides?: number
  question_count?: number
  total_points?: number
  project_name?: string
  subject_name?: string
  group_name?: string
  target_status?: string
  target_exists?: boolean
}

const DEFAULT_SETTINGS: VersionSettings = {
  pdf_stamp_enabled: true,
  record_pdf_export_snapshot: true,
  max_auto_snapshots_per_target: 50,
  pdf_stamp_prefix: '',
}

const TRIGGER_META: Record<string, { label: string; color: string }> = {
  export_pdf: { label: '导出 PDF', color: 'purple' },
  publish: { label: '审查发布', color: 'green' },
  manual: { label: '手动快照', color: 'blue' },
  save: { label: '自动保存', color: 'default' },
  submit: { label: '推送审核', color: 'cyan' },
  approve: { label: '审核通过', color: 'green' },
  adopt: { label: '采用到考试', color: 'geekblue' },
  restore_backup: { label: '恢复前备份', color: 'orange' },
}

const TARGET_STATUS_LABEL: Record<string, string> = {
  draft: '草稿',
  published: '已发布',
  superseded: '已替代',
  submitted: '待审核',
  reviewing: '审核中',
  approved: '已审核',
  rejected: '已退回',
}

function formatTime(ts?: number): string {
  if (!ts) return '—'
  const d = new Date(ts * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function displayCode(item: GlobalSnapshotItem): string {
  return item.version_code || item.id.replace(/-/g, '').slice(0, 8).toUpperCase()
}

export default function TemplateVersionSettings() {
  const { message } = App.useApp()

  const [savedSettings, setSavedSettings] = useState<VersionSettings | null>(null)
  const [draft, setDraft] = useState<VersionSettings>(DEFAULT_SETTINGS)
  const [stats, setStats] = useState<SnapshotStats | null>(null)
  const [settingsLoading, setSettingsLoading] = useState(true)
  const [settingsError, setSettingsError] = useState('')
  const [saving, setSaving] = useState(false)
  const [pruning, setPruning] = useState(false)

  const [query, setQuery] = useState('')
  const [appliedQuery, setAppliedQuery] = useState('')
  const [scopeFilter, setScopeFilter] = useState('')
  const [triggerFilter, setTriggerFilter] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [items, setItems] = useState<GlobalSnapshotItem[]>([])
  const [total, setTotal] = useState(0)
  const [listLoading, setListLoading] = useState(false)
  const [listError, setListError] = useState('')
  const [busyId, setBusyId] = useState('')

  const dirty =
    !!savedSettings &&
    (draft.pdf_stamp_enabled !== savedSettings.pdf_stamp_enabled ||
      draft.record_pdf_export_snapshot !== savedSettings.record_pdf_export_snapshot ||
      draft.max_auto_snapshots_per_target !== savedSettings.max_auto_snapshots_per_target ||
      draft.pdf_stamp_prefix.trim() !== savedSettings.pdf_stamp_prefix)

  useUnsavedChanges(dirty)

  const loadSettings = useCallback(async () => {
    setSettingsLoading(true)
    setSettingsError('')
    try {
      const res = await request<{ settings: VersionSettings; stats: SnapshotStats }>(
        '/system/template-versions/settings',
        { cache: 'no-store' },
      )
      setSavedSettings(res.settings)
      setDraft(res.settings)
      setStats(res.stats)
    } catch (e) {
      setSettingsError((e as Error).message)
    } finally {
      setSettingsLoading(false)
    }
  }, [])

  const loadSnapshots = useCallback(async () => {
    setListLoading(true)
    setListError('')
    try {
      const params = new URLSearchParams()
      if (appliedQuery.trim()) params.set('q', appliedQuery.trim())
      if (scopeFilter) params.set('scope', scopeFilter)
      if (triggerFilter) params.set('trigger', triggerFilter)
      params.set('limit', String(pageSize))
      params.set('offset', String((page - 1) * pageSize))
      const res = await request<{ items: GlobalSnapshotItem[]; total: number }>(
        `/system/template-versions/snapshots?${params.toString()}`,
        { cache: 'no-store' },
      )
      setItems(Array.isArray(res.items) ? res.items : [])
      setTotal(Number(res.total || 0))
    } catch (e) {
      setListError((e as Error).message)
    } finally {
      setListLoading(false)
    }
  }, [appliedQuery, scopeFilter, triggerFilter, page, pageSize])

  useEffect(() => {
    void loadSettings()
  }, [loadSettings])

  useEffect(() => {
    void loadSnapshots()
  }, [loadSnapshots])

  async function handleSaveSettings() {
    if (!dirty || saving) return
    setSaving(true)
    setSettingsError('')
    try {
      const payload: VersionSettings = {
        ...draft,
        pdf_stamp_prefix: draft.pdf_stamp_prefix.trim(),
      }
      const res = await send<{ settings: VersionSettings; stats: SnapshotStats }>(
        '/system/template-versions/settings',
        payload,
        'PUT',
      )
      setSavedSettings(res.settings)
      setDraft(res.settings)
      setStats(res.stats)
      message.success('题卡版本与导出标识设置已保存')
    } catch (e) {
      setSettingsError((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  async function handlePruneOldSaves() {
    if (pruning) return
    setPruning(true)
    try {
      const res = await send<{ deleted: number }>('/system/template-versions/snapshots/prune', {
        older_than_days: 30,
        include_manual: false,
      })
      message.success(`已清理 ${res.deleted} 条 30 天前的自动保存快照（导出与发布里程碑已保留）`)
      await Promise.all([loadSettings(), loadSnapshots()])
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setPruning(false)
    }
  }

  async function handleDownloadPdf(item: GlobalSnapshotItem) {
    if (busyId) return
    setBusyId(item.id)
    try {
      const blob = await requestBlob(`/system/template-versions/snapshots/${item.id}/pdf?inline=1`)
      const url = URL.createObjectURL(blob)
      window.open(url, '_blank', 'noopener,noreferrer')
      setTimeout(() => URL.revokeObjectURL(url), 120000)
      message.info('已在新标签页打开快照 PDF 预览；正式印刷版请由管理员在考试发布题卡后导出，避免版本误差。')
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusyId('')
    }
  }

  async function handleRestore(item: GlobalSnapshotItem) {
    if (busyId) return
    setBusyId(item.id)
    try {
      const res = await send<{ mode: string; template?: { name?: string }; teacher_template?: { name?: string } }>(
        `/system/template-versions/snapshots/${item.id}/restore`,
        {},
      )
      const code = displayCode(item)
      if (res.mode === 'as_new_teacher_copy') {
        message.success(`已将 #${code} 恢复为新的教师题卡草稿「${res.teacher_template?.name || item.name}」`)
      } else {
        message.success(`已将 #${code} 恢复为题卡组内的新增可编辑草稿，原精确坐标已保留`)
      }
      await Promise.all([loadSettings(), loadSnapshots()])
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusyId('')
    }
  }

  async function handleDelete(item: GlobalSnapshotItem) {
    if (busyId) return
    setBusyId(item.id)
    try {
      await send(`/system/template-versions/snapshots/${item.id}`, undefined, 'DELETE')
      message.success(`已删除版本记录 #${displayCode(item)}`)
      await Promise.all([loadSettings(), loadSnapshots()])
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusyId('')
    }
  }

  async function copyCode(code: string) {
    try {
      await navigator.clipboard.writeText(code)
      message.success(`已复制标识码 ${code}`)
    } catch {
      message.info(`标识码：${code}`)
    }
  }

  const stampPreview = [
    draft.pdf_stamp_prefix.trim(),
    'r2v3-a1b2c3d4',
  ]
    .filter(Boolean)
    .join('-')

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card
        title={
          <Space size={8}>
            <HistoryOutlined />
            <span>PDF 导出标识与版本留存策略</span>
          </Space>
        }
        loading={settingsLoading}
        extra={
          <Popconfirm
            title="清理 30 天前的自动保存快照？"
            description="仅清理自动保存记录；导出 PDF、审查发布与手动快照均会完整保留。"
            okText="确认清理"
            cancelText="取消"
            onConfirm={() => void handlePruneOldSaves()}
          >
            <Button size="small" loading={pruning}>
              清理旧自动保存
            </Button>
          </Popconfirm>
        }
      >
        <ErrorNotice error={settingsError} retry={loadSettings} />
        {stats && (
          <Row gutter={16} style={{ marginBottom: 16 }}>
            <Col xs={12} sm={6}>
              <Statistic title="版本记录总数" value={stats.total} />
            </Col>
            <Col xs={12} sm={6}>
              <Statistic title="PDF 导出快照" value={stats.export_pdf} />
            </Col>
            <Col xs={12} sm={6}>
              <Statistic title="正式发布快照" value={stats.publish} />
            </Col>
            <Col xs={12} sm={6}>
              <Statistic title="自动保存快照" value={stats.save} />
            </Col>
          </Row>
        )}

        <Form layout="vertical" onFinish={() => void handleSaveSettings()} style={{ maxWidth: 640 }}>
          <Form.Item
            label="导出 PDF 附带页底版本标识"
            extra="在每页底部安全白边居中印制紧凑的短 Commit 风格版次标识（如 r2v3-a1b2c3d4，远离四角定位块，不影响扫描识读），同时写入 PDF 文件属性。"
          >
            <Switch
              checked={draft.pdf_stamp_enabled}
              onChange={checked => setDraft(prev => ({ ...prev, pdf_stamp_enabled: checked }))}
            />
          </Form.Item>

          <Form.Item
            label="导出 PDF 时自动保存受保护快照"
            extra="每次从制版工作台或教师制卡导出 PDF 时留存一份受保护快照，避免后续误操作或自动排版后丢失印出纸质卷对应的精确坐标。"
          >
            <Switch
              checked={draft.record_pdf_export_snapshot}
              onChange={checked => setDraft(prev => ({ ...prev, record_pdf_export_snapshot: checked }))}
            />
          </Form.Item>

          <Form.Item label="标识前缀（选填）" extra="例如填写学校或年级简称，留空则直接以「版次标识：…」开头。">
            <Input
              maxLength={24}
              allowClear
              placeholder="例如：高三联考"
              value={draft.pdf_stamp_prefix}
              onChange={e => setDraft(prev => ({ ...prev, pdf_stamp_prefix: e.target.value }))}
            />
          </Form.Item>

          {draft.pdf_stamp_enabled && (
            <div
              style={{
                padding: '6px 12px',
                marginBottom: 16,
                background: '#fafafa',
                border: '1px dashed #d9d9d9',
                borderRadius: 6,
                textAlign: 'center',
              }}
            >
              <Text type="secondary" style={{ fontSize: 12 }}>
                页底印字示例：{stampPreview}
              </Text>
            </div>
          )}

          <Form.Item
            label="单张题卡自动保存快照上限（10–200）"
            extra="超出上限时仅按时间淘汰最早的「自动保存」记录，导出 PDF、发布和手动快照不受此上限影响。"
          >
            <InputNumber
              min={10}
              max={200}
              precision={0}
              value={draft.max_auto_snapshots_per_target}
              onChange={v =>
                setDraft(prev => ({
                  ...prev,
                  max_auto_snapshots_per_target: typeof v === 'number' ? Math.max(10, Math.min(200, v)) : 50,
                }))
              }
            />
          </Form.Item>

          <Button type="primary" htmlType="submit" loading={saving} disabled={!dirty}>
            保存设置
          </Button>
        </Form>
      </Card>

      <Card
        title="题卡版本与 PDF 导出记录"
        extra={
          <Button icon={<ReloadOutlined />} loading={listLoading} onClick={() => void loadSnapshots()}>
            刷新
          </Button>
        }
      >
        <Space wrap style={{ marginBottom: 12, width: '100%' }}>
          <Input.Search
            allowClear
            style={{ width: 320 }}
            placeholder="按 8 位标识码（如 A1B2C3D4）、题卡名或操作人搜索"
            value={query}
            onChange={e => {
              const next = e.target.value
              setQuery(next)
              if (!next) {
                setAppliedQuery('')
                setPage(1)
              }
            }}
            onSearch={val => {
              setAppliedQuery(val)
              setPage(1)
            }}
          />
          <Select
            style={{ width: 140 }}
            value={scopeFilter}
            onChange={val => {
              setScopeFilter(val)
              setPage(1)
            }}
            options={[
              { value: '', label: '全部来源' },
              { value: 'template', label: '考试题卡' },
              { value: 'teacher', label: '教师制卡' },
            ]}
          />
          <Select
            style={{ width: 150 }}
            value={triggerFilter}
            onChange={val => {
              setTriggerFilter(val)
              setPage(1)
            }}
            options={[
              { value: '', label: '全部记录类型' },
              { value: 'export_pdf', label: '导出 PDF' },
              { value: 'publish', label: '审查发布' },
              { value: 'manual', label: '手动快照' },
              { value: 'save', label: '自动保存' },
              { value: 'submit', label: '推送审核' },
              { value: 'approve', label: '审核通过' },
              { value: 'adopt', label: '采用到考试' },
              { value: 'restore_backup', label: '恢复前备份' },
            ]}
          />
        </Space>

        <ErrorNotice error={listError} retry={loadSnapshots} />

        <Table<GlobalSnapshotItem>
          rowKey="id"
          size="small"
          loading={listLoading}
          dataSource={items}
          scroll={{ x: 960 }}
          pagination={{
            current: page,
            pageSize,
            total,
            showSizeChanger: true,
            showTotal: t => `共 ${t} 条记录`,
            onChange: (nextPage, nextSize) => {
              setPage(nextPage)
              setPageSize(nextSize)
            },
          }}
          columns={[
            {
              title: '版次与标识码',
              width: 220,
              render: (_, item) => {
                const code = displayCode(item)
                const meta = TRIGGER_META[item.trigger] || { label: item.trigger || '记录', color: 'default' }
                return (
                  <Space direction="vertical" size={4}>
                    <Space size={4} wrap>
                      <Tag color="geekblue" style={{ marginInlineEnd: 0 }}>
                        v{item.version_number}
                      </Tag>
                      <Tag
                        style={{ marginInlineEnd: 0, fontFamily: 'monospace', cursor: 'pointer' }}
                        onClick={() => void copyCode(code)}
                      >
                        #{code} <CopyOutlined />
                      </Tag>
                      <Tag color={meta.color} style={{ marginInlineEnd: 0 }}>
                        {meta.label}
                      </Tag>
                    </Space>
                    {item.label && (
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        {item.label}
                      </Text>
                    )}
                  </Space>
                )
              },
            },
            {
              title: '题卡与归属',
              render: (_, item) => (
                <Space direction="vertical" size={2}>
                  <Space size={6} wrap>
                    <Text strong>{item.name || '未命名题卡'}</Text>
                    <Tag style={{ marginInlineEnd: 0 }}>
                      {item.scope === 'teacher' ? '教师制卡' : '考试题卡'}
                    </Tag>
                    {item.target_exists ? (
                      <Tag color="processing" style={{ marginInlineEnd: 0 }}>
                        {TARGET_STATUS_LABEL[item.target_status || ''] || item.target_status || '在用'}
                      </Tag>
                    ) : (
                      <Tag color="default" style={{ marginInlineEnd: 0 }}>
                        原卡已删
                      </Tag>
                    )}
                  </Space>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {[item.project_name, item.subject_name, item.group_name].filter(Boolean).join(' / ') ||
                      `ID: ${item.target_id.slice(0, 8)}`}
                  </Text>
                </Space>
              ),
            },
            {
              title: '规格',
              width: 150,
              render: (_, item) => (
                <Text type="secondary" style={{ fontSize: 12 }}>
                  {item.paper || 'A4'} {item.sides || 2}面 · {item.question_count ?? 0}题 / {item.total_points ?? 0}分
                </Text>
              ),
            },
            {
              title: '操作人 / 时间',
              width: 170,
              render: (_, item) => (
                <Space direction="vertical" size={2}>
                  <Text style={{ fontSize: 12 }}>{item.actor_name || '系统'}</Text>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {formatTime(item.created_at)}
                  </Text>
                </Space>
              ),
            },
            {
              title: '操作',
              width: 240,
              render: (_, item) => (
                <Space size={4}>
                  <Button
                    size="small"
                    icon={<DownloadOutlined />}
                    loading={busyId === item.id}
                    disabled={!!busyId && busyId !== item.id}
                    onClick={() => void handleDownloadPdf(item)}
                  >
                    PDF
                  </Button>
                  <Popconfirm
                    title={
                      item.scope === 'teacher'
                        ? '恢复为新的教师题卡草稿？'
                        : '在所属题卡组恢复为新草稿？'
                    }
                    description="将保留此快照的精确区域坐标（不启用自动重排），且不影响当前线上正式版。"
                    okText="确认恢复"
                    cancelText="取消"
                    onConfirm={() => void handleRestore(item)}
                  >
                    <Button
                      size="small"
                      icon={<RollbackOutlined />}
                      loading={busyId === item.id}
                      disabled={!!busyId && busyId !== item.id}
                    >
                      恢复草稿
                    </Button>
                  </Popconfirm>
                  <Popconfirm
                    title={`删除版本记录 #${displayCode(item)}？`}
                    description="删除后无法通过此标识码还原该快照，不影响现行题卡。"
                    okText="确认删除"
                    cancelText="取消"
                    onConfirm={() => void handleDelete(item)}
                  >
                    <Button
                      size="small"
                      danger
                      icon={<DeleteOutlined />}
                      loading={busyId === item.id}
                      disabled={!!busyId && busyId !== item.id}
                    />
                  </Popconfirm>
                </Space>
              ),
            },
          ]}
        />
      </Card>
    </Space>
  )
}
