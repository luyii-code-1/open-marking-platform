import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Alert, Drawer, Empty, Input, Modal, Pagination, Segmented, Space, Tag, Typography } from 'antd'
import { Table } from './DataTable'
import type { Paper } from './scannerRoomPages'
import { Button } from './Button'
import {
  describeHostCapabilities,
  filterAndPaginatePapers,
  paperFaces,
  preflightBatchOperation,
  type BatchOperationKind,
  type BatchPreflightItem,
  type BatchPreflightSummary,
  type DeskFace,
  type DeskFilterTab,
  type DeskPaper,
  type NormalUploadSkippedItem,
  type NormalUploadSummary,
} from './scannerWorkflow'

type Row = Record<string, any> & { id: string }

export type PaperStageInfo = {
  group: 'blocked' | 'pending' | 'uploaded' | 'excluded'
  label: string
  color: 'orange' | 'blue' | 'green' | 'default'
  actionHint: string
  detail?: string
  openPendingMatch?: boolean
}

export function formatScanTime(raw?: string) {
  if (!raw) return ''
  const text = String(raw).trim()
  const match = text.match(/(\d{2}:\d{2}:\d{2})/)
  return match ? match[1] : text.slice(-8)
}

export function describeScanPaper(paper: Paper, options: { online?: boolean; openRoster?: boolean } = {}): PaperStageInfo {
  const sides = [paper.front, paper.back].filter((r): r is Row => !!r)
  const activeSides = sides.filter(s => s.status !== 'excluded')
  const pageErrors = sides.map(s => String(s.error || '').trim()).filter(Boolean)
  const batchFrozen = sides.some(s => s.batch_status === 'frozen')
  const batchError = sides.map(s => String(s.batch_error || '').trim()).find(Boolean) || ''
  const isOpen = options.openRoster ?? sides.some(s => s.roster_mode === 'open')
  const online = options.online !== false

  if (sides.some(s => s.status === 'blocked') || batchFrozen) {
    const detail = pageErrors.join(' · ') || batchError || '请核对原图与考号'
    const serverRejected = detail.startsWith('同步被服务器拒绝')
    return {
      group: 'blocked',
      label: '需人工核对',
      color: 'orange',
      detail,
      actionHint: serverRejected ? '核对考号或学生档案后可重传' : '点击原图核对考号，或排除重扫',
    }
  }
  if (sides.length && activeSides.length === 0) {
    return { group: 'excluded', label: '已排除', color: 'default', actionHint: '原图已保留，可整张重扫' }
  }
  if (paper.duplex && (!paper.front || !paper.back)) {
    return {
      group: 'pending',
      label: paper.front ? '待收背面' : '待收正面',
      color: 'orange',
      actionHint: '补扫缺失面或核对双面顺序',
    }
  }
  if (activeSides.some(s => s.status === 'pending' && !s.recognized)) {
    return { group: 'pending', label: '正在识读', color: 'blue', actionHint: '后台识读中，请稍候' }
  }
  if (!activeSides.length) {
    return { group: 'pending', label: '等待图像', color: 'default', actionHint: '等待扫描仪返回图像' }
  }
  if (activeSides.every(s => s.status === 'uploaded' && s.batch_status === 'paired')) {
    return { group: 'uploaded', label: '服务端已确认', color: 'green', actionHint: '已入库确认，无需操作' }
  }
  const front = paper.front
  const candidate = String(front?.candidate || '')
  const openPendingMatch = !!isOpen && candidate.length > 0 && !candidate.includes('?') && front?.roster_matched === false
  if (activeSides.every(s => s.status === 'uploaded')) {
    return {
      group: 'pending',
      label: openPendingMatch ? '已传待匹配确认' : '已传待确认',
      color: 'blue',
      actionHint: '等待服务端完成配页确认',
      openPendingMatch,
    }
  }
  if (openPendingMatch) {
    return {
      group: 'pending',
      label: '待上传匹配纳入',
      color: 'blue',
      actionHint: online ? '本地快照未收录，上传后由服务端按全校库匹配纳入' : '离线暂待联网匹配，联网上传后自动收敛',
      openPendingMatch: true,
    }
  }
  return {
    group: 'pending',
    label: '待上传',
    color: 'blue',
    actionHint: online ? '核对无误后点击上传' : '已保存在本机，联网后上传',
  }
}

let thumbnailQueue=Promise.resolve()

type BatchJobItem = {
  paper_key: string
  batch_id: string
  sheet_number: number
  status: 'succeeded' | 'skipped' | 'failed'
  reason: string
}

type BatchJobState = {
  job_id: string
  job_key: string
  operation: BatchOperationKind | 'uploadNormal'
  group_id: string
  running: boolean
  completed: boolean
  total: number
  done: number
  succeeded_count: number
  skipped_count: number
  failed_count: number
  items: BatchJobItem[]
  paused_reason?: string
  scope_key?: string
  remaining_pending_count?: number
}

type Props = {
  scopeKey: string
  batchTitle: string
  batchSpec: string
  statsSummary: string
  liveLabel: string
  capturing: boolean
  syncing: boolean
  processing: boolean
  online: boolean
  groupFrozen: boolean
  anonymous: boolean
  openRoster: boolean
  papers: DeskPaper[]
  batchJob?: BatchJobState | null
  normalUpload?: NormalUploadSummary | null
  hostCaps: ReturnType<typeof describeHostCapabilities>
  scopeControl: ReactNode
  primaryActions: ReactNode
  feedbackBanner?: ReactNode
  drawerOpen: boolean
  drawerTitle: string
  onCloseDrawer: () => void
  drawerContent: ReactNode
  onOpenPaper: (paper: DeskPaper) => void
  onStartBatchOp: (operation: BatchOperationKind, items: BatchPreflightItem[], jobKey: string) => Promise<void>
  onStartNormalUpload?: (retryBatchIds?: string[]) => Promise<void>
}

const opLabels: Record<BatchOperationKind | 'uploadNormal', string> = {
  retry: '重新识别',
  sendForReview: '异常原图送人工核查',
  exclude: '排除并保留原图',
  uploadNormal: '上传正常卷',
}

function faceLabel(face?: DeskFace | null, expected = true): string {
  if (!expected) return '—'
  if (!face) return '缺面'
  if (face.excluded || face.status === 'excluded') return '已排除'
  if (face.status === 'blocked' || face.server_status === 'quarantined') return '异常'
  if (!face.recognized) return face.synced ? '服务端识别中' : '识读中'
  if (face.synced && face.linked_submission_id) return '已确认'
  if (face.synced) return '已上传'
  return '待上传'
}

function faceBadgeClass(face?: DeskFace | null): string {
  if (!face) return 'is-missing'
  if (face.excluded || face.status === 'excluded') return 'is-excluded'
  if (face.status === 'blocked' || face.server_status === 'quarantined') return 'is-blocked'
  if (face.synced && face.linked_submission_id) return 'is-done'
  return 'is-ready'
}

export function ScanDesk(p: Props) {
  const [tab, setTab] = useState<DeskFilterTab>('todo')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [selectedKeys, setSelectedKeys] = useState<string[]>([])
  const [preflight, setPreflight] = useState<BatchPreflightSummary | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [normalConfirmOpen, setNormalConfirmOpen] = useState(false)
  const [submittingBatch, setSubmittingBatch] = useState(false)
  const [jobModalOpen, setJobModalOpen] = useState(false)

  useEffect(() => {
    setSelectedKeys([])
    setPage(1)
  }, [p.scopeKey])

  useEffect(() => {
    const valid = new Set(p.papers.map(item => item.id))
    setSelectedKeys(prev => {
      const next = prev.filter(key => valid.has(key))
      return next.length === prev.length ? prev : next
    })
  }, [p.papers])

  const view = useMemo(
    () => filterAndPaginatePapers(p.papers, { tab, query: search, page, pageSize }),
    [p.papers, tab, search, page, pageSize],
  )

  useEffect(() => {
    if (view.safePage !== page) setPage(view.safePage)
  }, [view.safePage, page])

  const selectedSet = useMemo(() => new Set(selectedKeys), [selectedKeys])
  const selectedPapers = useMemo(
    () => p.papers.filter(item => selectedSet.has(item.id)),
    [p.papers, selectedSet],
  )
  const selectedFacesCount = useMemo(
    () => selectedPapers.reduce((total, item) => total + paperFaces(item).length, 0),
    [selectedPapers],
  )

  function openBatchConfirm(operation: BatchOperationKind, targetPapers: DeskPaper[]) {
    const summary = preflightBatchOperation(targetPapers, operation, {
      online: p.online,
      groupFrozen: p.groupFrozen,
      capturing: p.capturing,
      syncing: p.syncing,
    })
    setPreflight(summary)
    setConfirmOpen(true)
  }

  async function executeBatchConfirm() {
    if (!preflight || preflight.eligibleItems.length === 0 || submittingBatch) return
    setSubmittingBatch(true)
    const key = `${preflight.operation}:${p.scopeKey}:${Date.now()}:${preflight.eligibleItems.map(i => i.paperKey).join(',')}`
    try {
      await p.onStartBatchOp(preflight.operation, preflight.eligibleItems, key)
      setConfirmOpen(false)
      setPreflight(null)
      setSelectedKeys([])
      setJobModalOpen(true)
    } finally {
      setSubmittingBatch(false)
    }
  }

  async function retryFailedJobItems() {
    if (!p.batchJob || p.batchJob.running || submittingBatch) return
    if (p.batchJob.operation === 'uploadNormal') {
      const failedBatchIds = [
        ...new Set(p.batchJob.items.filter(i => i.status === 'failed').map(i => i.batch_id).filter(Boolean)),
      ]
      if (!failedBatchIds.length || !p.onStartNormalUpload) return
      setSubmittingBatch(true)
      try {
        await p.onStartNormalUpload(failedBatchIds)
      } finally {
        setSubmittingBatch(false)
      }
      return
    }
    const failedKeys = new Set(p.batchJob.items.filter(i => i.status === 'failed').map(i => i.paper_key))
    const failedPapers = p.papers.filter(item => failedKeys.has(item.id))
    if (!failedPapers.length) return
    const summary = preflightBatchOperation(failedPapers, p.batchJob.operation, {
      online: p.online,
      groupFrozen: p.groupFrozen,
      capturing: p.capturing,
      syncing: p.syncing,
    })
    if (summary.eligibleItems.length === 0) {
      setPreflight(summary)
      setConfirmOpen(true)
      return
    }
    setSubmittingBatch(true)
    try {
      const key = `${p.batchJob.operation}:retry:${Date.now()}`
      await p.onStartBatchOp(p.batchJob.operation, summary.eligibleItems, key)
    } finally {
      setSubmittingBatch(false)
    }
  }

  async function executeNormalUploadConfirm() {
    if (!p.onStartNormalUpload || submittingBatch || !p.normalUpload || p.normalUpload.uploadable_sheets === 0) return
    setSubmittingBatch(true)
    try {
      await p.onStartNormalUpload()
      setNormalConfirmOpen(false)
      setJobModalOpen(true)
    } finally {
      setSubmittingBatch(false)
    }
  }

  const pageItemKeys = view.pageItems.map(item => item.id)
  const pageAllSelected = pageItemKeys.length > 0 && pageItemKeys.every(k => selectedSet.has(k))
  const batchBusy = !!p.batchJob?.running
  const canOperateBatch = p.hostCaps.paperBatchActions && !p.capturing && !p.syncing && !batchBusy
  const uploadableNormalCount = p.normalUpload?.uploadable_sheets ?? 0
  const remainingNormalCount = p.normalUpload?.remaining_pending_sheets ?? 0
  const canNormalUploadClick =
    !!p.onStartNormalUpload &&
    p.hostCaps.normalUpload &&
    p.online &&
    !p.groupFrozen &&
    !p.capturing &&
    !p.processing &&
    !p.syncing &&
    !batchBusy &&
    (uploadableNormalCount > 0 || remainingNormalCount > 0)

  return (
    <section className="scan-workspace">
      <div className="scan-workspace-header">
        <div className="scan-workspace-top">
          <div className="scan-batch-heading">
            <h2 className="scan-batch-title" title={p.batchTitle}>{p.batchTitle}</h2>
            <span className="scan-batch-meta">
              <Tag className="scan-compact-tag">{p.batchSpec}</Tag>
              <span className="scan-stats-inline" title={p.statsSummary}>{p.statsSummary}</span>
            </span>
          </div>
          <div className="scan-workspace-actions">
            <span className={'scan-live ' + (p.capturing ? 'is-active' : '')} title={p.liveLabel}>{p.liveLabel}</span>
            <div className="scan-action-row">{p.primaryActions}</div>
          </div>
        </div>
        {p.feedbackBanner && <div className="scan-feedback-strip">{p.feedbackBanner}</div>}
      </div>

      <div className="scan-desk-main">
        <div className="scan-desk-toolbar">
          <div className="scan-toolbar-left">
            <Segmented
              size="small"
              value={tab}
              onChange={v => {
                setTab(v as DeskFilterTab)
                setPage(1)
              }}
              options={[
                { value: 'todo', label: `待处理 (${view.counts.todo})` },
                { value: 'upload', label: `待传 (${view.counts.upload})` },
                { value: 'blocked', label: `需核对 (${view.counts.blocked})` },
                { value: 'uploaded', label: `已确认 (${view.counts.uploaded})` },
                { value: 'excluded', label: `已排除 (${view.counts.excluded})` },
                { value: 'all', label: `全部 (${view.counts.all})` },
              ]}
            />
          </div>
          <div className="scan-toolbar-right">
            {p.scopeControl}
            <Input.Search
              size="small"
              value={search}
              allowClear
              className="scan-table-search"
              placeholder="搜张号、考号、姓名或问题"
              onChange={e => {
                setSearch(e.target.value)
                setPage(1)
              }}
            />
          </div>
        </div>

        <div className="scan-batch-bar">
          <Space wrap size={8}>
            <Button
              size="small"
              disabled={!pageItemKeys.length}
              onClick={() => {
                if (pageAllSelected) {
                  setSelectedKeys(prev => prev.filter(k => !pageItemKeys.includes(k)))
                } else {
                  setSelectedKeys(prev => [...new Set([...prev, ...pageItemKeys])])
                }
              }}
            >
              {pageAllSelected ? '取消本页全选' : '本页全选'}
            </Button>
            {selectedKeys.length > 0 && (
              <Button size="small" type="text" onClick={() => setSelectedKeys([])}>
                清空选择
              </Button>
            )}
            <Typography.Text type="secondary" className="scan-selected-count">
              已选 <strong>{selectedKeys.length}</strong> 张（{selectedFacesCount} 面）
            </Typography.Text>
          </Space>
          <Space wrap size={8}>
            <Button
              size="small"
              type={uploadableNormalCount > 0 ? 'primary' : 'default'}
              disabled={!canNormalUploadClick}
              onClick={() => setNormalConfirmOpen(true)}
            >
              上传正常卷{uploadableNormalCount > 0 ? ` (${uploadableNormalCount})` : ''}
            </Button>
            <Button
              size="small"
              disabled={!canOperateBatch || selectedPapers.length === 0}
              onClick={() => openBatchConfirm('retry', selectedPapers)}
            >
              重新识别
            </Button>
            <Button
              size="small"
              disabled={!canOperateBatch || selectedPapers.length === 0 || !p.online}
              onClick={() => openBatchConfirm('sendForReview', selectedPapers)}
            >
              异常送人工核查
            </Button>
            <Button
              size="small"
              danger
              disabled={!canOperateBatch || selectedPapers.length === 0}
              onClick={() => openBatchConfirm('exclude', selectedPapers)}
            >
              排除并保留原图
            </Button>
            {p.batchJob && (
              <Button size="small" type="link" onClick={() => setJobModalOpen(true)}>
                {p.batchJob.running
                  ? `批处理中 ${p.batchJob.done}/${p.batchJob.total}`
                  : `最近批处理：成功 ${p.batchJob.succeeded_count} / 跳过 ${p.batchJob.skipped_count} / 失败 ${p.batchJob.failed_count}`}
              </Button>
            )}
          </Space>
        </div>

        <div className="scan-table-wrap">
          {view.pageItems.length ? (
            <Table<DeskPaper>
              size="small"
              rowKey="id"
              pagination={false}
              dataSource={view.pageItems}
              scroll={{ x: 760 }}
              rowSelection={{
                selectedRowKeys: selectedKeys,
                preserveSelectedRowKeys: true,
                onChange: keys => setSelectedKeys(keys.map(String)),
              }}
              rowClassName={row =>
                row.stage_group === 'blocked'
                  ? 'scan-row-blocked'
                  : row.stage_group === 'uploaded'
                    ? 'scan-row-confirmed'
                    : ''
              }
              columns={[
                {
                  title: '张号',
                  width: 112,
                  render: (_, row) => (
                    <div className="scan-cell-sheet">
                      <strong>第 {row.number} 张</strong>
                      <span>
                        {formatScanTime(row.created_at) || '—'}
                        {row.source === 'local' ? ' · 仅本机' : row.source === 'mixed' ? ' · 混合' : ''}
                      </span>
                    </div>
                  ),
                },
                ...(p.anonymous
                  ? [
                      {
                        title: '采集序号',
                        width: 120,
                        render: (_: unknown, row: DeskPaper) => `#${row.front?.sequence ?? row.back?.sequence ?? row.number}`,
                      },
                    ]
                  : [
                      {
                        title: '考号 / 姓名',
                        width: 185,
                        render: (_: unknown, row: DeskPaper) => {
                          const cand = row.front?.candidate || ''
                          const stu = row.front?.student_name || ''
                          const unclear = !cand || cand.includes('?')
                          return (
                            <div className="scan-cell-identity">
                              <strong className={unclear ? 'is-unclear' : ''}>{cand || '考号待识读'}</strong>
                              <span>{stu || (p.openRoster && cand && !cand.includes('?') ? '开放扫入 · 待匹配' : '未匹配')}</span>
                            </div>
                          )
                        },
                      },
                    ]),
                {
                  title: '正 / 背面状态',
                  width: 170,
                  render: (_, row) => (
                    <div className="scan-cell-faces">
                      <span className={`scan-face-pill ${faceBadgeClass(row.front)}`}>
                        正：{faceLabel(row.front, true)}
                      </span>
                      {row.duplex && (
                        <span className={`scan-face-pill ${faceBadgeClass(row.back)}`}>
                          背：{faceLabel(row.back, true)}
                        </span>
                      )}
                    </div>
                  ),
                },
                {
                  title: '状态与问题',
                  render: (_, row) => (
                    <div className="scan-cell-status">
                      <Space size={6} wrap>
                        <Tag color={row.stage_color} className="scan-compact-tag">{row.stage_label}</Tag>
                        {row.conflict && <Tag color="red" className="scan-compact-tag">冲突</Tag>}
                      </Space>
                      <span className={row.stage_group === 'blocked' ? 'scan-text-warning' : 'scan-cell-hint'}>
                        {row.issue_detail || row.action_hint}
                      </span>
                    </div>
                  ),
                },
                {
                  title: '操作',
                  width: 150,
                  fixed: 'right',
                  render: (_, row) => (
                    <Space size={4} className="scan-row-actions">
                      <Button size="small" type="primary" ghost onClick={() => p.onOpenPaper(row)}>
                        查看/核对
                      </Button>
                      <Button
                        size="small"
                        danger
                        type="text"
                        disabled={
                          !canOperateBatch ||
                          row.stage_group === 'uploaded' ||
                          row.stage_group === 'excluded'
                        }
                        onClick={() => openBatchConfirm('exclude', [row])}
                      >
                        排除
                      </Button>
                    </Space>
                  ),
                },
              ]}
            />
          ) : (
            <div className="scan-empty-wrap">
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={
                  search.trim()
                    ? '当前筛选条件下没有匹配的纸张'
                    : tab === 'todo' && view.counts.all > 0
                      ? '当前批次待处理记录已清零'
                      : '将答题卡放入进纸口，点击上方“开始扫描”'
                }
              >
                {tab === 'todo' && view.counts.all > 0 && !search.trim() && (
                  <Space>
                    <Button size="small" onClick={() => setTab('uploaded')}>查看已确认 ({view.counts.uploaded})</Button>
                    <Button size="small" onClick={() => setTab('all')}>查看全部 ({view.counts.all})</Button>
                  </Space>
                )}
              </Empty>
            </div>
          )}
        </div>

        <div className="scan-desk-footer">
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            共 {view.totalFiltered} 张{view.totalFiltered !== p.papers.length ? `（本批总计 ${p.papers.length} 张）` : ''}
          </Typography.Text>
          <Pagination
            size="small"
            current={view.safePage}
            pageSize={pageSize}
            total={view.totalFiltered}
            showSizeChanger
            pageSizeOptions={[20, 50, 100]}
            onChange={(nextPage, nextSize) => {
              setPage(nextPage)
              if (nextSize && nextSize !== pageSize) setPageSize(nextSize)
            }}
          />
        </div>
      </div>

      <Drawer
        title={p.drawerTitle}
        open={p.drawerOpen}
        onClose={p.onCloseDrawer}
        width="min(880px, 95vw)"
        destroyOnClose={false}
      >
        {p.drawerContent}
      </Drawer>

      <Modal
        title={preflight ? `确认批量${opLabels[preflight.operation]}` : '确认操作'}
        open={confirmOpen}
        onCancel={() => !submittingBatch && setConfirmOpen(false)}
        onOk={() => void executeBatchConfirm()}
        confirmLoading={submittingBatch}
        okText={`执行（${preflight?.eligibleItems.length ?? 0} 张 / ${preflight?.eligibleFaces ?? 0} 面）`}
        okButtonProps={{
          danger: preflight?.operation === 'exclude',
          disabled: !preflight || preflight.eligibleItems.length === 0 || submittingBatch,
        }}
        cancelButtonProps={{ disabled: submittingBatch }}
      >
        {preflight && (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Alert
              type="info"
              showIcon
              message={`作用域：${p.batchTitle}（${p.batchSpec}）`}
              description={`本次共选择 ${preflight.eligibleItems.length + preflight.skippedItems.length} 张纸：预计处理 ${preflight.eligibleItems.length} 张（共 ${preflight.eligibleFaces} 面），自动跳过 ${preflight.skippedItems.length} 张。`}
            />
            {preflight.operation === 'exclude' && (
              <Typography.Text type="secondary">
                双面关联的两面将一次同时排除，本地原始扫描图像文件继续保留；已上传页面会同步写入服务端排除审计。
              </Typography.Text>
            )}
            {preflight.skippedItems.length > 0 && (
              <Table<BatchPreflightItem>
                size="small"
                pagination={{ pageSize: 5 }}
                rowKey="paperKey"
                dataSource={preflight.skippedItems}
                columns={[
                  { title: '跳过纸张', width: 95, render: (_, r) => `第 ${r.sheetNumber} 张` },
                  { title: '跳过原因', dataIndex: 'skipReason' },
                ]}
              />
            )}
          </Space>
        )}
      </Modal>

      <Modal
        title={`确认上传正常卷 · ${p.batchTitle}`}
        open={normalConfirmOpen}
        onCancel={() => !submittingBatch && setNormalConfirmOpen(false)}
        onOk={() => void executeNormalUploadConfirm()}
        confirmLoading={submittingBatch}
        okText={`先上传正常卷（${uploadableNormalCount} 张）`}
        okButtonProps={{
          type: 'primary',
          disabled: !p.normalUpload || uploadableNormalCount === 0 || submittingBatch || !p.online || p.groupFrozen,
        }}
        cancelButtonProps={{ disabled: submittingBatch }}
      >
        {p.normalUpload && (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Alert
              type={uploadableNormalCount > 0 ? 'info' : 'warning'}
              showIcon
              message={`作用域：${p.batchTitle}（${p.batchSpec}）`}
              description={`可先上传正常卷 ${p.normalUpload.uploadable_sheets} 张（${p.normalUpload.uploadable_batches} 个独立可配页单元）；其余 ${p.normalUpload.remaining_pending_sheets} 张仍需核对或补全，将继续留在待处理列表中。已确认的 ${p.normalUpload.confirmed_sheets} 张与重复考号不会重复发送。`}
            />
            {p.normalUpload.skipped.length > 0 && (
              <Table<NormalUploadSkippedItem>
                size="small"
                pagination={{ pageSize: 5 }}
                rowKey="paper_key"
                dataSource={p.normalUpload.skipped}
                columns={[
                  { title: '暂不上传纸张', width: 105, render: (_, r) => `第 ${r.sheet_number} 张` },
                  { title: '保留原因（需核对/未就绪）', dataIndex: 'reason' },
                ]}
              />
            )}
          </Space>
        )}
      </Modal>

      <Modal
        title={p.batchJob ? `批处理结果 · ${opLabels[p.batchJob.operation]}` : '批处理结果'}
        open={jobModalOpen}
        onCancel={() => setJobModalOpen(false)}
        footer={[
          ...(p.batchJob && !p.batchJob.running && p.batchJob.failed_count > 0
            ? [
                <Button key="retry-failed" type="primary" loading={submittingBatch} onClick={() => void retryFailedJobItems()}>
                  仅重试失败项 ({p.batchJob.failed_count})
                </Button>,
              ]
            : []),
          <Button key="close" onClick={() => setJobModalOpen(false)}>关闭</Button>,
        ]}
      >
        {p.batchJob && (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Alert
              type={
                p.batchJob.running
                  ? 'info'
                  : p.batchJob.paused_reason
                    ? 'error'
                    : p.batchJob.failed_count > 0
                      ? 'warning'
                      : 'success'
              }
              showIcon
              message={
                p.batchJob.running
                  ? `正在后台执行（${p.batchJob.done} / ${p.batchJob.total}）— 不阻塞停止扫描`
                  : p.batchJob.paused_reason
                    ? `${p.batchJob.paused_reason}（已处理成功 ${p.batchJob.succeeded_count} 项，失败 ${p.batchJob.failed_count} 项）`
                    : p.batchJob.operation === 'uploadNormal'
                      ? `处理完成：已确认 ${p.batchJob.succeeded_count} 个单元，跳过 ${p.batchJob.skipped_count} 个，失败 ${p.batchJob.failed_count} 个（仍有 ${p.batchJob.remaining_pending_count ?? remainingNormalCount} 张待核对）`
                      : `处理完成：成功 ${p.batchJob.succeeded_count} 张，跳过 ${p.batchJob.skipped_count} 张，失败 ${p.batchJob.failed_count} 张`
              }
            />
            <Table<BatchJobItem>
              size="small"
              pagination={{ pageSize: 8 }}
              rowKey={r => `${r.batch_id}:${r.paper_key}`}
              dataSource={p.batchJob.items}
              columns={[
                { title: '纸张', width: 85, render: (_, r) => `第 ${r.sheet_number} 张` },
                {
                  title: '结果',
                  width: 80,
                  render: (_, r) => (
                    <Tag color={r.status === 'succeeded' ? 'green' : r.status === 'skipped' ? 'default' : 'red'}>
                      {r.status === 'succeeded' ? '成功' : r.status === 'skipped' ? '跳过' : '失败'}
                    </Tag>
                  ),
                },
                { title: '说明', dataIndex: 'reason' },
              ]}
            />
          </Space>
        )}
      </Modal>
    </section>
  )
}
