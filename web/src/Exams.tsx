import { bjtDate, bjtDateTime } from './beijingTime'
import { useEffect, useRef, useState } from 'react'
import { ArrowLeftOutlined, RightOutlined } from '@ant-design/icons'
import { Alert, App, Breadcrumb, Card, Divider, Empty, Form, Input, Modal, Radio, Segmented, Select, Space, Spin, Tabs, Tag, Tooltip, Typography } from 'antd'
import { Button } from './Button'
import { CardWorkspace } from './CardWorkspace'
import { ScopeConversionPanel } from './ConversionWorkspace'
import { CatalogPicker } from './Electives'
import { EntityTable, ErrorNotice } from './EntityTable'
import { ExamCatalog } from './ExamCatalog'
import { ExamName } from './ExamName'
import {
  CardGrade,
  ExamStatusMenu,
  ExamStatusTag,
  Rename,
  StatisticsOverviewPanel,
} from './ExamWorkspaces'
import { HierarchyDelete, useHierarchyDelete } from './HierarchyDelete'
import { ListActionButton, ListActionGroup } from './ListActions'
import { ProjectCardTree } from './ProjectCardTree'
import { useReviewWorkspace } from './ReviewWorkspace'
import { gradeColor } from './SchoolTags'
import { WorkspaceNotificationButton } from './WorkspaceNotifications'
import {
  cardName,
  examPath,
  groupGradeIds,
  groupSections,
  rememberExamContext,
  resolveExam,
  subjectGrades,
  unassignedGrade,
  type ExamLocation,
} from './examNavigation'
import { jobDetailText, jobKindLabel, jobStatusColor, jobStatusLabel } from './jobDisplay'
import { loadPage } from './loadPage'
import type { ProjectFilter } from './reviewProjects'
import { announceChanges, send, useResource, type Row } from './api'
import './cardFlow.css'

const ArchiveManager = loadPage(() => import('./ArchiveManager').then(module => ({ default: module.ArchiveManager })))
const Conversions = loadPage(() => import('./Conversions').then(module => ({ default: module.Conversions })))
const ProjectStorage = loadPage(() => import('./StorageConnections').then(module => ({ default: module.ProjectStorage })))
const Results = loadPage(() => import('./Results').then(module => ({ default: module.Results })))
const SheetLookup = loadPage(() => import('./SheetLookup').then(module => ({ default: module.SheetLookup })))
const StatisticsWorkspace = loadPage(() => import('./StatisticsWorkspace').then(module => ({ default: module.StatisticsWorkspace })))
const TemplateEditor = loadPage(() => import('./TemplateEditor').then(module => ({ default: module.TemplateEditor })))

const { Title, Text } = Typography

function StatisticsGradeTags({ group, grades }: { group: Row; grades: Row[] }) {
  return (
    <>
      {groupGradeIds(group).map(id => {
        const name = grades.find(grade => grade.id === id)?.name || (id === group.grade_id ? group.grade_name : '')
        return name ? (
          <Tag key={id} color={gradeColor(name)} style={{ marginInlineEnd: 0 }}>
            {name}
          </Tag>
        ) : null
      })}
    </>
  )
}

function ProjectStatistics({
  project,
  go,
  reload,
}: {
  project: Row
  go: (value: ExamLocation) => void
  reload: () => Promise<unknown>
}) {
  return (
    <StatisticsOverviewPanel
      project={project}
      onOpenCard={card =>
        go({
          projectId: project.id,
          subjectId: card.subject_id,
          groupId: card.group_id,
        })
      }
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
  const [editingProject, setEditingProject] = useState<Row | null>(null)
  const [editingName, setEditingName] = useState('')
  const [editingSchools, setEditingSchools] = useState<string[]>([])
  const [editingStatusMode, setEditingStatusMode] = useState<'auto' | 'in_progress' | 'pending_review' | 'completed'>('auto')
  const [savingProject, setSavingProject] = useState(false)
  const { message } = App.useApp()

  const ready = projects.loaded && subjects.loaded && groups.loaded && grades.loaded
  const { project, subject, group, invalid } = resolveExam(location, projects.data, subjects.data, groups.data)
  const { user } = useReviewWorkspace()
  const recentKey = `omp-recent-exams:${user.id}`
  const [recent, setRecent] = useState<string[]>([])

  const error = projects.error || subjects.error || groups.error || grades.error
  const refresh = async () => {
    await Promise.all([projects.reload(), subjects.reload(), groups.reload(), grades.reload()])
  }
  const { openDelete: openProjectDelete, busy: deletingProject, modal: projectDeleteModal } = useHierarchyDelete(async () => {
    await refresh()
  })

  useEffect(() => {
    if (!editingProject || !projects.loaded) return
    const latest = projects.data.find(p => p.id === editingProject.id)
    if (!latest) setEditingProject(null)
    else if (latest !== editingProject) setEditingProject(latest)
  }, [editingProject, projects.loaded, projects.data])

  function openProjectEditor(row: Row) {
    setEditingProject(row)
    setEditingName(String(row.name || ''))
    setEditingSchools(Array.isArray(row.school_tags) ? row.school_tags.map(String) : [])
    const mode = row.exam_status_mode
    setEditingStatusMode(
      mode === 'in_progress' || mode === 'pending_review' || mode === 'completed' ? mode : 'auto',
    )
  }

  async function saveProjectEditor() {
    if (!editingProject || savingProject) return
    const trimmedName = editingName.trim()
    if (!trimmedName) {
      message.warning('请填写项目名称')
      return
    }
    const prevName = String(editingProject.name || '').trim()
    const prevSchools = Array.isArray(editingProject.school_tags) ? editingProject.school_tags.map(String) : []
    const prevStatusMode = editingProject.exam_status_mode || 'auto'
    const nameChanged = trimmedName !== prevName
    const schoolsChanged = JSON.stringify(editingSchools) !== JSON.stringify(prevSchools)
    const statusChanged = editingStatusMode !== prevStatusMode
    if (!nameChanged && !schoolsChanged && !statusChanged) {
      setEditingProject(null)
      return
    }
    setSavingProject(true)
    try {
      const payload: Record<string, unknown> = {
        name: trimmedName,
        school_tags: editingSchools,
        ...(statusChanged ? { exam_status_mode: editingStatusMode } : {}),
      }
      await send(`/projects/${editingProject.id}`, payload, 'PUT')
      announceChanges(['projects', 'exam-catalog', 'review-projects'])
      await Promise.all([refresh(), schoolTags.reload()])
      setEditingProject(null)
      message.success('项目设置已保存')
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setSavingProject(false)
    }
  }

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
    ...new Set(
      [
        ...schoolTags.data.filter(t => t.category === 'school').map(t => String(t.name)),
        ...projects.data.flatMap(p => (Array.isArray(p.school_tags) ? p.school_tags.map(String) : [])),
      ].filter(Boolean),
    ),
  ]
    .sort()
    .map(name => ({ value: name, label: name }))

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
  const statistics = project?.category === 'statistics'
  const canonical = !!group && (statistics ? !!gradeId : !gradeId || (gradeId === unassignedGrade && !!group.grade_id))

  // Keep card canonical URLs clean, and fold legacy subject/grade routes into the unified project tree.
  const foldLegacyScope = !!project && !!subject && !group && !invalid && location.section !== 'conversions'
  useEffect(() => {
    if (ready && canonical && project && subject && group) {
      navigate(
        examPath({
          ...location,
          projectId: project.id,
          subjectId: subject.id,
          gradeId: statistics ? undefined : group.grade_id || unassignedGrade,
        }),
        true,
      )
    } else if (ready && foldLegacyScope && project && subject) {
      if (location.section === 'results') {
        navigate(examPath({ projectId: project.id, section: 'summary' }), true)
        return
      }
      try {
        const key = `omp-exam-tree-open:${project.id}`
        const current = JSON.parse(sessionStorage.getItem(key) || '[]')
        const list = Array.isArray(current) ? current.filter((id: unknown): id is string => typeof id === 'string') : []
        if (!list.includes(subject.id)) {
          sessionStorage.setItem(key, JSON.stringify([...list, subject.id]))
        }
      } catch {}
      navigate(examPath({ projectId: project.id }), true)
    }
  }, [ready, canonical, foldLegacyScope, group?.id, group?.grade_id, gradeId, statistics, project?.id, subject?.id, location.section])

  if (error && (!ready || (invalid && !canonical))) return <ErrorNotice error={error} retry={refresh} />
  if (!ready || canonical || foldLegacyScope) {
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

  const back: ExamLocation = project ? (group ? { projectId: project.id } : {}) : {}

  const crumbs = [
    { title: <a href={examPath()}>考试项目</a> },
    ...(project ? [{ title: group ? <a href={examPath({ projectId: project.id })}><ExamName name={project.name} id={project.id} /></a> : project.name }] : []),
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
                if (saved?.location?.groupId === group.id && saved.location.section !== 'template') {
                  target = { ...saved.location, gradeId: base.gradeId }
                }
              } catch {}
              go(target)
            }}
          >
            {location.versionId ? '返回版式列表' : '返回工作台'}
          </Button>
          <Breadcrumb items={[...crumbs, { title: '制版工作台' }]} />
          <Space style={{ marginInlineStart: 'auto' }}>
            {!statistics && !location.versionId && (
              <Button size="small" onClick={() => go({ ...base, section: 'answers' })}>
                答案设置
              </Button>
            )}
            {group.frozen && !statistics && !project?.scans_purged && (
              <a href={examPath({ ...base, section: 'results' })} target="_blank" rel="noopener noreferrer">
                在新标签页打开成绩复核
              </a>
            )}
            <WorkspaceNotificationButton compact onlyWhenActive />
          </Space>
        </header>
        <TemplateEditor
          key={group.id}
          groupId={group.id}
          subjectName={subject?.name}
          statistics={statistics}
          versionId={location.versionId}
          onVersionChange={changeVersion}
          returnToListRef={returnToTemplateList}
          onOpenAnswers={!statistics ? () => go({ ...base, section: 'answers' }) : undefined}
          onOpenScans={() => go({ ...base, section: 'scans' })}
        />
      </div>
    )
  }

  const cardStatusText = (row: Row) =>
    statistics
      ? row.frozen
        ? '收集已结束'
        : '收集中'
      : row.frozen
        ? '成绩已发布'
        : row.reopened_at && row.published_at
          ? '成绩复核中'
          : '成绩未发布'

  const legacyConversionTarget =
    project && subject && !group && location.section === 'conversions'
      ? { subjectId: subject.id, gradeId }
      : null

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
                aria-label={group ? '返回项目科目与题卡' : '返回考试项目'}
                onClick={() => go(back)}
              />
              <Title level={3} className="workspace-heading-title">
                {group ? cardName(group, subject) : <ExamName name={project.name} id={project.id} />}
              </Title>
              {!group && <ExamStatusTag row={project} />}
              {group && subject && (
                <Space size={6} wrap>
                  <Tag style={{ marginInlineEnd: 0 }}>{subject.name}</Tag>
                  {grade && !statistics && (
                    <Tag color={grade.id === unassignedGrade ? 'warning' : gradeColor(grade.name)} style={{ marginInlineEnd: 0 }}>
                      {grade.name}
                    </Tag>
                  )}
                  {statistics && <StatisticsGradeTags group={group} grades={grades.data} />}
                  <Tag color={group.frozen ? 'green' : group.reopened_at && group.published_at ? 'blue' : undefined} style={{ marginInlineEnd: 0 }}>
                    {cardStatusText(group)}
                  </Tag>
                </Space>
              )}
              {!group && (
                <Text className="workspace-heading-meta">
                  {`${subjects.data.filter(s => s.project_id === project.id).length} 门科目`}
                </Text>
              )}
            </div>
            <ListActionGroup>
              {!group && <ExamStatusMenu row={project} refresh={refresh} />}
              {group && <Rename kind="groups" row={group} refresh={refresh} />}
              {group && (
                <CardGrade
                  group={group}
                  grades={grades.data}
                  statistics={statistics}
                  onSaved={async updated => {
                    const expectedGroupId = group.id
                    const expectedHash = window.location.hash
                    await refresh()
                    if (!statistics && project && subject && window.location.hash === expectedHash) {
                      const nextGradeId = String(updated?.grade_id || '') || unassignedGrade
                      if (nextGradeId !== gradeId) {
                        navigate(examPath({ ...location, projectId: project.id, subjectId: subject.id, gradeId: nextGradeId, groupId: expectedGroupId }), true)
                      }
                    }
                  }}
                />
              )}
              <HierarchyDelete
                kind={group ? 'groups' : 'projects'}
                target={group || project}
                onDeleted={async () => {
                  navigate(examPath(back), true)
                  await refresh()
                }}
              />
            </ListActionGroup>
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
                                  <ExamName name={p.name} id={p.id} />
                                </span>
                                <Tag
                                  color={p.exam_status === 'completed' ? 'default' : p.exam_status === 'pending_review' ? 'warning' : 'processing'}
                                  style={{ marginInlineEnd: 0 }}
                                >
                                  {p.exam_status === 'completed' ? '已完成' : p.exam_status === 'pending_review' ? '待复核' : '进行中'}
                                </Tag>
                              </div>
                              <div className="recent-exam-card-meta">
                                <span className="numeric-cell">
                                  {projectSubjects.length} 门科目 · {cardCount} 份题卡
                                  {Array.isArray(p.school_tags) && p.school_tags.length > 0 ? ` · ${p.school_tags.join('、')}` : ''}
                                  {p.created_at ? ` · ${bjtDate(p.created_at * 1000, {}, 'milliseconds')}` : ''}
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
                            { value: 'pending_review', label: `待复核 (${statusCounts.pending_review})` },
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
                        <Form.Item name="catalog_ids" label="同时创建科目">
                          <CatalogPicker />
                        </Form.Item>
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
                        render: (name: string, row: Row) => (
                          <Space>
                            <a href={examPath({ projectId: row.id })}><ExamName name={name} id={row.id} /></a>
                            {row.category === 'statistics' && <Tag>统计</Tag>}
                          </Space>
                        ),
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
                        render: (v: number | null | undefined) => (v ? bjtDateTime(v * 1000, {}, 'milliseconds') : '—'),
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
                          <ListActionGroup>
                            <ListActionButton onClick={() => openProjectEditor(row)}>编辑</ListActionButton>
                          </ListActionGroup>
                        ),
                      },
                    ]}
                  />
                  <Modal
                    width={640}
                    title={
                      editingProject ? (
                        <Space wrap size={8}>
                          <span>编辑考试项目 · {editingProject.name}</span>
                          {editingProject.category === 'statistics' && <Tag>统计</Tag>}
                          <ExamStatusTag row={editingProject} />
                        </Space>
                      ) : (
                        '编辑考试项目'
                      )
                    }
                    open={!!editingProject}
                    confirmLoading={savingProject}
                    maskClosable={!savingProject && !deletingProject}
                    closable={!savingProject && !deletingProject}
                    keyboard={!savingProject && !deletingProject}
                    okText="保存修改"
                    okButtonProps={{ disabled: !editingName.trim() || deletingProject }}
                    cancelButtonProps={{ disabled: savingProject || deletingProject }}
                    onCancel={() => !savingProject && !deletingProject && setEditingProject(null)}
                    onOk={() => void saveProjectEditor()}
                  >
                    {editingProject && (
                      <Space direction="vertical" size={16} style={{ width: '100%' }}>
                        <Form layout="vertical">
                          <Form.Item label="项目名称" required style={{ marginBottom: 14 }}>
                            <Input
                              aria-label="项目名称"
                              maxLength={100}
                              disabled={savingProject}
                              value={editingName}
                              onChange={e => setEditingName(e.target.value)}
                            />
                          </Form.Item>
                          <Form.Item
                            label="所属学校"
                            extra="支持绑定一所或多所学校（适用于单校统考或校际联考）；未在列表中出现的学校可直接输入回车添加。"
                            style={{ marginBottom: 14 }}
                          >
                            <Select
                              mode="tags"
                              allowClear
                              disabled={savingProject}
                              style={{ width: '100%' }}
                              placeholder="选择或输入所属学校"
                              value={editingSchools}
                              options={schoolTagOptions}
                              tokenSeparators={[',', '，', '、']}
                              onChange={vals => setEditingSchools(vals.map(String))}
                            />
                          </Form.Item>
                          <Form.Item label="考试状态" style={{ marginBottom: 0 }}>
                            <Select
                              aria-label="考试状态设置"
                              disabled={savingProject}
                              value={editingStatusMode}
                              onChange={value => setEditingStatusMode(value)}
                              options={[
                                {
                                  value: 'auto',
                                  label: `自动判断（当前自动：${editingProject.auto_exam_status === 'pending_review' ? '待复核' : '进行中'}）`,
                                },
                                { value: 'in_progress', label: '手动设为进行中' },
                                { value: 'pending_review', label: '手动设为待复核' },
                                { value: 'completed', label: '手动结束（标记为已完成）' },
                              ]}
                            />
                          </Form.Item>
                        </Form>

                        <Divider style={{ margin: '4px 0' }} />

                        <div className="project-edit-danger">
                          <div className="project-edit-danger-text">
                            <Typography.Text strong type="danger">
                              删除考试项目
                            </Typography.Text>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              {backgroundJobs.data.some(
                                j =>
                                  j.project_id === editingProject.id &&
                                  j.kind === 'hierarchy-delete' &&
                                  ['pending', 'running', 'failed'].includes(j.status),
                              )
                                ? '当前存在删除任务（进行中或失败），可打开查看任务进度或取消并解除写锁。'
                                : '清理项目及其下属科目、题卡、扫描原卷与评分记录；支持先生成归档并预览影响范围。'}
                            </Typography.Text>
                          </div>
                          <Button
                            danger
                            loading={deletingProject}
                            disabled={savingProject || deletingProject}
                            onClick={() => void openProjectDelete('projects', editingProject)}
                          >
                            删除项目
                          </Button>
                        </div>
                      </Space>
                    )}
                  </Modal>
                  {projectDeleteModal}
                  {projects.data.length > 0 && !filteredProjects.data.length && (
                    <Alert
                      style={{ marginTop: 12 }}
                      type="info"
                      showIcon
                      message="此筛选条件下暂无考试项目"
                      action={
                        <Button
                          size="small"
                          onClick={() => {
                            setStatusFilter('all')
                            setSchoolFilter('')
                          }}
                        >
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
        <CardWorkspace
          key={group.id}
          group={group}
          project={project}
          systemAdmin={user.role === 'admin'}
          section={location.section || 'overview'}
          onSection={(section, tab) => go({ ...base, section, exceptionTab: section === 'exceptions' ? tab : undefined })}
          exceptionTab={location.exceptionTab}
          scanTab={location.scanTab || 'capture'}
          onScanTab={tab => go({ ...base, section: 'scans', scanTab: tab === 'correct' ? 'correct' : tab === 'sheets' ? 'sheets' : undefined })}
          sections={groupSections}
          renderTemplateEditor={id => <TemplateEditor key={id} groupId={id} subjectName={subject?.name} statistics={statistics} />}
        />
      ) : (
        <Tabs
          activeKey={
            legacyConversionTarget
              ? 'subjects'
              : statistics && location.section === 'conversions'
                ? 'subjects'
                : location.section || 'subjects'
          }
          onChange={section => go({ projectId: project.id, section })}
          items={[
            {
              key: 'subjects',
              label: '科目与题卡',
              children: (
                <ProjectCardTree
                  key={project.id}
                  project={project}
                  subjects={subjects.data}
                  groups={groups.data}
                  grades={grades.data}
                  go={go}
                  refresh={refresh}
                  focusSubjectId={legacyConversionTarget?.subjectId}
                  focusGradeId={legacyConversionTarget?.gradeId}
                  initialConversionTarget={legacyConversionTarget}
                  onConversionDrawerClose={
                    legacyConversionTarget ? () => navigate(examPath({ projectId: project.id }), true) : undefined
                  }
                />
              ),
            },
            { key: 'sheets', label: '答题卡查询', children: <SheetLookup key={project.id} projectId={project.id} /> },
            ...(statistics
              ? [
                  {
                    key: 'summary',
                    label: '统计总览',
                    children: <ProjectStatistics key={project.id} project={project} go={go} reload={refresh} />,
                  },
                ]
              : [
                  { key: 'progress', label: '阅卷进度', children: null },
                  { key: 'summary', label: '成绩总览', children: <Results key={project.id} admin projectId={project.id} /> },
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
                  },
                ]),
            { key: 'storage', label: '存储设置', children: <ProjectStorage project={project} onSaved={refresh} /> },
            { key: 'archives', label: '文件管理', children: <ArchiveManager projectId={project.id} /> },
          ]}
        />
      )}
    </div>
  )
}
