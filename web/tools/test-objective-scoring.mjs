import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const source = await readFile(new URL('../src/objectiveScoring.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
})
const {
  buildScoringCaseGroups,
  defaultRuleForMode,
  formatObjectiveAnswer,
  formatRuleShortTag,
  formatRuleSummary,
  getRuleWarnings,
  isObjectiveCorrect,
  normalizeObjectiveRule,
  scoreObjectiveCents,
  scoreObjectiveLocal,
} = await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'))

// 1. Exact parity on 6-point 3-answer math multiple-choice (teacher feedback scenario)
const propRule = { mode: 'proportional', rounding: 'exact' }
assert.equal(scoreObjectiveLocal(['A'], ['A', 'B', 'C'], 6, propRule), 2)
assert.equal(scoreObjectiveLocal(['A', 'B'], ['A', 'B', 'C'], 6, propRule), 4)
assert.equal(scoreObjectiveLocal(['A', 'B', 'C'], ['A', 'B', 'C'], 6, propRule), 6)
assert.equal(scoreObjectiveLocal(['A', 'D'], ['A', 'B', 'C'], 6, propRule), 0)
assert.equal(scoreObjectiveLocal([], ['A', 'B', 'C'], 6, propRule), 0)

// Same rule adapts automatically to 2-answer and 4-answer questions
assert.equal(scoreObjectiveLocal(['A'], ['A', 'B'], 6, propRule), 3)
assert.equal(scoreObjectiveLocal(['A'], ['A', 'B', 'C', 'D'], 6, propRule), 1.5)

// 2. All 5 proportional rounding modes on 5pt / 3-answer
assert.equal(scoreObjectiveCents(['A'], ['A', 'B', 'C'], 5, { mode: 'proportional', rounding: 'exact' }), 167)
assert.equal(scoreObjectiveCents(['A'], ['A', 'B', 'C'], 5, { mode: 'proportional', rounding: 'floor_half' }), 150)
assert.equal(scoreObjectiveCents(['A'], ['A', 'B', 'C'], 5, { mode: 'proportional', rounding: 'floor_int' }), 100)
assert.equal(scoreObjectiveCents(['A'], ['A', 'B', 'C'], 5, { mode: 'proportional', rounding: 'round_half' }), 150)
assert.equal(scoreObjectiveCents(['A'], ['A', 'B', 'C'], 5, { mode: 'proportional', rounding: 'round_int' }), 200)
assert.equal(scoreObjectiveCents(['A', 'B'], ['A', 'B', 'C'], 5, { mode: 'proportional', rounding: 'floor_int' }), 300)
assert.equal(scoreObjectiveCents(['A', 'B', 'C'], ['A', 'B', 'C'], 5, { mode: 'proportional', rounding: 'floor_int' }), 500)

// 3. Tiered mode
const tiered = defaultRuleForMode('tiered', 6, 3)
assert.deepEqual(tiered, { mode: 'tiered', scores: { '1': 2, '2': 4 } })
assert.equal(scoreObjectiveLocal(['A'], ['A', 'B', 'C'], 6, tiered), 2)
assert.equal(scoreObjectiveLocal(['A', 'C'], ['A', 'B', 'C'], 6, tiered), 4)
assert.equal(scoreObjectiveLocal(['A', 'B', 'C'], ['A', 'B', 'C'], 6, tiered), 6)
assert.equal(scoreObjectiveLocal(['A', 'D'], ['A', 'B', 'C'], 6, tiered), 0)

// 4. Legacy modes remain consistent
assert.equal(scoreObjectiveLocal(['A'], ['A', 'B'], 4, { mode: 'partial', partial_points: 2 }), 2)
assert.equal(scoreObjectiveLocal(['A', 'C'], ['A', 'B'], 4, { mode: 'per_option', correct_points: 1, wrong_penalty: 2 }), 0)
assert.equal(scoreObjectiveLocal(['A'], ['A'], 3, { mode: 'exact' }), 3)

// 5. Normalization, summaries, scenario matrix, and warnings
assert.deepEqual(normalizeObjectiveRule({ mode: 'unknown' }), { mode: 'exact' })
assert.equal(formatRuleShortTag(propRule).label, '按比例')
assert.equal(formatRuleShortTag(tiered).label, '分档')
assert.ok(formatRuleSummary(tiered, 6).includes('对1项得2分'))

const assumedGroups = buildScoringCaseGroups(6, 4, [], propRule)
assert.equal(assumedGroups.length, 3)
assert.equal(assumedGroups[1].scenarios.find(s => s.key.endsWith('partial-2'))?.score, 4)

const actualGroups = buildScoringCaseGroups(6, 4, ['A', 'B', 'C'], propRule)
assert.equal(actualGroups.length, 1)
assert.equal(actualGroups[0].scenarios.find(s => s.key.endsWith('partial-1'))?.score, 2)
assert.equal(actualGroups[0].scenarios.find(s => s.key.endsWith('partial-2'))?.score, 4)

assert.ok(getRuleWarnings(6, ['A', 'B', 'C'], { mode: 'per_option', correct_points: 1.5, wrong_action: 'zero' }).length > 0)
assert.ok(getRuleWarnings(6, ['A', 'B', 'C'], { mode: 'tiered', scores: { '1': 4, '2': 2 } }).length > 0)
assert.equal(getRuleWarnings(6, ['A', 'B', 'C'], propRule).length, 0)

// 6. Single-choice anomaly mode (any_of): any single acceptable option earns full score; multi-bubble/wrong/blank earn 0
const anyOfRule = { mode: 'any_of' }
assert.deepEqual(normalizeObjectiveRule(anyOfRule), anyOfRule)
assert.equal(scoreObjectiveLocal(['A'], ['A', 'C'], 3, anyOfRule), 3)
assert.equal(scoreObjectiveLocal(['C'], ['A', 'C'], 3, anyOfRule), 3)
assert.equal(scoreObjectiveLocal(['A', 'C'], ['A', 'C'], 3, anyOfRule), 0)
assert.equal(scoreObjectiveLocal(['B'], ['A', 'C'], 3, anyOfRule), 0)
assert.equal(scoreObjectiveLocal([], ['A', 'C'], 3, anyOfRule), 0)
assert.equal(isObjectiveCorrect(['A'], ['A', 'C'], anyOfRule), true)
assert.equal(isObjectiveCorrect(['C'], ['A', 'C'], anyOfRule), true)
assert.equal(isObjectiveCorrect(['A', 'C'], ['A', 'C'], anyOfRule), false)
assert.equal(formatObjectiveAnswer(['A', 'C'], anyOfRule), 'A/C')
assert.equal(formatRuleShortTag(anyOfRule).label, '异常多答')
const anyGroups = buildScoringCaseGroups(3, 4, ['A', 'C'], anyOfRule)
assert.equal(anyGroups.length, 1)
assert.equal(anyGroups[0].scenarios.find(s => s.key.endsWith('any-A'))?.score, 3)
assert.equal(anyGroups[0].scenarios.find(s => s.key.endsWith('any-C'))?.score, 3)
assert.equal(anyGroups[0].scenarios.find(s => s.key.endsWith('multi'))?.score, 0)

console.log('Objective scoring unit tests passed: proportional rounding, tiered, single anomaly any_of, scenario groups, and parity')
