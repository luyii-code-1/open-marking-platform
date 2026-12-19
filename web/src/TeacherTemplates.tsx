import { bjtDateTime } from './beijingTime'
import {
  isTemplateAdopted,
  statusMeta,
  teacherTemplateReviewPrompt,
  templateExamId,
  templateExamName,
  type TeacherTemplateRow,
} from './teacherTemplate'
import { AnswerStatusTag, answerStatusMeta } from './AnswerKeyPanel'
import { TeacherTemplateWorkbench } from './TeacherTemplateWorkbench'
import { TeacherCollaborators } from './TeacherCollaborators'
import { TeacherTemplateMetaModal } from './TeacherTemplateMetaModal'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert,
  App,
  Badge,
  Card,
  Collapse,
  Empty,
  Form,
  Input,
  Modal,
  Radio,
  Segmented,
  Select,
  Space,
  Steps,
  Tag,
  Tooltip,
  Typography,
} from 'antd'
import { EditOutlined, FileTextOutlined, PlusOutlined, ReloadOutlined, ScanOutlined } from '@ant-design/icons'
import { Button } from './Button'
import { ListActionButton, ListActionGroup } from './ListActions'
import { Table } from './DataTable'
import { ErrorNotice } from './EntityTable'
import { GradeTag, SubjectTag, classTagColor, gradeColor, subjectColor } from './SchoolTags'
import { GRADE_PRESETS, MultiTagPicker, SUBJECT_PRESETS, TagPicker } from './TagPicker'
import { AdoptTargetFields, buildAdoptPayload, createInitialAdoptTarget, type AdoptTargetValue } from './AdoptTargetFields'
import { compatibleSourceOptions } from './TemplateCreationField'
import { ApiError, announceChanges, request, send, useResource, type ExternalMode, type Row, type Template } from './api'
import { examPath, matchesProjectArchive, projectArchiveFilters, type ProjectArchiveFilter } from './examNavigation'

const { Text } = Typography
const isShared = (row: TeacherTemplateRow) => !!row.collaborator_ids?.length
const authors = (row: TeacherTemplateRow) => row.author_names.join('、')

type CardForm = {
  name?: string
  description?: string
  collaborative?: boolean
  collaborator_ids?: string[]
  subject_name?: string
  grade_name?: string
  tags?: string[]
  target_project_id?: string
}

type TemplateOptions = {
  projects: { id: string; name: string; exam_status?: string; status?: string }[]
  grades: { id: string; name: string; color?: string }[]
  subjects: { id: string; name: string; color?: string }[]
  custom_tags?: string[]
  tag_colors: Record<string, string>
}

const collaborators = (values: CardForm) => (values.collaborative ? values.collaborator_ids : [])

export function TeacherTemplates({
  management,
  initialTemplateId,
  onNavigate,
}: {
  management: boolean
  initialTemplateId?: string
  onNavigate: (hash: string) => void
}) {
  const list = useResource<TeacherTemplateRow[]>('/teacher-templates?include_archived=true', [])
  const templateOptions = useResource<TemplateOptions>(
    '/teacher-templates/options',
    { projects: [], grades: [], subjects: [], tag_colors: {} },
  )
  const subjectTags = useResource<Row[]>('/subject-tags', [])
  const projects = useResource<Row[]>(management ? '/projects' : null, [])
  const subjects = useResource<Row[]>(management ? '/subjects' : null, [])
  const groups = useResource<Row[]>(management ? '/groups' : null, [])
  const grades = useResource<Row[]>(management ? '/grades' : null, [])

  const tagColors = templateOptions.data.tag_colors || {}

  const subjectOptions = useMemo(() => {
    const names = [
      ...new Set([
        ...templateOptions.data.subjects.map(s => s.name),
        ...subjectTags.data.map(t => String(t.name || '').trim()),
        ...SUBJECT_PRESETS,
      ].filter(Boolean)),
    ]
    return names.map(name => ({
      label: name,
      value: name,
      color: subjectColor(name, tagColors),
    }))
  }, [templateOptions.data.subjects, subjectTags.data, tagColors])

  const gradeOptions = useMemo(() => {
    const activeNames = templateOptions.data.grades.map(g => g.name).filter(Boolean)
    const names = [...new Set(activeNames.length ? activeNames : GRADE_PRESETS)]
    return names.map(name => ({
      label: name,
      value: name,
      color: gradeColor(name, tagColors),
    }))
  }, [templateOptions.data.grades, tagColors])

  const examOptions = useMemo(
    () =>
      templateOptions.data.projects.map(p => ({
        value: p.id,
        label: p.exam_status === 'completed' ? `${p.name}（已结束）` : p.name,
      })),
    [templateOptions.data.projects],
  )

  const customTagOptions = useMemo(() => {
    const names = [
      ...new Set([
        ...(templateOptions.data.custom_tags || []),
        ...list.data.flatMap(r => (Array.isArray(r.tags) ? r.tags : [])),
      ].filter(Boolean)),
    ].sort((a, b) => a.localeCompare(b, 'zh-CN'))
    return names.map(name => ({
      label: name,
      value: name,
      color: classTagColor(name, tagColors),
    }))
  }, [templateOptions.data.custom_tags, list.data, tagColors])

  const [projectFilter, setProjectFilter] = useState<ProjectArchiveFilter>('current')
  const [statusFilter, setStatusFilter] = useState<string>('all')
  const [adoptionFilter, setAdoptionFilter] = useState<'all' | 'adopted' | 'unadopted'>('all')
  const [examFilter, setExamFilter] = useState<string>('all')
  const [subjectFilter, setSubjectFilter] = useState<string>('all')
  const [gradeFilter, setGradeFilter] = useState<string>('all')
  const [tagFilter, setTagFilter] = useState<string>('all')
  const [viewGroupMode, setViewGroupMode] = useState<'exam' | 'status' | 'subject' | 'list'>('exam')
  const [searchText, setSearchText] = useState('')
  const [editingRow, setEditingRow] = useState<TeacherTemplateRow | null>(null)
  const [openError, setOpenError] = useState('')
  const [openAttempt, setOpenAttempt] = useState(0)
  const [createOpen, setCreateOpen] = useState(false)
  const [createStep, setCreateStep] = useState(0)
  const [createMode, setCreateMode] = useState<'native' | 'compatible' | 'paper'>('native')
  const [createCompatibleMode, setCreateCompatibleMode] = useState<ExternalMode>('blank')
  const [createForm] = Form.useForm()
  const [assignOpen, setAssignOpen] = useState(false)
  const [assignForm] = Form.useForm()
  const [adoptTarget, setAdoptTarget] = useState<TeacherTemplateRow | null>(null)
  const [adoptSpec, setAdoptSpec] = useState<AdoptTargetValue>(() => createInitialAdoptTarget([]))
  const [adoptName, setAdoptName] = useState('')
  const [adoptPublish, setAdoptPublish] = useState(false)
  const [metaTarget, setMetaTarget] = useState<TeacherTemplateRow | null>(null)
  const [rejectTarget, setRejectTarget] = useState<TeacherTemplateRow | null>(null)
  const [rejectReason, setRejectReason] = useState('')
  const [actionBusy, setActionBusy] = useState(false)
  const [busyCardId, setBusyCardId] = useState('')
  const [reviewOpen, setReviewOpen] = useState(false)
  const [locking, setLocking] = useState(false)
  const reviewRequest = useRef<AbortController | null>(null)
  const { message, modal } = App.useApp()

  const openCard = (row: TeacherTemplateRow) => onNavigate(`#/teacher-templates/${encodeURIComponent(row.id)}`)
  function backToList() {
    onNavigate('#/teacher-templates')
    void list.reload()
    void templateOptions.reload()
  }

  // Only confirmed review starts a lock. Live list refreshes update the editor's version.
  useEffect(() => {
    setEditingRow(null)
    setAdoptTarget(null)
    setRejectTarget(null)
    setReviewOpen(false)
    setLocking(false)
    setOpenError('')
    const controller = new AbortController()
    reviewRequest.current = controller
    const { signal } = controller
    if (initialTemplateId) {
      void request<TeacherTemplateRow>(`/teacher-templates/${encodeURIComponent(initialTemplateId)}`, { signal })
        .then(row => {
          if (row?.id !== initialTemplateId) throw new Error('未找到指定题卡')
          if (signal.aborted || management || !isShared(row)) return row
          return request<TeacherTemplateRow>(`/teacher-templates/${row.id}/view`, {
            method: 'POST',
            body: JSON.stringify({ expected_version: row.version }),
            signal,
          })
        })
        .then(row => {
          if (signal.aborted) return
          setEditingRow(row)
          if (management && row.status === 'submitted') setReviewOpen(true)
        })
        .catch(error => {
          if (!signal.aborted) setOpenError(error.message)
        })
    }
    return () => controller.abort()
  }, [initialTemplateId, management, openAttempt])

  function updateEditor(next: TeacherTemplateRow) {
    setEditingRow(previous => (previous?.id === next.id && next.version > previous.version ? next : previous))
  }
  useEffect(() => {
    const live = list.data.find(item => item.id === initialTemplateId)
    if (live && editingRow && live.version > editingRow.version) updateEditor(live)
  }, [initialTemplateId, list.data, editingRow])

  async function confirmReview() {
    if (!editingRow || editingRow.status !== 'submitted' || locking) return
    const signal = reviewRequest.current?.signal
    setLocking(true)
    try {
      const reviewed = await request<TeacherTemplateRow>(`/teacher-templates/${editingRow.id}/view`, {
        method: 'POST',
        body: JSON.stringify({ expected_version: editingRow.version, confirm_lock: true }),
        signal,
      })
      if (signal?.aborted) return
      updateEditor(reviewed)
      setReviewOpen(false)
      void list.reload()
    } catch (error) {
      if (signal?.aborted) return
      message.error((error as Error).message)
      void list.reload()
    } finally {
      if (!signal?.aborted) setLocking(false)
    }
  }

  async function createItem() {
    const values = createForm.getFieldsValue(true) as CardForm
    setActionBusy(true)
    try {
      const created = await send<TeacherTemplateRow>('/teacher-templates', {
        name: values.name,
        subject_name: values.subject_name,
        grade_name: values.grade_name,
        tags: Array.isArray(values.tags) ? values.tags : [],
        target_project_id: values.target_project_id || null,
        description: values.description,
        collaborator_ids: collaborators(values),
        creation_mode: createMode,
        compatible_mode: createMode === 'compatible' ? createCompatibleMode : undefined,
      })
      setCreateOpen(false)
      setCreateStep(0)
      createForm.resetFields()
      void list.reload()
      openCard(created)
      message.success(isShared(created) ? '协作题卡已添加到各位教师的制卡中心' : '题卡草稿已创建')
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setActionBusy(false)
    }
  }

  async function createTaskCard(values: CardForm & { group_id: string; teacher_id: string }) {
    setActionBusy(true)
    try {
      const created = await send<TeacherTemplateRow>('/teacher-templates/assign', {
        group_id: values.group_id,
        teacher_id: values.teacher_id,
        collaborator_ids: collaborators(values),
        name: values.name?.trim() || undefined,
        description: values.description?.trim() || '',
      })
      setAssignOpen(false)
      assignForm.resetFields()
      await list.reload()
      message.success(`已向 ${authors(created)} 分配制卡任务`)
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setActionBusy(false)
    }
  }

  function openAdopt(row: TeacherTemplateRow) {
    if (!row.can_adopt) return
    setAdoptTarget(row)
    setAdoptSpec(
      createInitialAdoptTarget(projects.data, {
        targetGroupId: row.target_group_id || undefined,
        subjectName: row.subject_name || '',
        projectId: templateExamId(row) || undefined,
        gradeName: row.grade_name || '',
      }),
    )
    setAdoptName(row.name || '')
    setAdoptPublish(false)
    void projects.reload()
    void subjects.reload()
    void groups.reload()
    void grades.reload()
    void subjectTags.reload()
  }

  function openReject(row: TeacherTemplateRow) {
    setRejectTarget(row)
    setRejectReason('')
  }

  async function confirmAdopt() {
    if (!adoptTarget) return
    const built = buildAdoptPayload(adoptSpec)
    if (built.error || !built.payload) {
      message.warning(built.error || '请完善采用目标信息')
      return
    }
    setActionBusy(true)
    try {
      const res = await send<{
        template: Template
        teacher_template: TeacherTemplateRow
        group?: Row
        subject?: Row
        project?: Row
        published?: boolean
      }>(`/teacher-templates/${adoptTarget.id}/adopt`, {
        expected_version: adoptTarget.version,
        ...built.payload,
        ...(adoptName.trim() ? { name: adoptName.trim() } : {}),
        publish: adoptPublish,
      })
      setAdoptTarget(null)
      await Promise.all([list.reload(), templateOptions.reload(), projects.reload(), subjects.reload(), groups.reload(), grades.reload()])
      announceChanges(['/projects', '/subjects', '/groups', '/grades', '/templates', '/teacher-templates'])
      updateEditor(res.teacher_template)
      const targetGroup = res.group || groups.data.find(g => g.id === res.template.group_id)
      const targetSubject = res.subject || subjects.data.find(s => s.id === targetGroup?.subject_id)
      const targetProjectId = res.project?.id || targetSubject?.project_id
      modal.success({
        title: res.published ? '已采用并发布题卡' : '已采用并绑定到考试项目',
        content: res.published
          ? `已将「${res.template.name}」绑定到${res.project?.name ? `「${res.project.name}」` : '目标考试项目'}并正式发布，现在即可开始扫描；如有未设答案的客观题，可前往「设答案」页签补设。`
          : `已将「${res.template.name}」生成为题卡草稿并绑定到${res.project?.name ? `「${res.project.name}」` : '目标考试项目'}，可在制版工作台中继续微调或审查发布。`,
        okText: targetProjectId && targetSubject ? '前往制版工作台' : '完成',
        onOk: () => {
          if (targetProjectId && targetSubject) {
            onNavigate(
              examPath({
                projectId: targetProjectId,
                subjectId: targetSubject.id,
                gradeId: targetGroup?.grade_id,
                groupId: res.template.group_id,
                section: 'template',
              }),
            )
          }
        },
      })
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setAdoptTarget(null)
        void list.reload()
      }
      message.error((e as Error).message)
    } finally {
      setActionBusy(false)
    }
  }

  async function submitForReview(row: TeacherTemplateRow) {
    if (busyCardId) return
    setBusyCardId(row.id)
    try {
      await send<TeacherTemplateRow>(`/teacher-templates/${row.id}/submit`, { expected_version: row.version })
      await list.reload()
      message.success('已推送给管理员审核')
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) void list.reload()
      message.error((e as Error).message)
    } finally {
      setBusyCardId('')
    }
  }

  async function approveRow(row: TeacherTemplateRow) {
    if (busyCardId) return
    setBusyCardId(row.id)
    try {
      const updated = await send<TeacherTemplateRow>(`/teacher-templates/${row.id}/approve`, { expected_version: row.version })
      await list.reload()
      updateEditor(updated)
      message.success('已审核通过（题卡已标记为可用）')
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) void list.reload()
      message.error((e as Error).message)
    } finally {
      setBusyCardId('')
    }
  }

  async function duplicateRow(row: TeacherTemplateRow) {
    if (busyCardId) return
    setBusyCardId(row.id)
    try {
      const copy = await send<TeacherTemplateRow>(`/teacher-templates/${row.id}/duplicate`, {})
      await list.reload()
      openCard(copy)
      message.success('已复制为个人草稿副本，可自由编辑')
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusyCardId('')
    }
  }

  async function confirmReject() {
    if (!rejectTarget) return
    setActionBusy(true)
    try {
      const updated = await send<TeacherTemplateRow>(`/teacher-templates/${rejectTarget.id}/reject`, {
        expected_version: rejectTarget.version,
        reason: rejectReason.trim(),
      })
      setRejectTarget(null)
      setRejectReason('')
      await list.reload()
      updateEditor(updated)
      message.success('已退回给制作教师修改')
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setRejectTarget(null)
        void list.reload()
      }
      message.error((e as Error).message)
    } finally {
      setActionBusy(false)
    }
  }

  async function deleteRow(row: TeacherTemplateRow) {
    setActionBusy(true)
    try {
      await request(`/teacher-templates/${row.id}?expected_version=${row.version}`, { method: 'DELETE' })
      await list.reload()
      message.success('已删除')
    } catch (e) {
      if (e instanceof ApiError && [403, 404, 409].includes(e.status)) void list.reload()
      message.error((e as Error).message)
    } finally {
      setActionBusy(false)
    }
  }

  const adoptModal = (
    <Modal
      title={adoptTarget ? `采用「${adoptTarget.name}」到考试项目` : '采用到考试项目'}
      open={!!adoptTarget}
      onCancel={() => !actionBusy && setAdoptTarget(null)}
      onOk={() => void confirmAdopt()}
      confirmLoading={actionBusy}
      okText={adoptPublish ? '确认采用并发布' : '确认采用并生成草稿'}
      width={620}
    >
      <Space direction="vertical" size={14} style={{ width: '100%' }}>
        <Alert
          type="info"
          showIcon
          message="将为目标考试项目创建独立题卡并建立关联，完整保留题型、区域、底图、插图及已设答案；可选择保存为草稿或立即发布。"
        />
        <AdoptTargetFields
          value={adoptSpec}
          onChange={setAdoptSpec}
          projects={projects.data}
          subjects={subjects.data}
          groups={groups.data}
          grades={grades.data}
          subjectTags={subjectTags.data}
          disabled={actionBusy}
        />
        <div>
          <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 6 }}>生成后的题卡标题</div>
          <Input
            maxLength={100}
            disabled={actionBusy}
            value={adoptName}
            onChange={e => setAdoptName(e.target.value)}
            placeholder={adoptTarget?.name || '留空沿用教师题卡标题'}
          />
        </div>
        <div>
          <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 6 }}>采用后是否发布题卡</div>
          <Radio.Group
            disabled={actionBusy}
            value={adoptPublish}
            onChange={e => setAdoptPublish(!!e.target.value)}
            options={[
              { label: '仅保存为草稿（稍后在制版工作台发布）', value: false },
              { label: '采用并立即发布题卡（发布后即可开始扫描）', value: true },
            ]}
          />
        </div>
      </Space>
    </Modal>
  )

  const rejectModal = (
    <Modal
      title={rejectTarget ? `退回「${rejectTarget.name}」给 ${authors(rejectTarget)}` : '退回修改'}
      open={!!rejectTarget}
      onCancel={() => !actionBusy && setRejectTarget(null)}
      onOk={() => void confirmReject()}
      confirmLoading={actionBusy}
      okText="确认退回"
    >
      <Form layout="vertical">
        <Form.Item label="退回原因或修改建议（选填）">
          <Input.TextArea
            rows={3}
            maxLength={500}
            value={rejectReason}
            onChange={e => setRejectReason(e.target.value)}
            placeholder="例如：请核对第 12 题分值或补齐客观题答案"
          />
        </Form.Item>
      </Form>
    </Modal>
  )

  const metaModal = (
    <TeacherTemplateMetaModal
      row={metaTarget}
      onClose={() => setMetaTarget(null)}
      onSaved={updated => {
        updateEditor(updated)
        void list.reload()
        void templateOptions.reload()
      }}
      onConflict={() => {
        setMetaTarget(null)
        void list.reload()
      }}
      subjectOptions={subjectOptions}
      gradeOptions={gradeOptions}
      examOptions={examOptions}
      customTagOptions={customTagOptions}
      tagColors={tagColors}
    />
  )

  if (initialTemplateId) {
    if (editingRow?.id !== initialTemplateId) {
      return (
        <Card loading={!openError}>
          <ErrorNotice error={openError} retry={() => setOpenAttempt(attempt => attempt + 1)} />
          <Button onClick={backToList}>返回列表</Button>
        </Card>
      )
    }
    return (
      <>
        <TeacherTemplateWorkbench
          key={editingRow.id}
          row={editingRow}
          management={management}
          subjectOptions={subjectOptions}
          gradeOptions={gradeOptions}
          examOptions={examOptions}
          customTagOptions={customTagOptions}
          tagColors={tagColors}
          onBack={backToList}
          onUpdated={updateEditor}
          onOpen={openCard}
          onEditMeta={setMetaTarget}
          onReview={() => setReviewOpen(true)}
          onAdopt={openAdopt}
          onReject={openReject}
        />
        <Modal
          title={teacherTemplateReviewPrompt.title}
          open={reviewOpen && editingRow.status === 'submitted'}
          onCancel={() => !locking && backToList()}
          onOk={() => void confirmReview()}
          okText={teacherTemplateReviewPrompt.okText}
          cancelText={teacherTemplateReviewPrompt.cancelText}
          confirmLoading={locking}
          cancelButtonProps={{ disabled: locking }}
          closable={!locking}
          maskClosable={!locking}
        >
          {teacherTemplateReviewPrompt.content}
        </Modal>
        {adoptModal}
        {rejectModal}
        {metaModal}
      </>
    )
  }

  const visible = list.data.filter(row => row.status !== 'superseded' && matchesProjectArchive(projectFilter, !!row.project_archived))
  const subjectsInList = [...new Set(visible.map(r => r.subject_name).filter((s): s is string => !!s))]
  const gradesInList = [...new Set(visible.map(r => r.grade_name).filter((g): g is string => !!g))]
  const tagsInList = [...new Set(visible.flatMap(r => r.tags || []).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN'))

  const examsInFilter = (() => {
    const map = new Map<string, string>()
    for (const r of visible) {
      const eid = templateExamId(r)
      const ename = templateExamName(r)
      if (eid && ename && !map.has(eid)) map.set(eid, ename)
    }
    for (const p of templateOptions.data.projects) {
      if (p.id && p.name && !map.has(p.id)) map.set(p.id, p.name)
    }
    return [...map.entries()].map(([id, name]) => ({ value: id, label: name }))
  })()

  const query = searchText.trim().toLowerCase()
  const rows = visible.filter(r => {
    const adopted = isTemplateAdopted(r)
    const eid = templateExamId(r)
    const ename = templateExamName(r)
    if (statusFilter !== 'all' && r.status !== statusFilter) return false
    if (adoptionFilter === 'adopted' && !adopted) return false
    if (adoptionFilter === 'unadopted' && adopted) return false
    if (examFilter === '__unassigned__' && eid) return false
    if (examFilter !== 'all' && examFilter !== '__unassigned__' && eid !== examFilter) return false
    if (subjectFilter !== 'all' && r.subject_name !== subjectFilter) return false
    if (gradeFilter !== 'all' && r.grade_name !== gradeFilter) return false
    if (tagFilter !== 'all' && !(r.tags || []).includes(tagFilter)) return false
    if (query) {
      const hit = [
        r.name,
        r.subject_name,
        r.grade_name,
        ename,
        r.description,
        authors(r),
        r.owner_name,
        r.owner_username,
        ...(r.tags || []),
      ]
        .filter(Boolean)
        .some(v => String(v).toLowerCase().includes(query))
      if (!hit) return false
    }
    return true
  })

  const hasActiveFilters =
    !!query ||
    projectFilter !== 'current' ||
    statusFilter !== 'all' ||
    adoptionFilter !== 'all' ||
    examFilter !== 'all' ||
    subjectFilter !== 'all' ||
    gradeFilter !== 'all' ||
    tagFilter !== 'all'

  const resetFilters = () => {
    setSearchText('')
    setProjectFilter('current')
    setStatusFilter('all')
    setAdoptionFilter('all')
    setExamFilter('all')
    setSubjectFilter('all')
    setGradeFilter('all')
    setTagFilter('all')
  }

  const countByStatus = (status: string) => visible.filter(r => r.status === status).length
  const statusOptionLabel = (label: string, status: string) => {
    const count = countByStatus(status)
    return `${label} (${count})`
  }
  const adoptedCount = visible.filter(r => isTemplateAdopted(r)).length
  const unadoptedCount = visible.length - adoptedCount

  const formatCompactTime = (ts?: number) => ts ? bjtDateTime(ts, { second: undefined }) : '—'

  const columns = [
    {
      title: '题卡标题',
      dataIndex: 'name',
      render: (v: string, row: TeacherTemplateRow) => (
        <div className="tpl-cell-stack">
          <div className="tpl-title-row">
            <Button type="link" className="table-name-link" onClick={() => openCard(row)}>
              {v}
            </Button>
            {isShared(row) && <Tag color="blue" style={{ marginInlineEnd: 0 }}>协作</Tag>}
            {row.definition?.external_sheet && <Tag style={{ marginInlineEnd: 0 }}>外部兼容</Tag>}
            {!row.definition?.external_sheet && row.creation_mode === 'paper' && <Tag color="purple" style={{ marginInlineEnd: 0 }}>原卷制作</Tag>}
            {row.source_id && <Tag style={{ marginInlineEnd: 0 }}>修订版</Tag>}
            {row.copied_from_id && <Tag color="cyan" style={{ marginInlineEnd: 0 }}>副本</Tag>}
            {(row.tags || []).map(tag => (
              <Tag key={tag} color={classTagColor(tag, tagColors)} style={{ marginInlineEnd: 0 }}>
                {tag}
              </Tag>
            ))}
          </div>
          {!management && isShared(row) && (
            <Text type="secondary" style={{ fontSize: 12 }}>协作成员：{authors(row)}</Text>
          )}
          {row.description && (
            <Tooltip title={row.description}>
              <Text type="secondary" className="tpl-desc-text">{row.description}</Text>
            </Tooltip>
          )}
        </div>
      ),
    },
    {
      title: '关联考试',
      render: (_: unknown, row: TeacherTemplateRow) => {
        const examName = templateExamName(row)
        const adopted = isTemplateAdopted(row)
        if (!examName) return <Text type="secondary">未关联</Text>
        const canOpenExam =
          management && adopted && row.adopted_project_id && row.adopted_subject_id && row.adopted_group_id
        return (
          <Tooltip
            title={
              adopted
                ? canOpenExam
                  ? '已采用并绑定到该考试项目，点击进入制版工作台'
                  : '已采用并绑定到该考试项目'
                : '制卡预关联考试项目（尚未采用绑定）'
            }
          >
            <Tag
              color={adopted ? 'blue' : 'cyan'}
              style={{ marginInlineEnd: 0, ...(canOpenExam ? { cursor: 'pointer' } : {}) }}
              onClick={
                canOpenExam
                  ? () =>
                      onNavigate(
                        examPath({
                          projectId: row.adopted_project_id!,
                          subjectId: row.adopted_subject_id!,
                          gradeId: row.adopted_grade_id || undefined,
                          groupId: row.adopted_group_id!,
                          section: 'template',
                        }),
                      )
                  : undefined
              }
            >
              {examName}
            </Tag>
          </Tooltip>
        )
      },
    },
    {
      title: '学科',
      dataIndex: 'subject_name',
      render: (v: string) => <SubjectTag name={v} colorMap={tagColors} empty={<Text type="secondary">—</Text>} />,
    },
    {
      title: '年级',
      dataIndex: 'grade_name',
      render: (v: string) => <GradeTag name={v} colorMap={tagColors} empty={<Text type="secondary">—</Text>} />,
    },
    ...(management
      ? [
          {
            title: '制作教师',
            dataIndex: 'owner_name',
            render: (v: string, row: TeacherTemplateRow) => {
              const display = authors(row) || v || '—'
              const showUsername = !isShared(row) && row.owner_username && row.owner_username !== display
              return (
                <Space size={4}>
                  <span>{display}</span>
                  {showUsername && <Text type="secondary">({row.owner_username})</Text>}
                </Space>
              )
            },
          },
        ]
      : []),
    {
      title: '状态',
      dataIndex: 'status',
      render: (v: string, row: TeacherTemplateRow) => {
        const meta = statusMeta[v] || { label: v, color: 'default' }
        const adopted = isTemplateAdopted(row)
        return (
          <div className="tpl-cell-stack">
            <Space size={4} wrap>
              <Tag color={meta.color} style={{ marginInlineEnd: 0 }}>{meta.label}</Tag>
              {(v === 'approved' || adopted) && (
                <Tag color={adopted ? 'blue' : 'gold'} style={{ marginInlineEnd: 0 }}>
                  {adopted ? '已采用' : '待采用'}
                </Tag>
              )}
            </Space>
            {isShared(row) && (v === 'draft' || v === 'rejected') && (
              <Text type="secondary" style={{ fontSize: 12 }}>
                已确认 {row.confirmed_ids.length}/{row.author_names.length} 人
              </Text>
            )}
            {v === 'rejected' && row.review_note && (
              <Tooltip title={row.review_note}>
                <Text type="danger" className="tpl-desc-text" style={{ maxWidth: 180 }}>
                  {row.review_note}
                </Text>
              </Tooltip>
            )}
          </div>
        )
      },
    },
    {
      title: '设答案状态',
      render: (_: unknown, row: TeacherTemplateRow) => {
        const def = row.definition
        if (!def || def.statistics_mode || def.statistics_sheet) {
          return <Text type="secondary">—</Text>
        }
        const ans = answerStatusMeta(def)
        if (!ans.hasObjective) {
          return <Text type="secondary">无客观题</Text>
        }
        return <AnswerStatusTag template={def} compact />
      },
    },
    {
      title: '题数 / 总分',
      render: (_: unknown, row: TeacherTemplateRow) => {
        const count = row.question_count ?? row.definition?.questions?.length ?? 0
        const points = row.total_points ?? 0
        const text = `${count} 题 · ${points} 分`
        return count === 0 ? <Text type="secondary" className="tpl-metric">{text}</Text> : <span className="tpl-metric">{text}</span>
      },
    },
    {
      title: '更新时间',
      dataIndex: 'updated_at',
      render: (v: number) => (
        <Tooltip title={v ? bjtDateTime(v * 1000, {}, 'milliseconds') : ''}>
          <Text type="secondary" className="tpl-time">{formatCompactTime(v)}</Text>
        </Tooltip>
      ),
    },
    {
      title: '操作',
      className: 'row-actions',
      render: (_: unknown, row: TeacherTemplateRow) => {
        const canTeacherSubmit = !management && row.can_edit && !isShared(row) && (row.status === 'draft' || row.status === 'rejected')
        const reviewing = row.status === 'reviewing'
        const adopted = isTemplateAdopted(row)
        const rowBusy = busyCardId === row.id
        return (
          <ListActionGroup>
            <ListActionButton type={management && reviewing ? 'primary' : 'default'} onClick={() => openCard(row)}>
              {management && reviewing ? '审核' : row.can_edit ? '编辑' : '查看'}
            </ListActionButton>
            {canTeacherSubmit && (
              <ListActionButton loading={rowBusy} disabled={!!busyCardId} onClick={() => void submitForReview(row)}>
                推送审核
              </ListActionButton>
            )}
            {management && reviewing && row.can_approve && (
              <ListActionButton loading={rowBusy} disabled={!!busyCardId} onClick={() => void approveRow(row)}>
                审核通过
              </ListActionButton>
            )}
            {management && !row.can_edit && row.can_duplicate && (
              <ListActionButton loading={rowBusy} disabled={!!busyCardId} onClick={() => void duplicateRow(row)}>
                复制副本
              </ListActionButton>
            )}
            {management && (row.can_edit_meta ?? true) && (
              <ListActionButton onClick={() => setMetaTarget(row)}>
                编辑属性
              </ListActionButton>
            )}
            {management && row.can_adopt && (
              <ListActionButton onClick={() => openAdopt(row)}>
                {adopted ? '再次采用' : '采用到考试'}
              </ListActionButton>
            )}
            {management && reviewing && <ListActionButton onClick={() => openReject(row)}>退回</ListActionButton>}
            {row.can_delete && (
              <ListActionButton
                danger
                onClick={() =>
                  modal.confirm({
                    title: `删除题卡「${row.name}」？`,
                    content: isShared(row) ? '删除后，所有协作教师的制卡中心都会移除这张题卡。' : undefined,
                    okText: '确认删除',
                    okButtonProps: { danger: true },
                    onOk: () => deleteRow(row),
                  })
                }
              >
                删除
              </ListActionButton>
            )}
            {!management && isShared(row) && !row.can_delete && row.status === 'draft' && (
              <Text type="secondary">删除请联系管理员</Text>
            )}
          </ListActionGroup>
        )
      },
    },
  ]

  const examCategories = (() => {
    const map = new Map<string, { key: string; name: string; assigned: boolean; items: TeacherTemplateRow[]; latest: number }>()
    for (const r of rows) {
      const eid = templateExamId(r)
      const ename = templateExamName(r)
      const key = eid || '__unassigned__'
      const ts = r.updated_at || r.created_at || 0
      const entry = map.get(key)
      if (entry) {
        entry.items.push(r)
        if (ts > entry.latest) entry.latest = ts
      } else {
        map.set(key, {
          key,
          name: ename || '未关联考试',
          assigned: !!eid,
          items: [r],
          latest: ts,
        })
      }
    }
    return [...map.values()].sort((a, b) => {
      if (a.assigned !== b.assigned) return a.assigned ? -1 : 1
      return b.latest - a.latest
    })
  })()

  const statusBuckets = [
    { key: 'submitted', label: '待审核', color: 'processing', items: rows.filter(r => r.status === 'submitted') },
    { key: 'reviewing', label: '审核中', color: 'orange', items: rows.filter(r => r.status === 'reviewing') },
    {
      key: 'approved_unadopted',
      label: '已审核 · 待采用',
      color: 'gold',
      items: rows.filter(r => r.status === 'approved' && !isTemplateAdopted(r)),
    },
    { key: 'rejected', label: '已退回', color: 'error', items: rows.filter(r => r.status === 'rejected') },
    { key: 'draft', label: '草稿', color: 'default', items: rows.filter(r => r.status === 'draft') },
    {
      key: 'approved_adopted',
      label: '已审核 · 已采用',
      color: 'blue',
      items: rows.filter(r => r.status === 'approved' && isTemplateAdopted(r)),
    },
  ].filter(b => b.items.length > 0)

  const subjectCategories = (() => {
    const map = new Map<string, TeacherTemplateRow[]>()
    for (const r of rows) {
      const key = (r.subject_name || '').trim() || '未分类学科'
      const arr = map.get(key) || []
      arr.push(r)
      map.set(key, arr)
    }
    return [...map.entries()]
      .sort(([a], [b]) => (a === '未分类学科' ? 1 : b === '未分类学科' ? -1 : a.localeCompare(b, 'zh-CN')))
      .map(([subject, items]) => ({ key: subject, subject, items }))
  })()

  const emptyNode = (
    <Empty
      description={
        hasActiveFilters
          ? '没有符合筛选条件的题卡，可尝试调整或重置筛选条件。'
          : management
            ? '暂无题卡，可创建任务题卡或新建题卡。'
            : '点击「新建题卡」独立制卡或邀请其他教师协作。'
      }
    />
  )

  return (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      <ErrorNotice error={list.error} retry={list.reload} />
      <Card size="small" className="tpl-toolbar-card">
        <div className="tpl-toolbar-stack">
          <div className="tpl-toolbar-row">
            <Segmented<'exam' | 'status' | 'subject' | 'list'>
              value={viewGroupMode}
              onChange={setViewGroupMode}
              options={[
                { label: '按考试分类', value: 'exam' },
                { label: '按状态分类', value: 'status' },
                { label: '按学科分类', value: 'subject' },
                { label: '平铺列表', value: 'list' },
              ]}
            />
            <Space wrap size={8}>
              <Button icon={<ReloadOutlined />} loading={list.loading} onClick={() => { void list.reload(); void templateOptions.reload() }}>
                刷新
              </Button>
              {management && (
                <Button
                  type="primary"
                  icon={<PlusOutlined />}
                  onClick={() => {
                    assignForm.resetFields()
                    setAssignOpen(true)
                    void projects.reload()
                    void subjects.reload()
                    void groups.reload()
                  }}
                >
                  创建任务题卡
                </Button>
              )}
              <Button
                type={management ? 'default' : 'primary'}
                icon={<PlusOutlined />}
                onClick={() => {
                  createForm.resetFields()
                  setCreateStep(0)
                  setCreateMode('native')
                  setCreateCompatibleMode('blank')
                  setCreateOpen(true)
                  void templateOptions.reload()
                }}
              >
                新建题卡
              </Button>
            </Space>
          </div>
          <div className="tpl-filter-row">
            <Segmented<ProjectArchiveFilter>
              aria-label="按项目状态筛选"
              value={projectFilter}
              options={projectArchiveFilters}
              onChange={value => {
                setProjectFilter(value)
                setExamFilter('all')
              }}
            />
            <Input.Search
              allowClear
              placeholder="搜索标题 / 考试 / 学科 / 年级 / 教师"
              value={searchText}
              onChange={e => setSearchText(e.target.value)}
              style={{ width: 230 }}
            />
            <Select
              aria-label="按审核状态筛选"
              value={statusFilter}
              onChange={setStatusFilter}
              style={{ minWidth: 138 }}
              options={[
                { label: `全部状态 (${visible.length})`, value: 'all' },
                { label: statusOptionLabel('草稿', 'draft'), value: 'draft' },
                { label: statusOptionLabel('待审核', 'submitted'), value: 'submitted' },
                { label: statusOptionLabel('审核中', 'reviewing'), value: 'reviewing' },
                { label: statusOptionLabel('已审核', 'approved'), value: 'approved' },
                { label: statusOptionLabel('已退回', 'rejected'), value: 'rejected' },
              ]}
            />
            <Select<'all' | 'adopted' | 'unadopted'>
              aria-label="按采用状态筛选"
              value={adoptionFilter}
              onChange={setAdoptionFilter}
              style={{ minWidth: 132 }}
              options={[
                { label: '全部采用状态', value: 'all' },
                { label: `已采用 (${adoptedCount})`, value: 'adopted' },
                { label: `未采用 (${unadoptedCount})`, value: 'unadopted' },
              ]}
            />
            <Select
              showSearch
              optionFilterProp="label"
              aria-label="按关联考试筛选"
              value={examFilter}
              onChange={setExamFilter}
              style={{ minWidth: 165, maxWidth: 260 }}
              options={[
                { label: '全部考试', value: 'all' },
                { label: '未关联考试', value: '__unassigned__' },
                ...examsInFilter,
              ]}
            />
            <Select
              showSearch
              optionFilterProp="label"
              aria-label="按学科筛选"
              value={subjectFilter}
              onChange={setSubjectFilter}
              style={{ minWidth: 112 }}
              options={[
                { label: '全部学科', value: 'all' },
                ...subjectsInList.map(s => ({ label: s, value: s })),
              ]}
            />
            <Select
              aria-label="按年级筛选"
              value={gradeFilter}
              onChange={setGradeFilter}
              style={{ minWidth: 112 }}
              options={[
                { label: '全部年级', value: 'all' },
                ...gradesInList.map(g => ({ label: g, value: g })),
              ]}
            />
            {tagsInList.length > 0 && (
              <Select
                showSearch
                optionFilterProp="label"
                aria-label="按自定义标签筛选"
                value={tagFilter}
                onChange={setTagFilter}
                style={{ minWidth: 118 }}
                options={[
                  { label: '全部标签', value: 'all' },
                  ...tagsInList.map(t => ({ label: t, value: t })),
                ]}
              />
            )}
            {hasActiveFilters && (
              <Space size={6}>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  共 {rows.length} / {visible.length} 份
                </Text>
                <Button type="link" size="small" onClick={resetFilters}>
                  重置筛选
                </Button>
              </Space>
            )}
          </div>
        </div>
      </Card>

      {viewGroupMode === 'list' ? (
        <Card>
          <Table<TeacherTemplateRow>
            rowKey="id"
            loading={list.loading}
            dataSource={rows}
            query={searchText}
            exportable={{ filename: '教师题卡列表' }}
            locale={{ emptyText: emptyNode }}
            columns={columns}
          />
        </Card>
      ) : viewGroupMode === 'exam' ? (
        !rows.length ? (
          <Card>{emptyNode}</Card>
        ) : (
          <Collapse
            key={`exam-${examCategories.map(c => c.key).join(',')}`}
            defaultActiveKey={examCategories.map(c => c.key)}
            items={examCategories.map(group => {
              const adoptedInGroup = group.items.filter(r => isTemplateAdopted(r)).length
              const pendingInGroup = group.items.filter(r => r.status === 'submitted' || r.status === 'reviewing').length
              return {
                key: group.key,
                label: (
                  <Space wrap size={8}>
                    <Tag color={group.assigned ? 'blue' : 'default'} style={{ marginInlineEnd: 0 }}>
                      {group.name}
                    </Tag>
                    {group.items[0]?.project_archived && <Tag>已归档</Tag>}
                    <Badge count={group.items.length} showZero color="#1677ff" />
                    {adoptedInGroup > 0 && (
                      <Tag color="green" style={{ marginInlineEnd: 0 }}>已采用 {adoptedInGroup}</Tag>
                    )}
                    {pendingInGroup > 0 && (
                      <Tag color="orange" style={{ marginInlineEnd: 0 }}>待审核 {pendingInGroup}</Tag>
                    )}
                  </Space>
                ),
                children: (
                  <Table<TeacherTemplateRow>
                    rowKey="id"
                    size="small"
                    query=""
                    exportable={false}
                    columnChooser={false}
                    loading={list.loading}
                    dataSource={group.items}
                    pagination={group.items.length > 20 ? { defaultPageSize: 20, size: 'small' } : false}
                    columns={columns}
                  />
                ),
              }
            })}
          />
        )
      ) : viewGroupMode === 'status' ? (
        !rows.length ? (
          <Card>{emptyNode}</Card>
        ) : (
          <Collapse
            key={`status-${statusBuckets.map(c => c.key).join(',')}`}
            defaultActiveKey={
              statusBuckets.some(c => c.key !== 'approved_adopted')
                ? statusBuckets.filter(c => c.key !== 'approved_adopted').map(c => c.key)
                : statusBuckets.map(c => c.key)
            }
            items={statusBuckets.map(group => ({
              key: group.key,
              label: (
                <Space size={8}>
                  <Tag color={group.color} style={{ marginInlineEnd: 0 }}>{group.label}</Tag>
                  <Badge count={group.items.length} showZero color="#1677ff" />
                </Space>
              ),
              children: (
                <Table<TeacherTemplateRow>
                  rowKey="id"
                  size="small"
                  query=""
                  exportable={false}
                  columnChooser={false}
                  loading={list.loading}
                  dataSource={group.items}
                  pagination={group.items.length > 20 ? { defaultPageSize: 20, size: 'small' } : false}
                  columns={columns}
                />
              ),
            }))}
          />
        )
      ) : !rows.length ? (
        <Card>{emptyNode}</Card>
      ) : (
        <Collapse
          key={`subject-${subjectCategories.map(c => c.key).join(',')}`}
          defaultActiveKey={subjectCategories.map(c => c.key)}
          items={subjectCategories.map(group => {
            const pendingCount = group.items.filter(r => r.status === 'submitted' || r.status === 'reviewing').length
            return {
              key: group.key,
              label: (
                <Space wrap size={8}>
                  {group.subject === '未分类学科' ? (
                    <Tag style={{ marginInlineEnd: 0 }}>{group.subject}</Tag>
                  ) : (
                    <SubjectTag name={group.subject} colorMap={tagColors} />
                  )}
                  <Badge count={group.items.length} showZero color="#1677ff" />
                  {pendingCount > 0 && (
                    <Tag color="orange" style={{ marginInlineEnd: 0 }}>待审核 {pendingCount}</Tag>
                  )}
                </Space>
              ),
              children: (
                <Table<TeacherTemplateRow>
                  rowKey="id"
                  size="small"
                  query=""
                  exportable={false}
                  columnChooser={false}
                  loading={list.loading}
                  dataSource={group.items}
                  pagination={group.items.length > 20 ? { defaultPageSize: 20, size: 'small' } : false}
                  columns={columns}
                />
              ),
            }
          })}
        />
      )}

      <Modal
        title="创建任务题卡（分配给教师）"
        open={assignOpen}
        onCancel={() => !actionBusy && setAssignOpen(false)}
        onOk={() => assignForm.submit()}
        confirmLoading={actionBusy}
        okText="创建并分配"
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 14 }}
          message="选择考试题卡和制卡教师。每位教师都能从通知中心进入制卡。"
        />
        <Form form={assignForm} layout="vertical" onFinish={createTaskCard}>
          <Form.Item name="group_id" label="目标考试题卡" rules={[{ required: true, message: '请选择目标考试题卡' }]}>
            <Select
              showSearch
              optionFilterProp="label"
              placeholder="搜索考试项目 / 科目 / 题卡"
              options={groups.data
                .filter(g => !g.frozen)
                .map(g => {
                  const s = subjects.data.find(item => item.id === g.subject_id)
                  const p = projects.data.find(item => item.id === s?.project_id)
                  return {
                    value: g.id,
                    label: `${p?.name || ''} / ${s?.name || ''} / ${g.name}${g.template_id ? '（已有版式）' : ''}`,
                  }
                })}
            />
          </Form.Item>
          <TeacherCollaborators assigned />
          <Form.Item name="name" label="任务题卡标题（选填）">
            <Input maxLength={100} placeholder="留空自动按考试科目命名" />
          </Form.Item>
          <Form.Item name="description" label="制卡要求说明（选填）">
            <Input.TextArea rows={3} maxLength={2000} placeholder="可注明题量、分值、纸张大小或截稿时间" />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title="新建题卡"
        open={createOpen}
        width={640}
        onCancel={() => !actionBusy && setCreateOpen(false)}
        footer={
          createStep === 0 ? (
            <Space>
              <Button disabled={actionBusy} onClick={() => setCreateOpen(false)}>取消</Button>
              <Button
                type="primary"
                onClick={async () => {
                  try {
                    await createForm.validateFields()
                    setCreateStep(1)
                  } catch {
                    /* validation displayed */
                  }
                }}
              >
                下一步：选择制卡方式
              </Button>
            </Space>
          ) : (
            <Space>
              <Button disabled={actionBusy} onClick={() => setCreateStep(0)}>上一步</Button>
              <Button type="primary" loading={actionBusy} onClick={() => void createItem()}>
                创建并进入制卡
              </Button>
            </Space>
          )
        }
      >
        <Space direction="vertical" size={16} style={{ width: '100%' }}>
          <Steps
            size="small"
            current={createStep}
            items={[{ title: '基本信息' }, { title: '选择制卡方式' }]}
          />
          <Form form={createForm} layout="vertical" style={{ display: createStep === 0 ? 'block' : 'none' }}>
            {!management && <TeacherCollaborators />}
            <Form.Item name="name" label="题卡标题" rules={[{ required: true, whitespace: true, message: '请填写题卡标题' }]}>
              <Input maxLength={100} placeholder="例如：高一数学周测答题卡" />
            </Form.Item>
            <Form.Item name="target_project_id" label="关联考试（选填）">
              <Select
                allowClear
                showSearch
                optionFilterProp="label"
                placeholder="选择该题卡对应的考试项目（方便分类检索与采用预填）"
                options={examOptions}
              />
            </Form.Item>
            <Form.Item name="subject_name" label="学科（选填）">
              <TagPicker
                allowCustom
                allowClear
                maxLength={40}
                options={subjectOptions}
                customPlaceholder="点击上方学科标签快速填充，或输入自定义学科"
              />
            </Form.Item>
            <Form.Item name="grade_name" label="年级（选填）">
              <TagPicker
                allowCustom
                allowClear
                maxLength={40}
                options={gradeOptions}
                customPlaceholder="点击上方年级标签快速填充，或输入自定义年级"
              />
            </Form.Item>
            <Form.Item name="tags" label="自定义标签（选填）">
              <MultiTagPicker
                allowCustom
                maxLength={24}
                options={customTagOptions}
                customPlaceholder="输入标签（如 周测、限时训练）后回车添加"
              />
            </Form.Item>
            <Form.Item name="description" label="制作说明（选填）">
              <Input.TextArea rows={2} maxLength={2000} placeholder="可备注试卷结构或审核提示" />
            </Form.Item>
          </Form>

          {createStep === 1 && (
            <Space direction="vertical" size={12} style={{ width: '100%' }}>
              <Typography.Text type="secondary">
                请选择本次题卡的制作方式，创建后可随时在制卡工作台中修改内容或设置客观题答案。
              </Typography.Text>
              <div style={{ display: 'grid', gap: 10 }}>
                {[
                  {
                    key: 'native' as const,
                    icon: <EditOutlined />,
                    title: '系统制卡',
                    desc: '从空白标准 A4/A3 答题卡开始，自由排版选择题组、主观大题、版面文字与设答案。',
                  },
                  {
                    key: 'compatible' as const,
                    icon: <ScanOutlined />,
                    title: '外部兼容导入',
                    desc: '导入已印制好的第三方答题卡（空白原稿或已填样张），完成纸角校正、题区标定与试扫。',
                  },
                  {
                    key: 'paper' as const,
                    icon: <FileTextOutlined />,
                    title: '原卷制作',
                    desc: '提供原卷解析提示词，将外部 AI 生成的结构化 JSON 一键自动排版为标准答题卡草稿。',
                  },
                ].map(item => {
                  const selected = createMode === item.key
                  return (
                    <Card
                      key={item.key}
                      size="small"
                      hoverable
                      onClick={() => setCreateMode(item.key)}
                      style={{
                        cursor: 'pointer',
                        borderColor: selected ? '#0866ff' : undefined,
                        background: selected ? 'rgba(8, 102, 255, 0.04)' : undefined,
                      }}
                    >
                      <Space align="start" size={10}>
                        <span style={{ fontSize: 18, color: selected ? '#0866ff' : undefined }}>{item.icon}</span>
                        <div>
                          <Space size={6}>
                            <Typography.Text strong>{item.title}</Typography.Text>
                            {selected && <Tag color="blue" style={{ marginInlineEnd: 0 }}>已选</Tag>}
                          </Space>
                          <div style={{ fontSize: 12.5, color: 'var(--text-secondary, #5c6675)', marginTop: 2 }}>
                            {item.desc}
                          </div>
                        </div>
                      </Space>
                    </Card>
                  )
                })}
              </div>
              {createMode === 'compatible' && (
                <Card size="small" title="兼容题卡样张来源">
                  <Radio.Group
                    value={createCompatibleMode}
                    onChange={e => setCreateCompatibleMode(e.target.value)}
                    options={compatibleSourceOptions.map(opt => ({
                      value: opt.value,
                      label: opt.value === 'blank' ? '空白原稿（支持导出打印稿）' : '已填样张（可合用多张样张识读）',
                    }))}
                  />
                </Card>
              )}
            </Space>
          )}
        </Space>
      </Modal>

      {adoptModal}
      {rejectModal}
      {metaModal}
    </Space>
  )
}
