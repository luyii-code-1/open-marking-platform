import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

async function load(file) {
  const source = await readFile(new URL('../src/' + file, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  })
  return import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'))
}
const { activityPage } = await load('activityPage.ts')
const { readLocation, examPath, markingPath, classResultsPath, lessonPath, groupSections, trafficViews } = await load('examNavigation.ts')
const backend = await readFile(new URL('../../server/observability/activity_pages.py', import.meta.url), 'utf8')
const views = new Set([...backend.matchAll(/^    '([a-z/-]+)': '/gm)].map(match => match[1]))
function visit(hash, role = 'admin', platform = 'desktop') {
  const page = activityPage(readLocation(hash), role, platform)
  assert.ok(views.has(page.view), page.view)
  return page
}
const [project, subject, grade, group, template, question, cls] = Array.from({ length: 7 }, () => randomUUID())
const card = { projectId: project, subjectId: subject, gradeId: grade, groupId: group }
for (const [section] of groupSections) {
  const path = examPath({ ...card, section })
  assert.deepEqual(visit(path), { view: 'exams/' + section, refs: { project, subject, grade, group } })
}
for (const section of ['summary', 'sheets', 'storage', 'archives', 'conversions']) {
  assert.equal(visit(examPath({ projectId: project, section })).view, 'exams/' + section)
}
for (const section of ['login', 'title', 'domain', 'feedback', 'api', 'oauth', 'devices', 'storage', 'space', 'backups', 'audit', 'logging']) {
  assert.deepEqual(visit('#/settings/' + section + '?object_id=' + question), { view: 'settings/' + section, refs: {} })
}
for (const section of trafficViews) assert.equal(visit('#/site-traffic/' + section).view, 'site-traffic/' + section)
for (const platform of ['desktop', 'mobile']) {
  assert.deepEqual(visit(markingPath(project, template, question), 'teacher', platform), {
    view: 'marking/review', refs: { project, template, question },
  })
  const scope = { project, grade, card: group, cls }
  const refs = { project, grade, group, cls }
  assert.deepEqual(visit(lessonPath(scope, question), 'teacher', platform), { view: 'lesson', refs })
  assert.deepEqual(visit(classResultsPath(scope), 'manager', platform), { view: 'results/class', refs })
  assert.deepEqual(visit(classResultsPath(scope, group), 'manager', platform), { view: 'lesson', refs })
}
assert.equal(visit('#/dashboard', 'teacher', 'mobile').view, 'marking')
assert.equal(visit('#/dashboard', 'admin', 'mobile').view, 'dashboard')
assert.equal(visit('#/teacher-templates/' + template, 'teacher', 'mobile').view, 'teacher-templates/handoff')
assert.equal(visit('#/teacher-templates/' + template, 'teacher').view, 'teacher-templates/edit')
assert.equal(visit('#/teacher-templates/' + template).view, 'teacher-templates/review')
assert.deepEqual(visit('#/assistant-oauth?code=BCDF-GHJK'), { view: 'assistant-oauth', refs: {} })
assert.deepEqual(visit('#/login?apiDocs=%2Fapi%2Fcard%2Fdocs'), { view: 'api-docs', refs: {} })
assert.deepEqual(visit('#/results?cls=private&student=' + question, 'teacher'), { view: 'results/class', refs: {} })
assert.deepEqual(visit(examPath({ ...card, section: 'scans', scanTab: 'correct', correction: { submissionId: question } })),
  { view: 'exams/correct', refs: { project, subject, grade, group } })
assert.deepEqual(activityPage({ page: 'settings', section: 'private' }, 'admin', 'desktop'), { view: 'settings/login', refs: {} })
for (const role of ['admin', 'manager', 'teacher']) {
  assert.deepEqual(visit('#/about', role, 'desktop'), { view: 'about', refs: {} })
}
console.log('Activity page labels passed: desktop, mobile, exam context, role-specific routes and private parameter exclusion')
