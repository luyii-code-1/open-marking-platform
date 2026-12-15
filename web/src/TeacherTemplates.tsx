import { statusMeta, teacherTemplateReviewPrompt, type TeacherTemplateRow } from './teacherTemplate'
import { AnswerStatusTag } from './AnswerKeyPanel'
import { TeacherTemplateWorkbench } from './TeacherTemplateWorkbench'
import { TeacherCollaborators } from './TeacherCollaborators'
import { useEffect, useRef, useState } from 'react'
import { Alert, App, Badge, Card, Collapse, Descriptions, Empty, Form, Input, Modal, Radio, Segmented, Select, Space, Steps, Tag, Tooltip, Typography } from 'antd'
import { CopyOutlined, EditOutlined, FileTextOutlined, PaperClipOutlined, PlusOutlined, ReloadOutlined, ScanOutlined } from '@ant-design/icons'
import { Button } from './Button'
import { ListActionButton, ListActionGroup } from './ListActions'
import { Table } from './DataTable'
import { ErrorNotice } from './EntityTable'
import { SUBJECT_PRESETS, TagPicker } from './TagPicker'
import { AdoptTargetFields, buildAdoptPayload, createInitialAdoptTarget, type AdoptTargetValue } from './AdoptTargetFields'
import { compatibleSourceOptions } from './TemplateCreationField'
import { ApiError, announceChanges, request, send, useResource, type ExternalMode, type Row, type Template } from './api'
import { examPath } from './examNavigation'

const { Text } = Typography
const isShared = (row: TeacherTemplateRow) => !!row.collaborator_ids?.length
const authors = (row: TeacherTemplateRow) => row.author_names.join('、')
type CardForm = { name?: string; description?: string; collaborative?: boolean; collaborator_ids?: string[] }
const collaborators = (values: CardForm) => values.collaborative ? values.collaborator_ids : []

export function TeacherTemplates({
  management,
  initialTemplateId,
  onNavigate,
}: {
  management: boolean
  initialTemplateId?: string
  onNavigate: (hash: string) => void
}) {
  const list = useResource<TeacherTemplateRow[]>('/teacher-templates', [])
  const subjectTags = useResource<Row[]>('/subject-tags', [])
  const subjectOptions = [...new Set([...subjectTags.data.map(t => String(t.name)), ...SUBJECT_PRESETS].filter(Boolean))].map(name => ({
    label: name,
    value: name,
  }))
  const projects = useResource<Row[]>(management ? '/projects' : null, [])
  const subjects = useResource<Row[]>(management ? '/subjects' : null, [])
  const groups = useResource<Row[]>(management ? '/groups' : null, [])
  const grades = useResource<Row[]>(management ? '/grades' : null, [])

  const [statusFilter, setStatusFilter] = useState<string>('all')
  const [subjectFilter, setSubjectFilter] = useState<string>('all')
  const [viewGroupMode, setViewGroupMode] = useState<'status' | 'subject' | 'list'>('status')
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
  const [linkOpen, setLinkOpen] = useState(false)
  const [linkText, setLinkText] = useState('')
  const [linkMatch, setLinkMatch] = useState<TeacherTemplateRow | null>(null)
  const [linkBusy, setLinkBusy] = useState(false)
  const [adoptTarget, setAdoptTarget] = useState<TeacherTemplateRow | null>(null)
  const [adoptSpec, setAdoptSpec] = useState<AdoptTargetValue>(() => createInitialAdoptTarget([]))
  const [adoptName, setAdoptName] = useState('')
  const [adoptPublish, setAdoptPublish] = useState(false)
  const [rejectTarget, setRejectTarget] = useState<TeacherTemplateRow | null>(null)
  const [rejectReason, setRejectReason] = useState('')
  const [actionBusy, setActionBusy] = useState(false)
  const [submittingId, setSubmittingId] = useState('')
  const [reviewOpen, setReviewOpen] = useState(false)
  const [locking, setLocking] = useState(false)
  const reviewRequest = useRef<AbortController | null>(null)
  const { message, modal } = App.useApp()

  const openCard = (row: TeacherTemplateRow) => onNavigate(`#/teacher-templates/${encodeURIComponent(row.id)}`)
  function backToList() {
    onNavigate('#/teacher-templates')
    void list.reload()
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
            method: 'POST', body: JSON.stringify({ expected_version: row.version }), signal,
          })
        })
        .then(row => {
          if (signal.aborted) return
          setEditingRow(row)
          if (management && row.status === 'submitted') setReviewOpen(true)
        })
        .catch(error => { if (!signal.aborted) setOpenError(error.message) })
    }
    return () => controller.abort()
  }, [initialTemplateId, management, openAttempt])

  function updateEditor(next: TeacherTemplateRow) {
    setEditingRow(previous => previous?.id === next.id && next.version > previous.version ? next : previous)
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

  const copyLink = async (row: TeacherTemplateRow) => {
    const tokenLink = row.internal_link || `omp-tpl:${row.share_token}`
    try {
      await navigator.clipboard.writeText(tokenLink)
      message.success(`已复制内部链接：${tokenLink}`)
    } catch {
      modal.info({
        title: '题卡内部链接',
        content: (
          <Space direction="vertical" style={{ width: '100%' }}>
            <Typography.Text>可将下方内部链接发送给管理员，在考试题卡库或教师制卡审核中导入：</Typography.Text>
            <Input.TextArea readOnly rows={2} value={tokenLink} />
          </Space>
        ),
      })
    }
  }

  async function createItem() {
    const values = createForm.getFieldsValue(true) as CardForm & { subject_name?: string }
    setActionBusy(true)
    try {
      const created = await send<TeacherTemplateRow>('/teacher-templates', {
        name: values.name,
        subject_name: values.subject_name,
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

  async function lookupLink() {
    if (!linkText.trim() || linkBusy) return
    const signal = reviewRequest.current?.signal
    setLinkMatch(null)
    setLinkBusy(true)
    try {
      const found = await request<TeacherTemplateRow>(`/teacher-templates/by-link?link=${encodeURIComponent(linkText.trim())}`, { signal })
      if (!signal?.aborted) setLinkMatch(found)
    } catch (e) {
      if (signal?.aborted) return
      setLinkMatch(null)
      message.error((e as Error).message)
    } finally {
      setLinkBusy(false)
    }
  }

  function openAdopt(row: TeacherTemplateRow) {
    if (!row.can_adopt) return
    setAdoptTarget(row)
    setAdoptSpec(
      createInitialAdoptTarget(projects.data, {
        targetGroupId: row.target_group_id || undefined,
        subjectName: row.subject_name || '',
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
      }>(
        `/teacher-templates/${adoptTarget.id}/adopt`,
        {
          expected_version: adoptTarget.version,
          ...built.payload,
          ...(adoptName.trim() ? { name: adoptName.trim() } : {}),
          publish: adoptPublish,
        },
      )
      setAdoptTarget(null)
      setLinkOpen(false)
      setLinkMatch(null)
      setLinkText('')
      await Promise.all([list.reload(), projects.reload(), subjects.reload(), groups.reload(), grades.reload()])
      announceChanges(['/projects', '/subjects', '/groups', '/grades', '/templates', '/teacher-templates'])
      updateEditor(res.teacher_template)
      const targetGroup = res.group || groups.data.find(g => g.id === res.template.group_id)
      const targetSubject = res.subject || subjects.data.find(s => s.id === targetGroup?.subject_id)
      const targetProjectId = res.project?.id || targetSubject?.project_id
      modal.success({
        title: res.published ? '已采用并发布题卡' : '已采用并归入考试项目',
        content: res.published
          ? `已将「${res.template.name}」归入${res.project?.name ? `「${res.project.name}」` : '目标考试项目'}并正式发布，现在即可开始扫描；如有未设答案的客观题，可前往「设答案」页签补设。`
          : `已将「${res.template.name}」生成为题卡草稿并归入${res.project?.name ? `「${res.project.name}」` : '目标考试项目'}，可在制版工作台中继续微调或审查发布。`,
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
        setLinkMatch(null)
        void list.reload()
      }
      message.error((e as Error).message)
    } finally {
      setActionBusy(false)
    }
  }

  async function submitForReview(row: TeacherTemplateRow) {
    if (submittingId) return
    setSubmittingId(row.id)
    try {
      await send<TeacherTemplateRow>(`/teacher-templates/${row.id}/submit`, { expected_version: row.version })
      await list.reload()
      message.success('已推送给管理员审核')
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) void list.reload()
      message.error((e as Error).message)
    } finally {
      setSubmittingId('')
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
          message="将为目标考试项目创建独立题卡，完整保留题型、区域、底图、插图及已设答案；可选择保存为草稿或立即发布。"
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

  if (initialTemplateId) {
    if (editingRow?.id !== initialTemplateId) {
      return <Card loading={!openError}>
        <ErrorNotice error={openError} retry={() => setOpenAttempt(attempt => attempt + 1)} />
        <Button onClick={backToList}>返回列表</Button>
      </Card>
    }
    return (
      <>
        <TeacherTemplateWorkbench
          key={editingRow.id}
          row={editingRow}
          management={management}
          subjectOptions={subjectOptions}
          onBack={backToList}
          onUpdated={updateEditor}
          onOpen={openCard}
          onCopyLink={() => void copyLink(editingRow)}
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
      </>
    )
  }

  const visible = list.data.filter(row => row.status !== 'superseded')
  const subjectsInList = [...new Set(visible.map(r => r.subject_name).filter((s): s is string => !!s))]
  const query = searchText.trim().toLowerCase()
  const rows = visible.filter(
    r =>
      (statusFilter === 'all' || r.status === statusFilter) &&
      (subjectFilter === 'all' || r.subject_name === subjectFilter) &&
      (!query ||
        [r.name, r.subject_name, r.description, r.internal_link, authors(r), r.owner_name, r.owner_username]
          .filter(Boolean)
          .some(v => String(v).toLowerCase().includes(query))),
  )
  const countByStatus = (status: string) => visible.filter(r => r.status === status).length
  const statusLabel = (label: string, status: string) => {
    const count = countByStatus(status)
    return count > 0 ? `${label} (${count})` : label
  }
  const formatCompactTime = (ts?: number) => {
    if (!ts) return '—'
    const d = new Date(ts * 1000)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }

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
            <AnswerStatusTag template={row.definition} compact />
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
      title: '学科',
      dataIndex: 'subject_name',
      render: (v: string) => (v ? <span className="tpl-subject-pill">{v}</span> : <Text type="secondary">—</Text>),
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
        return (
          <div className="tpl-cell-stack">
            <Tag color={meta.color} style={{ marginInlineEnd: 0 }}>{meta.label}</Tag>
            {isShared(row) && (v === 'draft' || v === 'rejected') && (
              <Text type="secondary" style={{ fontSize: 12 }}>已确认 {row.confirmed_ids.length}/{row.author_names.length} 人</Text>
            )}
            {v === 'rejected' && row.review_note && (
              <Tooltip title={row.review_note}>
                <Text type="danger" className="tpl-desc-text" style={{ maxWidth: 180 }}>{row.review_note}</Text>
              </Tooltip>
            )}
          </div>
        )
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
      title: '内部链接',
      dataIndex: 'internal_link',
      render: (link: string, row: TeacherTemplateRow) => {
        const display = link ? (link.length > 16 ? `${link.slice(0, 14)}…` : link) : '—'
        return link ? (
          <Tooltip title={`点击复制：${link}`}>
            <button type="button" className="tpl-link-chip" onClick={() => void copyLink(row)}>
              <span>{display}</span>
              <CopyOutlined style={{ fontSize: 11 }} />
            </button>
          </Tooltip>
        ) : (
          <Text type="secondary">—</Text>
        )
      },
    },
    {
      title: '更新时间',
      dataIndex: 'updated_at',
      render: (v: number) => (
        <Tooltip title={v ? new Date(v * 1000).toLocaleString() : ''}>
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
        return (
          <ListActionGroup>
            <ListActionButton type={management && reviewing ? 'primary' : 'default'} onClick={() => openCard(row)}>
              {management && reviewing ? '审核' : row.can_edit ? '编辑' : '查看'}
            </ListActionButton>
            {canTeacherSubmit && (
              <ListActionButton loading={submittingId === row.id} disabled={!!submittingId} onClick={() => void submitForReview(row)}>
                推送审核
              </ListActionButton>
            )}
            {management && row.can_adopt && (
              <ListActionButton onClick={() => openAdopt(row)}>
                采用到考试
              </ListActionButton>
            )}
            {management && reviewing && <ListActionButton onClick={() => openReject(row)}>退回</ListActionButton>}
            {row.can_delete && <ListActionButton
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
            </ListActionButton>}
            {!management && isShared(row) && !row.can_delete && row.status === 'draft' && (
              <Text type="secondary">删除请联系管理员</Text>
            )}
          </ListActionGroup>
        )
      },
    },
  ]

  const STATUS_CATEGORY_ORDER = ['submitted', 'reviewing', 'rejected', 'draft', 'approved'] as const
  const statusCategories = (() => {
    const known = new Set<string>(STATUS_CATEGORY_ORDER)
    const keys = [
      ...STATUS_CATEGORY_ORDER,
      ...[...new Set(rows.map(r => r.status))].filter(s => !known.has(s)),
    ]
    return keys
      .map(key => ({
        key,
        meta: statusMeta[key] || { label: key, color: 'default' },
        items: rows.filter(r => r.status === key),
      }))
      .filter(g => g.items.length > 0)
  })()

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
        management
          ? '暂无题卡，可创建制卡任务或通过内部链接添加。'
          : '点击「新建题卡」独立制卡或邀请其他教师协作。'
      }
    />
  )

  return (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      <ErrorNotice error={list.error} retry={list.reload} />
      <Card size="small" className="tpl-toolbar-card">
        <div className="tpl-toolbar">
          <Space wrap size={8}>
            <Segmented<'status' | 'subject' | 'list'>
              value={viewGroupMode}
              onChange={setViewGroupMode}
              options={[
                { label: '按状态分类', value: 'status' },
                { label: '按学科分类', value: 'subject' },
                { label: '平铺列表', value: 'list' },
              ]}
            />
            <Input.Search
              allowClear
              placeholder="搜索标题 / 学科 / 教师 / 链接"
              value={searchText}
              onChange={e => setSearchText(e.target.value)}
              style={{ width: 210 }}
            />
            <Segmented
              value={statusFilter}
              onChange={v => setStatusFilter(String(v))}
              options={[
                { label: `全部 (${visible.length})`, value: 'all' },
                { label: statusLabel('已审核-待采用', 'reviewing'), value: 'reviewing' },
                { label: statusLabel('已采用', 'approved'), value: 'approved' },
                { label: statusLabel('待审核', 'submitted'), value: 'submitted' },
                { label: statusLabel('回退/待修改', 'rejected'), value: 'rejected' },
                { label: statusLabel('草稿', 'draft'), value: 'draft' },
              ]}
            />
            {subjectsInList.length > 1 && (
              <Select
                size="middle"
                aria-label="按学科筛选"
                value={subjectFilter}
                onChange={setSubjectFilter}
                style={{ minWidth: 112 }}
                options={[{ label: '全部学科', value: 'all' }, ...subjectsInList.map(s => ({ label: s, value: s }))]}
              />
            )}
          </Space>
          <Space wrap size={8}>
            <Button icon={<ReloadOutlined />} loading={list.loading} onClick={() => void list.reload()}>
              刷新
            </Button>
            {management && (
              <>
                <Button icon={<PaperClipOutlined />} onClick={() => { setLinkText(''); setLinkMatch(null); setLinkOpen(true) }}>
                  通过内部链接添加
                </Button>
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
              </>
            )}
            <Button type={management ? 'default' : 'primary'} icon={<PlusOutlined />} onClick={() => { createForm.resetFields(); setCreateStep(0); setCreateMode('native'); setCreateCompatibleMode('blank'); setCreateOpen(true) }}>
              新建题卡
            </Button>
          </Space>
        </div>
      </Card>

      {viewGroupMode === 'list' ? (
        <Card>
          <Table<TeacherTemplateRow>
            rowKey="id"
            loading={list.loading}
            dataSource={rows}
            locale={{ emptyText: emptyNode }}
            columns={columns}
          />
        </Card>
      ) : viewGroupMode === 'status' ? (
        !rows.length ? (
          <Card>{emptyNode}</Card>
        ) : (
          <Collapse
            key={`status-${statusCategories.map(c => c.key).join(',')}`}
            defaultActiveKey={
              statusCategories.some(c => c.key !== 'approved')
                ? statusCategories.filter(c => c.key !== 'approved').map(c => c.key)
                : statusCategories.map(c => c.key)
            }
            items={statusCategories.map(group => ({
              key: group.key,
              label: (
                <Space size={8}>
                  <Tag color={group.meta.color} style={{ marginInlineEnd: 0 }}>{group.meta.label}</Tag>
                  <Badge count={group.items.length} showZero color="#1677ff" />
                </Space>
              ),
              children: (
                <Table<TeacherTemplateRow>
                  rowKey="id"
                  size="small"
                  loading={list.loading}
                  dataSource={group.items}
                  pagination={group.items.length > 20 ? { defaultPageSize: 20, size: 'small' } : false}
                  columns={columns}
                />
              ),
            }))}
          />
        )
      ) : (
        !rows.length ? (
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
                    <span className="tpl-subject-pill">{group.subject}</span>
                    <Badge count={group.items.length} showZero color="#1677ff" />
                    {pendingCount > 0 && (
                      <Tag color="orange" style={{ marginInlineEnd: 0 }}>待处理 {pendingCount}</Tag>
                    )}
                  </Space>
                ),
                children: (
                  <Table<TeacherTemplateRow>
                    rowKey="id"
                    size="small"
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
                  } catch { /* validation displayed */ }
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
            items={[
              { title: '基本信息' },
              { title: '选择制卡方式' },
            ]}
          />
          <Form form={createForm} layout="vertical" style={{ display: createStep === 0 ? 'block' : 'none' }}>
            {!management && <TeacherCollaborators />}
            <Form.Item name="name" label="题卡标题" rules={[{ required: true, whitespace: true, message: '请填写题卡标题' }]}>
              <Input maxLength={100} placeholder="例如：高一数学周测答题卡" />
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
            <Form.Item name="description" label="制作说明（选填）">
              <Input.TextArea rows={3} maxLength={2000} placeholder="可备注适用年级、试卷结构或审核提示" />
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

      <Modal
        title="通过内部链接导入教师题卡"
        open={linkOpen}
        onCancel={() => !actionBusy && !linkBusy && setLinkOpen(false)}
        footer={null}
        width={620}
      >
        <Space direction="vertical" size={14} style={{ width: '100%' }}>
          <Typography.Text type="secondary">
            粘贴内部链接或题卡编号。待审核的题卡可在确认锁定后开始审核。
          </Typography.Text>
          <Space.Compact style={{ width: '100%' }}>
            <Input
              placeholder="粘贴内部链接（omp-tpl:...）"
              value={linkText}
              disabled={linkBusy}
              onChange={e => { setLinkText(e.target.value); setLinkMatch(null) }}
              onPressEnter={() => void lookupLink()}
            />
            <Button type="primary" loading={linkBusy} onClick={() => void lookupLink()}>
              查找题卡
            </Button>
          </Space.Compact>
          {linkMatch && (
            <Card size="small">
              <Space direction="vertical" size={10} style={{ width: '100%' }}>
                <Descriptions
                  size="small"
                  column={2}
                  items={[
                    { label: '标题', children: linkMatch.name },
                    { label: '制作教师', children: authors(linkMatch) },
                    { label: '状态', children: statusMeta[linkMatch.status]?.label },
                    { label: '学科', children: linkMatch.subject_name || '—' },
                    { label: '题数 / 总分', children: `${linkMatch.question_count ?? 0} 题 · ${linkMatch.total_points ?? 0} 分` },
                  ]}
                />
                <Space wrap>
                  <Button
                    onClick={() => {
                      setLinkOpen(false)
                      openCard(linkMatch)
                    }}
                  >
                    查看题卡
                  </Button>
                  {linkMatch.can_adopt && <Button type="primary" onClick={() => void openAdopt(linkMatch)}>
                    采用到考试题卡
                  </Button>}
                </Space>
              </Space>
            </Card>
          )}
        </Space>
      </Modal>

      {adoptModal}
      {rejectModal}
    </Space>
  )
}
