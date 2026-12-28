import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const source = await readFile(new URL('../src/templateWorkflow.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
})
const {
  versionStatusMeta,
  templateVersionRows,
  formatVersionOption,
  workbenchBanner,
  canExportTemplatePdf,
  compatibleGeometryKey,
  compatibleFaceStatus,
  compatibleTrialBlockers,
  normalizeSnapshotBranch,
  formatReleaseBadge,
  isProjectArchived,
  canExportTeacherPrintPdf,
} = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)

const publishedNative = {
  id: 'tpl-pub',
  group_id: 'g1',
  name: '高一数学答题卡',
  paper: 'A4',
  sides: 2,
  candidate_length: 9,
  revision: 2,
  status: 'published',
  questions: [{ id: 'q1', number: 1, type: 'single', options: 4, points: 5, answer: ['A'], regions: [{ page: 1, x: 10, y: 20, width: 30, height: 10 }] }],
}
const draftCompat = {
  id: 'tpl-draft',
  group_id: 'g1',
  name: '兼容草稿',
  paper: 'A4',
  sides: 2,
  candidate_length: 9,
  revision: 0,
  status: 'draft',
  external_sheet: {
    version: 1,
    mode: 'completed',
    pages: {
      '1': {
        anchors: [{ x: 10, y: 10, width: 8, height: 8, pattern: 'a' }, { x: 180, y: 10, width: 8, height: 8, pattern: 'b' }, { x: 180, y: 270, width: 8, height: 8, pattern: 'c' }, { x: 10, y: 270, width: 8, height: 8, pattern: 'd' }],
        candidate: [[{ x: 50, y: 30, width: 4, height: 4 }]],
      },
    },
  },
  external_trials: { front: 'hash-1' },
  questions: [{ id: 'q1', number: 1, type: 'subjective', options: 0, points: 10, answer: [], regions: [{ page: 1, x: 15, y: 80, width: 170, height: 60 }] }],
}
const superseded = { ...publishedNative, id: 'tpl-old', status: 'superseded', revision: 1 }

assert.deepEqual(versionStatusMeta(publishedNative, 'tpl-pub'), { kind: 'published', label: '当前发布版', color: 'green', readOnly: true })
assert.deepEqual(versionStatusMeta(superseded, 'tpl-pub'), { kind: 'superseded', label: '历史版本 r1', color: 'default', readOnly: true })
assert.deepEqual(versionStatusMeta(draftCompat, 'tpl-pub'), { kind: 'draft', label: '草稿', color: 'blue', readOnly: false })

assert.equal(formatVersionOption(publishedNative, 'tpl-pub'), '高一数学答题卡 · 当前发布版 · 系统 · 1题')
assert.equal(formatVersionOption(draftCompat, 'tpl-pub'), '兼容草稿 · 草稿 · 兼容 · 1题')

const saved = [publishedNative, draftCompat, superseded]
const olderDraft = { ...draftCompat, id: 'tpl-earlier-draft', name: '备用草稿' }
const versionList = [superseded, { ...draftCompat, subtitle: 'Ａ４ 第二场' }, publishedNative, olderDraft]
const listIds = result => result.rows.map(item => item.id)
assert.deepEqual(listIds(templateVersionRows(versionList, 'tpl-pub', 'all', '')), ['tpl-pub', 'tpl-draft', 'tpl-old', 'tpl-earlier-draft'])
assert.equal(templateVersionRows(versionList, 'tpl-pub', 'all', '').recentDraftId, 'tpl-draft')
assert.deepEqual(listIds(templateVersionRows(versionList, 'tpl-pub', 'draft', ' A4  兼容 ')), ['tpl-draft'])
assert.deepEqual(listIds(templateVersionRows(versionList, 'tpl-pub', 'published', '数学')), ['tpl-pub'])
assert.deepEqual(listIds(templateVersionRows(versionList, 'tpl-pub', 'superseded', '备用')), [])
assert.deepEqual(versionList.map(item => item.id), ['tpl-old', 'tpl-draft', 'tpl-pub', 'tpl-earlier-draft'])
const pubBanner = workbenchBanner({ value: publishedNative, saved, officialId: 'tpl-pub', templateLocked: false, groupFrozen: false })
assert.equal(pubBanner?.type, 'info')
assert.equal(pubBanner?.canBranchDraft, true)
assert.equal(pubBanner?.switchDraft?.id, 'tpl-draft')

const lockedBanner = workbenchBanner({ value: publishedNative, saved, officialId: 'tpl-pub', templateLocked: true, groupFrozen: false })
assert.equal(lockedBanner?.canBranchDraft, false)

const draftLockedBanner = workbenchBanner({ value: draftCompat, saved, officialId: 'tpl-pub', templateLocked: true, groupFrozen: false })
assert.equal(draftLockedBanner?.type, 'warning')
assert.equal(draftLockedBanner?.switchOfficial?.id, 'tpl-pub')

const activeDraftBanner = workbenchBanner({ value: draftCompat, saved, officialId: 'tpl-pub', templateLocked: false, groupFrozen: false })
assert.equal(activeDraftBanner, null)

const frozenPublishedBanner = workbenchBanner({ value: publishedNative, saved, officialId: 'tpl-pub', templateLocked: true, groupFrozen: true })
assert.match(frozenPublishedBanner?.message || '', /答案设置/)
assert.equal(frozenPublishedBanner?.switchOfficial, undefined)

const frozenDraftBanner = workbenchBanner({ value: draftCompat, saved, officialId: 'tpl-pub', templateLocked: true, groupFrozen: true })
assert.match(frozenDraftBanner?.message || '', /答案设置/)
assert.equal(frozenDraftBanner?.switchOfficial?.id, 'tpl-pub')

const baseKey = compatibleGeometryKey(draftCompat)
assert.equal(
  compatibleGeometryKey({
    ...draftCompat,
    name: '只改名称和分值',
    questions: [{ ...draftCompat.questions[0], points: 12, answer: ['A'], rule: { mode: 'partial' } }],
  }),
  baseKey,
  'Scoring-only or name edits must keep compatible trial fingerprint stable',
)
assert.notEqual(
  compatibleGeometryKey({
    ...draftCompat,
    questions: [{ ...draftCompat.questions[0], number: 2 }],
  }),
  baseKey,
  'Changing question number in settings drawer must invalidate trial fingerprint',
)
assert.notEqual(
  compatibleGeometryKey({
    ...draftCompat,
    questions: [{ ...draftCompat.questions[0], type: 'single' }],
  }),
  baseKey,
  'Changing question type in settings drawer must invalidate trial fingerprint',
)
assert.notEqual(
  compatibleGeometryKey({
    ...draftCompat,
    questions: [{ ...draftCompat.questions[0], regions: [{ page: 1, x: 20, y: 80, width: 170, height: 60 }] }],
  }),
  baseKey,
  'Changing question regions in settings drawer must invalidate trial fingerprint',
)

assert.equal(canExportTemplatePdf(publishedNative), true)
assert.equal(canExportTemplatePdf(draftCompat), false)
assert.equal(canExportTemplatePdf({ ...draftCompat, external_sheet: { ...draftCompat.external_sheet, mode: 'blank' } }), true)

const frontStatus = compatibleFaceStatus({ template: draftCompat, page: 1, ref: { image: 'blob:1' }, sessionTrialPassed: false, geometryEditedSinceLoad: false })
assert.equal(frontStatus.trialState, 'recorded')
assert.equal(frontStatus.calibrated, true)
assert.equal(frontStatus.badgeText, '已有试扫 · 1题')

const frontEdited = compatibleFaceStatus({ template: draftCompat, page: 1, ref: { image: 'blob:1' }, sessionTrialPassed: false, geometryEditedSinceLoad: true })
assert.equal(frontEdited.trialState, 'pending')

const backError = compatibleFaceStatus({ template: draftCompat, page: 2, ref: { source: 'blob:src', error: '四角识别失败' }, sessionTrialPassed: false, geometryEditedSinceLoad: false })
assert.equal(backError.hasError, true)
assert.equal(backError.badgeText, '需手动校正')

const blockers = compatibleTrialBlockers(draftCompat, { 2: { source: 'blob:src', error: '四角识别失败' } })
assert.equal(blockers.length, 1)
assert.equal(blockers[0].page, 2)
assert.match(blockers[0].reason, /背面/)

// Dual-line snapshot normalization & release badge helpers
assert.equal(normalizeSnapshotBranch('release', 'manual'), 'release')
assert.equal(normalizeSnapshotBranch('draft', 'publish'), 'draft')
assert.equal(normalizeSnapshotBranch('main', 'save'), 'draft')
assert.equal(normalizeSnapshotBranch('main', 'merge_release'), 'release')
assert.equal(normalizeSnapshotBranch(undefined, 'submit'), 'release')
assert.equal(normalizeSnapshotBranch(undefined, 'approve'), 'release')
assert.equal(normalizeSnapshotBranch(undefined, 'adopt'), 'release')
assert.equal(normalizeSnapshotBranch('feature-1', 'fork'), 'draft')

const relPublished = formatReleaseBadge({
  branch: 'release',
  trigger: 'merge_release',
  release_state: { review_status: 'published', revision: 2, export_count: 3 },
})
assert.equal(relPublished.isRelease, true)
assert.equal(relPublished.statusLabel, '已发布')
assert.equal(relPublished.statusColor, 'green')
assert.equal(relPublished.revisionLabel, 'R2')
assert.equal(relPublished.exportCount, 3)

const relPending = formatReleaseBadge({
  branch: 'release',
  trigger: 'merge_release',
  review_status: 'pending_review',
})
assert.equal(relPending.statusLabel, '待审查')
assert.equal(relPending.statusColor, 'processing')

const relSuperseded = formatReleaseBadge({
  branch: 'release',
  trigger: 'publish',
  status_label: '已替代',
  review_status: 'superseded',
  revision: 1,
})
assert.equal(relSuperseded.statusLabel, '已替代')
assert.equal(relSuperseded.revisionLabel, 'R1')

const draftBadge = formatReleaseBadge({ branch: 'draft', trigger: 'manual' })
assert.equal(draftBadge.isRelease, false)
assert.equal(draftBadge.exportCount, 0)

// Archive detection & teacher print PDF eligibility
assert.equal(isProjectArchived({ exam_status: 'archived' }), true)
assert.equal(isProjectArchived({ exam_status_mode: 'archived' }), true)
assert.equal(isProjectArchived({ exam_status: 'in_progress' }), false)
assert.equal(isProjectArchived(null), false)

assert.equal(canExportTeacherPrintPdf({ status: 'draft', canEdit: true }), true)
assert.equal(canExportTeacherPrintPdf({ status: 'approved', canEdit: false, management: true }), true)
assert.equal(canExportTeacherPrintPdf({ status: 'approved', canEdit: false, canSelfPublish: true }), true)
assert.equal(canExportTeacherPrintPdf({ status: 'superseded', canEdit: true, management: true }), false)
assert.equal(canExportTeacherPrintPdf({ status: 'draft', canEdit: true, externalSheet: { mode: 'completed' } }), false)
assert.equal(canExportTeacherPrintPdf({ status: 'draft', canEdit: true, externalSheet: { mode: 'blank' } }), true)
assert.equal(canExportTeacherPrintPdf({ status: 'draft', canEdit: false, management: false }), false)

console.log('Template workflow passed: version badges, banners, PDF exportability, dual-line helpers, archive filter and teacher export eligibility')
