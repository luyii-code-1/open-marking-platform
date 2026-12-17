import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  AuditOutlined, CheckCircleOutlined, CheckOutlined, CloseCircleOutlined, CloseOutlined,
  CloudUploadOutlined, DeleteOutlined, DownOutlined, ExclamationCircleOutlined, EyeOutlined,
  FileOutlined, FileSearchOutlined, InfoCircleOutlined, ReloadOutlined, SearchOutlined,
} from '@ant-design/icons'
import { Alert, App, Badge, Card, Checkbox, Empty, Input, Modal, Progress, Segmented, Select, Space, Table, Tag, Tooltip, Typography } from 'antd'
import type { TableRef } from 'antd/es/table'
import type { Paper } from './scannerRoomPages'
import { Button } from './Button'
import { ListActionButton, ListActionGroup } from './ListActions'
import {
  describeHostCapabilities,
  dueNormalUploads,
  normalSubmitLabel,
  filterDeskPapers,
  isAtQueueEnd,
  paperFaces,
  preflightBatchOperation,
  type BatchOperationKind,
  type BatchPreflightItem,
  type BatchPreflightSummary,
  type DeskFace,
  type DeskFilterTab,
  type MarkFilter,
  type ScanQuestion,
  type DeskPaper,
  type DuplicateOverwriteCheck,
  type DuplicateOverwriteCheckItem,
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

type SnapshotStudent = { candidate_number: string; name: string; in_roster?: boolean }
export type SnapshotIndex = ReadonlyMap<string, SnapshotStudent | null>

export function indexScannerRoster(roster: SnapshotStudent[]): SnapshotIndex {
  const index = new Map<string, SnapshotStudent | null>()
  for (const student of roster) {
    const number = student.candidate_number
    if (number) index.set(number, index.has(number) ? null : student)
  }
  return index
}

export function resolveSnapshotFace<T extends { id: string; candidate?: string; in_roster?: boolean }>(
  face: T | null | undefined, index: SnapshotIndex,
) {
  if (!face?.candidate) return face
  const student = index.get(face.candidate)
  if (student === null) return { ...face, student_name: '', roster_matched: false, in_roster: false, ambiguous_number: true }
  if (student && face.in_roster === undefined) return { ...face, student_name: student.name, in_roster: student.in_roster !== false }
  return face
}

export function describeCandidateMatch(candidate: string, candidateLength?: number, name?: string, inRoster?: boolean, ambiguous = false) {
  const validWidth = candidateLength == null ? candidate.length <= 20 : candidate.length === candidateLength
  if (!/^\d+$/.test(candidate) || !validWidth) {
    return { kind: 'invalid' as const, label: '考号待核对', detail: candidateLength ? `请填写 ${candidateLength} 位数字准考证号` : '请核对准考证号' }
  }
  if (ambiguous) return { kind: 'ambiguous' as const, label: '准考证号对应多个学生', detail: '请先核对学生资料' }
  if (name && inRoster !== false) return { kind: 'roster' as const, label: '已匹配 · ' + name, detail: '' }
  if (name) return { kind: 'school' as const, label: '全校学生 · ' + name, detail: '上传后自动加入应考名单' }
  return { kind: 'unknown' as const, label: '本地快照未收录', detail: '上传后按全校学生库核验纳入' }
}

export function describeScanPaper(paper: Paper, options: { online?: boolean; candidateLength?: number; openRoster?: boolean } = {}): PaperStageInfo {
  const sides = [paper.front, paper.back].filter((r): r is Row => !!r)
  const activeSides = sides.filter(s => s.status !== 'excluded')
  const pageErrors = sides.map(s => String(s.error || '').trim()).filter(Boolean)
  const batchFrozen = sides.some(s => s.batch_status === 'frozen')
  const batchError = sides.map(s => String(s.batch_error || '').trim()).find(Boolean) || ''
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
  const membership = front?.in_roster ?? front?.roster_matched
  const identity = describeCandidateMatch(candidate, options.candidateLength, front?.student_name, membership, front?.ambiguous_number)
  if (identity.kind === 'ambiguous') {
    return { group: 'pending', color: 'orange', label: '考号待核验', actionHint: `${identity.label}，${identity.detail}` }
  }
  const pendingMatch = identity.kind !== 'invalid' && membership === false
  if (activeSides.every(s => s.status === 'uploaded')) {
    return {
      group: 'pending',
      label: pendingMatch ? '已传待匹配确认' : '已传待确认',
      color: 'blue',
      actionHint: '等待服务端完成配页确认',
      openPendingMatch: pendingMatch,
    }
  }
  if (pendingMatch) {
    return {
      group: 'pending',
      label: '待上传匹配纳入',
      color: 'blue',
      actionHint: online
        ? identity.kind === 'school' ? `${identity.label}，上传后自动加入应考名单` : '本地快照未收录，上传后由服务端按全校库匹配纳入'
        : '已离线，联网后上传并按全校学生库核验纳入',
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
  gradeTags?: { id: string; name: string }[]
  batchGradeName?: string
  counts: { scanned: number; expected: number | null; blocked: number; pending?: number; received?: number; confirmed: number }
  needsReview: boolean
  uploadCount: number
  busy: boolean
  batchJobRunning: boolean
  onConfirmUpload: () => void
  onSelectBatchScope: () => void
  viewingBatch: boolean
  canIgnoreStatisticsProblems: boolean
  liveLabel: string
  capturing: boolean
  stopping?: boolean
  syncing: boolean
  processing: boolean
  online: boolean
  groupFrozen: boolean
  anonymous: boolean
  candidateLength?: number
  rosterExpectedCount?: number
  rosterConfirmedCount?: number
  papers: DeskPaper[]
  questions?: ScanQuestion[]
  reviewing?: boolean
  liveNormalUpload?: boolean
  batchJob?: BatchJobState | null
  normalUpload?: NormalUploadSummary | null
  hostCaps: ReturnType<typeof describeHostCapabilities>
  viewMode?: 'new_scan' | 'pool'
  workspaceSwitcher?: ReactNode
  captureOptions?: ReactNode
  emptyAction?: ReactNode
  scopeControl: ReactNode
  captureActions: ReactNode
  moreActions: ReactNode
  feedbackBanner?: ReactNode
  onOpenPaper: (paper: DeskPaper, list: DeskPaper[]) => void
  onStartBatchOp: (operation: BatchOperationKind, items: BatchPreflightItem[], jobKey: string) => Promise<void>
  onStartNormalUpload?: (batchIds?: string[], automatic?: boolean, intent?: 'upload' | 'confirm') => Promise<void>
  onCheckDuplicateOverwrite?: (batchIds: string[]) => Promise<DuplicateOverwriteCheck>
  onExecuteDuplicateOverwrite?: (batchIds: string[], confirmInvalidateMarks: boolean, reason: string) => Promise<void>
  onApplyDuplicateDefaults?: (skipItems: { batch_id: string; page_id: string }[], overwriteBatchIds: string[]) => Promise<void>
  externalOverwriteRequest?: { batchIds: string[]; seq: number } | null
}

const opLabels: Record<BatchOperationKind | 'uploadNormal', string> = {
  retry: '重新识别',
  sendForReview: '上传云端待处理',
  exclude: '删除扫描记录',
  uploadNormal: '正常题卡入库',
}

function faceTag(side: string, face?: DeskFace | null) {
  let label = '待上传'
  let color = 'blue'
  if (!face) {
    label = '缺面'
    color = 'orange'
  } else if (face.excluded || face.status === 'excluded') {
    label = '已排除'
    color = 'default'
  } else if (face.admitted) {
    label = '已入库'
    color = 'green'
  } else if (face.status === 'blocked' || face.server_status === 'quarantined') {
    label = face.synced ? '已上传待核对' : '待核对'
    color = 'volcano'
  }
  else if (!face.recognized) label = face.synced ? '服务端识别中' : '识读中'
  else if (face.synced) {
    label = '已上传'
  }
  return <Tag color={color}>{side} · {label}</Tag>
}

export function ScanDesk(p: Props) {
  const [tab, setTab] = useState<DeskFilterTab>('all')
  const [search, setSearch] = useState('')
  const [mark, setMark] = useState<MarkFilter>('all')
  const [followLatest, setFollowLatest] = useState(true)
  const [queueHeight, setQueueHeight] = useState(240)
  const queueWrap = useRef<HTMLDivElement>(null)
  const queueTable = useRef<TableRef>(null)
  const lastScrollTop = useRef(0)
  const [selectedKeys, setSelectedKeys] = useState<string[]>([])
  const [preflight, setPreflight] = useState<BatchPreflightSummary | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [normalConfirmation, setNormalConfirmation] = useState<NormalUploadSummary | null>(null)
  const normalConfirmOpen = !!normalConfirmation
  const [overwriteCheck, setOverwriteCheck] = useState<DuplicateOverwriteCheck | null>(null)
  const [overwriteLoading, setOverwriteLoading] = useState(false)
  const [overwriteConfirmMarks, setOverwriteConfirmMarks] = useState(false)
  const [overwriteReason, setOverwriteReason] = useState('')
  const overwriteModalOpen = !!overwriteCheck
  const [submittingBatch, setSubmittingBatch] = useState(false)
  const [jobModalOpen, setJobModalOpen] = useState(false)
  const [autoUpload, setAutoUpload] = useState(() => {
    try { return localStorage.getItem('omp-pool-auto-upload') === 'true' } catch { return false }
  })
  const { message } = App.useApp()
  const autoAttempts = useRef(new Map<string, { count: number; next: number }>())
  const autoInFlight = useRef(false)

  useEffect(() => {
    if (p.capturing) {
      setConfirmOpen(false)
      setNormalConfirmation(null)
      setOverwriteCheck(null)
      setJobModalOpen(false)
    }
  }, [p.capturing])

  useEffect(() => {
    if (p.externalOverwriteRequest?.batchIds.length) {
      void openOverwriteConfirm(p.externalOverwriteRequest.batchIds)
    }
  }, [p.externalOverwriteRequest?.seq])

  useEffect(() => {
    setSelectedKeys([])
  }, [p.scopeKey])

  useEffect(() => {
    const valid = new Set(p.papers.map(item => item.id))
    setSelectedKeys(prev => {
      const next = prev.filter(key => valid.has(key))
      return next.length === prev.length ? prev : next
    })
  }, [p.papers])

  const view = useMemo(
    () => filterDeskPapers(p.papers, { tab, query: search, mark, questions: p.questions }),
    [p.papers, p.questions, tab, search, mark],
  )

  const lastPaper = view.filtered.at(-1)?.id
  const hasQueue = !!lastPaper
  const searching = search.trim().length > 0

  useLayoutEffect(() => {
    const wrap = queueWrap.current
    if (!wrap) return
    const header = queueTable.current?.nativeElement.querySelector<HTMLElement>('.ant-table-header')
    const measure = () => setQueueHeight(Math.max(1, wrap.clientHeight - (header?.offsetHeight || 0)))
    const observer = new ResizeObserver(measure)
    observer.observe(wrap)
    if (header) observer.observe(header)
    measure()
    return () => observer.disconnect()
  }, [hasQueue])

  useLayoutEffect(() => {
    if (lastPaper && followLatest && !searching) queueTable.current?.scrollTo({ key: lastPaper })
  }, [followLatest, lastPaper, queueHeight, searching, view.filtered.length])

  useLayoutEffect(() => {
    if (search.trim()) queueTable.current?.scrollTo({ top: 0 })
  }, [search])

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
    if (!preflight || preflight.eligibleItems.length === 0 || submittingBatch || !canOperateBatch || (preflight.operation === 'sendForReview' && !p.online)) return
    setSubmittingBatch(true)
    const key = `${preflight.operation}:${p.scopeKey}:${Date.now()}:${preflight.eligibleItems.map(i => i.paperKey).join(',')}`
    try {
      await p.onStartBatchOp(preflight.operation, preflight.eligibleItems, key)
      setConfirmOpen(false)
      setPreflight(null)
      setSelectedKeys([])
      setJobModalOpen(false)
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
    if (!p.viewingBatch) {
      p.onSelectBatchScope()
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
      const key = `${p.batchJob.operation}:${p.scopeKey}:retry:${Date.now()}`
      await p.onStartBatchOp(p.batchJob.operation, summary.eligibleItems, key)
    } finally {
      setSubmittingBatch(false)
    }
  }

  async function openOverwriteConfirm(batchIds: string[]) {
    if (!p.onCheckDuplicateOverwrite || !batchIds.length || overwriteLoading || submittingBatch) return
    setOverwriteLoading(true)
    setOverwriteConfirmMarks(false)
    setOverwriteReason('')
    try {
      const result = await p.onCheckDuplicateOverwrite(batchIds)
      setOverwriteCheck(result)
    } catch (err) {
      message.error((err as Error).message || '核对重复答卷状态失败')
    } finally {
      setOverwriteLoading(false)
    }
  }

  async function executeOverwriteConfirm() {
    if (!p.onExecuteDuplicateOverwrite || !overwriteCheck || submittingBatch) return
    if (overwriteCheck.frozen || overwriteCheck.has_other_group_conflict) return
    if (overwriteCheck.has_scored && !overwriteConfirmMarks) return
    const batchIds = overwriteCheck.items.filter(i => i.can_overwrite).map(i => i.batch_id)
    if (!batchIds.length) return
    setSubmittingBatch(true)
    try {
      await p.onExecuteDuplicateOverwrite(batchIds, overwriteConfirmMarks, overwriteReason.trim() || '扫描端重复扫描确认覆盖')
      setOverwriteCheck(null)
      setOverwriteConfirmMarks(false)
      setOverwriteReason('')
    } catch (err) {
      message.error((err as Error).message || '执行覆盖失败')
    } finally {
      setSubmittingBatch(false)
    }
  }

  async function executeNormalUploadConfirm() {
    if (!p.onStartNormalUpload || !normalConfirmation || !useNormalUpload || uploadDisabledReason || submittingBatch) return
    setSubmittingBatch(true)
    try {
      const intent = normalConfirmation.upload_pages === undefined ? undefined : normalConfirmation.upload_pages === 0 ? 'confirm' : 'upload'
      await p.onStartNormalUpload(normalConfirmation.uploadable_batch_ids, false, intent)
      setNormalConfirmation(null)
      setJobModalOpen(false)
    } finally {
      setSubmittingBatch(false)
    }
  }

  const filteredKeys = useMemo(() => new Set(view.filtered.map(item => item.id)), [view.filtered])
  const filterAllSelected = filteredKeys.size > 0 && view.filtered.every(item => selectedSet.has(item.id))
  const canOperateBatch = p.hostCaps.paperBatchActions && !p.groupFrozen && !p.busy && !p.capturing && !p.stopping && !p.syncing && !p.batchJobRunning
  const statisticsProblems = p.canIgnoreStatisticsProblems
    ? p.papers.filter(paper => paper.stage_group === 'blocked') : []
  const ignorableProblems = preflightBatchOperation(statisticsProblems, 'exclude', {
    online: p.online, groupFrozen: p.groupFrozen, capturing: p.capturing || !!p.stopping, syncing: p.syncing,
  }).eligibleItems
  const canIgnoreProblems = canOperateBatch && !p.processing && !submittingBatch && ignorableProblems.length > 0
  const pendingReviewPapers = p.papers.filter(paper => paper.stage_group === 'blocked')
  const pendingReviewCount = preflightBatchOperation(pendingReviewPapers, 'sendForReview', {
    online: p.online, groupFrozen: p.groupFrozen, capturing: p.capturing || !!p.stopping, syncing: p.syncing,
  }).eligibleItems.length
  const defaultSkipPapers = useMemo(
    () => p.papers.filter(paper => paper.duplicate_default_action === 'skip' && paper.front?.id),
    [p.papers],
  )
  const defaultOverwritePapers = useMemo(() => {
    const byCand = new Map<string, DeskPaper>()
    for (const paper of p.papers) {
      if (paper.duplicate_default_action !== 'overwrite' || !paper.can_overwrite) continue
      const cand = paper.front?.candidate || ''
      if (!cand) continue
      byCand.set(cand, paper)
    }
    return [...byCand.values()]
  }, [p.papers])
  const latestOverwritableByCandidate = useMemo(() => {
    const byCand = new Map<string, DeskPaper>()
    for (const paper of p.papers) {
      if (!paper.can_overwrite) continue
      const cand = paper.front?.candidate || ''
      if (!cand) continue
      byCand.set(cand, paper)
    }
    return [...byCand.values()]
  }, [p.papers])
  const canOverwriteAction = !!p.hostCaps.duplicateOverwrite && !!p.onCheckDuplicateOverwrite && !p.groupFrozen && !p.busy && !p.capturing && !p.stopping && !p.processing && !p.syncing && !p.batchJobRunning && !submittingBatch && !overwriteLoading
  const defaultDupTotal = defaultSkipPapers.length + defaultOverwritePapers.length
  async function runDuplicateDefaults() {
    if (!p.onApplyDuplicateDefaults || !defaultDupTotal || !canOverwriteAction) return
    const scoredOverwrites = defaultOverwritePapers.filter(item => item.duplicate_scored)
    if (scoredOverwrites.length > 0) {
      await openOverwriteConfirm(scoredOverwrites.map(item => item.batch_id))
      return
    }
    setSubmittingBatch(true)
    try {
      await p.onApplyDuplicateDefaults(
        defaultSkipPapers.map(item => ({ batch_id: item.batch_id, page_id: item.front?.id || item.back?.id || '' })),
        defaultOverwritePapers.map(item => item.batch_id),
      )
    } catch (err) {
      message.error((err as Error).message || '应用默认重复策略失败')
    } finally {
      setSubmittingBatch(false)
    }
  }
  async function ignoreStatisticsProblems() {
    if (!canIgnoreProblems) return
    setSubmittingBatch(true)
    try {
      await p.onStartBatchOp('exclude', ignorableProblems, `exclude-statistics:${p.scopeKey}:${Date.now()}`)
      const ignoredKeys = new Set(ignorableProblems.map(item => item.paperKey))
      setSelectedKeys(keys => keys.filter(key => !ignoredKeys.has(key)))
    } finally {
      setSubmittingBatch(false)
    }
  }
  const uploadableNormalCount = p.normalUpload?.uploadable_sheets ?? 0
  const remainingNormalCount = p.normalUpload?.remaining_pending_sheets ?? 0
  const useNormalUpload = p.hostCaps.normalUpload && !!p.onStartNormalUpload && !!p.normalUpload
  const actionableCount = useNormalUpload ? uploadableNormalCount : p.uploadCount
  const uploadDisabledReason =
    !p.online ? '当前已离线，请连接服务器后上传' :
    p.groupFrozen ? '题卡成绩已发布，需先发起成绩复核' :
    p.stopping ? '正在等待扫描仪停止' :
    p.capturing ? '请先停止扫描' :
    p.processing ? '正在识读，请稍候' :
    p.syncing || p.batchJobRunning || p.busy || submittingBatch ? '请等待当前操作完成' :
    p.needsReview && !useNormalUpload ? '请先处理需核对的题卡' :
    !actionableCount ? '当前没有可提交的题卡' : ''
  const uploadLabel = normalSubmitLabel(actionableCount, p.normalUpload?.upload_pages)
  const uploadIds = p.normalUpload?.uploadable_batch_ids
  const autoRequest = useRef({ ids: uploadIds, allowed: false, start: p.onStartNormalUpload })
  autoRequest.current = {
    ids: uploadIds,
    allowed: p.hostCaps.normalUpload && p.online && !p.groupFrozen && !p.stopping && !p.syncing
      && !p.batchJobRunning && !p.busy && !p.reviewing && !submittingBatch && !confirmOpen && !normalConfirmOpen,
    start: p.onStartNormalUpload,
  }
  useEffect(() => {
    const attempts = autoAttempts.current
    attempts.clear()
    if (!autoUpload) return
    const timer = window.setInterval(() => {
      const { ids, allowed, start } = autoRequest.current
      if (!allowed || !ids || !start || autoInFlight.current) return
      const ready = dueNormalUploads(attempts,ids,Date.now())
      if (!ready.length) return
      autoInFlight.current = true
      // The host accepts a background job. Only its next queue snapshot confirms completion.
      void start(ready, true).catch(() => {}).finally(() => { autoInFlight.current = false })
    }, 1000)
    return () => window.clearInterval(timer)
  }, [autoUpload, p.scopeKey])
  const { batchJob: job } = p
  const isNewScanView = p.viewMode === 'new_scan'
  const metrics = [
    { key: 'all', label: isNewScanView ? '本轮新扫' : '总池总计', value: `${p.counts.scanned} 张`, icon: <FileOutlined /> },
    { key: 'blocked', label: '需核对 / 重复', value: p.counts.blocked, icon: <ExclamationCircleOutlined /> },
    { key: 'upload', label: '待上传', value: p.counts.pending ?? '—', icon: <CloudUploadOutlined /> },
    { key: 'received', label: '已上传待入库', value: p.counts.received ?? '—', icon: <InfoCircleOutlined /> },
    { key: 'uploaded', label: '已入库', value: p.counts.confirmed, icon: <CheckCircleOutlined /> },
  ] as const
  const chooseTab = (next: DeskFilterTab) => {
    setTab(next)
    setFollowLatest(true)
  }

  return (
    <section className="scan-workspace">
      {p.workspaceSwitcher}
      <Card size="small" className="scan-cockpit">
        <div className="scan-cockpit-top">
          <Space wrap size={8}>
            <Typography.Title level={4} style={{ margin: 0 }}>{p.batchTitle}</Typography.Title>
            <Tag>{p.batchSpec}</Tag>
            {p.gradeTags?.map(grade => <Tag color="blue" key={grade.id}>{grade.name}</Tag>)}
            {p.batchGradeName && <Tag>批次年级 · {p.batchGradeName}</Tag>}
            {p.rosterExpectedCount && p.rosterExpectedCount > 0 ? (
              <Tag color="geekblue">
                应考 {p.rosterExpectedCount} · 已入库 {p.rosterConfirmedCount ?? p.counts.confirmed} · 待扫 {Math.max(0, p.rosterExpectedCount - (p.rosterConfirmedCount ?? p.counts.confirmed))} 人次
              </Tag>
            ) : null}
            <Badge status={!p.online ? 'error' : p.capturing || p.processing || p.syncing ? 'processing' : p.needsReview ? 'warning' : 'success'} text={p.liveLabel} />
          </Space>
          <Space wrap size={6}>
            {p.captureActions}
            {defaultDupTotal > 0 && p.onApplyDuplicateDefaults && (
              <Tooltip title={`首次正常默认跳过并清理 ${defaultSkipPapers.length} 张；首次异常默认覆盖 ${defaultOverwritePapers.length} 张`}>
                <Button type="primary" ghost icon={<ReloadOutlined />} loading={submittingBatch} disabled={!canOverwriteAction}
                  onClick={() => void runDuplicateDefaults()}>
                  按默认策略排重 ({defaultDupTotal})
                </Button>
              </Tooltip>
            )}
            {defaultOverwritePapers.length === 0 && latestOverwritableByCandidate.length > 0 && p.hostCaps.duplicateOverwrite && p.onCheckDuplicateOverwrite && (
              <Button icon={<ReloadOutlined />} loading={overwriteLoading} disabled={!canOverwriteAction}
                onClick={() => void openOverwriteConfirm(latestOverwritableByCandidate.map(item => item.batch_id))}>
                核对并覆盖 ({latestOverwritableByCandidate.length})
              </Button>
            )}
            {pendingReviewCount > 0 && <Button icon={<AuditOutlined />} disabled={!canOperateBatch || p.processing || submittingBatch}
              onClick={() => openBatchConfirm('sendForReview', pendingReviewPapers)}>问题卷上传云端后处理 ({pendingReviewCount})</Button>}
            {statisticsProblems.length > 0 && (
              <Tooltip title="删除当前可处理的问题题卡记录以便重扫">
                <Button icon={<DeleteOutlined />} disabled={!canIgnoreProblems}
                  onClick={() => void ignoreStatisticsProblems().catch(() => {})}>
                  删除问题题卡{ignorableProblems.length > 0 && ` (${ignorableProblems.length})`}
                </Button>
              </Tooltip>
            )}
            {actionableCount > 0 && <Tooltip title={uploadDisabledReason || undefined}>
              <Button icon={p.normalUpload?.upload_pages === 0 ? <CheckOutlined /> : <CloudUploadOutlined />} disabled={!!uploadDisabledReason}
                onClick={useNormalUpload ? () => setNormalConfirmation(p.normalUpload!) : p.onConfirmUpload}>{uploadLabel}</Button>
            </Tooltip>}
            {p.moreActions}
          </Space>
        </div>
        <div className="scan-metrics">
          {metrics.map(metric => {
            const metricTone =
              metric.key === 'blocked' && p.counts.blocked > 0
                ? ' is-alert'
                : metric.key === 'uploaded' && p.counts.confirmed > 0
                  ? ' is-success'
                  : metric.key === 'upload' && (p.counts.pending || 0) > 0
                    ? ' is-pending'
                    : ''
            return (
              <Button key={metric.key} className={`scan-metric${metricTone}`} aria-pressed={tab === metric.key}
                onClick={() => {
                  setSearch('')
                  chooseTab(metric.key)
                }}>
                <span>{metric.icon} {metric.label}</span>
                <strong>{metric.value}</strong>
              </Button>
            )
          })}
        </div>
        {((!p.groupFrozen && uploadIds && p.onStartNormalUpload) || p.captureOptions) && (
          <Space wrap size={16} align="center" className="scan-cockpit-options">
            {p.captureOptions}
            {!p.groupFrozen && uploadIds && p.onStartNormalUpload && (
              <Checkbox checked={autoUpload} onChange={event => {
                const enabled = event.target.checked
                setAutoUpload(enabled)
                try { localStorage.setItem('omp-pool-auto-upload', String(enabled)) } catch {}
              }}>自动上传正常题卡（扫描与识读并行，无考号异常即直接上传）</Checkbox>
            )}
          </Space>
        )}
        {job && <Alert className="scan-job-summary" type={job.failed_count || job.paused_reason ? 'warning' : job.running ? 'info' : 'success'} showIcon
          message={<Space wrap size={12}>
            <Typography.Text>{opLabels[job.operation]}</Typography.Text>
            {job.running
              ? <><Progress size="small" style={{ width: 96 }} percent={Math.round(100 * job.done / Math.max(1, job.total))} showInfo={false} /><span>{job.done} / {job.total}</span></>
              : <span>{job.paused_reason && `${job.paused_reason} · `}成功 {job.succeeded_count} · 跳过 {job.skipped_count} · 失败 {job.failed_count}</span>}
          </Space>}
          action={<Button size="small" type="link" icon={<InfoCircleOutlined />} disabled={p.capturing} onClick={() => setJobModalOpen(true)}>查看明细</Button>} />}
        {p.feedbackBanner}
      </Card>
      <Card size="small" className="scan-data-card">
        <div className="scan-desk-toolbar">
          <div className="scan-toolbar-left">
            <Segmented<DeskFilterTab> size="small" aria-label="答卷状态" value={tab} onChange={v => chooseTab(v)} options={[
              { value: 'all', label: `全部 (${view.counts.all})` },
              { value: 'todo', label: `待处理 (${view.counts.todo})` },
              ...(view.counts.preparing || tab === 'preparing' ? [{ value: 'preparing' as const, label: `识读或补扫 (${view.counts.preparing})` }] : []),
              { value: 'blocked', label: `需核对 (${view.counts.blocked})` },
              { value: 'upload', label: `待上传 (${view.counts.upload})` },
              { value: 'received', label: `待入库 (${view.counts.received})` },
              { value: 'uploaded', label: `已入库 (${view.counts.uploaded})` },
            ]} />
          </div>
          <div className="scan-toolbar-right">
            {p.scopeControl}
            <Select size="small" aria-label="填涂筛查" value={mark} onChange={value => { setMark(value); if (value !== 'all') setTab('all') }}
              options={[{value:'all',label:'全部填涂'}, {value:'overmarked',label:'单选多涂'}, {value:'duplicate',label:'同科重复考号'}]} />
            <Input size="small" value={search} allowClear prefix={<SearchOutlined />} className="scan-table-search"
              placeholder="搜考号、题号:选项、状态等" aria-label="搜索答卷" onChange={e => setSearch(e.target.value)} />
          </div>
        </div>

        {selectedPapers.length > 0 && <div className="scan-batch-bar">
          <Space wrap size={6}>
            <Typography.Text>已选 <strong>{selectedPapers.length}</strong> 张（{selectedFacesCount} 面）</Typography.Text>
            <Button size="small" type="link" icon={<CheckOutlined />} disabled={!filteredKeys.size} onClick={() =>
              setSelectedKeys(prev => filterAllSelected
                ? prev.filter(k => !filteredKeys.has(k))
                : [...new Set([...prev, ...filteredKeys])])}>
              {filterAllSelected ? '取消全选' : '全选筛选结果'}
            </Button>
            <Button size="small" type="text" icon={<CloseOutlined />} onClick={() => setSelectedKeys([])}>清空选择</Button>
          </Space>
          <Space wrap size={6}>
            <Button size="small" icon={<ReloadOutlined />} disabled={!canOperateBatch}
              onClick={() => openBatchConfirm('retry', selectedPapers)}>重新识别</Button>
            <Button size="small" icon={<AuditOutlined />} disabled={!canOperateBatch || !p.online}
              onClick={() => openBatchConfirm('sendForReview', selectedPapers)}>上传云端待处理</Button>
            <Button size="small" danger icon={<DeleteOutlined />} disabled={!canOperateBatch}
              onClick={() => openBatchConfirm('exclude', selectedPapers)}>删除记录重扫</Button>
          </Space>
        </div>}

        <div className="scan-table-wrap" ref={queueWrap}>
          {hasQueue ? (
            <Table<DeskPaper>
              ref={queueTable}
              virtual
              size="small"
              rowKey="id"
              pagination={false}
              dataSource={view.filtered}
              scroll={{ x: 760, y: queueHeight }}
              onScroll={event => {
                const { scrollTop, clientHeight, scrollHeight } = event.currentTarget
                const scrolledUp = scrollTop < lastScrollTop.current
                lastScrollTop.current = scrollTop
                if (searching) return
                if (isAtQueueEnd(scrollTop, clientHeight, scrollHeight)) setFollowLatest(true)
                else if (scrolledUp) setFollowLatest(false)
              }}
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
                      <small>
                        {formatScanTime(row.created_at) || '时间未知'}
                        {row.source === 'local' ? ' · 仅本机' : row.source === 'mixed' ? ' · 混合' : ''}
                      </small>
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
                          const match = describeCandidateMatch(cand, p.candidateLength, row.front?.student_name, row.front?.in_roster ?? row.front?.roster_matched, row.front?.ambiguous_number)
                          return (
                            <div className="scan-cell-identity">
                              <strong className={match.kind === 'invalid' ? 'is-unclear' : ''}>{cand || '考号待识读'}</strong>
                              <Tooltip title={row.stage_group === 'pending' || match.kind === 'invalid' || match.kind === 'ambiguous' ? match.detail : undefined}>
                                <Tag color={match.kind === 'roster' ? 'success' : match.kind === 'invalid' || match.kind === 'ambiguous' ? 'warning' : 'processing'}>{match.label}</Tag>
                              </Tooltip>
                            </div>
                          )
                        },
                      },
                    ]),
                {
                  title: '正 / 背面状态',
                  width: 170,
                  render: (_, row) => (
                    <Space size={[4, 4]} wrap>
                      {faceTag('正', row.front)}
                      {row.duplex && faceTag('背', row.back)}
                    </Space>
                  ),
                },
                {
                  title: '状态与问题',
                  render: (_, row) => (
                    <div className="scan-cell-status">
                      <Space size={6} wrap>
                        <Tag color={row.stage_color} icon={row.stage_group === 'blocked' ? <ExclamationCircleOutlined /> :
                          row.stage_group === 'uploaded' ? <CheckCircleOutlined /> : row.stage_group === 'excluded' ? <CloseCircleOutlined /> : <InfoCircleOutlined />}>
                          {row.stage_label}
                        </Tag>
                        {row.conflict && <Tag color="red" className="scan-compact-tag">冲突</Tag>}
                      </Space>
                      <span className={row.stage_group === 'blocked' ? 'scan-text-warning' : 'scan-cell-hint'}>
                        {row.issue_detail && row.issue_detail !== row.action_hint && <>{row.issue_detail}<br /></>}{row.action_hint}
                      </span>
                    </div>
                  ),
                },
                {
                  title: '操作',
                  width: 248,
                  fixed: 'right',
                  className: 'row-actions',
                  render: (_, row) => (
                    <ListActionGroup className="scan-row-actions">
                      <ListActionButton icon={<FileSearchOutlined />} onClick={() => p.onOpenPaper(row, view.filtered)}>
                        查看详情
                      </ListActionButton>
                      {row.can_overwrite && p.hostCaps.duplicateOverwrite && p.onCheckDuplicateOverwrite && (
                        <ListActionButton
                          type={row.duplicate_default_action === 'overwrite' ? 'primary' : 'default'}
                          icon={<ReloadOutlined />}
                          disabled={!canOverwriteAction}
                          onClick={() => void openOverwriteConfirm([row.batch_id])}
                        >
                          {row.duplicate_default_action === 'skip' ? '改为覆盖' : '执行覆盖'}
                        </ListActionButton>
                      )}
                      {row.stage_group !== 'excluded' && !row.duplicate_scored && row.can_delete !== false && <ListActionButton
                        danger
                        icon={<DeleteOutlined />}
                        disabled={!canOperateBatch || (row.stage_group === 'uploaded' && !p.online)}
                        onClick={() => openBatchConfirm('exclude', [row])}
                      >
                        删除
                      </ListActionButton>}
                    </ListActionGroup>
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
                    : view.counts.all === 0
                      ? (isNewScanView
                          ? '本轮尚未采集新纸张：点击上方「开始扫描」或「导入图像」，新扫描的答卷会独立展示在这里，不与总池历史记录混杂。'
                          : '总池暂无扫描记录')
                    : tab === 'todo' ? '当前范围的待处理记录已清零'
                    : '此状态下暂无答卷'
                }
              >
                {view.counts.all === 0 && !search.trim() && p.emptyAction}
                {tab === 'todo' && view.counts.all > 0 && !search.trim() && (
                  <Space>
                    <Button size="small" icon={<EyeOutlined />} onClick={() => setTab('uploaded')}>查看已入库 ({view.counts.uploaded})</Button>
                    <Button size="small" icon={<EyeOutlined />} onClick={() => setTab('all')}>查看全部 ({view.counts.all})</Button>
                  </Space>
                )}
              </Empty>
            </div>
          )}
        </div>

        <div className="scan-desk-footer">
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            共 {view.filtered.length} 张{view.filtered.length !== p.papers.length ? `（当前范围共 ${p.papers.length} 张）` : ''}
          </Typography.Text>
          {!followLatest && !searching && hasQueue && (
            <Button size="small" icon={<DownOutlined />} onClick={() => setFollowLatest(true)}>回到最新</Button>
          )}
        </div>
      </Card>

      {(() => {
        const missingCandCount =
          preflight?.operation === 'sendForReview' && !p.anonymous
            ? preflight.eligibleItems.filter(it => {
                const paper = p.papers.find(x => x.id === it.paperKey)
                const cand = String(paper?.front?.candidate || '').trim()
                const validLen = !p.candidateLength || cand.length === p.candidateLength
                return !cand || cand.includes('?') || !/^\d+$/.test(cand) || !validLen
              }).length
            : 0
        return (
      <Modal
        title={preflight ? `确认批量${opLabels[preflight.operation]}` : '确认操作'}
        open={confirmOpen}
        onCancel={() => !submittingBatch && setConfirmOpen(false)}
        onOk={() => void executeBatchConfirm().catch(() => {})}
        confirmLoading={submittingBatch}
        okText={
          missingCandCount > 0
            ? `确认强制上传（${preflight?.eligibleItems.length ?? 0} 张 / ${preflight?.eligibleFaces ?? 0} 面）`
            : `执行（${preflight?.eligibleItems.length ?? 0} 张 / ${preflight?.eligibleFaces ?? 0} 面）`
        }
        okButtonProps={{
          danger: preflight?.operation === 'exclude',
          icon: preflight?.operation === 'exclude' ? <CloseCircleOutlined /> : preflight?.operation === 'sendForReview' ? <AuditOutlined /> : <ReloadOutlined />,
          disabled: !preflight || preflight.eligibleItems.length === 0 || submittingBatch || !canOperateBatch || (preflight.operation === 'sendForReview' && !p.online),
        }}
        cancelButtonProps={{ disabled: submittingBatch, icon: <CloseOutlined /> }}
      >
        {preflight && (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Alert
              type="info"
              showIcon
              message={`作用域：${p.batchTitle}（${p.batchSpec}）`}
              description={`本次共选择 ${preflight.eligibleItems.length + preflight.skippedItems.length} 张纸：预计处理 ${preflight.eligibleItems.length} 张（共 ${preflight.eligibleFaces} 面），自动跳过 ${preflight.skippedItems.length} 张。`}
            />
            {missingCandCount > 0 && (
              <Alert
                type="warning"
                showIcon
                message={`未识别准考证号强制上传提醒（含 ${missingCandCount} 张无有效考号题卡）`}
                description="确认强制上传后，本机报错详情与整张正反面原图将一同上报云端；上传后请前往管理后台「答题卡纠错台」对照原图手写姓名补录考号并入库。"
              />
            )}
            {preflight.operation === 'exclude' && (
              <Typography.Text type="secondary">
                将删除所选扫描记录及对应本地原图；若为未批阅的已入库答卷，也会同步从云端移除。删除后可直接重新扫描。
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
        )
      })()}

      <Modal
        title="确认覆盖重复准考证答卷"
        open={overwriteModalOpen}
        width={680}
        onCancel={() => !submittingBatch && setOverwriteCheck(null)}
        onOk={() => void executeOverwriteConfirm()}
        confirmLoading={submittingBatch}
        okText={overwriteCheck?.has_scored ? '确认作废旧评分并覆盖' : '确认覆盖入库'}
        okButtonProps={{
          type: 'primary',
          danger: !!overwriteCheck?.has_scored,
          disabled: !overwriteCheck || overwriteCheck.frozen || overwriteCheck.has_other_group_conflict
            || !overwriteCheck.items.some(i => i.can_overwrite)
            || (overwriteCheck.has_scored && !overwriteConfirmMarks)
            || (overwriteCheck.items.some(i => i.server_status === 'same_group') && !overwriteCheck.online),
        }}
        cancelButtonProps={{ disabled: submittingBatch, icon: <CloseOutlined /> }}
      >
        {overwriteCheck && (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            {overwriteCheck.frozen && (
              <Alert type="error" showIcon message="本题卡成绩已发布锁定" description="须先在管理后台发起成绩复核解冻后，才可覆盖已有答卷。" />
            )}
            {overwriteCheck.has_other_group_conflict && (
              <Alert type="error" showIcon message="存在同科跨题卡重号冲突" description="同一学生在同一科目其他题卡已有答卷，按异常卷拦截，不可跨题卡覆盖。" />
            )}
            {!overwriteCheck.online && overwriteCheck.items.some(i => i.server_status === 'same_group') && (
              <Alert type="warning" showIcon message="当前未连接服务器" description="覆盖云端已有答卷需要在线连接服务器。" />
            )}
            {overwriteCheck.has_scored && !overwriteCheck.frozen && !overwriteCheck.has_other_group_conflict && (
              <Alert
                type="error"
                showIcon
                message="二次警示：所选答卷中已有教师主观题评分！"
                description="确认覆盖后，旧答卷对应的教师主观题评分将被作废，新扫描答卷会重新进入待阅队列，同时完整保留替换历史记录。"
              />
            )}
            {!overwriteCheck.has_scored && !overwriteCheck.frozen && !overwriteCheck.has_other_group_conflict && (
              <Alert
                type="info"
                showIcon
                message={`共确认覆盖 ${overwriteCheck.items.filter(i => i.can_overwrite).length} 位考生的答卷`}
                description={
                  overwriteCheck.local_exclude_count > 0
                    ? `确认后将自动排除本机同考号较早的 ${overwriteCheck.local_exclude_count} 张未入库记录，并用本次扫描的正反面覆盖入库（保留替换历史审计）。`
                    : '确认后将用本次扫描的正反面覆盖云端原答卷并重新切题识读，同时完整保留替换历史审计。'
                }
              />
            )}
            <Table<DuplicateOverwriteCheckItem>
              size="small"
              pagination={{ pageSize: 6 }}
              rowKey="batch_id"
              dataSource={overwriteCheck.items}
              columns={[
                { title: '准考证号', dataIndex: 'candidate_number', width: 130 },
                { title: '姓名', dataIndex: 'student_name', width: 90, render: v => v || '—' },
                {
                  title: '云端/本机状态',
                  render: (_, r) => (
                    <Space size={4} wrap>
                      {r.server_status === 'same_group' && <Tag color="orange">云端已有答卷</Tag>}
                      {r.server_status === 'other_group' && <Tag color="red">跨卡冲突 · {r.other_group_name}</Tag>}
                      {r.server_status === 'none' && <Tag color="blue">仅本机重扫</Tag>}
                      {r.local_duplicate_count > 0 && <Tag>排除旧重扫 {r.local_duplicate_count} 张</Tag>}
                    </Space>
                  ),
                },
                {
                  title: '评分状态',
                  width: 120,
                  render: (_, r) => (r.has_marks ? <Tag color="red">已有评分 ({r.mark_count})</Tag> : <Tag color="green">无主观评分</Tag>),
                },
              ]}
            />
            <Input
              placeholder="覆盖说明（选填，默认：扫描端重复扫描确认覆盖）"
              maxLength={200}
              value={overwriteReason}
              disabled={submittingBatch}
              onChange={e => setOverwriteReason(e.target.value)}
            />
            {overwriteCheck.has_scored && !overwriteCheck.frozen && !overwriteCheck.has_other_group_conflict && (
              <Checkbox checked={overwriteConfirmMarks} disabled={submittingBatch} onChange={e => setOverwriteConfirmMarks(e.target.checked)}>
                我已知晓上述答卷已有教师主观题评分，确认作废旧评分并用本次扫描覆盖原答卷
              </Checkbox>
            )}
          </Space>
        )}
      </Modal>

      <Modal
        title={`提交正常题卡 · ${p.batchTitle}`}
        open={normalConfirmOpen}
        onCancel={() => !submittingBatch && setNormalConfirmation(null)}
        onOk={() => void executeNormalUploadConfirm().catch(() => {})}
        confirmLoading={submittingBatch}
        okText={normalSubmitLabel(normalConfirmation?.uploadable_sheets || 0, normalConfirmation?.upload_pages)}
        okButtonProps={{
          type: 'primary',
          disabled: !useNormalUpload || !!uploadDisabledReason,
          icon: <CloudUploadOutlined />,
        }}
        cancelButtonProps={{ disabled: submittingBatch, icon: <CloseOutlined /> }}
      >
        {normalConfirmation && (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Alert
              type={uploadableNormalCount > 0 ? 'info' : 'warning'}
              showIcon
              message={p.batchTitle}
              description={normalConfirmation.upload_pages === 0
                ? `云端已收到这 ${normalConfirmation.uploadable_sheets} 张题卡的全部扫描面，可以确认入库。`
                : `本次提交 ${normalConfirmation.uploadable_sheets} 张正常题卡。${normalConfirmation.upload_pages === undefined ? '云端收到剩余扫描面后确认入库。' : `还需上传 ${normalConfirmation.upload_pages} 面，上传完成后确认入库。`}`}
            />
            {normalConfirmation.skipped.length > 0 && (
              <Table<NormalUploadSkippedItem>
                size="small"
                pagination={{ pageSize: 5 }}
                rowKey="paper_key"
                dataSource={normalConfirmation.skipped}
                columns={[
                  { title: '待处理题卡', width: 105, render: (_, r) => `第 ${r.sheet_number} 张` },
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
                <Button key="retry-failed" type="primary" icon={<ReloadOutlined />} loading={submittingBatch} disabled={p.batchJob.operation === 'uploadNormal'
                  ? !p.hostCaps.normalUpload || p.busy || p.capturing || p.syncing || p.batchJobRunning || !p.online || p.groupFrozen || p.processing
                  : !canOperateBatch} onClick={() => void retryFailedJobItems().catch(() => {})}>
                  {!p.viewingBatch && p.batchJob.operation !== 'uploadNormal' ? '切换至本批全部以重试' : `仅重试失败项 (${p.batchJob.failed_count})`}
                </Button>,
              ]
            : []),
          <Button key="close" icon={<CloseOutlined />} onClick={() => setJobModalOpen(false)}>关闭</Button>,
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
                  ? `正在后台执行（${p.batchJob.done} / ${p.batchJob.total}）`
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
