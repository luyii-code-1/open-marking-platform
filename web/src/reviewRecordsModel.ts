export type ReviewRound = 1 | 2 | 3

export type ReviewRecordOption = {
  id: string
  label: string
}

export type ReviewRecordItem = {
  scoring_mode?: string | null
  id: string
  submission_id: string
  candidate_number: string
  question_id: string
  question_label: string
  reviewer_id: string
  reviewer_name: string
  round: ReviewRound | null
  status: string
  score: number | null
  final_score: number | null
  pending_round?: ReviewRound | null
  manual_final?: boolean
  can_manage_answer?: boolean
  answer_slice_id?: string | null
  answer_image_url?: string | null
  score_revision: number
  points: number
  step: number
  queued: boolean
  can_edit: boolean
  can_regrade: boolean
}

export type ReviewRecordsResponse = {
  items: ReviewRecordItem[]
  total: number
  frozen: boolean
  questions: ReviewRecordOption[]
  reviewers: ReviewRecordOption[]
}

export type ReviewRecordHistoryAction = 'score' | 'change' | 'restore' | 'regrade'

export type ReviewRecordHistoryItem = {
  id: string
  action: ReviewRecordHistoryAction
  score: number | null
  previous_score: number | null
  final_score: number | null
  actor_id: string
  actor_name: string
  reason: string
  created: string | number
  can_restore: boolean
}

export type ReviewResetAction = 'reset_round' | 'reset_answer'
export type ReviewRecordOperationAction = 'regrade' | 'change' | 'restore' | 'force' | ReviewResetAction

export type ReviewRecordOperationItemInput = {
  task_id: string
  score?: number
  history_id?: string
  answer_slice_id?: string | null
}

export type ReviewRecordPreviewItem = {
  task_id: string
  score_before: number | null
  score_after: number | null
  final_before: number | null
  final_after: number | null
  invalidated_scores?: number
  invalidated_tasks?: number
}

export type ReviewRecordPreviewResponse = {
  operation_id: string
  preview_token: string
  items: ReviewRecordPreviewItem[]
}

export type ReviewRecordApplyResponse = {
  operation_id: string
  action: ReviewRecordOperationAction
  affected: number
}

export type ReviewRecordsFilters = {
  question_id: string
  reviewer_id: string
  round: string
  q: string
}

export const MAX_REVIEW_RECORDS_PAGE_SIZE = 100
export const MAX_REVIEW_RECORDS_BATCH = 200

export const EMPTY_REVIEW_RECORD_FILTERS: ReviewRecordsFilters = {
  question_id: '',
  reviewer_id: '',
  round: '',
  q: '',
}

export type PoolViewMode = 'allocation' | 'records'

export type PoolRouteState = {
  view: PoolViewMode
  filters: ReviewRecordsFilters
  page: number
  limit: number
  taskId: string
}

export function clampReviewRecordsLimit(limit: number): number {
  if (!Number.isFinite(limit) || limit < 1) return 50
  return Math.min(MAX_REVIEW_RECORDS_PAGE_SIZE, Math.floor(limit))
}

export function parsePoolRouteState(hash: string, systemAdmin: boolean): PoolRouteState {
  const query = hash.split('?', 2)[1] || ''
  const params = new URLSearchParams(query)
  const view: PoolViewMode = systemAdmin && params.get('view') === 'records' ? 'records' : 'allocation'
  const rawRound = params.get('round') || ''
  const round = rawRound === '1' || rawRound === '2' || rawRound === '3' ? rawRound : ''
  const rawPage = Number(params.get('page') || '1')
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1
  const rawLimit = Number(params.get('limit') || '50')
  const limit = clampReviewRecordsLimit(rawLimit)
  return {
    view,
    filters: {
      question_id: params.get('question_id') || '',
      reviewer_id: params.get('reviewer_id') || '',
      round,
      q: params.get('q') || '',
    },
    page,
    limit,
    taskId: systemAdmin ? params.get('task_id') || '' : '',
  }
}

export function buildPoolRouteHash(
  currentHash: string,
  state: Partial<PoolRouteState> & { view: PoolViewMode },
  systemAdmin: boolean,
): string {
  const basePath = (currentHash || '#/exams').split('?', 2)[0] || '#/exams'
  if (!systemAdmin || state.view !== 'records') return basePath
  const params = new URLSearchParams()
  params.set('view', 'records')
  const filters = state.filters ?? EMPTY_REVIEW_RECORD_FILTERS
  if (filters.question_id) params.set('question_id', filters.question_id)
  if (filters.reviewer_id) params.set('reviewer_id', filters.reviewer_id)
  if (filters.round) params.set('round', filters.round)
  if (filters.q.trim()) params.set('q', filters.q.trim())
  if (state.page && state.page > 1) params.set('page', String(state.page))
  const limit = state.limit ? clampReviewRecordsLimit(state.limit) : 50
  if (limit !== 50) params.set('limit', String(limit))
  if (state.taskId) params.set('task_id', state.taskId)
  return `${basePath}?${params.toString()}`
}

export function buildReviewRecordsQuery(
  filters: ReviewRecordsFilters,
  page: number,
  limit: number,
): string {
  const params = new URLSearchParams({
    page: String(Math.max(1, Math.floor(page))),
    limit: String(clampReviewRecordsLimit(limit)),
  })
  if (filters.question_id) params.set('question_id', filters.question_id)
  if (filters.reviewer_id) params.set('reviewer_id', filters.reviewer_id)
  if (filters.round) params.set('round', filters.round)
  if (filters.q.trim()) params.set('q', filters.q.trim())
  return params.toString()
}

export function auditTaskPath(taskId: string): string {
  return `#/settings/audit?${new URLSearchParams({ object_id: taskId }).toString()}`
}

export function validateRecordTargetScore(
  value: number | null | undefined,
  points: number,
  step: number,
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return '请填写目标分'
  }
  if (value < 0 || value > points) {
    return `分值需在 0 至 ${points} 之间`
  }
  const valueCents = Math.round(value * 100)
  if (Math.abs(value * 100 - valueCents) > 1e-6) {
    return '最多支持两位小数'
  }
  const effectiveStep = Number.isFinite(step) && step > 0 ? step : 0.5
  const stepCents = Math.round(effectiveStep * 100)
  if (stepCents > 0 && valueCents % stepCents !== 0) {
    return `分值需为步长 ${effectiveStep} 的整数倍`
  }
  return ''
}

export function formatRecordScore(value: number | null | undefined, emptyText = '—'): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return emptyText
  return String(value)
}

export function formatRecordResult(score: number | null | undefined, pendingRound?: ReviewRound | null): string {
  return formatRecordScore(score, pendingRound ? `待${roundLabel(pendingRound).label}` : '未结分')
}

export function formatRecordTimestamp(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—'
  if (typeof value === 'number') {
    const ms = value > 1e12 ? value : value * 1000
    return Number.isFinite(ms) ? new Date(ms).toLocaleString() : '—'
  }
  const raw = String(value).trim()
  if (!raw) return '—'
  if (/^\d+(\.\d+)?$/.test(raw)) {
    const num = Number(raw)
    const ms = num > 1e12 ? num : num * 1000
    return Number.isFinite(ms) ? new Date(ms).toLocaleString() : raw
  }
  const normalized = raw.includes('T') || raw.endsWith('Z') ? raw : raw.replace(' ', 'T') + 'Z'
  const parsed = new Date(normalized)
  return Number.isNaN(parsed.getTime()) ? raw : parsed.toLocaleString()
}

export function roundLabel(round: ReviewRound | null | undefined): { label: string; color?: string } {
  if (round === 1) return { label: '初评', color: 'blue' }
  if (round === 2) return { label: '二评', color: 'cyan' }
  if (round === 3) return { label: '仲裁', color: 'orange' }
  return { label: '未定轮次' }
}

export function historyActionMeta(action: ReviewRecordHistoryAction | string): { label: string; color?: string } {
  if (action === 'score') return { label: '初评评分', color: 'blue' }
  if (action === 'change') return { label: '改分', color: 'purple' }
  if (action === 'restore') return { label: '回溯恢复', color: 'cyan' }
  if (action === 'regrade') return { label: '回评', color: 'orange' }
  return { label: action || '变更' }
}

export function recordStatusMeta(status: string): { label: string; color?: string } {
  if (status === 'completed' || status === 'scored') return { label: '已评分', color: 'green' }
  if (status === 'claimed') return { label: '评阅中', color: 'processing' }
  if (status === 'skipped') return { label: '已跳过' }
  if (status === 'invalidated') return { label: '已作废', color: 'red' }
  if (status === 'ready') return { label: '待评阅' }
  return { label: status || '—' }
}
