import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/teacherTemplateSync.ts', import.meta.url))],
  bundle: true, format: 'esm', platform: 'node', write: false,
})
const { TeacherDraft, teacherChanges } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const first = { id: 'a', number: 1, type: 'single', points: 2, answer: [] }
const second = { id: 'b', number: 2, type: 'single', points: 2, answer: [] }
const card = { id: 'shared', version: 1, can_edit: true, status: 'draft',
  definition: { name: '技术', questions: [first, second] } }
const left = new TeacherDraft(card)
const right = new TeacherDraft(card)
function save(draft, version) {
  const sent = draft.value
  const row = { ...draft.row, ...teacherChanges(sent), version }
  draft.acknowledge(sent, row)
  assert.equal(draft.dirty, false)
  return row
}
left.edit({ questions: [{ ...first, points: 4 }, second] })
right.edit({ questions: [first, { ...second, answer: ['A'] }] })
right.receive(save(left, 2))
assert.equal(right.dirty, true)
assert.equal(right.value.questions[0].points, 4)
assert.deepEqual(right.value.questions[1].answer, ['A'])
left.receive(save(right, 3))
assert.deepEqual(left.value, right.value)
left.edit({ name: '本地标题', description: '说明' })
right.edit({ name: '远端标题', subject_name: '技术' })
left.receive(save(right, 4))
assert.deepEqual(left.conflicts.map(c => c.path), [['name']])
assert.equal(left.value.name, '本地标题')
left.resolve({ [left.conflicts[0].key]: 'server' })
assert.equal(left.value.subject_name, '技术')
assert.equal(left.value.name, '远端标题')
assert.equal(left.value.description, '说明')
const sent = left.value
left.edit({ description: '保存请求发出后继续编辑' })
left.acknowledge(sent, { ...left.row, ...teacherChanges(sent), version: 5 })
assert.equal(left.dirty, true)
assert.equal(left.value.description, '保存请求发出后继续编辑')
left.receive(card)
assert.equal(left.row.version, 5)
left.receive({ ...left.row, version: 6, can_edit: false, status: 'submitted' })
left.edit({ description: '锁定后修改' })
assert.equal(teacherChanges(left.value).description, '保存请求发出后继续编辑')
left.discard()
assert.equal(left.dirty, false)
assert.equal(left.value.description, '说明')
console.log('Teacher card merge, conflict, in-flight edits and locking passed')
