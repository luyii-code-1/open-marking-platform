import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const qnText = await readFile(new URL('../src/questionNumbers.ts', import.meta.url), 'utf8')
const qnUrl = `data:text/javascript;base64,${Buffer.from(
  ts.transpileModule(qnText, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText,
).toString('base64')}`

async function loadTs(name) {
  const source = await readFile(new URL('../src/' + name, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  })
  const resolved = outputText.replaceAll("'./questionNumbers'", JSON.stringify(qnUrl))
  return import(`data:text/javascript;base64,${Buffer.from(resolved).toString('base64')}`)
}

const { buildCompatibleAiPrompt, parseCompatibleAiJson, exportCompatibleToAiJson } = await loadTs('compatibleAiJson.ts')

const examCtx = { paper: 'A4', page: 1, sides: 2, statistics: false, anonymous: false, candidateLength: 9, nextQuestionNumber: 1 }
const examPrompt = buildCompatibleAiPrompt(examCtx)
assert.match(examPrompt, /客观题/)
assert.match(examPrompt, /主观题/)
assert.match(examPrompt, /norm1000/)
assert.match(examPrompt, /识别概要/)
assert.match(examPrompt, /收到确认后再输出 JSON/)
assert.match(examPrompt, /按作答顺序分别取框/)
assert.match(examPrompt, /待核对时用 `null`/)

const examBackCtx = { ...examCtx, page: 2, otherSideSubjectiveNumbers: [16, 17] }
const examBackPrompt = buildCompatibleAiPrompt(examBackCtx)
assert.match(examBackPrompt, /沿用原题号，只输出本面框/)
assert.match(examBackPrompt, /另一面已录入的主观题题号为 16、17/)

const statsCtx = { paper: 'A4', page: 1, sides: 1, statistics: true, anonymous: true, candidateLength: 0, nextQuestionNumber: 1 }
const statsPrompt = buildCompatibleAiPrompt(statsCtx)
assert.match(statsPrompt, /无需识别准考证号/)
assert.match(statsPrompt, /统计项目/)
assert.match(statsPrompt, /识别概要/)
assert.match(statsPrompt, /回复确认前，不要直接发送最终 JSON/)

// Parse noisy markdown-fenced JSON with batch choices, subjective multi-region, norm1000 coordinates, and box_2d
const aiReply = `好的，识别结果如下：
\`\`\`json
{
  "coord_unit": "norm1000",
  "anchors": [
    { "x": 30, "y": 20, "width": 25, "height": 18 },
    { "box_2d": [20, 945, 38, 970] }
  ],
  "candidate": { "length": 8, "direction": "vertical", "box": { "x": 600, "y": 100, "width": 320, "height": 220 } },
  "absent": { "x": 540, "y": 110, "width": 25, "height": 18 },
  "choices": [
    { "numbers": "1-3", "type": "single", "options": 4, "points": 3, "box": { "x": 80, "y": 360, "width": 200, "height": 60 } },
    { "number": 4, "type": "multiple", "options": 4, "points": 4, "cells": [
      { "x": 80, "y": 430, "width": 35, "height": 18 },
      { "x": 130, "y": 430, "width": 35, "height": 18 },
      { "x": 180, "y": 430, "width": 35, "height": 18 },
      { "x": 230, "y": 430, "width": 35, "height": 18 }
    ] }
  ],
  "subjective": [
    { "number": 16, "points": 12, "regions": [{ "x": 60, "y": 500, "width": 880, "height": 180 }, { "x": 60, "y": 700, "width": 880, "height": 150 }] }
  ],
}
\`\`\`
请粘贴导入。`

const parsed = parseCompatibleAiJson(aiReply, examCtx)
assert.equal(parsed.anchors.length, 2)
assert.equal(parsed.candidateLength, 8)
assert.equal(parsed.candidate.length, 8)
assert.equal(parsed.candidate[0].length, 10)
assert.ok(parsed.absent && parsed.absent.x > 100)
assert.equal(parsed.choices.length, 4)
assert.deepEqual(parsed.choices.map(c => c.number), [1, 2, 3, 4])
assert.equal(parsed.choices[3].type, 'multiple')
assert.equal(parsed.subjective.length, 1)
assert.equal(parsed.subjective[0].regions.length, 2)
assert.equal(parsed.subjective[0].points, 12)
assert.equal(parsed.subjective[0].pointsConfirmed, true)
assert.deepEqual(parsed.warnings, [])

const pendingScoreReply = JSON.stringify({
  coord_unit: 'norm1000',
  page: 2,
  subjective: [{ number: 16, points: null, regions: [{ x: 30, y: 60, width: 420, height: 280 }] }],
})
const pendingScore = parseCompatibleAiJson(pendingScoreReply, examBackCtx)
assert.equal(pendingScore.subjective[0].number, 16)
assert.equal(pendingScore.subjective[0].points, 10)
assert.equal(pendingScore.subjective[0].pointsConfirmed, false)
assert.deepEqual(pendingScore.warnings, ['主观题 16 分值待核对，新题暂按 10 分导入'])
assert.throws(() => parseCompatibleAiJson(pendingScoreReply, examCtx), /第 2 面/)

// Statistics mode ignores subjective and supports up to 26 options across multiple rows
const statsReply = JSON.stringify({
  coord_unit: 'norm1000',
  choices: [
    { number: 1, title: '最喜欢的课程', type: 'multiple', options: 16, rows: 2, box: { x: 80, y: 200, width: 840, height: 80 } },
  ],
  subjective: [{ number: 2, points: 10, regions: [{ x: 80, y: 400, width: 840, height: 200 }] }],
})
const parsedStats = parseCompatibleAiJson(statsReply, statsCtx)
assert.equal(parsedStats.choices.length, 1)
assert.equal(parsedStats.choices[0].options, 16)
assert.equal(parsedStats.choices[0].cells.length, 16)
assert.equal(parsedStats.subjective.length, 0)
assert.equal(parsedStats.warnings.length, 1)

// Export roundtrip produces valid JSON parseable back cleanly
const exported = exportCompatibleToAiJson({
  paper: 'A4',
  external_sheet: {
    version: 1,
    mode: 'blank',
    pages: { '1': { anchors: parsed.anchors.map(a => ({ ...a, pattern: '' })), candidate: parsed.candidate, absent: parsed.absent } },
  },
  questions: [
    { id: 'q1', number: 1, type: 'single', options: 4, points: 3, answer: [], regions: [{ page: 1, ...parsed.choices[0].region }], external_options: parsed.choices[0].cells },
    { id: 'q16', number: 16, type: 'subjective', options: 0, points: 12, answer: [], regions: parsed.subjective[0].regions.map(r => ({ page: 1, ...r })) },
  ],
}, 1)
const roundtrip = parseCompatibleAiJson(exported, examCtx)
assert.equal(roundtrip.choices.length, 1)
assert.equal(roundtrip.subjective.length, 1)
assert.equal(roundtrip.candidate.length, 8)


const { importCompatibleSubjective } = await loadTs('compatibleSubjectiveImport.ts')
const createQuestion = number => ({ id: 'new-' + number, number, type: 'subjective', points: 10, regions: [] })
const front = { page: 1, x: 10, y: 30, width: 80, height: 40 }
const back = { x: 20, y: 50, width: 70, height: 55 }
const priorBack = { ...front, page: 2 }
const original = { ...createQuestion(23), id: 'stable-id', points: 20, review_mode: 'double', regions: [front, priorBack] }
const replaced = importCompatibleSubjective([original], [
  { number: 23, points: 12, pointsConfirmed: true, regions: [back] },
  { number: 23, points: 10, pointsConfirmed: false, regions: [back] },
], 2, 'replace', createQuestion)
assert.equal(replaced.count, 1)
assert.deepEqual(replaced.questions, [{ ...original, regions: [front, { ...back, page: 2 }] }])
assert.deepEqual(replaced.continued, [23])
assert.deepEqual(replaced.scoreConflicts, [23])
const appended = importCompatibleSubjective(replaced.questions, [
  { number: 23, points: 20, pointsConfirmed: true, regions: [back] },
  { number: 24, points: 10, pointsConfirmed: false, regions: [priorBack] },
], 2, 'append', createQuestion)
assert.deepEqual(appended.questions[0], replaced.questions[0])
assert.deepEqual(appended.unconfirmed, [24])
assert.throws(() => importCompatibleSubjective([{ ...original, type: 'single' }], [
  { number: 23, points: 12, regions: [back] },
], 2, 'append', createQuestion), /已有其他题型/)
const needsNumber = parseCompatibleAiJson(JSON.stringify({
  anchors: [{ x: 20, y: 10, width: 15, height: 12 }],
  coord_unit: 'mm',
  subjective: [{ points: 10, regions: [back] }],
}), examCtx)
assert.equal(needsNumber.subjective.length, 0)
assert.match(needsNumber.warnings.join(' '), /尚未确认题号/)

const { buildCompatibleCornersPrompt, parseCompatibleCornersJson, cornerPixels, cornersForWarp } = await loadTs('compatibleCorners.ts')
const cornerCtx = { paper: 'A3', page: 2, sample: 2, samples: 3 }
const cornerPrompt = buildCompatibleCornersPrompt(cornerCtx)
assert.match(cornerPrompt, /A3 横版/)
assert.match(cornerPrompt, /第 2 面，样张 2\/3/)
assert.match(cornerPrompt, /印刷内框/)
assert.match(cornerPrompt, /needs_review/)

const cornersReady = {
  coord_unit: 'norm1000', page: 2, sample: 2, status: 'ready', rotation: 90,
  corners: [[0, 100], [940, 80], [1000, 970], [24, 1000]],
}
const cornerPatch = patch => JSON.stringify({ ...cornersReady, ...patch })
const cornersResult = parseCompatibleCornersJson(
  '已识别\n```json\n' + cornerPatch({}) + '\n```', cornerCtx,
)
assert.equal(cornersResult.rotation, 90)
assert.equal(cornersResult.rotationNeedsReview, false)
const pixelCorners = cornerPixels(cornersResult, { width: 1001, height: 1801 })
assert.deepEqual(pixelCorners, [[0, 180], [940, 144], [1000, 1746], [24, 1800]])
assert.deepEqual(cornersForWarp(pixelCorners, 0), pixelCorners)
assert.deepEqual(cornersForWarp(pixelCorners, 90), [pixelCorners[3], ...pixelCorners.slice(0, 3)])
assert.deepEqual(cornersForWarp(pixelCorners, 180), [...pixelCorners.slice(2), ...pixelCorners.slice(0, 2)])
assert.deepEqual(cornersForWarp(pixelCorners, 270), [...pixelCorners.slice(1), pixelCorners[0]])
assert.throws(() => cornersForWarp([pixelCorners[0], pixelCorners[2], pixelCorners[1], pixelCorners[3]], 0), /完整四边形/)
assert.throws(() => cornerPixels(cornersResult, { width: 1, height: 100 }), /原图尺寸/)

const withUnknownOrientation = parseCompatibleCornersJson(cornerPatch({ rotation: null }), cornerCtx)
assert.equal(withUnknownOrientation.rotation, 0)
assert.equal(withUnknownOrientation.rotationNeedsReview, true)
assert.throws(() => parseCompatibleCornersJson(cornerPatch({ status: 'needs_review', reason: '右下角被裁掉' }), cornerCtx), /右下角被裁掉/)
assert.throws(() => parseCompatibleCornersJson(cornerPatch({ page: 1 }), cornerCtx), /当前第 2 面/)
assert.throws(() => parseCompatibleCornersJson(cornerPatch({ sample: 1 }), cornerCtx), /样张 2/)
assert.throws(() => parseCompatibleCornersJson(cornerPatch({ sample: undefined }), cornerCtx), /样张 2/)
assert.throws(() => parseCompatibleCornersJson(cornerPatch({ coord_unit: 'px' }), cornerCtx), /norm1000/)
assert.throws(() => parseCompatibleCornersJson(cornerPatch({ rotation: 45 }), cornerCtx), /顺时针旋转角度/)
assert.throws(() => parseCompatibleCornersJson(cornerPatch({ corners: [[0, 0], [900, 0], [900, 0], [0, 1000]] }), cornerCtx), /完整四边形/)
assert.throws(() => parseCompatibleCornersJson(cornerPatch({ corners: [[0, 0], [900, 0], [1001, 1000], [0, 1000]] }), cornerCtx), /0–1000/)
assert.throws(() => parseCompatibleCornersJson(cornerPatch({ corners: [[0, 0], [300, 0], [300, 400], [0, 400]] }), cornerCtx), /范围过小/)
assert.throws(() => parseCompatibleCornersJson('```json\n{"page":2', cornerCtx), /完整四角 JSON/)
assert.deepEqual(parseCompatibleCornersJson(cornerPatch({ sample: undefined }), { page: 2 }).corners, cornersResult.corners)

console.log('Compatible AI prompts, corner calibration, JSON parser and subjective continuation import passed')
