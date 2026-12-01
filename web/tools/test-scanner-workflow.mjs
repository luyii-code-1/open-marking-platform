import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const source = await readFile(new URL('../src/scannerWorkflow.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
})
const mod = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)

const gradeBatches = [
  { id: 'g1-batch', local_group_id: 'local', statistics_grade_id: 'grade-1' },
  { id: 'g2-batch', local_group_id: 'local', statistics_grade_id: 'grade-2' },
  { id: 'unscoped', local_group_id: 'local' },
  { id: 'prior', statistics_grade_id: 'retired-grade' },
]
const gradeIds = ['grade-1', 'grade-2']
assert.deepEqual(mod.batchesForStatisticsGrade(gradeBatches, gradeIds, 'grade-1').map(b => b.id), ['g1-batch'])
assert.deepEqual(mod.batchesForStatisticsGrade(gradeBatches, gradeIds, 'grade-2').map(b => b.id), ['g2-batch'])
assert.deepEqual(mod.batchesForStatisticsGrade(gradeBatches, gradeIds, '').map(b => b.id), ['unscoped', 'prior'])
assert.equal(mod.batchesForStatisticsGrade(gradeBatches, [], ''), gradeBatches)
assert.deepEqual(gradeBatches.map(mod.scannerBatchScope), ['group:local:grade:grade-1', 'group:local:grade:grade-2', 'group:local', 'batch:prior'])

const samplePapers = [
  {
    id: 'p1',
    batch_id: 'b1',
    number: 1,
    duplex: true,
    stage_group: 'pending',
    stage_label: '待上传',
    stage_color: 'blue',
    issue_detail: '',
    action_hint: '确认上传',
    conflict: false,
    conflict_reason: '',
    source: 'local',
    created_at: '2026-11-29 10:00:01',
    front: { id: 'f1', batch_id: 'b1', side: 'front', sequence: 1, status: 'pending', candidate: '10001', student_name: '张三', local_file_available: true, synced: false },
    back: { id: 'b1p', batch_id: 'b1', side: 'back', sequence: 2, status: 'pending', candidate: '10001', local_file_available: true, synced: false },
  },
  {
    id: 'p2',
    batch_id: 'b1',
    number: 2,
    duplex: false,
    stage_group: 'uploaded',
    stage_label: '服务端已确认',
    stage_color: 'green',
    issue_detail: '',
    action_hint: '',
    conflict: false,
    conflict_reason: '',
    source: 'server',
    created_at: '2026-11-29 10:00:05',
    front: { id: 'f2', batch_id: 'b1', side: 'front', sequence: 3, status: 'uploaded', candidate: '10002', student_name: '李四', local_file_available: false, synced: true, linked_submission_id: 'sub2' },
  },
  {
    id: 'p3',
    batch_id: 'b1',
    number: 3,
    duplex: true,
    stage_group: 'blocked',
    stage_label: '需人工核对',
    stage_color: 'orange',
    issue_detail: '准考证号未填清',
    action_hint: '核对或重识',
    conflict: false,
    conflict_reason: '',
    source: 'local',
    created_at: '2026-11-29 10:00:09',
    front: { id: 'f3', batch_id: 'b1', side: 'front', sequence: 4, status: 'blocked', candidate: '10?03', student_name: '', local_file_available: true, synced: false },
    back: { id: 'b3p', batch_id: 'b1', side: 'back', sequence: 5, status: 'pending', candidate: '10?03', local_file_available: true, synced: false },
  },
  {
    id: 'p4',
    batch_id: 'b1',
    number: 4,
    duplex: false,
    stage_group: 'excluded',
    stage_label: '已排除',
    stage_color: 'default',
    issue_detail: '废纸重扫',
    action_hint: '',
    conflict: false,
    conflict_reason: '',
    source: 'local',
    created_at: '2026-11-29 10:00:12',
    front: { id: 'f4', batch_id: 'b1', side: 'front', sequence: 6, status: 'excluded', excluded: true, local_file_available: true, synced: false },
  },
]

// 1. Default todo tab includes blocked + pending, ordered blocked first, then by number
const todoPage = mod.filterAndPaginatePapers(samplePapers, { tab: 'todo', query: '', page: 1, pageSize: 1 })
assert.deepEqual(todoPage.counts, { todo: 2, upload: 1, blocked: 1, uploaded: 1, excluded: 1, all: 4 })
assert.equal(todoPage.totalFiltered, 2)
assert.equal(todoPage.pageItems[0].id, 'p3')

// 2. Search operates across entire dataset BEFORE pagination (query matches item on page 2 -> returns on page 1)
const searchFromPage2 = mod.filterAndPaginatePapers(samplePapers, { tab: 'todo', query: '张三', page: 2, pageSize: 1 })
assert.equal(searchFromPage2.totalFiltered, 1)
assert.equal(searchFromPage2.safePage, 1)
assert.equal(searchFromPage2.pageItems[0].id, 'p1')

// 3. Batch preflight checks eligibility and captureIds (both front + back included for duplex)
const retryPreflight = mod.preflightBatchOperation([samplePapers[0], samplePapers[1], samplePapers[2], samplePapers[3]], 'retry', {
  online: true,
  groupFrozen: false,
  capturing: false,
  syncing: false,
})
assert.equal(retryPreflight.eligibleItems.length, 2)
assert.equal(retryPreflight.skippedItems.length, 2)
assert.equal(retryPreflight.eligibleFaces, 4)
assert.deepEqual(retryPreflight.eligibleItems.find(i => i.paperKey === 'p3').captureIds, ['f3', 'b3p'])

const reviewOfflinePreflight = mod.preflightBatchOperation([samplePapers[2]], 'sendForReview', {
  online: false,
  groupFrozen: false,
  capturing: false,
  syncing: false,
})
assert.equal(reviewOfflinePreflight.eligibleItems.length, 0)
assert.equal(reviewOfflinePreflight.skippedItems.length, 1)

// 4. Capability detection flags upgrade notice on old host shapes
const oldHost = mod.describeHostCapabilities({ device_preferences: true, capabilities: { online_workflow: false } })
assert.equal(oldHost.needsUpgradeBanner, true)
const currentHost = mod.describeHostCapabilities({
  capabilities: { online_workflow: true, paper_batch_actions: true, server_authoritative: true, normal_upload: true },
})
assert.equal(currentHost.normalUpload, true)
assert.equal(currentHost.needsUpgradeBanner, false)

console.log('test-scanner-workflow: all assertions passed')
