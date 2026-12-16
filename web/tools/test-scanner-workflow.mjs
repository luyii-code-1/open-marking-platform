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
assert.deepEqual(gradeBatches.map(mod.scannerBatchScope), ['group:local:grade:grade-1', 'group:local:grade:grade-2', 'group:local', 'batch:prior'])
const grades = [{ id: 'grade-1', name: '高一' }, { id: 'grade-2', name: '高二' }]
const shared = { id: 'shared', grade_ids: grades.map(g => g.id), grades, statistics_mode: true }
const first = { id: 'first', grade_id: 'grade-1', grade_name: '高一', statistics_mode: true }
const second = { id: 'second', grade_ids: ['grade-2'], grades, statistics_mode: true }
assert.deepEqual(mod.scannerStatisticalUnits([shared, shared, first, second, { id: 'ordinary' }], false), [shared, first, second])
assert.deepEqual(mod.scannerStatisticalUnits([{ id: 'legacy' }], true), [{ id: 'legacy' }])
assert.deepEqual(mod.scannerGroupGrades(shared), grades)
assert.deepEqual(mod.scannerGroupGrades(first), [grades[0]])
assert.deepEqual(gradeBatches.map(batch => mod.scannerBatchGradeName(batch, grades)), ['高一', '高二', '单位合计', '历史年级'])
assert.deepEqual(mod.scannerBatchGradePolicy(grades, { statistics_unit_pool: true }), { gradeId: '', required: false, upgradeRequired: false, canCreate: true })
assert.deepEqual(mod.scannerBatchGradePolicy(grades, { statistics_grade_scope: true }, 'grade-2'), { gradeId: 'grade-2', required: true, upgradeRequired: false, canCreate: true })
assert.equal(mod.scannerBatchGradePolicy(grades, { statistics_grade_scope: true }, 'retired-grade').canCreate, false)
assert.equal(mod.scannerBatchGradePolicy(grades, {}).upgradeRequired, true)
assert.equal(mod.scannerBatchGradePolicy([], {}).canCreate, true)
assert.deepEqual(mod.scannerBatchGradePolicy([grades[0]], { statistics_grade_scope: true }),
  { gradeId: grades[0].id, required: true, upgradeRequired: false, canCreate: true })
assert.deepEqual(mod.scannerBatchGradePolicy([grades[0]], { statistics_unit_pool: true }),
  { gradeId: grades[0].id, required: false, upgradeRequired: false, canCreate: true })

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

// Queue chronology does not change when a newer sheet is blocked or an earlier sheet is confirmed.
const todo = mod.filterDeskPapers([...samplePapers].reverse(), { tab: 'todo', query: '' })
assert.deepEqual(todo.counts, { todo: 2, upload: 1, preparing: 0, received: 0, blocked: 1, uploaded: 1, excluded: 1, all: 4 })
assert.deepEqual(todo.filtered.map(paper => paper.id), ['p1', 'p3'])
const all = mod.filterDeskPapers([...samplePapers].reverse(), { tab: 'all', query: '' })
assert.deepEqual(all.filtered.map(paper => paper.number), [1, 2, 3, 4])
const search = mod.filterDeskPapers(samplePapers, { tab: 'todo', query: '张三' })
assert.deepEqual(search.filtered.map(paper => paper.id), ['p1'])
assert.equal(mod.isAtQueueEnd(180, 200, 385), true)
assert.equal(mod.isAtQueueEnd(160, 200, 385), false)

// Reconcile older hosts using durable per-face receipts, including anonymous statistics cards.
const localPaper = {...samplePapers[0], duplex: false, back: null}
const localFace = {...localPaper.front, recognized: true, candidate: ''}
const receivedFace = {...localFace, status: 'uploaded', synced: false}
const received = mod.normalizePaperProgress({...localPaper, front: receivedFace}, 'local_paired')
const admitted = mod.normalizePaperProgress({...localPaper, front: receivedFace}, 'paired')
const processing = mod.normalizePaperProgress({...localPaper, front: {...localFace,recognized:false}})
const partial = mod.normalizePaperProgress({...samplePapers[0], front: receivedFace, back: {...samplePapers[0].back,recognized:true}})
assert.equal(received.stage_group, 'received')
assert.equal(admitted.stage_label, '已入库')
assert.equal(mod.normalizePaperProgress({...localPaper, front: localFace}, 'paired').stage_group, 'pending')
assert.equal(mod.normalizePaperProgress({...localPaper, front: {...receivedFace,admitted:false}}, 'paired').stage_group, 'received')
assert.equal(partial.stage_label,'部分已上传')
const statuses = [processing,received,admitted,partial]
assert.deepEqual(mod.filterDeskPapers(statuses,{tab:'upload',query:''}).filtered, [partial])
assert.deepEqual(mod.filterDeskPapers(statuses,{tab:'received',query:''}).filtered, [received])
assert.deepEqual(mod.filterDeskPapers(statuses,{tab:'uploaded',query:''}).filtered, [admitted])
assert.equal(mod.summarizeDeskTabs(statuses).todo,3)
assert.equal(mod.normalSubmitLabel(3,0),'确认入库（3 张）')
assert.equal(mod.normalSubmitLabel(2,1),'上传并入库（2 张）')
assert.equal(mod.normalSubmitLabel(1),'提交正常题卡（1 张）')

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

// 3b. Incomplete duplex sheet (missing back or front) must NEVER be sent for cloud review; complete blocked sheet is eligible
const incompleteDuplexBlocked = {
  ...samplePapers[2],
  id: 'p-missing-back',
  duplex: true,
  stage_group: 'blocked',
  front: { ...samplePapers[2].front, id: 'f-miss', excluded: false, local_file_available: true, synced: false },
  back: null,
}
assert.equal(mod.isPaperCompleteForUpload(incompleteDuplexBlocked), false)
assert.equal(mod.isPaperCompleteForUpload(samplePapers[2]), true)
const reviewIncompletePreflight = mod.preflightBatchOperation([incompleteDuplexBlocked, samplePapers[2]], 'sendForReview', {
  online: true,
  groupFrozen: false,
  capturing: false,
  syncing: false,
})
assert.equal(reviewIncompletePreflight.eligibleItems.length, 1)
assert.equal(reviewIncompletePreflight.eligibleItems[0].paperKey, 'p3')
assert.equal(reviewIncompletePreflight.skippedItems.length, 1)
assert.equal(reviewIncompletePreflight.skippedItems[0].paperKey, 'p-missing-back')
assert.match(reviewIncompletePreflight.skippedItems[0].skipReason, /不完整/)

// 4. Capability detection flags upgrade notice on old host shapes
const oldHost = mod.describeHostCapabilities({ device_preferences: true, capabilities: { online_workflow: false } })
assert.equal(oldHost.needsUpgradeBanner, true)
const currentHost = mod.describeHostCapabilities({
  capabilities: { online_workflow: true, paper_batch_actions: true, server_authoritative: true, normal_upload: true },
})
assert.equal(currentHost.normalUpload, true)
assert.equal(currentHost.needsUpgradeBanner, false)

const questions = ['single','multiple'].map((type, i) => ({type,id:type,number:i+1,regions:[{page:1}]}))
const attempts = new Map()
assert.deepEqual(mod.dueNormalUploads(attempts,['a','a'],0),['a'])
assert.deepEqual(mod.dueNormalUploads(attempts,['a','b'],10),['b'])
for (let i=1;i<=7;i++) assert.deepEqual(mod.dueNormalUploads(attempts,['a'],i*30000),['a'])
assert.deepEqual(mod.dueNormalUploads(attempts,[],220000),[])
assert.deepEqual(mod.dueNormalUploads(attempts,['a'],220001),['a'])
const annotated = samplePapers.slice(0,2).map((p,i) => ({...p,duplicate_candidate:i===1,
  front:{...p.front,side:'front',selections:{single:i ? ['C'] : ['A','B'],multiple:['A','C']}}}))
assert.deepEqual(mod.filterDeskPapers(annotated,{tab:'all',query:'',mark:'overmarked',questions}).filtered.map(p=>p.id),['p1'])
assert.deepEqual(mod.filterDeskPapers(annotated,{tab:'all',query:'',mark:'duplicate',questions}).filtered.map(p=>p.id),['p2'])
assert.deepEqual(mod.filterDeskPapers(annotated,{tab:'all',query:'10001 1:AB',questions}).filtered.map(p=>p.id),['p1'])
assert.deepEqual(mod.filterDeskPapers(annotated,{tab:'all',query:'1:A',questions}).filtered,[])
assert.deepEqual(mod.filterDeskPapers(annotated,{tab:'all',query:'缺考',questions}).filtered,[])
console.log('test-scanner-workflow: all assertions passed')
