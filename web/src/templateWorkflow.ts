import type { Template } from './api'

export type VersionStatusKind = 'published' | 'superseded' | 'draft'

export type VersionStatusMeta = {
  kind: VersionStatusKind
  label: string
  color: string
  readOnly: boolean
}

export function versionStatusMeta(template: Pick<Template, 'id' | 'status' | 'revision'>, officialId?: string): VersionStatusMeta {
  if (template.status === 'published') {
    return {
      kind: 'published',
      label: template.id === officialId ? '当前发布版' : '已发布',
      color: 'green',
      readOnly: true,
    }
  }
  if (template.status === 'superseded') {
    return {
      kind: 'superseded',
      label: template.revision ? `历史版本 r${template.revision}` : '历史版本',
      color: 'default',
      readOnly: true,
    }
  }
  return {
    kind: 'draft',
    label: '草稿',
    color: 'blue',
    readOnly: false,
  }
}

export type VersionListStatus = 'all' | VersionStatusKind

export function versionTitle(template: Pick<Template, 'name'>) {
  return template.name?.trim() || '未命名题卡'
}

export function templateVersionRows(versions: Template[], officialId: string | undefined, status: VersionListStatus, keyword: string) {
  const normalizeSearch = (text: string) => text.normalize('NFKC').toLowerCase()
  const terms = normalizeSearch(keyword).trim().split(/\s+/).filter(Boolean)
  const official = versions.find(version => version.id === officialId && version.status === 'published')
  const recentDraft = versions.find(version => versionStatusMeta(version).kind === 'draft')
  const featured = [official, recentDraft].filter((version): version is Template => !!version)
  const ordered = [...featured, ...versions.filter(version => !featured.includes(version))]
  const rows = ordered.filter(version => {
    if (status !== 'all' && versionStatusMeta(version).kind !== status) return false
    const searchText = normalizeSearch([versionTitle(version), version.subtitle].filter(Boolean).join(' '))
    return terms.every(term => searchText.includes(term))
  })
  return { rows, recentDraftId: recentDraft?.id }
}

export function formatVersionOption(template: Template, officialId?: string): string {
  const status = versionStatusMeta(template, officialId)
  const mode = template.external_sheet ? '兼容' : '系统'
  const title = versionTitle(template)
  return `${title} · ${status.label} · ${mode} · ${template.questions.length}题`
}

export type WorkbenchBanner = {
  type: 'info' | 'warning'
  message: string
  canCopyDraft: boolean
  switchDraft?: Template
  switchOfficial?: Template
}

export function workbenchBanner(params: {
  value: Template
  saved: Template[]
  officialId?: string
  templateLocked: boolean
  groupFrozen: boolean
}): WorkbenchBanner | null {
  const { value, saved, officialId, templateLocked, groupFrozen } = params
  const status = versionStatusMeta(value, officialId)
  const latestDraft = saved.find(t => t.status === 'draft' && t.id !== value.id)
  const officialTemplate = officialId ? saved.find(t => t.id === officialId && t.status === 'published') : undefined

  if (groupFrozen) {
    return {
      type: 'warning',
      message: status.kind === 'published'
        ? '本题卡成绩已发布，版式已锁定（只读）；如需调整客观题答案及评分，请前往「答案设置」页面操作。'
        : '本题卡成绩已发布，版式已锁定（只读）。如需调整客观题答案与评分，请前往「答案设置」页面；如需修改版式，请先在工作台发起成绩复核。',
      canCopyDraft: false,
      switchOfficial: status.kind === 'published' ? undefined : officialTemplate,
    }
  }
  if (status.kind === 'published' && templateLocked) {
    return {
      type: 'info',
      message: '当前发布版已接收扫描数据并锁定版式（不可替换）；仍可导出空白打印稿，或前往「答案设置」录入客观题答案与调整评分。',
      canCopyDraft: false,
    }
  }
  if (status.kind === 'published') {
    return {
      type: 'info',
      message: latestDraft
        ? '当前正在查看发布版（只读）。可直接导出或前往「答案设置」管理答案；如需修改版式，可切换到未发布草稿或复制为新草稿。'
        : '当前正在查看发布版（只读）。可直接导出或前往「答案设置」管理答案；如需修改版式，请先「复制为新草稿」。',
      canCopyDraft: true,
      switchDraft: latestDraft,
    }
  }
  if (status.kind === 'superseded') {
    return {
      type: 'info',
      message: templateLocked
        ? '当前正在查看历史版本快照（只读）。正式版已锁定，不可发布新草稿。'
        : '当前正在查看历史版本快照（只读）。如需基于此版继续修改，可「复制为新草稿」。',
      canCopyDraft: !templateLocked,
      switchDraft: !templateLocked ? latestDraft : undefined,
      switchOfficial: officialTemplate,
    }
  }
  if (templateLocked) {
    return {
      type: 'warning',
      message: '本题卡组已有扫描数据，当前发布版已锁定，此草稿无法发布替换；如需设置客观题答案或调整评分，请前往「答案设置」。',
      canCopyDraft: false,
      switchOfficial: officialTemplate,
    }
  }
  return null
}

export function canExportTemplatePdf(template: Pick<Template, 'group_id' | 'external_sheet'>, groupId?: string): boolean {
  if (!(groupId || template.group_id)) return false
  return !template.external_sheet || template.external_sheet.mode === 'blank'
}

export function compatibleGeometryKey(template: Template): string {
  return JSON.stringify({
    paper: template.paper,
    sides: template.sides,
    candidate_length: template.candidate_length,
    ...(template.candidate_enabled === false ? { candidate_enabled: false } : {}),
    external_sheet: template.external_sheet ?? null,
    background_assets: template.background_assets ?? null,
    questions: template.questions.map(q => ({
      id: q.id,
      number: q.number,
      type: q.type,
      options: q.options,
      regions: q.regions,
      external_options: q.external_options ?? null,
    })),
  })
}

export type FaceRefSummary = {
  image?: string
  source?: string
  error?: string
}

export type CompatibleTrialState = 'passed' | 'recorded' | 'pending'

export type CompatibleFaceStatus = {
  page: number
  side: 'front' | 'back'
  label: string
  hasSource: boolean
  hasRectified: boolean
  hasError: boolean
  anchorsCount: number
  questionCount: number
  needsCandidate: boolean
  calibrated: boolean
  trialState: CompatibleTrialState
  badgeText: string
  badgeColor: string
}

export function isAnonymousCompatible(template: Template): boolean {
  return template.statistics_sheet === true || (template.statistics_mode === true && template.candidate_enabled === false)
}

export function compatibleFaceStatus(params: {
  template: Template
  page: number
  ref?: FaceRefSummary
  sessionTrialPassed: boolean
  geometryEditedSinceLoad: boolean
}): CompatibleFaceStatus {
  const { template, page, ref, sessionTrialPassed, geometryEditedSinceLoad } = params
  const side: 'front' | 'back' = page === 1 ? 'front' : 'back'
  const label = page === 1 ? '正面' : '背面'
  const profilePage = template.external_sheet?.pages?.[String(page)]
  const hasRectified = Boolean(ref?.image || template.background_assets?.[String(page)])
  const hasSource = Boolean(hasRectified || ref?.source)
  const hasError = Boolean(ref?.error)
  const anchorsCount = profilePage?.anchors?.length ?? 0
  const questionCount = template.questions.filter(q => q.regions.some(r => r.page === page)).length
  const anonymous = isAnonymousCompatible(template)
  const needsCandidate = !anonymous && page === 1 && !(profilePage?.candidate?.length)
  const hasSavedTrial = Boolean(template.external_trials?.[side]) && !geometryEditedSinceLoad
  const trialState: CompatibleTrialState = sessionTrialPassed ? 'passed' : hasSavedTrial ? 'recorded' : 'pending'
  const calibrated = anchorsCount >= 4 && !needsCandidate && (template.sides === 1 ? questionCount > 0 : true)

  let badgeText = '待导入纸样'
  let badgeColor = 'default'
  if (hasError) {
    badgeText = '需手动校正'
    badgeColor = 'warning'
  } else if (!hasRectified && anchorsCount < 4 && questionCount === 0) {
    badgeText = '待导入纸样'
    badgeColor = 'default'
  } else if (anchorsCount < 4) {
    badgeText = `缺定位块 (${anchorsCount}/4)`
    badgeColor = 'warning'
  } else if (needsCandidate) {
    badgeText = '缺考号区'
    badgeColor = 'warning'
  } else if (questionCount === 0 && template.sides === 1) {
    badgeText = '待导入题目'
    badgeColor = 'processing'
  } else if (trialState === 'passed') {
    badgeText = `试扫通过 · ${questionCount}题`
    badgeColor = 'green'
  } else if (trialState === 'recorded') {
    badgeText = `已有试扫 · ${questionCount}题`
    badgeColor = 'blue'
  } else {
    badgeText = `待试扫 · ${questionCount}题`
    badgeColor = 'orange'
  }

  return {
    page,
    side,
    label,
    hasSource,
    hasRectified,
    hasError,
    anchorsCount,
    questionCount,
    needsCandidate,
    calibrated,
    trialState,
    badgeText,
    badgeColor,
  }
}

export type TrialBlocker = {
  page: number
  label: string
  reason: string
}

export function compatibleTrialBlockers(template: Template, refs: Record<number, FaceRefSummary | undefined>): TrialBlocker[] {
  const blockers: TrialBlocker[] = []
  const anonymous = isAnonymousCompatible(template)
  if (!template.questions.length) {
    blockers.push({ page: 1, label: '正面', reason: '请至少先导入或添加一道题目' })
    return blockers
  }
  for (let p = 1; p <= template.sides; p++) {
    const label = p === 1 ? '正面' : '背面'
    const face = template.external_sheet?.pages?.[String(p)]
    if (!face || (face.anchors?.length ?? 0) < 4) {
      blockers.push({
        page: p,
        label,
        reason: refs[p]?.error ? `${label}自动校正失败，请先完成手动四角校正` : `${label}尚未完成标定（至少需要 4 个定位块）`,
      })
      continue
    }
    if (p === 1 && !anonymous && !(face.candidate?.length)) {
      blockers.push({ page: 1, label: '正面', reason: '正面尚未标定考号区' })
    }
  }
  return blockers
}
