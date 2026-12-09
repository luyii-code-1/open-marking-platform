import { useEffect, useRef, useState } from 'react'
import { ArrowLeftOutlined, RightOutlined } from '@ant-design/icons'
import { Alert, App, Breadcrumb, Card, Empty, Form, Modal, Radio, Segmented, Select, Space, Spin, Tabs, Tag, Tooltip, Typography } from 'antd'
import { Button } from './Button'
import { CardWorkspace } from './CardWorkspace'
import { ScopeConversionPanel } from './ConversionWorkspace'
import { CatalogPicker } from './Electives'
import { EntityTable, ErrorNotice } from './EntityTable'
import { ExamCatalog } from './ExamCatalog'
import {
  CardGrade,
  ExamStatusMenu,
  ExamStatusTag,
  Rename,
  StatisticsOverviewPanel,
} from './ExamWorkspaces'
import { HierarchyDelete } from './HierarchyDelete'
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
import { send, useResource, type Row } from './api'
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
  const error = projects.error || subjects.error || groups.error || grades.error
  const refresh = async () => {
    await Promise.all([projects.reload(), subjects.reload(), groups.reload(), grades.reload()])
  }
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
    ...(project ? [{ title: group ? <a href={examPath({ projectId: project.id })}>{project.name}</a> : project.name }] : []),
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
          statistics={statistics}
          versionId={location.versionId}
          onVersionChange={changeVersion}
          returnToListRef={returnToTemplateList}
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
                {group ? cardName(group, subject) : project.name}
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
                            <a href={examPath({ projectId: row.id })}>{name}</a>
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
                          <ListActionGroup>
                            <Rename kind="projects" row={row} refresh={refresh} />
                            <ListActionButton
                              onClick={() => {
                                setSchoolEditProject(row)
                                setEditingSchools(Array.isArray(row.school_tags) ? row.school_tags.map(String) : [])
                              }}
                            >
                              所属学校
                            </ListActionButton>
                            <ExamStatusMenu row={row} refresh={refresh} />
                            <HierarchyDelete kind="projects" target={row} onDeleted={refresh} />
                          </ListActionGroup>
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
          onScanTab={tab => go({ ...base, section: 'scans', scanTab: tab === 'correct' ? 'correct' : undefined })}
          sections={groupSections}
          renderTemplateEditor={id => <TemplateEditor key={id} groupId={id} statistics={statistics} />}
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
