import { useMemo, useState } from 'react'
import { App, Card, Checkbox, ColorPicker, Divider, Form, Input, Modal, Segmented, Select, Space, Switch, Tag, Typography } from 'antd'
import { PlusOutlined } from '@ant-design/icons'
import { Table } from './DataTable'
import { Button } from './Button'
import { BatchDeleteButton, DeleteRecord } from './DeleteRecord'
import { ErrorNotice } from './ErrorNotice'
import { RecordPicker } from './RecordPicker'
import { MultipleRecordSelect } from './RecordSelect'
import { ClassTags, DEFAULT_CLASS_TAGS, TAG_COLOR_CHOICES, classTagColor, gradeColor } from './SchoolTags'
import { MultiTagPicker, SUBJECT_PRESETS, TagPicker } from './TagPicker'
import { request, send, useResource, type Row } from './api'

type CategoryFilter = 'all' | 'role' | 'school' | 'custom' | 'grade' | 'elective'

type PermissionConfig = {
  enabled: boolean
  school_mode: 'teacher' | 'all' | 'selected'
  school_tags: string[]
  grade_mode: 'teacher' | 'all' | 'selected'
  grade_ids: string[]
  class_mode: 'all' | 'tags' | 'selected' | 'taught'
  class_tags: string[]
  class_ids: string[]
  subject_mode: 'all' | 'teacher' | 'selected'
  subjects: string[]
  include_unpublished: boolean
}

const DEFAULT_PERMS: PermissionConfig = {
  enabled: false,
  school_mode: 'teacher',
  school_tags: [],
  grade_mode: 'teacher',
  grade_ids: [],
  class_mode: 'all',
  class_tags: [],
  class_ids: [],
  subject_mode: 'all',
  subjects: [],
  include_unpublished: true,
}

const categoryLabels: Record<string, string> = {
  grade: '内置 · 年级',
  elective: '内置 · 选科',
  role: '内置 · 权限',
  school: '学校标签',
  custom: '自定义标签',
}

export function TagsManager({
  classes,
  students,
  grades,
  users = [],
  subjectNames = [],
  onChanged,
  onFilterByTag,
  onFilterClassesByTag,
  onFilterTeachersByTag,
}: {
  classes: Row[]
  students: Row[]
  grades: Row[]
  users?: Row[]
  subjectNames?: string[]
  onChanged: () => Promise<unknown>
  onFilterByTag?: (tagName: string) => void
  onFilterClassesByTag?: (row: Row) => void
  onFilterTeachersByTag?: (tagName: string) => void
}) {
  const tags = useResource<Row[]>('/tags', [])
  const electives = useResource<Row[]>('/electives', [])
  const [category, setCategory] = useState<CategoryFilter>('all')
  const [search, setSearch] = useState('')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [modalOpen, setModalOpen] = useState(false)
  const [editing, setEditing] = useState<Row | null>(null)
  const [createCategory, setCreateCategory] = useState<'custom' | 'school'>('custom')
  const [name, setName] = useState('')
  const [color, setColor] = useState('blue')
  const [description, setDescription] = useState('')
  const [classIds, setClassIds] = useState<string[]>([])
  const [studentIds, setStudentIds] = useState<string[]>([])
  const [teacherIds, setTeacherIds] = useState<string[]>([])
  const [perms, setPerms] = useState<PermissionConfig>(DEFAULT_PERMS)
  const [busy, setBusy] = useState(false)

  // Elective member editor state (for built-in elective tags)
  const [electiveGrade, setElectiveGrade] = useState('')
  const [electiveKind, setElectiveKind] = useState<'required' | 'elective'>('elective')
  const [electiveStudentIds, setElectiveStudentIds] = useState<string[]>([])
  const [electivePickerOpen, setElectivePickerOpen] = useState(false)
  const [savingElective, setSavingElective] = useState(false)

  const { message } = App.useApp()

  const activeGrades = useMemo(() => grades.filter(g => !g.archived), [grades])
  const gradeName = (id?: string) => grades.find(g => g.id === id)?.name || ''
  const classLabel = (id?: string) => {
    const c = classes.find(item => item.id === id)
    return c ? [gradeName(c.grade_id), c.name].filter(Boolean).join(' · ') : ''
  }

  const schoolTagOptions = useMemo(
    () => tags.data.filter(t => t.category === 'school').map(t => ({ value: String(t.name), label: String(t.name), color: t.color || 'geekblue' })),
    [tags.data],
  )
  const customClassTagOptions = useMemo(
    () => [
      ...new Set([
        ...DEFAULT_CLASS_TAGS,
        ...tags.data.filter(t => t.category === 'custom').map(t => String(t.name)),
        ...classes.flatMap(c => (Array.isArray(c.tags) ? c.tags.map(String) : [])),
      ].filter(Boolean)),
    ].map(value => ({ value, label: value })),
    [tags.data, classes],
  )
  const subjectOptions = useMemo(
    () => [...new Set([...subjectNames, ...SUBJECT_PRESETS].filter(Boolean))].map(value => ({ value, label: value })),
    [subjectNames],
  )
  const teacherRecords = useMemo(() => users.filter(u => u.role === 'teacher' || teacherIds.includes(u.id)), [users, teacherIds])

  const visibleTags = useMemo(() => {
    const q = search.trim().toLowerCase()
    return tags.data.filter(t => {
      if (category !== 'all' && t.category !== category) return false
      if (
        q &&
        !String(t.name || '').toLowerCase().includes(q) &&
        !String(t.description || '').toLowerCase().includes(q) &&
        !String(t.permission_summary || '').toLowerCase().includes(q)
      )
        return false
      return true
    })
  }, [tags.data, category, search])

  const validSelectedIds = useMemo(
    () => selectedIds.filter(id => tags.data.some(t => t.id === id && !t.builtin)),
    [selectedIds, tags.data],
  )

  const loadElectiveGrade = (subjectName: string, gid: string) => {
    setElectiveGrade(gid)
    const entry = electives.data.find(e => e.grade_id === gid && e.subject === subjectName)
    setElectiveKind(entry?.kind_of_subject === 'required' ? 'required' : 'elective')
    setElectiveStudentIds(Array.isArray(entry?.student_ids) ? entry.student_ids : [])
  }

  const openCreate = (initialCategory: 'custom' | 'school' = 'custom') => {
    setEditing(null)
    setCreateCategory(initialCategory)
    setName('')
    setColor(initialCategory === 'school' ? 'geekblue' : 'blue')
    setDescription('')
    setClassIds([])
    setStudentIds([])
    setTeacherIds([])
    setPerms(DEFAULT_PERMS)
    setModalOpen(true)
  }

  const openEdit = (row: Row) => {
    setEditing(row)
    setName(row.name || '')
    setColor(row.color || 'blue')
    setDescription(row.description || '')
    setClassIds(Array.isArray(row.class_ids) ? row.class_ids : [])
    setStudentIds(Array.isArray(row.direct_student_ids) ? row.direct_student_ids : [])
    setTeacherIds(Array.isArray(row.teacher_ids) ? row.teacher_ids : [])
    const rawPerms = row.permissions || {}
    setPerms({
      ...DEFAULT_PERMS,
      ...rawPerms,
      enabled: Boolean(rawPerms.enabled),
      school_tags: Array.isArray(rawPerms.school_tags) ? rawPerms.school_tags : [],
      grade_ids: Array.isArray(rawPerms.grade_ids) ? rawPerms.grade_ids : [],
      class_tags: Array.isArray(rawPerms.class_tags) ? rawPerms.class_tags : [],
      class_ids: Array.isArray(rawPerms.class_ids) ? rawPerms.class_ids : [],
      subjects: Array.isArray(rawPerms.subjects) ? rawPerms.subjects : [],
      include_unpublished: rawPerms.include_unpublished !== false,
    })
    if (row.category === 'elective') {
      const firstGrade =
        electives.data.find(e => e.subject === row.name)?.grade_id ||
        activeGrades[0]?.id ||
        ''
      loadElectiveGrade(row.name || '', firstGrade)
    }
    setModalOpen(true)
  }

  async function saveElectiveMembers() {
    if (!editing || !electiveGrade || savingElective) return
    setSavingElective(true)
    try {
      const targetSubject = name.trim() || editing.name
      await send(
        '/electives',
        {
          grade_id: electiveGrade,
          subject: targetSubject,
          kind: electiveKind,
          student_ids: electiveKind === 'required' ? [] : electiveStudentIds,
        },
        'PUT',
      )
      message.success(`已保存 ${gradeName(electiveGrade)}「${targetSubject}」选科成员`)
      await Promise.all([electives.reload(), tags.reload(), onChanged()])
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setSavingElective(false)
    }
  }

  async function save() {
    if (!name.trim() || busy) return
    setBusy(true)
    try {
      const effectiveCategory = editing ? editing.category : createCategory
      if (!editing) {
        await send('/tags', {
          name: name.trim(),
          category: createCategory,
          color,
          description: description.trim(),
          class_ids: classIds,
          student_ids: studentIds,
          teacher_ids: teacherIds,
          ...(createCategory === 'custom' ? { permissions: perms } : {}),
        })
        message.success('标签已创建')
      } else {
        const body: Record<string, unknown> = { color }
        if (editing.category !== 'role') {
          body.name = name.trim()
        }
        if (editing.id === 'role:subject_leader' || editing.id === 'role:grade_leader') {
          body.teacher_ids = teacherIds
        }
        if (!editing.builtin) {
          body.description = description.trim()
          body.class_ids = classIds
          body.student_ids = studentIds
          body.teacher_ids = teacherIds
          if (effectiveCategory === 'custom') {
            body.permissions = perms
          }
        }
        await send(`/tags/${encodeURIComponent(editing.id)}`, body, 'PUT')
        message.success('标签已更新')
      }
      setModalOpen(false)
      await Promise.all([tags.reload(), electives.reload(), onChanged()])
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const electiveGradeClasses = useMemo(
    () => classes.filter(c => c.grade_id === electiveGrade),
    [classes, electiveGrade],
  )
  const electiveGradeClassMap = useMemo(
    () => new Map(electiveGradeClasses.map(c => [c.id, c])),
    [electiveGradeClasses],
  )
  const electiveGradeStudents = useMemo(
    () => students.filter(s => electiveGradeClassMap.has(s.class_id)),
    [students, electiveGradeClassMap],
  )

  const isHex = /^#[0-9a-fA-F]{6}$/.test(color)
  const effectiveCategory = editing ? editing.category : createCategory
  const canEditTeachers =
    !editing?.builtin || editing?.id === 'role:subject_leader' || editing?.id === 'role:grade_leader'

  return (
    <Card>
      <ErrorNotice error={tags.error || electives.error} retry={() => Promise.all([tags.reload(), electives.reload()])} />
      {validSelectedIds.length > 0 && (
        <div className="selection-action-bar">
          <span className="selection-action-summary">已选 {validSelectedIds.length} 个标签</span>
          <Space size={8}>
            <BatchDeleteButton
              kind="tags"
              ids={validSelectedIds}
              onDeleted={async () => {
                setSelectedIds([])
                await Promise.all([tags.reload(), onChanged()])
              }}
            />
            <Button size="small" type="text" onClick={() => setSelectedIds([])}>
              清空选择
            </Button>
          </Space>
        </div>
      )}
      <Table<Row>
        rowKey="id"
        query={search}
        loading={tags.loading}
        dataSource={visibleTags}
        pagination={{ defaultPageSize: 50, showSizeChanger: true }}
        rowSelection={{
          selectedRowKeys: validSelectedIds,
          onChange: keys => setSelectedIds(keys.map(String)),
          getCheckboxProps: row => ({ disabled: !!row.builtin }),
        }}
        toolbar={
          <div className="entity-toolbar">
            <Input.Search
              className="entity-search"
              placeholder="搜索标签名称、说明或权限范围"
              allowClear
              value={search}
              onChange={e => setSearch(e.target.value)}
            />
            <Space wrap>
              <Segmented<CategoryFilter>
                value={category}
                onChange={setCategory}
                options={[
                  { value: 'all', label: '全部' },
                  { value: 'role', label: '权限标签' },
                  { value: 'school', label: '学校标签' },
                  { value: 'custom', label: '自定义' },
                  { value: 'grade', label: '年级' },
                  { value: 'elective', label: '选科' },
                ]}
              />
              <Button onClick={() => void Promise.all([tags.reload(), electives.reload()])} loading={tags.loading}>
                刷新
              </Button>
              <Button onClick={() => openCreate('school')}>新建学校标签</Button>
              <Button type="primary" icon={<PlusOutlined />} onClick={() => openCreate('custom')}>
                新建标签
              </Button>
            </Space>
          </div>
        }
        columns={[
          {
            title: '标签',
            dataIndex: 'name',
            render: (value: string, row: Row) => (
              <Tag
                color={row.color || 'blue'}
                style={{
                  marginInlineEnd: 0,
                  cursor: row.category === 'role' || (row.teacher_count && onFilterTeachersByTag) || onFilterByTag ? 'pointer' : undefined,
                }}
                onClick={e => {
                  e.stopPropagation()
                  if (row.category === 'role' && onFilterTeachersByTag) {
                    onFilterTeachersByTag(value)
                  } else if (row.category === 'school' && row.class_count && onFilterClassesByTag) {
                    onFilterClassesByTag(row)
                  } else if (onFilterByTag) {
                    onFilterByTag(value)
                  }
                }}
              >
                {value}
              </Tag>
            ),
          },
          {
            title: '类别',
            dataIndex: 'category',
            render: (value: string, row: Row) => (
              <Space size={4} wrap>
                <Tag
                  style={{ cursor: 'pointer', marginInlineEnd: 0 }}
                  title="点击按此类别筛选"
                  onClick={() =>
                    setCategory(
                      value === 'grade' || value === 'elective' || value === 'custom' || value === 'school' || value === 'role'
                        ? value
                        : 'all',
                    )
                  }
                >
                  {categoryLabels[value] || value}
                </Tag>
                {row.permissions?.enabled && (
                  <Tag color="cyan" style={{ marginInlineEnd: 0 }}>
                    含权限
                  </Tag>
                )}
              </Space>
            ),
          },
          {
            title: '关联教师',
            dataIndex: 'teacher_count',
            align: 'right',
            render: (n: number, row: Row) =>
              n && onFilterTeachersByTag ? (
                <Button type="link" size="small" onClick={() => onFilterTeachersByTag(row.name)}>
                  {n} 人
                </Button>
              ) : n ? (
                `${n} 人`
              ) : (
                '—'
              ),
          },
          {
            title: '关联班级',
            dataIndex: 'class_count',
            align: 'right',
            render: (n: number, row: Row) =>
              n && onFilterClassesByTag ? (
                <Button type="link" size="small" onClick={() => onFilterClassesByTag(row)}>
                  {n} 个
                </Button>
              ) : n ? (
                `${n} 个`
              ) : (
                '—'
              ),
          },
          {
            title: '覆盖学生',
            dataIndex: 'student_count',
            align: 'right',
            render: (n: number, row: Row) =>
              n && onFilterByTag ? (
                <Button type="link" size="small" onClick={() => onFilterByTag(row.name)}>
                  {n} 人
                </Button>
              ) : n ? (
                `${n} 人`
              ) : (
                '—'
              ),
          },
          {
            title: '说明 / 权限范围',
            dataIndex: 'description',
            render: (v: string, row: Row) => (
              <Space direction="vertical" size={2}>
                {row.permission_summary && (
                  <Typography.Text style={{ fontSize: 12 }}>{row.permission_summary}</Typography.Text>
                )}
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {v || (row.permission_summary ? '' : '—')}
                </Typography.Text>
              </Space>
            ),
          },
          {
            title: '操作',
            className: 'row-actions',
            render: (_: unknown, row: Row) => (
              <Space>
                <Button onClick={() => openEdit(row)}>
                  {row.category === 'elective'
                    ? '编辑 / 选科成员'
                    : row.id === 'role:subject_leader' || row.id === 'role:grade_leader'
                      ? '编辑 / 授权教师'
                      : '编辑'}
                </Button>
                {!row.builtin && (
                  <DeleteRecord
                    kind="tags"
                    row={row}
                    reload={async () => {
                      setSelectedIds(ids => ids.filter(id => id !== row.id))
                      await Promise.all([tags.reload(), onChanged()])
                    }}
                  />
                )}
              </Space>
            ),
          },
        ]}
      />

      <Modal
        title={
          editing
            ? `编辑标签 · ${editing.name}`
            : createCategory === 'school'
              ? '新建学校标签'
              : '新建自定义标签'
        }
        open={modalOpen}
        width={680}
        onCancel={() => !busy && setModalOpen(false)}
        onOk={() => void save()}
        confirmLoading={busy}
        okButtonProps={{ disabled: !name.trim() }}
      >
        <Form layout="vertical">
          {!editing && (
            <Form.Item label="标签类别">
              <Segmented
                value={createCategory}
                onChange={v => {
                  const next = v as 'custom' | 'school'
                  setCreateCategory(next)
                  setColor(next === 'school' ? 'geekblue' : 'blue')
                }}
                options={[
                  { value: 'custom', label: '自定义标签（支持配置成绩权限）' },
                  { value: 'school', label: '学校标签（用于多校联考）' },
                ]}
              />
            </Form.Item>
          )}
          <Form.Item
            label="标签名称"
            extra={
              editing?.category === 'grade'
                ? '修改内置年级标签名称将同步更新全校对应年级名称，便于学年升级。'
                : editing?.category === 'role'
                  ? '系统内置角色与权限标签名称不可更改。'
                  : undefined
            }
          >
            {editing?.category === 'role' ? (
              <Input value={name} disabled />
            ) : !editing && createCategory === 'custom' ? (
              <TagPicker
                allowCustom
                maxLength={30}
                value={name}
                onChange={v => setName(v || '')}
                options={DEFAULT_CLASS_TAGS.map(t => ({ label: t, value: t, color: classTagColor(t) }))}
                customPlaceholder="点击上方标签快速填充，或输入自定义标签名称（如：教研组长、实验班管理员）"
              />
            ) : (
              <Input
                value={name}
                maxLength={30}
                onChange={e => setName(e.target.value)}
                placeholder={effectiveCategory === 'school' ? '如：本校、一中、二中' : '如：直卓、重点、教研组长'}
              />
            )}
          </Form.Item>
          <Form.Item label="标签颜色">
            <Space wrap align="center">
              <Select
                style={{ width: 140 }}
                value={isHex ? undefined : color}
                placeholder="预设色"
                allowClear
                onChange={v => setColor(v || 'blue')}
                options={TAG_COLOR_CHOICES.map(item => ({
                  value: item.value,
                  label: (
                    <Tag color={item.value} style={{ marginInlineEnd: 0 }}>
                      {item.label}
                    </Tag>
                  ),
                }))}
              />
              <ColorPicker
                value={isHex ? color : '#1677ff'}
                showText
                onChange={c => setColor(c.toHexString())}
              />
              <Tag color={color} style={{ marginInlineEnd: 0 }}>
                {name.trim() || '预览标签'}
              </Tag>
            </Space>
          </Form.Item>

          {editing?.category === 'elective' && (
            <>
              <Divider style={{ margin: '12px 0' }} />
              <Typography.Text strong style={{ display: 'block', marginBottom: 10 }}>
                各年级选科成员维护
              </Typography.Text>
              <Space direction="vertical" size={10} style={{ width: '100%' }}>
                <TagPicker
                  value={electiveGrade || undefined}
                  onChange={gid => gid && loadElectiveGrade(editing.name, gid)}
                  options={activeGrades.map(g => ({ value: g.id, label: g.name, color: gradeColor(g.name) }))}
                />
                <TagPicker
                  value={electiveKind}
                  onChange={v => v && setElectiveKind(v)}
                  options={[
                    { value: 'required', label: '必考（年级全体）' },
                    { value: 'elective', label: '选考（指定学生）' },
                  ]}
                />
                <Space wrap align="center">
                  {electiveKind === 'elective' && (
                    <Button disabled={!electiveGrade || savingElective} onClick={() => setElectivePickerOpen(true)}>
                      选择学生 / Excel 导入（当前 {electiveStudentIds.length} 人）
                    </Button>
                  )}
                  <Button
                    type="primary"
                    ghost
                    loading={savingElective}
                    disabled={!electiveGrade}
                    onClick={() => void saveElectiveMembers()}
                  >
                    保存该年级选科名单
                  </Button>
                </Space>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  支持上传学校多工作表选科矩阵 Excel，自动按「{editing.name}」列或外语列匹配选考学生。
                </Typography.Text>
              </Space>
            </>
          )}

          {effectiveCategory === 'custom' && !editing?.builtin && (
            <>
              <Divider style={{ margin: '12px 0' }} />
              <Form.Item
                label={
                  <Space size={8}>
                    <span>成绩查看权限设置</span>
                    <Switch
                      size="small"
                      checked={perms.enabled}
                      onChange={enabled => setPerms(prev => ({ ...prev, enabled }))}
                    />
                  </Space>
                }
                extra="启用后，拥有该标签的教师可按下方设置的学校、年级、班级与学科范围查看成绩、报表与讲评。"
              >
                {perms.enabled && (
                  <Space direction="vertical" size={10} style={{ width: '100%', padding: 12, borderRadius: 8, border: '1px solid var(--border-subtle, #e8e8e8)' }}>
                    <Form.Item label="学校范围" style={{ marginBottom: 4 }}>
                      <Space direction="vertical" size={6} style={{ width: '100%' }}>
                        <Segmented
                          size="small"
                          value={perms.school_mode}
                          onChange={v => setPerms(prev => ({ ...prev, school_mode: v as PermissionConfig['school_mode'] }))}
                          options={[
                            { value: 'teacher', label: '跟随教师所属学校' },
                            { value: 'all', label: '全部学校' },
                            { value: 'selected', label: '指定学校' },
                          ]}
                        />
                        {perms.school_mode === 'selected' && (
                          <MultiTagPicker
                            compact
                            value={perms.school_tags}
                            onChange={school_tags => setPerms(prev => ({ ...prev, school_tags }))}
                            options={schoolTagOptions}
                          />
                        )}
                      </Space>
                    </Form.Item>
                    <Form.Item label="年级范围" style={{ marginBottom: 4 }}>
                      <Space direction="vertical" size={6} style={{ width: '100%' }}>
                        <Segmented
                          size="small"
                          value={perms.grade_mode}
                          onChange={v => setPerms(prev => ({ ...prev, grade_mode: v as PermissionConfig['grade_mode'] }))}
                          options={[
                            { value: 'teacher', label: '跟随任教年级' },
                            { value: 'all', label: '全部年级' },
                            { value: 'selected', label: '指定年级' },
                          ]}
                        />
                        {perms.grade_mode === 'selected' && (
                          <MultiTagPicker
                            compact
                            value={perms.grade_ids}
                            onChange={grade_ids => setPerms(prev => ({ ...prev, grade_ids }))}
                            options={grades.map(g => ({ value: g.id, label: g.name, color: gradeColor(g.name) }))}
                          />
                        )}
                      </Space>
                    </Form.Item>
                    <Form.Item label="班级范围" style={{ marginBottom: 4 }}>
                      <Space direction="vertical" size={6} style={{ width: '100%' }}>
                        <Segmented
                          size="small"
                          value={perms.class_mode}
                          onChange={v => setPerms(prev => ({ ...prev, class_mode: v as PermissionConfig['class_mode'] }))}
                          options={[
                            { value: 'all', label: '全部班级' },
                            { value: 'tags', label: '按班级标签' },
                            { value: 'selected', label: '指定班级' },
                            { value: 'taught', label: '仅任教班级' },
                          ]}
                        />
                        {perms.class_mode === 'tags' && (
                          <MultiTagPicker
                            compact
                            allowCustom
                            value={perms.class_tags}
                            onChange={class_tags => setPerms(prev => ({ ...prev, class_tags }))}
                            options={customClassTagOptions}
                            customPlaceholder="输入班级标签后按回车"
                          />
                        )}
                        {perms.class_mode === 'selected' && (
                          <MultipleRecordSelect
                            title="选择授权班级"
                            kind="classes"
                            value={perms.class_ids}
                            onChange={class_ids => setPerms(prev => ({ ...prev, class_ids }))}
                            records={classes}
                            label={c => classLabel(c.id)}
                            fields={[{ key: 'grade', label: '年级', options: grades.map(g => ({ value: g.id, label: g.name })), values: c => [c.grade_id] }]}
                            columns={[
                              { title: '年级', render: (_, c) => gradeName(c.grade_id) },
                              { title: '班级', dataIndex: 'name' },
                            ]}
                          />
                        )}
                      </Space>
                    </Form.Item>
                    <Form.Item label="学科范围" style={{ marginBottom: 4 }}>
                      <Space direction="vertical" size={6} style={{ width: '100%' }}>
                        <Segmented
                          size="small"
                          value={perms.subject_mode}
                          onChange={v => setPerms(prev => ({ ...prev, subject_mode: v as PermissionConfig['subject_mode'] }))}
                          options={[
                            { value: 'all', label: '全部学科' },
                            { value: 'teacher', label: '跟随任课科目' },
                            { value: 'selected', label: '指定学科' },
                          ]}
                        />
                        {perms.subject_mode === 'selected' && (
                          <MultiTagPicker
                            compact
                            allowCustom
                            value={perms.subjects}
                            onChange={subjects => setPerms(prev => ({ ...prev, subjects }))}
                            options={subjectOptions}
                            customPlaceholder="输入自定义学科后按回车"
                          />
                        )}
                      </Space>
                    </Form.Item>
                    <Checkbox
                      checked={perms.include_unpublished}
                      onChange={e => setPerms(prev => ({ ...prev, include_unpublished: e.target.checked }))}
                    >
                      允许查看未发布成绩（包括未冻结题卡、讲评和答题卡）
                    </Checkbox>
                  </Space>
                )}
              </Form.Item>
            </>
          )}

          {canEditTeachers && (
            <Form.Item
              label={
                effectiveCategory === 'school'
                  ? '所属教师（可选，关联后学科组长/年级段长默认按所属学校生效）'
                  : '授权教师（可选）'
              }
            >
              <MultipleRecordSelect
                title="选择教师"
                kind="users"
                value={teacherIds}
                onChange={setTeacherIds}
                records={teacherRecords}
                label={u => `${u.name}（${u.username}）`}
                columns={[
                  { title: '姓名', dataIndex: 'name' },
                  { title: '账号', dataIndex: 'username' },
                ]}
              />
            </Form.Item>
          )}

          {(!editing || !editing.builtin) && (
            <>
              <Form.Item label="说明（可选）">
                <Input value={description} maxLength={200} onChange={e => setDescription(e.target.value)} placeholder="简述该标签用途" />
              </Form.Item>
              <Form.Item label="关联班级（班内学生自动继承该标签）">
                <MultipleRecordSelect
                  title="选择班级"
                  kind="classes"
                  value={classIds}
                  onChange={setClassIds}
                  records={classes}
                  label={c => classLabel(c.id)}
                  fields={[{ key: 'grade', label: '年级', options: grades.map(g => ({ value: g.id, label: g.name })), values: c => [c.grade_id] }]}
                  columns={[
                    { title: '年级', render: (_, c) => gradeName(c.grade_id) },
                    { title: '班级', dataIndex: 'name' },
                  ]}
                />
              </Form.Item>
              <Form.Item label="直接关联学生（可选，单名学生可拥有多个标签）">
                <MultipleRecordSelect
                  title="选择学生"
                  kind="students"
                  value={studentIds}
                  onChange={setStudentIds}
                  records={students}
                  label={s => `${s.name}（${s.candidate_number}）`}
                  fields={[
                    { key: 'grade', label: '年级', options: grades.map(g => ({ value: g.id, label: g.name })), values: s => [classes.find(c => c.id === s.class_id)?.grade_id || ''] },
                    { key: 'class', label: '行政班', options: classes.map(c => ({ value: c.id, label: classLabel(c.id) })), values: s => [s.class_id] },
                  ]}
                  columns={[
                    { title: '姓名', dataIndex: 'name' },
                    { title: '考号', dataIndex: 'candidate_number' },
                    { title: '班级', render: (_, s) => classLabel(s.class_id) },
                  ]}
                />
              </Form.Item>
            </>
          )}
        </Form>
      </Modal>

      <RecordPicker<Row>
        open={electivePickerOpen}
        onClose={() => setElectivePickerOpen(false)}
        title={`选择 ${gradeName(electiveGrade)}「${editing?.name || ''}」选考学生`}
        records={electiveGradeStudents}
        value={electiveStudentIds}
        onChange={setElectiveStudentIds}
        label={s => `${s.name}（${s.candidate_number}）`}
        columns={[
          { title: '准考证号', dataIndex: 'candidate_number' },
          { title: '姓名', dataIndex: 'name' },
          {
            title: '行政班',
            render: (_, s) => {
              const cls = electiveGradeClassMap.get(s.class_id)
              return (
                <Space size={6} wrap>
                  <span>{cls?.name || '—'}</span>
                  <ClassTags tags={cls?.tags} empty={null} />
                </Space>
              )
            },
          },
        ]}
        fields={[
          {
            key: 'class',
            label: '行政班',
            options: electiveGradeClasses.map(c => ({ value: c.id, label: c.name })),
            values: s => [s.class_id],
          },
        ]}
        importer={{
          templateUrl: '/selection/students/template',
          templateName: '选考学生导入模板.xlsx',
          upload: async file => {
            const body = new FormData()
            body.append('file', file)
            return await request<string[]>(
              `/electives/match?grade_id=${encodeURIComponent(electiveGrade)}&subject=${encodeURIComponent(editing?.name || '')}`,
              { method: 'POST', body },
            )
          },
        }}
      />
    </Card>
  )
}
