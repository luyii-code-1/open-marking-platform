import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const compile = value =>
  ts.transpileModule(value, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText
const moduleUrl = value => `data:text/javascript;base64,${Buffer.from(value).toString('base64')}`

const qnSource = await readFile(new URL('../src/questionNumbers.ts', import.meta.url), 'utf8')
const qnUrl = moduleUrl(compile(qnSource))
const mqSource = await readFile(new URL('../src/mergeQuestions.ts', import.meta.url), 'utf8')
const mqUrl = moduleUrl(compile(mqSource).replace("'./questionNumbers'", JSON.stringify(qnUrl)))
const ssSource = await readFile(new URL('../src/subjectSections.ts', import.meta.url), 'utf8')
const ssUrl = moduleUrl(
  compile(ssSource)
    .replace("'./questionNumbers'", JSON.stringify(qnUrl))
    .replace("'./mergeQuestions'", JSON.stringify(mqUrl)),
)

const {
  isTechnologySubject,
  normalizeSubjectSections,
  parseSectionRangeInput,
  analyzeSubjectSections,
  questionSection,
} = await import(ssUrl)

// 1. Technology subject detection
assert.equal(isTechnologySubject('技术'), true)
assert.equal(isTechnologySubject(' 信息技术 '), true)
assert.equal(isTechnologySubject('通用技术'), true)
for (const name of ['高三技术', '选考技术', '技术（选考）']) assert.equal(isTechnologySubject(name), true)
assert.equal(isTechnologySubject('物理'), false)
assert.equal(isTechnologySubject(null), false)

// 2. Normalization collapses duplicates, ignores unknown keys, orders IT -> GT
assert.equal(normalizeSubjectSections(undefined), undefined)
assert.equal(normalizeSubjectSections([{ key: 'gt', label: '自定义', question_numbers: [] }]), undefined)
const normalized = normalizeSubjectSections([
  { key: 'gt', label: '自定义GT', question_numbers: ['30', 13, 13, '28.1'] },
  { key: 'it', label: '自定义IT', question_numbers: [2, 1, '26.1'] },
  { key: 'other', label: '无效', question_numbers: [99] },
])
assert.deepEqual(normalized, [
  { key: 'it', label: '信息技术', question_numbers: [1, 2, '26.1'] },
  { key: 'gt', label: '通用技术', question_numbers: [13, '28.1', 30] },
])

// Sample technology template: 1-12 IT objective, 13-25 GT objective,
// 26.1-26.2 single-box IT group (10pt), 27 IT (16pt), 28.1-28.4 GT decimals (12pt), 29 GT (12pt)
const questions = [
  ...Array.from({ length: 12 }, (_, idx) => ({ id: `q${idx + 1}`, number: idx + 1, type: 'objective', points: 2 })),
  ...Array.from({ length: 13 }, (_, idx) => ({ id: `q${idx + 13}`, number: idx + 13, type: 'objective', points: 2 })),
  {
    id: 'q26',
    number: '26.1',
    type: 'subjective',
    points: 10,
    group_items: [
      { number: '26.1', points: 5 },
      { number: '26.2', points: 5 },
    ],
  },
  { id: 'q27', number: 27, type: 'subjective', points: 16 },
  {
    id: 'q28',
    number: '28.1',
    type: 'subjective',
    points: 12,
    parts: [
      { number: '28.1', points: 3 },
      { number: '28.2', points: 3 },
      { number: '28.3', points: 3 },
      { number: '28.4', points: 3 },
    ],
  },
  { id: 'q29', number: 29, type: 'subjective', points: 12 },
]

// 3. parseSectionRangeInput: ranges, decimals, brackets, atomic expansion, invalid/missing tokens
const parsedIt = parseSectionRangeInput('1-12, 26(1), 27', questions)
assert.deepEqual(parsedIt.invalidTokens, [])
assert.deepEqual(parsedIt.missingNumbers, [])
// Picking 26(1) parses flexibly to 26.1 and expands whole atomic group 26.1, 26.2
assert.deepEqual(
  parsedIt.numbers,
  [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, '26.1', '26.2', 27],
)

const parsedGt = parseSectionRangeInput('13-25 28.1-28.4 29', questions)
assert.deepEqual(parsedGt.invalidTokens, [])
assert.deepEqual(parsedGt.missingNumbers, [])
assert.deepEqual(
  parsedGt.numbers,
  [13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, '28.1', '28.2', '28.3', '28.4', 29],
)

const parsedBad = parseSectionRangeInput('10-5, 999, abc', questions)
assert.deepEqual(parsedBad.numbers, [])
assert.deepEqual(parsedBad.invalidTokens, ['10-5', 'abc'])
assert.deepEqual(parsedBad.missingNumbers, ['999'])

// 4. analyzeSubjectSections states
// 4a. Unconfigured is optional/valid
const unconfigured = analyzeSubjectSections({ questions, subject_sections: undefined })
assert.equal(unconfigured.configured, false)
assert.equal(unconfigured.valid, true)
assert.deepEqual(unconfigured.issues, [])

// 4b. Partial (IT only, missing GT & unassigned remain) fails
const partial = analyzeSubjectSections({
  questions,
  subject_sections: [{ key: 'it', label: '信息技术', question_numbers: parsedIt.numbers }],
})
assert.equal(partial.configured, true)
assert.equal(partial.valid, false)
assert.ok(partial.issues.some(msg => msg.includes('通用技术')))
assert.ok(partial.issues.some(msg => msg.includes('未归类题号')))

// 4c. Overlap fails
const overlap = analyzeSubjectSections({
  questions,
  subject_sections: [
    { key: 'it', label: '信息技术', question_numbers: parsedIt.numbers },
    { key: 'gt', label: '通用技术', question_numbers: [12, ...parsedGt.numbers] },
  ],
})
assert.equal(overlap.valid, false)
assert.deepEqual(overlap.overlapNumbers, [12])

// 4d. Splitting atomic group / multi-part question across IT and GT fails
const splitGroup = analyzeSubjectSections({
  questions,
  subject_sections: [
    {
      key: 'it',
      label: '信息技术',
      question_numbers: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, '26.1', 27],
    },
    {
      key: 'gt',
      label: '通用技术',
      question_numbers: ['26.2', ...parsedGt.numbers],
    },
  ],
})
assert.equal(splitGroup.valid, false)
assert.ok(splitGroup.splitGroupLabels.length >= 1)

// 4e. Unknown question number fails
const unknownNum = analyzeSubjectSections({
  questions,
  subject_sections: [
    { key: 'it', label: '信息技术', question_numbers: [...parsedIt.numbers, 88] },
    { key: 'gt', label: '通用技术', question_numbers: parsedGt.numbers },
  ],
})
assert.equal(unknownNum.valid, false)
assert.deepEqual(unknownNum.unknownNumbers.it, [88])

// 4f. Full valid split (IT = 24+10+16 = 50, GT = 26+12+12 = 50)
const validSplit = analyzeSubjectSections({
  questions,
  subject_sections: [
    { key: 'it', label: '信息技术', question_numbers: parsedIt.numbers },
    { key: 'gt', label: '通用技术', question_numbers: parsedGt.numbers },
  ],
})
assert.equal(validSplit.configured, true)
assert.equal(validSplit.valid, true)
assert.deepEqual(validSplit.issues, [])
assert.equal(validSplit.sections.it.points, 50)
assert.equal(validSplit.sections.gt.points, 50)

// 5. questionSection lookup
const validTpl = {
  subject_sections: [
    { key: 'it', label: '信息技术', question_numbers: parsedIt.numbers },
    { key: 'gt', label: '通用技术', question_numbers: parsedGt.numbers },
  ],
}
assert.deepEqual(questionSection(validTpl, questions[0]), { key: 'it', label: '信息技术' })
assert.deepEqual(questionSection(validTpl, questions[25]), { key: 'it', label: '信息技术' })
assert.deepEqual(questionSection(validTpl, questions[27]), { key: 'gt', label: '通用技术' })
assert.equal(questionSection({ subject_sections: undefined }, questions[0]), null)

console.log('test-subject-sections: all assertions passed')
