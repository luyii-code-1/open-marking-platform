import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const compile = value =>
  ts.transpileModule(value, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText
const moduleUrl = value => `data:text/javascript;base64,${Buffer.from(value).toString('base64')}`

const qnSource = await readFile(new URL('../src/questionNumbers.ts', import.meta.url), 'utf8')
const qnUrl = moduleUrl(compile(qnSource))
const rtfSource = await readFile(new URL('../src/richTextFormat.ts', import.meta.url), 'utf8')
const rtfUrl = moduleUrl(compile(rtfSource))
const smartSource = await readFile(new URL('../src/richTextSmart.ts', import.meta.url), 'utf8')
const smartUrl = moduleUrl(compile(smartSource).replace("'./richTextFormat'", JSON.stringify(rtfUrl)))
const fbSource = await readFile(new URL('../src/fillBlankFormat.ts', import.meta.url), 'utf8')
const fbUrl = moduleUrl(
  compile(fbSource)
    .replace("'./questionNumbers'", JSON.stringify(qnUrl))
    .replace("'./richTextSmart'", JSON.stringify(smartUrl)),
)

const { estimatePrefixWidthPt } = await import(smartUrl)
const {
  formatSubLabel,
  formatContLabel,
  makeBlankCard,
  makeTextCard,
  makePureLineCard,
  createInitialBlankTree,
  computeTreeLabels,
  buildTreeFillBlankHtml,
  autoPackBlankRows,
  buildContinuousGroupHtml,
  extractBlankTreeQuestionNumbers,
} = await import(fbUrl)

assert.equal(formatSubLabel(0, 'half_paren', 1), '(1)')
assert.equal(formatSubLabel(2, 'circle', 1), '③')
assert.equal(formatContLabel(56, 'dot'), '56.\u00A0')
assert.equal(formatContLabel('1.2', 'dot'), '1.2\u00A0')

// 1. Hierarchical mode: 1.(1)__(2)__ with hanging indent on 2nd row
const treeHier = createInitialBlankTree({ number: 1 })
assert.equal(treeHier.mode, 'hierarchical')
assert.equal(treeHier.groups[0].titlePrefix, '1.')
treeHier.groups[0].rows.push({ id: 'r2', cards: [makeBlankCard(30)] })
const labelsHier = computeTreeLabels(treeHier)
assert.deepEqual([...labelsHier.values()], ['(1)', '(2)', '(3)'])
const htmlHier = buildTreeFillBlankHtml(treeHier, 9)
assert.match(htmlHier, /1\.\(1\).*\(2\)/)
assert.match(htmlHier, /text-indent:\s*-/)
assert.match(htmlHier, /\(3\)/)

// 2. Continuous mode (auto-packed into rows by available width & keeps number glued with &nbsp;)
const treeCont = createInitialBlankTree({
  number: 22,
  group_items: Array.from({ length: 11 }, (_, i) => ({ id: `q${i}`, number: 22 + i, points: 1.5 })),
}, 186, 9)
assert.equal(treeCont.mode, 'continuous')
assert.equal(treeCont.startNumber, 22)
assert.ok(treeCont.groups[0].rows.length >= 2, '22-32 should pack into >=2 rows on A4 width')

const packedHtml = buildContinuousGroupHtml(
  Array.from({ length: 11 }, (_, i) => 22 + i),
  186,
  9,
  24,
)
assert.ok((packedHtml.match(/<p\b/g) || []).length >= 2, 'buildContinuousGroupHtml should emit multiple <p> rows')
assert.match(packedHtml, /27\.&nbsp;<span data-answer-line="24"/)

// 3. Dotted mode (1.1 __ 1.2 __)
const treeDotted = createInitialBlankTree({ number: '2.1' })
assert.equal(treeDotted.mode, 'dotted')
const htmlDotted = buildTreeFillBlankHtml(treeDotted, 9)
assert.match(htmlDotted, /2\.1&nbsp;<span/)
assert.match(htmlDotted, /2\.2&nbsp;<span/)
assert.match(htmlDotted, /2\.3&nbsp;<span/)

// 4. Auto-detection of question numbers for grouping prompt
assert.deepEqual(extractBlankTreeQuestionNumbers(treeCont), {
  numbers: [22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32],
  majorNumbers: [],
})

const multiHierTree = autoPackBlankRows({
  mode: 'hierarchical',
  startNumber: 33,
  contStyle: 'dot',
  subStyle: 'half_paren',
  defaultLengthMm: 26,
  lineHeightPt: 26,
  afterPt: 4,
  hangIndent: true,
  groups: [
    { id: 'g33', titlePrefix: '33.', rows: [{ id: 'r1', cards: [makeBlankCard(26), makeBlankCard(26), makeBlankCard(26)] }] },
    { id: 'g34', titlePrefix: '34.', rows: [{ id: 'r2', cards: [makeBlankCard(26), makeBlankCard(26), makeBlankCard(26)] }] },
    { id: 'g35', titlePrefix: '35.', rows: [{ id: 'r3', cards: [makeBlankCard(26)] }] },
  ],
}, 186, 9)
assert.deepEqual(extractBlankTreeQuestionNumbers(multiHierTree), {
  numbers: ['33.1', '33.2', '33.3', '34.1', '34.2', '34.3', '35.1'],
  majorNumbers: [33, 34, 35],
})

// 5. Hanging indent width precision: "34." at 13pt and "1." at 9pt must match proportional glyph width
const hang34 = estimatePrefixWidthPt('34.', 13, 0)
assert.ok(hang34 >= 16 && hang34 <= 19, `expected 34. at 13pt in [16,19], got ${hang34}`)
const hang1 = estimatePrefixWidthPt('1.', 9, 0)
assert.ok(hang1 >= 6 && hang1 < 9, `expected 1. at 9pt < 9pt, got ${hang1}`)

const tree34 = {
  mode: 'hierarchical',
  startNumber: 34,
  contStyle: 'dot',
  subStyle: 'half_paren',
  defaultLengthMm: 26,
  lineHeightPt: 26,
  afterPt: 4,
  fontSizePt: 13,
  hangIndent: true,
  groups: [
    {
      id: 'g34',
      titlePrefix: '34.',
      rows: [
        { id: 'r1', cards: [makeBlankCard(26), makeBlankCard(26)] },
        { id: 'r2', cards: [makeBlankCard(26)] },
      ],
    },
  ],
}
const html34 = buildTreeFillBlankHtml(tree34, 13)
assert.match(html34, new RegExp(`margin-left: ${hang34}pt; text-indent: -${hang34}pt`))
assert.match(html34, new RegExp(`margin-left: ${hang34}pt">\\(3\\)`))

// 6. Text cards & pure line cards do not consume auto-numbering and default lineHeightPt is 30
const mixedTree = createInitialBlankTree({ number: 5 })
assert.equal(mixedTree.lineHeightPt, 30)
mixedTree.groups[0].rows[0].cards.splice(1, 0, makeTextCard('或'), makePureLineCard(20))
const mixedLabels = computeTreeLabels(mixedTree)
assert.equal(mixedLabels.get(mixedTree.groups[0].rows[0].cards[0].id), '(1)')
assert.equal(mixedLabels.get(mixedTree.groups[0].rows[0].cards[1].id), '')
assert.equal(mixedLabels.get(mixedTree.groups[0].rows[0].cards[2].id), '')
assert.equal(mixedLabels.get(mixedTree.groups[0].rows[0].cards[3].id), '(2)')
const mixedHtml = buildTreeFillBlankHtml(mixedTree, 9)
assert.match(mixedHtml, /5\.\(1\)<span data-answer-line="26"/)
assert.match(mixedHtml, /或/)
assert.match(mixedHtml, /<span data-answer-line="20"/)
assert.match(mixedHtml, /\(2\)<span data-answer-line="26"/)
assert.deepEqual(extractBlankTreeQuestionNumbers(mixedTree), {
  numbers: ['5.1', '5.2'],
  majorNumbers: [5],
})

console.log('test-fill-blank-tree OK')
