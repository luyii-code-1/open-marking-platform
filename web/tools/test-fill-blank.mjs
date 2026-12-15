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
  createInitialBlankTree,
  inlineGapHtml,
  makeBlankCard,
} = await import(fbUrl)

assert.equal(inlineGapHtml(0), '')
assert.equal(
  inlineGapHtml(12),
  '<span data-inline-gap="12" style="width: 12mm" contenteditable="false" aria-label="12毫米元素间距">&nbsp;</span>',
)

const init = createInitialBlankTree({ number: 17 }, 180, 8)
assert.equal(init.itemGapMm, 4)

const c1 = makeBlankCard(20)
const c2 = makeBlankCard(20)
const c3 = makeBlankCard(20)
c1.gapAfterMm = 15
const cfg = {
  ...init,
  itemGapMm: 6,
  groups: [
    {
      id: 'g1',
      titlePrefix: '17.',
      rows: [{ id: 'r1', cards: [c1, c2, c3] }],
    },
  ],
}

const html = buildTreeFillBlankHtml(cfg, 8)
assert.ok(html.includes('data-inline-gap="15"'), 'Custom gap between card 1 and card 2 should emit 15mm inline gap')
assert.ok(html.includes('data-inline-gap="6"'), 'Fallback global gap between card 2 and card 3 should emit 6mm inline gap')

const wideGapPacked = autoPackBlankRows(
  {
    ...cfg,
    itemGapMm: 50,
    groups: [
      {
        id: 'g1',
        titlePrefix: '17.',
        rows: [{ id: 'r1', cards: [makeBlankCard(30), makeBlankCard(30), makeBlankCard(30)] }],
      },
    ],
  },
  100,
  8,
)
assert.ok(wideGapPacked.groups[0].rows.length >= 2, 'Auto pack should wrap rows when itemGapMm widens horizontal footprint')

console.log('FillBlankFormat inline gap and auto-pack tests passed')
