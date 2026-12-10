import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const source = await readFile(new URL('../src/reviewAssignmentPlan.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
})
const { assignedQuestionCounts, createAssignmentPlan } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)

const initial = assignedQuestionCounts([
  { question_id: 'old-1', user_ids: ['a', 'b'], arbitrator_ids: ['a', 'c'] },
  { question_id: 'old-2', user_ids: ['a'], arbitrator_ids: [] },
])
assert.deepEqual(Object.fromEntries(initial), { a: 2, b: 1, c: 1 })

const pool = ['a', 'b', 'c', 'd']
const numbers = { single: 1, double: 2, arbitration: 1 }
const single = { id: 'single', review_mode: 'single' }
assert.deepEqual(createAssignmentPlan([single], pool, initial, numbers), [
  { question_id: 'single', user_ids: ['d'], arbitrator_ids: [] },
])

const questions = [single, ...Array.from({ length: 5 }, (_, index) => ({ id: 'double-' + index, review_mode: 'double' }))]
const rows = createAssignmentPlan(questions, pool, initial, numbers)
assert.deepEqual(rows.map(row => row.question_id).sort(), questions.map(question => question.id).sort())
for (const row of rows.filter(row => row.question_id !== 'single')) {
  assert.equal(row.user_ids.length, 2)
  assert.equal(row.arbitrator_ids.length, 1)
  assert.equal(new Set([...row.user_ids, ...row.arbitrator_ids]).size, 3)
}
const newlyAssigned = assignedQuestionCounts(rows)
const loads = pool.map(id => (initial.get(id) ?? 0) + (newlyAssigned.get(id) ?? 0))
assert.ok(Math.max(...loads) - Math.min(...loads) <= 1)
assert.deepEqual(Object.fromEntries(initial), { a: 2, b: 1, c: 1 })
console.log('Review assignment plan passed: distinct double-review roles and balanced teacher reuse')
