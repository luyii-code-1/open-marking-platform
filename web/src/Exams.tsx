import { useEffect, useRef, useState } from 'react'
import { ArrowLeftOutlined, PlusOutlined, RightOutlined, SearchOutlined } from '@ant-design/icons'
import { Alert, App, Breadcrumb, Card, Collapse, Empty, Form, Input, Modal, Popconfirm, Radio, Segmented, Select, Space, Spin, Tabs, Tag, Tooltip, Typography } from 'antd'
import { Button } from './Button'
import { TemplateCreationField } from './TemplateCreationField'
import { Table } from './DataTable'
import { CatalogPicker } from './Electives'
import { EntityTable, ErrorNotice } from './EntityTable'
import { ExamCatalog } from './ExamCatalog'
import { gradeColor } from './SchoolTags'
import { SUBJECT_PRESETS, TagPicker } from './TagPicker'
import {
  CardGrade,
  ExamStatusMenu,
  ExamStatusTag,
  GroupWorkspace,
  StatisticsOverviewPanel,
  Rename,
  ScopedWorkspace,
  StatisticsGradeField,
  SubjectGrades,
} from './ExamWorkspaces'
import { CardConversionFields, ScopeConversionPanel } from './ConversionWorkspace'
import { HierarchyDelete } from './HierarchyDelete'
import { useReviewWorkspace } from './ReviewWorkspace'
import { WorkspaceNotificationButton } from './WorkspaceNotifications'
import { jobDetailText, jobKindLabel, jobStatusColor, jobStatusLabel } from './jobDisplay'
import { send, useResource, type Row } from './api'
import {
  cardName,
  examPath,
  groupGradeIds,
  groupInGrade,
  groupSections,
  rememberExamContext,
  resolveExam,
  subjectGrades,
  unassignedGrade,
  type ExamLocation,
} from './examNavigation'
import { loadPage } from './loadPage'
import type { ProjectFilter } from './reviewProjects'
import { rowNavigation } from './rowNavigation'
import './cardFlow.css'

const ArchiveManager = loadPage(() => import('./ArchiveManager').then(module => ({ default: module.ArchiveManager })))
const Conversions = loadPage(() => import('./Conversions').then(module => ({ default: module.Conversions })))
const ProjectStorage = loadPage(() => import('./StorageConnections').then(module => ({ default: module.ProjectStorage })))
const Results = loadPage(() => import('./Results').then(module => ({ default: module.Results })))
const SheetLookup = loadPage(() => import('./SheetLookup').then(module => ({ default: module.SheetLookup })))
const TemplateEditor = loadPage(() => import('./TemplateEditor').then(module => ({ default: module.TemplateEditor })))

function StatisticsGradeTags({ group, grades }: { group: Row; grades: Row[] }) {
  return groupGradeIds(group).map(id => {
    const name = grades.find(grade => grade.id === id)?.name || (id === group.grade_id ? group.grade_name : '')
    return name && <Tag key={id} color={gradeColor(name)}>{name}</Tag>
  })
}

function StatisticsGroupFields({ grades, initialValue }: { grades: Row[]; initialValue?: string[] }) {
  return <>
    <StatisticsGradeField grades={grades} initialValue={initialValue} />
    <Form.Item name="statistics_grouping" label="扫描单位" initialValue="shared">
      <Radio.Group options={[{label:'多个年级共用一个单位',value:'shared'}, {label:'每个年级各建一个单位',value:'per_grade'}]} />
    </Form.Item>
  </>
}

function createdCards(response?: Row): Row[] {
  return Array.isArray(response?.groups) ? response.groups : response?.id ? [response] : []
}

const pendingStatisticsCreates = new Map<string, string>()

async function createCardRecord(value: Record<string, unknown>): Promise<Row> {
  if (!value.statistics_grouping) return send<Row>('/groups', value)
  const body = JSON.stringify(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)))
  let storageKey = ''
  let previousId = ''
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body))
    const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
    storageKey = `omp-statistics-create:${sessionStorage.getItem('omp-context-owner') || ''}:${hash}`
    previousId = sessionStorage.getItem(storageKey) || ''
  } catch {}
  const pendingKey = storageKey || body
  const requestId = pendingStatisticsCreates.get(pendingKey) || previousId || crypto.randomUUID()
  pendingStatisticsCreates.set(pendingKey, requestId)
  try { if (storageKey) sessionStorage.setItem(storageKey, requestId) } catch {}
  const created = await send<Row>('/groups', { ...value, request_id: requestId })
  pendingStatisticsCreates.delete(pendingKey)
  try { if (storageKey) sessionStorage.removeItem(storageKey) } catch {}
  return created
}
const StatisticsWorkspace = loadPage(() => import('./StatisticsWorkspace').then(module => ({ default: module.StatisticsWorkspace })))

const { Title, Text } = Typography

function ProjectCollapsibleTree({
  project,
  subjects,
  groups,
  grades,
  go,
  refresh,
}: {
  project: Row
  subjects: Row[]
  groups: Row[]
  grades: Row[]
  go: (value: ExamLocation) => void
  refresh: () => Promise<void>
}) {
  const { message } = App.useApp()
  const statistics = project.category === 'statistics'
  const projectSubjects = subjects.filter(s => s.project_id === project.id)
  const storageKey = `omp-exam-tree-open:${project.id}`
  const [keyword, setKeyword] = useState('')
  const [openSubjects, setOpenSubjects] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(storageKey) || 'null')
      if (Array.isArray(saved)) return saved.filter((id: unknown) => typeof id === 'string')
    } catch {}
    return projectSubjects.length <= 4 ? projectSubjects.map(s => s.id) : projectSubjects.slice(0, 1).map(s => s.id)
  })
  const [closedGrades, setClosedGrades] = useState<Record<string, boolean>>({})
  const [createSubjectOpen, setCreateSubjectOpen] = useState(false)
  const [createCardTarget, setCreateCardTarget] = useState<{ subject: Row; gradeId?: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [subjectForm] = Form.useForm()
  const [cardForm] = Form.useForm()
  const subjectTags = useResource<Row[]>('/subject-tags', [])
  const subjectPresets = [...new Set([...subjectTags.data.map(t => String(t.name)), ...SUBJECT_PRESETS].filter(Boolean))]
  const availableGrades = grades.filter(g => !g.archived)

  useEffect(() => {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(openSubjects))
    } catch {}
  }, [storageKey, openSubjects])

  const q = keyword.trim().toLowerCase()
  const visibleSubjects = projectSubjects
    .map(subject => {
      const subjectMatch = !q || String(subject.name || '').toLowerCase().includes(q)
      const gradeRows = subjectGrades(subject, groups, grades)
      const filteredGrades = gradeRows
        .map(grade => {
          const cards = groups.filter(g => g.subject_id === subject.id && groupInGrade(g, grade.id))
          const gradeMatch = subjectMatch || String(grade.name || '').toLowerCase().includes(q)
          const matchedCards = gradeMatch
            ? cards
            : cards.filter(c => cardName(c, subject).toLowerCase().includes(q))
          return { grade, cards: matchedCards, keep: gradeMatch || matchedCards.length > 0 }
        })
        .filter(item => item.keep)
      const unitCards = groups.filter(g => g.subject_id === subject.id)
      const matchingUnits = unitCards.filter(card => subjectMatch
        || cardName(card, subject).toLowerCase().includes(q)
        || groupGradeIds(card).some(id => grades.find(g => g.id === id)?.name?.toLowerCase().includes(q)))
      const totalCards = unitCards.length
      return {
        subject,
        gradeRows: filteredGrades,
        gradeCount: gradeRows.length,
        totalCards,
        matchingUnits,
        keep: subjectMatch || (statistics ? matchingUnits.length > 0 : filteredGrades.length > 0),
      }
    })
    .filter(item => item.keep)

  const allSubjectIds = visibleSubjects.map(item => item.subject.id)
  const effectiveOpenSubjects = q ? allSubjectIds : openSubjects
  const allExpanded = allSubjectIds.length > 0 && allSubjectIds.every(id => effectiveOpenSubjects.includes(id))

  async function createSubject(values: { name: string }) {
    if (busy) return
    setBusy(true)
    try {
      const created = (await send('/subjects', { project_id: project.id, name: values.name.trim() })) as Row
      await refresh()
      setCreateSubjectOpen(false)
      subjectForm.resetFields()
      if (created?.id) setOpenSubjects(prev => (prev.includes(created.id) ? prev : [...prev, created.id]))
      message.success('科目已创建')
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function createCard(values: Record<string, unknown>) {
    if (!createCardTarget || busy) return
    setBusy(true)
    try {
      const cards = createdCards(await createCardRecord({ subject_id: createCardTarget.subject.id, ...values }))
      await refresh()
      setOpenSubjects(prev => (prev.includes(createCardTarget.subject.id) ? prev : [...prev, createCardTarget.subject.id]))
      setCreateCardTarget(null)
      cardForm.resetFields()
      message.success(cards.length > 1 ? `已创建 ${cards.length} 个统计题卡单位` : '题卡已创建')
      if (cards.length === 1) {
        const created = cards[0]
        go({
          projectId: project.id,
          subjectId: createCardTarget.subject.id,
          gradeId: statistics ? undefined : created.grade_id || unassignedGrade,
          groupId: created.id,
        })
      }
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function removeSubjectGrade(subjectId: string, gradeId: string) {
    try {
      await send(`/subjects/${subjectId}/grades/${gradeId}`, undefined, 'DELETE')
      await refresh()
      message.success('已移除该科目的年级关联')
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  function openCreateCard(subject: Row, gradeId?: string) {
    setCreateCardTarget({ subject, gradeId })
    cardForm.resetFields()
    const initialGrade = gradeId && gradeId !== unassignedGrade ? gradeId : statistics ? undefined : availableGrades[0]?.id
    cardForm.setFieldsValue({ template_creation: 'native',
      ...(statistics ? { grade_ids: initialGrade ? [initialGrade] : [] } : { grade_id: initialGrade }) })
  }

  function renderCards(subject: Row, cards: Row[], gradeId?: string) {
    return (
      <div className="exam-tree-card-list">
        {cards.map(row => {
          const cardLoc: ExamLocation = {
            projectId: project.id,
            subjectId: subject.id,
            gradeId,
            groupId: row.id,
          }
          const rosterText =
            row.roster_mode === 'selected'
              ? '指定名单'
              : row.roster_mode === 'open'
                ? '开放扫入'
                : row.grade_id
                  ? '年级全体'
                  : '开放扫入'
          return (
            <div key={row.id} className="exam-tree-card-row">
              <div className="exam-tree-card-main">
                <a
                  className="exam-tree-card-link"
                  href={examPath(cardLoc)}
                  onClick={e => {
                    e.preventDefault()
                    go(cardLoc)
                  }}
                >
                  {cardName(row, subject)}
                </a>
                <Tag color={row.template_id ? 'green' : 'default'}>
                  {row.template_id ? '版式已发布' : '版式待设计'}
                </Tag>
                <Tag>{rosterText}</Tag>
                {statistics && <StatisticsGradeTags group={row} grades={grades} />}
                {!statistics && row.conversion_id && row.conversion_mode !== 'none' && <Tag color="blue">已赋分</Tag>}
                {statistics ? (
                  <Tag color={row.frozen ? 'green' : 'processing'}>
                    {row.frozen ? '收集已结束' : '收集中'}
                  </Tag>
                ) : (
                  <Tag color={row.frozen ? 'green' : row.reopened_at && row.published_at ? 'blue' : 'default'}>
                    {row.frozen ? '成绩已发布' : row.reopened_at && row.published_at ? '复核中' : '成绩未发布'}
                  </Tag>
                )}
              </div>
              <div className="exam-tree-card-actions">
                <Button type="link" size="small" onClick={() => go(cardLoc)}>
                  进入工作台
                </Button>
                <Button type="link" size="small" onClick={() => go({ ...cardLoc, section: 'template' })}>
                  制版工作台
                </Button>
                <Rename kind="groups" row={row} refresh={refresh} />
                <CardGrade group={row} grades={grades} statistics={statistics} onSaved={refresh} />
                <HierarchyDelete kind="groups" target={row} onDeleted={refresh} />
              </div>
            </div>
          )
        })}
      </div>
    )
  }

  return (
    <div>
      <div className="exam-tree-toolbar">
        <Space wrap>
          <Input
            allowClear
            prefix={<SearchOutlined />}
            placeholder="搜索科目、年级或题卡"
            value={keyword}
            onChange={e => setKeyword(e.target.value)}
            style={{ width: 260 }}
          />
          {allSubjectIds.length > 0 && !q && (
            <Button onClick={() => setOpenSubjects(allExpanded ? [] : allSubjectIds)}>
              {allExpanded ? '全部收起' : '全部展开'}
            </Button>
          )}
        </Space>
        <Space>
          <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreateSubjectOpen(true)}>
            新建科目
          </Button>
        </Space>
      </div>

      {!visibleSubjects.length ? (
        <Card>
          <Empty description={q ? '没有匹配的科目或题卡' : '当前考试项目还没有科目'}>
            {!q && (
              <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreateSubjectOpen(true)}>
                新建科目
              </Button>
            )}
          </Empty>
        </Card>
      ) : (
        <Collapse
          className="exam-tree-collapse"
          bordered={false}
          activeKey={effectiveOpenSubjects}
          onChange={keys => {
            if (!q) setOpenSubjects(Array.isArray(keys) ? keys.map(String) : [String(keys)])
          }}
          items={visibleSubjects.map(({ subject, gradeRows, gradeCount, totalCards, matchingUnits }) => ({
            key: subject.id,
            label: (
              <div className="exam-tree-subject-title">
                <span>{subject.name}</span>
                <span className="exam-tree-subject-meta">
                  {gradeCount} 个年级 · {totalCards} 份题卡
                </span>
              </div>
            ),
            extra: (
              <Space size={4} onClick={e => e.stopPropagation()}>
                <Button
                  type="link"
                  size="small"
                  icon={<PlusOutlined />}
                  disabled={!availableGrades.length}
                  onClick={() => openCreateCard(subject)}
                >
                  新建题卡
                </Button>
                <Rename kind="subjects" row={subject} refresh={refresh} />
                <HierarchyDelete kind="subjects" target={subject} onDeleted={refresh} />
              </Space>
            ),
            children: statistics && matchingUnits.length ? renderCards(subject, matchingUnits) : (statistics || !gradeRows.length) ? (
              <div className="exam-tree-empty-hint">
                <span>该科目下暂无题卡，点击右侧「新建题卡」并选择年级即可开始。</span>
                {availableGrades.length > 0 ? (
                  <Button size="small" type="primary" icon={<PlusOutlined />} onClick={() => openCreateCard(subject)}>
                    新建题卡
                  </Button>
                ) : (
                  <a href="#/people/grades">先去创建年级</a>
                )}
              </div>
            ) : (
              <div className="exam-tree-grades">
                <Collapse
                  className="exam-tree-grade-collapse"
                  bordered={false}
                  activeKey={gradeRows
                    .map(({ grade }) => `${subject.id}:${grade.id}`)
                    .filter(key => q || !closedGrades[key])}
                  onChange={keys => {
                    if (q) return
                    const openSet = new Set(Array.isArray(keys) ? keys.map(String) : [String(keys)])
                    setClosedGrades(prev => {
                      const next = { ...prev }
                      for (const { grade } of gradeRows) {
                        const k = `${subject.id}:${grade.id}`
                        next[k] = !openSet.has(k)
                      }
                      return next
                    })
                  }}
                  items={gradeRows.map(({ grade, cards }) => {
                    const gradeKey = `${subject.id}:${grade.id}`
                    const isUnassigned = grade.id === unassignedGrade
                    return {
                      key: gradeKey,
                      label: (
                        <div className="exam-tree-grade-title">
                          <span>{grade.name}</span>
                          {isUnassigned && <Tag color="warning">需设置年级</Tag>}
                          <Tag style={{ marginInlineEnd: 0 }}>{cards.length} 份题卡</Tag>
                        </div>
                      ),
                      extra: (
                        <Space size={4} onClick={e => e.stopPropagation()}>
                          {!isUnassigned && (
                            <Button
                              type="link"
                              size="small"
                              icon={<PlusOutlined />}
                              onClick={() => openCreateCard(subject, grade.id)}
                            >
                              新建题卡
                            </Button>
                          )}
                          {!isUnassigned && cards.length === 0 && (
                            <Popconfirm
                              title="移除该科目的年级关联？"
                              description="全局年级、班级和学生资料保留。"
                              onConfirm={() => void removeSubjectGrade(subject.id, grade.id)}
                            >
                              <Button type="link" size="small" danger>
                                移除年级
                              </Button>
                            </Popconfirm>
                          )}
                        </Space>
                      ),
                      children: !cards.length ? (
                        <div className="exam-tree-empty-hint">
                          <span>该年级下暂无题卡</span>
                          {!isUnassigned && (
                            <Button size="small" onClick={() => openCreateCard(subject, grade.id)}>
                              新建题卡
                            </Button>
                          )}
                        </div>
                      ) : (
                        renderCards(subject, cards, grade.id)
                      ),
                    }
                  })}
                />
              </div>
            ),
          }))}
        />
      )}

      <Modal
        title="新建科目"
        open={createSubjectOpen}
        onCancel={() => !busy && setCreateSubjectOpen(false)}
        onOk={() => subjectForm.submit()}
        confirmLoading={busy}
      >
        <Form form={subjectForm} layout="vertical" onFinish={createSubject}>
          <Form.Item name="name" label="科目名称" rules={[{ required: true, whitespace: true, message: '请选择或填写科目名称' }]}>
            <TagPicker
              allowCustom
              maxLength={100}
              options={subjectPresets.map(name => ({
                label: name,
                value: name,
                disabled: projectSubjects.some(s => s.name === name),
              }))}
              customPlaceholder="点击上方标签快速填充，或输入自定义科目"
            />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={createCardTarget ? `新建题卡 · ${createCardTarget.subject.name}` : '新建题卡'}
        open={!!createCardTarget}
        onCancel={() => !busy && setCreateCardTarget(null)}
        onOk={() => cardForm.submit()}
        confirmLoading={busy}
      >
        <Form form={cardForm} layout="vertical" onFinish={createCard}>
          <Form.Item name="name" label="题卡名称" rules={[{ required: true, whitespace: true, message: '请填写题卡名称' }]}>
            <Input maxLength={100} placeholder="如：高一数学答题卡" />
          </Form.Item>
          {statistics ? <StatisticsGroupFields grades={availableGrades} />
            : <Form.Item name="grade_id" label="所属年级" rules={[{ required: true, message: '请选择所属年级' }]}>
            <TagPicker
              options={availableGrades.map(g => ({ label: g.name, value: g.id, color: gradeColor(g.name) }))}
              emptyText={<a href="#/people/grades">请先创建年级</a>}
            />
          </Form.Item>}
          <Form.Item name="template_creation" label="制卡方式">
            <TemplateCreationField />
          </Form.Item>
          {!statistics && <CardConversionFields projectId={project.id} />}
        </Form>
      </Modal>
    </div>
  )
}

function ProjectStatistics({ project, go, reload }: {
  project: Row
  go: (value: ExamLocation) => void
  reload: () => Promise<unknown>
}) {
  return (
    <StatisticsOverviewPanel
      project={project}
      onOpenCard={card => go({
        projectId: project.id,
        subjectId: card.subject_id,
        groupId: card.group_id,
      })}
      onReload={reload}
    />
  )
}

export function Exams({ location, navigate }: { location: ExamLocation; navigate: (path: string, replace?: boolean) => void }) {
  const returnToTemplateList = useRef<(() => void) | null>(null)
  const projects = useResource<Row[]>('/projects', [])
  const schoolTags = useResource<Row[]>('/tags?category=school', [])
  const subjects = useResource<Row[]>('/subjects', [])
  const groups = useResource<Row[]>('/groups', [])
  const grades = useResource<Row[]>('/grades', [])
  const backgroundJobs = useResource<Row[]>('/jobs', [])
  const [statusFilter, setStatusFilter] = useState<ProjectFilter>('in_progress')
  const [schoolFilter, setSchoolFilter] = useState('')
  const [schoolEditProject, setSchoolEditProject] = useState<Row | null>(null)
  const [editingSchools, setEditingSchools] = useState<string[]>([])
  const [savingSchools, setSavingSchools] = useState(false)
  const { message } = App.useApp()

  const ready = projects.loaded && subjects.loaded && groups.loaded && grades.loaded
  const { project, subject, group, invalid } = resolveExam(location, projects.data, subjects.data, groups.data)
  const { user } = useReviewWorkspace()
  const recentKey = `omp-recent-exams:${user.id}`
  const [recent, setRecent] = useState<string[]>([])

  useEffect(() => {
    if (!ready || invalid) return
    if (project) rememberExamContext({ projectId: project.id, ...(group ? { groupId: group.id } : {}) })
  }, [ready, invalid, project?.id, group?.id])

  useEffect(() => {
    let ids: string[] = []
    try {
      const stored = JSON.parse(localStorage.getItem(recentKey) || '[]')
      if (Array.isArray(stored)) ids = stored.filter((id: unknown) => typeof id === 'string')
    } catch {}
    if (ready && project && !invalid) {
      ids = [project.id, ...ids.filter(id => id !== project.id)].slice(0, 5)
      try {
        localStorage.setItem(recentKey, JSON.stringify(ids))
      } catch {}
    }
    setRecent(ids)
  }, [ready, recentKey, project?.id, invalid])

  const recentProjects = recent.flatMap(id => projects.data.filter(p => p.id === id))
  const schoolTagOptions = [
    ...new Set([
      ...schoolTags.data.filter(t => t.category === 'school').map(t => String(t.name)),
      ...projects.data.flatMap(p => (Array.isArray(p.school_tags) ? p.school_tags.map(String) : [])),
    ].filter(Boolean)),
  ].sort().map(name => ({ value: name, label: name }))
  const schoolScopedProjects = schoolFilter
    ? projects.data.filter(p => Array.isArray(p.school_tags) && p.school_tags.includes(schoolFilter))
    : projects.data
  const isInProgressProject = (p: Row) =>
    (p.exam_status || 'in_progress') === 'in_progress' || (p.exam_status === 'completed' && !!p.recently_completed)
  const statusCounts = {
    in_progress: schoolScopedProjects.filter(isInProgressProject).length,
    pending_review: schoolScopedProjects.filter(p => (p.exam_status || 'in_progress') === 'pending_review').length,
    completed: schoolScopedProjects.filter(p => (p.exam_status || 'in_progress') === 'completed').length,
    all: schoolScopedProjects.length,
  }
  const filteredProjects = {
    ...projects,
    data: schoolScopedProjects.filter(p => {
      if (statusFilter === 'all') return true
      if (statusFilter === 'in_progress') return isInProgressProject(p)
      return (p.exam_status || 'in_progress') === statusFilter
    }),
  }

  const returnKey = `omp-designer-return:${location.groupId}`
  const go = (value: ExamLocation) => {
    if (value.section === 'template' && location.section !== 'template') {
      sessionStorage.setItem(returnKey, JSON.stringify({ location, scrollY: window.scrollY }))
    }
    navigate(examPath(value))
  }

  useEffect(() => {
    if (!ready || location.section === 'template') return
    try {
      const stored = JSON.parse(sessionStorage.getItem(returnKey) || 'null')
      if (stored && examPath(stored.location) === examPath(location)) {
        requestAnimationFrame(() => window.scrollTo(0, stored.scrollY))
        sessionStorage.removeItem(returnKey)
      }
    } catch {}
  }, [ready, location])

  const gradeId = location.gradeId
  const grade = subject ? subjectGrades(subject, groups.data, grades.data).find(g => g.id === gradeId) : undefined
  const base = { projectId: project?.id, subjectId: subject?.id, gradeId, groupId: group?.id }
  const error = projects.error || subjects.error || groups.error || grades.error
  const refresh = async () => {
    await Promise.all([projects.reload(), subjects.reload(), groups.reload(), grades.reload()])
  }
  const statistics = project?.category === 'statistics'
  const canonical = !!group && (statistics ? !!gradeId : !gradeId || (gradeId === unassignedGrade && !!group.grade_id))

  useEffect(() => {
    if (ready && canonical && project && subject && group) {
      navigate(examPath({ ...location, projectId: project.id, subjectId: subject.id,
        gradeId: statistics ? undefined : group.grade_id || unassignedGrade }), true)
    }
  }, [ready, canonical, group?.id, group?.grade_id, gradeId, statistics])

  if (error && (!ready || (invalid && !canonical))) return <ErrorNotice error={error} retry={refresh} />
  if (!ready || canonical) {
    return (
      <div className="workspace-loading">
        <Spin />
      </div>
    )
  }
  if (invalid) {
    return (
      <Card>
        <Empty description="该考试位置不存在或已不可访问">
          <Button onClick={() => go({})}>返回考试项目</Button>
        </Empty>
      </Card>
    )
  }
  if (statistics && project.statistics_group_id) {
    return <StatisticsWorkspace project={project} back={() => go({})} />
  }

  const back: ExamLocation = group
    ? { projectId: project!.id, ...(statistics ? { subjectId: subject!.id } : {}) }
    : grade
      ? { projectId: project!.id, subjectId: subject!.id }
      : subject
        ? { projectId: project!.id }
        : {}

  const crumbs = [
    { title: <a href={examPath()}>考试项目</a> },
    ...(project ? [{ title: <a href={examPath({ projectId: project.id })}>{project.name}</a> }] : []),
    ...(subject ? [{ title: <a href={examPath({ projectId: project!.id, subjectId: subject.id })}>{subject.name}</a> }] : []),
    ...(grade ? [{ title: <a href={examPath({ projectId: project!.id, subjectId: subject!.id, gradeId })}>{grade.name}</a> }] : []),
    ...(group ? [{ title: cardName(group, subject) }] : []),
  ]

  if (group && location.section === 'template') {
    const changeVersion = (versionId?: string, replace?: boolean) =>
      navigate(examPath({ ...base, section: 'template', versionId }), replace)
    return (
      <div className="template-design-page">
        <header className="template-context">
          <Button
            icon={<ArrowLeftOutlined />}
            onClick={() => {
              if (location.versionId) {
                if (returnToTemplateList.current) returnToTemplateList.current()
                else changeVersion()
                return
              }
              let target: ExamLocation = { ...base, section: 'overview' }
              try {
                const saved = JSON.parse(sessionStorage.getItem(returnKey) || 'null')
                if (saved?.location?.groupId === group.id && saved.location.section !== 'template') target = saved.location
              } catch {}
              go(target)
            }}
          >
            {location.versionId ? '返回版式列表' : '返回工作台'}
          </Button>
          <Breadcrumb items={[...crumbs, { title: '制版工作台' }]} />
          <Space style={{ marginInlineStart: 'auto' }}>
            {group.frozen && !statistics && !project?.scans_purged && (
              <a href={examPath({ ...base, section: 'results' })} target="_blank" rel="noopener noreferrer">
                在新标签页打开成绩复核
              </a>
            )}
            <WorkspaceNotificationButton compact onlyWhenActive />
          </Space>
        </header>
        <TemplateEditor key={group.id} groupId={group.id} statistics={statistics}
          versionId={location.versionId} onVersionChange={changeVersion} returnToListRef={returnToTemplateList} />
      </div>
    )
  }

  const children = groups.data.filter(g => g.subject_id === subject?.id && (statistics && !gradeId || groupInGrade(g, gradeId)))
  const cardLocation = (row: Row) => ({ ...base, gradeId: statistics ? undefined : gradeId, groupId: row.id })
  const enterCard = (row: Row) => go(cardLocation(row))
  const cardStatusText = (row: Row) => statistics ? (row.frozen ? '收集已结束' : '收集中') : (row.frozen ? '成绩已发布' : row.reopened_at && row.published_at ? '成绩复核中' : '成绩未发布')
  const cardColumns = [
    {
      title: '题卡名称',
      dataIndex: 'name',
      render: (_: string, row: Row) => <a href={examPath(cardLocation(row))}>{cardName(row, subject)}</a>,
    },
    ...(statistics ? [{ title: '适用年级', render: (_: unknown, row: Row) => <Space size={4} wrap><StatisticsGradeTags group={row} grades={grades.data} /></Space> }] : []),
    { title: '版式', render: (_: unknown, row: Row) => (row.template_id ? '已发布' : '待设计') },
    { title: '应考名单', render: (_: unknown, row: Row) => (row.roster_mode === 'selected' ? '指定名单' : row.roster_mode === 'open' ? '开放扫入' : row.grade_id ? '年级全体' : '开放扫入') },
    ...(statistics ? [{
      title: '收集状态',
      render: (_: unknown, row: Row) => (
        <Tag color={row.frozen ? 'green' : 'processing'}>
          {row.frozen ? '收集已结束' : '收集中'}
        </Tag>
      ),
    }] : [{
      title: '赋分',
      render: (_: unknown, row: Row) =>
        row.conversion_id && row.conversion_mode !== 'none' ? <Tag color="blue">已启用</Tag> : <Tag>不赋分</Tag>,
    },
    {
      title: '成绩',
      render: (_: unknown, row: Row) => (
        <Tag color={row.frozen ? 'green' : row.reopened_at && row.published_at ? 'blue' : 'default'}>
          {row.frozen ? '已发布' : row.reopened_at && row.published_at ? '复核中' : '未发布'}
        </Tag>
      ),
    }]),
    {
      title: '操作',
      className: 'row-actions',
      render: (_: unknown, row: Row) => (
        <Space>
          <Rename kind="groups" row={row} refresh={refresh} />
          <CardGrade
            group={row}
            grades={grades.data}
            statistics={statistics}
            onSaved={async () => {
              await refresh()
              go({ projectId: project!.id, subjectId: subject!.id })
            }}
          />
          <HierarchyDelete kind="groups" target={row} onDeleted={refresh} />
        </Space>
      ),
    },
  ]

  return (
    <div className="exam-workspace">
      <ErrorNotice error={error} retry={refresh} />
      {project && (
        <header className="workspace-header-bar">
          <Breadcrumb items={crumbs} />
          <div className="workspace-heading">
            <div className="workspace-heading-main">
              <Button
                type="text"
                size="small"
                className="hierarchy-back"
                icon={<ArrowLeftOutlined />}
                aria-label={group ? '返回题卡列表' : grade ? '返回年级列表' : subject ? '返回科目列表' : '返回考试项目'}
                onClick={() => go(back)}
              />
              <Title level={3} className="workspace-heading-title">
                {group ? cardName(group, subject) : grade?.name || subject?.name || project.name}
              </Title>
              {!subject && <ExamStatusTag row={project} />}
              <Text className="workspace-heading-meta">
                {group
                  ? [subject!.name, grade?.name, cardStatusText(group)].filter(Boolean).join(' · ')
                  : grade
                    ? `${children.length} 份题卡`
                    : subject
                      ? (statistics ? `${children.length} 份题卡` : `${subjectGrades(subject, groups.data).length} 个年级`)
                      : `${subjects.data.filter(s => s.project_id === project.id).length} 门科目`}
              </Text>
              {group && statistics && <Space wrap size={4}><StatisticsGradeTags group={group} grades={grades.data} /></Space>}
            </div>
            <Space size={4}>
              {!subject && <ExamStatusMenu row={project} refresh={refresh} />}
              {!grade || group ? (
                <HierarchyDelete
                  kind={group ? 'groups' : subject ? 'subjects' : 'projects'}
                  target={group || subject || project}
                  onDeleted={async () => {
                    navigate(examPath(back), true)
                    await refresh()
                  }}
                />
              ) : null}
            </Space>
          </div>
        </header>
      )}

      {!project ? (
        <Tabs
          items={[
            {
              key: 'projects',
              label: '考试项目',
              children: (
                <>
                  {recentProjects.length > 0 && (
                    <section className="recent-exams-panel" aria-label="最近项目">
                      <div className="recent-exams-header">
                        <span className="recent-exams-title">最近项目</span>
                        <Button
                          type="text"
                          size="small"
                          onClick={() => {
                            try {
                              localStorage.removeItem(recentKey)
                            } catch {}
                            setRecent([])
                          }}
                        >
                          清除记录
                        </Button>
                      </div>
                      <div className="recent-exams-grid">
                        {recentProjects.map(p => {
                          const projectSubjects = subjects.data.filter(s => s.project_id === p.id)
                          const subjectIds = new Set(projectSubjects.map(s => s.id))
                          const cardCount = groups.data.filter(g => subjectIds.has(g.subject_id)).length
                          return (
                            <button
                              type="button"
                              key={p.id}
                              className="recent-exam-card"
                              onClick={() => go({ projectId: p.id })}
                            >
                              <div className="recent-exam-card-head">
                                <span className="recent-exam-card-name" title={p.name}>
                                  {p.name}
                                </span>
                                <Tag
                                  color={p.exam_status === 'completed' ? 'default' : p.exam_status === 'pending_review' ? 'warning' : 'processing'}
                                  style={{ marginInlineEnd: 0 }}
                                >
                                  {p.exam_status === 'completed' ? '已完成' : p.exam_status === 'pending_review' ? '等待审查' : '进行中'}
                                </Tag>
                              </div>
                              <div className="recent-exam-card-meta">
                                <span className="numeric-cell">
                                  {projectSubjects.length} 门科目 · {cardCount} 份题卡
                                  {Array.isArray(p.school_tags) && p.school_tags.length > 0 ? ` · ${p.school_tags.join('、')}` : ''}
                                  {p.created_at ? ` · ${new Date(p.created_at * 1000).toLocaleDateString()}` : ''}
                                </span>
                                <RightOutlined className="recent-exam-card-arrow" />
                              </div>
                            </button>
                          )
                        })}
                      </div>
                    </section>
                  )}
                  <EntityTable
                    path="/projects"
                    title="考试项目"
                    hideTitle
                    extra={
                      <Space wrap>
                        <Select
                          allowClear
                          aria-label="按学校筛选"
                          placeholder="全部学校"
                          style={{ minWidth: 140 }}
                          value={schoolFilter || undefined}
                          options={schoolTagOptions}
                          onChange={val => setSchoolFilter(val || '')}
                        />
                        <Segmented<ProjectFilter>
                          aria-label="考试状态"
                          value={statusFilter}
                          onChange={setStatusFilter}
                          options={[
                            { value: 'in_progress', label: `进行中 (${statusCounts.in_progress})` },
                            { value: 'pending_review', label: `等待审查 (${statusCounts.pending_review})` },
                            { value: 'completed', label: `已完成 (${statusCounts.completed})` },
                            { value: 'all', label: `全部 (${statusCounts.all})` },
                          ]}
                        />
                      </Space>
                    }
                    creationFields={
                      <>
                        <Form.Item name="category" label="项目类别" initialValue="exam">
                          <Radio.Group>
                            <Radio.Button value="exam">考试</Radio.Button>
                            <Radio.Button value="statistics">统计</Radio.Button>
                          </Radio.Group>
                        </Form.Item>
                        <Form.Item name="school_tags" label="所属学校">
                          <Select
                            mode="tags"
                            allowClear
                            placeholder="选择或输入学校名称（可多选，用于联考或跨模块筛选）"
                            options={schoolTagOptions}
                            tokenSeparators={[',', '，', '、']}
                          />
                        </Form.Item>
                        <Form.Item name="catalog_ids" label="同时创建科目"><CatalogPicker /></Form.Item>
                      </>
                    }
                    fields={[{ name: 'name', label: '考试名称' }]}
                    resource={filteredProjects}
                    onEnter={row => go({ projectId: row.id })}
                    onCreated={async row => {
                      await Promise.all([refresh(), schoolTags.reload()])
                      if (row) go({ projectId: row.id })
                    }}
                    columns={[
                      {
                        title: '项目名称',
                        dataIndex: 'name',
                        render: (name: string, row: Row) => <Space><a href={examPath({ projectId: row.id })}>{name}</a>{row.category === 'statistics' && <Tag>统计</Tag>}</Space>,
                      },
                      {
                        title: '所属学校',
                        dataIndex: 'school_tags',
                        render: (tags: unknown) =>
                          Array.isArray(tags) && tags.length ? (
                            <Space size={4} wrap>
                              {tags.map(t => (
                                <Tag key={String(t)} color="blue" style={{ marginInlineEnd: 0 }}>
                                  {String(t)}
                                </Tag>
                              ))}
                            </Space>
                          ) : (
                            <Typography.Text type="secondary">未绑定</Typography.Text>
                          ),
                      },
                      { title: '科目', render: (_: unknown, row: Row) => `${subjects.data.filter(s => s.project_id === row.id).length} 门` },
                      {
                        title: '创建时间',
                        dataIndex: 'created_at',
                        width: 170,
                        render: (v: number | null | undefined) => (v ? new Date(v * 1000).toLocaleString() : '—'),
                      },
                      {
                        title: '后台任务',
                        render: (_: unknown, row: Row) => {
                          const jobs = backgroundJobs.data.filter(
                            j => j.project_id === row.id && ['pending', 'running', 'failed'].includes(j.status),
                          )
                          return jobs.length ? (
                            <Space direction="vertical" size={4}>
                              {jobs.map(j => {
                                const detail = jobDetailText(j)
                                return (
                                  <Tooltip key={j.id} title={detail}>
                                    <Tag color={jobStatusColor(j.status)} style={{ marginInlineEnd: 0 }}>
                                      {jobKindLabel(j.kind)} · {jobStatusLabel(j.status)}
                                    </Tag>
                                  </Tooltip>
                                )
                              })}
                            </Space>
                          ) : (
                            '—'
                          )
                        },
                      },
                      { title: '考试状态', render: (_: unknown, row: Row) => <ExamStatusTag row={row} /> },
                      {
                        title: '操作',
                        className: 'row-actions',
                        render: (_: unknown, row: Row) => (
                          <Space>
                            <Rename kind="projects" row={row} refresh={refresh} />
                            <Button
                              onClick={() => {
                                setSchoolEditProject(row)
                                setEditingSchools(Array.isArray(row.school_tags) ? row.school_tags.map(String) : [])
                              }}
                            >
                              所属学校
                            </Button>
                            <ExamStatusMenu row={row} refresh={refresh} />
                            <HierarchyDelete kind="projects" target={row} onDeleted={refresh} />
                          </Space>
                        ),
                      },
                    ]}
                  />
                  <Modal
                    title={`设置所属学校 · ${schoolEditProject?.name || ''}`}
                    open={!!schoolEditProject}
                    confirmLoading={savingSchools}
                    onCancel={() => setSchoolEditProject(null)}
                    onOk={async () => {
                      if (!schoolEditProject) return
                      setSavingSchools(true)
                      try {
                        await send(`/projects/${schoolEditProject.id}/school-tags`, { school_tags: editingSchools }, 'PUT')
                        await Promise.all([refresh(), schoolTags.reload()])
                        setSchoolEditProject(null)
                        message.success('已保存项目所属学校')
                      } catch (e) {
                        message.error((e as Error).message)
                      } finally {
                        setSavingSchools(false)
                      }
                    }}
                  >
                    <Space direction="vertical" size={8} style={{ width: '100%' }}>
                      <Typography.Text type="secondary">
                        支持绑定一所或多所学校（适用于单校统考或校际联考）；未在列表中出现的学校可直接输入回车添加。
                      </Typography.Text>
                      <Select
                        mode="tags"
                        allowClear
                        style={{ width: '100%' }}
                        placeholder="选择或输入所属学校"
                        value={editingSchools}
                        options={schoolTagOptions}
                        tokenSeparators={[',', '，', '、']}
                        onChange={vals => setEditingSchools(vals.map(String))}
                      />
                    </Space>
                  </Modal>
                    {projects.data.length > 0 && !filteredProjects.data.length && (
                    <Alert
                      style={{ marginTop: 12 }}
                      type="info"
                      showIcon
                      message="此筛选条件下暂无考试项目"
                      action={
                        <Button size="small" onClick={() => { setStatusFilter('all'); setSchoolFilter('') }}>
                          查看全部考试项目
                        </Button>
                      }
                    />
                  )}
                </>
              ),
            },
            { key: 'catalog', label: '题卡索引', children: <ExamCatalog /> },
          ]}
        />
      ) : group ? (
        <GroupWorkspace
          key={group.id}
          group={group}
          project={project}
          section={location.section || 'overview'}
          onSection={(section, tab) => go({ ...base, section, exceptionTab: section === 'exceptions' ? tab : undefined })}
          exceptionTab={location.exceptionTab}
          scanTab={location.scanTab || 'capture'}
          onScanTab={tab => go({ ...base, section: 'scans', scanTab: tab === 'correct' ? 'correct' : undefined })}
          sections={groupSections}
          renderTemplateEditor={id => <TemplateEditor key={id} groupId={id} statistics={statistics} />}
        />
      ) : grade ? (
        <ScopedWorkspace
          project={project}
          subject={subject!}
          gradeId={gradeId}
          section={statistics && location.section === 'conversions' ? undefined : location.section}
          onSection={section => go({ projectId: project.id, subjectId: subject!.id, gradeId, section })}
          onReload={refresh}
        >
          {grade.id === unassignedGrade ? (
            <Card title="待设置年级的题卡">
              <Table
                rowKey="id"
                dataSource={children}
                columns={cardColumns}
                onRow={row => rowNavigation(() => enterCard(row), cardName(row, subject))}
              />
            </Card>
          ) : (
            <EntityTable
              key={subject!.id + grade.id}
              path="/groups"
              title="题卡"
              hideTitle
              resource={statistics ? { ...groups, data: children } : groups}
              allowImport={false}
              scope={statistics ? { subject_id: subject!.id } : { subject_id: subject!.id, grade_id: grade.id }}
              fields={[{ name: 'name', label: '题卡名称' }]}
              creationFields={statistics ? <>
                <StatisticsGroupFields grades={grades.data} initialValue={[grade.id]} />
                <Form.Item name="template_creation" label="制卡方式" initialValue="native"><TemplateCreationField /></Form.Item>
              </> : <CardConversionFields projectId={project.id} />}
              createRecord={statistics ? createCardRecord : undefined}
              onEnter={enterCard}
              onCreated={async row => {
                await refresh()
                const cards = createdCards(row)
                if (cards.length === 1) {
                  const created = cards[0]
                  go(statistics ? cardLocation(created) : { ...base, gradeId: groupInGrade(created, grade.id) ? grade.id : created.grade_id || unassignedGrade, groupId: created.id })
                } else if (cards.length > 1) go({ projectId: project.id, subjectId: subject!.id })
              }}
              columns={cardColumns}
            />
          )}
        </ScopedWorkspace>
      ) : subject ? (
        <ScopedWorkspace
          project={project}
          subject={subject}
          section={statistics && location.section === 'conversions' ? undefined : location.section}
          onSection={section => go({ projectId: project.id, subjectId: subject.id, section })}
          onReload={refresh}
        >
          {statistics ? <EntityTable
            key={subject.id}
            path="/groups"
            title="题卡"
            hideTitle
            resource={{ ...groups, data: children }}
            allowImport={false}
            scope={{ subject_id: subject.id }}
            fields={[{ name: 'name', label: '题卡名称' }]}
            creationFields={<>
              <StatisticsGroupFields grades={grades.data} />
              <Form.Item name="template_creation" label="制卡方式" initialValue="native"><TemplateCreationField /></Form.Item>
            </>}
            createRecord={createCardRecord}
            onEnter={enterCard}
            onCreated={async row => { await refresh(); const cards=createdCards(row); if (cards.length === 1) enterCard(cards[0]) }}
            columns={cardColumns}
          /> : <SubjectGrades
            subject={subject}
            groups={groups.data}
            grades={grades.data}
            statistics={statistics}
            onEnter={id => go({ ...base, gradeId: id })}
            refresh={refresh}
          />}
        </ScopedWorkspace>
      ) : (
        <Tabs
          activeKey={statistics && location.section === 'conversions' ? 'subjects' : location.section || 'subjects'}
          onChange={section => go({ projectId: project.id, section })}
          items={[
            {
              key: 'subjects',
              label: '科目与题卡',
              children: (
                <ProjectCollapsibleTree
                  key={project.id}
                  project={project}
                  subjects={subjects.data}
                  groups={groups.data}
                  grades={grades.data}
                  go={go}
                  refresh={refresh}
                />
              ),
            },
            { key: 'sheets', label: '答题卡查询', children: <SheetLookup key={project.id} projectId={project.id} /> },
            ...(statistics ? [{ key: 'summary', label: '统计总览', children: <ProjectStatistics key={project.id} project={project}
              go={go} reload={refresh} /> }]
              : [{ key: 'summary', label: '成绩总览', children: <Results key={project.id} admin projectId={project.id} /> },
            {
              key: 'conversions',
              label: '赋分方案',
              children: (
                <Space direction="vertical" size={16} style={{ width: '100%' }}>
                  {user.role === 'admin' && (
                    <ScopeConversionPanel
                      projectId={project.id}
                      kind="projects"
                      targetId={project.id}
                      scopeTitle="项目默认赋分设置"
                      onChanged={refresh}
                    />
                  )}
                  <Conversions projectId={project.id} systemAdmin={user.role === 'admin'} />
                </Space>
              ),
            }]),
            { key: 'storage', label: '存储设置', children: <ProjectStorage project={project} onSaved={refresh} /> },
            { key: 'archives', label: '文件管理', children: <ArchiveManager projectId={project.id} /> },
          ]}
        />
      )}
    </div>
  )
}
