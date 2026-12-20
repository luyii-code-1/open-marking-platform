import { bjtFormatter } from './beijingTime'
import { useMemo, useState } from 'react'
import { Card, Empty, Input, Segmented, Space, Tag } from 'antd'
import { ErrorNotice } from './ErrorNotice'
import { ExamName } from './ExamName'
import { Gradebook } from './Gradebook'
import { UnpublishedResultsNotice } from './UnpublishedResultsNotice'
import { SingleSubjectOverview } from './SingleSubjectOverview'
import { cardName, ExamScoreOverview } from './ExamScoreOverview'
import { ListActionButton } from './ListActions'
import { examResultsPath, resultViewPath, examStatusMeta } from './examNavigation'
import { useResource, type Row } from './api'

type ExamStatusFilter = 'active' | 'in_progress' | 'completed' | 'archived' | 'all'

const examStatusFilterOptions: { value: ExamStatusFilter; label: string }[] = [
  { value: 'active', label: '进行中 / 已完成' },
  { value: 'in_progress', label: '仅进行中' },
  { value: 'completed', label: '仅已完成' },
  { value: 'archived', label: '已归档' },
  { value: 'all', label: '全部' },
]

const examDate = bjtFormatter({ dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' })

type ProjectCardItem = {
  group_id: string
  group_name: string
  subject_id: string
  subject_name: string
  grade_id?: string | null
  grade_name?: string
  published: boolean
  class_ids: string[]
}

type ProjectClassItem = {
  id: string
  name: string
  grade: string
  schools?: string[]
}

type ProjectCardsPayload = {
  project_id: string
  project_name: string
  all_published: boolean
  unpublished_count: number
  cards: ProjectCardItem[]
  classes: ProjectClassItem[]
}

function matchesExamStatus(examStatus: string | undefined, filter: ExamStatusFilter) {
  if (filter === 'all') return true
  if (filter === 'active') return examStatus !== 'archived'
  return examStatus === filter
}

export function ExamResultsList({ projectId, groupId, classId, averages, teacher, combined }: { projectId?: string; combined?: boolean; groupId?: string; classId?: string; averages?: boolean; teacher?: boolean }) {
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState<ExamStatusFilter>('active')
  const projects = useResource<Row[]>('/analysis/exams', [])
  const exams = useMemo(() => [...projects.data].sort((a, b) =>
    examStatusMeta(a.exam_status).order - examStatusMeta(b.exam_status).order || (b.created_at || 0) - (a.created_at || 0)
  ), [projects.data])
  const filteredExams = useMemo(() => {
    const term = search.trim().toLocaleLowerCase()
    return exams.filter(exam =>
      matchesExamStatus(exam.exam_status, status) &&
      (!term || [exam.name, ...(exam.school_tags || [])].join(' ').toLocaleLowerCase().includes(term)),
    )
  }, [exams, status, search])
  const archivedCount = useMemo(() => exams.filter(exam => exam.exam_status === 'archived').length, [exams])
  const project = exams.find(exam => exam.id === projectId)

  return (
    <>
      <ErrorNotice error={projects.error} retry={projects.reload} />
      {!projectId && <>
        <div className="results-list-toolbar">
          <Input.Search
            aria-label="搜索考试"
            placeholder="搜索考试名称或学校"
            allowClear
            value={search}
            onChange={event => setSearch(event.target.value)}
          />
          <Segmented
            aria-label="考试状态筛选"
            value={status}
            onChange={value => setStatus(value as ExamStatusFilter)}
            options={examStatusFilterOptions}
          />
          <ListActionButton onClick={projects.reload} loading={projects.loading}>刷新</ListActionButton>
        </div>
        {status === 'active' && archivedCount > 0 && (
          <p className="results-archived-hint">
            默认仅显示进行中和已完成的考试（已隐藏 {archivedCount} 场已归档考试，可在上方切换查看）。
          </p>
        )}
        {projects.loading && !projects.loaded && <Card loading aria-label="正在加载考试" />}
        <div className="results-exam-grid" aria-busy={projects.loading}>
          {filteredExams.map(exam => {
            const allPublished = exam.cards > 0 && exam.published >= exam.cards
            return (
              <Card key={exam.id} className="results-exam-card">
                <Space size={6} wrap>
                  <Tag color={examStatusMeta(exam.exam_status).color}>{examStatusMeta(exam.exam_status).label}</Tag>
                  <Tag color={allPublished ? 'green' : 'orange'}>
                    {allPublished ? '已发布' : `已发布 ${exam.published}/${exam.cards}`}
                  </Tag>
                </Space>
                <h2><a href={examResultsPath(exam.id)}><ExamName name={exam.name} id={exam.id} /></a></h2>
                <p>{(exam.school_tags || []).join(' · ') || '考试成绩'}</p>
                <p>{exam.created_at ? examDate.format(new Date(exam.created_at * 1000)) : '—'}</p>
                <ListActionButton type="primary" href={examResultsPath(exam.id)}>查看成绩 →</ListActionButton>
              </Card>
            )
          })}
        </div>
        {!projects.loading && !filteredExams.length && !projects.error && (
          <Empty description={search || status !== 'active' ? '没有匹配的考试，请调整搜索或筛选条件' : '暂无进行中或已完成的考试'} />
        )}
      </>}
      {projectId && (
        teacher ? (
          <TeacherExamWorkspace
            projectId={projectId}
            project={project}
            projectsLoaded={projects.loaded}
            projectsError={projects.error}
            groupId={groupId}
            classId={classId}
            averages={averages}
            combined={combined}
          />
        ) : (
          <AdminExamWorkspace
            projectId={projectId}
            project={project}
            projectsLoaded={projects.loaded}
            projectsError={projects.error}
            groupId={groupId}
            classId={classId}
            averages={averages}
            combined={combined}
          />
        )
      )}
    </>
  )
}

function TeacherExamWorkspace({
  projectId,
  project,
  projectsLoaded,
  projectsError,
  groupId,
  classId,
  averages,
  combined,
}: {
  projectId: string
  project?: Row
  projectsLoaded: boolean
  projectsError: string
  groupId?: string
  classId?: string
  averages?: boolean
  combined?: boolean
}) {
  const cardsRes = useResource<ProjectCardsPayload | null>(
    '/analysis/project-cards?' + new URLSearchParams({ project_id: projectId }),
    null,
  )
  const payload = cardsRes.error ? null : cardsRes.data
  const cards = payload?.cards || []
  const isCombined = combined || !groupId
  const activeCard = !isCombined ? cards.find(c => c.group_id === groupId) : undefined

  const duplicateSubjectNames = useMemo(() => {
    const counts = new Map<string, number>()
    for (const c of cards) counts.set(c.subject_name, (counts.get(c.subject_name) || 0) + 1)
    return counts
  }, [cards])

  const cardLabel = (c: ProjectCardItem) =>
    (duplicateSubjectNames.get(c.subject_name) || 0) > 1
      ? [c.subject_name, c.grade_name, c.group_name].filter(Boolean).join(' · ')
      : c.subject_name

  const scopeClasses = useMemo(() => {
    const all = payload?.classes || []
    const filtered = activeCard
      ? all.filter(cls => activeCard.class_ids.includes(cls.id))
      : all
    return [...filtered].sort((a, b) =>
      String(a.name).localeCompare(String(b.name), 'zh-CN', { numeric: true }) ||
      String(a.grade || '').localeCompare(String(b.grade || ''), 'zh-CN', { numeric: true }),
    )
  }, [payload?.classes, activeCard])

  const selectedClass = scopeClasses.find(cls => cls.id === classId)
  const validClassIdFor = (targetGroupId?: string) => {
    if (!classId || !payload) return undefined
    if (!targetGroupId) return payload.classes.some(c => c.id === classId) ? classId : undefined
    const targetCard = cards.find(c => c.group_id === targetGroupId)
    return targetCard?.class_ids.includes(classId) ? classId : undefined
  }

  const classPath = (id?: string) => activeCard
    ? examResultsPath(projectId, activeCard.group_id, false, id)
    : resultViewPath('combined', projectId, id)

  const noticeScopeKey = isCombined ? `${projectId}:combined` : `${projectId}:${groupId || ''}`
  const isUnpublished = isCombined
    ? !!(payload && payload.all_published === false)
    : !!(activeCard && activeCard.published === false)

  if (!project && projectsLoaded && !projectsError && !payload) {
    return (
      <div>
        <div className="results-exam-topbar">
          <ListActionButton href={examResultsPath()}>← 返回考试列表</ListActionButton>
        </div>
        <Empty description="暂无此考试的可见成绩" />
      </div>
    )
  }

  return (
    <div className="results-exam-flow">
      <UnpublishedResultsNotice
        key={noticeScopeKey}
        incomplete={isUnpublished}
        title={isCombined ? '本场考试包含未发布成绩' : `「${activeCard ? cardLabel(activeCard) : '当前科目'}」成绩尚未发布`}
        description={
          isCombined
            ? `当前考试尚有 ${payload?.unpublished_count ?? 0} 张题卡未正式发布，总分与排名可能随阅卷进度变化，请确认后查看。`
            : '当前科目尚未正式发布，成绩与排名可能随阅卷进度变化，请确认后查看。'
        }
      />

      <header className="results-exam-topbar">
        <ListActionButton href={examResultsPath()}>← 返回考试列表</ListActionButton>
        <div className="results-exam-title">
          <h2><ExamName name={payload?.project_name || project?.name || '考试成绩'} id={projectId} /></h2>
          {payload && (
            <Tag color={payload.all_published ? 'green' : 'orange'}>
              {payload.all_published ? '全部已发布' : `${payload.unpublished_count} 科未发布`}
            </Tag>
          )}
        </div>
      </header>

      <ErrorNotice error={cardsRes.error} retry={cardsRes.reload} />
      {cardsRes.loading && !cardsRes.loaded && <Card loading aria-label="正在加载学科列表" />}

      {payload && (
        <>
          <nav className="results-scope-bar" aria-label="选择学科范围">
            <a
              href={resultViewPath('combined', projectId, validClassIdFor(undefined))}
              className="results-scope-tab"
              aria-current={isCombined ? 'page' : undefined}
            >
              <span>全部学科总表</span>
              {!payload.all_published && <span className="results-scope-dot" aria-label="含未发布" />}
            </a>
            {cards.map(card => (
              <a
                key={card.group_id}
                href={examResultsPath(projectId, card.group_id, false, validClassIdFor(card.group_id))}
                className="results-scope-tab"
                aria-current={!isCombined && groupId === card.group_id ? 'page' : undefined}
              >
                <span>{cardLabel(card)}</span>
                {!card.published && <span className="results-scope-dot" aria-label="未发布" />}
              </a>
            ))}
          </nav>

          {!isCombined && !activeCard ? (
            <Empty description="此科目题卡不在当前可查看范围">
              <ListActionButton href={resultViewPath('combined', projectId)}>返回全部学科总表</ListActionButton>
            </Empty>
          ) : !scopeClasses.length ? (
            <Empty description="此范围暂无可查看的班级成绩" />
          ) : !selectedClass && !averages ? (
            <TeacherClassPicker
              classes={scopeClasses}
              classPath={classPath}
              unavailable={!!classId}
              scopeLabel={isCombined ? '全部学科总表' : cardLabel(activeCard!)}
            />
          ) : (
            <section className="results-content-section" aria-label={isCombined ? '全部学科总表' : cardLabel(activeCard!)}>
              <div className="results-class-bar">
                {selectedClass && (
                  <label className="subject-results-picker">
                    <span>当前班级</span>
                    <select
                      aria-label="切换班级"
                      value={selectedClass.id}
                      onChange={event => {
                        window.location.hash = classPath(event.target.value || undefined)
                      }}
                    >
                      <option value="">重新选择班级…</option>
                      {scopeClasses.map(cls => (
                        <option key={cls.id} value={cls.id}>
                          {[cls.grade, cls.name].filter(Boolean).join(' · ')}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {!isCombined && activeCard && (
                  <div className="results-view-switch" role="navigation" aria-label="单科查看方式">
                    <a
                      href={examResultsPath(projectId, activeCard.group_id, false, selectedClass?.id || classId)}
                      aria-current={!averages ? 'page' : undefined}
                    >
                      成绩明细与小题分
                    </a>
                    <a
                      href={examResultsPath(projectId, activeCard.group_id, true, selectedClass?.id || classId)}
                      aria-current={averages ? 'page' : undefined}
                    >
                      班均分与统计
                    </a>
                  </div>
                )}
              </div>

              {averages && activeCard ? (
                <SingleSubjectOverview key={activeCard.group_id} groupId={activeCard.group_id} title={`${cardLabel(activeCard)} · 班均分与统计`} />
              ) : (
                <Gradebook
                  key={`${projectId}:${activeCard?.group_id || 'combined'}:${selectedClass?.id || ''}`}
                  projectId={projectId}
                  subjectId={activeCard?.subject_id}
                  groupId={activeCard?.group_id}
                  classId={selectedClass?.id}
                  combined={isCombined}
                  compact
                  teacher
                  skipUnpublishedNotice
                />
              )}
            </section>
          )}
        </>
      )}
    </div>
  )
}

function AdminExamWorkspace({
  projectId,
  project,
  projectsLoaded,
  projectsError,
  groupId,
  classId,
  averages,
  combined,
}: {
  projectId: string
  project?: Row
  projectsLoaded: boolean
  projectsError: string
  groupId?: string
  classId?: string
  averages?: boolean
  combined?: boolean
}) {
  return (
    <div>
      <Space wrap style={{ marginBottom: 12 }}>
        <ListActionButton href={examResultsPath(groupId ? projectId : undefined)}>{groupId ? '返回考试总览' : '返回考试列表'}</ListActionButton>
        {project && !groupId && <ListActionButton href={resultViewPath('details', project.id)}>查看全科成绩</ListActionButton>}
        {project && <strong>{project.name}</strong>}
        {project && <ListActionButton href={combined ? examResultsPath(project.id) : resultViewPath('combined', project.id, classId)}>
          {combined ? '查看分科总览' : '全部学科总表'}
        </ListActionButton>}
      </Space>
      {project && combined ? (
        <section aria-label="全部学科总表">
          <div className="subject-results-heading"><h2>全部学科总表</h2></div>
          <AdminClassGradebook projectId={project.id} classId={classId} />
        </section>
      ) : project ? (
        <ExamScoreOverview
          key={project.id}
          projectId={project.id}
          initialGroupId={groupId}
          onFocusGroup={id => { window.location.hash = examResultsPath(project.id, id) }}
          renderCard={card => (
            <section>
              <div className="subject-results-heading">
                <h2>{cardName(card)}</h2>
                <ListActionButton href={examResultsPath(project.id, card.group_id, !averages, classId)}>
                  {averages ? '查看成绩明细' : '查看班均分'}
                </ListActionButton>
              </div>
              {averages
                ? <SingleSubjectOverview key={card.group_id} groupId={card.group_id} title="班均分与统计" />
                : <Gradebook key={card.group_id} projectId={project.id} subjectId={card.subject_id} groupId={card.group_id} compact />}
            </section>
          )}
        />
      ) : projectsLoaded && !projectsError && <Empty description="暂无此考试的可见成绩" />}
    </div>
  )
}

function AdminClassGradebook({ projectId, classId }: { projectId: string; classId?: string }) {
  const classPath = (id?: string) => resultViewPath('combined', projectId, id)
  const options = useResource<{ classes: Row[] }>(
    '/analysis/filter-options?' + new URLSearchParams({ project_id: projectId }),
    { classes: [] },
  )
  if (options.error) return <ErrorNotice error={options.error} retry={options.reload} />
  if (!options.loaded) return <Card loading aria-label="正在加载可见班级" />
  const classes = [...options.data.classes].sort((a, b) =>
    String(a.name).localeCompare(String(b.name), 'zh-CN', { numeric: true }) ||
    String(a.grade || '').localeCompare(String(b.grade || ''), 'zh-CN', { numeric: true }),
  )
  if (!classes.length) return <Empty description="此范围暂无可查看的班级成绩" />
  const selected = classes.find(cls => cls.id === classId)
  if (!selected) {
    return <TeacherClassPicker classes={classes} classPath={classPath} unavailable={!!classId} scopeLabel="全部学科总表" />
  }
  return <>
    <div className="subject-results-heading">
      <label className="subject-results-picker">
        <span>班级</span>
        <select value={selected.id} onChange={event => {
          window.location.hash = classPath(event.target.value || undefined)
        }}>
          <option value="">查看班级列表</option>
          {classes.map(cls => (
            <option key={cls.id} value={cls.id}>{[cls.grade, cls.name].filter(Boolean).join(' · ')}</option>
          ))}
        </select>
      </label>
    </div>
    <Gradebook projectId={projectId} classId={selected.id} combined compact />
  </>
}

function TeacherClassPicker({ classes, classPath, unavailable, scopeLabel }: {
  classes: Row[]
  classPath: (id: string) => string
  unavailable: boolean
  scopeLabel?: string
}) {
  const [search, setSearch] = useState('')
  const term = search.trim().toLocaleLowerCase()
  const grades = new Map<string, Row[]>()
  for (const cls of classes) {
    const grade = cls.grade || '其他班级'
    const schools: string[] = cls.schools || []
    const label = [cls.name, grade, ...schools].join(' ').toLocaleLowerCase()
    if (term && !label.includes(term)) continue
    const entries = grades.get(grade)
    if (entries) entries.push(cls)
    else grades.set(grade, [cls])
  }

  return <section className="teacher-class-panel" aria-labelledby="teacher-class-heading">
    <div className="teacher-class-panel-heading">
      <div>
        <h2 id="teacher-class-heading">选择班级{scopeLabel ? ` · ${scopeLabel}` : ''}</h2>
        <p>共 {classes.length} 个可查看班级，点击班级立即查看成绩</p>
      </div>
      {classes.length >= 8 && (
        <Input type="search" aria-label="搜索班级" placeholder="搜索班级、年级或学校" allowClear
          value={search} onChange={event => setSearch(event.target.value)} />
      )}
    </div>
    {unavailable && <p className="teacher-class-notice" role="status">请选择当前可查看的班级</p>}
    {[...grades].map(([grade, entries]) => (
      <section key={grade} className="teacher-class-group" aria-label={grade}>
        <h3>{grade}</h3>
        <ul className="teacher-class-grid">
          {entries.map(cls => (
            <li key={cls.id}>
              <a href={classPath(cls.id)} className="teacher-class-link">
                <span>
                  <strong>{cls.name}</strong>
                  {!!cls.schools?.length && <small>{cls.schools.join(' · ')}</small>}
                </span>
                <span className="teacher-class-arrow" aria-hidden="true" />
              </a>
            </li>
          ))}
        </ul>
      </section>
    ))}
    {!grades.size && <Empty description="没有匹配的班级" />}
  </section>
}
