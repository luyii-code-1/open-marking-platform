import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const compile = value =>
  ts.transpileModule(value, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText
const moduleUrl = value => `data:text/javascript;base64,${Buffer.from(value).toString('base64')}`

const qnSource = await readFile(new URL('../src/questionNumbers.ts', import.meta.url), 'utf8')
const {
  normalizeQuestionNumber,
  parseFlexibleQuestionNumber,
  isValidQuestionNumber,
  questionSortKey,
  compareQuestionNumbers,
  nextQuestionNumber,
  formatQuestionRanges,
  parseQuestionNumbers,
  extractEmbeddedNumber,
  majorQuestionGroup,
} = await import(moduleUrl(compile(qnSource)))

// 1. Canonical normalization & flexible 26(1) parsing
assert.equal(normalizeQuestionNumber(1), 1)
assert.equal(normalizeQuestionNumber('1.1'), '1.1')
assert.equal(normalizeQuestionNumber(' 2．10 '), '2.10')
assert.equal(normalizeQuestionNumber('01.02'), '1.2')
assert.equal(normalizeQuestionNumber('26(1)'), null)
assert.equal(parseFlexibleQuestionNumber('26(1)'), '26.1')
assert.equal(parseFlexibleQuestionNumber('26（2）（1）'), '26.2.1')
assert.equal(isValidQuestionNumber(26), true)
assert.equal(isValidQuestionNumber('26.1'), true)
assert.equal(isValidQuestionNumber('26(1)'), false)

// 2. Natural hierarchical sorting (1 < 1.1 < 1.2 < 1.10 < 2)
const unsorted = ['2', '1.10', '1.2', 1, '1.1', '26.1', 26]
const sorted = [...unsorted].sort(compareQuestionNumbers)
assert.deepEqual(sorted, [1, '1.1', '1.2', '1.10', '2', 26, '26.1'])
assert.deepEqual(questionSortKey('26.10.2'), [26, 10, 2])
assert.equal(nextQuestionNumber(['1.1', '26.3']), 27)

// 3. Range formatting & parsing for integer and dotted decimals
assert.equal(formatQuestionRanges([1, 2, 3, '5.1', '5.2', '5.3', '5.5']), '1–3、5.1–5.3、5.5')
assert.deepEqual(parseQuestionNumbers('1.1-1.4, 2, 26(1)'), ['1.1', '1.2', '1.3', '1.4', 2, '26.1'])

// 4. Embedded number extraction & major question auto-grouping
assert.deepEqual(extractEmbeddedNumber('26 (1) 说明文字'), { number: '26.1', rest: '说明文字' })
assert.deepEqual(extractEmbeddedNumber('2.1 实验探究'), { number: '2.1', rest: '实验探究' })
assert.deepEqual(extractEmbeddedNumber('满分12分'), { number: null, rest: '满分12分' })
assert.deepEqual(majorQuestionGroup({ number: '26.2', note: '' }), { major: 26, label: '第 26 题', isSub: true })
assert.deepEqual(majorQuestionGroup({ number: 28, note: '26 (1)' }), { major: 26, label: '第 26 题', isSub: true })

console.log('test-question-numbers OK')
