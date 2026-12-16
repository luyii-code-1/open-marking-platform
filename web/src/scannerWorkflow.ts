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
  superseded?: boolean
  exclusion_reason?: string
  linked_submission_id?: string
  admitted?: boolean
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
  review_editable?: boolean
  cloud_review_pending?: boolean
  pending_marks?: { questions: string[]; absent: boolean } | null
  selections?: Record<string, string[]> | null
}

export type ScanQuestion = { id: string; number: number; type: string; options?: number; regions: { page: number }[] }
export type MarkFilter = 'all' | 'overmarked' | 'duplicate'

export function dueNormalUploads(attempts: Map<string,{count:number; next:number}>, ids: string[], now: number) {
  const pending = new Set(ids)
  for (const id of attempts.keys()) if (!pending.has(id)) attempts.delete(id)
  const ready = [...pending].filter(id => now >= (attempts.get(id)?.next ?? 0))
  for (const id of ready) {
    const count = Math.min(5,(attempts.get(id)?.count ?? 0) + 1)
    attempts.set(id,{count,next:now + Math.min(30000,1500 * 2 ** count)})
  }
  return ready
}

export function faceQuestions(face: DeskFace, questions: ScanQuestion[]) {
  const page = face.side === 'back' ? 2 : 1
  return questions.filter(q => q.type !== 'subjective' && q.regions?.some(r => r.page === page))
}

export type DeskPaper = {
  id: string
  batch_id: string
  number: number
  duplex: boolean
  stage_group: 'blocked' | 'preparing' | 'pending' | 'received' | 'uploaded' | 'excluded'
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
  duplicate_candidate?: boolean
  duplicate_kind?: string
  duplicate_default_action?: 'skip' | 'overwrite' | ''
  duplicate_scored?: boolean
  can_overwrite?: boolean
  can_delete?: boolean
}

export type DuplicateOverwriteCheckItem = {
  batch_id: string
  candidate_number: string
  student_name: string
  server_status: 'same_group' | 'other_group' | 'none' | string
  has_marks: boolean
  mark_count: number
  other_group_name: string
  local_duplicate_count: number
  can_overwrite: boolean
}

export type DuplicateOverwriteCheck = {
  group_id: string
  frozen: boolean
  online: boolean
  has_scored: boolean
  has_other_group_conflict: boolean
  local_exclude_count: number
  items: DuplicateOverwriteCheckItem[]
}

export type DeskFilterTab = 'todo' | 'upload' | 'preparing' | 'received' | 'blocked' | 'uploaded' | 'excluded' | 'all'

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
  upload_pages?: number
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
  duplicateOverwrite?: boolean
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

export function poolScopeKey(groupId: string): string {
  return `pool:${groupId}`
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
  const duplicateOverwrite = caps.duplicate_overwrite === true
  const needsUpgradeBanner = !(onlineWorkflow && paperBatchActions && serverAuthoritative && normalUpload)
  return {
    onlineWorkflow,
    paperBatchActions,
    serverAuthoritative,
    normalUpload,
    duplicateOverwrite,
    needsUpgradeBanner,
    upgradeMessage: needsUpgradeBanner
      ? '当前本机扫描客户端版本较旧，部分在线核对、正常卷先传与整张纸批量操作需更新安装包；现有扫码与上传可继续使用。'
      : '',
  }
}

export function paperFaces(paper: DeskPaper): DeskFace[] {
  return [paper.front, paper.back].filter((f): f is DeskFace => !!f)
}

export function isPaperCompleteForUpload(paper: DeskPaper): boolean {
  const frontActive = !!paper.front && !paper.front.excluded && paper.front.status !== 'excluded'
  if (!paper.duplex) return frontActive
  const backActive = !!paper.back && !paper.back.excluded && paper.back.status !== 'excluded'
  return frontActive && backActive
}

// Older desktop hosts expose the local acknowledgement and the server snapshot separately.
export function normalizePaperProgress(paper: DeskPaper, localBatchStatus?: string): DeskPaper {
  const normalizeFace = (face?: DeskFace | null) => {
    if (!face) return face
    const synced = !!(face.synced || face.status === 'uploaded' || face.linked_submission_id || face.admitted)
    const admitted = face.admitted ?? (!!face.linked_submission_id || (synced && (face.batch_status === 'paired' || localBatchStatus === 'paired')))
    return { ...face, synced, admitted, editable: face.editable && !synced, review_editable: face.review_editable }
  }
  const row = { ...paper, front: normalizeFace(paper.front), back: normalizeFace(paper.back) }
  const faces = paperFaces(row).filter(f => !f.excluded && f.status !== 'excluded')
  if (!faces.length || paper.stage_group === 'excluded') return row
  if (paper.stage_group === 'uploaded' || (!paper.conflict && faces.every(f => f.admitted))) {
    return { ...row, stage_group: 'uploaded', stage_label: '已入库', stage_color: 'green', issue_detail: '', action_hint: '可在后台查看结果' }
  }
  if (paper.stage_group !== 'pending') return row
  if (!row.front || (row.duplex && (!row.back || faces.length < 2))) return { ...row, stage_group: 'preparing' }
  if (faces.every(f => f.synced)) {
    const processing = faces.some(f => f.server_status === 'received')
    return { ...row, stage_group: 'received', stage_label: processing ? '已上传 · 云端识读中' : '已上传 · 待入库',
      action_hint: processing ? '等待云端完成识读' : '云端已收到全部扫描面' }
  }
  if (faces.some(f => f.recognized === false)) return { ...row, stage_group: 'preparing' }
  if (faces.some(f => f.synced)) return { ...row, stage_label: '部分已上传', action_hint: '继续上传剩余面' }
  return row
}

export function normalSubmitLabel(count: number, uploadPages?: number) {
  if (uploadPages === 0) return `确认入库（${count} 张）`
  if (uploadPages === undefined) return `提交正常题卡（${count} 张）`
  return `上传并入库（${count} 张）`
}

function paperTab(paper: DeskPaper) {
  return paper.stage_group === 'pending' ? 'upload' : paper.stage_group
}

export function summarizeDeskTabs(papers: DeskPaper[]): Record<DeskFilterTab, number> {
  const counts: Record<DeskFilterTab, number> = {
    todo: 0,
    upload: 0,
    received: 0,
    preparing: 0,
    blocked: 0,
    uploaded: 0,
    excluded: 0,
    all: papers.length,
  }
  for (const paper of papers) {
    const tab = paperTab(paper)
    counts[tab]++
    if (tab !== 'uploaded' && tab !== 'excluded') counts.todo++
  }
  return counts
}

export function filterDeskPapers(
  papers: DeskPaper[],
  options: { tab: DeskFilterTab; query: string; mark?: MarkFilter; questions?: ScanQuestion[] },
) {
  const counts = summarizeDeskTabs(papers)
  const term = options.query.trim().toLocaleLowerCase()

  const byTab = papers.filter(paper => {
    switch (options.tab) {
      case 'todo': return paper.stage_group !== 'uploaded' && paper.stage_group !== 'excluded'
      case 'all': return true
      default: return paperTab(paper) === options.tab
    }
  })

  const terms = term.split(/\s+/).filter(Boolean)
  const questions = options.questions ?? []
  const filtered = byTab.filter(paper => {
        if (options.mark === 'duplicate' && !paper.duplicate_candidate) return false
        if (!terms.length && options.mark !== 'overmarked') return true
        const faces = paperFaces(paper)
        const marks = faces.flatMap(face => faceQuestions(face, questions).map(q => {
          const selected = face.selections?.[q.id]
          return { q, selected, over: q.type === 'single' && new Set(selected).size > 1 }
        }))
        if (options.mark === 'overmarked' && !marks.some(m => m.over)) return false
        if (!terms.length) return true
        const haystack = [
          paper.id, paper.batch_id, paper.source, paper.stage_group, paper.created_at,
          paper.duplicate_candidate ? '同科重复考号' : '', marks.some(m => m.over) ? '单选多涂' : '',
          `第${paper.number}张`,
          paper.number,
          paper.stage_label,
          paper.issue_detail,
          paper.action_hint,
          paper.conflict_reason,
          ...faces.flatMap(f => [
            f.id, f.batch_id, f.sequence, f.sheet_number, f.status, f.side, f.server_status, f.batch_status, f.linked_submission_id, f.created_at, f.roster_mode,
            f.in_roster ? '应考名单' : '', f.ambiguous_number ? '考号歧义' : '', f.excluded ? '已排除' : '',
            f.recognized ? '已识读' : '待识读', f.review_editable ? '可核对' : '', f.local_file_available ? '本机有原图' : '',
            f.absent == null ? '缺考标记未知' : f.absent ? '缺考' : '未标缺考',
            f.cloud_review_pending ? '云端待处理' : '', f.synced ? '已上传' : '本地',
            ...Object.entries(f.selections ?? {}).map(([id, choices]) => id + ' ' + choices.join('')),
            f.candidate,
            f.student_name,
            f.error,
            f.batch_error,
            f.exclusion_reason,
            f.side === 'front' ? '正面' : '背面',
          ]),
          ...marks.flatMap(({ q, selected }) => {
            const answer = selected == null ? '未识读' : selected.join('') || '空白'
            return [q.id, '第' + q.number + '题 ' + answer, q.number + ':' + answer, q.type === 'single' ? '单选' : '多选']
          }),
        ]
        const searchable = haystack.join(' ').toLocaleLowerCase()
        return terms.every(word => {
          if (word === '缺考' || word === '缺考:是') return paper.front?.absent === true
          if (word === '未标缺考' || word === '缺考:否') return paper.front?.absent === false
          if (word.startsWith('考号:') || word.startsWith('考号：')) return paper.front?.candidate === word.slice(3)
          const mark = /^(?:第)?(\d+)(?:题)?[:：]([a-z]+|空白|未识读)$/.exec(word)
          if (mark) return marks.some(({q,selected}) => String(q.number) === mark[1] &&
            (selected == null ? '未识读' : selected.join('').toLowerCase() || '空白') === mark[2])
          return searchable.includes(word)
        })
      })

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
      skipReason = '该扫描记录已删除'
    } else if (context.groupFrozen) {
      skipReason = '本题卡成绩已发布锁定'
    } else if (operation === 'exclude') {
      if (paper.duplicate_scored || paper.can_delete === false) {
        skipReason = '该答卷已有教师主观题评分，不可删除'
      } else if ((paper.stage_group === 'uploaded' || faces.some(f => f.admitted) || faces.some(f => f.synced)) && !context.online) {
        skipReason = '当前已离线，删除云端记录需要在线连接服务器'
      } else if (!faces.some(f => f.local_file_available) && !faces.some(f => f.synced)) {
        skipReason = '无可用页面记录'
      }
    } else if (paper.stage_group === 'uploaded' || faces.some(f => f.admitted)) {
      skipReason = '已入库答卷无需执行此操作'
    } else if (operation === 'retry') {
      if (paper.conflict) {
        skipReason = paper.conflict_reason || '版式或记录状态冲突'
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
        skipReason = paper.conflict_reason || '版式或记录状态冲突'
      } else if (!isPaperCompleteForUpload(paper)) {
        skipReason = '题卡页面不完整（缺正面或背面），不允许上传云端，请删除后重扫'
      } else if (paper.stage_group !== 'blocked') {
        skipReason = '仅异常或待核查纸张需要送人工核查'
      } else if (!faces.some(f => f.local_file_available && !f.synced)) {
        skipReason = '异常原图已上传或本机无待上传原图'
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
