import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const source = await readFile(new URL('../src/resourceRefreshPolicy.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } })
const { refreshResourceOnChange } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)

const manual = [
  '/results?group_id=g1', '/gradebook?project_id=p1', '/analysis/exams', '/analysis/overview',
  '/dashboard', '/workspace/activity', '/teaching/my-workspace', '/review-projects',
  '/groups/g1/workflow', '/groups/g1/roster', '/projects/p1/status-overview',
  '/projects/p1/statistics/overview', '/projects/p1/statistics/results',
  '/projects/p1/scanned-sheets', '/submissions', '/students', '/groups', '/templates',
  '/paper-workbench/items', '/jobs?project_id=p1', '/scanner/overview-24h', '/scanner/distribution', '/scanner/devices', '/system/load',
]
for (const path of manual) {
  let requests = 1 // Initial navigation loads the snapshot.
  for (let event = 0; event < 100; event++) if (refreshResourceOnChange(path, 'realtime')) requests++
  assert.equal(requests, 1, `${path} must retain its snapshot across background pushes`)
  assert.equal(refreshResourceOnChange(path, 'local'), true, 'User mutations may update their visible result')
  assert.equal(refreshResourceOnChange(path, 'realtime', true), true, 'Operational callers can opt in explicitly')
}
for (const path of ['/scan-batches?group_id=g1', '/scan-batches/b1/pages', '/scanner/batches/b1', '/tasks', '/review-progress?template_id=t1', '/review-task-progress', '/review-allocation-progress']) {
  assert.equal(refreshResourceOnChange(path, 'realtime'), true, `${path} retains operational updates`)
  assert.equal(refreshResourceOnChange(path, 'realtime', false), false)
  assert.equal(refreshResourceOnChange(path, 'local', false), false)
}
console.log('Resource refresh passed: data views ignore 100 background pushes; scan and grading queues retain live updates')
