import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

async function loadModule(path) {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL(path, import.meta.url))],
    bundle: true, format: 'esm', platform: 'node', write: false,
  })
  return import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
}
const { buildTeacherAssignments, readTeacherAssignments } = await loadModule('../src/teacherAssignments.ts')
const classes = [
  { id: 'a', teaching: { t: { subjects: ['信息技术'] }, other: { subjects: ['美术'] } } },
  { id: 'b', teaching: { t: { subjects: ['数学'], homeroom: true } } },
  { id: 'c', class_type: 'teaching', subject: '技术', teaching: { t: { subjects: ['技术'] } } },
  { id: 'd', teaching: { t: { subjects: [], homeroom: true } } },
  { id: 'e', teaching: { other: { subjects: ['技术'] } } },
]
const initial = readTeacherAssignments(classes, 't')
const subjects = { a: ['信息技术'], b: ['数学'], c: ['信息技术', '数学'] }
assert.deepEqual(buildTeacherAssignments(classes, ['a', 'b', 'c'], ['b', 'd'], subjects), initial)
const edited = buildTeacherAssignments(classes, ['a', 'c'], ['b'], { ...subjects, a: ['通用技术'] })
assert.deepEqual(edited, [
  { class_id: 'a', subjects: ['通用技术'], homeroom: false },
  { class_id: 'c', subjects: ['技术'], homeroom: false },
  { class_id: 'b', subjects: [], homeroom: true },
])
assert.deepEqual(initial[0].subjects, ['信息技术'])
assert.throws(() => buildTeacherAssignments(classes, ['missing'], [], {}), /班级列表已更新/)
console.log('Teacher assignment round-trip, independent subjects, walking classes, homerooms and missing classes passed')

const { openTeacher, selectAssignments, teachingBody, validateTeacher } = await loadModule('../src/teacherForm.ts')
const roster = [...classes, { id: 'legacy', teacher_ids: ['t'] }, { id: 'walk', class_type: 'teaching', subject: '物理' }]
const schools = new Set(['甲校', '乙校'])
const row = {
  id: 't', name: '张老师', role: 'teacher', subjects: ['数学', '信息技术'], grade_ids: ['g1'],
  tags: ['甲校', '乙校', '班主任', '教研', '学科组长', '年级段长'], school_tags: ['甲校'],
  permission_scopes: {
    subject_leader: { grade_ids: ['g1'], subjects: ['信息技术'] },
    grade_leader: { grade_ids: ['g2'], subject_mode: 'all', school_mode: 'selected', school_tags: ['乙校'] },
  },
}
const original = structuredClone(row)
const draft = openTeacher(row, roster, schools)
assert.deepEqual(draft.school_tags, ['甲校', '乙校'])
assert.deepEqual(draft.tags, ['教研'])
assert.equal(draft.scopes.subject_leader.subject_mode, 'selected')
assert.equal(draft.password, '')
assert.equal(validateTeacher(draft, draft), undefined)
assert.deepEqual(draft.assignments.at(-1), { class_id: 'legacy', subjects: [], homeroom: false })

const selected = selectAssignments(draft, roster, ['d', 'a', 'e', 'walk', 'e', 'legacy'])
assert.deepEqual(selected, [
  { class_id: 'd', subjects: [], homeroom: true },
  { class_id: 'a', subjects: ['信息技术'], homeroom: false },
  { class_id: 'e', subjects: [], homeroom: false },
  { class_id: 'walk', subjects: ['物理'], homeroom: false },
  { class_id: 'legacy', subjects: [], homeroom: false },
])
const single = selectAssignments({ ...draft, subjects: ['化学'] }, roster, ['a', 'd', 'e', 'walk'])
assert.deepEqual(single.map(a => a.subjects), [['信息技术'], [], ['化学'], ['物理']])

function issue(value, section, field) {
  const error = validateTeacher(value, draft)
  assert.equal(error?.section, section)
  assert.equal(error?.field, field)
  assert.ok(error.message)
}
issue({ ...draft, assignments: selected }, 'teaching', 'e')
issue({ ...draft, name: '   ' }, 'account', 'name')
for (const length of [9, 201]) issue({ ...draft, password: '🔑'.repeat(length) }, 'account', 'password')
for (const length of [10, 200]) assert.equal(validateTeacher({ ...draft, password: '🔑'.repeat(length) }, draft), undefined)
for (const key of ['subject_leader', 'grade_leader']) {
  const withScope = patch => ({ ...draft, scopes: { ...draft.scopes, [key]: { ...draft.scopes[key], ...patch } } })
  issue(withScope({ subject_mode: 'selected', subjects: [] }), 'access', key + '-subject')
  issue(withScope({ school_mode: 'selected', school_tags: [] }), 'access', key + '-school')
  const disabled = withScope({ enabled: false, school_mode: 'selected', school_tags: [] })
  assert.equal(validateTeacher(disabled, draft), undefined)
  assert.ok(!(key in teachingBody(disabled, row, draft, roster, schools).permission_scopes))
}

const updated = {
  ...draft, password: '🔑'.repeat(10), subjects: ['化学'], grade_ids: ['g2'], school_tags: ['乙校'],
  tags: ['新标签', '班主任', '甲校', '学科组长'],
  assignments: selected.map(a => a.class_id === 'e' ? { ...a, subjects: ['物理', '化学'] } : a),
  scopes: {
    subject_leader: { ...draft.scopes.subject_leader, subject_mode: 'inherit' },
    grade_leader: { ...draft.scopes.grade_leader, school_mode: 'all' },
  },
}
assert.equal(validateTeacher(updated, draft), undefined)
const payload = teachingBody(updated, row, draft, roster, schools)
assert.deepEqual(payload.assignments, updated.assignments)
assert.deepEqual(payload.tags, ['新标签', '学科组长', '年级段长'])
assert.deepEqual(payload.permission_scopes, {
  subject_leader: { grade_ids: ['g1'], subject_mode: 'inherit', subjects: [], school_mode: 'inherit', school_tags: [] },
  grade_leader: { grade_ids: ['g2'], subject_mode: 'all', subjects: [], school_mode: 'all', school_tags: [] },
})
for (const key of ['subjects', 'grade_ids', 'school_tags']) assert.deepEqual(payload[key], updated[key])
for (const key of ['subjects', 'grade_ids', 'tags', 'school_tags', 'permission_scopes']) {
  assert.deepEqual(payload['previous_' + key], original[key])
}
assert.deepEqual(payload.previous_assignments, readTeacherAssignments(roster, 't'))
assert.deepEqual(row, original)
assert.ok(!('password' in payload))
assert.throws(() => teachingBody(updated, row, draft, classes, schools), /班级列表已更新/)
const admin = { ...updated, role: 'admin', assignments: selected }
assert.equal(validateTeacher(admin, draft), undefined)
assert.equal(teachingBody(admin, row, draft, roster, schools), undefined)
assert.equal(validateTeacher({ ...admin, role: 'manager' }, draft).section, 'teaching')
console.log('Teacher form passed: class selection, positions, original values, password boundaries and section validation')
