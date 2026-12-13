import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const source = await readFile(new URL('../src/workspaceNoticeState.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } })
const { dismissalStorageKey, readDismissals, saveDismissals, visibleNotices } =
  await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'))

const entries = new Map([['omp-dismissed-notifications', '["old:failed:0"]']])
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem: key => entries.get(key) ?? null,
  setItem: (key, value) => entries.set(key, value),
} })
const current = dismissalStorageKey('alice')
const other = dismissalStorageKey('bob')
const job = { id: 'j', notice_key: 'job:j:running:1:abc', progress_current: 5, run_token: 'private-value' }
const assigned = { id: 'a', notice_key: 'template:a:assigned_template:draft:0', title: '协作制卡' }
const review = { id: 'r', notice_key: 'template:r:submitted_template:submitted:1' }
const templates = [assigned, review]
const incident = 'slow:123'
const all = [job.notice_key, assigned.notice_key, review.notice_key, incident]
const show = (user = current) => visibleNotices([job], templates, incident, readDismissals(user))
assert.deepEqual(show().keys, all)

// Another tab has a stale snapshot when the first tab clears its item.
const before = readDismissals(current)
saveDismissals(current, before, [assigned.notice_key], all)
assert.deepEqual(show().templateNotices, [review])
saveDismissals(current, before, [incident], all)
assert.equal(show().slowKey, '')
assert.deepEqual(show().keys, [job.notice_key, review.notice_key])
saveDismissals(current, readDismissals(current), show().keys, all)
assert.deepEqual(show().keys, [])
assert.deepEqual(show(other).keys, all)
assert.equal(entries.get('omp-dismissed-notifications'), '["old:failed:0"]')
assert.doesNotMatch(entries.get(current), /private-value|协作制卡/)

const refreshed = visibleNotices([{ ...job, progress_current: 6 }], [{ ...assigned, created_at: 5 }, review], incident, readDismissals(current))
assert.deepEqual(refreshed.keys, [])
const retry = { ...job, notice_key: 'job:j:running:1:def' }
const resubmitted = { ...review, notice_key: 'template:r:submitted_template:submitted:2' }
const changed = { ...assigned, notice_key: 'template:a:assigned_template:rejected:1' }
const updated = visibleNotices([retry], [resubmitted, changed], 'slow:456', readDismissals(current))
assert.deepEqual(updated.keys, [retry.notice_key, resubmitted.notice_key, changed.notice_key, 'slow:456'])

const large = Array.from({ length: 260 }, (_, i) => ({ id: String(i), notice_key: 'template:' + i }))
const keys = visibleNotices([], large, '', new Set()).keys
saveDismissals(current, readDismissals(current), keys, keys)
saveDismissals(current, readDismissals(current), ['slow:789'], ['slow:789'])
assert.deepEqual(visibleNotices([], [...large, changed], '', readDismissals(current)).keys, [changed.notice_key])
entries.set(other, 'bad json')
assert.equal(readDismissals(other).size, 0)
localStorage.setItem = () => { throw new Error('quota') }
const fallback = saveDismissals(other, new Set(), all, all)
assert.equal(fallback.saved, false)
assert.equal(visibleNotices([job], templates, incident, fallback.keys).keys.length, 0)
console.log('Notification dismissal tests passed for accounts, tabs, versions, incidents, large queues and storage failure')
