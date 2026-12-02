export type DeskFace = {
  id: string
  batch_id: string
  sheet_number?: number
  side: string
  sequence: number
  status: string
  server_status?: string
  error?: string
  candidate?: string
  absent?: boolean | null
  excluded?: boolean
  exclusion_reason?: string
  linked_submission_id?: string
  synced?: boolean
  local_file_available?: boolean
  recognized?: boolean
  local_cut_available?: boolean
  roster_matched?: boolean
  in_roster?: boolean
  ambiguous_number?: boolean
  student_name?: string
  created_at?: string
  batch_status?: string
  batch_error?: string
  roster_mode?: string
  editable?: boolean
}

export type DeskPaper = {
  id: string
  batch_id: string
  number: number
  duplex: boolean
  stage_group: 'blocked' | 'pending' | 'uploaded' | 'excluded'
  stage_label: string
  stage_color: 'orange' | 'blue' | 'green' | 'default'
  issue_detail: string
  action_hint: string
  conflict: boolean
  conflict_reason: string
  source: 'server' | 'local' | 'mixed' | string
  created_at: string
  front?: DeskFace | null
  back?: DeskFace | null
}

export type DeskFilterTab = 'todo' | 'upload' | 'blocked' | 'uploaded' | 'excluded' | 'all'

export type BatchOperationKind = 'retry' | 'sendForReview' | 'exclude'

export type NormalUploadSkippedItem = {
  paper_key: string
  batch_id: string
  sheet_number: number
  reason: string
}

export type NormalUploadSummary = {
  scope_key: string
  group_frozen: boolean
  uploadable_sheets: number
  uploadable_batches: number
  uploadable_batch_ids?: string[]
  remaining_pending_sheets: number
  confirmed_sheets: number
  skipped: NormalUploadSkippedItem[]
}

export type BatchPreflightItem = {
  paperKey: string
  batchId: string
  sheetNumber: number
  captureIds: string[]
  eligible: boolean
  skipReason: string
}

export type BatchPreflightSummary = {
  operation: BatchOperationKind
  eligibleItems: BatchPreflightItem[]
  skippedItems: BatchPreflightItem[]
  eligibleFaces: number
}

export type HostCapabilityStatus = {
  onlineWorkflow: boolean
  paperBatchActions: boolean
  serverAuthoritative: boolean
  normalUpload: boolean
  needsUpgradeBanner: boolean
  upgradeMessage: string
}

export type ScannerGrade = { id: string; name: string }

export function scannerStatisticalUnits<T extends { id: string; statistics_mode?: boolean; template?: { statistics_sheet?: boolean } }>(groups: T[], projectStatistics: boolean): T[] {
  const units = groups.filter(group => projectStatistics || group.statistics_mode === true || group.template?.statistics_sheet === true)
  return [...new Map(units.map(group => [group.id, group])).values()]
}

export function scannerGroupGrades(group?: { id?: string; grade_ids?: string[]; grade_id?: string; grade_name?: string; grades?: ScannerGrade[] }): ScannerGrade[] {
  const ids = Array.isArray(group?.grade_ids) && group.grade_ids.length ? group.grade_ids : group?.grade_id ? [group.grade_id] : []
  return [...new Set(ids)].map(id => ({
    id, name: group?.grades?.find(grade => grade.id === id)?.name || (group?.grade_id === id && group.grade_name) || '年级',
  }))
}

export function scannerBatchGradePolicy(grades: ScannerGrade[], capabilities?: Record<string, unknown>, selectedId = '') {
  const gradeId = grades.length === 1 ? grades[0].id : grades.some(grade => grade.id === selectedId) ? selectedId : ''
  const optional = capabilities?.statistics_unit_pool === true
  const upgradeRequired = grades.length > 0 && !optional && capabilities?.statistics_grade_scope !== true
  const required = grades.length > 0 && !optional && !upgradeRequired
  return { gradeId, required, upgradeRequired, canCreate: !upgradeRequired && (!required || !!gradeId) }
}

export function scannerBatchGradeName(batch: { id?: string; statistics_grade_id?: string; statistics_grade_name?: string }, grades: ScannerGrade[]) {
  if (!batch.statistics_grade_id) return '单位合计'
  return batch.statistics_grade_name || grades.find(grade => grade.id === batch.statistics_grade_id)?.name || '历史年级'
}

export function scannerBatchScope(batch: { id: string; local_group_id?: string; statistics_grade_id?: string }): string {
  if (!batch.local_group_id) return `batch:${batch.id}`
  const gradeSuffix = batch.statistics_grade_id ? `:grade:${batch.statistics_grade_id}` : ''
  return `group:${batch.local_group_id}${gradeSuffix}`
}

export function describeHostCapabilities(state: Record<string, any> | null | undefined): HostCapabilityStatus {
  if (!state) {
    return {
      onlineWorkflow: true,
      paperBatchActions: true,
      serverAuthoritative: true,
      normalUpload: true,
      needsUpgradeBanner: false,
      upgradeMessage: '',
    }
  }
  const caps = state.capabilities && typeof state.capabilities === 'object' ? state.capabilities : {}
  const onlineWorkflow = caps.online_workflow === true
  const paperBatchActions = caps.paper_batch_actions === true
  const serverAuthoritative = caps.server_authoritative === true
  const normalUpload = caps.normal_upload === true
  const needsUpgradeBanner = !(onlineWorkflow && paperBatchActions && serverAuthoritative && normalUpload)
  return {
    onlineWorkflow,
    paperBatchActions,
    serverAuthoritative,
    normalUpload,
    needsUpgradeBanner,
    upgradeMessage: needsUpgradeBanner
      ? '当前本机扫描客户端版本较旧，部分在线核对、正常卷先传与整张纸批量操作需更新安装包；现有扫码与上传可继续使用。'
      : '',
  }
}

export function paperFaces(paper: DeskPaper): DeskFace[] {
  return [paper.front, paper.back].filter((f): f is DeskFace => !!f)
}

export function summarizeDeskTabs(papers: DeskPaper[]): Record<DeskFilterTab, number> {
  const counts: Record<DeskFilterTab, number> = {
    todo: 0,
    upload: 0,
    blocked: 0,
    uploaded: 0,
    excluded: 0,
    all: papers.length,
  }
  for (const paper of papers) {
    if (paper.stage_group === 'blocked') {
      counts.blocked++
      counts.todo++
    } else if (paper.stage_group === 'pending') {
      counts.upload++
      counts.todo++
    } else if (paper.stage_group === 'uploaded') {
      counts.uploaded++
    } else if (paper.stage_group === 'excluded') {
      counts.excluded++
    }
  }
  return counts
}

export function filterDeskPapers(
  papers: DeskPaper[],
  options: { tab: DeskFilterTab; query: string },
) {
  const counts = summarizeDeskTabs(papers)
  const term = options.query.trim().toLocaleLowerCase()

  const byTab = papers.filter(paper => {
    switch (options.tab) {
      case 'todo':
        return paper.stage_group === 'blocked' || paper.stage_group === 'pending'
      case 'upload':
        return paper.stage_group === 'pending'
      case 'blocked':
        return paper.stage_group === 'blocked'
      case 'uploaded':
        return paper.stage_group === 'uploaded'
      case 'excluded':
        return paper.stage_group === 'excluded'
      case 'all':
      default:
        return true
    }
  })

  const filtered = term
    ? byTab.filter(paper => {
        const faces = paperFaces(paper)
        const haystack = [
          `第${paper.number}张`,
          paper.number,
          paper.stage_label,
          paper.issue_detail,
          paper.action_hint,
          paper.conflict_reason,
          ...faces.flatMap(f => [
            f.candidate,
            f.student_name,
            f.error,
            f.batch_error,
            f.exclusion_reason,
            f.side === 'front' ? '正面' : '背面',
          ]),
        ]
        return haystack.some(v => String(v ?? '').toLocaleLowerCase().includes(term))
      })
    : byTab

  return { counts, filtered: filtered.sort((a, b) => a.number - b.number) }
}

export function isAtQueueEnd(scrollTop: number, clientHeight: number, scrollHeight: number): boolean {
  return scrollHeight - clientHeight - scrollTop <= 12
}

export function preflightBatchOperation(
  selectedPapers: DeskPaper[],
  operation: BatchOperationKind,
  context: {
    online: boolean
    groupFrozen: boolean
    capturing: boolean
    syncing: boolean
  },
): BatchPreflightSummary {
  const eligibleItems: BatchPreflightItem[] = []
  const skippedItems: BatchPreflightItem[] = []
  let eligibleFaces = 0

  for (const paper of selectedPapers) {
    const faces = paperFaces(paper)
    const captureIds = faces.map(f => f.id)
    let skipReason = ''

    if (context.capturing) {
      skipReason = '正在采集扫描，请先停止扫描'
    } else if (context.syncing) {
      skipReason = '正在上传同步，请稍后操作'
    } else if (captureIds.length === 0) {
      skipReason = '缺少捕获页面标识'
    } else if (paper.stage_group === 'excluded') {
      skipReason = '该纸张已处于排除状态'
    } else if (paper.stage_group === 'uploaded') {
      skipReason = '已在服务器确认入库，不能在扫描台修改'
    } else if (context.groupFrozen) {
      skipReason = '本题卡成绩已发布锁定'
    } else if (operation === 'retry') {
      if (paper.conflict) {
        skipReason = paper.conflict_reason || '版式或批次状态冲突'
      } else if (!faces.some(f => f.local_file_available)) {
        skipReason = '本机无该纸张原图记录'
      } else if (faces.some(f => f.synced)) {
        skipReason = '已上传服务器页面不可在本地重识读'
      } else if (faces.some(f => f.batch_error?.startsWith('原图已送交') || f.batch_error?.startsWith('同步被服务器拒绝'))) {
        skipReason = '请通过核查状态刷新或考号更正处理'
      }
    } else if (operation === 'sendForReview') {
      if (!context.online) {
        skipReason = '当前离线，需要连接服务器送交人工核查'
      } else if (paper.conflict) {
        skipReason = paper.conflict_reason || '版式或批次状态冲突'
      } else if (paper.stage_group !== 'blocked') {
        skipReason = '仅异常或待核查纸张需要送人工核查'
      } else if (!faces.some(f => f.local_file_available && !f.synced)) {
        skipReason = '异常原图已上传或本机无待上传原图'
      }
    } else if (operation === 'exclude') {
      if (!faces.some(f => f.local_file_available) && !faces.some(f => f.synced)) {
        skipReason = '无可用页面记录'
      } else if (faces.some(f => f.synced) && !context.online) {
        skipReason = '已同步页面需要联网排除以同步服务器审计'
      }
    }

    const item: BatchPreflightItem = {
      paperKey: paper.id,
      batchId: paper.batch_id,
      sheetNumber: paper.number,
      captureIds,
      eligible: !skipReason,
      skipReason,
    }
    if (item.eligible) {
      eligibleItems.push(item)
      eligibleFaces += captureIds.length
    } else {
      skippedItems.push(item)
    }
  }

  return { operation, eligibleItems, skippedItems, eligibleFaces }
}
