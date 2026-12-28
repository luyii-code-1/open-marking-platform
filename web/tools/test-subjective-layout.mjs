import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import ts from 'typescript'

async function moduleUrl(name, replacements = {}) {
  let source = await readFile(new URL('../src/' + name, import.meta.url), 'utf8')
  for (const [spec, target] of Object.entries(replacements)) {
    source = source.replaceAll(`'${spec}'`, `'${target}'`).replaceAll(`"${spec}"`, `"${target}"`)
  }
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } })
  return `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
}
const sanitizeUrl = await moduleUrl('sanitizeRichHtml.ts')
const { subjectiveRegion, measureHtmlHeightMm } = await import(await moduleUrl('sheetRegions.ts', { './sanitizeRichHtml': sanitizeUrl }))
const { subjectiveLayoutKey } = await import(await moduleUrl('subjectiveLayout.ts'))

// Verify measureHtmlHeightMm sanitizes before touching innerHTML sink
let capturedInnerHtml = ''
const mockEl = {
  style: {},
  className: '',
  setAttribute() {},
  getBoundingClientRect() { return { height: 24 } },
  scrollHeight: 24,
  set innerHTML(v) { capturedInnerHtml = String(v) },
  get innerHTML() { return capturedInnerHtml },
}
const prevDocument = globalThis.document
globalThis.document = {
  body: { contains() { return true }, appendChild() {} },
  createElement() { return mockEl },
}
try {
  const measured = measureHtmlHeightMm('<img src=x onerror=alert(1)><script>evil()</script><p>safe text</p>', 100, 9, 13, true)
  assert.ok(measured > 0)
  assert.ok(!capturedInnerHtml.includes('<img') && !capturedInnerHtml.includes('onerror') && !capturedInnerHtml.includes('<script'))
  assert.ok(capturedInnerHtml.includes('safe text'))
} finally {
  if (prevDocument === undefined) delete globalThis.document
  else globalThis.document = prevDocument
}
const template={id:'draft',draft_version:1,paper:'A3',sides:2,sheet_columns:2,layout_version:3,questions:[]}
const area={page:1,x:12,y:120,width:194,height:60}
const shrunk=subjectiveRegion(template,1,{x:100,y:180},{x:100,y:145},area,true)
assert.equal(shrunk.height,25)
assert.equal(shrunk.min_height,25)
assert.equal(shrunk.y,120)
assert.equal(shrunk.anchor_y,120)
assert.equal(shrunk.width,194)
const grown=subjectiveRegion(template,1,{x:100,y:180},{x:100,y:400},area,true)
assert.equal(grown.y+grown.height,282)
assert.equal(subjectiveRegion(template,1,{x:100,y:180},{x:100,y:119},area,true).height,8)

// Top resize handle locks bottom edge, updates y/anchor_y, and keeps image_box in bounds
const areaWithImg={page:1,x:12,y:120,width:194,height:60,image_box:{x:4,y:20,width:40,height:20}}
const topResized=subjectiveRegion(template,1,{x:100,y:120},{x:100,y:105},areaWithImg,'top')
assert.equal(topResized.y,105)
assert.equal(topResized.anchor_y,105)
assert.equal(topResized.height,75)
assert.equal(topResized.y+topResized.height,180)
assert.equal(topResized.image_box.y,35)
const topClamped=subjectiveRegion(template,1,{x:100,y:120},{x:100,y:250},areaWithImg,'top')
assert.equal(topClamped.height,8)
assert.equal(topClamped.y,172)

// A3 two-column drag is symmetric using box center (left->right and right->left)
const colLeft={page:1,x:12,y:120,width:194,height:50}
const colRight={page:1,x:214,y:120,width:194,height:50}
assert.equal(subjectiveRegion(template,1,{x:100,y:140},{x:200,y:140},colLeft,false).x,12)
assert.equal(subjectiveRegion(template,1,{x:100,y:140},{x:202,y:140},colLeft,false).x,214)
assert.equal(subjectiveRegion(template,1,{x:300,y:140},{x:200,y:140},colRight,false).x,214)
assert.equal(subjectiveRegion(template,1,{x:300,y:140},{x:198,y:140},colRight,false).x,12)

assert.equal(subjectiveLayoutKey(template),subjectiveLayoutKey({...template,id:'other',draft_version:9,draft_signature:'saved',status:'draft'}))
assert.notEqual(subjectiveLayoutKey(template),subjectiveLayoutKey({...template,font_size:16}))
assert.equal(subjectiveLayoutKey({...template,questions:[{regions:[area]}]}),
  subjectiveLayoutKey({...template,questions:[{regions:[area],review_layout:'paper',review_frames:[area]}]}))
console.log('Subjective layout: resize minimum, column/footer boundaries and autosave-independent request keys passed')
