import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const bjtSource = await readFile(new URL('../src/beijingTime.ts', import.meta.url), 'utf8')
const bjtOutput = ts.transpileModule(bjtSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText
const bjtUrl = 'data:text/javascript;base64,' + Buffer.from(bjtOutput).toString('base64')
const source = (await readFile(new URL('../src/reviewRecordsModel.ts', import.meta.url), 'utf8')).replace("from './beijingTime'", `from '${bjtUrl}'`)
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
})
const model = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)

// Direct access and reload route state: system admin vs non-admin
const recordsHash = '#/exams/p1/subjects/s1/grades/g1/cards/c1/marking?view=records&question_id=q1&reviewer_id=u1&round=2&q=2026001&page=3&limit=250&task_id=t-99'
const adminParsed = model.parsePoolRouteState(recordsHash, true)
assert.deepEqual(adminParsed, {
  view: 'records',
  filters: { question_id: 'q1', reviewer_id: 'u1', round: '2', q: '2026001' },
  page: 3,
  limit: 100,
  taskId: 't-99',
})

const managerParsed = model.parsePoolRouteState(recordsHash, false)
assert.equal(managerParsed.view, 'allocation', 'Non-system-admin must never enter records view even via deep link')
assert.equal(managerParsed.taskId, '')

// Invalid round/page falls back cleanly
const malformed = model.parsePoolRouteState('#/exams/p1/subjects/s1/grades/g1/cards/c1/marking?view=records&round=9&page=0&limit=0', true)
assert.equal(malformed.filters.round, '')
assert.equal(malformed.page, 1)
assert.equal(malformed.limit, 50)

// Building and re-parsing roundtrip preserves state across reload
const rebuilt = model.buildPoolRouteHash(
  '#/exams/p1/subjects/s1/grades/g1/cards/c1/marking',
  {
    view: 'records',
    filters: { question_id: 'q2', reviewer_id: 'u2', round: '3', q: ' 10086 ' },
    page: 2,
    limit: 20,
    taskId: 'task-123',
  },
  true,
)
assert.equal(
  rebuilt,
  '#/exams/p1/subjects/s1/grades/g1/cards/c1/marking?view=records&question_id=q2&reviewer_id=u2&round=3&q=10086&page=2&limit=20&task_id=task-123',
)
assert.deepEqual(model.parsePoolRouteState(rebuilt, true), {
  view: 'records',
  filters: { question_id: 'q2', reviewer_id: 'u2', round: '3', q: '10086' },
  page: 2,
  limit: 20,
  taskId: 'task-123',
})

// Returning to allocation strips query parameters cleanly
assert.equal(
  model.buildPoolRouteHash(rebuilt, { view: 'allocation' }, true),
  '#/exams/p1/subjects/s1/grades/g1/cards/c1/marking',
)
assert.equal(
  model.buildPoolRouteHash('#/exams/p1/subjects/s1/grades/g1/cards/c1/marking', { view: 'records' }, false),
  '#/exams/p1/subjects/s1/grades/g1/cards/c1/marking',
)

// Query string builder respects max limit 100
assert.equal(
  model.buildReviewRecordsQuery({ question_id: 'q1', reviewer_id: '', round: '1', q: ' 42 ' }, 2, 150),
  'page=2&limit=100&question_id=q1&round=1&q=42',
)

// Audit linkage uses object_id query param
assert.equal(model.auditTaskPath('task/abc 1'), '#/settings/audit?object_id=task%2Fabc+1')

// Target score & step validation
assert.equal(model.validateRecordTargetScore(null, 10, 0.5), '请填写目标分')
assert.equal(model.validateRecordTargetScore(-0.5, 10, 0.5), '分值需在 0 至 10 之间')
assert.equal(model.validateRecordTargetScore(10.5, 10, 0.5), '分值需在 0 至 10 之间')
assert.equal(model.validateRecordTargetScore(3.25, 10, 0.5), '分值需为步长 0.5 的整数倍')
assert.equal(model.validateRecordTargetScore(3.5, 10, 0.5), '')
assert.equal(model.validateRecordTargetScore(0, 10, 1), '')
assert.equal(model.validateRecordTargetScore(10, 10, 1), '')
assert.equal(model.validateRecordTargetScore(1.5, 10, 0.5), '')

// Score & timestamp formatting
assert.equal(model.formatRecordScore(null, '未结分'), '未结分')
assert.equal(model.formatRecordScore(0), '0')
assert.equal(model.formatRecordResult(null, 1), '待初评')
assert.equal(model.formatRecordResult(null, 2), '待二评')
assert.equal(model.formatRecordResult(null, 3), '待仲裁')
assert.equal(model.formatRecordResult(0), '0')
assert.notEqual(model.formatRecordTimestamp('2026-12-09 12:34:56'), '—')
assert.notEqual(model.formatRecordTimestamp(1796827575), '—')
assert.equal(model.formatRecordTimestamp(''), '—')

console.log('Review records model passed: admin gating, deep link reload, batch limits, score step validation, and audit link')
