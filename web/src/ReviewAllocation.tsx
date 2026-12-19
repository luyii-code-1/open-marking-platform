import { ReviewProgressBar } from './ReviewProgressBar'
import { useEffect, useMemo, useState } from 'react'
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons'
import { Alert, App, Card, Form, Input, InputNumber, Modal, Popconfirm, Progress, Radio, Segmented, Select, Space, Tag, Typography } from 'antd'
import { Button } from './Button'
import { Table } from './DataTable'
import { ListActionButton } from './ListActions'
import { RecordPicker, type FilterField, type FilterValues } from './RecordPicker'
import { useResource, send, request, type Row, type Question, type Template } from './api'
import { loadPage } from './loadPage'
import { questionLabel, questionNumbers } from './mergeQuestions'
import { compareQuestionNumbers, formatQuestionRanges, majorQuestionGroup } from './questionNumbers'
import type { SplitItem } from './reviewInteraction'
import { ReviewAutoAllocation } from './ReviewAutoAllocation'
import { EMPTY_REVIEW_RECORD_FILTERS, buildPoolRouteHash, parsePoolRouteState, type PoolRouteState } from './reviewRecordsModel'
import { normalizeSubjectSections, questionSection } from './subjectSections'

const ReviewRecords = loadPage(() => import('./ReviewRecords').then(module => ({ default: module.ReviewRecords })))

type PoolRow = {
  id: string
  questions: Question[]
  assignment?: Row
  label: string
  points: number
  review_mode: 'single' | 'double'
  allocation_mode: 'equal' | 'free'
  scoring_mode: 'unified' | 'split'
  split_items: SplitItem[]
}

function assignmentQuestionIds(a?: Row): string[] {
  if (!a) return []
  if (Array.isArray(a.question_ids) && a.question_ids.length) return a.question_ids
  return a.question_id ? [a.question_id] : []
}

function makeSplitFromQuestions(members: Question[]): SplitItem[] {
  return members.map((q, idx) => ({
    id: `q-${idx + 1}-${q.id.slice(0, 6)}`,
    label: questionLabel(q),
    max_points: q.points,
    step: q.step ?? 0.5,
    question_ids: [q.id],
  }))
}

function makeSplitFromScoringPoints(members: Question[]): SplitItem[] {
  const multi = members.length > 1
  const out: SplitItem[] = []
  for (const q of members) {
    if (q.scoring_points?.length) {
      const qLbl = questionLabel(q)
      for (const sp of q.scoring_points) {
        const displayLabel = multi
          ? (sp.label.startsWith('(') || sp.label.startsWith('（') ? `${qLbl}${sp.label}` : `${qLbl}·${sp.label}`)
          : sp.label
        out.push({
          id: multi ? `${q.id}:sp:${sp.id}` : sp.id,
          label: displayLabel,
          max_points: sp.max_points,
          step: sp.step ?? q.step ?? 0.5,
          question_ids: [q.id],
          scoring_point_id: sp.id,
        })
      }
    } else {
      out.push({
        id: `q-${q.id}`,
        label: questionLabel(q),
        max_points: q.points,
        step: q.step ?? 0.5,
        question_ids: [q.id],
      })
    }
  }
  return out
}

function makeSplitFromGroupItems(members: Question[]): SplitItem[] {
  const out: SplitItem[] = []
  for (const q of members) {
    if (q.group_items?.length) {
      q.group_items.forEach((it, idx) => {
        out.push({
          id: `gi-${out.length + 1}-${idx}`,
          label: String(it.label || it.number),
          max_points: it.points,
          step: q.step ?? 0.5,
          item_numbers: [it.number],
        })
      })
    } else {
      out.push({
        id: `q-${out.length + 1}-${q.id.slice(0, 6)}`,
        label: questionLabel(q),
        max_points: q.points,
        step: q.step ?? 0.5,
        question_ids: [q.id],
      })
    }
  }
  return out
}

export function ReviewAllocation({ templateId, frozen, systemAdmin = false, onOpenResults }: { templateId: string; frozen: boolean; systemAdmin?: boolean; onOpenResults?: () => void }) {
  const templates = useResource<Template[]>('/templates', []), users = useResource<Row[]>('/users', [])
  const assignments = useResource<Row[]>('/assignments', []), summary = useResource<Row[]>(`/review-allocation-progress?template_id=${templateId}`, [])
  const classes = useResource<Row[]>('/classes', []), grades = useResource<Row[]>('/grades', [])
  const groups = useResource<Row[]>('/groups', []), subjectsRes = useResource<Row[]>('/subjects', [])
  const activeTemplate = useMemo(() => templates.data.find(t => t.id === templateId), [templates.data, templateId])
  const activeGroup = useMemo(() => groups.data.find(g => g.id === activeTemplate?.group_id), [groups.data, activeTemplate])
  const activeSubject = useMemo(() => subjectsRes.data.find(s => s.id === activeGroup?.subject_id), [subjectsRes.data, activeGroup])
  const templateSections = useMemo(() => normalizeSubjectSections(activeTemplate?.subject_sections) || [], [activeTemplate])
  const [sectionFilter, setSectionFilter] = useState<'all' | 'it' | 'gt'>('all')
  useEffect(() => {
    setSectionFilter('all')
  }, [templateId])
  const questions = useMemo(
    () => (activeTemplate?.questions.filter(q => q.type === 'subjective') || [])
      .slice()
      .sort((a, b) => compareQuestionNumbers(a.number, b.number)),
    [activeTemplate],
  )
  const [editingRow, setEditingRow] = useState<PoolRow | null>(null)
  const [modalQuestionIds, setModalQuestionIds] = useState<string[]>([])
  const [modalReviewMode, setModalReviewMode] = useState<'single' | 'double'>('single')
  const [modalAllocationMode, setModalAllocationMode] = useState<'equal' | 'free'>('equal')
  const [defaultAllocationMode, setDefaultAllocationMode] = useState<'equal' | 'free'>('equal')
  const [switchingMode, setSwitchingMode] = useState(false)
  const [modalThreshold, setModalThreshold] = useState<number>(2)
  const [scoringPointSource, setScoringPointSource] = useState<'off' | 'template' | 'custom'>('off')
  const [modalScoringMode, setModalScoringMode] = useState<'unified' | 'split'>('unified')
  const [modalSplitItems, setModalSplitItems] = useState<SplitItem[]>([])
  const [selectedRowKeys, setSelectedRowKeys] = useState<string[]>([])
  const [saving, setSaving] = useState(false), [pool, setPool] = useState<'user_ids' | 'arbitrator_ids' | null>(null)
  const [autoOpen, setAutoOpen] = useState(false)
  const [progressTeacher, setProgressTeacher] = useState<string>()
  const [form] = Form.useForm(), { message } = App.useApp()
  const [routeState, setRouteState] = useState<PoolRouteState>(() => parsePoolRouteState(window.location.hash, systemAdmin))

  useEffect(() => {
    const sync = () => setRouteState(parsePoolRouteState(window.location.hash, systemAdmin))
    sync()
    window.addEventListener('hashchange', sync)
    return () => window.removeEventListener('hashchange', sync)
  }, [systemAdmin])

  function updatePoolRoute(next: Partial<PoolRouteState> & { view: 'allocation' | 'records' }) {
    const nextHash = buildPoolRouteHash(window.location.hash, next, systemAdmin)
    setRouteState(parsePoolRouteState(nextHash, systemAdmin))
    if (window.location.hash !== nextHash) window.location.hash = nextHash
  }

  const graders: string[] = Form.useWatch('user_ids', form) || [], arbiters: string[] = Form.useWatch('arbitrator_ids', form) || []
  const teacherLabel = (u: Row) => u.name + '（' + u.username + '）'
  const qById = useMemo(() => new Map(questions.map(q => [q.id, q])), [questions])
  const cardAssignments = useMemo(
    () => assignments.data.filter(a => a.template_id === templateId && assignmentQuestionIds(a).some(id => qById.has(id))),
    [assignments.data, templateId, qById],
  )

  const poolRows = useMemo<PoolRow[]>(() => {
    const covered = new Set<string>()
    const rows: PoolRow[] = []
    for (const a of cardAssignments) {
      const qids = assignmentQuestionIds(a).filter(id => qById.has(id))
      if (!qids.length) continue
      const members = qids.map(id => qById.get(id)!).sort((x, y) => compareQuestionNumbers(x.number, y.number))
      members.forEach(m => covered.add(m.id))
      const allNums = members.flatMap(questionNumbers)
      const label = a.pool_name || (members.length === 1 ? questionLabel(members[0]) : formatQuestionRanges(allNums, '～'))
      const points = Math.round(members.reduce((sum, m) => sum + Math.round(m.points * 100), 0)) / 100
      const autoScoringSplit = members.some(m => !!m.scoring_points?.length)
      const effectiveScoringMode: 'unified' | 'split' =
        a.scoring_mode === 'split' || (a.scoring_mode !== 'split' && autoScoringSplit) ? 'split' : 'unified'
      const effectiveSplitItems: SplitItem[] =
        a.scoring_mode === 'split' && Array.isArray(a.split_items) && a.split_items.length >= 1
          ? a.split_items
          : autoScoringSplit
            ? makeSplitFromScoringPoints(members)
            : []
      rows.push({
        id: a.question_id,
        questions: members,
        assignment: a,
        label,
        points,
        review_mode: (members.length > 1 && (a.review_mode === 'double' || a.review_mode === 'single')) ? a.review_mode : members[0].review_mode,
        allocation_mode: a.allocation_mode === 'free' ? 'free' : 'equal',
        scoring_mode: effectiveScoringMode,
        split_items: effectiveSplitItems,
      })
    }
    for (const q of questions) {
      if (covered.has(q.id)) continue
      const hasSp = !!q.scoring_points?.length
      rows.push({
        id: q.id,
        questions: [q],
        label: questionLabel(q),
        points: q.points,
        review_mode: q.review_mode,
        allocation_mode: defaultAllocationMode,
        scoring_mode: hasSp ? 'split' : 'unified',
        split_items: hasSp ? makeSplitFromScoringPoints([q]) : [],
      })
    }
    return rows.sort((a, b) => compareQuestionNumbers(a.questions[0].number, b.questions[0].number))
  }, [cardAssignments, questions, qById, defaultAllocationMode])

  const cardAllocationMode = useMemo<'equal' | 'free' | 'mixed'>(() => {
    const assigned = cardAssignments.filter(a => Array.isArray(a.user_ids) && a.user_ids.length > 0)
    if (!assigned.length) return defaultAllocationMode
    const modes = new Set(assigned.map(a => (a.allocation_mode === 'free' ? 'free' : 'equal')))
    return modes.size === 1 ? [...modes][0] : 'mixed'
  }, [cardAssignments, defaultAllocationMode])

  async function switchCardAllocationMode(nextMode: 'equal' | 'free') {
    setDefaultAllocationMode(nextMode)
    const assigned = cardAssignments.filter(a => Array.isArray(a.user_ids) && a.user_ids.length > 0)
    if (!assigned.length || frozen) return
    setSwitchingMode(true)
    try {
      const res = await send<{ updated: number }>('/assignments/allocation-mode', { template_id: templateId, allocation_mode: nextMode })
      await reloadAllocation()
      message.success(
        nextMode === 'free'
          ? `已将本卡 ${res.updated || assigned.length} 个分配单元切换为自由模式（池内教师共享任务池）`
          : `已将本卡 ${res.updated || assigned.length} 个分配单元切换为等量分配`,
      )
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setSwitchingMode(false)
    }
  }

  const unassigned = useMemo(
    () => (templates.loaded && assignments.loaded ? poolRows.filter(r => !r.assignment?.user_ids?.length).flatMap(r => r.questions) : []),
    [templates.loaded, assignments.loaded, poolRows],
  )

  const autoMajorGroups = useMemo(() => {
    const byMajor = new Map<number, { major: number; label: string; questions: Question[] }>()
    for (const q of unassigned) {
      const grp = majorQuestionGroup(q)
      if (!grp.isSub || grp.major === null) continue
      const entry = byMajor.get(grp.major) || { major: grp.major, label: grp.label, questions: [] }
      entry.questions.push(q)
      byMajor.set(grp.major, entry)
    }
    return [...byMajor.values()].filter(g => g.questions.length >= 2).sort((a, b) => a.major - b.major)
  }, [unassigned])

  const gradeNames = new Map(grades.data.map(g => [g.id, g.name]))
  const relationClasses = (u: Row) => classes.data.filter(c => c.teacher_ids?.includes(u.id) || c.teaching?.[u.id])
  const subjects = (u: Row) => [...new Set<string>(relationClasses(u).flatMap(c => c.teaching?.[u.id]?.subjects || []))]
  const subjectFilterValues = useMemo(() => [...new Set<string>(users.data.flatMap(subjects))].sort(), [users.data, classes.data])
  const fields: FilterField<Row>[] = [
    { key: 'grades', label: '任教年级', options: grades.data.map(g => ({ value: g.id, label: g.name })), values: u => relationClasses(u).map(c => c.grade_id || c.grade).filter(Boolean) },
    { key: 'subjects', label: '任教科目', options: subjectFilterValues.map(value => ({ value, label: value })), values: subjects },
    { key: 'classes', label: '行政班', options: classes.data.map(c => ({ value: c.id, label: [gradeNames.get(c.grade_id) || c.grade, c.name].filter(Boolean).join(' · ') })), values: u => relationClasses(u).map(c => c.id) },
    { key: 'homeroom', label: '班主任', options: [{ value: 'yes', label: '班主任' }], values: u => relationClasses(u).some(c => c.teaching?.[u.id]?.homeroom) ? ['yes'] : [] },
  ]
  const defaultTeacherFilters = useMemo<FilterValues>(() => {
    const next: FilterValues = {}
    const gradeIds: string[] = []
    if (activeGroup?.grade_id) gradeIds.push(activeGroup.grade_id)
    if (Array.isArray(activeGroup?.grade_ids)) {
      for (const gid of activeGroup.grade_ids) {
        if (gid && !gradeIds.includes(gid)) gradeIds.push(gid)
      }
    }
    const validGrades = gradeIds.filter(id => grades.data.some(g => g.id === id))
    if (validGrades.length) next.grades = validGrades
    const subjName = String(activeSubject?.name || '').trim()
    if (subjName && subjectFilterValues.includes(subjName)) next.subjects = [subjName]
    return next
  }, [activeGroup, activeSubject, grades.data, subjectFilterValues])
  const scoringModeLockedMap = useMemo(
    () => new Map(summary.data.map(q => [q.question_id, Boolean(q.scoring_mode_locked)])),
    [summary.data],
  )
  const editingScoringLocked = Boolean(editingRow?.assignment && scoringModeLockedMap.get(editingRow.id))
  const teacherColumns = [{ title: '姓名', dataIndex: 'name' }, { title: '账号', dataIndex: 'username' }, { title: '任教科目', render: (_: unknown, u: Row) => subjects(u).join('、') || '—' }, { title: '任教班级', render: (_: unknown, u: Row) => relationClasses(u).map(c => [gradeNames.get(c.grade_id) || c.grade, c.name].filter(Boolean).join(' · ')).join('、') || '—' }]
  const reloadAllocation = () => Promise.all([assignments.reload(), summary.reload()])

  function openPoolEditor(members: Question[], existing?: Row) {
    const ordered = [...members].sort((a, b) => compareQuestionNumbers(a.number, b.number))
    const allNums = ordered.flatMap(questionNumbers)
    const label = existing?.pool_name || (ordered.length === 1 ? questionLabel(ordered[0]) : formatQuestionRanges(allNums, '～'))
    const points = Math.round(ordered.reduce((s, q) => s + Math.round(q.points * 100), 0)) / 100
    const mode: 'single' | 'double' = (ordered.length > 1 && (existing?.review_mode === 'double' || existing?.review_mode === 'single'))
      ? existing.review_mode
      : ordered[0].review_mode
    const hasSp = ordered.some(q => !!q.scoring_points?.length)
    const source = existing?.scoring_point_source ?? (existing?.scoring_mode === 'split' ? 'custom' : hasSp ? 'template' : 'off')
    const scoringMode = source === 'off' ? 'unified' : 'split'
    setScoringPointSource(source)
    const existingSplit: SplitItem[] = Array.isArray(existing?.split_items) && existing.split_items.length >= 1
      ? existing.split_items.map((it: SplitItem) => ({ ...it }))
      : hasSp
        ? makeSplitFromScoringPoints(ordered)
        : ordered.length > 1
          ? makeSplitFromQuestions(ordered)
          : ordered[0].group_items?.length
            ? makeSplitFromGroupItems(ordered)
            : [
                { id: 'part-1', label: `${questionLabel(ordered[0])}(1)`, max_points: Math.round((points / 2) * 100) / 100, step: ordered[0].step ?? 0.5 },
                { id: 'part-2', label: `${questionLabel(ordered[0])}(2)`, max_points: Math.round((points - Math.round((points / 2) * 100) / 100) * 100) / 100, step: ordered[0].step ?? 0.5 },
              ]

    setPool(null)
    form.resetFields()
    form.setFieldsValue({
      user_ids: existing?.user_ids || [],
      arbitrator_ids: existing && (existing.arbitration_mode === 'random' || (!existing.arbitration_mode && !existing.arbitrator_ids?.length)) && mode === 'double' ? existing.user_ids : existing?.arbitrator_ids || [],
    })
    setModalQuestionIds(ordered.map(q => q.id))
    setModalReviewMode(mode)
    const allocMode: 'equal' | 'free' = existing ? (existing.allocation_mode === 'free' ? 'free' : 'equal') : defaultAllocationMode
    setModalAllocationMode(allocMode)
    setModalThreshold(existing?.threshold ?? ordered[0].threshold ?? Math.min(2, points))
    setModalScoringMode(scoringMode)
    setModalSplitItems(existingSplit)
    setEditingRow({
      id: existing?.question_id || ordered[0].id,
      questions: ordered,
      assignment: existing,
      label,
      points,
      review_mode: mode,
      allocation_mode: allocMode,
      scoring_mode: scoringMode,
      split_items: existingSplit,
    })
  }

  const modalMembers = useMemo(
    () => modalQuestionIds.map(id => qById.get(id)).filter((q): q is Question => !!q).sort((a, b) => compareQuestionNumbers(a.number, b.number)),
    [modalQuestionIds, qById],
  )
  const modalMixedSections = useMemo(() => {
    if (!templateSections.length) return false
    const keys = new Set(modalMembers.map(q => questionSection(activeTemplate, q)?.key).filter(Boolean))
    return keys.size > 1
  }, [templateSections, modalMembers, activeTemplate])
  const modalTotalPoints = useMemo(
    () => Math.round(modalMembers.reduce((sum, q) => sum + Math.round(q.points * 100), 0)) / 100,
    [modalMembers],
  )
  const modalSplitSum = useMemo(
    () => Math.round(modalSplitItems.reduce((sum, it) => sum + Math.round((Number(it.max_points) || 0) * 100), 0)) / 100,
    [modalSplitItems],
  )
  const splitSumMismatch = modalScoringMode === 'split' && Math.round(modalSplitSum * 100) !== Math.round(modalTotalPoints * 100)

  async function save() {
    const v = await form.validateFields()
    if (!editingRow || !modalMembers.length) return
    if (modalScoringMode === 'split') {
      const hasSp = modalSplitItems.some(it => !!it.scoring_point_id)
      const minItems = hasSp ? 1 : 2
      if (modalSplitItems.length < minItems) {
        message.warning(`独立分项给分至少需要 ${minItems} 个给分项`)
        return
      }
      if (splitSumMismatch) {
        message.error(`各分项满分之和（${modalSplitSum} 分）须等于分配池总满分（${modalTotalPoints} 分）`)
        return
      }
      if (modalSplitItems.some(it => !it.label.trim() || !(it.max_points > 0))) {
        message.error('请完善每个分项的名称和正数满分')
        return
      }
    }
    setSaving(true)
    try {
      const ids: string[] = Array.isArray(v.user_ids) ? v.user_ids : []
      const arbIds: string[] = modalReviewMode === 'double' && ids.length > 0 ? (v.arbitrator_ids || []) : []
      if (modalReviewMode === 'double' && ids.length > 0 && arbIds.length === 0) {
        message.warning('双评模式请至少选择 1 位仲裁教师（如需退回未分配，请同时清空阅卷池教师）')
        setSaving(false)
        return
      }
      const existing = editingRow.assignment
      const qids = modalMembers.map(q => q.id)
      const payload: Record<string, unknown> = {
        ...(existing?.id ? { id: existing.id } : {}),
        template_id: templateId,
        question_id: qids[0],
        question_ids: qids,
        user_ids: ids,
        weights: Object.fromEntries(ids.map(id => [id, existing?.weights?.[id] === 0 ? 0 : 1])),
        arbitration_mode: 'weighted',
        arbitrator_ids: arbIds,
        arbitrator_weights: Object.fromEntries(arbIds.map(id => [id, existing?.arbitrator_weights?.[id] === 0 ? 0 : 1])),
        allocation_mode: modalAllocationMode,
        scoring_mode: modalScoringMode,
        scoring_point_source: scoringPointSource,
        ...(modalScoringMode === 'split' ? { split_items: modalSplitItems } : {}),
        ...(qids.length > 1 ? { review_mode: modalReviewMode, threshold: modalThreshold, threshold_inclusive: false } : {}),
      }
      await send('/assignments', payload)
      await reloadAllocation()
      setEditingRow(null)
      setSelectedRowKeys([])
      message.success(ids.length === 0 ? '已退回未分配状态' : '分配已保存')
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  async function dissolvePool(assignmentId: string) {
    try {
      await request(`/assignments/${assignmentId}`, { method: 'DELETE' })
      await reloadAllocation()
      message.success('已解散该分配池')
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  const poolTags = (ids: string[] = [], weights: Record<string, number> = {}) =>
    ids.length ? ids.map(id => <Tag key={id}>{users.data.find(u => u.id === id)?.name || id}{weights[id] === 0 ? '（暂停）' : ''}</Tag>) : <Tag color="orange">待分配</Tag>

  const progressRows = summary.data.flatMap(q => (q.teachers || []).map((teacher: Row) => ({
    ...teacher,
    id: q.question_id + ':' + teacher.user_id,
    question_id: q.question_id,
    pool_label: q.pool_label,
    allocation_mode: q.allocation_mode || teacher.allocation_mode || 'equal',
    ordinaryDone: Math.max(0, teacher.ordinary_completed - (teacher.ordinary_regrade_pending || 0)),
    arbitrationDone: Math.max(0, teacher.arbitration_completed - (teacher.arbitration_regrade_pending || 0)),
    regradePending: (teacher.ordinary_regrade_pending || 0) + (teacher.arbitration_regrade_pending || 0),
  })))
  const progressTeacherOptions = [...new Set<string>(progressRows.map(row => row.user_id))].map(id => {
    const teacher = users.data.find(u => u.id === id)
    return { value: id, label: teacher ? teacherLabel(teacher) : id }
  })
  const error = templates.error || assignments.error || users.error || summary.error

  function poolField(name: 'user_ids' | 'arbitrator_ids', label: string, ids: string[], allowEmpty = false) {
    return (
      <Form.Item
        label={label}
        required={!allowEmpty}
        extra={name === 'user_ids' ? '留空保存可将本题退回未分配状态（仅尚无评阅记录时生效）；新增教师将自动按比例从现有教师待阅池中均分任务。' : undefined}
      >
        <Form.Item name={name} hidden rules={allowEmpty ? [] : [{ required: true, type: 'array', min: 1, message: '请选择' + label + '教师' }]}>
          <input />
        </Form.Item>
        <Space wrap>
          {ids.map(id => (
            <Tag key={id} closable onClose={() => form.setFieldValue(name, ids.filter(value => value !== id))}>
              {users.data.find(u => u.id === id)?.name || id}
            </Tag>
          ))}
          {ids.length === 0 && <Typography.Text type="secondary">未分配</Typography.Text>}
          <Button onClick={() => setPool(name)}>选择教师</Button>
          {ids.length > 0 && allowEmpty && (
            <Button size="small" type="link" danger onClick={() => form.setFieldValue(name, [])}>清空</Button>
          )}
        </Space>
      </Form.Item>
    )
  }

  const visiblePoolRows = useMemo(() => {
    if (!templateSections.length || sectionFilter === 'all') return poolRows
    return poolRows.filter(row => row.questions.some(q => questionSection(activeTemplate, q)?.key === sectionFilter))
  }, [poolRows, templateSections, sectionFilter, activeTemplate])

  const selectedBundleQuestions = useMemo(() => {
    const out: Question[] = []
    for (const key of selectedRowKeys) {
      const row = poolRows.find(r => r.id === key)
      if (row) out.push(...row.questions)
    }
    return [...new Map(out.map(q => [q.id, q])).values()]
  }, [selectedRowKeys, poolRows])

  if (systemAdmin && routeState.view === 'records') {
    return <ReviewRecords templateId={templateId} frozen={frozen} systemAdmin={systemAdmin} routeState={routeState} onRouteChange={updatePoolRoute} onOpenResults={onOpenResults} onApplied={async () => { await summary.reload() }} />
  }

  return (
    <>
      <Space direction="vertical" size={20} style={{ width: '100%' }}>
        {error && <Alert type="error" showIcon message={error} action={<Button onClick={() => { void templates.reload(); void assignments.reload(); void users.reload(); void summary.reload() }}>重试</Button>} />}
        {frozen && <Alert type="info" showIcon message="当前题卡成绩已发布，阅卷教师分配已锁定。如需调整分配，请先在「成绩」中发起成绩复核。" />}
        {!frozen && unassigned.length > 0 && <Alert type="warning" showIcon message={`第 ${unassigned.map(questionLabel).join('、')} 题尚未分配阅卷教师，分配后教师即可在阅卷中心领取任务。`} />}
        {!frozen && autoMajorGroups.length > 0 && (
          <Alert
            type="info"
            showIcon
            message={
              <Space wrap size={8}>
                <span>按大题号识别到未分配小题组：</span>
                {autoMajorGroups.map(g => (
                  <Button key={g.major} size="small" type="primary" ghost onClick={() => openPoolEditor(g.questions)}>
                    整组合并分配 {g.label}（{g.questions.map(questionLabel).join('、')}）
                  </Button>
                ))}
              </Space>
            }
          />
        )}
        <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
          <Space wrap>
            <Radio.Group
              value={cardAllocationMode === 'mixed' ? undefined : cardAllocationMode}
              disabled={frozen || switchingMode}
              aria-label="分配模式"
              onChange={e => void switchCardAllocationMode(e.target.value as 'equal' | 'free')}
            >
              <Radio.Button value="equal">按题/池等量分配</Radio.Button>
              <Radio.Button value="free">自由模式（共享池）</Radio.Button>
            </Radio.Group>
            {cardAllocationMode === 'mixed' && <Tag color="geekblue">各题混合模式</Tag>}
            {templateSections.length > 0 && (
              <Segmented<'all' | 'it' | 'gt'>
                aria-label="技术分科筛选"
                value={sectionFilter}
                onChange={setSectionFilter}
                options={[
                  { value: 'all', label: '技术全部' },
                  ...templateSections.map(s => ({ value: s.key, label: s.label })),
                ]}
              />
            )}
            {!frozen && selectedBundleQuestions.length >= 2 && (
              <Button type="primary" onClick={() => openPoolEditor(selectedBundleQuestions)}>
                合并所选 {selectedBundleQuestions.length} 题为同一分配池
              </Button>
            )}
          </Space>
          <Space wrap>
            <Button disabled={frozen || !questions.length || !users.loaded || !!error} onClick={() => setAutoOpen(true)}>自动 / 批量分配</Button>
            {systemAdmin && <Button onClick={() => updatePoolRoute({ view: 'records', filters: EMPTY_REVIEW_RECORD_FILTERS, page: 1, limit: 50, taskId: '' })}>阅卷记录</Button>}
          </Space>
        </Space>
        <Typography.Text type="secondary">支持勾选多道主观题/主观题组打包为同一分配池，并配置「统一给总分」或「独立分项给分」（如 1-2: 5 分灵活组合）。</Typography.Text>
        <Table<PoolRow>
          rowKey="id"
          dataSource={visiblePoolRows}
          loading={!templates.loaded || !assignments.loaded}
          rowSelection={frozen ? undefined : { selectedRowKeys, onChange: keys => setSelectedRowKeys(keys.map(String)) }}
          locale={{ emptyText: '当前题卡没有主观题' }}
          columns={[
            {
              title: '题目 / 分配单元',
              render: (_, row) => {
                const secKeys = templateSections.length
                  ? [...new Set(row.questions.map(q => questionSection(activeTemplate, q)?.key).filter(Boolean))]
                  : []
                return (
                  <Space wrap size={4}>
                    <strong>第 {row.label} 题</strong>
                    {secKeys.length === 1 && (
                      <Tag color={secKeys[0] === 'it' ? 'blue' : 'cyan'} style={{ marginInlineEnd: 0 }}>
                        {secKeys[0] === 'it' ? '信息技术' : '通用技术'}
                      </Tag>
                    )}
                    {secKeys.length > 1 && <Tag color="orange" style={{ marginInlineEnd: 0 }}>跨分科</Tag>}
                    <Tag>{row.points} 分</Tag>
                    {row.questions.length > 1 && <Tag color="purple">合并 {row.questions.length} 题</Tag>}
                    {row.scoring_mode === 'split' && <Tag color="cyan">分项给分（{row.split_items.length} 个评分单元）</Tag>}
                  </Space>
                )
              },
            },
            {
              title: '评阅 / 分配方式',
              width: 150,
              render: (_, row) => (
                <Space size={4} wrap>
                  <Tag style={{ marginInlineEnd: 0 }}>{row.review_mode === 'double' ? '双评' : '单评'}</Tag>
                  {row.assignment && (
                    <Tag color={row.allocation_mode === 'free' ? 'geekblue' : undefined} style={{ marginInlineEnd: 0 }}>
                      {row.allocation_mode === 'free' ? '自由模式' : '等量分配'}
                    </Tag>
                  )}
                </Space>
              ),
            },
            { title: '阅卷池', render: (_, row) => poolTags(row.assignment?.user_ids, row.assignment?.weights) },
            {
              title: '仲裁池',
              render: (_, row) => {
                const a = row.assignment
                return row.review_mode === 'double' ? poolTags(a?.arbitration_mode === 'random' ? a.user_ids : a?.arbitrator_ids, a?.arbitrator_weights) : '—'
              },
            },
            {
              title: '操作',
              width: 170,
              render: (_, row) => (
                <Space size={6}>
                  <Button disabled={frozen || !users.loaded || !!error} onClick={() => openPoolEditor(row.questions, row.assignment)}>
                    {row.assignment ? '编辑分配' : '分配教师'}
                  </Button>
                  {!frozen && row.assignment && row.questions.length > 1 && (
                    <Popconfirm title="确认解散该合并分配池？仅在无评阅记录时允许解散。" onConfirm={() => void dissolvePool(row.assignment!.id)}>
                      <Button danger size="small">解散</Button>
                    </Popconfirm>
                  )}
                </Space>
              ),
            },
          ]}
        />
        <div>
          {summary.data.some(q => q.allocation_mode === 'free') && (
            <Card size="small" title="自由阅卷共享池" style={{ marginBottom: 12 }}>
              <Table<Row> rowKey="question_id" dataSource={summary.data.filter(q => q.allocation_mode === 'free')}
                pagination={false} columnChooser={false} exportable={false} columns={[
                  { title: '题目', dataIndex: 'pool_label' },
                  { title: '共享进度', render: (_, row) => <ReviewProgressBar total={row.pool_total || 0}
                    done={row.pool_completed || 0} active={row.pool_in_progress} /> },
                  { title: '待领取', render: (_, row) => Math.max(0, (row.pool_pending || 0) - (row.pool_in_progress || 0)) },
                  { title: '待仲裁', dataIndex: 'pool_arbitration_pending' },
                ]} />
            </Card>
          )}
          <Space wrap style={{ marginBottom: 12 }}>
            <Typography.Text strong>教师任务与进度</Typography.Text>
            <Select
              aria-label="筛选教师进度"
              allowClear
              showSearch
              optionFilterProp="label"
              placeholder="全部教师"
              style={{ minWidth: 180 }}
              value={progressTeacher}
              options={progressTeacherOptions}
              onChange={setProgressTeacher}
            />
            <Button size="small" onClick={() => summary.reload()}>刷新进度</Button>
          </Space>
          <Table<Row>
            rowKey="id"
            dataSource={progressRows.filter(row => !progressTeacher || row.user_id === progressTeacher)}
            loading={summary.loading}
            locale={{ emptyText: '暂无教师任务' }}
            columns={[
              {
                title: '题目',
                render: (_, r) => (
                  <Space size={4} wrap>
                    <span>第 {r.pool_label || questionLabel(qById.get(r.question_id) || { number: 0 } as Question)} 题</span>
                    {r.allocation_mode === 'free' && <Tag color="geekblue" style={{ marginInlineEnd: 0 }}>自由模式</Tag>}
                  </Space>
                ),
              },
              { title: '教师', render: (_, r) => users.data.find(u => u.id === r.user_id)?.name || r.user_id },
              {
                title: '阅卷',
                render: (_, r) => r.allocation_mode === 'free'
                  ? `已批 ${r.ordinaryDone} 份`
                  : `${r.ordinaryDone} / ${r.ordinary_total} 份`,
              },
              {
                title: '仲裁',
                render: (_, r) => r.allocation_mode === 'free'
                  ? (r.arbitrationDone || r.arbitration_pending ? `已仲裁 ${r.arbitrationDone} 份（池待审 ${r.arbitration_pending ?? 0}）` : '0 份')
                  : `${r.arbitrationDone} / ${r.arbitration_total} 份`,
              },
              { title: '待重阅', dataIndex: 'regradePending' },
              {
                title: '进度',
                render: (_, r) => {
                  if (r.allocation_mode === 'free') return '共享池'
                  const total = r.ordinary_total + r.arbitration_total
                  const done = r.ordinaryDone + r.arbitrationDone
                  const percent = total ? Math.min(done < total ? 99.9 : 100, Math.round(done / total * 1000) / 10) : 0
                  return <Progress percent={percent} size="small" style={{ minWidth: 140 }} />
                },
              },
              ...(systemAdmin ? [{ title: '操作', className: 'row-actions', render: (_: unknown, r: Row) => <ListActionButton onClick={() => updatePoolRoute({ view: 'records', filters: { ...EMPTY_REVIEW_RECORD_FILTERS, question_id: r.question_id, reviewer_id: r.user_id }, page: 1, limit: 50, taskId: '' })}>阅卷记录</ListActionButton> }] : []),
            ]}
          />
        </div>
      </Space>

      <Modal
        width={820}
        forceRender
        title={editingRow ? `第 ${formatQuestionRanges(modalMembers.flatMap(questionNumbers), '～') || editingRow.label} 题 · 阅卷池与给分配置` : '分配教师'}
        open={!!editingRow}
        onCancel={() => !saving && setEditingRow(null)}
        confirmLoading={saving}
        okText="保存分配"
        okButtonProps={{ disabled: splitSumMismatch || !modalMembers.length }}
        onOk={save}
      >
        <Form layout="vertical" form={form} preserve={false}>
          {modalMixedSections && (
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 12 }}
              message="当前合并池包含「信息技术」和「通用技术」两个分科的题目，请确认是否需要跨分科由同一批教师批阅。"
            />
          )}
          <Form.Item label={`包含主观题 / 题组（合计满分 ${modalTotalPoints} 分）`}>
            <Select
              mode="multiple"
              value={modalQuestionIds}
              onChange={ids => {
                if (!ids.length) return
                setModalQuestionIds(ids)
                const nextMembers = ids.map(id => qById.get(id)).filter((q): q is Question => !!q).sort((a, b) => compareQuestionNumbers(a.number, b.number))
                if (nextMembers.length === 1) {
                  setModalReviewMode(nextMembers[0].review_mode)
                  setModalThreshold(nextMembers[0].threshold ?? 2)
                }
                if (scoringPointSource === 'template') {
                  if (nextMembers.some(q => q.scoring_points?.length)) setModalSplitItems(makeSplitFromScoringPoints(nextMembers))
                  else {
                    setScoringPointSource('off')
                    setModalScoringMode('unified')
                  }
                } else if (modalScoringMode === 'split') {
                  setModalSplitItems(nextMembers.length > 1 ? makeSplitFromQuestions(nextMembers) : makeSplitFromGroupItems(nextMembers))
                }
              }}
              options={questions.map(q => ({
                value: q.id,
                label: `第 ${questionLabel(q)} 题（${q.points} 分${q.group_items?.length ? ` · 题组${q.group_items.length}空` : ''}）`,
              }))}
            />
          </Form.Item>

          {modalMembers.length > 1 && (
            <Space wrap size={16} style={{ marginBottom: 12 }}>
              <Form.Item label="合并池评阅方式" style={{ marginBottom: 0 }}>
                <Radio.Group value={modalReviewMode} onChange={e => setModalReviewMode(e.target.value)} options={[{ label: '单评', value: 'single' }, { label: '双评盲评', value: 'double' }]} />
              </Form.Item>
              {modalReviewMode === 'double' && (
                <Form.Item label="双评最大分差（按总分判定仲裁）" style={{ marginBottom: 0 }}>
                  <InputNumber min={0.01} max={modalTotalPoints} precision={2} value={modalThreshold} onChange={v => v && setModalThreshold(v)} />
                </Form.Item>
              )}
            </Space>
          )}

          <Form.Item
            label="阅卷给分方式"
            extra={
              editingScoringLocked
                ? '本题已产生教师评分，总分/分点模式已锁定不可修改。'
                : modalReviewMode === 'double'
                  ? '尚未产生评分，可自由切换并实时同步阅卷端；双评模式下按总分差值判定是否进入仲裁。'
                  : '尚未产生评分，可自由切换总分或分点模式，保存后将实时同步至已打开的阅卷页面。'
            }
          >
            {editingScoringLocked && (
              <Alert
                type="warning"
                showIcon
                style={{ marginBottom: 8 }}
                message="本题已有评分记录，总分 / 分点给分模式已锁定。"
              />
            )}
            <Radio.Group
              disabled={editingScoringLocked}
              value={scoringPointSource}
              onChange={e => {
                const source = e.target.value as 'off' | 'template' | 'custom'
                setScoringPointSource(source)
                setModalScoringMode(source === 'off' ? 'unified' : 'split')
                if (source === 'template') setModalSplitItems(makeSplitFromScoringPoints(modalMembers))
                if (source === 'custom' && modalSplitItems.length < 2 && !modalSplitItems.some(item => item.scoring_point_id)) {
                  setModalSplitItems(modalMembers.length > 1 ? makeSplitFromQuestions(modalMembers) : makeSplitFromGroupItems(modalMembers))
                }
              }}
              options={[
                { label: '关闭', value: 'off' },
                ...(modalMembers.some(q => q.scoring_points?.length) ? [{ label: '使用题卡设置', value: 'template' }] : []),
                { label: '自定义设置', value: 'custom' },
              ]}
            />
          </Form.Item>

          {scoringPointSource === 'template' && (
            <Alert type="info" style={{ marginBottom: 12 }} message={modalSplitItems.map(item => `${item.label} ${item.max_points} 分`).join(' · ')} />
          )}
          {scoringPointSource === 'custom' && (
            <div style={{ background: '#fafafa', border: '1px solid #f0f0f0', borderRadius: 8, padding: 12, marginBottom: 16 }}>
              <Space wrap style={{ justifyContent: 'space-between', width: '100%', marginBottom: 10 }}>
                <Space wrap size={6}>
                  <Typography.Text strong>给分项配置</Typography.Text>
                  {modalMembers.some(q => !!q.scoring_points?.length) && (
                    <Button size="small" disabled={editingScoringLocked} onClick={() => setModalSplitItems(makeSplitFromScoringPoints(modalMembers))}>按题卡得分点生成</Button>
                  )}
                  {modalMembers.length > 1 && (
                    <Button size="small" disabled={editingScoringLocked} onClick={() => setModalSplitItems(makeSplitFromQuestions(modalMembers))}>按所选题逐题生成</Button>
                  )}
                  {modalMembers.some(q => q.group_items?.length) && (
                    <Button size="small" disabled={editingScoringLocked} onClick={() => setModalSplitItems(makeSplitFromGroupItems(modalMembers))}>按主观题组各空生成</Button>
                  )}
                  <Button
                    size="small"
                    disabled={editingScoringLocked}
                    icon={<PlusOutlined />}
                    onClick={() => setModalSplitItems(prev => [...prev, { id: `part-${Date.now()}`, label: `分项${prev.length + 1}`, max_points: 1, step: 0.5 }])}
                  >
                    添加分项
                  </Button>
                </Space>
                <Tag color={splitSumMismatch ? 'error' : 'success'}>
                  拆分满分合计：{modalSplitSum} / {modalTotalPoints} 分{splitSumMismatch ? '（须与总分一致）' : ' ✓'}
                </Tag>
              </Space>

              <Space direction="vertical" size={8} style={{ width: '100%' }}>
                {modalSplitItems.map((item, idx) => (
                  <Space key={item.id} wrap size={8} align="center" style={{ width: '100%' }}>
                    <Input
                      size="small"
                      disabled={editingScoringLocked}
                      style={{ width: 140 }}
                      placeholder="如 1-2 或 56-60"
                      value={item.label}
                      onChange={e => setModalSplitItems(prev => prev.map((it, i) => i === idx ? { ...it, label: e.target.value } : it))}
                    />
                    <InputNumber
                      size="small"
                      disabled={editingScoringLocked}
                      min={0.01}
                      precision={2}
                      style={{ width: 105 }}
                      addonAfter="分"
                      value={item.max_points}
                      onChange={v => v !== null && setModalSplitItems(prev => prev.map((it, i) => i === idx ? { ...it, max_points: v } : it))}
                    />
                    <InputNumber
                      size="small"
                      disabled={editingScoringLocked}
                      min={0.01}
                      max={10}
                      precision={2}
                      style={{ width: 105 }}
                      addonBefore="步长"
                      value={item.step ?? 0.5}
                      onChange={v => v !== null && setModalSplitItems(prev => prev.map((it, i) => i === idx ? { ...it, step: v } : it))}
                    />
                    {modalMembers.length > 1 && (
                      <Select
                        size="small"
                        disabled={editingScoringLocked}
                        mode="multiple"
                        allowClear
                        placeholder="关联制卡题（选填）"
                        style={{ minWidth: 180 }}
                        value={item.question_ids || []}
                        options={modalMembers.map(q => ({ value: q.id, label: `第 ${questionLabel(q)} 题 (${q.points}分)` }))}
                        onChange={qids => {
                          const bound = qids.map(id => qById.get(id)).filter((q): q is Question => !!q)
                          const boundPts = bound.length ? Math.round(bound.reduce((s, q) => s + Math.round(q.points * 100), 0)) / 100 : item.max_points
                          const boundLabel = bound.length ? formatQuestionRanges(bound.flatMap(questionNumbers), '-') : item.label
                          setModalSplitItems(prev => prev.map((it, i) => i === idx ? { ...it, question_ids: qids.length ? qids : undefined, max_points: boundPts, label: boundLabel } : it))
                        }}
                      />
                    )}
                    {!editingScoringLocked && modalSplitItems.length > (modalSplitItems.some(it => !!it.scoring_point_id) ? 1 : 2) && (
                      <Button
                        size="small"
                        type="text"
                        danger
                        icon={<DeleteOutlined />}
                        onClick={() => setModalSplitItems(prev => prev.filter((_, i) => i !== idx))}
                      />
                    )}
                  </Space>
                ))}
              </Space>
            </div>
          )}

          <Form.Item
            label="任务量分配模式"
            extra={modalAllocationMode === 'free'
              ? '自由模式：阅卷池内所有教师共享本题全部待批答卷，不限定每人份数，先空先领，直至全部批完。'
              : '等量分配：系统按教师人数平均分配固定份数，新增教师时自动从已有教师待批池中每人分担一部分给新教师。'}
          >
            <Radio.Group
              value={modalAllocationMode}
              onChange={e => setModalAllocationMode(e.target.value as 'equal' | 'free')}
              options={[
                { label: '等量分配（按人数均分）', value: 'equal' },
                { label: '自由模式（不限份数，共享任务池）', value: 'free' },
              ]}
            />
          </Form.Item>

          {poolField('user_ids', '阅卷池', graders, true)}
          {modalReviewMode === 'double' && graders.length > 0 && poolField('arbitrator_ids', '仲裁池', arbiters, false)}
        </Form>
      </Modal>

      <RecordPicker<Row>
        open={!!pool && !!editingRow}
        onClose={() => setPool(null)}
        title={pool === 'arbitrator_ids' ? '选择仲裁教师' : '选择阅卷教师'}
        records={users.data}
        value={pool === 'arbitrator_ids' ? arbiters : graders}
        onChange={ids => pool && form.setFieldValue(pool, ids)}
        label={teacherLabel}
        fields={fields}
        defaultFilters={defaultTeacherFilters}
        loading={users.loading || classes.loading || grades.loading}
        columns={teacherColumns}
        importer={{
          templateUrl: '/selection/users/template',
          templateName: '教师选择模板.xlsx',
          upload: async file => {
            const body = new FormData()
            body.append('file', file)
            return (await request<{ ids: string[] }>('/selection/users/match', { method: 'POST', body })).ids
          },
        }}
      />

      {autoOpen && (
        <ReviewAutoAllocation
          templateId={templateId}
          questions={questions}
          unassignedIds={unassigned.map(q => q.id)}
          assignments={cardAssignments.map(a => ({ question_id: a.question_id, user_ids: a.user_ids ?? [], arbitrator_ids: a.arbitrator_ids ?? [] }))}
          teachers={users.data}
          fields={fields}
          defaultFilters={defaultTeacherFilters}
          teacherColumns={teacherColumns}
          teacherLabel={teacherLabel}
          frozen={frozen}
          defaultAllocationMode={defaultAllocationMode}
          loading={users.loading || assignments.loading || templates.loading}
          onClose={() => setAutoOpen(false)}
          onApplied={() => Promise.all([reloadAllocation(), users.reload()])}
        />
      )}
    </>
  )
}
