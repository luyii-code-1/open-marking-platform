import { useMemo, useState } from 'react'
import { App, Card, ColorPicker, Divider, Form, Input, Modal, Segmented, Select, Space, Switch, Tag, Typography } from 'antd'
import { PlusOutlined } from '@ant-design/icons'
import { Table } from './DataTable'
import { Button } from './Button'
import { BatchDeleteButton, DeleteRecord } from './DeleteRecord'
import { ErrorNotice } from './ErrorNotice'
import { RecordPicker } from './RecordPicker'
import { MultipleRecordSelect } from './RecordSelect'
import { ClassTags, DEFAULT_CLASS_TAGS, TAG_COLOR_CHOICES, classTagColor, gradeColor } from './SchoolTags'
import { SUBJECT_PRESETS, TagPicker } from './TagPicker'
import { request, send, useResource, type Row } from './api'
import { permissionDraft, permissionError, TagPermissionEditor } from './TagPermissionEditor'
import type { FilterField, FilterValues } from './recordFilters'

function changedIds(ids: string[], original: string[] = []) {
  const previous = new Set(original)
  return ids.length !== previous.size || ids.some(id => !previous.has(id))
}

const categoryLabels: Record<string, string> = {
  grade: '内置 · 年级',
  elective: '内置 · 选科',
  role: '内置 · 权限',
  school: '学校标签',
  custom: '自定义标签',
}

const tagFilterFields: FilterField<Row>[] = [{
  key: 'category',
  label: '标签类别',
  options: Object.entries(categoryLabels).map(([value, label]) => ({ value, label })),
  values: row => [row.category],
}, {
  key: 'permission',
  label: '成绩授权',
  options: [{ value: 'custom', label: '自定义权限' }, { value: 'role', label: '内置职务' }],
  values: row => row.category === 'role' ? ['role'] : row.permissions?.enabled ? ['custom'] : [],
}]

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
  const [filters, setFilters] = useState<FilterValues>({})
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
  const [perms, setPerms] = useState(() => permissionDraft())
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
    return c ? [gradeName(c.grade_id), c.name, c.class_type === 'teaching' ? c.subject : ''].filter(Boolean).join(' · ') : ''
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

  const teacherTagOptions = useMemo(
    () => [...new Set<string>(teacherRecords.flatMap(u => u.tags ?? []))].map(value => ({ value, label: value })),
    [teacherRecords],
  )
  const teacherSchools = (u: Row) => schoolTagOptions.map(t => t.value).filter(value =>
    u.school_tags?.includes(value) || u.tags?.includes(value),
  )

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
    setPerms(permissionDraft())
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
    setPerms(permissionDraft(row.permissions))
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
    if (effectiveCategory === 'custom' && perms.enabled) {
      const error = permissionError(perms.rules)
      if (error) return void message.warning(error)
    }
    const permissions = perms.enabled ? perms : { enabled: false }
    setBusy(true)
    try {
      if (!editing) {
        await send('/tags', {
          name: name.trim(),
          category: createCategory,
          color,
          description: description.trim(),
          class_ids: classIds,
          student_ids: studentIds,
          teacher_ids: teacherIds,
          ...(createCategory === 'custom' ? { permissions } : {}),
        })
        message.success('标签已创建')
      } else {
        const body: Record<string, unknown> = { color, previous_revision: editing.revision }
        if (editing.category !== 'role') {
          body.name = name.trim()
        }
        if (canEditTeachers && changedIds(teacherIds, editing.teacher_ids)) {
          body.teacher_ids = teacherIds
        }
        if (!editing.builtin) {
          body.description = description.trim()
          if (changedIds(classIds, editing.class_ids)) body.class_ids = classIds
          if (changedIds(studentIds, editing.direct_student_ids)) body.student_ids = studentIds
          if (effectiveCategory === 'custom') body.permissions = permissions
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
        filterFields={tagFilterFields}
        filterValues={filters}
        onFilterValuesChange={setFilters}
        searchText={row => categoryLabels[row.category]}
        loading={tags.loading}
        dataSource={tags.data}
        pagination={{ defaultPageSize: 50, showSizeChanger: true }}
        rowSelection={{
          selectedRowKeys: validSelectedIds,
          onChange: keys => setSelectedIds(keys.map(String)),
          getCheckboxProps: row => ({ disabled: !!row.builtin }),
        }}
        toolbar={
          <Space wrap>
            <Button onClick={() => void Promise.all([tags.reload(), electives.reload()])} loading={tags.loading}>
              刷新
            </Button>
            <Button onClick={() => openCreate('school')}>新建学校标签</Button>
            <Button type="primary" icon={<PlusOutlined />} onClick={() => openCreate('custom')}>
              新建标签
            </Button>
          </Space>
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
                  if ((row.category === 'role' || row.permissions?.enabled) && onFilterTeachersByTag) {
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
                  onClick={() => setFilters(current => ({
                    ...current,
                    category: current.category?.length === 1 && current.category[0] === value ? [] : [value],
                  }))}
                >
                  {categoryLabels[value] || value}
                </Tag>
                {row.permissions?.enabled && (
                  <Tag color="cyan" style={{ marginInlineEnd: 0 }}>
                    成绩授权 · {row.permissions.rules?.length ?? 1} 条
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
                  <Typography.Paragraph ellipsis={{ rows: 3, expandable: true, symbol: '展开' }} style={{ fontSize: 12, margin: 0 }}>
                    {row.permission_summary}
                  </Typography.Paragraph>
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
                    : row.id === 'role:subject_leader' || row.id === 'role:grade_leader' || row.permissions?.enabled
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
        width={700}
        destroyOnHidden
        styles={{ body: { maxHeight: '68vh', overflowY: 'auto', paddingInlineEnd: 8 } }}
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

          {canEditTeachers && (
            <Form.Item
              label={effectiveCategory === 'school' ? '所属教师' : '关联教师'}
              extra={effectiveCategory === 'custom' && perms.enabled
                ? '保存后，选中的阅卷教师获得下方范围。移除教师时，仅收回此标签授予的范围。'
                : effectiveCategory === 'school' ? '学科组长和年级段长默认按所属学校授权。' : undefined}
            >
              <MultipleRecordSelect
                title="教师"
                kind="users"
                value={teacherIds}
                onChange={setTeacherIds}
                records={teacherRecords}
                label={u => `${u.name}（${u.username}）`}
                fields={[
                  ...(schoolTagOptions.length ? [{ key: 'school', label: '学校', options: schoolTagOptions, values: teacherSchools }] : []),
                  { key: 'subject', label: '档案学科', options: subjectOptions, values: u => u.subjects ?? [] },
                  { key: 'tag', label: '教师标签', options: teacherTagOptions, values: u => u.tags ?? [] },
                ]}
                columns={[
                  { title: '姓名', dataIndex: 'name' },
                  { title: '账号', dataIndex: 'username' },
                  { title: '所属学校', render: (_, u) => teacherSchools(u).join('、') || '—' },
                  { title: '档案学科', render: (_, u) => u.subjects?.join('、') || '—' },
                  { title: '教师标签', render: (_, u) => u.tags?.join('、') || '—' },
                ]}
              />
            </Form.Item>
          )}

          {effectiveCategory === 'custom' && !editing?.builtin && (
            <>
              <Space size={8} style={{ marginBottom: 8 }}>
                <Typography.Text strong>成绩查看权限</Typography.Text>
                <Switch size="small" aria-label="成绩查看权限" checked={perms.enabled}
                  onChange={enabled => setPerms(prev => ({ ...prev, enabled }))} />
              </Space>
              {perms.enabled && (
                <TagPermissionEditor
                  rules={perms.rules}
                  onChange={rules => setPerms(prev => ({ ...prev, rules }))}
                  schools={schoolTagOptions}
                  classes={classes}
                  classTags={customClassTagOptions}
                  grades={grades}
                  subjects={subjectOptions}
                  gradeName={gradeName}
                  classLabel={classLabel}
                />
              )}
              <Divider style={{ margin: '12px 0' }} />
            </>
          )}

          {(!editing || !editing.builtin) && (
            <>
              <Form.Item label="说明（可选）">
                <Input value={description} maxLength={200} onChange={e => setDescription(e.target.value)} placeholder="简述该标签用途" />
              </Form.Item>
              <Form.Item label="关联班级（班内学生自动继承该标签）"
                extra={effectiveCategory === 'custom' && perms.enabled ? '给班级加标签后，可在授权范围中按班级标签选择这些班级。' : undefined}>
                <MultipleRecordSelect
                  title="班级"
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
                  title="学生"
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
