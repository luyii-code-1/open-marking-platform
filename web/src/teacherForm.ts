import type { Row } from './api'
import { buildTeacherAssignments, readTeacherAssignments, type TeacherAssignment } from './teacherAssignments'

export const positions = { subject_leader: '学科组长', grade_leader: '年级段长' } as const
export type Position = keyof typeof positions
export const positionKeys = Object.keys(positions) as Position[]
export const builtinRoles = new Set<string>(['班主任', ...Object.values(positions)])
export type Section = 'teaching' | 'access' | 'account'
export type Scope = {
  enabled: boolean
  grade_ids: string[]
  subject_mode: 'inherit' | 'selected' | 'all'
  subjects: string[]
  school_mode: 'inherit' | 'selected' | 'all'
  school_tags: string[]
}
export type TeacherDraft = {
  name: string
  role: string
  password: string
  subjects: string[]
  grade_ids: string[]
  school_tags: string[]
  tags: string[]
  scopes: Record<Position, Scope>
  assignments: TeacherAssignment[]
}

export function openTeacher(row: Row, classes: Row[], schools: Set<string>): TeacherDraft {
  const tags: string[] = row.tags || []
  function readScope(key: Position): Scope {
    const raw = row.permission_scopes?.[key] || {}
    return {
      enabled: tags.includes(positions[key]),
      grade_ids: raw.grade_ids || [],
      subject_mode: raw.subject_mode || (raw.subjects?.length ? 'selected' : 'inherit'),
      subjects: raw.subjects || [],
      school_mode: raw.school_mode || 'inherit',
      school_tags: raw.school_tags || [],
    }
  }
  return {
    name: row.name, role: row.role || 'teacher', password: '',
    subjects: row.subjects || [], grade_ids: row.grade_ids || [],
    school_tags: [...new Set<string>([...(row.school_tags || []), ...tags.filter(tag => schools.has(tag))])],
    tags: tags.filter(tag => !builtinRoles.has(tag) && !schools.has(tag)),
    scopes: { subject_leader: readScope('subject_leader'), grade_leader: readScope('grade_leader') },
    assignments: readTeacherAssignments(classes, row.id),
  }
}

export function selectAssignments(draft: TeacherDraft, classes: Row[], ids: string[]): TeacherAssignment[] {
  const current = new Map(draft.assignments.map(item => [item.class_id, item]))
  const records = new Map(classes.map(cls => [cls.id, cls]))
  return [...new Set(ids)].map(class_id => {
    const existing = current.get(class_id)
    if (existing) return existing
    const cls = records.get(class_id)
    const subjects = cls?.class_type === 'teaching' ? [cls.subject] : draft.subjects.length === 1 ? [...draft.subjects] : []
    return { class_id, subjects, homeroom: false }
  })
}

export type FormIssue = { section: Section; field: string; message: string }

export function validateTeacher(value: TeacherDraft, initial: TeacherDraft): FormIssue | undefined {
  if (!value.name.trim()) return { section: 'account', field: 'name', message: '请填写教师姓名' }
  const length = Array.from(value.password).length
  if (length && (length < 10 || length > 200)) {
    return { section: 'account', field: 'password', message: '密码需 10 至 200 个字符' }
  }
  if (value.role === 'admin') return
  const legacy = new Set(initial.assignments.filter(a => !a.subjects.length && !a.homeroom).map(a => a.class_id))
  const missing = value.assignments.find(a => !a.subjects.length && !a.homeroom && !legacy.has(a.class_id))
  if (missing) return { section: 'teaching', field: missing.class_id, message: '请选择任教学科，或勾选班主任' }
  for (const key of positionKeys) {
    const scope = value.scopes[key]
    if (!scope.enabled) continue
    if (scope.subject_mode === 'selected' && !scope.subjects.length) {
      return { section: 'access', field: key + '-subject', message: '请为' + positions[key] + '选择负责学科' }
    }
    if (scope.school_mode === 'selected' && !scope.school_tags.length) {
      return { section: 'access', field: key + '-school', message: '请为' + positions[key] + '选择负责学校' }
    }
  }
}

export function teachingBody(value: TeacherDraft, row: Row, initial: TeacherDraft, classes: Row[], schools: Set<string>) {
  if (value.role === 'admin') return undefined
  const tags = value.tags.filter(tag => !builtinRoles.has(tag) && !schools.has(tag))
  const permission_scopes: Partial<Record<Position, Omit<Scope, 'enabled'>>> = {}
  for (const key of positionKeys) {
    const { enabled, ...scope } = value.scopes[key]
    if (!enabled) continue
    tags.push(positions[key])
    permission_scopes[key] = {
      ...scope,
      subjects: scope.subject_mode === 'selected' ? scope.subjects : [],
      school_tags: scope.school_mode === 'selected' ? scope.school_tags : [],
    }
  }
  const assignments = buildTeacherAssignments(
    classes, value.assignments.map(a => a.class_id), value.assignments.filter(a => a.homeroom).map(a => a.class_id),
    Object.fromEntries(value.assignments.map(a => [a.class_id, a.subjects])),
  )
  return {
    tags, assignments, permission_scopes,
    subjects: value.subjects, grade_ids: value.grade_ids, school_tags: value.school_tags,
    previous_subjects: row.subjects || [], previous_grade_ids: row.grade_ids || [],
    previous_tags: row.tags || [], previous_school_tags: row.school_tags || [],
    previous_permission_scopes: row.permission_scopes || {}, previous_assignments: initial.assignments,
  }
}
