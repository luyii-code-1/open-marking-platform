import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

// Exercise pool-mode startScan: online starts directly in group pool, offline and stopping are blocked.
const scanner = await readFile(new URL('../src/scanner-main.tsx', import.meta.url), 'utf8')
const startSource = scanner.slice(scanner.indexOf('async function startScan()'), scanner.indexOf('function openPaperDrawer('))
const startJs = ts.transpileModule(startSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
for (const firstSide of ['front', 'back']) {
  const calls = []
  const warnings = []
  const context = {
    online: true, stopping: false, deviceReady: true, device: 'device', side: 'front', firstSide,
    state: { scan_settings: { dpi: 300 }, batches: [] },
    group: { id: 'group', template: { sides: 2 } }, statisticsGrades: [], statsGradeId: '',
    poolScopeKey: id => `pool:${id}`,
    setDeviceOpen: () => {}, setScopeKey: () => {}, setScanRun: () => {}, setScanView: () => {},
    message: { warning: msg => warnings.push(msg) },
    action: async (method, args) => {
      calls.push([method, args])
      return { started: true, batch_id: 'auto-unit', scope_key: 'pool:group' }
    },
  }
  const start = new Function(...Object.keys(context), startJs + '\nreturn startScan()')
  await start(...Object.values(context))
  assert.deepEqual(calls.map(([method]) => method), ['start'])
  assert.equal(calls[0][1].group_id, 'group')
  assert.equal(calls[0][1].batch_id, '')
  assert.equal(calls[0][1].first_side, firstSide)
  assert.equal(warnings.length, 0)
}

// Offline mode must block starting a new scan.
{
  const calls = []
  const warnings = []
  const context = {
    online: false, stopping: false, deviceReady: true, device: 'device', side: 'front', firstSide: 'front',
    state: { scan_settings: { dpi: 300 }, batches: [] },
    group: { id: 'group', template: { sides: 2 } }, statisticsGrades: [], statsGradeId: '',
    poolScopeKey: id => `pool:${id}`,
    setDeviceOpen: () => {}, setScopeKey: () => {}, setScanRun: () => {}, setScanView: () => {},
    message: { warning: msg => warnings.push(msg) },
    action: async (method, args) => { calls.push([method, args]) },
  }
  const start = new Function(...Object.keys(context), startJs + '\nreturn startScan()')
  await start(...Object.values(context))
  assert.deepEqual(calls, [])
  assert.ok(warnings.some(m => m.includes('离线')))
}

// Stopping state must block re-triggering startScan while ADF is still braking.
{
  const calls = []
  const warnings = []
  const context = {
    online: true, stopping: true, deviceReady: true, device: 'device', side: 'front', firstSide: 'front',
    state: { scan_settings: { dpi: 300 }, batches: [] },
    group: { id: 'group', template: { sides: 2 } }, statisticsGrades: [], statsGradeId: '',
    poolScopeKey: id => `pool:${id}`,
    setDeviceOpen: () => {}, setScopeKey: () => {}, setScanRun: () => {}, setScanView: () => {},
    message: { warning: msg => warnings.push(msg) },
    action: async (method, args) => { calls.push([method, args]) },
  }
  const start = new Function(...Object.keys(context), startJs + '\nreturn startScan()')
  await start(...Object.values(context))
  assert.deepEqual(calls, [])
  assert.ok(warnings.some(m => m.includes('停止')))
}

const source = await readFile(new URL('../src/ScanDesk.tsx', import.meta.url), 'utf8')
// Extract pure helper functions without JSX/React imports
const helperStart = source.indexOf('export type PaperStageInfo')
const helperEnd = source.search(/let\s+thumbnailQueue\s*=/)
assert.ok(helperStart > 0 && helperEnd > helperStart, 'ScanDesk helpers must be present')
const { outputText } = ts.transpileModule(source.slice(helperStart, helperEnd), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
})
const mod = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)

assert.equal(mod.formatScanTime('2026-11-29 10:22:08'), '10:22:08')
assert.equal(mod.formatScanTime(''), '')

// 1. Open roster, outside local snapshot, online -> pending match (NOT blocked)
const openOnline = mod.describeScanPaper(
  {
    id: 'p1', number: 1, duplex: false,
    front: { id: 'f1', status: 'pending', recognized: true, candidate: '991124', roster_mode: 'open', roster_matched: false, batch_status: 'local_paired', error: '', batch_error: '' },
  },
  { online: true, openRoster: true },
)
assert.equal(openOnline.group, 'pending')
assert.equal(openOnline.label, '待上传匹配纳入')
assert.equal(openOnline.openPendingMatch, true)
assert.match(openOnline.actionHint, /全校库匹配纳入/)

// 2. Open roster, outside local snapshot, offline -> pending match with offline hint
const openOffline = mod.describeScanPaper(
  {
    id: 'p1', number: 1, duplex: false,
    front: { id: 'f1', status: 'pending', recognized: true, candidate: '991124', roster_mode: 'open', roster_matched: false, batch_status: 'local_paired', error: '', batch_error: '' },
  },
  { online: false, openRoster: true },
)
assert.equal(openOffline.group, 'pending')
assert.equal(openOffline.label, '待上传匹配纳入')
assert.match(openOffline.actionHint, /离线/)

// 3. Server confirmed (uploaded + batch paired) -> confirmed
const confirmed = mod.describeScanPaper(
  {
    id: 'p2', number: 2, duplex: false,
    front: { id: 'f2', status: 'uploaded', recognized: true, candidate: '991124', roster_mode: 'open', roster_matched: false, batch_status: 'paired', error: '', batch_error: '' },
  },
  { online: true, openRoster: true },
)
assert.equal(confirmed.group, 'uploaded')
assert.equal(confirmed.label, '服务端已确认')

// 4. Page uploaded but server rejected pairing (batch frozen) -> blocked (NOT uploaded!)
const rejected = mod.describeScanPaper(
  {
    id: 'p3', number: 3, duplex: false,
    front: { id: 'f3', status: 'uploaded', recognized: true, candidate: '991124', roster_mode: 'open', roster_matched: false, batch_status: 'frozen', error: '', batch_error: '同步被服务器拒绝：准考证号未在全校学生库中匹配到' },
  },
  { online: true, openRoster: true },
)
assert.equal(rejected.group, 'blocked')
assert.equal(rejected.label, '需人工核对')
assert.match(rejected.detail, /同步被服务器拒绝/)
assert.match(rejected.actionHint, /重传/)

// 5. Locally blocked (unclear candidate) -> blocked
const blocked = mod.describeScanPaper(
  {
    id: 'p4', number: 4, duplex: false,
    front: { id: 'f4', status: 'blocked', recognized: true, candidate: '99?124', roster_mode: 'open', roster_matched: false, batch_status: 'frozen', error: '准考证号未填清，请核对原图。', batch_error: '' },
  },
  { online: true, openRoster: true },
)
assert.equal(blocked.group, 'blocked')
assert.equal(blocked.label, '需人工核对')
assert.match(blocked.detail, /未填清/)

// 6. Fixed roster matched & ready -> pending upload
const ready = mod.describeScanPaper(
  {
    id: 'p5', number: 5, duplex: false,
    front: { id: 'f5', status: 'pending', recognized: true, candidate: '202601', roster_mode: 'grade', roster_matched: true, batch_status: 'local_paired', error: '', batch_error: '' },
  },
  { online: true, openRoster: false },
)
assert.equal(ready.group, 'pending')
assert.equal(ready.label, '待上传')

// 7. Excluded -> excluded
const excluded = mod.describeScanPaper(
  {
    id: 'p6', number: 6, duplex: false,
    front: { id: 'f6', status: 'excluded', recognized: false, candidate: '', batch_status: 'open', error: '管理员已排除该页' },
  },
  { online: true, openRoster: true },
)
assert.equal(excluded.group, 'excluded')
assert.equal(excluded.label, '已排除')

// Expanded snapshots distinguish an expected candidate, another known student, and a cache miss.
for (const roster_mode of ['grade', 'selected']) {
  const front = { id: 'local', status: 'pending', recognized: true, candidate: '003456', roster_mode, batch_status: 'local_paired' }
  const options = { online: true, candidateLength: 6 }
  const classify = fields => mod.describeScanPaper({ id: 'paper', number: 1, duplex: false, front: { ...front, ...fields } }, options)
  assert.equal(classify({ in_roster: true, student_name: '甲' }).label, '待上传')
  const known = classify({ in_roster: false, student_name: '乙' })
  assert.equal(known.group, 'pending')
  assert.match(known.actionHint, /上传后自动加入应考名单/)
  assert.equal(classify({ roster_matched: false }).label, '待上传匹配纳入')
  assert.equal(classify({ in_roster: false, candidate: '12?456', status: 'blocked' }).group, 'blocked')
  assert.equal(classify({ in_roster: false, batch_status: 'frozen', batch_error: '同步被服务器拒绝' }).group, 'blocked')
}
assert.equal(mod.describeCandidateMatch('003456', 6, '甲').kind, 'roster')
assert.equal(mod.describeCandidateMatch('003456', 6, '乙', false).kind, 'school')
assert.equal(mod.describeCandidateMatch('003456', 6).kind, 'unknown')
for (const candidate of ['', '00345', '0034567', '00345?', '00345A']) {
  assert.equal(mod.describeCandidateMatch(candidate, 6).kind, 'invalid')
}
assert.equal(mod.describeCandidateMatch('7', undefined, '甲').kind, 'roster')
assert.equal(mod.describeCandidateMatch('9'.repeat(20)).kind, 'unknown')
for (const candidate of ['', '9'.repeat(21), '12A4', '１２３']) {
  assert.equal(mod.describeCandidateMatch(candidate).kind, 'invalid')
}
const archivedDuplicates = [
  { candidate_number: '007890', name: '甲', in_roster: true },
  { candidate_number: '007890', name: '乙', in_roster: false },
  { candidate_number: '007890', name: '丙' },
]
for (const records of [archivedDuplicates, [...archivedDuplicates].reverse()]) {
  const index = mod.indexScannerRoster(records)
  assert.equal(index.get('007890'), null)
  assert.equal(index.get('012345'), undefined)
  const oldFace = { id: 'dup', candidate: '007890', student_name: '甲', in_roster: true, roster_matched: true, recognized: true, status: 'pending' }
  const face = mod.resolveSnapshotFace(oldFace, index)
  assert.equal(face.student_name, '')
  assert.equal(face.in_roster, false)
  assert.equal(face.ambiguous_number, true)
  assert.equal(mod.describeCandidateMatch('007890', 6, oldFace.student_name, true, index.get('007890') === null).kind, 'ambiguous')
  const ambiguous = mod.describeScanPaper({ number: 1, front: face }, { candidateLength: 6 })
  assert.equal(ambiguous.group, 'pending')
  assert.equal(ambiguous.actionHint, '准考证号对应多个学生，请先核对学生资料')
}
console.log('ScanDesk passed: existing paper states, all roster modes, expected and whole-school students, snapshot misses, candidate validation')
