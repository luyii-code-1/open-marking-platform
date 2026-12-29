import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

async function loadTs(relPath, overrides = {}) {
  let code = await readFile(new URL(relPath, import.meta.url), 'utf8')
  for (const [from, to] of Object.entries(overrides)) {
    code = code.replaceAll(from, to)
  }
  const { outputText } = ts.transpileModule(code, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  })
  return `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
}

const qNumUrl = await loadTs('../src/questionNumbers.ts')
const rtFormatUrl = await loadTs('../src/richTextFormat.ts')
const rtSmartUrl = await loadTs('../src/richTextSmart.ts', {
  "'./richTextFormat'": `'${rtFormatUrl}'`,
})
const fbUrl = await loadTs('../src/fillBlankFormat.ts', {
  "'./questionNumbers'": `'${qNumUrl}'`,
  "'./richTextSmart'": `'${rtSmartUrl}'`,
})

const {
  autoPackBlankRows,
  buildTreeFillBlankHtml,
  computeTreeLabels,
  createInitialBlankTree,
  extractBlankTreeQuestionNumbers,
  inlineGapHtml,
  makeBlankCard,
  makeGapCard,
} = await import(fbUrl)

assert.equal(inlineGapHtml(0), '')
assert.equal(
  inlineGapHtml(12),
  '<span data-inline-gap="12" style="width: 12mm" contenteditable="false" aria-label="12毫米元素间距">&nbsp;</span>',
)

const init = createInitialBlankTree({ number: 17 }, 180, 8)
assert.equal(init.itemGapMm, 8)

const defaultHtml = buildTreeFillBlankHtml(init, 8)
assert.ok(defaultHtml.includes('data-inline-gap="8"'), 'Default adjacent blanks should emit 8mm horizontal gap')

// Draggable gap placeholder cards render inline gaps without consuming question numbers or doubling default gap
const c1 = makeBlankCard(20)
const g1 = makeGapCard(15)
const c2 = makeBlankCard(20)
const g2 = makeGapCard(6)
const c3 = makeBlankCard(20)
const cfg = {
  ...init,
  groups: [
    {
      id: 'g1',
      titlePrefix: '17.',
      rows: [{ id: 'r1', cards: [c1, g1, c2, g2, c3] }],
    },
  ],
}

const labels = computeTreeLabels(cfg)
assert.equal(labels.get(c1.id), '(1)')
assert.equal(labels.get(g1.id), '')
assert.equal(labels.get(c2.id), '(2)')
assert.equal(labels.get(g2.id), '')
assert.equal(labels.get(c3.id), '(3)')
assert.deepEqual(extractBlankTreeQuestionNumbers(cfg).numbers, ['17.1', '17.2', '17.3'])

const html = buildTreeFillBlankHtml(cfg, 8)
assert.ok(html.includes('data-inline-gap="15"'), 'Gap card 1 should emit 15mm inline gap')
assert.ok(html.includes('data-inline-gap="6"'), 'Gap card 2 should emit 6mm inline gap')
assert.ok(!html.includes('data-inline-gap="8"'), 'Explicit gap cards should not double up with default itemGapMm')

// Auto-pack accounts for gap card widths
const wideGapPacked = autoPackBlankRows(
  {
    ...cfg,
    groups: [
      {
        id: 'g1',
        titlePrefix: '17.',
        rows: [{ id: 'r1', cards: [makeBlankCard(30), makeGapCard(50), makeBlankCard(30)] }],
      },
    ],
  },
  100,
  8,
)
assert.ok(wideGapPacked.groups[0].rows.length >= 2, 'Auto pack should wrap rows when gap cards widen horizontal footprint')

console.log('FillBlankFormat gap placeholder cards and auto-pack tests passed')
