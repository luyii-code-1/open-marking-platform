import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

async function loadTsModule(relPath, extraExports = {}) {
  let source = await readFile(new URL(relPath, import.meta.url), 'utf8')
  for (const [spec, url] of Object.entries(extraExports)) {
    source = source.replaceAll(spec, url)
  }
  const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  }).outputText
  return 'data:text/javascript;base64,' + Buffer.from(compiled).toString('base64')
}

const formatUrl = await loadTsModule('../src/richTextFormat.ts')
const {
  paperFont,
  cssFontStack,
  hexColor,
  pointLength,
  lineHeightPoints,
  stripZeroWidth,
  enclosedText,
  enclosedTextError,
  paragraphIndent,
  EditorHistory,
} = await import(formatUrl)

for (const name of ['OMP Sans', 'Arial', 'Microsoft YaHei', '微软雅黑', '黑体', 'Calibri', 'PingFang SC']) assert.equal(paperFont(name), 'OMP Sans')
assert.equal(paperFont('Times New Roman'), 'Times New Roman')
assert.equal(cssFontStack('Times New Roman'), '"Times New Roman", "OMP Serif", serif')
for (const name of ['OMP Serif', '宋体', '仿宋', 'STSong']) assert.equal(paperFont(name), 'OMP Serif')
assert.equal(paperFont('Uninstalled custom font'), '')
assert.equal(hexColor('#abc'), '#AABBCC')
assert.equal(hexColor('rgb(255, 0, 24)'), '#FF0018')
assert.equal(hexColor('rgba(1, 2, 3, 1)'), '#010203')
for (const value of ['url(https://example.com)', 'rgba(0, 0, 0, .5)', 'expression(alert(1))', 'rgb(256,0,0)', 'transparent']) assert.equal(hexColor(value), '')
assert.equal(pointLength('16px', 6, 36), '12pt')
assert.equal(pointLength('12pt', 6, 36), '12pt')
assert.equal(pointLength('25.4mm', 0, 144), '72pt')
assert.equal(pointLength('-18pt', -72, 144), '-18pt')
for (const value of ['9999pt', '-1pt', 'calc(4pt + 8pt)', 'url(x)']) assert.equal(pointLength(value, 6, 36), '')

assert.equal(lineHeightPoints('150%', 12), '18pt')
assert.equal(lineHeightPoints('1.5', 14), '21pt')
assert.equal(lineHeightPoints('20', 13), '20pt')
assert.equal(lineHeightPoints('24px', 13), '18pt')
assert.equal(stripZeroWidth('测\u200b试\ufeff文\u200b字'), '测试文字')

assert.equal(enclosedText(' 答\u0000案\n '), '答案')
assert.equal(enclosedTextError('一二三四五六七八'), '')
assert.match(enclosedTextError('一二三四五六七八九'), /8/)
assert.equal(enclosedTextError('😀😀😀😀😀😀😀😀'), '')
assert.equal(paragraphIndent(0, -18), 18)
assert.equal(paragraphIndent(24, -18), 24)
const history = new EditorHistory()
history.reset('initial')
history.record('typed once', 'typing', 100)
history.record('typed twice', 'typing', 300)
assert.equal(history.undo(), 'initial')
assert.equal(history.redo(), 'typed twice')
history.record('bold', 'command', 400)
assert.equal(history.undo(), 'typed twice')
history.record('different branch', 'command', 500)
assert.equal(history.redo(), null)
history.breakGroup()
history.record('next typing', 'typing', 600)
assert.equal(history.undo(), 'different branch')

const smartUrl = await loadTsModule('../src/richTextSmart.ts', { "'./richTextFormat'": `'${formatUrl}'` })
const {
  analyzeRichContent,
  applyAutoIndent,
  applySmartRecognition,
  applyAutoFormat,
  parseContinuationPrefix,
  parseHtmlNodes,
} = await import(smartUrl)

// 1. Auto-indent: prose gets 2-char first-line indent, numbered items get hanging indent, manual leading spaces removed
const indented = applyAutoIndent(
  '<p>　　阅读下面材料，回答问题。</p><p>（1）结合材料概括原因。</p><p style="text-align: center">居中标题</p>',
  { fontSize: 13 },
)
assert.match(indented, /text-indent:\s*26pt/)
assert.doesNotMatch(indented, /　/)
assert.match(indented, /margin-left:\s*[\d.]+pt;\s*text-indent:\s*-[\d.]+pt/)
assert.match(indented, /text-align:\s*center/)
assert.doesNotMatch(indented, /center[^>]*text-indent/)

// 2. Smart recognition: inline subquestions (preserving f(1)), blanks, tables, formulas
const rawStem =
  '<p>已知函数 f(x) = x^2，(1) 求 f(1) 的值，填空（    ）；(2) 写出水 H2O 的体积单位 cm3：____。答：    </p>' +
  '<p>项目\t人数</p><p>甲\t12</p>'
const stats = analyzeRichContent(rawStem + '<p>（共12分，作答区留5行）</p>', { fontSize: 13 })
assert.ok(stats.blanks >= 3, 'should detect bracket blank, underscore blank, and trailing colon blank')
assert.equal(stats.inlineSubQuestions, 2)
assert.equal(stats.tabOrPipeTables, 1)
assert.ok(stats.formulas >= 3)
assert.equal(stats.suggestedLines, 5)
assert.equal(stats.suggestedPoints, 12)

const formatted = applyAutoFormat(rawStem, { fontSize: 13, availableWidthMm: 180 })
assert.ok(!formatted.includes('f</p>'), 'must not split math call f(1)')
assert.match(formatted, /f\(1\)/)
assert.match(formatted, /<sup>2<\/sup>/)
assert.match(formatted, /H<sub>2<\/sub>O/)
assert.match(formatted, /cm<sup>3<\/sup>/)
assert.match(formatted, /data-answer-line="end"/)
assert.match(formatted, /<table><tbody><tr><td>项目<\/td><td>人数<\/td><\/tr>/)

// Pipe markdown table recognition
const pipeTable = applySmartRecognition('<p>| 姓名 | 得分 |</p><p>| --- | --- |</p><p>| 张三 | 10 |</p>', { fontSize: 13 })
assert.match(pipeTable, /<table><tbody><tr><th>姓名<\/th><th>得分<\/th><\/tr><tr><td>张三<\/td><td>10<\/td><\/tr><\/tbody><\/table>/)

// Continuation prefix parsing
assert.deepEqual(parseContinuationPrefix('（1）第一小问'), { matched: '（1）', nextPrefix: '（2）', isEmptyItem: false })
assert.deepEqual(parseContinuationPrefix('（2）'), { matched: '（2）', nextPrefix: '（3）', isEmptyItem: true })
assert.deepEqual(parseContinuationPrefix('1. 题干'), { matched: '1. ', nextPrefix: '2. ', isEmptyItem: false })
assert.deepEqual(parseContinuationPrefix('① 选项'), { matched: '① ', nextPrefix: '② ', isEmptyItem: false })

// Nested & unclosed HTML comments stripped completely
assert.deepEqual(parseHtmlNodes('<p>a<!<!---->--evil-->b<!--unclosed</p>'), [
  { kind: 'element', tag: 'p', attrs: {}, style: {}, children: [{ kind: 'text', text: 'ab' }] },
])

// Overflowing continuous blank paragraph auto-reflow keeps number glued with &nbsp; and wraps cleanly across lines
const singleLongPara =
  '<p>' +
  Array.from({ length: 11 }, (_, i) => `${22 + i}. <span data-answer-line="24" style="width: 24mm">&nbsp;</span>`).join('  ') +
  '</p>'
const reflowed = applyAutoFormat(singleLongPara, { fontSize: 9, availableWidthMm: 186 })
assert.ok((reflowed.match(/<p\b/g) || []).length >= 2, 'overflowing 22-32 paragraph should split into multiple rows')
assert.match(reflowed, /27\.&nbsp;<span[^>]*data-answer-line="24"/)

const layoutUrl = await loadTsModule('../src/paperRichLayout.ts')
const { computePaperLeadShiftPt } = await import(layoutUrl)
assert.equal(computePaperLeadShiftPt(8, 30), 9.8)
assert.equal(computePaperLeadShiftPt(8, 18), 3.8)
assert.equal(computePaperLeadShiftPt(13, 13), 0)
assert.equal(computePaperLeadShiftPt(13, 30), 6.55)

const typoUrl = await loadTsModule('../src/templateTypography.ts', { "'./richTextFormat'": `'${formatUrl}'` })
const { subjectiveRichTopPadMm: typoTopPad } = await import(typoUrl)
assert.equal(typoTopPad('<p data-line-leading="30"><span data-answer-line="26">&nbsp;</span></p>', 8, 18), 1.94)

console.log('Rich text formatting & smart layout passed: embedded font mapping, safe colors/units, enclosed text, undo/redo, auto-indent, auto-format, and smart recognition')
