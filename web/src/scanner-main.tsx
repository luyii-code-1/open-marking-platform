import {
  ArrowLeftOutlined, DeleteOutlined, EditOutlined, FileImageOutlined, MoreOutlined, PlayCircleOutlined, PlusOutlined, StopOutlined,
} from '@ant-design/icons'
import {
  ApiOutlined, CheckOutlined, ClearOutlined, CloudDownloadOutlined, CloudServerOutlined,
  DesktopOutlined, DisconnectOutlined, GlobalOutlined, HistoryOutlined, InfoCircleOutlined,
  LogoutOutlined, ReloadOutlined, ScanOutlined, SafetyCertificateOutlined, SettingOutlined,
  SyncOutlined, WarningOutlined, WifiOutlined,
} from '@ant-design/icons'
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
  Layout,
  Modal,
  Segmented,
  Tooltip,
  Space,
  Tag,
  Typography,
} from 'antd'
import { Button } from './Button'
import zhCN from 'antd/locale/zh_CN'
import { hasScannerHost, scannerCall, watchScanner, watchPendingTasks } from './scanner-bridge'
import { useScannerInterfaceUpdate } from './scannerInterfaceUpdate'
import { uiTheme } from './uiTheme'
import { Brand } from './Brand'
import { cardName } from './examNavigation'
import { scannerRoomState, type Paper, type ScanRun } from './scannerRoomPages'
import { summarizeScannerUpdate } from './scannerUpdate'
import {
  describeHostCapabilities,
  normalizePaperProgress,
  preflightBatchOperation,
  summarizeDeskTabs,
  scannerBatchGradeName,
  scannerBatchGradePolicy,
  scannerBatchScope,
  scannerGroupGrades,
  type BatchOperationKind,
  type BatchPreflightItem,
  type DeskFace,
  type DeskPaper,
  type DuplicateOverwriteCheck,
} from './scannerWorkflow'
import { describeScanPaper, indexScannerRoster, resolveSnapshotFace, ScanDesk } from './ScanDesk'
import { ScanBatchDialog, ScanBatchList, ScanProjectList, ScanProjectTree } from './ScanChoices'
import { ScanPaperDrawer } from './ScanPaperDrawer'
import { ScanConnection } from './ScanConnection'
import { ScannerSettings } from './ScannerSettings'
import './scanner.css'

type Row = Record<string, any> & { id: string }

const statusLabels: Record<string, string> = {
  open: '待扫描',
  frozen: '待核查',
  local_paired: '待上传',
  paired: '已入库',
  preparing: '识读或补扫中',
  received: '已上传待入库',
  unresolved: '待处理',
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

function legacyPapersToDeskPapers(papers: Paper[], options: { online: boolean; candidateLength?: number }): DeskPaper[] {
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
            editable: face.editable,
            local_cut_available: face.local_cut_available,
            roster_matched: face.roster_matched,
            in_roster: face.in_roster,
            ambiguous_number: face.ambiguous_number,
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
  const [startIssue, setStartIssue] = useState<{ group_id: string; scope_key: string; message: string }>()
  const [connection, setConnection] = useState(false)
  const [inProject, setInProject] = useState(false)
  const [pendingRows, setPendingRows] = useState<Row[] | null>(null)
  const [groupId, setGroup] = useState('')
  const [batchId, setBatch] = useState('')
  const [scopeKey, setScopeKey] = useState('')
  const [firstSide, setFirstSide] = useState(localStorage.getItem('duplex-order-v2') || 'front')
  const lastCreatedDuplex = useRef<{ id: string; firstSide: string } | null>(null)
  const [side, setSide] = useState('front')
  const [deviceOpen, setDeviceOpen] = useState(false)
  const [projectStatus, setProjectStatus] = useState('in_progress')
  const [newBatchOpen, setNewBatchOpen] = useState(false)
  const [newBatchName, setNewBatchName] = useState('')
  const [newBatchCount, setNewBatchCount] = useState<number | null>(null)
  const [newBatchGradeId, setNewBatchGrade] = useState('')
  const [editBatchOpen, setEditBatchOpen] = useState(false)
  const [editBatchName, setEditBatchName] = useState('')
  const [editBatchCount, setEditBatchCount] = useState<number | null>(null)
  const [updateOpen, setUpdateOpen] = useState(false)
  const [updateRequesting, setUpdateRequesting] = useState(false)
  const [bypassUpgradeForRecovery, setBypassUpgradeForRecovery] = useState(false)
  const [autoUpdatingUi, setAutoUpdatingUi] = useState(false)
  const [batchCounts, setBatchCounts] = useState<Record<string, number>>(() => {
    try {
      return JSON.parse(localStorage.getItem('omp-scan-batch-counts') || '{}')
    } catch {
      return {}
    }
  })

  const [drawerPaperId, setDrawerPaperId] = useState('')
  const [drawerListIds, setDrawerListIds] = useState<string[]>([])
  const [overwriteRequest, setOverwriteRequest] = useState<{ batchIds: string[]; seq: number } | null>(null)

  const [scanRun, setScanRun] = useState<(ScanRun & { groupId: string; scopeKey: string }) | null>(null)
  const [scanView, setScanView] = useState<'run' | 'room'>('room')
  const activeRun = useRef<ScanRun | undefined>(undefined)
  activeRun.current = scanView === 'run' && scanRun ? scanRun : undefined

  const { message, modal } = App.useApp()
  const currentBatch = useRef(batchId)
  const currentGroup = useRef(groupId)
  const currentScope = useRef(scopeKey)
  const reloadBusy = useRef(false)
  const reloadQueued = useRef(false)
  const mounted = useRef(true)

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

  const reload = useCallback(async (): Promise<void> => {
    if (reloadBusy.current) { reloadQueued.current = true; return }
    reloadQueued.current = false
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
        setState({ ...next, viewGroup: reqGroup, viewBatch: reqBatch, viewScope: reqScope })
        setError('')
      }
    } catch (e) {
      if (mounted.current) setError((e as Error).message)
    } finally {
      reloadBusy.current = false
      if (mounted.current && (reloadQueued.current || reqGroup !== currentGroup.current || reqBatch !== currentBatch.current || reqScope !== currentScope.current || reqRun !== activeRun.current)) {
        void reload()
      }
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
    window.addEventListener('focus', reload)
    return () => {
      mounted.current = false
      stop()
      clearInterval(poll)
      window.removeEventListener('focus', reload)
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
    const startScope = method === 'start' ? { group_id: currentGroup.current, scope_key: currentScope.current } : null
    if (startScope) setStartIssue(undefined)
    activeAction.current = token
    setBusyKey(actionKey(method, args))
    setError('')
    try {
      const result = await scannerCall(method, args)
      completed?.(result)
      await reload()
      return result
    } catch (e) {
      if (startScope) setStartIssue({ ...startScope, message: (e as Error).message })
      else message.error((e as Error).message)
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
  const group = pack?.groups?.find((g: Row) => g.id === groupId)
  const subject = group && pack?.subjects?.find((s: Row) => s.id === group.subject_id)
  const statistics = !!group && (group.statistics_mode === true || group.template?.statistics_sheet === true || pack?.project?.category === 'statistics')
  const statisticsGrades = statistics ? scannerGroupGrades(group) : []
  const gradePolicy = scannerBatchGradePolicy(statisticsGrades, state?.capabilities, newBatchGradeId)
  const defaultBatchGrade = statisticsGrades.length === 1 ? statisticsGrades[0].id : ''
  const batch = state?.batches?.find((b: Row) => b.id === batchId)
  const anonymous = group?.template?.statistics_sheet === true
  const attendance = !anonymous && group?.statistics_mode !== true
  const sessionOpen = state?.session_open === true
  const recoveryOnly = state?.recovery_only === true
  const revoked = state?.revoked === true
  const online = state?.online === true && !recoveryOnly && !revoked
  const canOfflineCapture = state?.capabilities?.offline_capture === true && !!pack && !revoked
  const canCapture = !revoked && (online || canOfflineCapture)
  const deviceReady = !!device && (driver !== 'external' || prefs?.plugins?.some((p: Row) => p.id === prefs.plugin_id && p.available))

  const cachedMap = new Map((state?.projects || []).map((p: Row) => [p.id, p]))
  const catalogProjects: Row[] = state?.catalog?.projects || []
  const projects: Row[] = recoveryOnly
    ? (state?.projects || [])
    : [...new Map([...catalogProjects, ...(state?.projects || []).filter((p: Row) => catalogProjects.some(c => c.id === p.id))].map((p: Row) => [p.id, p])).values()]
  const localRecovery: Row[] = state?.local_recovery || []
  const orphanedRecovery = localRecovery.filter(r => !r.in_catalog)
  const recoveryServers = useMemo(() => {
    const list = new Set<string>(state?.cached_servers || [])
    return [...list]
  }, [state?.cached_servers])


  const candidateLength: number | undefined = group?.template?.candidate_length
  const locked = busy || !!state?.capturing || !!state?.syncing
  const working = locked || !!state?.processing || !!state?.batch_job?.running
  const newInterface = useScannerInterfaceUpdate(online, state?.server_url)
  const pendingLink = useRef(() => {})
  pendingLink.current = () => { void showPending(true) }
  useEffect(() => watchPendingTasks(() => pendingLink.current()), [])
  useEffect(() => {
    if (!state || location.hash !== '#pending-tasks') return
    history.replaceState(null,'',location.pathname+location.search)
    pendingLink.current()
  },[state])
  async function showPending(fromExit: boolean) {
    try {
      const rows = state?.capabilities?.recognition_review ? await scannerCall<Row[]>('pendingTasks') : localRecovery
      if (fromExit && rows.length === 1 && !working) await openPending(rows[0])
      else setPendingRows(rows)
    } catch (e) { message.error((e as Error).message) }
  }
  async function openPending(row: Row) {
    if (working) return
    const server = row.server_url || state?.server_url
    if (server !== state?.server_url || (!online && !recoveryOnly) || !sessionOpen) {
      if (!await action('enterRecovery', {server_url:server})) return
    }
    const targetScope = row.scope_key || scannerBatchScope(state?.batches?.find((b:Row) => b.id === row.batch_id) || {id:row.batch_id})
    const opened = await action('openProject', {project_id:row.project_id,group_id:row.group_id,scope_key:targetScope})
    if (!opened || opened.project_id !== row.project_id) return
    setInProject(true); setGroup(row.group_id); setBatch(row.batch_id); setScopeKey(targetScope); setScanView('room')
    setScanRun(null); setDrawerPaperId(''); setPendingRows(null)
  }
  const syncTarget = useRef({ allowed:false, group:'', scope:'' })
  syncTarget.current = {allowed:online && inProject && !working && !drawerPaperId, group:groupId, scope:scopeKey}
  useEffect(() => {
    if (!hostCaps.onlineWorkflow) return
    let active = true, running = false
    const synchronize = async () => {
      const target = syncTarget.current
      if (running || !target.allowed || !target.group || document.hidden) return
      running = true
      try {
        await scannerCall('syncGroup',{group_id:target.group,scope_key:target.scope,force:false})
        if (active) await reload()
      } catch { /* connection state is reported by the host */ }
      finally { running = false }
    }
    const timer = window.setInterval(synchronize,30000)
    window.addEventListener('focus',synchronize)
    return () => { active=false; clearInterval(timer); window.removeEventListener('focus',synchronize) }
  },[hostCaps.onlineWorkflow,reload])
  const updateInterface = useCallback(() => {
    if (working || drawerPaperId || newBatchOpen || editBatchOpen) return
    try { sessionStorage.setItem('scanner-update-location',JSON.stringify({server:state.server_url,project:state.project_id,inProject,groupId,batchId,scopeKey})) } catch {}
    void action('onlinePage')
  }, [working, drawerPaperId, newBatchOpen, editBatchOpen, state?.server_url, state?.project_id, inProject, groupId, batchId, scopeKey, action])

  useEffect(() => {
    if (!newInterface || !online) {
      setAutoUpdatingUi(false)
      return
    }
    if (working || drawerPaperId || newBatchOpen || editBatchOpen || deviceOpen || connection || pendingRows !== null) {
      setAutoUpdatingUi(false)
      return
    }
    setAutoUpdatingUi(true)
    const timer = window.setTimeout(() => {
      updateInterface()
    }, 1200)
    return () => window.clearTimeout(timer)
  }, [newInterface, online, working, drawerPaperId, newBatchOpen, editBatchOpen, deviceOpen, connection, pendingRows, updateInterface])

  const exitOffline = useCallback(async (reconnect: boolean) => {
    if (working) return
    if (state?.capabilities?.exit_offline) {
      const ok = await action('exitOffline', { reconnect })
      if (ok && !reconnect) {
        setInProject(false)
        setGroup('')
        setBatch('')
        setScopeKey('')
        setDrawerPaperId('')
        setDeviceOpen(false)
      }
      return
    }
    if (reconnect && state?.server_url) {
      await action('connect', { server_url: state.server_url }, () => setInProject(false))
      return
    }
    setConnection(true)
  }, [working, state?.capabilities?.exit_offline, state?.server_url, action])

  const openDownloadPortal = useCallback(async () => {
    if (state?.capabilities?.mandatory_update || state?.download_page_url) {
      try {
        await scannerCall('openDownloadPage')
        message.info('已在系统浏览器打开管理后台「扫描台」，请下载并安装最新版扫描客户端。')
        return
      } catch (e) {
        message.error((e as Error).message)
        return
      }
    }
    message.info('请在浏览器中打开管理后台「扫描台」下载最新版安装包。')
  }, [state?.capabilities?.mandatory_update, state?.download_page_url, message])
  useEffect(() => {
    if (!sessionOpen || !state?.server_url) return
    try {
      const raw=sessionStorage.getItem('scanner-update-location')
      if (!raw) return
      sessionStorage.removeItem('scanner-update-location')
      const saved=JSON.parse(raw)
      if (saved.server!==state.server_url || saved.project!==state.project_id || !saved.inProject) return
      setInProject(true)
      if (state.package?.groups?.some((g:Row)=>g.id===saved.groupId)) {
        setGroup(saved.groupId);setBatch(saved.batchId);setScopeKey(saved.scopeKey)
        if (online) void scannerCall('syncGroup',{group_id:saved.groupId,scope_key:saved.scopeKey}).then(reload).catch(()=>{})
      }
    } catch {}
  },[sessionOpen,state?.server_url,state?.project_id,state?.package,online,reload])

  // Active batch group directory (server-merged when available, fallback to local batches for legacy host)
  const groupBatchesMerged: Row[] = useMemo(() => {
    if (!groupId) return []
    if (Array.isArray(state?.group_batches_merged)) {
      const local = new Map<string, Row>((state.batches || []).map((b: Row) => [b.id, b]))
      return state.group_batches_merged.map((item: Row) => {
        if (item.received_sheets !== undefined) return item
        const ids: string[] = item.batch_ids || []
        const settled = !item.conflict && ids.length > 0 && ids.every(id => {
          const b = local.get(id)
          return b && (!b.total || b.status === 'paired' && !b.pending && !b.blocked)
        })
        if (settled && item.scanned_sheets) return { ...item, pending_sheets: 0, received_sheets: 0, confirmed_sheets: item.scanned_sheets, blocked_sheets: 0, status: 'paired' }
        return { ...item, status: item.status === 'local_paired' ? 'unresolved' : item.status }
      })
    }
    const raw = ((state?.batches || []).filter((b: Row) => b.group_id === groupId)) as Row[]
    const map: Record<string, { anchor: Row; sheets: Row[] }> = {}
    for (const row of raw) {
      const key = scannerBatchScope(row)
      if (!map[key]) map[key] = { anchor: row, sheets: [] }
      map[key].sheets.push(row)
      if (row.created_at >= map[key].anchor.created_at) map[key].anchor = row
    }
    return Object.entries(map)
      .map(([key, { anchor, sheets }]) => ({
        id: anchor.id,
        scope_key: key,
        group_id: groupId,
        statistics_grade_id: anchor.statistics_grade_id,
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
    const targetKey = scopeKey || scannerBatchScope(batch || { id: '' })
    return (state?.batches || []).filter(
      (r: Row) => r.group_id === groupId && scannerBatchScope(r) === targetKey,
    )
  }, [state?.batches, groupId, batch, scopeKey])

  const rosterByNumber = useMemo(() => indexScannerRoster(group?.roster || []), [group?.roster])
  const deskPapers: DeskPaper[] = useMemo(() => {
    const batchStatuses = new Map<string, string>(roomSheets.map(b => [b.id,b.status]))
    if (hostCaps.onlineWorkflow && Array.isArray(state?.merged_papers)) {
      return (state.merged_papers as DeskPaper[]).map(paper => {
        const front = resolveSnapshotFace(paper.front, rosterByNumber)
        const back = resolveSnapshotFace(paper.back, rosterByNumber)
        const awaitingIdentity = front?.ambiguous_number && paper.stage_group === 'pending' &&
          ['待上传', '待上传匹配纳入', '已传待匹配确认', '已传待确认'].includes(paper.stage_label)
        return normalizePaperProgress(awaitingIdentity
          ? { ...paper, front, back, stage_label: '考号待核验', stage_color: 'orange', action_hint: '准考证号对应多个学生，请先核对学生资料' }
          : { ...paper, front, back }, batchStatuses.get(paper.batch_id))
      })
    }
    const legacyPapers = (state?.papers || []).map((paper: Paper) => ({
      ...paper, front: resolveSnapshotFace<Row>(paper.front, rosterByNumber), back: resolveSnapshotFace<Row>(paper.back, rosterByNumber),
    }))
    return legacyPapersToDeskPapers(legacyPapers, { online, candidateLength }).map(paper => normalizePaperProgress(paper,batchStatuses.get(paper.batch_id)))
  }, [hostCaps.onlineWorkflow, state?.merged_papers, state?.papers, online, candidateLength, rosterByNumber, roomSheets])
  const visibleCounts = useMemo(() => summarizeDeskTabs(deskPapers), [deskPapers])

  const drawerPapers = useMemo(() => {
    if (!drawerPaperId) return []
    const byId = new Map(deskPapers.map(paper => [paper.id, paper]))
    return drawerListIds.flatMap(id => {
      const paper = byId.get(id)
      return paper ? [paper] : []
    })
  }, [drawerPaperId, deskPapers, drawerListIds])
  const drawerPaper = drawerPapers.find(paper => paper.id === drawerPaperId)
  const pendingSheets = roomSheets.filter(r => r.status === 'local_paired')
  const retryableUploadSheets = roomSheets.filter(r => r.status === 'frozen' && String(r.error || '').startsWith('同步被服务器拒绝'))
  const needsReview = !!activeMergedBatch?.blocked_sheets || deskPapers.some(p => p.stage_group === 'blocked') ||
    roomSheets.some(r => r.status === 'frozen' || r.blocked > 0)
  const uploadCount = [...pendingSheets, ...retryableUploadSheets]
    .reduce((n, r) => n + (r.paired_sheets || r.scanned_sheets || 1), 0)

  async function checkClientUpdate(openPanel = true) {
    if (openPanel) setUpdateOpen(true)
    if (!updateInfo.supported || !sessionOpen || !state?.online) return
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
    const statistics = result.package?.project?.category === 'statistics' && result.package?.groups?.length === 1 && result.package.groups.find((item: Row) =>
      item.template?.statistics_sheet && !item.grade_ids?.length)
    setInProject(true)
    setScanRun(null)
    setScanView('room')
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
    setScanRun(null)
    setScanView('room')
    setGroup(id)
    setBatch('')
    setScopeKey('')
    setDrawerPaperId('')
    if (online && hostCaps.onlineWorkflow) {
      await action('syncGroup', { group_id: id, force: true })
    }
  }

  function openNewBatch() {
    setNewBatchName(`第 ${groupBatchesMerged.length + 1} 批`)
    setNewBatchCount(null)
    setNewBatchGrade(defaultBatchGrade)
    setNewBatchOpen(true)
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
    setScanView('room')
    setScanRun(null)
    setDrawerPaperId('')
    if (!group || !pack) return
    if (!canCapture) {
      message.warning('当前未在线连接服务器且无离线采集能力，无法新建批次。')
      return
    }
    if (!gradePolicy.canCreate) {
      message.warning(gradePolicy.upgradeRequired ? '请更新扫描客户端后新建扫描批次。' : '请选择本批次的年级。')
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
        ...(gradePolicy.gradeId ? { statistics_grade_id: gradePolicy.gradeId } : {}),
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
        setScopeKey(scannerBatchScope(r))
      },
    )
    if (created) {
      if (group.template.sides === 2) lastCreatedDuplex.current = { id: created.id, firstSide }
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
        setScanRun(null)
        setScanView('room')
        setBatch('')
        setScopeKey('')
        setDrawerPaperId('')
        await reload()
        message.success(result.files_removed ? '本批本地旧数据已清理，可重新创建或选择批次扫描' : '记录已清理，部分占用文件将在下次清理时重试')
      },
    })
  }

  async function startScan() {
    const allowOfflineStart = state?.capabilities?.offline_capture === true && typeof pack !== 'undefined' && !!pack && !(typeof revoked !== 'undefined' && revoked)
    if (!online && !allowOfflineStart) {
      message.warning('当前无法开始扫描，请先连接服务器并确认设备授权有效。')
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
    let runScope = scopeKey || scannerBatchScope(batch || { id })
    const hostResumesBatch = state.capabilities?.resume_acquisition === true
    // Older hosts only read the output order when creating a batch.
    const needsFreshOrder = batch?.capture_mode === 'duplex' && !state.capabilities?.duplex_order_at_start &&
      (lastCreatedDuplex.current?.id !== id || lastCreatedDuplex.current?.firstSide !== firstSide)
    const closedStandalone = batch && !batch.local_group_id && batch.status !== 'open'
    const needsLegacySibling = batch && !hostResumesBatch && (
      batch.status !== 'open' || (batch.total > 0 && (batch.sides === 1 || batch.capture_mode === 'duplex'))
    )
    if (!batch || closedStandalone || needsLegacySibling || needsFreshOrder) {
      const anchorName = activeMergedBatch?.name || batch?.name || `第 ${groupBatchesMerged.length + 1} 批`
      const anchorGroupId = activeMergedBatch?.local_group_id || batch?.local_group_id || ''
      const anchor = activeMergedBatch || batch
      const inheritedGrade = anchor ? anchor.statistics_grade_id || '' : defaultBatchGrade
      const nextGrade = scannerBatchGradePolicy(statisticsGrades, state?.capabilities, inheritedGrade)
      if (!nextGrade.canCreate || (inheritedGrade && !nextGrade.gradeId)) {
        message.warning(nextGrade.upgradeRequired ? '请更新扫描客户端后继续。' : '请选择「新建下一批」开始采集。')
        return
      }
      const next = await action('createBatch', {
        group_id: group.id,
        ...(nextGrade.gradeId ? { statistics_grade_id: nextGrade.gradeId } : {}),
        name: anchorName,
        local_batch: true,
        local_group_id: anchorGroupId || 'new',
        expected_count: expectedForBatch(activeMergedBatch || batch) || 0,
        room_tag_ids: [],
        capture_mode: group.template.sides === 2 ? 'duplex' : 'separate',
        first_side: firstSide,
      })
      if (!next) return
      id = next.id
      if (group.template.sides === 2) lastCreatedDuplex.current = { id, firstSide }
      setBatch(id)
      runScope = scannerBatchScope(next)
      if (runScope !== scopeKey) setScopeKey(runScope)
    }
    const started = await action('start', { batch_id: id, device_id: device, side, first_side: firstSide })
    if (started) {
      const anchorId = started.batch_id || id
      const activeScope = started.scope_key || runScope
      if (anchorId !== id) setBatch(anchorId)
      if (activeScope !== runScope) setScopeKey(activeScope)
      setScanRun({
        anchorId,
        previousIds: state.batches.map((r: Row) => r.id),
        groupId,
        scopeKey: activeScope,
      })
      setScanView('room')
    }
  }

  function openPaperDrawer(paper: DeskPaper, list: DeskPaper[]) {
    setDrawerListIds(list.map(item => item.id))
    setDrawerPaperId(paper.id)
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
      throw e
    }
  }

  async function excludeReviewedPaper(paper: DeskPaper, face: DeskFace) {
    const preflight = preflightBatchOperation([paper], 'exclude', {
      online, groupFrozen: !!group?.frozen, capturing: !!state?.capturing, syncing: !!state?.syncing,
    })
    if (!preflight.eligibleItems.length) {
      message.warning(preflight.skippedItems[0]?.skipReason || '当前答卷无法排除')
      return
    }
    if (hostCaps.paperBatchActions) {
      await startBatchOperation('exclude', preflight.eligibleItems, `exclude:${scopeKey}:${Date.now()}:${paper.id}`)
    } else {
      await action('exclude', { batch_id: face.batch_id, page_id: face.id })
    }
  }

  const startNormalUpload = useCallback(async (batchIds?: string[], automatic = false, intent?: 'upload' | 'confirm') => {
    if (!hostCaps.normalUpload) {
      message.warning('当前客户端宿主暂不支持仅上传正常卷，请更新安装包后使用。')
      return
    }
    try {
      const targetScope = scopeKey || scannerBatchScope(batch || { id: batchId })
      await scannerCall('uploadNormal', {
        batch_id: batchId,
        group_id: groupId,
        scope_key: targetScope,
        job_key: `uploadNormal:${targetScope}:${Date.now()}`,
        ...(intent ? { batch_ids: batchIds, confirm_only: intent === 'confirm' } : { retry_batch_ids: batchIds || [] }),
        automatic,
      })
    } catch (e) {
      if (!automatic) message.error((e as Error).message)
      await reload().catch(() => {})
      throw e
    }
    await reload().catch(() => {})
  }, [hostCaps.normalUpload, batch, batchId, groupId, scopeKey, message, reload])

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
    modal.confirm({
      title: `提交本批题卡 · ${batchLabel}`,
      content: `提交 ${uploadCount} 张题卡。云端收到剩余扫描面后确认入库。`,
      okText: '提交题卡',
      onOk: () =>
        action('upload', {
          batch_id: batchId,
          group_id: groupId,
          scope_key: scopeKey,
          retry_failed: retry,
        }),
    })
  }

  const batchLabel = activeMergedBatch?.name || batch?.name || (batchId ? `批次 ${batchId.slice(0, 8)}` : '')
  const path: { label: string; back?: () => void }[] = [
    { label: '考试项目', back: () => {
      setInProject(false)
      setGroup('')
      setBatch('')
      setScopeKey('')
      setDrawerPaperId('')
    } },
  ]
  if (inProject && pack) {
    path.push({ label: pack.project.name, back: () => enterProject({ id: pack.project.id, package: pack }) })
    if (group) path.push({ label: cardName(group, subject), back: () => {
      setBatch('')
      setScopeKey('')
      setDrawerPaperId('')
    } })
    if (group && (batchId || scopeKey)) path.push({ label: batchLabel })
  }
  const crumbs = path.map(({ label, back }, index) => ({
    title: index === path.length - 1
      ? <span className="scan-crumb-label" aria-current="page" title={label}>{label}</span>
      : <Button type="link" disabled={locked} onClick={back} title={label}><span className="scan-crumb-label">{label}</span></Button>,
  }))
  const connectionStatus = revoked ? { text: '授权失效', color: 'error', icon: <SafetyCertificateOutlined /> }
    : recoveryOnly ? { text: '只读恢复', color: 'warning', icon: <HistoryOutlined /> }
    : !sessionOpen ? { text: '待连接', color: 'default', icon: <ApiOutlined /> }
    : online ? { text: '在线', color: 'success', icon: <WifiOutlined /> }
    : { text: '已断网', color: 'error', icon: <DisconnectOutlined /> }
  const scanColor = state?.scan_settings?.color === 'color' ? '彩色' : state?.scan_settings?.color === 'bw' ? '黑白' : '灰度'
  const scanQuality = state?.scan_settings?.jpeg_quality
  const scanProfileText = state?.scan_settings?.active_profile === 'statistics' ? '统计' : '考试'
  const scanSpecSummary = `${state?.scan_settings?.dpi === 600 ? 600 : 300} DPI ${scanColor}${scanQuality ? ` · Q${scanQuality} ${scanProfileText}` : ''}`
  const deviceLabel = deviceReady
    ? `${prefs.device.name || device} · ${scanSpecSummary}`
    : device ? '扫描插件不可用' : `未选择扫描仪 · ${scanSpecSummary}`
  const mustUpgrade = Boolean(state && (state.update_required === true || (online && updateInfo.kind === 'update_available')))

  useEffect(() => {
    if (!mustUpgrade) setBypassUpgradeForRecovery(false)
  }, [mustUpgrade])

  if (state && (!state.device_preferences || typeof state.session_open !== 'boolean' || state.local_batch_groups !== true)) {
    return (
      <main className="scanner-unavailable">
        <Typography.Title level={3}>请更新扫描客户端</Typography.Title>
        <p>从管理后台的扫描台下载安装包后重新打开。</p>
        <Button icon={<DesktopOutlined />} onClick={() => action('offlinePage')}>打开已安装版本的本地页面</Button>
      </main>
    )
  }

  const currentBatchExpected = expectedForBatch(activeMergedBatch || batch)
  const fullDetail = scanView === 'room' && hostCaps.onlineWorkflow && Array.isArray(state?.merged_papers)
    const splitCounts = activeMergedBatch?.received_sheets !== undefined
    const counts = {
    scanned: activeMergedBatch?.scanned_sheets ?? deskPapers.filter(p => p.stage_group !== 'excluded').length,
    expected: currentBatchExpected,
    blocked: fullDetail ? visibleCounts.blocked : activeMergedBatch?.blocked_sheets ?? visibleCounts.blocked,
    pending: splitCounts ? activeMergedBatch?.pending_sheets : fullDetail ? visibleCounts.upload : undefined,
    received: splitCounts ? activeMergedBatch?.received_sheets : fullDetail ? visibleCounts.received : undefined,
    confirmed: fullDetail ? visibleCounts.uploaded : activeMergedBatch?.confirmed_sheets ?? visibleCounts.uploaded,
  }
  const liveLabel = state?.capturing ? '采集中' : state?.processing ? `识读中 · 剩余 ${state.processing_remaining || 0} 面`
    : state?.syncing ? '同步中' : !online ? (revoked ? '授权失效' : '离线') : needsReview ? '需核对' : '就绪'
  const deskScope = scopeKey || scannerBatchScope(batch || { id: batchId })
  const captureIssue = [startIssue, state?.capture_issue].find(issue =>
    issue?.group_id === groupId && issue.scope_key === deskScope)?.message || ''
  const job = state?.batch_job
  const currentJob = job?.group_id === groupId && (job.scope_key === deskScope ||
    String(job.job_key).startsWith(`${job.operation}:${deskScope}:`)) ? job : null
  const normalPlan = state?.normal_upload_summary
  const deskLocked = locked || !!job?.running

  return (
    <Layout className="scanner-app">
      <Layout.Header className="scanner-header">
        <div className="scanner-header-brand">
          <Brand compact />
          <Typography.Title level={4}>OMP 扫描台</Typography.Title>
          {sessionOpen && <Breadcrumb className="scan-breadcrumb" items={crumbs} />}
        </div>
        <div className="scanner-header-actions">
          {(state?.capabilities?.recognition_review || localRecovery.length>0) && <Button size="small" icon={<HistoryOutlined />}
            onClick={() => void showPending(false)}>待办批次</Button>}
          {newInterface && (
            <Button
              size="small"
              type="primary"
              icon={<SyncOutlined spin={autoUpdatingUi} />}
              disabled={working || !!drawerPaperId || newBatchOpen || editBatchOpen}
              onClick={updateInterface}
            >
              {autoUpdatingUi ? '正在即时更新界面…' : '立即更新界面'}
            </Button>
          )}
          {state && <Button size="small" type={deviceOpen ? 'primary' : 'default'} className={deviceReady || deviceOpen ? 'scanner-device' : 'scanner-device is-warning'}
            title={`扫描设置 · ${deviceLabel}`} icon={<ScanOutlined />} onClick={() => setDeviceOpen(v => !v)}>
            <span>{deviceOpen ? '返回扫描台' : `扫描设置 · ${deviceLabel}`}</span>
          </Button>}
          <Tag color={connectionStatus.color} icon={connectionStatus.icon}>{connectionStatus.text}</Tag>
          {state && <Button size="small" type={updateInfo.showCompactBadge ? 'primary' : 'text'} danger={updateInfo.showCompactBadge}
            icon={updateInfo.showCompactBadge ? <CloudDownloadOutlined /> : <InfoCircleOutlined />}
            onClick={() => setUpdateOpen(true)} title="客户端版本与更新">
            {updateInfo.showCompactBadge ? `必须更新 v${updateInfo.latestVersion}` : updateInfo.localVersion ? `v${updateInfo.localVersion}` : '版本信息'}
          </Button>}
          {sessionOpen && <Dropdown trigger={['click']} menu={{items: [
            { key: 'connect', icon: <CloudServerOutlined />, label: '切换服务器', disabled: locked, onClick: () => setConnection(true) },
            { key: 'exit-session', icon: <LogoutOutlined />, label: recoveryOnly ? '退出离线模式' : '断开并返回连接页', disabled: working, onClick: () => void exitOffline(false) },
            { type: 'divider' as const },
            { key: 'cleanup', icon: <ClearOutlined />, label: '清理旧数据与缓存', disabled: working, onClick: () => setDeviceOpen(true) },
            { key: 'update', icon: <ReloadOutlined />, label: '检查客户端更新', onClick: () => void checkClientUpdate(true) },
            { key: 'online', icon: <GlobalOutlined />, label: '刷新在线工作台', disabled: !state?.server_url || working || !!drawerPaperId, onClick: updateInterface },
            { key: 'local', icon: <DesktopOutlined />, label: '打开随包本地页', disabled: locked, onClick: () => action('offlinePage') },
          ]}}>
            <Button size="small" icon={<SettingOutlined />}>连接设置</Button>
          </Dropdown>}
        </div>
      </Layout.Header>
      <Layout.Content className="scanner-content">
        {newInterface && online && (
          <Alert
            type="info"
            icon={<SyncOutlined spin={autoUpdatingUi} />}
            showIcon
            banner
            message={autoUpdatingUi ? '发现新版工作台界面，正在自动切换至最新版本…' : '发现新版工作台界面，当前操作结束后将自动更新。'}
            action={
              !autoUpdatingUi && (
                <Button size="small" type="primary" disabled={working || !!drawerPaperId} onClick={updateInterface}>
                  立即更新
                </Button>
              )
            }
          />
        )}
        {sessionOpen && hostCaps.needsUpgradeBanner && (
          <Alert type="info" icon={<InfoCircleOutlined />} showIcon banner message={hostCaps.upgradeMessage} />
        )}
        {sessionOpen && revoked && (
          <Alert
            type="error"
            icon={<WarningOutlined />}
            showIcon
            banner
            message="该设备授权已停用或失效，已停止新建批次和采集扫描；请联系管理员核查授权后重新连接。"
            action={
              <Button size="small" danger disabled={working} onClick={() => void exitOffline(false)}>
                返回连接页
              </Button>
            }
          />
        )}
        {sessionOpen && !revoked && recoveryOnly && (
          <Alert
            type="warning"
            showIcon
            banner
            message={canOfflineCapture
              ? '当前处于离线模式：可基于本机已缓存题卡继续新建批次并采集落盘；连接服务器后自动核对配置与授权并上传。'
              : '当前处于离线恢复模式（仅可核对与上传本机待传历史记录，不可新建扫描）。'}
            action={
              <Space size={6}>
                {state?.server_url && (
                  <Button size="small" type="primary" icon={<WifiOutlined />} disabled={working} onClick={() => void exitOffline(true)}>
                    重新连接服务器
                  </Button>
                )}
                <Button size="small" icon={<LogoutOutlined />} disabled={working} onClick={() => void exitOffline(false)}>
                  退出离线模式
                </Button>
              </Space>
            }
          />
        )}
        {sessionOpen && !revoked && !recoveryOnly && !state?.online && (
          <Alert
            type="warning"
            showIcon
            banner
            message={canOfflineCapture
              ? '已与服务器断开连接：已缓存题卡仍可继续采集并安全落盘本机；恢复联网后自动核对版本、冻结状态与授权并上传。'
              : '已与服务器断开连接：已停止新建批次和采集；已扫原图均安全保存在本机，可随时重连或退出当前会话。'}
            action={
              <Space size={6}>
                {state?.server_url && (
                  <Button size="small" type="primary" icon={<WifiOutlined />} disabled={working} onClick={() => void exitOffline(true)}>
                    立即重连
                  </Button>
                )}
                <Button size="small" icon={<LogoutOutlined />} disabled={working} onClick={() => void exitOffline(false)}>
                  退出会话
                </Button>
              </Space>
            }
          />
        )}
        {mustUpgrade && bypassUpgradeForRecovery && (
          <Alert
            type="error"
            showIcon
            banner
            message={`当前客户端版本（v${updateInfo.localVersion}）已过期，服务器最新为 v${updateInfo.latestVersion}。当前仅开放本机待传记录处理，新建与扫描已锁定。`}
            action={
              <Space size={6}>
                <Button size="small" type="primary" danger icon={<CloudDownloadOutlined />} onClick={() => void openDownloadPortal()}>
                  下载新版
                </Button>
                <Button size="small" onClick={() => setBypassUpgradeForRecovery(false)}>
                  返回更新提示
                </Button>
              </Space>
            }
          />
        )}
        {error && <Alert type="error" message={error} closable onClose={() => setError('')} />}

        {!state ? (
          <Card loading />
        ) : mustUpgrade && !bypassUpgradeForRecovery ? (
          <div className="scanner-mandatory-update">
            <Card className="scanner-mandatory-card">
              <div className="scanner-mandatory-icon">
                <CloudDownloadOutlined />
              </div>
              <Typography.Title level={3} style={{ margin: '0 0 8px' }}>
                必须更新扫描客户端后才能继续使用
              </Typography.Title>
              <Typography.Paragraph type="secondary" style={{ marginBottom: 20 }}>
                服务器已发布新版扫描程序，为保障扫描识读与数据同步可靠性，请先安装最新版安装包后再重新打开扫描台。
              </Typography.Paragraph>
              <div className="scanner-version-compare">
                <div className="scanner-version-pill">
                  <span>本机当前版本</span>
                  <strong>v{updateInfo.localVersion || '未知'}</strong>
                </div>
                <div className="scanner-version-divider">升级至</div>
                <div className="scanner-version-pill is-latest">
                  <span>服务器最新版本</span>
                  <strong>v{updateInfo.latestVersion}</strong>
                </div>
              </div>
              <Space direction="vertical" size={10} style={{ width: '100%', marginTop: 24 }}>
                <Button type="primary" size="large" block icon={<CloudDownloadOutlined />} onClick={() => void openDownloadPortal()}>
                  在浏览器打开扫描台下载新版安装包
                </Button>
                <Space wrap style={{ width: '100%', justifyContent: 'center' }}>
                  <Button icon={<ReloadOutlined />} loading={updateRequesting || updateInfo.checking} onClick={() => void checkClientUpdate(true)}>
                    重新检测版本
                  </Button>
                  <Button icon={<CloudServerOutlined />} disabled={working} onClick={() => setConnection(true)}>
                    切换服务器
                  </Button>
                  {localRecovery.length > 0 && (
                    <Button icon={<HistoryOutlined />} onClick={() => setBypassUpgradeForRecovery(true)}>
                      先处理本机待传记录 ({localRecovery.length})
                    </Button>
                  )}
                </Space>
              </Space>
            </Card>
          </div>
        ) : deviceOpen ? (
          <Card
            className="scanner-settings-shell"
            title={<Space><SettingOutlined /><span>扫描、场景偏好与本机维护</span></Space>}
            extra={
              <Button type="primary" icon={<ArrowLeftOutlined />} disabled={busy} onClick={() => setDeviceOpen(false)}>
                返回扫描工作台
              </Button>
            }
          >
            <div className="scanner-settings-scroll">
              <div style={{ maxWidth: 860, margin: '0 auto' }}>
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
                  onResetDone={() => {
                    setDeviceOpen(false)
                    setInProject(false)
                    setGroup('')
                    setBatch('')
                    setScopeKey('')
                    setDrawerPaperId('')
                  }}
                  action={action}
                />
                <div style={{ marginTop: 18 }}>
                  <Button type="primary" icon={<CheckOutlined />} disabled={busy} onClick={() => setDeviceOpen(false)}>
                    完成并返回工作台
                  </Button>
                </div>
              </div>
            </div>
          </Card>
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
          <ScanProjectList projects={projects} projectStatus={projectStatus} onStatusChange={setProjectStatus}
            localRecovery={localRecovery} orphanedRecovery={orphanedRecovery} cachedMap={cachedMap}
            recoveryOnly={recoveryOnly} online={online} locked={locked} refreshing={busyKey === actionKey('refreshCatalog')}
            onRefresh={() => void action('refreshCatalog')} onOpen={id => void openProject(id)} />
        ) : !group && pack.project.category === 'statistics' ? (
          <Card title={pack.project.name}>
            <Alert type="info" showIcon
              message={pack.project.required_scanner_capability ? '请从管理后台下载最新版扫描客户端，以识读外部统计题卡。' : '发布统计题卡后可开始扫描。'}
              action={<Button icon={<ReloadOutlined />} disabled={!online || locked}
                onClick={() => action('openProject', { project_id: pack.project.id }, enterProject)}>刷新题卡</Button>} />
          </Card>
        ) : !group ? (
          <ScanProjectTree key={JSON.stringify([state.server_url, pack.project.id])} project={pack.project} subjects={pack.subjects} groups={pack.groups}
            storageKey={JSON.stringify([state.server_url, pack.project.id])}
            localRecovery={localRecovery} locked={locked} online={online}
            onRefresh={() => void action('openProject', { project_id: pack.project.id }, enterProject)}
            onOpen={row => void openGroup(row.id)} />
        ) : state.viewGroup !== groupId || state.viewBatch !== batchId || state.viewScope !== scopeKey ? (
          <Card loading aria-label="正在读取批次记录" />
        ) : !(batchId || scopeKey) ? (
          <ScanBatchList key={group.id} group={group} subject={subject} statistics={statistics} grades={statisticsGrades}
            batches={groupBatchesMerged} online={online} canCreate={canCapture} locked={locked} upgradeRequired={gradePolicy.upgradeRequired}
            renderStatus={value => <Status value={value} />}
            onCreate={openNewBatch}
            onRefresh={() => hostCaps.onlineWorkflow ? void action('syncGroup', { group_id: group.id, force: true }) : void reload()}
            onOpen={item => {
              setScanView('room')
              setScanRun(null)
              setDrawerPaperId('')
              setScopeKey(item.scope_key || `batch:${item.id}`)
              setBatch(item.id)
              if (online && hostCaps.onlineWorkflow) {
                void action('syncGroup', { group_id: group.id, scope_key: item.scope_key, batch_id: item.id, force: true })
              }
            }} />
        ) : (
          <ScanDesk
            key={deskScope}
            scopeKey={deskScope}
            batchTitle={batchLabel}
            batchSpec={`${group.template.paper} · ${group.template.sides === 2 ? '双面' : '单面'}`}
            gradeTags={statisticsGrades}
            batchGradeName={statistics && (statisticsGrades.length || (activeMergedBatch || batch)?.statistics_grade_id)
              ? scannerBatchGradeName(activeMergedBatch || batch || {}, statisticsGrades) : undefined}
            counts={counts}
            needsReview={needsReview}
            uploadCount={uploadCount}
            busy={busy}
            batchJobRunning={!!job?.running}
            onConfirmUpload={confirmBatchUpload}
            viewingBatch={scanView === 'room'}
            canIgnoreStatisticsProblems={!attendance && state.viewGroup === groupId && state.viewScope === scopeKey}
            onSelectBatchScope={() => setScanView('room')}
            liveLabel={liveLabel}
            capturing={!!state.capturing}
            syncing={!!state.syncing}
            processing={!!state.processing}
            online={online}
            groupFrozen={!!group.frozen}
            anonymous={anonymous}
            candidateLength={candidateLength}
            papers={deskPapers}
            questions={group.template?.questions}
            reviewing={!!drawerPaperId}
            liveNormalUpload={state.capabilities?.live_normal_upload === true}
            batchJob={currentJob}
            normalUpload={normalPlan?.scope_key === deskScope ? normalPlan : null}
            hostCaps={hostCaps}
            scopeControl={
              <Segmented size="small" aria-label="扫描记录范围" value={scanView} onChange={setScanView} options={[
                { label: '本批全部', value: 'room' },
                { label: '本次扫描', value: 'run', disabled: !scanRun },
              ]} />
            }
            captureActions={(state.capturing || !group.frozen) && <>
              {state.capturing
                ? <Button type="primary" danger icon={<StopOutlined />} loading={busyKey === actionKey('stop')}
                    onClick={() => void action('stop')}>停止扫描</Button>
                : <Button type="primary" icon={<PlayCircleOutlined />} loading={busyKey.startsWith('start:')}
                    disabled={deskLocked || !!group.frozen || !canCapture}
                    onClick={() => void startScan()}>{counts.scanned > 0 ? '继续扫描' : '开始扫描'}</Button>}
              <Button icon={<FileImageOutlined />} disabled={deskLocked || !!group.frozen || !canCapture || !batch || batch.status !== 'open'}
                onClick={() => void action('import', { batch_id: batchId, side })}>导入图像</Button>
            </>}
            moreActions={<>
              <Button icon={<ReloadOutlined />}
                disabled={deskLocked || !online} onClick={() => hostCaps.onlineWorkflow
                  ? void action('syncGroup', { group_id: groupId, scope_key: deskScope, batch_id: batchId, force: true })
                  : void reload()}>刷新状态</Button>
              <Dropdown trigger={['click']} menu={{ items: [
                {
                  key: 'round', label: '新建下一批', icon: <PlusOutlined />,
                  disabled: deskLocked || state.processing || !!group.frozen || !canCapture || gradePolicy.upgradeRequired,
                  onClick: openNewBatch,
                },
                {
                  key: 'edit', label: '编辑批次名称与预计张数', icon: <EditOutlined />,
                  disabled: deskLocked || state.processing || !batch,
                  onClick: () => {
                    setEditBatchName(batch?.name || batchLabel)
                    setEditBatchCount(currentBatchExpected)
                    setEditBatchOpen(true)
                  },
                },
                {
                  key: 'clear', label: '清理本批本机数据', icon: <DeleteOutlined />, danger: true,
                  disabled: deskLocked || state.processing || !batch, onClick: clearRoom,
                },
              ] }}>
                <Button icon={<MoreOutlined />} disabled={deskLocked}>更多</Button>
              </Dropdown>
            </>}
            feedbackBanner={<>
              {captureIssue && <Alert type="warning" showIcon message="扫描中断" description={captureIssue}
                action={<Button size="small" type="link" onClick={() => setDeviceOpen(true)}>扫描设置</Button>} />}
              {!group.frozen && !deviceReady && <Alert type="warning" showIcon message={device ? '当前扫描插件不可用' : '未选择扫描仪'}
                action={<Button icon={<SettingOutlined />} size="small" type="link" onClick={() => setDeviceOpen(true)}>扫描设置</Button>} />}
              {batch?.error && <Alert type="warning" showIcon message={batch.error} />}
              {state.group_sync_error && <Alert type="warning" showIcon message={state.group_sync_error} />}
            </>}
            onOpenPaper={openPaperDrawer}
            onStartBatchOp={startBatchOperation}
            onStartNormalUpload={startNormalUpload}
            onCheckDuplicateOverwrite={async batchIds =>
              scannerCall<DuplicateOverwriteCheck>('checkDuplicateOverwrite', { group_id: group.id, scope_key: deskScope, batch_ids: batchIds })
            }
            onExecuteDuplicateOverwrite={async (batchIds, confirmInvalidateMarks, reason) => {
              await scannerCall('overwriteDuplicates', {
                group_id: group.id,
                scope_key: deskScope,
                batch_ids: batchIds,
                confirm_invalidate_marks: confirmInvalidateMarks,
                reason,
              })
              await reload()
            }}
            externalOverwriteRequest={overwriteRequest}
          />
        )}
      </Layout.Content>

      {state && (
        <>
          <ScanBatchDialog mode="create" open={newBatchOpen} name={newBatchName} count={newBatchCount}
            grades={statisticsGrades} gradeId={gradePolicy.gradeId} gradeRequired={gradePolicy.required} onGradeChange={setNewBatchGrade}
            busy={busy} onNameChange={setNewBatchName} onCountChange={setNewBatchCount}
            onCancel={() => setNewBatchOpen(false)} onSubmit={() => void createCountedBatch(newBatchName, newBatchCount)} />
          <ScanBatchDialog mode="edit" open={editBatchOpen} name={editBatchName} count={editBatchCount}
            busy={busy} onNameChange={setEditBatchName} onCountChange={setEditBatchCount}
            onCancel={() => setEditBatchOpen(false)} onSubmit={() => void saveBatchMeta()} />

          <Drawer title={<Space><CloudServerOutlined />切换服务器</Space>} open={connection} onClose={() => setConnection(false)} width="min(520px,96vw)">
            <ScanConnection
              embedded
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
                  setGroup('')
                  setBatch('')
                  setScopeKey('')
                  setDrawerPaperId('')
                })
              }}
              onConnect={values => {
                void action('connect', values, () => {
                  setConnection(false)
                  setInProject(false)
                  setGroup('')
                  setBatch('')
                  setScopeKey('')
                  setDrawerPaperId('')
                })
              }}
            />
          </Drawer>

          <Modal open={pendingRows!==null} title="待办批次" footer={null} onCancel={()=>setPendingRows(null)}>
            {pendingRows?.length === 0 && <p>本机答卷均已处理。</p>}
            {pendingRows?.map(row=><div className="scan-pending-row" key={row.server_url + row.batch_id}>
              <div><strong>{row.label || '扫描批次'}</strong><div>{row.server_url && row.server_url!==state?.server_url ? new URL(row.server_url).host+' · ' : ''}
                待上传 {row.pending || 0} 面 · 需核对 {row.blocked || 0} 面 · 已上传待入库 {row.unconfirmed ?? row.uploaded ?? 0} 面</div></div>
              <Button size="small" disabled={working} onClick={()=>void openPending(row)}>进入批次</Button>
            </div>)}
          </Modal>
          {drawerPaper && group && sessionOpen && inProject && (batchId || scopeKey) && (
            <ScanPaperDrawer
              reviewApi={pack?.recognition_review === true}
              scopeKey={deskScope}
              paper={drawerPaper}
              rosterByNumber={rosterByNumber}
              papers={drawerPapers}
              group={group}
              anonymous={anonymous}
              attendance={attendance}
              online={online}
              legacy={!hostCaps.onlineWorkflow}
              excludeFaceOnly={!hostCaps.paperBatchActions && drawerPaper.duplex &&
                state.batches?.find((row: Row) => row.id === drawerPaper.batch_id)?.capture_mode === 'separate'}
              onExclude={excludeReviewedPaper}
              onOverwrite={hostCaps.duplicateOverwrite ? paper => {
                setDrawerPaperId('')
                setOverwriteRequest({ batchIds: [paper.batch_id], seq: Date.now() })
              } : undefined}
              locked={locked || !!state.processing || !!state.batch_job?.running || !!group.frozen || recoveryOnly || revoked}
              action={action}
              onSelect={setDrawerPaperId}
              onClose={() => setDrawerPaperId('')}
            />
          )}

          <Modal
            title="客户端版本与更新"
            open={updateOpen}
            onCancel={() => setUpdateOpen(false)}
            footer={[
              ...(sessionOpen && state?.server_url
                ? [
                    <Button
                      key="portal" icon={<CloudDownloadOutlined />}
                      type={updateInfo.kind === 'update_available' ? 'primary' : 'default'}
                      disabled={locked}
                      onClick={() => {
                        setUpdateOpen(false)
                        void openDownloadPortal()
                      }}
                    >
                      下载最新版安装包
                    </Button>,
                  ]
                : []),
              ...(updateInfo.supported
                ? [
                    <Button
                      key="check" icon={<ReloadOutlined />}
                      type="primary"
                      loading={updateRequesting || updateInfo.checking}
                      disabled={!sessionOpen || !state?.online}
                      onClick={() => void checkClientUpdate(true)}
                    >
                      检查更新
                    </Button>,
                  ]
                : []),
              <Button key="close" icon={<CheckOutlined />} onClick={() => setUpdateOpen(false)}>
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
    </Layout>
  )
}

if (hasScannerHost) {
  document.documentElement.classList.add('omp-scanner')
  createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <ConfigProvider locale={zhCN} theme={uiTheme}>
        <App>
          <Scanner />
        </App>
      </ConfigProvider>
    </React.StrictMode>,
  )
} else {
  window.location.replace('/#/scanner')
}
