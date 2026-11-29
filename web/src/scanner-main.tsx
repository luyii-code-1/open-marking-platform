import { DownOutlined, ZoomInOutlined, ZoomOutOutlined } from '@ant-design/icons'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Alert,
  App,
  Breadcrumb,
  Card,
  ConfigProvider,
  Descriptions,
  Drawer,
  Dropdown,
  Input,
  InputNumber,
  Modal,
  Radio,
  Select,
  Space,
  Tag,
  Typography,
} from 'antd'
import { Button } from './Button'
import zhCN from 'antd/locale/zh_CN'
import { hasScannerHost, scannerCall, watchScanner } from './scanner-bridge'
import { uiTheme } from './uiTheme'
import { Brand } from './Brand'
import { cardName, subjectGrades, unassignedGrade } from './examNavigation'
import { scannerRoomState, type Paper, type ScanRun } from './scannerRoomPages'
import { summarizeScannerUpdate } from './scannerUpdate'
import {
  describeHostCapabilities,
  paperFaces,
  type BatchOperationKind,
  type BatchPreflightItem,
  type DeskFace,
  type DeskPaper,
} from './scannerWorkflow'
import { describeScanPaper, ScanDesk } from './ScanDesk'
import { ScanChoices } from './ScanChoices'
import { ScanConnection } from './ScanConnection'
import { ScannerSettings } from './ScannerSettings'
import './scanner.css'

type Row = Record<string, any> & { id: string }

const statusLabels: Record<string, string> = {
  open: '待扫描',
  frozen: '待核查',
  local_paired: '待上传',
  paired: '已上传确认',
  pending: '待上传',
  recognizing: '正在识别',
  uploaded: '已上传',
  blocked: '待核查',
  excluded: '已排除',
}

function Status({ value }: { value: string }) {
  return (
    <Tag color={value === 'blocked' || value === 'frozen' ? 'orange' : value === 'paired' || value === 'uploaded' ? 'green' : undefined}>
      {statusLabels[value] || value}
    </Tag>
  )
}

function legacyPapersToDeskPapers(papers: Paper[], options: { online: boolean; openRoster: boolean }): DeskPaper[] {
  return papers.map(paper => {
    const info = describeScanPaper(paper, options)
    const mapFace = (face?: Row): DeskFace | null =>
      face
        ? {
            id: face.id,
            batch_id: face.batch_id,
            sheet_number: face.sheet_number,
            side: face.side,
            sequence: face.sequence,
            status: face.status,
            error: face.error,
            candidate: face.candidate,
            absent: face.absent,
            excluded: face.status === 'excluded',
            synced: face.status === 'uploaded',
            local_file_available: true,
            recognized: face.recognized,
            local_cut_available: face.local_cut_available,
            roster_matched: face.roster_matched,
            student_name: face.student_name,
            created_at: face.created_at,
            batch_status: face.batch_status,
            batch_error: face.batch_error,
            roster_mode: face.roster_mode,
          }
        : null
    const front = mapFace(paper.front)
    const back = mapFace(paper.back)
    const primary = front || back
    return {
      id: paper.id,
      batch_id: primary?.batch_id || '',
      number: paper.number,
      duplex: paper.duplex,
      stage_group: info.group,
      stage_label: info.label,
      stage_color: info.color,
      issue_detail: info.detail || '',
      action_hint: info.actionHint,
      conflict: false,
      conflict_reason: '',
      source: 'local',
      created_at: primary?.created_at || '',
      front,
      back,
    }
  })
}

function Scanner() {
  const [state, setState] = useState<any>(null)
  const [busyKey, setBusyKey] = useState('')
  const [error, setError] = useState('')
  const [connection, setConnection] = useState(false)
  const [inProject, setInProject] = useState(false)
  const [subjectId, setSubject] = useState('')
  const [groupId, setGroup] = useState('')
  const [gradeId, setGrade] = useState('')
  const [batchId, setBatch] = useState('')
  const [scopeKey, setScopeKey] = useState('')
  const [firstSide, setFirstSide] = useState(localStorage.getItem('duplex-order-v2') || 'front')
  const [side, setSide] = useState('front')
  const [deviceOpen, setDeviceOpen] = useState(false)
  const devicePrompt = useRef('')
  const [projectStatus, setProjectStatus] = useState('in_progress')
  const [newBatchOpen, setNewBatchOpen] = useState(false)
  const [newBatchName, setNewBatchName] = useState('')
  const [newBatchCount, setNewBatchCount] = useState<number | null>(null)
  const [editBatchOpen, setEditBatchOpen] = useState(false)
  const [editBatchName, setEditBatchName] = useState('')
  const [editBatchCount, setEditBatchCount] = useState<number | null>(null)
  const [updateOpen, setUpdateOpen] = useState(false)
  const [updateRequesting, setUpdateRequesting] = useState(false)
  const [batchCounts, setBatchCounts] = useState<Record<string, number>>(() => {
    try {
      return JSON.parse(localStorage.getItem('omp-scan-batch-counts') || '{}')
    } catch {
      return {}
    }
  })

  // On-demand drawer state for reviewing a single paper (never steals focus automatically)
  const [drawerPaperId, setDrawerPaperId] = useState('')
  const [drawerSideIndex, setDrawerSideIndex] = useState(0)
  const [drawerZoom, setDrawerZoom] = useState(100)
  const [original, setOriginal] = useState('')
  const [corrected, setCorrected] = useState(false)
  const [originalError, setOriginalError] = useState('')
  const [answer, setAnswer] = useState<Row | null>(null)
  const [number, setNumber] = useState('')
  const [absent, setAbsent] = useState<boolean | null>(null)
  const [preview, setPreview] = useState<DeskFace | null>(null)
  const [image, setImage] = useState('')
  const [question, setQuestion] = useState('')
  const [previewBusy, setPreviewBusy] = useState(false)

  const [scanRun, setScanRun] = useState<(ScanRun & { groupId: string; scopeKey: string }) | null>(null)
  const [scanView, setScanView] = useState<'run' | 'room'>('room')
  const activeRun = useRef<ScanRun | undefined>(undefined)
  activeRun.current = scanView === 'run' && scanRun ? scanRun : undefined

  const { message, modal } = App.useApp()
  const currentBatch = useRef(batchId)
  const currentGroup = useRef(groupId)
  const currentScope = useRef(scopeKey)
  const reloadBusy = useRef(false)
  const mounted = useRef(true)
  const imageRequest = useRef(0)
  const selectionRequest = useRef(0)

  currentBatch.current = batchId
  currentGroup.current = groupId
  currentScope.current = scopeKey

  function rememberBatchCount(key: string, count: number | null) {
    setBatchCounts(prev => {
      const next = { ...prev }
      if (count && count > 0) next[key] = count
      else delete next[key]
      try {
        localStorage.setItem('omp-scan-batch-counts', JSON.stringify(next))
      } catch {}
      return next
    })
  }

  const reload = useCallback(async () => {
    if (reloadBusy.current || !hasScannerHost) return
    reloadBusy.current = true
    const reqBatch = currentBatch.current
    const reqGroup = currentGroup.current
    const reqScope = currentScope.current
    const reqRun = activeRun.current
    try {
      const base = await scannerCall<any>('state', {
        batch_id: reqBatch,
        group_id: reqGroup,
        scope_key: reqScope,
        page_scope: 'room',
        run: reqRun || null,
        offset: 0,
      })
      const next =
        base?.capabilities?.online_workflow === true || !reqBatch
          ? base
          : await scannerRoomState(scannerCall, reqBatch, 1, reqRun)
      if (
        mounted.current &&
        reqBatch === currentBatch.current &&
        reqGroup === currentGroup.current &&
        reqScope === currentScope.current &&
        reqRun === activeRun.current
      ) {
        setState(next)
        setError('')
      }
    } catch (e) {
      if (mounted.current) setError((e as Error).message)
    } finally {
      reloadBusy.current = false
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    void reload()
    let scheduled: ReturnType<typeof setTimeout> | undefined
    const stop = watchScanner(() => {
      if (scheduled) return
      scheduled = setTimeout(() => {
        scheduled = undefined
        void reload()
      }, 250)
    })
    const poll = setInterval(reload, 3000)
    return () => {
      mounted.current = false
      stop()
      clearInterval(poll)
      if (scheduled) clearTimeout(scheduled)
    }
  }, [reload])

  useEffect(() => {
    void reload()
  }, [batchId, groupId, scopeKey, scanView, scanRun, reload])

  const busy = !!busyKey
  const activeAction = useRef<symbol | null>(null)
  const actionKey = (method: string, args: Record<string, unknown> = {}) =>
    `${method}:${args.project_id || args.page_id || args.batch_id || args.group_id || ''}`

  async function action(method: string, args: Record<string, unknown> = {}, completed?: (result: any) => void) {
    if (activeAction.current && method !== 'stop') return
    const token = Symbol(method)
    activeAction.current = token
    setBusyKey(actionKey(method, args))
    setError('')
    try {
      const result = await scannerCall(method, args)
      completed?.(result)
      await reload()
      return result
    } catch (e) {
      message.error((e as Error).message)
      await reload()
    } finally {
      if (activeAction.current === token) {
        activeAction.current = null
        setBusyKey('')
      }
    }
  }

  const hostCaps = describeHostCapabilities(state)
  const updateInfo = summarizeScannerUpdate(state)
  const prefs = state?.device_preferences
  const driver = prefs?.driver || 'Twain'
  const device = prefs?.device?.id || ''
  const pack = state?.package
  const subject = pack?.subjects?.find((s: Row) => s.id === subjectId)
  const group = pack?.groups?.find((g: Row) => g.id === groupId)
  const batch = state?.batches?.find((b: Row) => b.id === batchId)
  const anonymous = group?.template?.statistics_sheet === true
  const attendance = !anonymous && group?.statistics_mode !== true
  const sessionOpen = state?.session_open === true
  const recoveryOnly = state?.recovery_only === true
  const revoked = state?.revoked === true
  const online = state?.online === true && !recoveryOnly && !revoked
  const deviceReady = !!device && (driver !== 'external' || prefs?.plugins?.some((p: Row) => p.id === prefs.plugin_id && p.available))

  useEffect(() => {
    if (sessionOpen && (batchId || scopeKey) && !deviceReady && devicePrompt.current !== (batchId || scopeKey)) {
      devicePrompt.current = batchId || scopeKey
      setDeviceOpen(true)
    }
  }, [sessionOpen, batchId, scopeKey, deviceReady])

  const cachedMap = new Map((state?.projects || []).map((p: Row) => [p.id, p]))
  const catalogProjects: Row[] = state?.catalog?.projects || []
  const projects: Row[] = recoveryOnly
    ? (state?.projects || [])
    : [...new Map([...catalogProjects, ...(state?.projects || []).filter((p: Row) => catalogProjects.some(c => c.id === p.id))].map((p: Row) => [p.id, p])).values()]
  const filteredProjects = projects.filter(p => projectStatus === 'all' || (p.exam_status || 'in_progress') === projectStatus)
  const localRecovery: Row[] = state?.local_recovery || []
  const orphanedRecovery = localRecovery.filter(r => !r.in_catalog)
  const recoveryServers = useMemo(() => {
    const list = new Set<string>(state?.cached_servers || [])
    return [...list]
  }, [state?.cached_servers])

  const grade = subject ? subjectGrades(subject, pack?.groups || []).find(g => g.id === gradeId) : undefined
  const openRoster = group?.roster_mode === 'open'
  const expectedCandidateLen = group?.template?.candidate_length || 0
  const matchedName = (group?.roster || []).find((r: Row) => r.candidate_number === number)?.name
  const validOpenNumber = openRoster && expectedCandidateLen > 0 && number.length === expectedCandidateLen && /^\d+$/.test(number)
  const canSaveAnswer = !!matchedName || validOpenNumber
  const locked = busy || !!state?.capturing || !!state?.syncing

  // Active batch group directory (server-merged when available, fallback to local batches for legacy host)
  const groupBatchesMerged: Row[] = useMemo(() => {
    if (!groupId) return []
    if (Array.isArray(state?.group_batches_merged)) return state.group_batches_merged
    const raw = ((state?.batches || []).filter((b: Row) => b.group_id === groupId)) as Row[]
    const map: Record<string, { anchor: Row; sheets: Row[] }> = {}
    for (const row of raw) {
      const key = row.local_group_id ? `group:${row.local_group_id}` : `batch:${row.id}`
      if (!map[key]) map[key] = { anchor: row, sheets: [] }
      map[key].sheets.push(row)
      if (row.created_at >= map[key].anchor.created_at) map[key].anchor = row
    }
    return Object.entries(map)
      .map(([key, { anchor, sheets }]) => ({
        id: anchor.id,
        scope_key: key,
        group_id: groupId,
        name: anchor.name || `批次 ${anchor.id.slice(0, 8)}`,
        local_group_id: anchor.local_group_id || '',
        expected_count: anchor.expected_count || 0,
        created_at: anchor.created_at,
        status: sheets.some(r => r.status === 'frozen' || (r.blocked || 0) > 0)
          ? 'blocked'
          : sheets.some(r => r.status === 'local_paired')
            ? 'local_paired'
            : sheets.some(r => r.total > 0) && sheets.every(r => r.status === 'paired' || !r.total)
              ? 'paired'
              : 'open',
        scanned_sheets: sheets.reduce((n, r) => n + (r.scanned_sheets ?? r.front_count ?? 0), 0),
        blocked_sheets: sheets.reduce((n, r) => n + (r.blocked || 0), 0),
        pending_sheets: sheets.filter(r => r.status === 'local_paired').reduce((n, r) => n + (r.paired_sheets ?? r.scanned_sheets ?? 1), 0),
        confirmed_sheets: sheets.filter(r => r.status === 'paired').reduce((n, r) => n + (r.paired_sheets ?? r.scanned_sheets ?? 1), 0),
        excluded_sheets: 0,
        has_remote: false,
        has_local: true,
        retryable: sheets.some(r => r.status === 'frozen' && String(r.error || '').startsWith('同步被服务器拒绝')),
        conflict: false,
        conflict_reason: '',
      }))
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
  }, [groupId, state?.group_batches_merged, state?.batches])

  const activeMergedBatch = groupBatchesMerged.find(b => b.scope_key === scopeKey || b.id === batchId)
  const roomSheets: Row[] = useMemo(() => {
    if (!groupId || (!batch && !scopeKey)) return []
    const targetKey = scopeKey || (batch?.local_group_id ? `group:${batch.local_group_id}` : `batch:${batch?.id || ''}`)
    return (state?.batches || []).filter(
      (r: Row) => r.group_id === groupId && (r.local_group_id ? `group:${r.local_group_id}` : `batch:${r.id}`) === targetKey,
    )
  }, [state?.batches, groupId, batch, scopeKey])

  const deskPapers: DeskPaper[] = useMemo(() => {
    if (hostCaps.onlineWorkflow && Array.isArray(state?.merged_papers)) {
      return state.merged_papers as DeskPaper[]
    }
    return legacyPapersToDeskPapers(state?.papers || [], { online, openRoster })
  }, [hostCaps.onlineWorkflow, state?.merged_papers, state?.papers, online, openRoster])

  const drawerPaper = useMemo(
    () => (drawerPaperId ? deskPapers.find(p => p.id === drawerPaperId) || null : null),
    [deskPapers, drawerPaperId],
  )
  const drawerFaces = useMemo(() => (drawerPaper ? paperFaces(drawerPaper) : []), [drawerPaper])
  const activeDrawerFace = drawerFaces[drawerSideIndex] || drawerFaces[0] || null

  const pendingSheets = roomSheets.filter(r => r.status === 'local_paired')
  const retryableUploadSheets = roomSheets.filter(r => r.status === 'frozen' && String(r.error || '').startsWith('同步被服务器拒绝'))
  const needsReview = deskPapers.some(p => p.stage_group === 'blocked') || roomSheets.some(r => r.status === 'frozen')

  async function checkClientUpdate(openPanel = true) {
    if (openPanel) setUpdateOpen(true)
    if (!hasScannerHost || !updateInfo.supported || !sessionOpen || !state?.online) return
    setUpdateRequesting(true)
    try {
      await scannerCall('checkUpdate', { manual: true })
      await reload()
    } catch (e) {
      if (openPanel) message.error((e as Error).message)
    } finally {
      if (mounted.current) setUpdateRequesting(false)
    }
  }

  function enterProject(result: Row) {
    const statistics = result.package?.project?.category === 'statistics' && result.package?.groups?.find((item: Row) => item.template?.statistics_sheet)
    setInProject(true)
    setSubject(statistics?.subject_id || '')
    setGrade(statistics ? statistics.grade_id || unassignedGrade : '')
    setGroup(statistics?.id || '')
    setBatch('')
    setScopeKey('')
    setDrawerPaperId('')
    if (statistics?.id && online && hostCaps.onlineWorkflow) {
      void scannerCall('syncGroup', { group_id: statistics.id, force: true }).then(() => reload()).catch(() => {})
    }
  }

  async function openProject(id: string) {
    await action('openProject', { project_id: id }, enterProject)
  }

  async function openGroup(id: string) {
    setGroup(id)
    setBatch('')
    setScopeKey('')
    setDrawerPaperId('')
    if (online && hostCaps.onlineWorkflow) {
      await action('syncGroup', { group_id: id, force: true })
    }
  }

  const expectedForBatch = (b?: Row) => {
    if (!b) return null
    if (typeof b.expected_count === 'number' && b.expected_count > 0) return b.expected_count
    const key = b.local_group_id || b.id
    if (batchCounts[key]) return batchCounts[key]
    if (batchCounts[b.id]) return batchCounts[b.id]
    const m = String(b.name || '').match(/（(\d+)张）/)
    return m ? Number(m[1]) : null
  }

  async function createCountedBatch(customName?: string, expectedCount?: number | null) {
    imageRequest.current++
    selectionRequest.current++
    setScanView('room')
    setScanRun(null)
    setDrawerPaperId('')
    setAnswer(null)
    if (!group || !pack) return
    if (!online) {
      message.warning('当前未在线连接服务器，无法新建批次。')
      return
    }
    if (group.template.sides === 2 && !firstSide) {
      setDeviceOpen(true)
      message.warning('请在扫描设置中选择双面出图顺序，然后重新开始扫描')
      return
    }
    const baseLabel = (customName || '').trim() || `第 ${groupBatchesMerged.length + 1} 批`
    const countValue = typeof expectedCount === 'number' && expectedCount > 0 ? expectedCount : 0
    const created = await action(
      'createBatch',
      {
        group_id: group.id,
        name: baseLabel,
        local_batch: true,
        local_group_id: 'new',
        expected_count: countValue,
        room_tag_ids: [],
        capture_mode: group.template.sides === 2 ? 'duplex' : 'separate',
        first_side: firstSide,
      },
      r => {
        rememberBatchCount(r.local_group_id || r.id, countValue || null)
        setBatch(r.id)
        setScopeKey(r.local_group_id ? `group:${r.local_group_id}` : `batch:${r.id}`)
      },
    )
    if (created) {
      setNewBatchOpen(false)
      setNewBatchName('')
      setNewBatchCount(null)
    }
  }

  async function saveBatchMeta() {
    if (!batch) return
    const nextName = editBatchName.trim()
    if (!nextName) {
      message.warning('请输入批次名称')
      return
    }
    const countValue = typeof editBatchCount === 'number' && editBatchCount > 0 ? editBatchCount : 0
    const updated = await action('updateLocalBatch', { batch_id: batch.id, name: nextName, expected_count: countValue })
    if (updated) {
      rememberBatchCount(batch.local_group_id || batch.id, countValue || null)
      setEditBatchOpen(false)
    }
  }

  async function clearRoom() {
    const scope = batchId
    if (!scope) return
    const impact = await action('clearRoom', { batch_id: scope })
    if (!impact) return
    modal.confirm({
      title: '清理本批次本地扫描数据？',
      content: `将删除本机当前分组的 ${impact.pages} 面原图及识别结果，其中 ${impact.pending} 面尚未上传。其他批次不受影响，服务器已接收的数据继续保留。`,
      okText: '删除本批本地数据',
      okButtonProps: { danger: true },
      onOk: async () => {
        const result = await scannerCall('clearRoom', { batch_id: scope, confirm: true, signature: impact.signature })
        if (!result?.cleared) return
        imageRequest.current++
        selectionRequest.current++
        setScanRun(null)
        setScanView('room')
        setBatch('')
        setScopeKey('')
        setDrawerPaperId('')
        setAnswer(null)
        await reload()
        message.success(result.files_removed ? '本批本地旧数据已清理，可重新创建或选择批次扫描' : '记录已清理，部分占用文件将在下次清理时重试')
      },
    })
  }

  async function startScan() {
    if (!online) {
      message.warning('当前已断网或处于只读恢复模式，无法开始扫描。')
      return
    }
    if (!deviceReady) {
      setDeviceOpen(true)
      return
    }
    if (state.scan_settings?.dpi !== 300 && state.scan_settings?.dpi !== 600) {
      const updated = await action('scanSettings', {
        dpi: 300,
        color: state.scan_settings?.color || 'gray',
        jpeg_quality: state.scan_settings?.jpeg_quality,
      })
      if (!updated) return
    }
    let id = batchId
    if (!batch || batch.status !== 'open' || (batch.total > 0 && (batch.sides === 1 || batch.capture_mode === 'duplex'))) {
      const anchorName = activeMergedBatch?.name || batch?.name || `第 ${groupBatchesMerged.length + 1} 批`
      const anchorGroupId = activeMergedBatch?.local_group_id || batch?.local_group_id || ''
      const next = await action('createBatch', {
        group_id: group.id,
        name: anchorName,
        local_batch: !!anchorGroupId || true,
        local_group_id: anchorGroupId || 'new',
        expected_count: expectedForBatch(activeMergedBatch || batch) || 0,
        room_tag_ids: [],
        capture_mode: group.template.sides === 2 ? 'duplex' : 'separate',
        first_side: firstSide,
      })
      if (!next) return
      id = next.id
      setBatch(id)
      if (!scopeKey) setScopeKey(next.local_group_id ? `group:${next.local_group_id}` : `batch:${id}`)
    }
    const started = await action('start', { batch_id: id, device_id: device, side })
    if (started) {
      setScanRun({
        anchorId: id,
        previousIds: state.batches.map((r: Row) => r.id),
        groupId,
        scopeKey: scopeKey || (batch?.local_group_id ? `group:${batch.local_group_id}` : `batch:${id}`),
      })
      setScanView('run')
    }
  }

  async function loadDrawerFace(paper: DeskPaper, faceIndex: number, view: 'corrected' | 'original' = 'corrected') {
    const faces = paperFaces(paper)
    const targetFace = faces[faceIndex] || faces[0]
    if (!targetFace) return
    setDrawerSideIndex(faces.indexOf(targetFace))
    setOriginal('')
    setOriginalError('')
    const request = ++selectionRequest.current
    const imgReq = ++imageRequest.current

    if (targetFace.local_file_available === false) {
      setOriginalError('本机未保留此页原图文件（已由其他终端同步或已清理），当前仅展示识别与配页结果。')
    } else {
      try {
        const result = await scannerCall('originalPage', {
          batch_id: targetFace.batch_id,
          page_id: targetFace.id,
          view,
        })
        if (imgReq === imageRequest.current && mounted.current) {
          setOriginal(result.url)
          setCorrected(!!result.corrected)
        }
      } catch (e) {
        if (imgReq === imageRequest.current && mounted.current) setOriginalError((e as Error).message)
      }
    }

    // Load editable single-paper record if local review is available
    const frontFace = paper.front || targetFace
    setNumber(frontFace.candidate || '')
    setAbsent(frontFace.absent ?? null)
    if (frontFace.editable) {
      try {
        const rows = await scannerCall<Row[]>('pageReview', { batch_id: frontFace.batch_id })
        if (request !== selectionRequest.current || !mounted.current) return
        const found = rows.find(r => r.sides.some((s: Row) => s.id === frontFace.id))
        setAnswer(found || null)
        if (found) {
          setNumber(found.candidate || '')
          setAbsent(found.absent ?? null)
        }
      } catch {
        if (request === selectionRequest.current && mounted.current) setAnswer(null)
      }
    } else {
      setAnswer(null)
    }
  }

  function openPaperDrawer(paper: DeskPaper) {
    setDrawerPaperId(paper.id)
    setDrawerZoom(100)
    void loadDrawerFace(paper, 0, 'corrected')
  }

  async function saveAnswer() {
    if (!answer || !canSaveAnswer || (attendance && absent === null)) return
    const rows = await action('correctAnswer', {
      batch_id: answer.batch_id,
      page_id: answer.id,
      candidate_number: number,
      absent: attendance ? absent : false,
    })
    if (!rows) return
    const updated = rows.find((r: Row) => r.id === answer.id)
    if (updated) {
      setAnswer(updated)
      setNumber(updated.candidate || '')
      setAbsent(updated.absent ?? null)
    }
    message.success('本张考号与缺考记录已保存')
  }

  async function showPreview(face: DeskFace, qid = '') {
    setPreview(face)
    setPreviewBusy(true)
    setImage('')
    setQuestion(qid)
    try {
      const result = await scannerCall('preview', { batch_id: face.batch_id, page_id: face.id, question_id: qid })
      setImage(result.url)
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setPreviewBusy(false)
    }
  }

  async function startBatchOperation(operation: BatchOperationKind, items: BatchPreflightItem[], jobKey: string) {
    if (!hostCaps.paperBatchActions) {
      message.warning('当前客户端宿主不支持批量纸张操作，请升级安装包或逐张处理。')
      return
    }
    const activeTplId = group?.template?.id || ''
    const activeTplRev = group?.template?.revision || 0
    const activeHash = group?.config_sha256 || ''
    try {
      await scannerCall('batchOperation', {
        operation,
        group_id: groupId,
        scope_key: scopeKey,
        job_key: jobKey,
        papers: items.map(item => ({
          paper_key: item.paperKey,
          batch_id: item.batchId,
          sheet_number: item.sheetNumber,
          capture_ids: item.captureIds,
          expected_template_id: activeTplId,
          expected_template_revision: activeTplRev,
          expected_config_sha256: activeHash,
        })),
      })
      await reload()
    } catch (e) {
      message.error((e as Error).message)
      await reload()
    }
  }

  async function startNormalUpload(retryBatchIds?: string[]) {
    if (!hostCaps.normalUpload) {
      message.warning('当前客户端宿主暂不支持仅上传正常卷，请更新安装包后使用。')
      return
    }
    try {
      await scannerCall('uploadNormal', {
        batch_id: batchId,
        group_id: groupId,
        scope_key: scopeKey,
        job_key: `uploadNormal:${scopeKey}:${Date.now()}:${(retryBatchIds || []).join(',')}`,
        retry_batch_ids: retryBatchIds || [],
      })
      await reload()
    } catch (e) {
      message.error((e as Error).message)
      await reload()
      throw e
    }
  }

  function confirmBatchUpload() {
    if (!online) {
      message.warning('当前离线，请连接服务器后再确认上传。')
      return
    }
    if (needsReview) {
      message.warning('当前批次仍有需核对异常记录，请先处理后再确认上传。')
      return
    }
    const retry = retryableUploadSheets.length > 0
    const readyCount = pendingSheets.reduce((n, r) => n + (r.paired_sheets ?? r.scanned_sheets ?? 1), 0) + (retry ? retryableUploadSheets.length : 0)
    modal.confirm({
      title: `确认并上传本批答卷（${batchLabel}）？`,
      content: `将向当前服务器确认并上传本批次共 ${readyCount} 份待传答卷。仅未确认答卷会上传，已确认记录不重复提交。`,
      okText: retry ? '重传失败并确认上传' : '确认并上传',
      onOk: () =>
        action('upload', {
          batch_id: batchId,
          group_id: groupId,
          scope_key: scopeKey,
          retry_failed: retry,
        }),
    })
  }

  const crumbText = (label: string, extraClass = '') => (
    <span className={`scan-crumb-label ${extraClass}`.trim()} title={label}>
      {label}
    </span>
  )
  const batchLabel = activeMergedBatch?.name || batch?.name || (batchId ? `批次 ${batchId.slice(0, 8)}` : '')
  const crumbs = [
    {
      title: (
        <Button
          type="link"
          disabled={locked}
          onClick={() => {
            setInProject(false)
            setDrawerPaperId('')
          }}
          aria-label="返回考试项目列表"
        >
          {crumbText('考试项目')}
        </Button>
      ),
    },
    ...(inProject && pack
      ? [
          {
            title: (
              <Button
                type="link"
                disabled={locked}
                onClick={() => enterProject({ id: pack.project.id, package: pack })}
                aria-label={`项目：${pack.project.name}`}
              >
                {crumbText(pack.project.name)}
              </Button>
            ),
          },
        ]
      : []),
    ...(inProject && subject
      ? [
          {
            title: (
              <Button
                type="link"
                disabled={locked}
                onClick={() => {
                  setGrade('')
                  setGroup('')
                  setBatch('')
                  setScopeKey('')
                  setDrawerPaperId('')
                }}
                aria-label={`科目：${subject.name}`}
              >
                {crumbText(subject.name)}
              </Button>
            ),
          },
        ]
      : []),
    ...(inProject && grade
      ? [
          {
            title: (
              <Button
                type="link"
                disabled={locked}
                onClick={() => {
                  setGroup('')
                  setBatch('')
                  setScopeKey('')
                  setDrawerPaperId('')
                }}
                aria-label={`年级：${grade.name}`}
              >
                {crumbText(grade.name)}
              </Button>
            ),
          },
        ]
      : []),
    ...(inProject && group
      ? [
          {
            title: (
              <Button
                type="link"
                disabled={locked}
                onClick={() => {
                  setBatch('')
                  setScopeKey('')
                  setDrawerPaperId('')
                }}
                aria-label={`题卡：${cardName(group, subject)}`}
              >
                {crumbText(cardName(group, subject))}
              </Button>
            ),
          },
        ]
      : []),
    ...(inProject && (batchId || scopeKey) ? [{ title: crumbText(batchLabel, 'is-current') }] : []),
  ]

  const workflowStep = !(batchId || scopeKey)
    ? 0
    : state?.capturing || state?.processing || deskPapers.length === 0
      ? 1
      : deskPapers.every(p => p.stage_group === 'uploaded' || p.stage_group === 'excluded')
        ? 3
        : 2
  const workflowStages = ['选考与建批', '采集扫描', '待处理与确认上传']

  if (state && (!state.device_preferences || typeof state.session_open !== 'boolean' || state.local_batch_groups !== true)) {
    return (
      <main className="scanner-unavailable">
        <Typography.Title level={3}>请更新扫描客户端</Typography.Title>
        <p>从管理后台的扫描台下载安装包后重新打开。</p>
        <Button onClick={() => action('offlinePage')}>打开已安装版本的本地页面</Button>
      </main>
    )
  }

  if (!hasScannerHost) {
    return (
      <main className="scanner-unavailable">
        <Typography.Title level={3}>OMP 扫描台</Typography.Title>
        <Typography.Paragraph>请在扫描客户端打开此页面。可在管理后台的「扫描台」下载安装包，并连接本机扫描端。</Typography.Paragraph>
        <a href="/#/scanner">打开管理后台扫描台</a>
      </main>
    )
  }

  const currentBatchExpected = expectedForBatch(activeMergedBatch || batch)
  const activeCount = deskPapers.filter(p => p.stage_group !== 'excluded').length
  const todoCount = deskPapers.filter(p => p.stage_group === 'blocked' || p.stage_group === 'pending').length
  const blockedCount = deskPapers.filter(p => p.stage_group === 'blocked').length
  const confirmedCount = deskPapers.filter(p => p.stage_group === 'uploaded').length
  const statsSummary = [
    currentBatchExpected ? `计数 ${activeCount}/${currentBatchExpected} 张` : `共 ${activeCount} 张`,
    `待处理 ${todoCount}`,
    ...(blockedCount > 0 ? [`需核对 ${blockedCount}`] : []),
    `已确认 ${confirmedCount}`,
  ].join(' · ')

  const liveLabel = state?.capturing
    ? deskPapers.length
      ? '正在接收扫描图像'
      : '等待扫描仪返回图像'
    : state?.processing
      ? `后台识读中 · 剩余 ${state.processing_remaining || 0} 面`
      : state?.syncing
        ? '正在同步上传'
        : revoked
          ? '设备授权已停用'
          : !online
            ? '断网保护中'
            : needsReview
              ? '存在需核对项'
              : deskPapers.length > 0 && todoCount === 0
                ? '已扫答卷均已确认'
                : '就绪'

  const drawerPaperIndex = drawerPaper ? deskPapers.findIndex(p => p.id === drawerPaper.id) : -1

  return (
    <div className="scanner-app">
      <header className="scanner-header">
        <Space size={10} className="scanner-header-brand">
          <Brand compact />
          <Typography.Title level={4}>OMP 扫描台</Typography.Title>
          {recoveryOnly && <Tag color="orange" className="scanner-conn-tag">只读恢复</Tag>}
        </Space>
        <div className="scanner-header-actions">
          {state &&
            (updateInfo.showCompactBadge ? (
              <Button size="small" className="scanner-update-pill" onClick={() => setUpdateOpen(true)}>
                发现新版 {updateInfo.latestVersion}
              </Button>
            ) : (
              <Button size="small" className="scanner-version-btn" onClick={() => setUpdateOpen(true)} title="查看客户端版本与检查更新">
                {updateInfo.localVersion ? `v${updateInfo.localVersion}` : '版本信息'}
              </Button>
            ))}
          {sessionOpen && (
            <Button size="small" onClick={() => setDeviceOpen(true)} disabled={locked}>
              扫描设置
            </Button>
          )}
          <Tag
            className="scanner-conn-tag"
            color={revoked ? 'red' : !sessionOpen ? undefined : online ? 'green' : 'orange'}
          >
            {!sessionOpen ? '待连接' : revoked ? '授权失效' : recoveryOnly ? '恢复模式' : online ? '在线' : '已断网'}
          </Tag>
          {sessionOpen && (
            <Dropdown
              menu={{
                items: [
                  { key: 'connect', label: '切换服务器', disabled: locked, onClick: () => setConnection(true) },
                  { key: 'checkUpdate', label: '检查更新', onClick: () => void checkClientUpdate(true) },
                  { key: 'online', label: '打开管理网页', disabled: !state?.server_url || locked, onClick: () => action('onlinePage') },
                  { key: 'offline', label: '打开随包本地页', disabled: locked, onClick: () => action('offlinePage') },
                ],
              }}
            >
              <Button size="small" icon={<DownOutlined />} iconPosition="end">
                连接设置
              </Button>
            </Dropdown>
          )}
        </div>
      </header>

      <main className="scanner-content">
        {sessionOpen && (
          <div className="scan-nav-bar">
            <Breadcrumb className="scan-breadcrumb" items={crumbs} />
            <ol className="scan-stage-strip" aria-label="当前操作步骤">
              {workflowStages.map((title, idx) => {
                const stageState = workflowStep > idx ? 'done' : workflowStep === idx ? 'active' : 'pending'
                return (
                  <li key={title} className={`scan-stage-item is-${stageState}`} aria-current={workflowStep === idx ? 'step' : undefined}>
                    <span className="scan-stage-num">{workflowStep > idx ? '✓' : idx + 1}</span>
                    <span>{title}</span>
                  </li>
                )
              })}
            </ol>
          </div>
        )}

        {sessionOpen && hostCaps.needsUpgradeBanner && (
          <Alert type="info" showIcon banner message={hostCaps.upgradeMessage} />
        )}
        {sessionOpen && revoked && (
          <Alert type="error" showIcon banner message="该设备授权已停用或失效，已停止新建批次和采集扫描；请联系管理员核查授权后重新连接。" />
        )}
        {sessionOpen && !revoked && recoveryOnly && (
          <Alert
            type="warning"
            showIcon
            banner
            message="当前处于本机历史待传恢复模式（不可新建批次或扫描），连接服务器后可恢复核对并上传。"
          />
        )}
        {sessionOpen && !revoked && !recoveryOnly && !state?.online && (
          <Alert
            type="warning"
            showIcon
            banner
            message="已与服务器断开连接：已停止新建批次、开始扫描和文件导入；正在接收的页面已安全落盘，恢复联网后自动重新核对配置。"
          />
        )}
        {error && <Alert type="error" message={error} closable onClose={() => setError('')} />}

        {!state ? (
          <Card loading />
        ) : !sessionOpen ? (
          <ScanConnection
            servers={state.servers || [state.server_url].filter(Boolean)}
            server={state.server_url}
            defaultServer={state.default_server_url}
            recoveryServers={recoveryServers}
            busy={busy}
            onDefault={server_url => {
              void action('setDefaultServer', { server_url })
            }}
            onConnect={values => {
              void action('connect', values, () => setInProject(false))
            }}
            onRecovery={server_url => {
              void action('enterRecovery', { server_url }, () => setInProject(false))
            }}
          />
        ) : !inProject || !pack ? (
          <div className="scanner-section">
            <ScanChoices
              title={recoveryOnly ? '本机历史待恢复项目' : '选择考试项目'}
              description={
                recoveryOnly
                  ? '查看本机尚未上传完成的历史记录；恢复在线连接后可上传或继续扫描。'
                  : '直接从当前服务器选择考试项目并读取最新题卡与名单配置。'
              }
              extra={
                <Space wrap>
                  <Radio.Group
                    value={projectStatus}
                    onChange={e => setProjectStatus(e.target.value)}
                    optionType="button"
                    size="small"
                    options={[
                      { value: 'in_progress', label: '进行中' },
                      { value: 'completed', label: '已完成' },
                      { value: 'all', label: '全部' },
                    ]}
                  />
                  <Button size="small" loading={busyKey === actionKey('refreshCatalog')} disabled={locked || !online} onClick={() => action('refreshCatalog')}>
                    刷新目录
                  </Button>
                </Space>
              }
              items={filteredProjects.map(row => {
                const pendingForProj = localRecovery.filter(r => r.project_id === row.id)
                const pendingCount = pendingForProj.reduce((n, r) => n + (r.pending || 0) + (r.blocked || 0), 0)
                return {
                  id: row.id,
                  name: row.name,
                  disabled: locked || (!online && !recoveryOnly),
                  status: (
                    <Space size={4}>
                      <Tag color={row.exam_status === 'completed' ? 'default' : 'blue'}>
                        {row.exam_status === 'completed' ? '已完成' : '进行中'}
                      </Tag>
                      {pendingCount > 0 && <Tag color="orange">本机待处理 {pendingCount} 页</Tag>}
                    </Space>
                  ),
                  description: recoveryOnly
                    ? '本地保留有历史待传记录，可只读查看或清理'
                    : online
                      ? '点击直接从服务器读取最新题卡与名单配置'
                      : '需要恢复网络连接后才可打开项目',
                }
              })}
              onOpen={id => void openProject(id)}
            />
            {orphanedRecovery.length > 0 && (
              <Card size="small" title="服务器已下线或无权访问的本机待恢复记录" style={{ marginTop: 10, flexShrink: 0 }}>
                <Space direction="vertical" size={6} style={{ width: '100%' }}>
                  {orphanedRecovery.map(item => (
                    <div key={item.batch_id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                      <span>
                        <Tag color="orange">历史冲突/待恢复</Tag>
                        <strong>{item.label || item.batch_id.slice(0, 8)}</strong>
                        <Typography.Text type="secondary" style={{ marginLeft: 8 }}>
                          待传 {item.pending} 页 · 异常 {item.blocked} 页（原项目不在当前服务器目录中）
                        </Typography.Text>
                      </span>
                      <Space size={8}>
                        {cachedMap.has(item.project_id) && (
                          <Button size="small" onClick={() => void openProject(item.project_id)}>
                            查看本地记录
                          </Button>
                        )}
                      </Space>
                    </div>
                  ))}
                </Space>
              </Card>
            )}
          </div>
        ) : !subject && pack.project.category === 'statistics' ? (
          <Card title={pack.project.name}>
            <Space>
              <Typography.Text>
                {pack.project.required_scanner_capability ? '请从管理后台下载最新版扫描客户端，以识读外部统计题卡。' : '发布统计题卡后可开始扫描。'}
              </Typography.Text>
              <Button disabled={!online || locked} onClick={() => action('openProject', { project_id: pack.project.id }, enterProject)}>
                刷新题卡
              </Button>
            </Space>
          </Card>
        ) : !subject ? (
          <ScanChoices
            title={pack.project.name}
            description="选择扫描科目"
            items={pack.subjects.map((row: Row) => ({
              id: row.id,
              name: row.name,
              disabled: locked,
              facts: [
                { label: '可扫描年级', value: subjectGrades(row, pack.groups).filter(g => g.count).length },
                { label: '题卡', value: pack.groups.filter((g: Row) => g.subject_id === row.id).length },
              ],
            }))}
            onOpen={id => {
              setSubject(id)
              setGrade('')
              setGroup('')
              setBatch('')
              setScopeKey('')
            }}
            extra={
              <Button size="small" disabled={!online || locked} onClick={() => action('openProject', { project_id: pack.project.id }, enterProject)}>
                刷新项目配置
              </Button>
            }
          />
        ) : !grade ? (
          <ScanChoices
            title={subject.name}
            description="选择年级"
            items={subjectGrades(subject, pack.groups)
              .filter(g => g.count)
              .map(row => ({
                id: row.id,
                name: row.name,
                disabled: locked,
                facts: [{ label: '题卡', value: row.count }],
              }))}
            onOpen={id => {
              setGrade(id)
              setGroup('')
              setBatch('')
              setScopeKey('')
            }}
          />
        ) : !group ? (
          <ScanChoices
            title={grade.name}
            description="选择本次使用的题卡"
            items={pack.groups
              .filter((g: Row) => g.subject_id === subject.id && (g.grade_id || unassignedGrade) === gradeId)
              .map((row: Row) => {
                const hasPendingHere = localRecovery.some(r => r.group_id === row.id)
                return {
                  id: row.id,
                  name: cardName(row, subject),
                  description: row.template.paper + ' · ' + (row.template.sides === 2 ? '双面' : '单面'),
                  status: (
                    <Space size={4}>
                      <Tag>{row.frozen ? (row.statistics_mode ? '收集已结束' : '成绩已发布') : '可扫描'}</Tag>
                      {hasPendingHere && <Tag color="orange">有待传记录</Tag>}
                    </Space>
                  ),
                  disabled: locked || (row.frozen && !hasPendingHere),
                }
              })}
            onOpen={id => void openGroup(id)}
          />
        ) : !(batchId || scopeKey) ? (
          <section className="scanner-section">
            <div className="scanner-title">
              <div>
                <Typography.Title level={3} style={{ margin: 0 }}>
                  {cardName(group, subject)}
                </Typography.Title>
                <Typography.Text type="secondary">
                  {group.grade_name && `${group.grade_name} · `}
                  {group.template.name} · {group.template.paper} · {group.template.sides === 2 ? '双面' : '单面'}
                  {group.frozen && ' · 已发布锁定'}
                </Typography.Text>
              </div>
              <Space wrap>
                <Button
                  type="primary"
                  disabled={locked || group.frozen || !online}
                  onClick={() => {
                    setNewBatchName(`第 ${groupBatchesMerged.length + 1} 批`)
                    setNewBatchCount(null)
                    setNewBatchOpen(true)
                  }}
                >
                  新建扫描批次
                </Button>
                <Button disabled={!online || locked} onClick={() => action('syncGroup', { group_id: group.id, force: true })}>
                  刷新批次状态
                </Button>
              </Space>
            </div>
            <Card size="small" style={{ marginBottom: 10, flexShrink: 0 }}>
              <Space wrap align="center">
                <Typography.Text strong>快速新建批次：</Typography.Text>
                <Input
                  size="small"
                  style={{ width: 160 }}
                  placeholder="批次名（如 第1批）"
                  value={newBatchName}
                  onChange={e => setNewBatchName(e.target.value)}
                />
                <InputNumber
                  size="small"
                  min={1}
                  max={10000}
                  precision={0}
                  style={{ width: 160 }}
                  placeholder="预计张数"
                  addonAfter="张"
                  value={newBatchCount}
                  onChange={v => setNewBatchCount(typeof v === 'number' ? v : null)}
                />
                <Button
                  size="small"
                  type="primary"
                  disabled={locked || group.frozen || !online}
                  onClick={() => void createCountedBatch(newBatchName, newBatchCount)}
                >
                  新建并进入工作台
                </Button>
              </Space>
            </Card>
            <ScanChoices
              title="扫描批次记录（服务器已同步 + 本机待传）"
              description="已同步批次以当前服务器授权范围为准；本机待传与冲突记录可点击进入核对、上传或清理。"
              items={groupBatchesMerged.map(item => ({
                id: item.scope_key || item.id,
                name: item.name || `批次 ${String(item.id).slice(0, 8)}`,
                disabled: locked,
                status: (
                  <Space size={4}>
                    <Status value={item.status} />
                    {item.conflict && <Tag color="red">冲突</Tag>}
                  </Space>
                ),
                description: item.conflict_reason || (item.has_remote && !item.has_local ? '来自服务器已同步记录' : undefined),
                facts: [
                  {
                    label: '计数',
                    value: item.expected_count > 0 ? `${item.scanned_sheets} / ${item.expected_count} 张` : `${item.scanned_sheets} 张`,
                  },
                  { label: '待核对', value: item.blocked_sheets || 0 },
                  { label: '待上传', value: item.pending_sheets || 0 },
                  { label: '已确认', value: item.confirmed_sheets || 0 },
                ],
                action:
                  (item.pending_sheets > 0 || item.retryable) && online && !item.conflict && !group.frozen ? (
                    <Button
                      block
                      size="small"
                      disabled={locked || state.processing}
                      onClick={() =>
                        void action('upload', {
                          batch_id: item.id,
                          group_id: group.id,
                          scope_key: item.scope_key,
                          retry_failed: item.retryable,
                        })
                      }
                    >
                      {item.retryable ? '按批重传失败项' : '确认并上传待传'}
                    </Button>
                  ) : undefined,
              }))}
              onOpen={selectedKey => {
                const chosen = groupBatchesMerged.find(b => (b.scope_key || b.id) === selectedKey)
                const nextScopeKey = chosen?.scope_key || selectedKey
                setScanView('room')
                setScanRun(null)
                setDrawerPaperId('')
                setScopeKey(nextScopeKey)
                setBatch(chosen?.id || '')
                if (online && !recoveryOnly && group?.id) {
                  void action('syncGroup', {
                    group_id: group.id,
                    scope_key: nextScopeKey,
                    batch_id: chosen?.id || '',
                    force: true,
                  })
                }
              }}
            />
          </section>
        ) : (
          <ScanDesk
            scopeKey={scopeKey || batchId}
            batchTitle={batchLabel}
            batchSpec={`${group.template.paper} · ${group.template.sides === 2 ? '双面' : '单面'}`}
            statsSummary={statsSummary}
            liveLabel={liveLabel}
            capturing={!!state.capturing}
            syncing={!!state.syncing}
            processing={!!state.processing}
            online={online}
            groupFrozen={!!group.frozen}
            anonymous={anonymous}
            openRoster={openRoster}
            papers={deskPapers}
            batchJob={state?.batch_job}
            normalUpload={state?.normal_upload_summary || null}
            hostCaps={hostCaps}
            scopeControl={
              <Radio.Group
                size="small"
                value={scanView}
                onChange={e => setScanView(e.target.value)}
                optionType="button"
                options={[
                  { label: '本批全部', value: 'room' },
                  { label: '本次扫描', value: 'run', disabled: !scanRun },
                ]}
              />
            }
            primaryActions={
              <>
                <Button
                  size="small"
                  type="primary"
                  loading={busyKey === actionKey('start', { batch_id: batchId })}
                  disabled={locked || !!group.frozen || !online}
                  onClick={startScan}
                >
                  开始扫描
                </Button>
                <Button
                  size="small"
                  danger
                  loading={busyKey === actionKey('stop')}
                  disabled={!state.capturing}
                  onClick={() => action('stop')}
                >
                  停止扫描
                </Button>
                <Button
                  size="small"
                  disabled={locked || !!group.frozen || !online || (!!batch && batch.status !== 'open')}
                  onClick={() => action('import', { batch_id: batchId, side })}
                >
                  导入图像
                </Button>
                <Button
                  size="small"
                  type="primary"
                  ghost
                  disabled={
                    locked ||
                    !!group.frozen ||
                    !online ||
                    (pendingSheets.length === 0 && retryableUploadSheets.length === 0)
                  }
                  onClick={confirmBatchUpload}
                >
                  确认上传{pendingSheets.length > 0 ? ` (${pendingSheets.length})` : ''}
                </Button>
                <Button
                  size="small"
                  disabled={locked || !online}
                  onClick={() =>
                    action('syncGroup', {
                      group_id: groupId,
                      scope_key: scopeKey || (batch?.local_group_id ? `group:${batch.local_group_id}` : batchId ? `batch:${batchId}` : ''),
                      batch_id: batchId,
                      force: true,
                    })
                  }
                >
                  刷新
                </Button>
                <Dropdown
                  menu={{
                    items: [
                      {
                        key: 'round',
                        label: '新建下一扫描批次',
                        disabled: locked || state.processing || !!group.frozen || !online,
                        onClick: () => {
                          setNewBatchName(`第 ${groupBatchesMerged.length + 1} 批`)
                          setNewBatchCount(null)
                          setNewBatchOpen(true)
                        },
                      },
                      {
                        key: 'edit',
                        label: '编辑本批名称与预计张数',
                        disabled: locked || state.processing || !batch,
                        onClick: () => {
                          setEditBatchName(batch?.name || batchLabel)
                          setEditBatchCount(currentBatchExpected)
                          setEditBatchOpen(true)
                        },
                      },
                      {
                        key: 'clear',
                        label: '清理本批本机数据',
                        danger: true,
                        disabled: locked || state.processing || !batch,
                        onClick: clearRoom,
                      },
                    ],
                  }}
                >
                  <Button size="small" icon={<DownOutlined />} iconPosition="end" disabled={locked}>
                    更多
                  </Button>
                </Dropdown>
              </>
            }
            feedbackBanner={
              <>
                {!device && (
                  <Alert
                    type="warning"
                    showIcon
                    banner
                    message="尚未选择扫描仪，请点击右上角「扫描设置」查找并选择扫描设备。"
                  />
                )}
                {batch?.error && <Alert type="warning" showIcon banner message={batch.error} />}
                {state?.group_sync_error && <Alert type="warning" showIcon banner message={state.group_sync_error} />}
              </>
            }
            drawerOpen={!!drawerPaper}
            drawerTitle={
              drawerPaper
                ? `第 ${drawerPaper.number} 张 · ${drawerPaper.front?.candidate || (anonymous ? '统计答卷' : '考号待识读')}`
                : '答卷查看与核对'
            }
            onCloseDrawer={() => {
              imageRequest.current++
              selectionRequest.current++
              setDrawerPaperId('')
              setAnswer(null)
              setOriginal('')
              setOriginalError('')
            }}
            onOpenPaper={openPaperDrawer}
            onStartBatchOp={startBatchOperation}
            onStartNormalUpload={startNormalUpload}
            drawerContent={
              drawerPaper && (
                <div className="scan-drawer-body">
                  <div className="scan-drawer-toolbar">
                    <Space wrap size={6}>
                      {drawerFaces.map((face, idx) => (
                        <Button
                          key={face.id}
                          size="small"
                          type={idx === drawerSideIndex ? 'primary' : 'default'}
                          onClick={() => void loadDrawerFace(drawerPaper, idx, corrected ? 'corrected' : 'original')}
                        >
                          {face.side === 'front' ? '正面' : '背面'}
                        </Button>
                      ))}
                      {activeDrawerFace?.local_file_available !== false && (
                        <Button
                          size="small"
                          onClick={() =>
                            void loadDrawerFace(drawerPaper, drawerSideIndex, corrected ? 'original' : 'corrected')
                          }
                        >
                          {corrected ? '看扫描原图' : '看自动校正图'}
                        </Button>
                      )}
                      {activeDrawerFace?.local_cut_available && (
                        <Button size="small" onClick={() => void showPreview(activeDrawerFace)}>
                          查看切题
                        </Button>
                      )}
                    </Space>
                    <Space size={4}>
                      <Button size="small" icon={<ZoomOutOutlined />} onClick={() => setDrawerZoom(z => Math.max(50, z - 25))} />
                      <Button size="small" onClick={() => setDrawerZoom(100)}>{drawerZoom}%</Button>
                      <Button size="small" icon={<ZoomInOutlined />} onClick={() => setDrawerZoom(z => Math.min(250, z + 25))} />
                    </Space>
                  </div>

                  {drawerPaper.issue_detail && (
                    <Alert
                      type={drawerPaper.stage_group === 'blocked' ? 'warning' : 'info'}
                      showIcon
                      message={drawerPaper.issue_detail}
                    />
                  )}

                  {activeDrawerFace && (
                    <Space wrap size={6}>
                      <Tag color={drawerPaper.stage_color}>{drawerPaper.stage_label}</Tag>
                      {activeDrawerFace.local_file_available !== false && !activeDrawerFace.synced && (
                        <Button
                          size="small"
                          disabled={locked || !!state.processing || activeDrawerFace.status === 'excluded'}
                          onClick={() =>
                            action('retryPage', {
                              batch_id: activeDrawerFace.batch_id,
                              page_id: activeDrawerFace.id,
                            })
                          }
                        >
                          重新识别当前面
                        </Button>
                      )}
                      {activeDrawerFace.status === 'blocked' && !activeDrawerFace.synced && (
                        <Button
                          size="small"
                          disabled={locked || !online}
                          onClick={() =>
                            modal.confirm({
                              title: '上传原图供管理员核查？',
                              onOk: () =>
                                action('sendForReview', {
                                  batch_id: activeDrawerFace.batch_id,
                                  page_id: activeDrawerFace.id,
                                }),
                            })
                          }
                        >
                          送交人工核查
                        </Button>
                      )}
                      {drawerPaper.stage_group !== 'uploaded' && drawerPaper.stage_group !== 'excluded' && (
                        <Button
                          size="small"
                          danger
                          disabled={locked || !!state.processing}
                          onClick={() =>
                            modal.confirm({
                              title: drawerPaper.duplex ? `排除第 ${drawerPaper.number} 张并保留原图？` : '排除此面并保留原图？',
                              content: '已采集原图保留，双面纸张将一次排除正反两面，已上传页面会同步写入排除审计。',
                              okText: '排除并保留原图',
                              okButtonProps: { danger: true },
                              onOk: () =>
                                action('exclude', {
                                  batch_id: activeDrawerFace.batch_id,
                                  page_id: activeDrawerFace.id,
                                }),
                            })
                          }
                        >
                          排除整张并重扫
                        </Button>
                      )}
                    </Space>
                  )}

                  {answer && answer.editable && !anonymous && (
                    <div className="scan-identity-editor">
                      <label>
                        准考证号
                        <Input
                          value={number}
                          inputMode="numeric"
                          disabled={locked || !!state.processing}
                          onChange={e => setNumber(e.target.value.trim())}
                        />
                      </label>
                      <div>
                        <span>姓名</span>
                        <strong>{matchedName || (validOpenNumber ? '待服务端匹配纳入' : '未匹配')}</strong>
                      </div>
                      {attendance && (
                        <label>
                          缺考标记
                          <Select
                            aria-label="核对缺考标记"
                            disabled={locked || !!state.processing}
                            value={absent === null ? undefined : String(absent)}
                            placeholder="待核对"
                            options={[
                              { value: 'false', label: '未标缺考' },
                              { value: 'true', label: '缺考' },
                            ]}
                            onChange={v => setAbsent(v === 'true')}
                          />
                        </label>
                      )}
                      <Button
                        type="primary"
                        disabled={locked || !!state.processing || !canSaveAnswer || (attendance && absent === null)}
                        onClick={() => void saveAnswer()}
                      >
                        保存本张更正
                      </Button>
                    </div>
                  )}

                  <div className="scan-drawer-canvas">
                    <div className="scan-image-content" style={{ width: `${drawerZoom}%` }}>
                      {originalError ? (
                        <Alert type="info" showIcon message={originalError} />
                      ) : original ? (
                        <img src={original} alt={corrected ? '自动校正图' : '扫描原图'} />
                      ) : (
                        <Card loading />
                      )}
                    </div>
                  </div>

                  <div className="scan-drawer-nav">
                    <Button
                      size="small"
                      disabled={drawerPaperIndex <= 0}
                      onClick={() => openPaperDrawer(deskPapers[drawerPaperIndex - 1])}
                    >
                      上一张
                    </Button>
                    <Typography.Text type="secondary">
                      第 {drawerPaper.number} 张（共 {deskPapers.length} 张）
                    </Typography.Text>
                    <Button
                      size="small"
                      disabled={drawerPaperIndex < 0 || drawerPaperIndex >= deskPapers.length - 1}
                      onClick={() => openPaperDrawer(deskPapers[drawerPaperIndex + 1])}
                    >
                      下一张
                    </Button>
                  </div>
                </div>
              )
            }
          />
        )}
      </main>

      {state && (
        <>
          <Modal
            title="新建扫描批次"
            open={newBatchOpen}
            onCancel={() => setNewBatchOpen(false)}
            onOk={() => void createCountedBatch(newBatchName, newBatchCount)}
            okText="新建并进入"
          >
            <Space direction="vertical" size={12} style={{ width: '100%' }}>
              <Typography.Text type="secondary">
                批次用于分组扫描、核对与按批确认上传；仅在上传页面时登记到服务器。
              </Typography.Text>
              <Input placeholder="批次名称（如 第1批）" value={newBatchName} onChange={e => setNewBatchName(e.target.value)} />
              <InputNumber
                min={1}
                max={10000}
                precision={0}
                style={{ width: '100%' }}
                placeholder="预计扫描张数（选填）"
                addonAfter="张"
                value={newBatchCount}
                onChange={v => setNewBatchCount(typeof v === 'number' ? v : null)}
              />
            </Space>
          </Modal>

          <Modal
            title="编辑批次名称与预计张数"
            open={editBatchOpen}
            onCancel={() => setEditBatchOpen(false)}
            onOk={() => void saveBatchMeta()}
            okText="保存"
          >
            <Space direction="vertical" size={12} style={{ width: '100%' }}>
              <Input placeholder="批次名称" value={editBatchName} onChange={e => setEditBatchName(e.target.value)} />
              <InputNumber
                min={1}
                max={10000}
                precision={0}
                style={{ width: '100%' }}
                placeholder="预计扫描张数（留空不限）"
                addonAfter="张"
                value={editBatchCount}
                onChange={v => setEditBatchCount(typeof v === 'number' ? v : null)}
              />
            </Space>
          </Modal>

          <Drawer
            title="扫描设置"
            open={deviceOpen}
            onClose={() => setDeviceOpen(false)}
            width="min(480px,94vw)"
            footer={
              <Button type="primary" block disabled={!deviceReady || busy} onClick={() => setDeviceOpen(false)}>
                完成设置
              </Button>
            }
          >
            <ScannerSettings
              state={state}
              active={deviceOpen}
              locked={locked}
              discovering={busyKey === actionKey('devices')}
              firstSide={firstSide}
              estimateContext={
                inProject && group
                  ? { paper: group.template.paper === 'A3' ? 'A3' : 'A4', batch_id: batch?.id, group_id: group.id, template_id: group.template.id }
                  : { paper: 'A4' }
              }
              manualSide={batch && batch.capture_mode !== 'duplex' && batch.sides === 2 ? side : undefined}
              onManualSide={setSide}
              onFirstSide={value => {
                setFirstSide(value)
                localStorage.setItem('duplex-order-v2', value)
              }}
              action={action}
            />
          </Drawer>

          <Drawer title="切换服务器" open={connection} onClose={() => setConnection(false)} width="min(520px,96vw)">
            <ScanConnection
              servers={state.servers || []}
              server={state.server_url}
              defaultServer={state.default_server_url}
              recoveryServers={recoveryServers}
              busy={busy}
              onDefault={server_url => {
                void action('setDefaultServer', { server_url })
              }}
              onRecovery={server_url => {
                void action('enterRecovery', { server_url }, () => {
                  setConnection(false)
                  setInProject(false)
                  setBatch('')
                  setScopeKey('')
                  setDrawerPaperId('')
                })
              }}
              onConnect={values => {
                void action('connect', values, () => {
                  setConnection(false)
                  setInProject(false)
                  setSubject('')
                  setGrade('')
                  setGroup('')
                  setBatch('')
                  setScopeKey('')
                  setDrawerPaperId('')
                })
              }}
            />
          </Drawer>

          <Drawer
            title={preview ? `第${preview.sheet_number ?? preview.sequence}张 · ${preview.side === 'front' ? '正面' : '背面'}` : '页面核查'}
            open={!!preview}
            onClose={() => {
              setPreview(null)
              setImage('')
            }}
            width="min(880px,90vw)"
          >
            {preview && (
              <>
                <Descriptions
                  column={2}
                  items={[
                    ...(!anonymous ? [{ label: '考号', children: preview.candidate || '—' }] : []),
                    { label: '状态', children: <Status value={preview.status} /> },
                  ]}
                />
                <Select
                  aria-label="查看整页或切题"
                  value={question}
                  style={{ width: '100%', margin: '20px 0' }}
                  onChange={value => showPreview(preview, value)}
                  options={[
                    { value: '', label: '整页原图' },
                    ...(preview.local_cut_available ? group?.template.questions || [] : [])
                      .filter((q: Row) => q.regions.some((r: any) => r.page === (preview.side === 'front' ? 1 : 2)))
                      .map((q: Row) => ({ value: q.id, label: `第${q.number}题 · 本地切题` })),
                  ]}
                />
                {preview.error && <Alert type="warning" message={preview.error} />}
                {previewBusy ? <Card loading /> : image && <img className="scanner-preview" src={image} alt={question ? '本地切题预览' : '扫描原图预览'} />}
              </>
            )}
          </Drawer>

          <Modal
            title="客户端版本与更新"
            open={updateOpen}
            onCancel={() => setUpdateOpen(false)}
            footer={[
              ...(sessionOpen && state?.server_url
                ? [
                    <Button
                      key="portal"
                      disabled={locked}
                      onClick={() => {
                        setUpdateOpen(false)
                        void action('onlinePage')
                      }}
                    >
                      打开管理网页
                    </Button>,
                  ]
                : []),
              ...(updateInfo.supported
                ? [
                    <Button
                      key="check"
                      type="primary"
                      loading={updateRequesting || updateInfo.checking}
                      disabled={!sessionOpen || !state?.online}
                      onClick={() => void checkClientUpdate(true)}
                    >
                      检查更新
                    </Button>,
                  ]
                : []),
              <Button key="close" onClick={() => setUpdateOpen(false)}>
                关闭
              </Button>,
            ]}
          >
            <Space direction="vertical" size={12} style={{ width: '100%' }}>
              <Descriptions
                column={1}
                size="small"
                bordered
                items={[
                  { key: 'variant', label: '客户端类型', children: updateInfo.variantLabel },
                  { key: 'local', label: '本机版本', children: updateInfo.localVersion },
                  { key: 'latest', label: '服务器最新版本', children: updateInfo.latestVersion },
                  {
                    key: 'status',
                    label: '检查状态',
                    children: (
                      <Tag
                        color={
                          updateInfo.kind === 'update_available'
                            ? 'blue'
                            : updateInfo.kind === 'up_to_date'
                              ? 'green'
                              : updateInfo.kind === 'error' || updateInfo.kind === 'unsupported_server' || updateInfo.kind === 'unconfirmed'
                                ? 'orange'
                                : 'default'
                        }
                      >
                        {updateInfo.statusText}
                      </Tag>
                    ),
                  },
                  ...(updateInfo.checkedAt ? [{ key: 'time', label: '检查时间', children: new Date(updateInfo.checkedAt).toLocaleString() }] : []),
                ]}
              />
              {updateInfo.detail && <Alert type={updateInfo.kind === 'error' ? 'warning' : 'info'} showIcon message={updateInfo.detail} />}
              <Typography.Paragraph type="secondary" style={{ marginBottom: 0 }}>
                下一步：{updateInfo.nextStep}
              </Typography.Paragraph>
            </Space>
          </Modal>
        </>
      )}
    </div>
  )
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ConfigProvider locale={zhCN} theme={uiTheme}>
      <App>
        <Scanner />
      </App>
    </ConfigProvider>
  </React.StrictMode>,
)
