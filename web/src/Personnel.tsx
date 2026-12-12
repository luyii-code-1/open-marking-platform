import { useMemo, useState } from 'react'
import { App, Checkbox, Form, Input, Modal, Segmented, Select, Space, Tabs, Tag, Tooltip, Typography } from 'antd'
import { BatchDeleteButton, DeleteRecord } from './DeleteRecord'
import { ClassTags, DEFAULT_CLASS_TAGS, GradeTag, classTagColor, gradeColor } from './SchoolTags'
import { MultiTagPicker, SUBJECT_PRESETS, TagPicker } from './TagPicker'
import { TagsManager } from './TagsManager'
import { TeacherResultAccess } from './TeacherResultAccess'
import { TeacherImport } from './Teaching'
import { StudentImport } from './StudentImport'
import { Grades } from './Grades'
import { Button } from './Button'
import { ListActionButton, ListActionGroup } from './ListActions'
import { send, useResource, type Row } from './api'
import { EntityTable, ErrorNotice } from './EntityTable'
import { MultipleRecordSelect, RecordSelect } from './RecordSelect'
import type { FilterField, FilterValues } from './recordFilters'
import { buildTeacherAssignments, readTeacherAssignments, type TeacherAssignment } from './teacherAssignments'

type LeaderScopeState = {
  grade_ids: string[]
  subject_mode: 'inherit' | 'selected' | 'all'
  subjects: string[]
  school_mode: 'inherit' | 'all' | 'selected'
  school_tags: string[]
}

const DEFAULT_LEADER_SCOPE: LeaderScopeState = {
  grade_ids: [],
  subject_mode: 'inherit',
  subjects: [],
  school_mode: 'inherit',
  school_tags: [],
}

function parseLeaderScope(raw?: Partial<LeaderScopeState>): LeaderScopeState {
  const subs = Array.isArray(raw?.subjects) ? raw.subjects.map(String).filter(Boolean) : []
  const subjectMode =
    raw?.subject_mode === 'all' || raw?.subject_mode === 'selected' || raw?.subject_mode === 'inherit'
      ? raw.subject_mode
      : subs.length
        ? 'selected'
        : 'inherit'
  return {
    grade_ids: Array.isArray(raw?.grade_ids) ? raw.grade_ids.map(String) : [],
    subject_mode: subjectMode,
    subjects: subs,
    school_mode: (raw?.school_mode as LeaderScopeState['school_mode']) || 'inherit',
    school_tags: Array.isArray(raw?.school_tags) ? raw.school_tags.map(String) : [],
  }
}

const BUILTIN_ROLE_NAMES = new Set(['班主任', '学科组长', '年级段长'])

export function Personnel({
  systemAdmin = false,
  tab,
  onTab,
}: {
  systemAdmin?: boolean
  tab?: string
  onTab?: (key: string) => void
}) {
  const classes = useResource<Row[]>('/classes', [])
  const students = useResource<Row[]>('/students', [])
  const users = useResource<Row[]>('/users', [])
  const grades = useResource<Row[]>('/grades', [])
  const subjects = useResource<Row[]>('/subjects', [])
  const subjectTags = useResource<Row[]>('/subject-tags', [])
  const electives = useResource<Row[]>('/electives', [])
  const tagMap = useResource<{
    tags: Row[]
    by_student: Record<string, string[]>
    colors: Record<string, string>
    school_tags?: string[]
    permission_tags?: Row[]
  }>('/tags/student-map', { tags: [], by_student: {}, colors: {}, school_tags: [], permission_tags: [] })

  const [selected, setSelected] = useState<Row | null>(null)
  const [accessTeacher, setAccessTeacher] = useState<Row | null>(null)
  const [kind, setKind] = useState('classes')
  const [name, setName] = useState('')
  const [grade, setGrade] = useState('')
  const [candidate, setCandidate] = useState('')
  const [classId, setClassId] = useState('')
  const [classType, setClassType] = useState('administrative')
  const [classSubject, setClassSubject] = useState('')
  const [classMembers, setClassMembers] = useState<string[]>([])
  const [previousMembers, setPreviousMembers] = useState<string[]>([])
  const [teachingClassIds, setTeachingClassIds] = useState<string[]>([])
  const [password, setPassword] = useState('')
  const [role, setRole] = useState('teacher')
  const [busy, setBusy] = useState(false)
  const [teachers, setTeachers] = useState<string[]>([])
  const [roles, setRoles] = useState<Record<string, { subjects: string[]; homeroom: boolean | null }>>({})
  const [classTags, setClassTags] = useState<string[]>([])
  const [classSchoolTags, setClassSchoolTags] = useState<string[]>([])
  const [studentTags, setStudentTags] = useState<string[]>([])
  const [studentExtraNumbers, setStudentExtraNumbers] = useState<string[]>([])
  const [studentElectives, setStudentElectives] = useState<string[]>([])
  const [teacherSubjects, setTeacherSubjects] = useState<string[]>([])
  const [teacherGradeIds, setTeacherGradeIds] = useState<string[]>([])
  const [teacherSchoolTags, setTeacherSchoolTags] = useState<string[]>([])
  const [teacherCustomTags, setTeacherCustomTags] = useState<string[]>([])
  const [teacherIsSubjectLeader, setTeacherIsSubjectLeader] = useState(false)
  const [subjectLeaderScope, setSubjectLeaderScope] = useState<LeaderScopeState>(DEFAULT_LEADER_SCOPE)
  const [teacherIsGradeLeader, setTeacherIsGradeLeader] = useState(false)
  const [gradeLeaderScope, setGradeLeaderScope] = useState<LeaderScopeState>(DEFAULT_LEADER_SCOPE)
  const [teacherClassIds, setTeacherClassIds] = useState<string[]>([])
  const [previousAssignments, setPreviousAssignments] = useState<TeacherAssignment[]>([])
  const [classSubjects, setClassSubjects] = useState<Record<string, string[]>>({})
  const [teacherIsHomeroom, setTeacherIsHomeroom] = useState(false)
  const [teacherHomeroomClassIds, setTeacherHomeroomClassIds] = useState<string[]>([])
  const [selectedUserIds, setSelectedUserIds] = useState<string[]>([])
  const [selectedClassIds, setSelectedClassIds] = useState<string[]>([])
  const [selectedStudentIds, setSelectedStudentIds] = useState<string[]>([])
  const [batchTagOpen, setBatchTagOpen] = useState(false)
  const [batchTagTarget, setBatchTagTarget] = useState<'classes' | 'students'>('classes')
  const [batchTagMode, setBatchTagMode] = useState<'replace' | 'add' | 'clear'>('replace')
  const [batchTags, setBatchTags] = useState<string[]>([])
  const [batchPwdOpen, setBatchPwdOpen] = useState(false)
  const [batchPwd, setBatchPwd] = useState('')
  const [batchRoleOpen, setBatchRoleOpen] = useState(false)
  const [batchRole, setBatchRole] = useState<'teacher' | 'manager'>('teacher')
  const [teacherFilters, setTeacherFilters] = useState<FilterValues>({})
  const [classFilters, setClassFilters] = useState<FilterValues>({})
  const [studentFilters, setStudentFilters] = useState<FilterValues>({})
  const { message, modal } = App.useApp()

  const applyTeacherFilter = (key: string, val: string) => {
    if (!val) return
    setTeacherFilters(prev => {
      const cur = prev[key] || []
      return { ...prev, [key]: cur.includes(val) ? cur : [...cur, val] }
    })
  }
  const applyClassFilter = (key: string, val: string) => {
    if (!val) return
    setClassFilters(prev => {
      const cur = prev[key] || []
      return { ...prev, [key]: cur.includes(val) ? cur : [...cur, val] }
    })
  }
  const applyStudentFilter = (key: string, val: string) => {
    if (!val) return
    setStudentFilters(prev => {
      const cur = prev[key] || []
      return { ...prev, [key]: cur.includes(val) ? cur : [...cur, val] }
    })
  }
  const applyClassTagFilter = (tagName: string) => applyClassFilter('tag', tagName)
  const applyStudentTagFilter = (tagName: string) => applyStudentFilter('tag', tagName)
  const jumpToStudentsByTag = (tagName: string) => {
    const matchedTag = (tagMap.data.tags || []).find(t => t.name === tagName)
    if (tagName === '班主任' || matchedTag?.category === 'role') {
      setTeacherFilters({ tag: [tagName] })
      onTab?.('users')
      return
    }
    setStudentFilters({ tag: [tagName] })
    onTab?.('students')
  }
  const jumpToTeachersByTag = (tagName: string) => {
    const matchedTag = (tagMap.data.tags || []).find(t => t.name === tagName)
    if (matchedTag?.category === 'school') {
      setTeacherFilters({ school: [tagName] })
    } else {
      setTeacherFilters({ tag: [tagName] })
    }
    onTab?.('users')
  }
  const jumpToClassesByTag = (row: Row) => {
    if (row.category === 'grade' && row.ref_id) setClassFilters({ grade: [row.ref_id] })
    else setClassFilters({ tag: [row.name] })
    onTab?.('classes')
  }

  const subjectChoices = [
    ...new Set([...subjectTags.data.map(t => t.name), ...subjects.data.map(s => s.name), ...SUBJECT_PRESETS, '技术', '信息技术', '通用技术'].filter(Boolean)),
  ].map(value => ({
    label: String(value),
    value: String(value),
  }))
  const tagColors = tagMap.data.colors || {}
  const schoolTagNames = useMemo(
    () =>
      [
        ...new Set([
          ...(tagMap.data.school_tags || []),
          ...(tagMap.data.tags || []).filter(t => t.category === 'school').map(t => String(t.name)),
        ].filter(Boolean)),
      ],
    [tagMap.data.school_tags, tagMap.data.tags],
  )
  const schoolTagSet = useMemo(() => new Set(schoolTagNames), [schoolTagNames])
  const schoolTagOptions = useMemo(
    () => schoolTagNames.map(value => ({ value, label: value, color: tagColors[value] || 'geekblue' })),
    [schoolTagNames, tagColors],
  )
  const customTagNames = useMemo(
    () =>
      [
        ...new Set([
          ...DEFAULT_CLASS_TAGS,
          ...(tagMap.data.tags || []).filter(t => !t.builtin && t.category !== 'school').map(t => String(t.name)),
          ...classes.data.flatMap(c => (Array.isArray(c.tags) ? c.tags.map(String) : [])),
        ].filter(t => Boolean(t) && !schoolTagSet.has(t) && !BUILTIN_ROLE_NAMES.has(t))),
      ],
    [tagMap.data.tags, classes.data, schoolTagSet],
  )
  const classTagOptions = useMemo(() => customTagNames.map(value => ({ value, label: value })), [customTagNames])
  const permissionSummaries = useMemo(
    () => new Map(
      (tagMap.data.tags || [])
        .filter(t => !t.builtin && t.category === 'custom' && t.permissions?.enabled)
        .map(t => [String(t.name), String(t.permission_summary || '')]),
    ),
    [tagMap.data.tags],
  )
  const teacherTagOptions = useMemo(() => {
    const names = new Set(customTagNames)
    for (const u of users.data) {
      for (const tag of u.tags || []) {
        if (tag && !schoolTagSet.has(tag) && !BUILTIN_ROLE_NAMES.has(tag)) names.add(tag)
      }
    }
    return [...names].map(value => ({
      value,
      label: permissionSummaries.has(value) ? `${value}（权限）` : value,
      color: classTagColor(value, tagColors),
    }))
  }, [customTagNames, users.data, schoolTagSet, permissionSummaries, tagColors])
  const selectedPermissionTags = teacherCustomTags.filter(tag => permissionSummaries.has(tag))
  const allTagOptions = useMemo(
    () =>
      [...new Set([...(tagMap.data.tags || []).map(t => String(t.name)), ...customTagNames].filter(Boolean))].map(value => ({
        value,
        label: value,
      })),
    [tagMap.data.tags, customTagNames],
  )
  const studentAllTags = (s: Row) => tagMap.data.by_student?.[s.id] || [...(classes.data.find(c => c.id === s.class_id)?.tags || []), ...(s.tags || [])]
  const editingStudentGradeId = useMemo(
    () => classes.data.find(c => c.id === classId)?.grade_id || '',
    [classes.data, classId],
  )
  const requiredSubjectNames = useMemo(
    () =>
      [
        ...new Set(
          electives.data
            .filter(el => el.grade_id === editingStudentGradeId && el.kind_of_subject === 'required')
            .map(el => String(el.subject || '').trim())
            .filter(Boolean),
        ),
      ],
    [electives.data, editingStudentGradeId],
  )
  const electiveSubjectOptions = useMemo(() => {
    const requiredSet = new Set(requiredSubjectNames)
    const names = [
      ...new Set(
        [
          ...subjectTags.data.map(t => String(t.name || '').trim()),
          ...electives.data
            .filter(el => el.grade_id === editingStudentGradeId)
            .map(el => String(el.subject || '').trim()),
          ...SUBJECT_PRESETS,
        ].filter(name => Boolean(name) && !requiredSet.has(name)),
      ),
    ]
    return names.map(value => ({
      value,
      label: value,
      color: tagColors[value] || 'geekblue',
    }))
  }, [subjectTags.data, electives.data, editingStudentGradeId, requiredSubjectNames, tagColors])
  const gradeName = (id: string) => grades.data.find(g => g.id === id)?.name
  const classLabel = (id: string) => {
    const c = classes.data.find(item => item.id === id)
    return c ? [gradeName(c.grade_id), c.name, c.class_type === 'teaching' ? c.subject : ''].filter(Boolean).join(' · ') : ''
  }
  const teacherName = (id: string) => users.data.find(u => u.id === id)?.name || id
  const gradeOptions = grades.data.map(g => ({ value: g.id, label: g.name }))
  const teacherOptions = users.data.filter(u => ['teacher', 'manager'].includes(u.role)).map(u => ({ value: u.id, label: u.name }))
  const classTypeOptions = [{ value: 'administrative', label: '行政班' }, { value: 'teaching', label: '走班' }]
  const teachingOptions = classes.data.filter(c => c.class_type === 'teaching').map(c => ({ value: c.id, label: classLabel(c.id), gradeId: c.grade_id }))
  const classFields: FilterField<Row>[] = [
    { key: 'class_type', label: '班级属性', options: classTypeOptions, values: c => [c.class_type || 'administrative'] },
    { key: 'grade', label: '年级', options: gradeOptions, values: c => [c.grade_id] },
    ...(schoolTagOptions.length
      ? [{ key: 'school', label: '学校', options: schoolTagOptions, values: (c: Row) => (c.tags || []).filter((t: string) => schoolTagSet.has(t)) }]
      : []),
    { key: 'tag', label: '标签', options: [...schoolTagOptions, ...classTagOptions], values: c => c.tags || [] },
    { key: 'teacher', label: '任教教师', options: teacherOptions, values: c => c.teacher_ids || [] },
  ]
  const teacherMetaById = useMemo(() => {
    const gradeById = new Map(grades.data.map(g => [g.id, g.name]))
    const map = new Map<
      string,
      {
        subjects: string[]
        gradeIds: string[]
        schoolTags: string[]
        tags: string[]
        classes: { id: string; label: string; homeroom: boolean }[]
        homeroomClasses: { id: string; label: string }[]
      }
    >()
    const ensure = (uid: string) => {
      let item = map.get(uid)
      if (!item) {
        item = { subjects: [], gradeIds: [], schoolTags: [], tags: [], classes: [], homeroomClasses: [] }
        map.set(uid, item)
      }
      return item
    }
    for (const u of users.data) {
      const meta = ensure(u.id)
      for (const s of (u.subjects || []) as string[]) {
        if (s && !meta.subjects.includes(s)) meta.subjects.push(s)
      }
      for (const gid of (u.grade_ids || []) as string[]) {
        if (gid && !meta.gradeIds.includes(gid)) meta.gradeIds.push(gid)
      }
      for (const st of (u.school_tags || []) as string[]) {
        if (st && !meta.schoolTags.includes(st)) meta.schoolTags.push(st)
      }
      for (const t of (u.tags || []) as string[]) {
        if (!t) continue
        if (schoolTagSet.has(t)) {
          if (!meta.schoolTags.includes(t)) meta.schoolTags.push(t)
        } else if (!meta.tags.includes(t)) {
          meta.tags.push(t)
        }
      }
    }
    for (const c of classes.data) {
      const gName = gradeById.get(c.grade_id) || ''
      const label = [gName, c.name].filter(Boolean).join(' · ')
      const teaching = (c.teaching || {}) as Record<string, { subjects?: string[]; homeroom?: boolean | null }>
      const uids = new Set<string>([...(c.teacher_ids || []), ...Object.keys(teaching)])
      for (const uid of uids) {
        const meta = ensure(uid)
        const roleInfo = teaching[uid] || {}
        for (const s of roleInfo.subjects || []) {
          if (s && !meta.subjects.includes(s)) meta.subjects.push(s)
        }
        if (c.grade_id && !meta.gradeIds.includes(c.grade_id)) meta.gradeIds.push(c.grade_id)
        if (!meta.classes.some(item => item.id === c.id)) {
          meta.classes.push({ id: c.id, label, homeroom: roleInfo.homeroom === true })
        }
        if (roleInfo.homeroom === true && !meta.homeroomClasses.some(item => item.id === c.id)) {
          meta.homeroomClasses.push({ id: c.id, label })
          if (!meta.tags.includes('班主任')) meta.tags.unshift('班主任')
        }
      }
    }
    return map
  }, [classes.data, grades.data, users.data, schoolTagSet])

  const taughtSubjectOptions = useMemo(() => {
    const names = new Set<string>()
    for (const meta of teacherMetaById.values()) {
      for (const s of meta.subjects) names.add(s)
    }
    for (const c of subjectChoices) names.add(c.value)
    return [...names].sort().map(value => ({ value, label: value }))
  }, [teacherMetaById, subjectChoices])

  const teacherFields: FilterField<Row>[] = [
    {
      key: 'role',
      label: '角色',
      options: [
        { value: 'teacher', label: '阅卷教师' },
        { value: 'manager', label: '管理教师' },
        { value: 'admin', label: '系统管理员' },
      ],
      values: u => [u.role || 'teacher'],
    },
    ...(schoolTagOptions.length
      ? [{ key: 'school', label: '学校', options: schoolTagOptions, values: (u: Row) => teacherMetaById.get(u.id)?.schoolTags || [] }]
      : []),
    {
      key: 'subject',
      label: '任课科目',
      options: taughtSubjectOptions,
      values: u => teacherMetaById.get(u.id)?.subjects || [],
    },
    {
      key: 'grade',
      label: '任教年级',
      options: gradeOptions,
      values: u => teacherMetaById.get(u.id)?.gradeIds || [],
    },
    {
      key: 'tag',
      label: '标签',
      options: [
        { value: '班主任', label: '班主任' },
        { value: '学科组长', label: '学科组长' },
        { value: '年级段长', label: '年级段长' },
        ...teacherTagOptions,
      ],
      values: u => teacherMetaById.get(u.id)?.tags || [],
    },
    {
      key: 'class',
      label: '任教班级',
      options: classes.data.map(c => ({ value: c.id, label: classLabel(c.id) })),
      values: u => (teacherMetaById.get(u.id)?.classes || []).map(c => c.id),
    },
  ]
  const studentFields: FilterField<Row>[] = [
    { key: 'grade', label: '年级', options: gradeOptions, values: s => [classes.data.find(c => c.id === s.class_id)?.grade_id || ''] },
    { key: 'tag', label: '标签', options: allTagOptions, values: s => studentAllTags(s) },
    { key: 'class', label: '班级', options: classes.data.map(c => ({ value: c.id, label: classLabel(c.id) })), values: s => [s.class_id, ...(s.teaching_class_ids || [])] },
  ]

  const validUserIds = useMemo(
    () => selectedUserIds.filter(id => users.data.some(u => u.id === id && u.role === 'teacher')),
    [selectedUserIds, users.data],
  )
  const validClassIds = useMemo(
    () => selectedClassIds.filter(id => classes.data.some(c => c.id === id)),
    [selectedClassIds, classes.data],
  )
  const validStudentIds = useMemo(
    () => selectedStudentIds.filter(id => students.data.some(s => s.id === id)),
    [selectedStudentIds, students.data],
  )

  const reloadAll = async () => {
    await Promise.all([classes.reload(), students.reload(), users.reload(), grades.reload(), subjectTags.reload(), electives.reload(), tagMap.reload()])
  }

  async function save() {
    if (!selected || busy) return
    setBusy(true)
    try {
      if (kind === 'users' && password && (Array.from(password).length < 10 || Array.from(password).length > 200)) {
        throw new Error('密码需 10 至 200 个字符')
      }
      const editingTeacher = kind === 'users' && ['teacher', 'manager'].includes(role)
      const assignments = editingTeacher ? buildTeacherAssignments(
        classes.data, teacherClassIds, teacherIsHomeroom ? teacherHomeroomClassIds : [], classSubjects,
      ) : []
      let teaching: Record<string, unknown> | undefined
      if (editingTeacher) {
        const missing = assignments.find(a => !a.subjects.length && !a.homeroom &&
          !previousAssignments.some(old => old.class_id === a.class_id && !old.subjects.length && !old.homeroom))
        if (missing) throw new Error(`请为${classLabel(missing.class_id)}选择任教科目`)
        if (teacherIsSubjectLeader && subjectLeaderScope.subject_mode === 'selected' && !subjectLeaderScope.subjects.length) {
          throw new Error('请为学科组长指定负责学科')
        }
        if (teacherIsGradeLeader && gradeLeaderScope.subject_mode === 'selected' && !gradeLeaderScope.subjects.length) {
          throw new Error('请为年级段长指定负责学科')
        }
        if (teacherIsSubjectLeader && subjectLeaderScope.school_mode === 'selected' && !subjectLeaderScope.school_tags.length) {
          throw new Error('请为学科组长指定负责学校')
        }
        if (teacherIsGradeLeader && gradeLeaderScope.school_mode === 'selected' && !gradeLeaderScope.school_tags.length) {
          throw new Error('请为年级段长指定负责学校')
        }
        const mergedTags = [
          ...teacherCustomTags.filter(t => !BUILTIN_ROLE_NAMES.has(t) && !schoolTagSet.has(t)),
          ...(teacherIsSubjectLeader ? ['学科组长'] : []),
          ...(teacherIsGradeLeader ? ['年级段长'] : []),
        ]
        const permissionScopes: Record<string, unknown> = {}
        if (teacherIsSubjectLeader) {
          permissionScopes.subject_leader = {
            grade_ids: subjectLeaderScope.grade_ids,
            subject_mode: subjectLeaderScope.subject_mode,
            subjects: subjectLeaderScope.subject_mode === 'selected' ? subjectLeaderScope.subjects : [],
            school_mode: subjectLeaderScope.school_mode,
            school_tags: subjectLeaderScope.school_mode === 'selected' ? subjectLeaderScope.school_tags : [],
          }
        }
        if (teacherIsGradeLeader) {
          permissionScopes.grade_leader = {
            grade_ids: gradeLeaderScope.grade_ids,
            subject_mode: gradeLeaderScope.subject_mode,
            subjects: gradeLeaderScope.subject_mode === 'selected' ? gradeLeaderScope.subjects : [],
            school_mode: gradeLeaderScope.school_mode,
            school_tags: gradeLeaderScope.school_mode === 'selected' ? gradeLeaderScope.school_tags : [],
          }
        }
        teaching = {
          subjects: teacherSubjects,
          grade_ids: teacherGradeIds,
          school_tags: teacherSchoolTags,
          tags: mergedTags,
          permission_scopes: permissionScopes,
          assignments,
          previous_subjects: selected.subjects || [],
          previous_grade_ids: selected.grade_ids || [],
          previous_tags: selected.tags || [],
          previous_school_tags: selected.school_tags || [],
          previous_permission_scopes: selected.permission_scopes || {},
          previous_assignments: previousAssignments,
        }
      }
      if (kind === 'users') {
        const accountChanged = name !== selected.name || role !== selected.role
        if (accountChanged) {
          await send(`/users/${selected.id}`, {
            name, role, previous_name: selected.name, previous_role: selected.role, teaching,
          }, 'PUT')
        } else if (teaching) {
          await send(`/teaching/teacher/${selected.id}`, teaching, 'PUT')
        }
        if (password) {
          try {
            await send(`/users/${selected.id}/reset-password`, { password })
          } catch (error) {
            if (!accountChanged && !teaching) throw error
            setSelected(null)
            await reloadAll()
            throw new Error(`账号资料已保存，重置密码失败。${(error as Error).message}`)
          }
        }
      } else if (kind === 'classes') {
        await send(`/classes/${selected.id}`, {
          name,
          grade_id: grade,
          class_type: classType,
          subject: classType === 'teaching' ? classSubject : '',
          ...(classType === 'teaching' ? { student_ids: classMembers, previous_student_ids: previousMembers } : {}),
          tags: [...new Set([...classSchoolTags, ...classTags.filter(t => !schoolTagSet.has(t))])],
          teacher_ids: teachers,
          teaching: Object.fromEntries(teachers.filter(id => classType === 'teaching' || roles[id]).map(id => [id, classType === 'teaching' ? { subjects: [classSubject], homeroom: false } : roles[id]])),
          previous_teaching: selected.teaching || {},
          previous_teacher_ids: selected.teacher_ids || [],
        }, 'PUT')
      } else if (kind === 'students') {
        await send(`/students/${selected.id}`, {
          name,
          candidate_number: candidate,
          extra_candidate_numbers: studentExtraNumbers,
          class_id: classId,
          teaching_class_ids: teachingClassIds,
          tags: studentTags,
          ...(electives.loaded && !electives.error && editingStudentGradeId
            ? { elective_subjects: studentElectives.filter(s => !requiredSubjectNames.includes(s)) }
            : {}),
        }, 'PUT')
      }
      message.success('已保存')
      setSelected(null)
      await reloadAll()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function saveBatchTags() {
    const ids = batchTagTarget === 'classes' ? validClassIds : validStudentIds
    if (!ids.length || busy) return
    setBusy(true)
    try {
      const endpoint = batchTagTarget === 'classes' ? '/classes/batch-tags' : '/students/batch-tags'
      const body =
        batchTagTarget === 'classes'
          ? { class_ids: ids, tags: batchTags, mode: batchTagMode }
          : { student_ids: ids, tags: batchTags, mode: batchTagMode }
      const res = await send<{ updated: number }>(endpoint, body)
      message.success(`已更新 ${res.updated} 项标签`)
      setBatchTagOpen(false)
      await reloadAll()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function saveBatchPassword() {
    if (!validUserIds.length || busy) return
    if (batchPwd.length < 10 || batchPwd.length > 200) {
      message.warning('密码需 10 至 200 个字符')
      return
    }
    setBusy(true)
    try {
      const res = await send<{ updated: number }>('/users/batch-reset-password', {
        user_ids: validUserIds,
        password: batchPwd,
      })
      message.success(`已将 ${res.updated} 个账号的密码重置为指定密码`)
      setBatchPwdOpen(false)
      setBatchPwd('')
      setSelectedUserIds([])
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  function confirmBatchForceLogout() {
    if (!validUserIds.length || busy) return
    modal.confirm({
      title: `强制下线已选 ${validUserIds.length} 个教师账号？`,
      content: '操作后这些账号当前的登录会话将立即失效，需要重新登录。',
      okText: '确认下线',
      cancelText: '取消',
      onOk: async () => {
        const res = await send<{ updated: number }>('/users/batch-force-logout', { user_ids: validUserIds })
        message.success(`已强制下线 ${res.updated} 个账号`)
        setSelectedUserIds([])
      },
    })
  }

  async function saveBatchRole() {
    if (!validUserIds.length || busy) return
    setBusy(true)
    try {
      const res = await send<{ updated: number }>('/users/batch-role', {
        user_ids: validUserIds,
        role: batchRole,
      })
      message.success(`已更新 ${res.updated} 个账号的角色`)
      setBatchRoleOpen(false)
      setSelectedUserIds([])
      await reloadAll()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  function edit(type: string, row: Row) {
    if (type === 'users' && (!classes.loaded || classes.error)) {
      message.warning('请等待班级数据加载完成后再编辑教师')
      return
    }
    setTeachers(row.teacher_ids || [])
    setRoles(row.teaching || {})
    const rawTags = Array.isArray(row.tags) ? row.tags.map(String) : []
    setClassSchoolTags(rawTags.filter(t => schoolTagSet.has(t)))
    setClassTags(rawTags.filter(t => !schoolTagSet.has(t)))
    setStudentTags(rawTags)
    setStudentExtraNumbers(Array.isArray(row.extra_candidate_numbers) ? row.extra_candidate_numbers.map(String) : [])
    if (type === 'students') {
      const studentGradeId = classes.data.find(c => c.id === row.class_id)?.grade_id || ''
      const currentElectives = [
        ...new Set(
          electives.data
            .filter(
              el =>
                el.grade_id === studentGradeId &&
                el.kind_of_subject !== 'required' &&
                Array.isArray(el.student_ids) &&
                el.student_ids.includes(row.id),
            )
            .map(el => String(el.subject || '').trim())
            .filter(Boolean),
        ),
      ]
      setStudentElectives(currentElectives)
    } else {
      setStudentElectives([])
    }
    if (type === 'users') {
      const snapshot = readTeacherAssignments(classes.data, row.id)
      setPreviousAssignments(snapshot)
      setClassSubjects(Object.fromEntries(snapshot.filter(a => a.subjects.length).map(a => [a.class_id, a.subjects])))
      const taughtIds = snapshot.filter(a => a.subjects.length || !a.homeroom).map(a => a.class_id)
      const hrIds = snapshot.filter(a => a.homeroom).map(a => a.class_id)
      const rowTags = Array.isArray(row.tags) ? row.tags.map(String) : []
      const rowSchools = Array.isArray(row.school_tags) ? row.school_tags.map(String) : []
      const scopes = (row.permission_scopes || {}) as Record<string, Partial<LeaderScopeState>>
      setTeacherSubjects(row.subjects || [])
      setTeacherGradeIds(row.grade_ids || [])
      setTeacherSchoolTags([...new Set([...rowSchools, ...rowTags.filter(t => schoolTagSet.has(t))])])
      setTeacherIsSubjectLeader(rowTags.includes('学科组长'))
      setSubjectLeaderScope(parseLeaderScope(scopes.subject_leader))
      setTeacherIsGradeLeader(rowTags.includes('年级段长'))
      setGradeLeaderScope(parseLeaderScope(scopes.grade_leader))
      setTeacherCustomTags(rowTags.filter(t => !BUILTIN_ROLE_NAMES.has(t) && !schoolTagSet.has(t)))
      setTeacherClassIds(taughtIds)
      setTeacherIsHomeroom(hrIds.length > 0)
      setTeacherHomeroomClassIds(hrIds)
    }
    setKind(type)
    setSelected(row)
    setRole(row.role || 'teacher')
    setName(row.name)
    setGrade(row.grade_id || '')
    setCandidate(row.candidate_number || '')
    setClassId(row.class_id || '')
    setClassType(row.class_type || 'administrative')
    setClassSubject(row.subject || '')
    if (type === 'classes') {
      const ids = students.data.filter(s => (s.teaching_class_ids || []).includes(row.id)).map(s => s.id)
      setClassMembers(ids)
      setPreviousMembers(ids)
    }
    setTeachingClassIds(row.teaching_class_ids || [])
    setPassword('')
  }

  return (
    <>
      <ErrorNotice error={classes.error || students.error || users.error || grades.error || electives.error || tagMap.error} retry={reloadAll} />
      <Tabs
        activeKey={tab === 'teaching' ? 'users' : tab}
        onChange={onTab}
        items={[
          {
            key: 'users',
            label: '教师账号',
            children: (
              <EntityTable
                hideTitle
                filterFields={teacherFields}
                filterValues={teacherFilters}
                onFilterValuesChange={setTeacherFilters}
                searchText={u => {
                  const meta = teacherMetaById.get(u.id)
                  return [
                    u.username,
                    u.name,
                    u.role === 'admin' ? '系统管理员' : u.role === 'manager' ? '管理教师' : '阅卷教师',
                    ...(meta?.subjects || []),
                    ...(meta?.gradeIds.map(id => gradeName(id) || '') || []),
                    ...(meta?.schoolTags || []),
                    ...(meta?.tags || []),
                    ...(meta?.classes.map(c => c.label) || []),
                  ]
                }}
                resource={users}
                allowImport={false}
                extra={
                  <TeacherImport
                    classes={classes.data}
                    users={users.data}
                    grades={grades.data}
                    reload={async () => Promise.all([users.reload(), classes.reload()])}
                  />
                }
                path="/users"
                title="教师账号"
                rowSelection={{
                  selectedRowKeys: validUserIds,
                  onChange: keys => setSelectedUserIds(keys.map(String)),
                  getCheckboxProps: row => ({ disabled: row.role !== 'teacher' }),
                }}
                selectionBar={
                  validUserIds.length > 0 && (
                    <div className="selection-action-bar">
                      <span className="selection-action-summary">已选 {validUserIds.length} 个教师账号</span>
                      <Space size={8} wrap>
                        <Button
                          size="small"
                          onClick={() => {
                            setBatchPwd('')
                            setBatchPwdOpen(true)
                          }}
                        >
                          批量重置密码（{validUserIds.length}）
                        </Button>
                        <Button size="small" onClick={confirmBatchForceLogout}>
                          批量强制下线
                        </Button>
                        {systemAdmin && (
                          <Button
                            size="small"
                            onClick={() => {
                              setBatchRole('teacher')
                              setBatchRoleOpen(true)
                            }}
                          >
                            批量设置角色
                          </Button>
                        )}
                        <BatchDeleteButton
                          kind="users"
                          ids={validUserIds}
                          onDeleted={async () => {
                            setSelectedUserIds([])
                            await reloadAll()
                          }}
                        />
                        <Button size="small" type="text" onClick={() => setSelectedUserIds([])}>
                          清空选择
                        </Button>
                      </Space>
                    </div>
                  )
                }
                fields={[
                  { name: 'username', label: '账号' },
                  { name: 'name', label: '姓名' },
                  { name: 'password', label: '初始密码', type: 'password' },
                  {
                    name: 'role',
                    label: '角色',
                    type: 'select',
                    initial: 'teacher',
                    options: [
                      { label: '阅卷教师', value: 'teacher' },
                      ...(systemAdmin
                        ? [
                            { label: '管理教师', value: 'manager' },
                            { label: '系统管理员', value: 'admin' },
                          ]
                        : []),
                    ],
                  },
                ]}
                columns={[
                  { title: '账号', dataIndex: 'username' },
                  { title: '姓名', dataIndex: 'name' },
                  {
                    title: '角色',
                    dataIndex: 'role',
                    render: (value: string) => {
                      const label = value === 'admin' ? '系统管理员' : value === 'manager' ? '管理教师' : '阅卷教师'
                      return (
                        <Tag
                          color={value === 'admin' ? 'red' : value === 'manager' ? 'purple' : 'default'}
                          style={{ cursor: 'pointer', marginInlineEnd: 0 }}
                          onClick={() => applyTeacherFilter('role', value || 'teacher')}
                        >
                          {label}
                        </Tag>
                      )
                    },
                  },
                  {
                    title: '所属学校',
                    render: (_, row) => {
                      const schools = teacherMetaById.get(row.id)?.schoolTags || []
                      return schools.length ? (
                        <ClassTags tags={schools} colorMap={tagColors} onTagClick={s => applyTeacherFilter('school', s)} />
                      ) : (
                        '—'
                      )
                    },
                  },
                  {
                    title: '任课科目',
                    render: (_, row) => {
                      const list = teacherMetaById.get(row.id)?.subjects || []
                      return list.length ? (
                        <ClassTags tags={list} colorMap={tagColors} onTagClick={s => applyTeacherFilter('subject', s)} />
                      ) : (
                        '—'
                      )
                    },
                  },
                  {
                    title: '任教年级',
                    render: (_, row) => {
                      const gids = teacherMetaById.get(row.id)?.gradeIds || []
                      return gids.length ? (
                        <Space size={4} wrap>
                          {gids.map(gid => (
                            <GradeTag key={gid} name={gradeName(gid)} onClick={() => applyTeacherFilter('grade', gid)} />
                          ))}
                        </Space>
                      ) : (
                        '—'
                      )
                    },
                  },
                  {
                    title: '标签',
                    render: (_, row) => {
                      const tags = teacherMetaById.get(row.id)?.tags || []
                      return tags.length ? (
                        <ClassTags tags={tags} colorMap={tagColors} onTagClick={t => applyTeacherFilter('tag', t)} />
                      ) : (
                        '—'
                      )
                    },
                  },
                  {
                    title: '任教班级',
                    render: (_, row) => {
                      const cls = teacherMetaById.get(row.id)?.classes || []
                      if (!cls.length) return '—'
                      const labels = cls.map(c => c.label)
                      const labelToId = new Map(cls.map((c, idx) => [labels[idx], c.id]))
                      return (
                        <ClassTags
                          tags={labels}
                          onTagClick={label => {
                            const cid = labelToId.get(label)
                            if (cid) applyTeacherFilter('class', cid)
                          }}
                        />
                      )
                    },
                  },
                  {
                    title: '操作',
                    className: 'row-actions',
                    render: (_, row) => (
                      <ListActionGroup>
                        <ListActionButton disabled={!systemAdmin && row.role !== 'teacher'} onClick={() => edit('users', row)}>
                          编辑 / 任教
                        </ListActionButton>
                        {systemAdmin && (
                          <ListActionButton
                            disabled={!classes.loaded || !grades.loaded || !!classes.error || !!grades.error}
                            onClick={() => setAccessTeacher(row)}
                          >
                            查看权限
                          </ListActionButton>
                        )}
                        {row.role === 'teacher' && (
                          <DeleteRecord
                            kind="users"
                            row={row}
                            reload={async () => {
                              setSelectedUserIds(ids => ids.filter(id => id !== row.id))
                              await reloadAll()
                            }}
                          />
                        )}
                      </ListActionGroup>
                    ),
                  },
                ]}
              />
            ),
          },
          {
            key: 'grades',
            label: '年级',
            children: <Grades onChanged={reloadAll} />,
          },
          {
            key: 'classes',
            label: '班级',
            children: (
              <EntityTable
                hideTitle
                filterFields={classFields}
                filterValues={classFilters}
                onFilterValuesChange={setClassFilters}
                resource={classes}
                searchText={c => [gradeName(c.grade_id), ...(c.tags || []), ...(c.teacher_ids || []).map(teacherName)]}
                path="/classes"
                title="班级"
                rowSelection={{
                  selectedRowKeys: validClassIds,
                  onChange: keys => setSelectedClassIds(keys.map(String)),
                }}
                selectionBar={
                  validClassIds.length > 0 && (
                    <div className="selection-action-bar">
                      <span className="selection-action-summary">已选 {validClassIds.length} 个班级</span>
                      <Space size={8}>
                        <Button
                          size="small"
                          onClick={() => {
                            setBatchTagTarget('classes')
                            setBatchTagMode('replace')
                            setBatchTags([])
                            setBatchTagOpen(true)
                          }}
                        >
                          批量设置标签（{validClassIds.length}）
                        </Button>
                        <BatchDeleteButton
                          kind="classes"
                          ids={validClassIds}
                          onDeleted={async () => {
                            setSelectedClassIds([])
                            await reloadAll()
                          }}
                        />
                        <Button size="small" type="text" onClick={() => setSelectedClassIds([])}>
                          清空选择
                        </Button>
                      </Space>
                    </div>
                  )
                }
                fields={[
                  { name: 'name', label: '班级名称' },
                  { name: 'class_type', label: '班级属性', type: 'select', options: classTypeOptions, initial: 'administrative' },
                  {
                    name: 'grade_id',
                    label: '年级',
                    type: 'select',
                    options: grades.data.filter(g => !g.archived).map(g => ({ label: g.name, value: g.id })),
                  },
                ]}
                creationFields={
                  <>
                    <Form.Item noStyle shouldUpdate={(prev, next) => prev.class_type !== next.class_type}>
                      {form => form.getFieldValue('class_type') === 'teaching' && (
                        <Form.Item name="subject" label="走班科目" rules={[{ required: true, message: '请选择走班科目' }]}>
                          <TagPicker allowCustom options={subjectChoices} />
                        </Form.Item>
                      )}
                    </Form.Item>
                  <Form.Item name="tags" label="自定义标签（可选）">
                    <MultiTagPicker
                      allowCustom
                      options={classTagOptions.map(o => ({ ...o, color: classTagColor(o.value, tagColors) }))}
                      customPlaceholder="输入自定义标签后按回车添加"
                    />
                  </Form.Item>
                  </>
                }
                columns={[
                  { title: '班级', dataIndex: 'name' },
                  { title: '属性', render: (_, c) => c.class_type === 'teaching' ? `走班 · ${c.subject}` : '行政班' },
                  {
                    title: '年级',
                    dataIndex: 'grade_id',
                    render: id => <GradeTag name={gradeName(id)} colorMap={tagColors} onClick={() => applyClassFilter('grade', id)} />,
                  },
                  { title: '自定义标签', dataIndex: 'tags', render: (tags: string[]) => <ClassTags tags={tags} colorMap={tagColors} onTagClick={applyClassTagFilter} /> },
                  {
                    title: '任教教师',
                    dataIndex: 'teacher_ids',
                    render: value => (
                      <Space wrap size={[4, 4]}>
                        {(value || []).map((id: string) => (
                          <Tag
                            key={id}
                            color="cyan"
                            style={{ cursor: 'pointer', marginInlineEnd: 0 }}
                            title={`点击筛选「${teacherName(id)}」任教的班级`}
                            onClick={e => {
                              e.stopPropagation()
                              applyClassFilter('teacher', id)
                            }}
                          >
                            {teacherName(id)}
                          </Tag>
                        ))}
                      </Space>
                    ),
                  },
                  {
                    title: '操作',
                    className: 'row-actions',
                    render: (_, row) => (
                      <ListActionGroup>
                        <ListActionButton onClick={() => edit('classes', row)}>编辑</ListActionButton>
                        <DeleteRecord
                          kind="classes"
                          row={row}
                          reload={async () => {
                            setSelectedClassIds(ids => ids.filter(id => id !== row.id))
                            await reloadAll()
                          }}
                        />
                      </ListActionGroup>
                    ),
                  },
                ]}
              />
            ),
          },
          {
            key: 'students',
            label: '学生',
            children: (
              <EntityTable
                hideTitle
                filterFields={studentFields}
                filterValues={studentFilters}
                onFilterValuesChange={setStudentFilters}
                resource={students}
                allowImport={false}
                extra={
                  <StudentImport
                    grades={grades.data}
                    schoolTags={schoolTagNames}
                    onSaved={async () => {
                      await reloadAll()
                    }}
                  />
                }
                searchText={s => [
                  classLabel(s.class_id),
                  ...(Array.isArray(s.extra_candidate_numbers) ? s.extra_candidate_numbers.map(String) : []),
                  ...studentAllTags(s),
                ]}
                path="/students"
                title="学生"
                rowSelection={{
                  selectedRowKeys: validStudentIds,
                  onChange: keys => setSelectedStudentIds(keys.map(String)),
                }}
                selectionBar={
                  validStudentIds.length > 0 && (
                    <div className="selection-action-bar">
                      <span className="selection-action-summary">已选 {validStudentIds.length} 名学生</span>
                      <Space size={8}>
                        <Button
                          size="small"
                          onClick={() => {
                            setBatchTagTarget('students')
                            setBatchTagMode('add')
                            setBatchTags([])
                            setBatchTagOpen(true)
                          }}
                        >
                          批量设置标签（{validStudentIds.length}）
                        </Button>
                        <BatchDeleteButton
                          kind="students"
                          ids={validStudentIds}
                          onDeleted={async () => {
                            setSelectedStudentIds([])
                            await reloadAll()
                          }}
                        />
                        <Button size="small" type="text" onClick={() => setSelectedStudentIds([])}>
                          清空选择
                        </Button>
                      </Space>
                    </div>
                  )
                }
                fields={[
                  { name: 'name', label: '姓名' },
                  { name: 'candidate_number', label: '准考证号' },
                  {
                    name: 'class_id',
                    label: '行政班',
                    type: 'select',
                    options: classes.data.filter(c => c.class_type !== 'teaching').map(c => ({
                      label: `${grades.data.find(g => g.id === c.grade_id)?.name || c.grade || ''} · ${c.name}`,
                      value: c.id,
                    })),
                  },
                ]}
                creationFields={
                  <>
                    <Form.Item noStyle shouldUpdate={(prev, next) => prev.class_id !== next.class_id}>
                      {form => {
                        const classGrade = classes.data.find(c => c.id === form.getFieldValue('class_id'))?.grade_id
                        return <Form.Item name="teaching_class_ids" label="走班班级">
                          <Select mode="multiple" disabled={!classGrade} optionFilterProp="label"
                            options={teachingOptions.filter(c => c.gradeId === classGrade)} />
                        </Form.Item>
                      }}
                    </Form.Item>
                    <Form.Item name="extra_candidate_numbers" label="附加准考证号（可选）">
                      <Select
                        mode="tags"
                        tokenSeparators={[',', '，', '、', ';', ' ']}
                        placeholder="输入数字考号后按回车添加"
                      />
                    </Form.Item>
                    <Form.Item name="tags" label="标签（可选）">
                      <MultiTagPicker
                        allowCustom
                        options={[...schoolTagOptions, ...classTagOptions.map(o => ({ ...o, color: classTagColor(o.value, tagColors) }))]}
                        customPlaceholder="输入标签后按回车添加"
                      />
                    </Form.Item>
                  </>
                }
                columns={[
                  { title: '姓名', dataIndex: 'name' },
                  {
                    title: '考号',
                    dataIndex: 'candidate_number',
                    render: (val: string, row: Row) => {
                      const extras = Array.isArray(row.extra_candidate_numbers) ? row.extra_candidate_numbers.map(String) : []
                      return extras.length ? (
                        <Space size={4} wrap>
                          <span>{val}</span>
                          <Tooltip title={`附加考号：${extras.join('、')}`}>
                            <Tag color="blue" style={{ marginInlineEnd: 0 }}>+{extras.length}</Tag>
                          </Tooltip>
                        </Space>
                      ) : (
                        val
                      )
                    },
                  },
                  {
                    title: '年级',
                    dataIndex: 'class_id',
                    render: id => {
                      const gid = classes.data.find(c => c.id === id)?.grade_id
                      return <GradeTag name={gradeName(gid)} colorMap={tagColors} onClick={gid ? () => applyStudentFilter('grade', gid) : undefined} />
                    },
                  },
                  { title: '行政班', dataIndex: 'class_id', render: id => classes.data.find(c => c.id === id)?.name || id },
                  { title: '走班', render: (_, student) => (student.teaching_class_ids || []).map(classLabel).filter(Boolean).join('、') || '—' },
                  { title: '标签', width: 240, render: (_, row) => <ClassTags tags={studentAllTags(row)} colorMap={tagColors} onTagClick={applyStudentTagFilter} /> },
                  {
                    title: '操作',
                    className: 'row-actions',
                    render: (_, row) => (
                      <ListActionGroup>
                        <ListActionButton onClick={() => edit('students', row)}>编辑</ListActionButton>
                        <DeleteRecord
                          kind="students"
                          row={row}
                          reload={async () => {
                            setSelectedStudentIds(ids => ids.filter(id => id !== row.id))
                            await reloadAll()
                          }}
                        />
                      </ListActionGroup>
                    ),
                  },
                ]}
              />
            ),
          },
          {
            key: 'tags',
            label: '标签',
            children: (
              <TagsManager
                classes={classes.data}
                students={students.data}
                grades={grades.data}
                users={users.data}
                subjectNames={subjectChoices.map(c => c.value)}
                onChanged={reloadAll}
                onFilterByTag={jumpToStudentsByTag}
                onFilterClassesByTag={jumpToClassesByTag}
                onFilterTeachersByTag={jumpToTeachersByTag}
              />
            ),
          },
        ]}
      />
      {systemAdmin && accessTeacher && (
        <TeacherResultAccess
          key={accessTeacher.id}
          teacher={accessTeacher}
          classes={classes.data}
          grades={grades.data}
          schools={schoolTagSet}
          subjects={subjectChoices.map(option => option.value)}
          close={() => setAccessTeacher(null)}
        />
      )}
      <Modal
        title={kind === 'users' ? '编辑教师与任教设置' : '编辑信息'}
        width={720}
        open={!!selected}
        onCancel={() => setSelected(null)}
        onOk={save}
        confirmLoading={busy}
        okButtonProps={{ disabled: !name.trim() }}
      >
        <Form layout="vertical">
          <Form.Item label="姓名 / 名称">
            <Input value={name} onChange={e => setName(e.target.value)} />
          </Form.Item>
          {kind === 'classes' && (
            <>
              <Form.Item label="年级">
                <TagPicker
                  value={grade || undefined}
                  onChange={v => setGrade(v || '')}
                  options={grades.data
                    .filter(g => !g.archived || g.id === grade)
                    .map(g => ({ label: g.name, value: g.id, color: gradeColor(g.name, tagColors) }))}
                />
              </Form.Item>
              <Form.Item label="所属学校（多校联考标签，可选）">
                <MultiTagPicker
                  allowCustom
                  value={classSchoolTags}
                  onChange={setClassSchoolTags}
                  options={schoolTagOptions}
                  customPlaceholder="输入学校名称后按回车（如：一中、二中）"
                />
              </Form.Item>
              <Form.Item label="自定义标签">
                <MultiTagPicker
                  allowCustom
                  value={classTags}
                  onChange={setClassTags}
                  options={classTagOptions.map(o => ({ ...o, color: classTagColor(o.value, tagColors) }))}
                  customPlaceholder="输入自定义标签后按回车添加"
                />
              </Form.Item>
              <Form.Item label="班级属性">
                <Select value={classType} onChange={setClassType} options={classTypeOptions} />
              </Form.Item>
              {classType === 'teaching' && <Form.Item label="走班科目">
                <TagPicker allowCustom value={classSubject} onChange={value => setClassSubject(value || '')} options={subjectChoices} />
              </Form.Item>}
              {classType === 'teaching' && <Form.Item label="走班学生">
                <MultipleRecordSelect title="走班学生" kind="students" value={classMembers} onChange={setClassMembers}
                  records={students.data.filter(s => classes.data.some(c => c.id === s.class_id && c.grade_id === grade))}
                  fields={studentFields} columns={[
                    { title: '姓名', dataIndex: 'name' },
                    { title: '考号', dataIndex: 'candidate_number' },
                    { title: '行政班', dataIndex: 'class_id', render: classLabel },
                  ]} />
              </Form.Item>}
              <Form.Item label="任教教师">
                <MultipleRecordSelect
                  title="任教教师"
                  kind="users"
                  value={teachers}
                  onChange={setTeachers}
                  records={users.data.filter(u => ['teacher', 'manager'].includes(u.role))}
                  fields={teacherFields}
                  columns={[
                    { title: '姓名', dataIndex: 'name' },
                    { title: '账号', dataIndex: 'username' },
                  ]}
                />
              </Form.Item>
              {classType === 'administrative' && teachers.map(id => {
                const teacherRole = roles[id] || { subjects: [], homeroom: null }
                return (
                  <Form.Item key={id} label={<Tag color="cyan">{teacherName(id)}</Tag>}>
                    <Space direction="vertical" size={6} style={{ width: '100%' }}>
                      <MultiTagPicker
                        compact
                        allowCustom
                        aria-label="任教学科"
                        value={teacherRole.subjects}
                        options={subjectChoices}
                        customPlaceholder="输入自定义学科后按回车"
                        onChange={v => setRoles({ ...roles, [id]: { ...teacherRole, subjects: v } })}
                      />
                      <Checkbox
                        checked={teacherRole.homeroom === true}
                        onChange={e => setRoles({ ...roles, [id]: { ...teacherRole, homeroom: e.target.checked } })}
                      >
                        班主任
                      </Checkbox>
                    </Space>
                  </Form.Item>
                )
              })}
            </>
          )}
          {kind === 'students' && (
            <>
              <Form.Item label="准考证号">
                <Input value={candidate} onChange={e => setCandidate(e.target.value)} />
              </Form.Item>
              <Form.Item
                label="附加准考证号（可选）"
                extra="支持为同一学生绑定多个联考或不同考次的准考证号；输入数字考号后按回车添加，扫描与名单导入均可识别任意一个考号。"
              >
                <Select
                  mode="tags"
                  tokenSeparators={[',', '，', '、', ';', ' ']}
                  placeholder="输入附加数字准考证号后按回车"
                  value={studentExtraNumbers}
                  onChange={vals => setStudentExtraNumbers(vals.map(v => String(v).trim()).filter(Boolean))}
                />
              </Form.Item>
              <Form.Item label="行政班">
                <RecordSelect
                  title="行政班"
                  kind="classes"
                  value={classId}
                  onChange={id => {
                    setClassId(id)
                    const nextGrade = classes.data.find(c => c.id === id)?.grade_id
                    setTeachingClassIds(ids => ids.filter(cid => teachingOptions.some(c => c.value === cid && c.gradeId === nextGrade)))
                  }}
                  records={classes.data.filter(c => c.class_type !== 'teaching')}
                  fields={classFields}
                  label={c => classLabel(c.id)}
                  columns={[
                    { title: '班级', dataIndex: 'name' },
                    { title: '年级', render: (_, c) => gradeName(c.grade_id) },
                    { title: '标签', render: (_, c) => <ClassTags tags={c.tags} colorMap={tagColors} /> },
                  ]}
                />
              </Form.Item>
              <Form.Item label="走班班级">
                <Select mode="multiple" disabled={!editingStudentGradeId} value={teachingClassIds} onChange={setTeachingClassIds}
                  optionFilterProp="label" options={teachingOptions.filter(c => c.gradeId === editingStudentGradeId)} />
              </Form.Item>
              <Form.Item
                label="选课标签"
                extra={
                  !editingStudentGradeId ? (
                    '请先选择行政班后再设置选课标签'
                  ) : requiredSubjectNames.length > 0 ? (
                    <Space size={4} wrap style={{ marginTop: 4 }}>
                      <span>该年级必考科目（自动继承）：</span>
                      {requiredSubjectNames.map(s => (
                        <Tag key={s} color={tagColors[s] || 'geekblue'} style={{ marginInlineEnd: 0 }}>
                          {s}
                        </Tag>
                      ))}
                    </Space>
                  ) : undefined
                }
              >
                <MultiTagPicker
                  allowCustom
                  disabled={!editingStudentGradeId || !electives.loaded || !!electives.error}
                  value={studentElectives.filter(s => !requiredSubjectNames.includes(s))}
                  onChange={setStudentElectives}
                  options={electiveSubjectOptions}
                  customPlaceholder="输入自定义科目后按回车添加"
                />
              </Form.Item>
              <Form.Item label="个人自定义标签（班级/年级标签自动继承）">
                <MultiTagPicker
                  allowCustom
                  value={studentTags}
                  onChange={setStudentTags}
                  options={classTagOptions.map(o => ({ ...o, color: classTagColor(o.value, tagColors) }))}
                  customPlaceholder="输入自定义标签后按回车添加"
                />
              </Form.Item>
            </>
          )}
          {kind === 'users' && systemAdmin && (
            <Form.Item label="角色">
              <TagPicker
                value={role}
                onChange={v => v && setRole(v)}
                options={[
                  { value: 'teacher', label: '阅卷教师', color: 'default' },
                  { value: 'manager', label: '管理教师', color: 'purple' },
                  { value: 'admin', label: '系统管理员', color: 'red' },
                ]}
              />
            </Form.Item>
          )}
          {kind === 'users' && (['teacher', 'manager'].includes(role)) && (
            <>
              <Form.Item label="教师档案科目" extra="职位默认继承档案和各班的任教科目。技术、信息技术、通用技术的成绩权限互通。">
                <MultiTagPicker
                  allowCustom
                  value={teacherSubjects}
                  onChange={setTeacherSubjects}
                  options={subjectChoices}
                  customPlaceholder="输入自定义科目后按回车添加"
                />
              </Form.Item>
              <Form.Item label="任教年级（未绑定行政班时也可单独归属年级）">
                <MultiTagPicker
                  value={teacherGradeIds}
                  onChange={setTeacherGradeIds}
                  options={grades.data
                    .filter(g => !g.archived || teacherGradeIds.includes(g.id))
                    .map(g => ({ label: g.name, value: g.id, color: gradeColor(g.name, tagColors) }))}
                />
              </Form.Item>
              <Form.Item label="任教班级">
                <MultipleRecordSelect
                  title="任教班级"
                  kind="classes"
                  value={teacherClassIds}
                  onChange={ids => {
                    setTeacherClassIds(ids)
                    if (teacherSubjects.length === 1) {
                      setClassSubjects(prev => ({
                        ...Object.fromEntries(ids.filter(id => !teacherClassIds.includes(id)).map(id => [id, teacherSubjects])),
                        ...prev,
                      }))
                    }
                  }}
                  records={classes.data}
                  fields={classFields}
                  columns={[
                    { title: '年级', render: (_, c) => gradeName(c.grade_id) },
                    { title: '班级', dataIndex: 'name' },
                    { title: '标签', render: (_, c) => <ClassTags tags={c.tags} colorMap={tagColors} /> },
                  ]}
                />
              </Form.Item>
              {!!teacherClassIds.length && (
                <Form.Item label="各班任教科目">
                  <div style={{ display: 'grid', gap: 6, alignItems: 'center', gridTemplateColumns: 'minmax(90px, 32%) 1fr' }}>
                    {teacherClassIds.map(id => {
                      const cls = classes.data.find(c => c.id === id)
                      if (!cls) return null
                      const label = [gradeName(cls.grade_id), cls.name].filter(Boolean).join(' · ')
                      return [
                        <span key={id + '-label'}>{label}</span>,
                        cls.class_type === 'teaching'
                          ? <span key={id}><Tag>{cls.subject}</Tag><Typography.Text type="secondary">随走班科目</Typography.Text></span>
                          : <Select key={id} mode="tags" size="small" aria-label={label + '任教科目'}
                              placeholder="选择任教科目" options={subjectChoices} value={classSubjects[id] || []}
                              onChange={value => setClassSubjects(prev => ({ ...prev, [id]: value }))} />,
                      ]
                    })}
                  </div>
                </Form.Item>
              )}
              <Form.Item label="班主任设置">
                <Space direction="vertical" size={8} style={{ width: '100%' }}>
                  <Checkbox
                    checked={teacherIsHomeroom}
                    onChange={e => {
                      setTeacherIsHomeroom(e.target.checked)
                      if (!e.target.checked) setTeacherHomeroomClassIds([])
                    }}
                  >
                    设为班主任
                  </Checkbox>
                  {teacherIsHomeroom && (
                    <MultipleRecordSelect
                      title="班主任班级"
                      kind="classes"
                      value={teacherHomeroomClassIds}
                      onChange={setTeacherHomeroomClassIds}
                      records={classes.data.filter(c => c.class_type !== 'teaching')}
                      fields={classFields}
                      columns={[
                        { title: '年级', render: (_, c) => gradeName(c.grade_id) },
                        { title: '班级', dataIndex: 'name' },
                        { title: '标签', render: (_, c) => <ClassTags tags={c.tags} colorMap={tagColors} /> },
                      ]}
                    />
                  )}
                </Space>
              </Form.Item>
              <Form.Item
                label="所属学校"
                extra={schoolTagNames.length || teacherSchoolTags.length
                  ? '职务和权限标签选择「跟随所属学校」时，请先关联学校。留空时这些规则不授予成绩查看权限。'
                  : '当前按单校管理。启用学校标签后，请为使用「跟随所属学校」的教师关联学校。'}
              >
                <MultiTagPicker
                  allowCustom
                  value={teacherSchoolTags}
                  onChange={setTeacherSchoolTags}
                  options={schoolTagOptions}
                  customPlaceholder="输入学校名称后按回车添加"
                />
              </Form.Item>
              <Form.Item label="职务与成绩权限标签" extra={role === 'manager'
                ? '管理教师可查看全校成绩。转为阅卷教师后，按任教、班主任、职务和标签确定范围。'
                : '任教、班主任、职务和标签授予的范围合并生效。已发布和未发布成绩使用相同范围。'}>
                <Space direction="vertical" size={10} style={{ width: '100%' }}>
                  <div style={{ padding: '10px 12px', borderRadius: 8, border: '1px solid var(--border-subtle, #e8e8e8)' }}>
                    <Checkbox checked={teacherIsSubjectLeader} onChange={e => setTeacherIsSubjectLeader(e.target.checked)}>
                      <Tag color={tagColors['学科组长'] || 'cyan'} style={{ marginInlineEnd: 6 }}>学科组长</Tag>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        查看负责年级和学科的成绩
                      </Typography.Text>
                    </Checkbox>
                    {teacherIsSubjectLeader && (
                      <Space direction="vertical" size={8} style={{ width: '100%', marginTop: 10, paddingLeft: 22 }}>
                        <div>
                          <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
                            负责年级（留空默认继承上方任教年级）
                          </Typography.Text>
                          <MultiTagPicker
                            compact
                            value={subjectLeaderScope.grade_ids}
                            onChange={grade_ids => setSubjectLeaderScope(prev => ({ ...prev, grade_ids }))}
                            options={grades.data.filter(g => !g.archived || subjectLeaderScope.grade_ids.includes(g.id)).map(g => ({ label: g.name, value: g.id, color: gradeColor(g.name, tagColors) }))}
                          />
                        </div>
                        <div>
                          <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
                            负责学科
                          </Typography.Text>
                          <Space direction="vertical" size={6} style={{ width: '100%' }}>
                            <Segmented
                              size="small"
                              value={subjectLeaderScope.subject_mode}
                              onChange={v => setSubjectLeaderScope(prev => ({ ...prev, subject_mode: v as LeaderScopeState['subject_mode'] }))}
                              options={[
                                { value: 'inherit', label: '跟随任教科目（默认）' },
                                { value: 'selected', label: '手动指定' },
                                { value: 'all', label: '全部学科' },
                              ]}
                            />
                            {subjectLeaderScope.subject_mode === 'selected' && (
                              <MultiTagPicker
                                compact
                                allowCustom
                                value={subjectLeaderScope.subjects}
                                onChange={subjects => setSubjectLeaderScope(prev => ({ ...prev, subjects }))}
                                options={subjectChoices}
                                customPlaceholder="输入学科后按回车"
                              />
                            )}
                          </Space>
                        </div>
                        <div>
                          <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
                            可见学校范围
                          </Typography.Text>
                          <Space direction="vertical" size={6} style={{ width: '100%' }}>
                            <Segmented
                              size="small"
                              value={subjectLeaderScope.school_mode}
                              onChange={v => setSubjectLeaderScope(prev => ({ ...prev, school_mode: v as LeaderScopeState['school_mode'] }))}
                              options={[
                                { value: 'inherit', label: '跟随所属学校' },
                                { value: 'all', label: '全部学校' },
                                { value: 'selected', label: '指定学校' },
                              ]}
                            />
                            {subjectLeaderScope.school_mode === 'selected' && (
                              <MultiTagPicker
                                compact
                                value={subjectLeaderScope.school_tags}
                                onChange={school_tags => setSubjectLeaderScope(prev => ({ ...prev, school_tags }))}
                                options={schoolTagOptions}
                              />
                            )}
                          </Space>
                        </div>
                      </Space>
                    )}
                  </div>

                  <div style={{ padding: '10px 12px', borderRadius: 8, border: '1px solid var(--border-subtle, #e8e8e8)' }}>
                    <Checkbox checked={teacherIsGradeLeader} onChange={e => setTeacherIsGradeLeader(e.target.checked)}>
                      <Tag color={tagColors['年级段长'] || 'volcano'} style={{ marginInlineEnd: 6 }}>年级段长</Tag>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        默认跟随任教科目与所属学校，可指定学科或开放全科
                      </Typography.Text>
                    </Checkbox>
                    {teacherIsGradeLeader && (
                      <Space direction="vertical" size={8} style={{ width: '100%', marginTop: 10, paddingLeft: 22 }}>
                        <div>
                          <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
                            负责年级（留空默认继承上方任教年级）
                          </Typography.Text>
                          <MultiTagPicker
                            compact
                            value={gradeLeaderScope.grade_ids}
                            onChange={grade_ids => setGradeLeaderScope(prev => ({ ...prev, grade_ids }))}
                            options={grades.data.filter(g => !g.archived || gradeLeaderScope.grade_ids.includes(g.id)).map(g => ({ label: g.name, value: g.id, color: gradeColor(g.name, tagColors) }))}
                          />
                        </div>
                        <div>
                          <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
                            负责学科
                          </Typography.Text>
                          <Space direction="vertical" size={6} style={{ width: '100%' }}>
                            <Segmented
                              size="small"
                              value={gradeLeaderScope.subject_mode}
                              onChange={v => setGradeLeaderScope(prev => ({ ...prev, subject_mode: v as LeaderScopeState['subject_mode'] }))}
                              options={[
                                { value: 'inherit', label: '跟随任教科目（默认）' },
                                { value: 'selected', label: '手动指定' },
                                { value: 'all', label: '全部学科' },
                              ]}
                            />
                            {gradeLeaderScope.subject_mode === 'selected' && (
                              <MultiTagPicker
                                compact
                                allowCustom
                                value={gradeLeaderScope.subjects}
                                onChange={subjects => setGradeLeaderScope(prev => ({ ...prev, subjects }))}
                                options={subjectChoices}
                                customPlaceholder="输入学科后按回车"
                              />
                            )}
                          </Space>
                        </div>
                        <div>
                          <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
                            可见学校范围
                          </Typography.Text>
                          <Space direction="vertical" size={6} style={{ width: '100%' }}>
                            <Segmented
                              size="small"
                              value={gradeLeaderScope.school_mode}
                              onChange={v => setGradeLeaderScope(prev => ({ ...prev, school_mode: v as LeaderScopeState['school_mode'] }))}
                              options={[
                                { value: 'inherit', label: '跟随所属学校' },
                                { value: 'all', label: '全部学校' },
                                { value: 'selected', label: '指定学校' },
                              ]}
                            />
                            {gradeLeaderScope.school_mode === 'selected' && (
                              <MultiTagPicker
                                compact
                                value={gradeLeaderScope.school_tags}
                                onChange={school_tags => setGradeLeaderScope(prev => ({ ...prev, school_tags }))}
                                options={schoolTagOptions}
                              />
                            )}
                          </Space>
                        </div>
                      </Space>
                    )}
                  </div>
                </Space>
              </Form.Item>
              <Form.Item
                label="自定义权限标签与教师标签"
                extra={selectedPermissionTags.length > 0 && selectedPermissionTags.map(tag => (
                  <div key={tag} style={{ marginTop: 4 }}>
                    <Tag color={classTagColor(tag, tagColors)}>{tag}</Tag>
                    {permissionSummaries.get(tag)}
                  </div>
                ))}
              >
                <MultiTagPicker
                  allowCustom
                  value={teacherCustomTags}
                  onChange={setTeacherCustomTags}
                  options={teacherTagOptions}
                  customPlaceholder="输入标签后按回车添加"
                />
              </Form.Item>
            </>
          )}
          {kind === 'users' && (
            <Form.Item label="重置密码（不修改时留空）">
              <Input.Password autoComplete="new-password" value={password} onChange={e => setPassword(e.target.value)} />
            </Form.Item>
          )}
        </Form>
      </Modal>
      <Modal
        title={`批量设置${batchTagTarget === 'classes' ? '班级' : '学生'}标签（已选 ${batchTagTarget === 'classes' ? validClassIds.length : validStudentIds.length} 项）`}
        open={batchTagOpen}
        onCancel={() => !busy && setBatchTagOpen(false)}
        onOk={() => void saveBatchTags()}
        confirmLoading={busy}
        okButtonProps={{ disabled: batchTagMode !== 'clear' && !batchTags.length }}
      >
        <Form layout="vertical">
          <Form.Item label="设置方式">
            <TagPicker
              value={batchTagMode}
              onChange={v => v && setBatchTagMode(v)}
              options={[
                { value: 'replace', label: '覆盖原标签' },
                { value: 'add', label: '追加标签' },
                { value: 'clear', label: '清空标签' },
              ]}
            />
          </Form.Item>
          {batchTagMode !== 'clear' && (
            <Form.Item label="自定义标签">
              <MultiTagPicker
                allowCustom
                value={batchTags}
                onChange={setBatchTags}
                options={classTagOptions.map(o => ({ ...o, color: classTagColor(o.value, tagColors) }))}
                customPlaceholder="输入自定义标签后按回车添加"
              />
            </Form.Item>
          )}
        </Form>
      </Modal>
      <Modal
        title={`批量重置密码（已选 ${validUserIds.length} 个教师账号）`}
        open={batchPwdOpen}
        onCancel={() => !busy && setBatchPwdOpen(false)}
        onOk={() => void saveBatchPassword()}
        confirmLoading={busy}
        okText="确认重置"
        okButtonProps={{ disabled: batchPwd.length < 10 || batchPwd.length > 200 }}
      >
        <Form layout="vertical">
          <Form.Item
            label="指定新密码（10 至 200 个字符）"
            extra="所有已选账号的密码将被统一设为该密码，且其当前登录状态会立即失效。"
          >
            <Input.Password
              autoComplete="new-password"
              placeholder="请输入统一密码，至少 10 个字符"
              value={batchPwd}
              onChange={e => setBatchPwd(e.target.value)}
            />
          </Form.Item>
        </Form>
      </Modal>
      <Modal
        title={`批量设置角色（已选 ${validUserIds.length} 个教师账号）`}
        open={batchRoleOpen}
        onCancel={() => !busy && setBatchRoleOpen(false)}
        onOk={() => void saveBatchRole()}
        confirmLoading={busy}
        okText="确认修改"
      >
        <Form layout="vertical">
          <Form.Item label="目标角色">
            <TagPicker
              value={batchRole}
              onChange={v => v && setBatchRole(v)}
              options={[
                { value: 'teacher', label: '阅卷教师', color: 'default' },
                { value: 'manager', label: '管理教师', color: 'purple' },
              ]}
            />
          </Form.Item>
        </Form>
      </Modal>
    </>
  )
}
