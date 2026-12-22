import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeftOutlined,
  ArrowRightOutlined,
  CheckCircleOutlined,
  CheckOutlined,
  ColumnWidthOutlined,
  CompressOutlined,
  DeleteOutlined,
  ExclamationCircleOutlined,
  IdcardOutlined,
  ReloadOutlined,
  RotateRightOutlined,
  SaveOutlined,
  ScanOutlined,
  SearchOutlined,
  SwapOutlined,
  WarningOutlined,
  ZoomInOutlined,
  ZoomOutOutlined,
} from '@ant-design/icons'
import {
  Alert,
  App,
  Card,
  Checkbox,
  Empty,
  Input,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Spin,
  Tag,
  Tooltip,
  Typography,
} from 'antd'
import { AlignmentEditor } from './AlignmentEditor'
import { Button } from './Button'
import { OsdOverlay, type OsdGeometry, type RecognitionOsd } from './OsdOverlay'
import { announceChanges, request, requestBlob, send, type Row } from './api'
import './paper-workbench.css'

const MIN_ZOOM = 0.5
const MAX_ZOOM = 4.5
const WORKBENCH_ZOOM_KEY = 'omp-paper-workbench-zoom'

function readSavedWorkbenchZoom(): number {
  try {
    const raw = Number(localStorage.getItem(WORKBENCH_ZOOM_KEY))
    if (Number.isFinite(raw) && raw >= MIN_ZOOM && raw <= MAX_ZOOM) return raw
  } catch {}
  return 1
}

type WorkbenchView = 'pending' | 'admitted' | 'all'

export type PaperWorkbenchProps = {
  embedded?: boolean
  initialProjectId?: string
  initialGroupId?: string
  initialSheetKey?: string
  initialPageId?: string
  initialExceptionId?: string
  initialSubmissionId?: string
  initialBatchId?: string
  initialView?: WorkbenchView
  returnHash?: string
  onExit: (targetHash?: string) => void
  onSyncUrl?: (params: {
    projectId?: string
    groupId?: string
    sheetKey?: string
    view?: WorkbenchView
    returnHash?: string
  }) => void
}

function ZoomPanCanvas({
  imageUrl,
  badge,
  zoom,
  onZoomChange,
  osdOverlay,
}: {
  imageUrl?: string
  badge?: string
  zoom: number
  onZoomChange: (updater: (prev: number) => number) => void
  osdOverlay?: React.ReactNode
}) {
  const [rotate, setRotate] = useState(0)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [blobUrl, setBlobUrl] = useState('')
  const dragRef = useRef<{ x: number; y: number; px: number; py: number } | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const cacheRef = useRef<Map<string, string>>(new Map())

  useEffect(() => {
    return () => {
      cacheRef.current.forEach(u => URL.revokeObjectURL(u))
      cacheRef.current.clear()
    }
  }, [])

  useEffect(() => {
    setPan({ x: 0, y: 0 })
    setRotate(0)
  }, [imageUrl])

  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      e.stopPropagation()
      const delta = e.deltaY < 0 ? 0.2 : -0.2
      onZoomChange(prev => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number((prev + delta).toFixed(2)))))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [onZoomChange, imageUrl])

  useEffect(() => {
    if (!imageUrl) {
      setBlobUrl('')
      setError('')
      setLoading(false)
      return
    }
    const cached = cacheRef.current.get(imageUrl)
    if (cached) {
      setBlobUrl(cached)
      setError('')
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setError('')
    setBlobUrl('')
    void (async () => {
      try {
        const target = new URL(imageUrl, window.location.origin)
        const blob =
          target.origin === window.location.origin && target.pathname.startsWith('/api/v1/')
            ? await requestBlob(target.pathname.slice('/api/v1'.length) + target.search, { timeoutMs: 30000 })
            : await fetch(target.href).then(async r => {
                if (!r.ok) throw new Error(`原卷加载失败（${r.status}）`)
                return r.blob()
              })
        if (cancelled) return
        const url = URL.createObjectURL(blob)
        cacheRef.current.set(imageUrl, url)
        setBlobUrl(url)
      } catch (err) {
        if (!cancelled) setError((err as Error).message || '原卷加载失败')
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [imageUrl])

  return (
    <div
      ref={viewportRef}
      className="pw-viewport"
      style={{ cursor: dragRef.current ? 'grabbing' : 'grab' }}
      onPointerDown={e => {
        dragRef.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y }
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={e => {
        const d = dragRef.current
        if (d) setPan({ x: d.px + e.clientX - d.x, y: d.py + e.clientY - d.y })
      }}
      onPointerUp={() => {
        dragRef.current = null
      }}
      onPointerCancel={() => {
        dragRef.current = null
      }}
    >
      {badge && <div className="pw-viewport-badge">{badge}</div>}
      <div style={{ position: 'absolute', top: 10, right: 10, zIndex: 3, display: 'flex', gap: 4 }}>
        <Tooltip title="复位位置与旋转">
          <Button
            size="small"
            icon={<CompressOutlined />}
            onClick={e => {
              e.stopPropagation()
              setPan({ x: 0, y: 0 })
              setRotate(0)
            }}
          />
        </Tooltip>
        <Tooltip title="顺时针旋转 90°">
          <Button
            size="small"
            icon={<RotateRightOutlined />}
            onClick={e => {
              e.stopPropagation()
              setRotate(r => (r + 90) % 360)
            }}
          />
        </Tooltip>
      </div>
      {loading ? (
        <Spin size="large" tip="正在加载高清原卷…" />
      ) : error ? (
        <Alert type="error" showIcon message={error} />
      ) : blobUrl ? (
        <div
          style={{
            position: 'relative',
            display: 'inline-flex',
            maxWidth: '100%',
            maxHeight: '100%',
            boxShadow: '0 8px 32px rgba(0,0,0,0.45)',
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom}) rotate(${rotate}deg)`,
            transformOrigin: 'center center',
          }}
        >
          <img
            src={blobUrl}
            alt={badge || '答题卡原卷'}
            draggable={false}
            style={{
              display: 'block',
              maxWidth: '100%',
              maxHeight: '100%',
              objectFit: 'contain',
              background: '#ffffff',
            }}
          />
          {osdOverlay}
        </div>
      ) : (
        <Empty description={<span style={{ color: '#cbd5e1' }}>暂无原卷图像</span>} />
      )}
    </div>
  )
}

export function PaperWorkbench({
  embedded = false,
  initialProjectId = '',
  initialGroupId = '',
  initialSheetKey = '',
  initialPageId = '',
  initialExceptionId = '',
  initialSubmissionId = '',
  initialBatchId = '',
  initialView = 'pending',
  returnHash,
  onExit,
  onSyncUrl,
}: PaperWorkbenchProps) {
  const { message } = App.useApp()

  const [projectId, setProjectId] = useState(initialProjectId)
  const [groupId, setGroupId] = useState(initialGroupId)
  const [view, setView] = useState<WorkbenchView>(initialView)
  const [searchText, setSearchText] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')

  const [queueLoading, setQueueLoading] = useState(false)
  const [queueError, setQueueError] = useState('')
  const [projects, setProjects] = useState<Row[]>([])
  const [groups, setGroups] = useState<Row[]>([])
  const [items, setItems] = useState<Row[]>([])
  const [totalItems, setTotalItems] = useState(0)

  const [activeKey, setActiveKey] = useState(initialSheetKey)
  const [selectedKeys, setSelectedKeys] = useState<string[]>([])

  const [sheetLoading, setSheetLoading] = useState(false)
  const [sheetError, setSheetError] = useState('')
  const [sheet, setSheet] = useState<Row | null>(null)

  const [activeSide, setActiveSide] = useState<'front' | 'back'>('front')
  const [alignMode, setAlignMode] = useState(false)
  const [compareMode, setCompareMode] = useState<'current' | 'occupying' | 'split'>('current')
  const [zoom, setZoomState] = useState<number>(readSavedWorkbenchZoom)
  const [osdEnabled, setOsdEnabled] = useState<boolean>(() => {
    try { return localStorage.getItem('omp-osd-enabled') === '1' } catch { return false }
  })
  const toggleOsd = () => setOsdEnabled(prev => {
    const next = !prev
    try { localStorage.setItem('omp-osd-enabled', next ? '1' : '0') } catch {}
    return next
  })

  // Form states for current sheet
  const [candidate, setCandidate] = useState('')
  const [absent, setAbsent] = useState(false)
  const [pageSelections, setPageSelections] = useState<Record<string, Record<string, string[]>>>({})
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)

  // Live candidate check & occupying conflict resolution ("易名登记")
  const [candCheck, setCandCheck] = useState<Row | null>(null)
  const [checkingCand, setCheckingCand] = useState(false)
  const [occupyingNewCand, setOccupyingNewCand] = useState('')
  const [occCheck, setOccCheck] = useState<Row | null>(null)
  const [confirmInvalidateMarks, setConfirmInvalidateMarks] = useState(false)

  // Student quick directory search
  const [studentQuery, setStudentQuery] = useState('')
  const [studentFilter, setStudentFilter] = useState<'unscanned' | 'all' | 'admitted'>('unscanned')
  const [studentPickerTarget, setStudentPickerTarget] = useState<'current' | 'occupying'>('current')
  const [studentsData, setStudentsData] = useState<{
    items: Row[]
    roster_expected_count: number
    roster_admitted_count: number
    roster_unscanned_count: number
  }>({ items: [], roster_expected_count: 0, roster_admitted_count: 0, roster_unscanned_count: 0 })
  const [studentsLoading, setStudentsLoading] = useState(false)

  const deepLinkConsumed = useRef(false)

  const updateZoom = useCallback((updater: (prev: number) => number) => {
    setZoomState(prev => {
      const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number(updater(prev).toFixed(2))))
      try {
        localStorage.setItem(WORKBENCH_ZOOM_KEY, String(next))
      } catch {}
      return next
    })
  }, [])

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedQuery(searchText.trim()), 240)
    return () => window.clearTimeout(t)
  }, [searchText])

  const loadQueue = useCallback(
    async (preferKey?: string) => {
      setQueueLoading(true)
      setQueueError('')
      try {
        const params = new URLSearchParams({ view })
        if (projectId) params.set('project_id', projectId)
        if (groupId) params.set('group_id', groupId)
        if (debouncedQuery) params.set('q', debouncedQuery)
        if (!deepLinkConsumed.current) {
          if (initialPageId) params.set('focus_page_id', initialPageId)
          if (initialExceptionId) params.set('focus_exception_id', initialExceptionId)
          if (initialSubmissionId) params.set('focus_submission_id', initialSubmissionId)
          if (initialBatchId) params.set('focus_batch_id', initialBatchId)
        }
        const res = await request<Row>(`/paper-workbench/items?${params}`, { timeoutMs: 20000 })
        setProjects(Array.isArray(res.projects) ? res.projects : [])
        setGroups(Array.isArray(res.groups) ? res.groups : [])
        const nextItems: Row[] = Array.isArray(res.items) ? res.items : []
        setItems(nextItems)
        setTotalItems(typeof res.total === 'number' ? res.total : nextItems.length)

        if (!deepLinkConsumed.current) {
          deepLinkConsumed.current = true
          if (res.selected_project_id && !projectId) setProjectId(res.selected_project_id)
          if (res.selected_group_id && !groupId) setGroupId(res.selected_group_id)
        }

        const wantedKey = preferKey || (!activeKey && res.focused_key ? String(res.focused_key) : activeKey)
        if (wantedKey && nextItems.some(it => it.sheet_key === wantedKey)) {
          setActiveKey(wantedKey)
          return wantedKey
        } else if (res.focused_key && nextItems.some(it => it.sheet_key === res.focused_key)) {
          setActiveKey(String(res.focused_key))
          return String(res.focused_key)
        } else if (nextItems.length > 0) {
          setActiveKey(String(nextItems[0].sheet_key))
          return String(nextItems[0].sheet_key)
        } else {
          setActiveKey('')
          setSheet(null)
        }
      } catch (err) {
        setQueueError((err as Error).message || '加载工作台队列失败')
      } finally {
        setQueueLoading(false)
      }
    },
    [view, projectId, groupId, debouncedQuery, initialPageId, initialExceptionId, initialSubmissionId, initialBatchId, activeKey],
  )

  useEffect(() => {
    void loadQueue()
  }, [view, projectId, groupId, debouncedQuery])

  useEffect(() => {
    onSyncUrl?.({ projectId, groupId, sheetKey: activeKey, view, returnHash })
  }, [projectId, groupId, activeKey, view, returnHash])

  const loadSheetDetail = useCallback(async (key: string) => {
    if (!key) {
      setSheet(null)
      return
    }
    setSheetLoading(true)
    setSheetError('')
    try {
      const detail = await request<Row>(`/paper-workbench/sheet?sheet_key=${encodeURIComponent(key)}`, { timeoutMs: 20000 })
      setSheet(detail)
      const pages: Row[] = Array.isArray(detail.pages) ? detail.pages : []
      const hasFront = pages.some(p => p.side === 'front')
      setActiveSide(hasFront ? 'front' : (pages[0]?.side === 'back' ? 'back' : 'front'))
      setAlignMode(false)
      setCompareMode('current')
      setCandidate(String(detail.candidate_number || '').replace(/\?/g, ''))
      setAbsent(Boolean(detail.absent_mark))
      const selMap: Record<string, Record<string, string[]>> = {}
      const questions: Row[] = Array.isArray(detail.objective_questions) ? detail.objective_questions : []
      for (const p of pages) {
        const pSideNum = p.side === 'back' ? 2 : 1
        const eff = p.effective_selections && typeof p.effective_selections === 'object' ? p.effective_selections : {}
        const subMap: Record<string, string[]> = {}
        for (const q of questions) {
          if (!Array.isArray(q.pages) || !q.pages.length || q.pages.includes(pSideNum)) {
            subMap[q.id] = Array.isArray(eff[q.id]) ? [...eff[q.id]] : []
          }
        }
        selMap[p.id] = subMap
      }
      setPageSelections(selMap)
      setReason('')
      setCandCheck(null)
      setOccupyingNewCand('')
      setOccCheck(null)
      setConfirmInvalidateMarks(false)
      setStudentPickerTarget('current')
    } catch (err) {
      setSheetError((err as Error).message || '读取答题卡详情失败')
      setSheet(null)
    } finally {
      setSheetLoading(false)
    }
  }, [])

  useEffect(() => {
    if (activeKey) void loadSheetDetail(activeKey)
  }, [activeKey, loadSheetDetail])

  // Live check typed candidate number against school student DB & occupancy
  const activeSheetGroupId = sheet?.context?.group_id || groupId
  const activeSubmissionId = sheet?.submission_id || ''
  const anonymous = Boolean(sheet?.context?.anonymous)
  const frozen = Boolean(sheet?.context?.frozen)
  const scansPurged = Boolean(sheet?.context?.scans_purged)
  const expectedCandLen = Number(sheet?.context?.candidate_length || 8)

  useEffect(() => {
    if (!activeSheetGroupId || anonymous || !sheet) {
      setCandCheck(null)
      return
    }
    const trimmed = candidate.trim()
    if (!trimmed) {
      setCandCheck(null)
      return
    }
    let cancelled = false
    const timer = window.setTimeout(async () => {
      setCheckingCand(true)
      try {
        const qs = new URLSearchParams({
          candidate_number: trimmed,
          ...(activeSubmissionId ? { exclude_submission_id: activeSubmissionId } : {}),
        })
        const res = await request<Row>(`/paper-workbench/groups/${encodeURIComponent(activeSheetGroupId)}/check-candidate?${qs}`)
        if (!cancelled) setCandCheck(res)
      } catch {
        if (!cancelled) setCandCheck(null)
      } finally {
        if (!cancelled) setCheckingCand(false)
      }
    }, 220)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [candidate, activeSheetGroupId, activeSubmissionId, anonymous, sheet?.sheet_key])

  // Live check occupying paper's new owner candidate number
  useEffect(() => {
    const occ = candCheck?.occupying_submission || sheet?.occupying_submission
    if (!activeSheetGroupId || !occ || !occupyingNewCand.trim()) {
      setOccCheck(null)
      return
    }
    let cancelled = false
    const timer = window.setTimeout(async () => {
      try {
        const qs = new URLSearchParams({
          candidate_number: occupyingNewCand.trim(),
          exclude_submission_id: occ.submission_id || '',
        })
        const res = await request<Row>(`/paper-workbench/groups/${encodeURIComponent(activeSheetGroupId)}/check-candidate?${qs}`)
        if (!cancelled) setOccCheck(res)
      } catch {
        if (!cancelled) setOccCheck(null)
      }
    }, 220)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [occupyingNewCand, activeSheetGroupId, candCheck?.occupying_submission?.submission_id, sheet?.occupying_submission?.submission_id])

  // Load student quick directory for the active card
  useEffect(() => {
    if (!activeSheetGroupId || anonymous) return
    let cancelled = false
    const timer = window.setTimeout(async () => {
      setStudentsLoading(true)
      try {
        const qs = new URLSearchParams({
          filter_mode: studentFilter,
          q: studentQuery.trim(),
          limit: '60',
        })
        const res = await request<any>(`/paper-workbench/groups/${encodeURIComponent(activeSheetGroupId)}/students?${qs}`)
        if (!cancelled && res) {
          setStudentsData({
            items: Array.isArray(res.items) ? res.items : [],
            roster_expected_count: res.roster_expected_count || 0,
            roster_admitted_count: res.roster_admitted_count || 0,
            roster_unscanned_count: res.roster_unscanned_count || 0,
          })
        }
      } catch {
        /* ignore transient directory errors */
      } finally {
        if (!cancelled) setStudentsLoading(false)
      }
    }, 200)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [activeSheetGroupId, anonymous, studentFilter, studentQuery, sheet?.sheet_key])

  const activeIndex = useMemo(() => items.findIndex(it => it.sheet_key === activeKey), [items, activeKey])
  const pendingCountInQueue = useMemo(() => items.filter(it => it.stage_group === 'blocked').length, [items])

  // Keyboard ArrowLeft / ArrowRight navigation
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.isComposing) return
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      const t = e.target
      if (
        t instanceof HTMLElement &&
        (t.isContentEditable || t.closest('input,textarea,select,[role="combobox"],.ant-select,.ant-segmented'))
      ) {
        return
      }
      const nextItem = items[activeIndex + (e.key === 'ArrowLeft' ? -1 : 1)]
      if (nextItem) {
        e.preventDefault()
        setActiveKey(String(nextItem.sheet_key))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [items, activeIndex])

  const pages: Row[] = Array.isArray(sheet?.pages) ? sheet.pages : []
  const currentPage = useMemo(
    () => pages.find(p => p.side === activeSide) || pages[0] || null,
    [pages, activeSide],
  )
  const objectiveQuestions: Row[] = Array.isArray(sheet?.objective_questions) ? sheet.objective_questions : []
  const currentPageQuestions = useMemo(() => {
    if (!currentPage) return []
    const sideNum = currentPage.side === 'back' ? 2 : 1
    return objectiveQuestions.filter(q => !Array.isArray(q.pages) || !q.pages.length || q.pages.includes(sideNum))
  }, [currentPage, objectiveQuestions])

  const activeOccupying: Row | null = useMemo(() => {
    if (candCheck) return candCheck.occupying_submission || null
    return sheet?.occupying_submission || null
  }, [candCheck, sheet?.occupying_submission])

  const occupyingPage = useMemo(() => {
    if (!activeOccupying || !Array.isArray(activeOccupying.pages)) return null
    return activeOccupying.pages.find((p: Row) => p.side === activeSide) || activeOccupying.pages[0] || null
  }, [activeOccupying, activeSide])

  useEffect(() => {
    if (!activeOccupying && compareMode !== 'current') {
      setCompareMode('current')
    }
  }, [activeOccupying, compareMode])

  function pickNextPendingKey(justHandledKey: string): string {
    const idx = items.findIndex(it => it.sheet_key === justHandledKey)
    const after = idx >= 0 ? [...items.slice(idx + 1), ...items.slice(0, idx)] : items
    const nextBlocked = after.find(it => it.sheet_key !== justHandledKey && it.stage_group === 'blocked')
    if (nextBlocked) return String(nextBlocked.sheet_key)
    const nextAny = after.find(it => it.sheet_key !== justHandledKey)
    return nextAny ? String(nextAny.sheet_key) : ''
  }

  function applyDualChoice(source: 'local' | 'cloud') {
    if (!currentPage) return
    const cloud = currentPage.cloud_recognition && typeof currentPage.cloud_recognition === 'object' ? currentPage.cloud_recognition : null
    if (source === 'cloud' && !cloud) return
    if (currentPage.side === 'front') {
      const c = source === 'cloud' ? cloud.candidate_number : currentPage.candidate_number
      if (c) setCandidate(String(c).replace(/\?/g, ''))
      setAbsent(Boolean(source === 'cloud' ? cloud.absent_mark : currentPage.absent_mark))
    }
    const rawMap = source === 'cloud' ? (cloud?.selections || {}) : (currentPage.raw_selections || {})
    setPageSelections(prev => {
      const nextForPage: Record<string, string[]> = { ...(prev[currentPage.id] || {}) }
      for (const q of currentPageQuestions) {
        nextForPage[q.id] = Array.isArray(rawMap[q.id]) ? [...rawMap[q.id]] : []
      }
      return { ...prev, [currentPage.id]: nextForPage }
    })
    message.info(source === 'cloud' ? '已填入云端二次识读结果' : '已恢复扫描端本地识读结果')
  }

  async function handleSaveUnpaired(options: {
    advance?: boolean
    overwriteExisting?: boolean
    reassignOccupying?: boolean
  } = {}) {
    if (!sheet || sheet.kind !== 'unpaired' || frozen || saving) return
    const trimmedCand = candidate.trim()
    if (!anonymous && !trimmedCand) {
      message.warning('请先填写或从下方考生列表点选准考证号')
      return
    }
    if (options.reassignOccupying) {
      if (!activeOccupying?.submission_id || !occupyingNewCand.trim()) {
        message.warning('请先为被占用的已入库答卷指定归属考生的准考证号')
        return
      }
    }
    setSaving(true)
    try {
      const payload: Record<string, unknown> = {
        batch_id: sheet.batch_id,
        sequence: sheet.sequence,
        page_selections: Object.fromEntries(Object.entries(pageSelections).filter(([id]) =>
          !(sheet.pages || []).some((p: Row) => p.id === id && p.status === 'received'))),
        overwrite_existing: Boolean(options.overwriteExisting),
        confirm_invalidate_marks: confirmInvalidateMarks,
        reason:
          reason.trim() ||
          (options.reassignOccupying
            ? `纠正易名登记（原占用卷改绑 ${occupyingNewCand.trim()}）并配对入库`
            : options.overwriteExisting
              ? '确认重复扫描覆盖旧卷并入库'
              : '网页端异常处理工作台核对修正并入库'),
      }
      if (!anonymous) {
        payload.candidate_number = trimmedCand
        payload.absent_mark = absent
      }
      if (options.reassignOccupying && activeOccupying) {
        payload.reassign_occupying = {
          submission_id: activeOccupying.submission_id,
          new_candidate_number: occupyingNewCand.trim(),
          reason: reason.trim() || `发现易名登记：原挂在 ${trimmedCand} 名下的答卷实为 ${occupyingNewCand.trim()} 所作`,
        }
      }
      const res = await send<Row>('/paper-workbench/unpaired/save', payload, 'POST')
      announceChanges(['pages', 'exceptions', 'scan-batches', 'submissions', 'rosters', 'results', 'review-progress'])
      if (res.reassigned_occupying) {
        message.success(
          `已将占用卷改绑至「${res.reassigned_occupying.new_student_name || res.reassigned_occupying.new_candidate_number}」，并将本卷入库至「${res.student_name || trimmedCand}」`,
        )
      } else if (res.admitted) {
        message.success(`已配对入库：${res.student_name ? `${res.student_name}（${res.candidate_number}）` : '答卷已入库'}`)
      } else {
        message.warning(res.admit_error || '已保存修正，但尚未满足整卷入库条件')
      }
      const nextKey = options.advance && res.admitted ? pickNextPendingKey(sheet.sheet_key) : (res.sheet_key || sheet.sheet_key)
      await loadQueue(nextKey)
    } catch (err) {
      message.error((err as Error).message || '保存入库失败')
    } finally {
      setSaving(false)
    }
  }

  async function handleSaveSubmission(options: {
    swapWithOccupying?: boolean
    reassignOccupying?: boolean
    advance?: boolean
  } = {}) {
    if (!sheet || sheet.kind !== 'submission' || !sheet.submission_id || frozen || saving) return
    const trimmedCand = candidate.trim()
    if (!anonymous && !trimmedCand) {
      message.warning('准考证号不能为空')
      return
    }
    if (options.reassignOccupying && (!activeOccupying?.submission_id || !occupyingNewCand.trim())) {
      message.warning('请先填写占用卷原主人的准考证号')
      return
    }
    setSaving(true)
    try {
      const payload: Record<string, unknown> = {
        page_selections: pageSelections,
        resolve_exceptions: true,
        confirm_invalidate_marks: confirmInvalidateMarks,
        reason:
          reason.trim() ||
          (options.swapWithOccupying
            ? `双卷互换考生绑定（${sheet.candidate_number} ⇄ ${trimmedCand}）`
            : options.reassignOccupying
              ? `链式纠正易名登记（占用卷改绑 ${occupyingNewCand.trim()}，本卷改绑 ${trimmedCand}）`
              : '网页端异常处理工作台更正已入库答卷'),
      }
      if (!anonymous) {
        payload.expected_candidate_number = sheet.candidate_number || ''
        if (sheet.bound_student?.id) payload.expected_student_id = sheet.bound_student.id
        if (candCheck?.student?.id) payload.target_student_id = candCheck.student.id
        payload.absent_mark = absent
        if (options.swapWithOccupying && activeOccupying?.submission_id) {
          payload.swap_with_submission_id = activeOccupying.submission_id
        } else {
          payload.candidate_number = trimmedCand
          if (options.reassignOccupying && activeOccupying?.submission_id) {
            payload.reassign_occupying = {
              submission_id: activeOccupying.submission_id,
              new_candidate_number: occupyingNewCand.trim(),
            }
          }
        }
      }
      const res = await send<Row>(`/paper-workbench/submissions/${encodeURIComponent(sheet.submission_id)}/save`, payload, 'POST')
      announceChanges(['submissions', 'pages', 'exceptions', 'rosters', 'results', 'review-progress'])
      if (res.swapped) {
        message.success(`已完成双卷互换：本卷归属「${res.swapped.this_new_name}（${res.swapped.this_new_candidate}）」，对方卷归属「${res.swapped.other_new_name}（${res.swapped.other_new_candidate}）」`)
      } else if (res.reassigned_occupying) {
        message.success(`已链式改绑：占用卷改至 ${res.reassigned_occupying.new_student_name}，本卷改至 ${res.student_name}`)
      } else {
        message.success(`整份题卡已归入「${res.student_name || res.candidate_number || '已更新'}」${res.released_student?.status === 'unscanned' ? `，${res.released_student.name}已恢复未扫描` : ''}`)
      }
      const nextKey = options.advance ? pickNextPendingKey(sheet.sheet_key) : sheet.sheet_key
      await loadQueue(nextKey)
      if (!options.advance || nextKey === sheet.sheet_key) {
        await loadSheetDetail(sheet.sheet_key)
      }
    } catch (err) {
      message.error((err as Error).message || '保存修改失败')
    } finally {
      setSaving(false)
    }
  }

  async function handleExcludeUnpaired(keysToExclude: string[]) {
    if (!keysToExclude.length || saving) return
    setSaving(true)
    try {
      const res = await send<Row>(
        '/paper-workbench/unpaired/exclude',
        {
          items: keysToExclude,
          reason: reason.trim() || '网页端异常处理工作台排除无效扫描卷',
        },
        'POST',
      )
      announceChanges(['pages', 'exceptions', 'scan-batches', 'submissions', 'results'])
      message.success(`已排除 ${res.excluded_sheets || keysToExclude.length} 张无效扫描卷`)
      setSelectedKeys(prev => prev.filter(k => !keysToExclude.includes(k)))
      const nextKey = keysToExclude.includes(activeKey) ? pickNextPendingKey(activeKey) : activeKey
      await loadQueue(nextKey)
    } catch (err) {
      message.error((err as Error).message || '排除失败')
    } finally {
      setSaving(false)
    }
  }

  async function handleDeleteUnmarkedSubmission() {
    if (!sheet || sheet.kind !== 'submission' || !sheet.submission_id || !activeSheetGroupId || saving) return
    setSaving(true)
    try {
      await send(`/groups/${encodeURIComponent(activeSheetGroupId)}/submissions/batch-delete`, {
        submission_ids: [sheet.submission_id],
        reason: reason.trim() || '在网页端异常处理工作台删除未批阅答卷以便重新扫描',
      })
      announceChanges(['submissions', 'pages', 'scan-batches', 'exceptions', 'rosters', 'results'])
      message.success('已删除该份未批阅答卷，可重新扫描上传')
      const nextKey = pickNextPendingKey(sheet.sheet_key)
      await loadQueue(nextKey)
    } catch (err) {
      message.error((err as Error).message || '删除答卷失败')
    } finally {
      setSaving(false)
    }
  }

  const filteredGroups = useMemo(
    () => groups.filter(g => !projectId || g.project_id === projectId),
    [groups, projectId],
  )
  const selectedGroupMeta = useMemo(
    () => groups.find(g => g.id === (groupId || sheet?.context?.group_id)),
    [groups, groupId, sheet?.context?.group_id],
  )
  const unpairedVisibleKeys = useMemo(
    () => items.filter(it => it.kind === 'unpaired' && !it.frozen).map(it => String(it.sheet_key)),
    [items],
  )
  const validSelectedUnpaired = useMemo(
    () => selectedKeys.filter(k => unpairedVisibleKeys.includes(k)),
    [selectedKeys, unpairedVisibleKeys],
  )

  return (
    <main className={`pw-fullscreen${embedded ? ' is-embedded' : ''}`} aria-label="网页版答题卡异常与纠错工作台">
      <header className="pw-topbar">
        <Space wrap size={8}>
          {!embedded && (
            <>
              <Button icon={<ArrowLeftOutlined />} onClick={() => onExit(returnHash)}>
                返回
              </Button>
              <Typography.Text strong style={{ fontSize: 15 }}>
                答题卡异常与易名纠错工作台
              </Typography.Text>
            </>
          )}
          <Select
            allowClear
            showSearch
            optionFilterProp="label"
            placeholder="全部考试项目"
            style={{ width: 200 }}
            value={projectId || undefined}
            options={projects.map(p => ({ value: p.id, label: p.name }))}
            onChange={val => {
              setProjectId(val || '')
              setGroupId('')
              setSelectedKeys([])
            }}
          />
          <Select
            allowClear
            showSearch
            optionFilterProp="label"
            placeholder="全部科目 / 题卡（按待处理优先）"
            style={{ width: 320 }}
            value={groupId || undefined}
            options={filteredGroups.map(g => ({
              value: g.id,
              label: `${g.subject_name ? `${g.subject_name} · ` : ''}${g.name}（待处理 ${g.pending_count} / 已入库 ${g.admitted_count}）`,
            }))}
            onChange={val => {
              setGroupId(val || '')
              setSelectedKeys([])
            }}
          />
          {sheet?.context && !anonymous && sheet.context.roster_expected_count > 0 && (
            <Tag color="blue" style={{ marginInlineEnd: 0 }}>
              应考 {sheet.context.roster_expected_count} · 已入库 {sheet.context.roster_admitted_count} · 缺卷未入库{' '}
              <b>{sheet.context.roster_unscanned_count}</b>
            </Tag>
          )}
        </Space>

        <Space wrap size={6}>
          <Button
            size="small"
            icon={<ArrowLeftOutlined />}
            disabled={activeIndex <= 0}
            onClick={() => activeIndex > 0 && setActiveKey(String(items[activeIndex - 1].sheet_key))}
          >
            上一张
          </Button>
          <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
            {items.length ? `第 ${Math.max(1, activeIndex + 1)} / ${items.length} 张` : '0 张'}
            {pendingCountInQueue > 0 ? `（待处理 ${pendingCountInQueue}）` : ''}
          </Typography.Text>
          <Button
            size="small"
            icon={<ArrowRightOutlined />}
            iconPosition="end"
            disabled={activeIndex < 0 || activeIndex >= items.length - 1}
            onClick={() => activeIndex >= 0 && activeIndex < items.length - 1 && setActiveKey(String(items[activeIndex + 1].sheet_key))}
          >
            下一张
          </Button>
          <Button size="small" icon={<ReloadOutlined />} loading={queueLoading || sheetLoading} onClick={async () => {
            const selected = await loadQueue(activeKey)
            if (selected && selected === activeKey) await loadSheetDetail(selected)
          }}>
            刷新
          </Button>
        </Space>
      </header>

      <div className="pw-body">
        {/* Column 1: Scanner-style Left Queue */}
        <aside className="pw-queue" aria-label="答题卡处理队列">
          <div className="pw-queue-head">
            <Segmented
              size="small"
              block
              value={view}
              onChange={v => {
                setView(v as WorkbenchView)
                setSelectedKeys([])
              }}
              options={[
                { value: 'pending', label: `待处理${selectedGroupMeta ? ` (${selectedGroupMeta.pending_count})` : ''}` },
                { value: 'admitted', label: '已入库查纠' },
                { value: 'all', label: '全部' },
              ]}
            />
            <Input
              size="small"
              allowClear
              prefix={<SearchOutlined />}
              placeholder="搜考号 / 姓名 / 班级 / 异常原因"
              value={searchText}
              onChange={e => setSearchText(e.target.value)}
            />
            {unpairedVisibleKeys.length > 0 && (
              <div className="pw-queue-batch">
                <Checkbox
                  checked={validSelectedUnpaired.length > 0 && validSelectedUnpaired.length === unpairedVisibleKeys.length}
                  indeterminate={validSelectedUnpaired.length > 0 && validSelectedUnpaired.length < unpairedVisibleKeys.length}
                  onChange={() =>
                    setSelectedKeys(
                      validSelectedUnpaired.length === unpairedVisibleKeys.length ? [] : [...unpairedVisibleKeys],
                    )
                  }
                >
                  <span style={{ fontSize: 12 }}>选未入库 ({validSelectedUnpaired.length})</span>
                </Checkbox>
                {validSelectedUnpaired.length > 0 && (
                  <Popconfirm
                    title={`批量排除已选 ${validSelectedUnpaired.length} 张未入库题卡？`}
                    description="排除后不再计入待处理队列，并自动关闭关联异常。"
                    okText="确认批量排除"
                    okButtonProps={{ danger: true }}
                    onConfirm={() => void handleExcludeUnpaired(validSelectedUnpaired)}
                  >
                    <Button size="small" danger loading={saving}>
                      批量排除
                    </Button>
                  </Popconfirm>
                )}
              </div>
            )}
          </div>

          <div className="pw-queue-list">
            {queueError && <Alert type="error" showIcon message={queueError} />}
            {queueLoading && items.length === 0 ? (
              <div style={{ padding: 32, textAlign: 'center' }}>
                <Spin tip="正在加载题卡队列…" />
              </div>
            ) : items.length === 0 ? (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={
                  view === 'pending'
                    ? '当前范围没有待处理的异常或未入库答题卡（如需修改已入库卷的易名登记，请切至「已入库查纠」）'
                    : '未找到匹配的答题卡'
                }
              />
            ) : (
              items.map((item, idx) => {
                const isActive = item.sheet_key === activeKey
                const canCheck = item.kind === 'unpaired' && !item.frozen
                const checked = validSelectedUnpaired.includes(item.sheet_key)
                const titleCand = item.candidate_number || '未识读考号'
                const titleName = item.student_name ? ` · ${item.student_name}` : ''
                return (
                  <div
                    key={item.sheet_key}
                    className={`pw-queue-item${isActive ? ' is-active' : ''}${item.has_conflict ? ' is-conflict' : item.stage_group === 'blocked' ? ' is-blocked' : ''}`}
                    onClick={() => setActiveKey(String(item.sheet_key))}
                  >
                    {canCheck && (
                      <Checkbox
                        checked={checked}
                        onClick={e => e.stopPropagation()}
                        onChange={() =>
                          setSelectedKeys(prev =>
                            prev.includes(item.sheet_key)
                              ? prev.filter(x => x !== item.sheet_key)
                              : [...prev, String(item.sheet_key)],
                          )
                        }
                      />
                    )}
                    <div className="pw-queue-meta">
                      <div className="pw-queue-row">
                        <span className="pw-queue-title" title={`${titleCand}${titleName}`}>
                          #{idx + 1} {titleCand}
                          {titleName}
                        </span>
                        <Tag color={item.stage_color} style={{ marginInlineEnd: 0, fontSize: 11, lineHeight: '18px' }}>
                          {item.stage_label}
                        </Tag>
                      </div>
                      <div className="pw-queue-sub" title={item.scope_title}>
                        {[item.subject_name || item.card_name, item.class_name, `${item.page_count}/${item.expected_sides}面`]
                          .filter(Boolean)
                          .join(' · ')}
                      </div>
                      {item.primary_issue && (
                        <div className="pw-queue-issue" title={item.primary_issue}>
                          {item.primary_issue}
                        </div>
                      )}
                    </div>
                  </div>
                )
              })
            )}
            {totalItems > items.length && (
              <Typography.Text type="secondary" style={{ fontSize: 11.5, textAlign: 'center', padding: 6 }}>
                仅展示前 {items.length} / {totalItems} 张，请用上方科目或搜索词缩小范围
              </Typography.Text>
            )}
          </div>
        </aside>

        {/* Column 2: Center High-Res Viewer / 4-Corner Manual Alignment / Side-by-Side Conflict Comparison */}
        <section className="pw-stage" aria-label="原卷核查与比对区">
          <div className="pw-stage-toolbar">
            <Space wrap size={6}>
              {pages.length > 0 && (
                <Segmented
                  size="small"
                  value={currentPage?.side || 'front'}
                  onChange={v => {
                    setActiveSide(v as 'front' | 'back')
                    setAlignMode(false)
                  }}
                  options={pages.map((p, idx) => ({
                    value: p.side,
                    label: p.side === 'front' ? '正面' : p.side === 'back' ? '背面' : `第 ${idx + 1} 面`,
                  }))}
                />
              )}
              {activeOccupying && !alignMode && (
                <Segmented
                  size="small"
                  value={compareMode}
                  onChange={v => setCompareMode(v as 'current' | 'occupying' | 'split')}
                  options={[
                    { value: 'current', label: '当前卷' },
                    { value: 'split', label: '左右同屏比对占用卷', icon: <ColumnWidthOutlined /> },
                    { value: 'occupying', label: `仅看已入库占用卷（${activeOccupying.student_name || activeOccupying.candidate_number}）` },
                  ]}
                />
              )}
              {currentPage && !scansPurged && (
                <Button
                  size="small"
                  type={alignMode ? 'primary' : 'default'}
                  icon={<ScanOutlined />}
                  disabled={frozen}
                  onClick={() => setAlignMode(v => !v)}
                >
                  {alignMode ? '返回原卷浏览' : '四点定位重识读'}
                </Button>
              )}
            </Space>

            {!alignMode && (
              <Space wrap size={4}>
                <Button
                  size="small"
                  icon={<ZoomOutOutlined />}
                  disabled={zoom <= MIN_ZOOM}
                  onClick={() => updateZoom(z => z - 0.25)}
                >
                  缩小
                </Button>
                <Button size="small" onClick={() => updateZoom(() => 1)}>
                  {Math.round(zoom * 100)}% 适应
                </Button>
                <Button
                  size="small"
                  icon={<ZoomInOutlined />}
                  disabled={zoom >= MAX_ZOOM}
                  onClick={() => updateZoom(z => z + 0.25)}
                >
                  放大
                </Button>
                <Button
                  size="small"
                  type={osdEnabled ? 'primary' : 'default'}
                  onClick={toggleOsd}
                >
                  OSD 识读层
                </Button>
              </Space>
            )}
          </div>

          {sheetLoading ? (
            <div className="pw-viewport">
              <Spin size="large" tip="正在读取题卡数据…" />
            </div>
          ) : sheetError ? (
            <Alert type="error" showIcon message={sheetError} />
          ) : !sheet || !currentPage ? (
            <div className="pw-viewport">
              <Empty description={<span style={{ color: '#cbd5e1' }}>请在左侧选择要核查的答题卡</span>} />
            </div>
          ) : alignMode ? (
            <Card size="small" style={{ flex: 1, overflow: 'auto' }}>
              <AlignmentEditor
                key={currentPage.id}
                pageId={currentPage.id}
                initialReason={reason || '网页端工作台手动四点定位重识读'}
                onSaved={async () => {
                  setAlignMode(false)
                  announceChanges(['pages', 'exceptions', 'scan-batches', 'submissions', 'results'])
                  await loadSheetDetail(sheet.sheet_key)
                  await loadQueue(sheet.sheet_key)
                }}
              />
            </Card>
          ) : scansPurged ? (
            <div className="pw-viewport">
              <Alert type="info" showIcon message="该考试的原始扫描图像文件已清理，仍可在右侧核查与调整考生归属。" />
            </div>
          ) : (
            <div className={`pw-viewports${compareMode === 'split' && occupyingPage ? ' is-split' : ''}`}>
              {(compareMode === 'current' || compareMode === 'split') && (
                <ZoomPanCanvas
                  key={`cur:${currentPage.id}`}
                  imageUrl={currentPage.image_url}
                  badge={
                    sheet.kind === 'unpaired'
                      ? `当前待入库卷 · ${currentPage.side === 'front' ? '正面' : '背面'}（识读：${sheet.candidate_number || '空白'}）`
                      : `当前已入库卷 · ${sheet.bound_student?.name || ''}（${sheet.candidate_number || '无考号'}）`
                  }
                  zoom={zoom}
                  onZoomChange={updateZoom}
                  osdOverlay={
                    <OsdOverlay
                      enabled={osdEnabled}
                      geometry={(sheet as { osd_geometry?: OsdGeometry }).osd_geometry}
                      osd={(currentPage as { recognition_osd?: RecognitionOsd | null }).recognition_osd}
                      side={currentPage.side}
                      candidateNumber={sheet.candidate_number || currentPage.candidate_number}
                      selections={currentPage.effective_selections || currentPage.raw_selections}
                    />
                  }
                />
              )}
              {(compareMode === 'occupying' || compareMode === 'split') && occupyingPage && (
                <ZoomPanCanvas
                  key={`occ:${occupyingPage.id}`}
                  imageUrl={occupyingPage.image_url}
                  badge={`占用考号的已入库卷 · 现登记在「${activeOccupying?.student_name}（${activeOccupying?.candidate_number}）」名下 — 请核对卷头真实姓名`}
                  zoom={zoom}
                  onZoomChange={updateZoom}
                />
              )}
            </div>
          )}
        </section>

        {/* Column 3: Right Inspector (Scanner Errors, Candidate & Mis-registration Fix, Objective Matrix) */}
        <aside className="pw-inspector" aria-label="异常诊断与纠错表单">
          {!sheet ? (
            <div style={{ padding: 32 }}>
              <Empty description="暂无选中题卡" />
            </div>
          ) : (
            <>
              <div className="pw-inspector-scroll">
                {frozen && (
                  <Alert
                    type="warning"
                    showIcon
                    message="该题卡成绩已发布锁定，当前仅可查看；如需修改，请先到该题卡「成绩」页发起成绩复核。"
                  />
                )}

                {/* 1. Scanner & Cloud Error Diagnostics Banner */}
                <Card
                  size="small"
                  title={
                    <Space size={6}>
                      <ExclamationCircleOutlined style={{ color: '#d97706' }} />
                      <span>扫描端与云端诊断明细</span>
                      <Tag color={sheet.kind === 'unpaired' ? 'orange' : 'green'} style={{ marginInlineEnd: 0 }}>
                        {sheet.kind === 'unpaired' ? '未入库待处理' : `已入库${sheet.has_marks ? ` · 已评 ${sheet.mark_count} 题次` : ''}`}
                      </Tag>
                    </Space>
                  }
                >
                  {Array.isArray(sheet.diagnostics) && sheet.diagnostics.length > 0 ? (
                    <Space direction="vertical" size={6} style={{ width: '100%' }}>
                      {sheet.diagnostics.map((d: Row, idx: number) => (
                        <Alert
                          key={idx}
                          type={d.level === 'error' ? 'error' : d.level === 'warning' ? 'warning' : 'info'}
                          showIcon
                          style={{ padding: '6px 10px' }}
                          message={
                            <span style={{ fontSize: 12.5 }}>
                              <strong>[{d.source}]</strong> {d.message}
                            </span>
                          }
                        />
                      ))}
                    </Space>
                  ) : (
                    <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
                      当前答卷无未解决的系统异常；您可在此核对原卷图像、纠正易名登记（改绑或互换考号）或修改客观题填涂。
                    </Typography.Text>
                  )}

                  {currentPage?.quality_metrics && (
                    <div style={{ marginTop: 6, fontSize: 11.5, color: 'var(--text-secondary, #64748b)' }}>
                      扫描采集指标：{currentPage.quality_metrics}
                    </div>
                  )}

                  {currentPage?.dual_recognition === 'mismatch' && currentPage?.cloud_recognition && (
                    <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px dashed #e2e8f0' }}>
                      <Space wrap size={6}>
                        <Button size="small" disabled={frozen || saving} onClick={() => applyDualChoice('local')}>
                          采用扫描端识读
                        </Button>
                        <Button
                          size="small"
                          type="primary"
                          ghost
                          icon={<CheckOutlined />}
                          disabled={frozen || saving}
                          onClick={() => applyDualChoice('cloud')}
                        >
                          采用云端识读
                        </Button>
                      </Space>
                    </div>
                  )}
                </Card>

                {/* 2. Candidate Identity, Roster Search & Mis-registration ("易名登记") Resolution */}
                {!anonymous && (
                  <Card
                    size="small"
                    title={
                      <Space size={6}>
                        <IdcardOutlined />
                        <span>考生身份核对与易名纠错</span>
                      </Space>
                    }
                  >
                    <Space direction="vertical" size={10} style={{ width: '100%' }}>
                      {/* Smart 1-click suggestions for partial/1-digit-off candidate numbers */}
                      {Array.isArray(sheet.candidate_suggestions) && sheet.candidate_suggestions.length > 0 && (
                        <div>
                          <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
                            智能相似考号推荐（点击一键填入）：
                          </Typography.Text>
                          <Space wrap size={[4, 4]}>
                            {sheet.candidate_suggestions.map((sug: Row) => (
                              <Tag
                                key={sug.candidate_number}
                                color={sug.occupancy === 'none' ? 'success' : 'warning'}
                                style={{ cursor: frozen ? 'not-allowed' : 'pointer', marginInlineEnd: 0 }}
                                onClick={() => {
                                  if (!frozen) setCandidate(String(sug.candidate_number))
                                }}
                              >
                                {sug.candidate_number} · {sug.name}
                                {sug.class_name ? `(${sug.class_name})` : ''} ·{' '}
                                {sug.occupancy === 'none' ? '未入库' : '已入库'}
                              </Tag>
                            ))}
                          </Space>
                        </div>
                      )}

                      <div>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                          <Typography.Text strong style={{ fontSize: 12.5 }}>
                            本卷归属准考证号（原始识读：{sheet.candidate_number || '空'}）
                          </Typography.Text>
                          {checkingCand && <Spin size="small" />}
                        </div>
                        <Input
                          aria-label="本卷准考证号"
                          placeholder={`输入 ${expectedCandLen} 位纯数字考号，或在下方搜姓名点选`}
                          value={candidate}
                          disabled={frozen || saving}
                          onFocus={() => setStudentPickerTarget('current')}
                          onChange={e => setCandidate(e.target.value.replace(/[^\d]/g, ''))}
                        />
                        {candCheck && (
                          <div style={{ marginTop: 5 }}>
                            <Tag
                              color={
                                candCheck.status === 'available'
                                  ? 'success'
                                  : candCheck.status === 'occupied'
                                    ? 'warning'
                                    : 'error'
                              }
                              icon={
                                candCheck.status === 'available' ? <CheckCircleOutlined /> : <WarningOutlined />
                              }
                              style={{ whiteSpace: 'normal', height: 'auto', padding: '3px 8px' }}
                            >
                              {candCheck.message}
                            </Tag>
                          </div>
                        )}
                        {sheet.kind === 'submission' && candidate !== sheet.candidate_number
                          && candCheck?.status === 'available' && <Alert type="info" showIcon style={{ marginTop: 8 }}
                            message={`整份题卡将转给 ${candCheck.student?.name || candidate}`}
                            description="原考生释放这份题卡的扫描占位，保留应考名单；本科目没有其他答卷时恢复未扫描，原卷和评分随题卡保留。" />}
                      </div>

                      {/* Mis-registration / Occupied Candidate Dedicated Panel */}
                      {activeOccupying && (
                        <div className="pw-conflict-box">
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <Typography.Text strong style={{ color: '#c2410c', fontSize: 12.5 }}>
                              <WarningOutlined /> 考号占用 / 易名登记专案处理
                            </Typography.Text>
                            <Button
                              size="small"
                              type={compareMode === 'split' ? 'primary' : 'default'}
                              icon={<ColumnWidthOutlined />}
                              onClick={() => setCompareMode(m => (m === 'split' ? 'current' : 'split'))}
                            >
                              {compareMode === 'split' ? '退出同屏比对' : '左右同屏核对两卷姓名'}
                            </Button>
                          </div>

                          <Typography.Text style={{ fontSize: 12 }}>
                            考号 <b>{activeOccupying.candidate_number}</b>（{activeOccupying.student_name}
                            {activeOccupying.class_name ? ` · ${activeOccupying.class_name}` : ''}）名下已有一份入库答卷
                            {activeOccupying.has_marks ? `（已评 ${activeOccupying.mark_count} 题次）` : '（尚未批阅）'}。
                            请点击上方「左右同屏核对两卷姓名」确认那份占用卷的真实作答人：
                          </Typography.Text>

                          {activeOccupying.scope === 'same_group' && (
                            <>
                              {/* Action 1: Rebind occupying sheet to its true owner */}
                              <div
                                style={{
                                  padding: 8,
                                  borderRadius: 6,
                                  background: 'var(--bg-surface, #ffffff)',
                                  border: '1px solid #fed7aa',
                                }}
                              >
                                <Typography.Text strong style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
                                  情况 A（他人误涂导致易名登记）：将占用卷改绑还给原主（保留其全部评分）
                                </Typography.Text>
                                <Space.Compact style={{ width: '100%' }}>
                                  <Input
                                    size="small"
                                    placeholder="点此输入占用卷真实考号，或点选下方缺卷考生"
                                    value={occupyingNewCand}
                                    disabled={frozen || saving}
                                    onFocus={() => setStudentPickerTarget('occupying')}
                                    onChange={e => setOccupyingNewCand(e.target.value.replace(/[^\d]/g, ''))}
                                  />
                                  <Button
                                    size="small"
                                    type="primary"
                                    loading={saving}
                                    disabled={frozen || !occupyingNewCand.trim() || occCheck?.status !== 'available'}
                                    onClick={() =>
                                      sheet.kind === 'unpaired'
                                        ? void handleSaveUnpaired({ advance: true, reassignOccupying: true })
                                        : void handleSaveSubmission({ advance: false, reassignOccupying: true })
                                    }
                                  >
                                    {sheet.kind === 'unpaired' ? '改绑占用卷并入库本卷' : '链式改绑两份答卷'}
                                  </Button>
                                </Space.Compact>
                                {occCheck && (
                                  <div style={{ marginTop: 4, fontSize: 11.5, color: occCheck.status === 'available' ? '#15803d' : '#dc2626' }}>
                                    {occCheck.message}
                                  </div>
                                )}
                              </div>

                              {/* Action 2 (Submission <-> Submission): Direct Atomic Swap! */}
                              {sheet.kind === 'submission' && (
                                <div
                                  style={{
                                    padding: 8,
                                    borderRadius: 6,
                                    background: 'var(--bg-surface, #ffffff)',
                                    border: '1px solid #fed7aa',
                                  }}
                                >
                                  <Typography.Text strong style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
                                    情况 B（两名考生互涂了对方考号）：两份答卷直接互换考生归属（各自保留评分）
                                  </Typography.Text>
                                  <Button
                                    size="small"
                                    block
                                    icon={<SwapOutlined />}
                                    loading={saving}
                                    disabled={frozen}
                                    onClick={() => void handleSaveSubmission({ swapWithOccupying: true })}
                                  >
                                    将本卷（{sheet.bound_student?.name || sheet.candidate_number}）与「
                                    {activeOccupying.student_name || activeOccupying.candidate_number}」直接互换考号
                                  </Button>
                                </div>
                              )}

                              {/* Action 3 (Unpaired -> Existing): Duplicate Rescan Overwrite */}
                              {sheet.kind === 'unpaired' && (
                                <div
                                  style={{
                                    padding: 8,
                                    borderRadius: 6,
                                    background: 'var(--bg-surface, #ffffff)',
                                    border: '1px solid #fed7aa',
                                  }}
                                >
                                  <Typography.Text strong style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
                                    情况 B（确认为同一考生重复扫描）：用当前新扫卷覆盖旧卷
                                  </Typography.Text>
                                  {activeOccupying.has_marks && (
                                    <Checkbox
                                      checked={confirmInvalidateMarks}
                                      disabled={frozen || saving}
                                      onChange={e => setConfirmInvalidateMarks(e.target.checked)}
                                      style={{ fontSize: 12, marginBottom: 6 }}
                                    >
                                      已知悉旧卷有 {activeOccupying.mark_count} 条主观题评分，确认作废旧分并覆盖
                                    </Checkbox>
                                  )}
                                  <Button
                                    size="small"
                                    danger
                                    block
                                    loading={saving}
                                    disabled={frozen || (activeOccupying.has_marks && !confirmInvalidateMarks)}
                                    onClick={() => void handleSaveUnpaired({ advance: true, overwriteExisting: true })}
                                  >
                                    确认系重扫，覆盖旧答卷并入库
                                  </Button>
                                </div>
                              )}
                            </>
                          )}
                        </div>
                      )}

                      {/* Quick Student Directory Picker (by handwritten name / class / unscanned roster) */}
                      <div>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4, flexWrap: 'wrap', gap: 4 }}>
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            对照原卷手写姓名快速检索（当前填入：{studentPickerTarget === 'occupying' ? <b>占用卷原主</b> : <b>本卷考生</b>}）：
                          </Typography.Text>
                          <Segmented
                            size="small"
                            value={studentFilter}
                            onChange={v => setStudentFilter(v as 'unscanned' | 'all' | 'admitted')}
                            options={[
                              { value: 'unscanned', label: `缺卷未入库 (${studentsData.roster_unscanned_count})` },
                              { value: 'all', label: '全部' },
                              { value: 'admitted', label: '已入库' },
                            ]}
                          />
                        </div>
                        <Input
                          size="small"
                          allowClear
                          prefix={<SearchOutlined />}
                          placeholder="输入卷头手写姓名、班级（如 3班）或考号片段"
                          value={studentQuery}
                          onChange={e => setStudentQuery(e.target.value)}
                          style={{ marginBottom: 6 }}
                        />
                        <div className="pw-student-list">
                          {studentsLoading ? (
                            <div style={{ padding: 12, textAlign: 'center' }}>
                              <Spin size="small" />
                            </div>
                          ) : studentsData.items.length === 0 ? (
                            <div style={{ padding: 10, textAlign: 'center', fontSize: 12, color: '#94a3b8' }}>
                              未找到匹配考生（可切换到「全部」搜全校学生库）
                            </div>
                          ) : (
                            studentsData.items.map(stu => (
                              <div
                                key={stu.id}
                                className="pw-student-row"
                                onClick={() => {
                                  if (frozen || saving) return
                                  if (studentPickerTarget === 'occupying') {
                                    setOccupyingNewCand(String(stu.candidate_number))
                                  } else {
                                    setCandidate(String(stu.candidate_number))
                                  }
                                }}
                              >
                                <span>
                                  <strong>{stu.name}</strong> · {stu.candidate_number}
                                  {stu.class_name ? ` · ${stu.class_name}` : ''}
                                </span>
                                <Tag
                                  color={stu.occupancy === 'none' ? 'green' : 'orange'}
                                  style={{ marginInlineEnd: 0, fontSize: 11 }}
                                >
                                  {stu.occupancy === 'none'
                                    ? '缺卷可绑'
                                    : stu.occupancy === 'same_group'
                                      ? '已入库'
                                      : '同科他卡已入库'}
                                </Tag>
                              </div>
                            ))
                          )}
                        </div>
                      </div>

                      {sheet.context?.attendance && (
                        <Checkbox checked={absent} disabled={frozen || saving} onChange={e => setAbsent(e.target.checked)}>
                          标记该生缺考
                        </Checkbox>
                      )}

                      {Array.isArray(sheet.candidate_history) && sheet.candidate_history.length > 0 && (
                        <Alert
                          type="info"
                          style={{ padding: '6px 10px' }}
                          message={
                            <div style={{ fontSize: 11.5 }}>
                              <strong>历史改绑记录：</strong>
                              {sheet.candidate_history.map((h: Row, i: number) => (
                                <div key={i}>
                                  {h.old_candidate_number || '无'} <ArrowRightOutlined /> <b>{h.new_candidate_number}</b>
                                  {h.reason ? `（${h.reason}）` : ''}
                                </div>
                              ))}
                            </div>
                          }
                        />
                      )}
                    </Space>
                  </Card>
                )}

                {/* 3. Objective Choices Matrix for Current Side */}
                <Card
                  size="small"
                  title={`客观题填涂核对 · ${currentPage?.side === 'back' ? '背面' : '正面'}（${currentPageQuestions.length} 题）`}
                >
                  {currentPage?.status === 'received' ? <Alert type="info" showIcon
                    message="客观题尚在云端识读，请完成后刷新" description="识读完成后显示选项，再核对并保存。" /> : currentPageQuestions.length === 0 ? (
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      当前扫描面无客观题区域
                    </Typography.Text>
                  ) : (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(118px, 1fr))', gap: 8 }}>
                      {currentPageQuestions.map(q => {
                        const curVals = (currentPage && pageSelections[currentPage.id]?.[q.id]) || []
                        const over = q.type === 'single' && curVals.length > 1
                        return (
                          <div key={q.id} style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                              <strong>
                                第 {q.number} 题{q.type === 'multiple' ? ' (多)' : ''}
                              </strong>
                              {over && <span style={{ color: '#d97706', fontSize: 11 }}>多涂</span>}
                            </div>
                            <Select
                              size="small"
                              mode="multiple"
                              allowClear
                              placeholder="空白"
                              disabled={frozen || saving || currentPage?.status === 'received'}
                              value={curVals}
                              options={Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ'.slice(0, q.options || 4), v => ({
                                label: v,
                                value: v,
                              }))}
                              onChange={vals => {
                                if (!currentPage) return
                                setPageSelections(prev => ({
                                  ...prev,
                                  [currentPage.id]: {
                                    ...(prev[currentPage.id] || {}),
                                    [q.id]: [...vals].sort(),
                                  },
                                }))
                              }}
                            />
                          </div>
                        )
                      })}
                    </div>
                  )}
                </Card>

                <Input
                  size="small"
                  maxLength={300}
                  disabled={frozen || saving}
                  value={reason}
                  onChange={e => setReason(e.target.value)}
                  placeholder="核查或纠错备注说明（选填，记入审计日志）"
                />
              </div>

              {/* Sticky Footer Actions */}
              <div className="pw-inspector-footer">
                {sheet.kind === 'unpaired' ? (
                  <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
                    <Space wrap size={6}>
                      <Button
                        type="primary"
                        icon={<SaveOutlined />}
                        loading={saving}
                        disabled={frozen || (!anonymous && candCheck?.status === 'occupied')}
                        onClick={() => void handleSaveUnpaired({ advance: true })}
                      >
                        保存并入库（下一张）
                      </Button>
                      <Button
                        loading={saving}
                        disabled={frozen || (!anonymous && candCheck?.status === 'occupied')}
                        onClick={() => void handleSaveUnpaired({ advance: false })}
                      >
                        仅保存入库
                      </Button>
                    </Space>
                    <Popconfirm
                      title="确认排除此张未入库扫描卷？"
                      description="排除后不再参与入库统计，并自动关闭该卷关联异常。"
                      okText="确认排除"
                      okButtonProps={{ danger: true }}
                      onConfirm={() => void handleExcludeUnpaired([sheet.sheet_key])}
                    >
                      <Button danger icon={<DeleteOutlined />} disabled={frozen || saving}>
                        排除无效卷
                      </Button>
                    </Popconfirm>
                  </Space>
                ) : (
                  <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
                    <Space wrap size={6}>
                      <Button
                        type="primary"
                        icon={<SaveOutlined />}
                        loading={saving}
                        disabled={frozen || (!anonymous && candCheck?.status === 'occupied')}
                        onClick={() => void handleSaveSubmission({ advance: false })}
                      >
                        保存更正（考号/选项）
                      </Button>
                    </Space>
                    {!sheet.has_marks && (
                      <Popconfirm
                        title="删除这份尚未批阅的已入库答卷？"
                        description="删除后释放该准考证号，可直接重新扫描上传。"
                        okText="确认删除"
                        okButtonProps={{ danger: true }}
                        onConfirm={() => void handleDeleteUnmarkedSubmission()}
                      >
                        <Button danger icon={<DeleteOutlined />} disabled={frozen || saving}>
                          删除以便重扫
                        </Button>
                      </Popconfirm>
                    )}
                  </Space>
                )}
              </div>
            </>
          )}
        </aside>
      </div>
    </main>
  )
}

export default PaperWorkbench
