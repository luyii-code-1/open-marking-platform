import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const compile = value =>
  ts.transpileModule(value, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText
const moduleUrl = value => `data:text/javascript;base64,${Buffer.from(value).toString('base64')}`

const rtfSource = await readFile(new URL('../src/richTextFormat.ts', import.meta.url), 'utf8')
const rtfUrl = moduleUrl(compile(rtfSource))
const smartSource = await readFile(new URL('../src/richTextSmart.ts', import.meta.url), 'utf8')
const smartUrl = moduleUrl(compile(smartSource).replace("'./richTextFormat'", JSON.stringify(rtfUrl)))
const fbSource = await readFile(new URL('../src/fillBlankFormat.ts', import.meta.url), 'utf8')
const fbUrl = moduleUrl(compile(fbSource).replace("'./richTextSmart'", JSON.stringify(smartUrl)))

const {
  formatSubLabel,
  formatContLabel,
  makeBlankCard,
  createInitialBlankTree,
  computeTreeLabels,
  buildTreeFillBlankHtml,
} = await import(fbUrl)

assert.equal(formatSubLabel(0, 'half_paren', 1), '(1)')
assert.equal(formatSubLabel(2, 'circle', 1), '③')
assert.equal(formatContLabel(56, 'dot'), '56.')
assert.equal(formatContLabel('1.2', 'dot'), '1.2 ')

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

// 2. Continuous mode (e.g. English fill-in-the-blanks 56. __ 57. __)
const treeCont = createInitialBlankTree({
  number: 56,
  group_items: [
    { id: 'a', number: 56, points: 1.5 },
    { id: 'b', number: 57, points: 1.5 },
    { id: 'c', number: 58, points: 1.5 },
    { id: 'd', number: 59, points: 1.5 },
  ],
})
assert.equal(treeCont.mode, 'continuous')
assert.equal(treeCont.startNumber, 56)
const htmlCont = buildTreeFillBlankHtml(treeCont, 9)
assert.match(htmlCont, /56\..*57\..*58\./)
assert.match(htmlCont, /59\./)

// 3. Dotted mode (1.1 __ 1.2 __)
const treeDotted = createInitialBlankTree({ number: '2.1' })
assert.equal(treeDotted.mode, 'dotted')
const htmlDotted = buildTreeFillBlankHtml(treeDotted, 9)
assert.match(htmlDotted, /2\.1 /)
assert.match(htmlDotted, /2\.2 /)
assert.match(htmlDotted, /2\.3 /)

console.log('test-fill-blank-tree OK')
