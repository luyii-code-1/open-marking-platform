import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const bundle = await build({
  stdin: {
    contents: "export * from './teacherTemplateSync.ts'; export * from './sheetEditing.ts'",
    resolveDir: fileURLToPath(new URL('../src/', import.meta.url)),
  },
  bundle: true, format: 'esm', platform: 'node', write: false,
})
const { TeacherDraft, teacherChanges, editSheetText, promptForRegion, planQuestionMerge } =
  await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const first = { id: 'a', number: 1, type: 'single', points: 2, answer: [] }
const second = { id: 'b', number: 2, type: 'single', points: 2, answer: [] }
const card = { id: 'shared', version: 1, can_edit: true, status: 'draft', grade_name: '高一', tags: ['周测'], target_project_id: 'proj-1',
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
left.edit({ questions: [{ ...first, points: 4 }, second], grade_name: '高二', tags: ['周测', '限时'] })
right.edit({ questions: [first, { ...second, answer: ['A'] }], target_project_id: 'proj-2' })
right.receive(save(left, 2))
assert.equal(right.dirty, true)
assert.equal(right.value.questions[0].points, 4)
assert.equal(right.value.grade_name, '高二')
assert.deepEqual(right.value.tags, ['周测', '限时'])
assert.equal(right.value.target_project_id, 'proj-2')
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
assert.equal(left.value.grade_name, '高二')
assert.equal(left.value.target_project_id, 'proj-2')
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
const area = { page: 1, x: 34, y: 130, width: 44, height: 20 }
const subjective = number => ({ id: 'q' + number, number, type: 'subjective', points: 5,
  regions: [{ ...area, y: 100 + 25 * number }] })
const makeCard = (questions, extra = {}) => ({ ...card,
  definition: { ...card.definition, paper: 'A4', sides: 2, questions, ...extra } })

for (const count of [2, 3]) {
  const parts = Array.from({ length: count }, (_, i) => ({ content_html: 'original ' + i }))
  const regions = parts.map((_, i) => ({ ...area, y: area.y + i * 25, print_part: i + 1 }))
  const source = makeCard([{ ...subjective(1), print_parts: parts, regions }])
  for (let index = 0; index < count; index++) {
    const draft = new TeacherDraft(source)
    const target = { kind: 'question', id: 'q1', index }
    draft.edit(editSheetText(draft.value, target, 'edited'))
    const reopened = new TeacherDraft(structuredClone(save(draft, 2)))
    const [q] = reopened.value.questions
    assert.equal(q.content_html, undefined)
    for (const [i, region] of q.regions.entries()) {
      assert.equal(promptForRegion(q, i).content_html, i === index ? 'edited' : parts[i].content_html)
      assert.equal(q.print_parts[region.print_part - 1].content_html, promptForRegion(q, i).content_html)
    }
  }
  for (const invalid of [0, -1, count + 1, undefined, 1.5]) {
    const sheet = structuredClone(source.definition)
    sheet.questions[0].regions[0].print_part = invalid
    assert.equal(editSheetText(sheet, { kind: 'question', id: 'q1', index: 0 }, 'wrong'), undefined)
  }
}

const standalone = [1, 2, 3].map(subjective)
const author = new TeacherDraft(makeCard(standalone))
const plan = planQuestionMerge(author.value, ['q1', 'q2'])
const changed = [standalone[0], standalone[1], { ...standalone[2], points: 10 }, subjective(4)]
author.receive({ ...makeCard(changed), version: 2 })
author.edit({ questions: plan.apply(author.value) })
const saved = save(author, 3).definition
assert.deepEqual(saved.questions.map(q => [q.id, q.points]), [['q1', 10], ['q3', 10], ['q4', 5]])
const editedPart = editSheetText(saved, { kind: 'question', id: 'q1', index: 1 }, 'second')
assert.equal(editedPart.questions[0].parts[1].content_html, 'second')
assert.equal(editedPart.questions[0].parts[0].content_html, undefined)
for (const questions of [standalone.slice(1), [{ ...standalone[0], points: 8 }, ...standalone.slice(1)]]) {
  const draft = new TeacherDraft(makeCard(standalone))
  const pending = planQuestionMerge(draft.value, ['q1', 'q2'])
  draft.receive({ ...makeCard(questions), version: 2 })
  assert.equal(pending.apply(draft.value), undefined)
  assert.equal(draft.dirty, false)
}

for (const paper of ['A4', 'A3']) {
  const back = { ...area, page: 2, x: paper === 'A3' ? 270 : 85, width: 63 }
  const regions = [area, back]
  const external_sheet = { version: 1, mode: 'blank', pages: { 1: { anchors: [] }, 2: { anchors: [] } } }
  const source = makeCard([{ ...subjective(1), regions }], { paper, external_sheet, auto_subjective_layout: true })
  const draft = new TeacherDraft(source)
  assert.deepEqual(draft.value.questions[0].regions, regions)
  assert.equal(draft.value.auto_subjective_layout, false)
  draft.edit({ description: 'description only' })
  assert.deepEqual(teacherChanges(draft.value).definition.questions[0].regions, regions)
  const latest = structuredClone(source)
  latest.definition.questions[0].regions[1].width = 61
  draft.receive({ ...latest, version: 2 })
  const reopened = new TeacherDraft(structuredClone(save(draft, 3)))
  assert.deepEqual(reopened.value.questions, latest.definition.questions)
  assert.deepEqual(reopened.value.external_sheet, external_sheet)
  assert.equal(reopened.value.description, 'description only')
}
console.log('Teacher card sync, prompt editing, merge confirmation and external sheet geometry passed')
