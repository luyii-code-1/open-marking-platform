import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/teacherAssignments.ts', import.meta.url))],
  bundle: true, format: 'esm', platform: 'node', write: false,
})
const { buildTeacherAssignments, readTeacherAssignments } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64')
)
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
