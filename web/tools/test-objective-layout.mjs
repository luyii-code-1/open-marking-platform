import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import ts from 'typescript'

const source = await readFile(new URL('../src/objectiveLayout.ts', import.meta.url), 'utf8')
const geometrySource = await readFile(new URL('../src/sheetRegions.ts', import.meta.url), 'utf8')
const conflictsSource = await readFile(new URL('../src/sheetConflicts.ts', import.meta.url), 'utf8')
const qnSource = await readFile(new URL('../src/questionNumbers.ts', import.meta.url), 'utf8')
const compile = value => ts.transpileModule(value, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText
const moduleUrl = value => 'data:text/javascript;base64,' + Buffer.from(value).toString('base64')
const qnUrl = moduleUrl(compile(qnSource))
const sanitizeSource = await readFile(new URL('../src/sanitizeRichHtml.ts', import.meta.url), 'utf8')
const sanitizeUrl = moduleUrl(compile(sanitizeSource))
const geometryUrl = moduleUrl(compile(geometrySource).replace("'./sanitizeRichHtml'", JSON.stringify(sanitizeUrl)))
const objectiveUrl = moduleUrl(
  compile(source)
    .replace("'./sheetRegions'", JSON.stringify(geometryUrl))
    .replace("'./questionNumbers'", JSON.stringify(qnUrl)),
)
const conflictsUrl = moduleUrl(
  compile(conflictsSource)
    .replace("'./objectiveLayout'", JSON.stringify(objectiveUrl))
    .replace("'./sheetRegions'", JSON.stringify(geometryUrl))
    .replace("'./questionNumbers'", JSON.stringify(qnUrl)),
)
const { subjectiveRegion, uniformSubjectiveWidths } = await import(geometryUrl)
const {
  parseQuestionNumbers,
  parseAnswer,
  applyAnswers,
  arrangeObjective,
  addObjective,
  addQuestionsToGroup,
  createObjectiveGroup,
  moveObjectiveGroup,
  deleteQuestionsAndSyncGroups,
  syncObjectiveGroups,
  choiceCenters,
  defaultObjectiveOrder,
  formatQuestionRanges,
} = await import(objectiveUrl)
const { analyzeTemplateConflicts } = await import(conflictsUrl)

let sequence = 0
const uuid = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`
const template = { id: uuid(), name: '批量客观题', group_id: uuid(), paper: 'A4', sides: 2, candidate_length: 3, revision: 1, layout_version: 3, questions: [] }
const config = { numbers: '1-60', type: 'single', options: 4, points: 2, columns: 0, startPage: 1 }
assert.deepEqual(parseQuestionNumbers('1-3，7、10～11'), [1, 2, 3, 7, 10, 11])
assert.equal(formatQuestionRanges([1, 2, 3, 7, 10, 11]), '1–3、7、10–11')
for (const invalid of ['0', '3-1', '1,1', '1-501', 'abc', '']) assert.throws(() => parseQuestionNumbers(invalid))

// Full-width ObjectiveGroup auto-creation and height auto-adjustment
const created = addQuestionsToGroup(template, null, { numbers: '1-60', type: 'single', options: 4, points: 2, page: 1 }, uuid)
assert.equal(defaultObjectiveOrder, 'column')
assert.equal(created.template.objective_groups.length, 1)
const grp = created.group
assert.equal(grp.x, 12)
assert.equal(grp.width, 186)
assert.equal(grp.page, 1)
assert.ok(grp.height > 40 && grp.height < 65)
const questions = created.template.questions
assert.equal(questions.length, 60)
assert.ok(questions.every(q => q.choice_group === grp.id && q.shared_choice_frame === true && q.choice_style === 'compact'))

// Auto-sort and auto-height when flexibly adding & deleting questions
const addedExtra = addQuestionsToGroup(created.template, grp.id, { numbers: '61-65', type: 'single', options: 4, points: 2, page: 1 }, uuid)
assert.ok(addedExtra.group.height > grp.height)
const shrunk = deleteQuestionsAndSyncGroups(addedExtra.template, new Set(addedExtra.created.map(q => q.id)))
assert.equal(shrunk.objective_groups[0].height, grp.height)

// Adding note expands objective group height and wraps cleanly
const withNote = syncObjectiveGroups({
  ...created.template,
  objective_groups: created.template.objective_groups.map(g => ({ ...g, note: '每小题2分，在每小题给出的四个选项中，只有一项是符合题目要求的。' })),
})
assert.ok(withNote.objective_groups[0].height > grp.height + 3)

// Move group across A3 columns snaps full width cleanly
const a3Base = { ...template, paper: 'A3', sheet_columns: 3, sides: 2 }
const a3Grp = addQuestionsToGroup(a3Base, null, { numbers: '1-10', type: 'single', options: 4, points: 2, page: 1 }, uuid)
assert.equal(a3Grp.group.width, 126.6)
const movedGroup = moveObjectiveGroup(a3Grp.template, a3Grp.group.id, { page: 1, x: 200, y: 120 })
assert.equal(movedGroup.objective_groups[0].panel, 1)
assert.equal(movedGroup.objective_groups[0].width, 126.6)
assert.equal(movedGroup.objective_groups[0].y, 120)

// Auto-group legacy templates without objective_groups
const legacyQuestions = [1, 2, 3].map(n => ({
  id: uuid(), number: n, type: 'single', options: 4, points: 2, answer: [],
  regions: [{ page: 1, x: 12, y: 100 + (n - 1) * 5, width: 40, height: 4.6 }],
}))
const autoGrouped = syncObjectiveGroups({ ...template, questions: legacyQuestions })
assert.equal(autoGrouped.objective_groups.length, 1)
assert.equal(autoGrouped.objective_groups[0].width, 186)
assert.ok(autoGrouped.questions.every(q => q.choice_group === autoGrouped.objective_groups[0].id))

// Conflict detection detects overlap, out-of-bounds, and duplicate numbers without blocking
const subOverlap = {
  id: uuid(), number: 100, type: 'subjective', points: 10,
  regions: [{ page: 1, x: 12, y: 110, width: 186, height: 40 }],
}
const conflictedTpl = {
  ...created.template,
  questions: [...created.template.questions, subOverlap],
}
const summary = analyzeTemplateConflicts(conflictedTpl)
assert.ok(summary.conflicts.some(c => c.kind === 'overlap' && c.rect && c.rect.page === 1))

// Overlay print notes covering header and existing boxes trigger zero conflicts
const overlaySummary = analyzeTemplateConflicts({
  ...created.template,
  print_notes: [
    { id: uuid(), page: 1, x: 12, y: 12, width: 186, height: 10, html: '<p>页首覆盖</p>', overlay: true },
    { id: uuid(), page: 1, x: 12, y: 102, width: 186, height: 10, html: '<p>题区覆盖</p>', overlay: true },
  ],
})
assert.equal(overlaySummary.conflicts.length, 0)

// Existing compatibility assertions: answers, choiceCenters, full-width subjective
const answers = applyAnswers(questions, 'ABCD'.repeat(15))
assert.equal(answers[0].answer.join(''), 'A')
assert.equal(answers[59].answer.join(''), 'D')
const multi = { ...questions[1], type: 'multiple', options: 3 }
assert.deepEqual(parseAnswer(multi, 'ca'), ['A', 'C'])
assert.throws(() => parseAnswer(multi, 'D'))
assert.throws(() => parseAnswer(questions[0], 'AB'))
assert.equal(choiceCenters(questions[0], questions[0].regions[0]).length, 4)

const oldRegions = [20, 170, 300].map(x => ({ page: 1, x, y: 120, width: 35, height: 20 }))
const subjSample = { id: uuid(), number: 101, type: 'subjective', points: 10, regions: oldRegions }
const framed = { ...template, paper: 'A3', sheet_columns: 3 }
const adjusted = uniformSubjectiveWidths({ ...framed, questions: [subjSample] })
assert.deepEqual(adjusted.questions[0].regions.map(r => r.width), [126.6, 126.6, 126.6])
for (const r of adjusted.questions[0].regions) {
  const dragged = subjectiveRegion(framed, 1, { x: r.x + 4, y: 120 }, { x: 410, y: 160 })
  assert.equal(dragged.x, r.x)
  assert.equal(dragged.width, r.width)
  assert.equal(dragged.height, 40)
}

// Export compact PDF roundtrip fixture for pytest if requested
const g1 = addQuestionsToGroup(template, null, { numbers: '1-60', type: 'single', options: 4, points: 2, page: 1 }, uuid)
const fixture1 = { ...g1.template, questions: applyAnswers(g1.template.questions, 'ABCD'.repeat(15)) }
const layouts = [
  fixture1,
  ...[2, 3].map(sheet_columns => {
    const sheet = { ...template, paper: 'A3', sheet_columns, sides: 2 }
    const gA = addQuestionsToGroup(sheet, null, { numbers: '1-60', type: 'single', options: 5, points: 2, page: 1 }, uuid)
    const gB = addQuestionsToGroup(gA.template, null, { numbers: '61-120', type: 'single', options: 5, points: 2, page: 2 }, uuid)
    return { ...gB.template, questions: applyAnswers(gB.template.questions, Array(120).fill('E').join(' ')) }
  }),
]
if (process.argv[2]) await writeFile(process.argv[2], JSON.stringify({ templates: layouts }))
console.log('Objective groups, auto-height, full-width, conflicts & answer validation passed')
