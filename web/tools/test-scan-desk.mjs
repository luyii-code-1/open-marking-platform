import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const source = await readFile(new URL('../src/ScanDesk.tsx', import.meta.url), 'utf8')
// Extract pure helper functions without JSX/React imports
const helperStart = source.indexOf('export type PaperStageInfo')
const helperEnd = source.indexOf('let thumbnailQueue=')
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

console.log('ScanDesk status classification passed: open-scan pending match (online/offline), server confirmed, server pair rejection, local blocked, ready, and excluded')
