import { useEffect, useRef, useState } from 'react'
import { DownOutlined, PlusOutlined, RightOutlined, SearchOutlined } from '@ant-design/icons'
import { App, Card, Drawer, Empty, Form, Input, Modal, Radio, Select, Tag, Typography } from 'antd'
import { Button } from './Button'
import { CardConversionFields, ScopeConversionPanel } from './ConversionWorkspace'
import { useHierarchyDelete } from './HierarchyDelete'
import { ListActionButton, ListActionGroup, ListMoreMenu } from './ListActions'
import { gradeColor } from './SchoolTags'
import { GRADE_PRESETS, SUBJECT_PRESETS, TagPicker } from './TagPicker'
import { TemplateCreationField } from './TemplateCreationField'
import { CardGradeModal, RenameModal, StatisticsGradeField } from './ExamWorkspaces'
import { send, useResource, type Row } from './api'
import { cardName, groupGradeIds, groupInGrade, subjectGrades, unassignedGrade, type ExamLocation } from './examNavigation'
import { rowNavigation } from './rowNavigation'
import { useReviewWorkspace } from './ReviewWorkspace'

type CardStatusFilter = 'all' | 'draft_template' | 'unpublished' | 'published'

export type ConversionTarget = {
  subjectId: string
  gradeId?: string
  label: string
}

function statisticsGradeLabel(group: Row, grades: Row[]): string {
  return groupGradeIds(group)
    .map(id => grades.find(grade => grade.id === id)?.name || (id === group.grade_id ? String(group.grade_name || '') : ''))
    .filter(Boolean)
    .join(' / ')
}

function StatisticsGroupFields({ grades, initialValue }: { grades: Row[]; initialValue?: string[] }) {
  return (
    <>
      <StatisticsGradeField grades={grades} initialValue={initialValue} />
      <Form.Item name="statistics_grouping" label="扫描单位" initialValue="shared">
        <Radio.Group
          options={[
            { label: '多个年级共用一个单位', value: 'shared' },
            { label: '每个年级各建一个单位', value: 'per_grade' },
          ]}
        />
      </Form.Item>
    </>
  )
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
  try {
    if (storageKey) sessionStorage.setItem(storageKey, requestId)
  } catch {}
  const created = await send<Row>('/groups', { ...value, request_id: requestId })
  pendingStatisticsCreates.delete(pendingKey)
  try {
    if (storageKey) sessionStorage.removeItem(storageKey)
  } catch {}
  return created
}

export function ProjectCardTree({
  project,
  subjects,
  groups,
  grades,
  go,
  refresh,
  focusSubjectId,
  focusGradeId,
  initialConversionTarget,
  onConversionDrawerClose,
}: {
  project: Row
  subjects: Row[]
  groups: Row[]
  grades: Row[]
  go: (value: ExamLocation) => void
  refresh: () => Promise<void>
  focusSubjectId?: string
  focusGradeId?: string
  initialConversionTarget?: { subjectId: string; gradeId?: string } | null
  onConversionDrawerClose?: () => void
}) {
  const { message } = App.useApp()
  const { user } = useReviewWorkspace()
  const statistics = project.category === 'statistics'
  const isSystemAdmin = user.role === 'admin'
  const projectSubjects = subjects.filter(s => s.project_id === project.id)
  const storageKey = `omp-exam-tree-open:${project.id}`
  const subjectsWithCards = projectSubjects
    .filter(s => groups.some(g => g.subject_id === s.id))
    .map(s => s.id)
  const userToggledRef = useRef(false)
  try {
    if (sessionStorage.getItem(storageKey) !== null) userToggledRef.current = true
  } catch {}

  const [keyword, setKeyword] = useState('')
  const [gradeFilter, setGradeFilter] = useState<string>('')
  const [cardStatusFilter, setCardStatusFilter] = useState<CardStatusFilter>('all')
  const [openSubjects, setOpenSubjects] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(storageKey) || 'null')
      if (Array.isArray(saved)) {
        const list = saved.filter((id: unknown): id is string => typeof id === 'string')
        if (focusSubjectId && !list.includes(focusSubjectId)) return [...list, focusSubjectId]
        return list
      }
    } catch {}
    const defaults = subjectsWithCards.length > 0
      ? subjectsWithCards
      : projectSubjects.length <= 4
        ? projectSubjects.map(s => s.id)
        : projectSubjects.slice(0, 1).map(s => s.id)
    return focusSubjectId && !defaults.includes(focusSubjectId) ? [...defaults, focusSubjectId] : defaults
  })
  const [closedGrades, setClosedGrades] = useState<Record<string, boolean>>({})
  const [createSubjectOpen, setCreateSubjectOpen] = useState(false)
  const [createCardTarget, setCreateCardTarget] = useState<{ subject: Row; gradeId?: string } | null>(null)
  const [editingGrade, setEditingGrade] = useState<Row | null>(null)
  const [renameTarget, setRenameTarget] = useState<{ kind: 'subjects' | 'groups'; row: Row } | null>(null)
  const [gradeAssignCard, setGradeAssignCard] = useState<Row | null>(null)
  const { openDelete, modal: deleteModal } = useHierarchyDelete(refresh)
  const [conversionTarget, setConversionTarget] = useState<ConversionTarget | null>(() => {
    if (!initialConversionTarget || statistics) return null
    const subj = projectSubjects.find(s => s.id === initialConversionTarget.subjectId)
    if (!subj) return null
    const grade = initialConversionTarget.gradeId
      ? grades.find(g => g.id === initialConversionTarget.gradeId)
      : undefined
    return {
      subjectId: subj.id,
      gradeId: initialConversionTarget.gradeId,
      label: grade ? `${subj.name} · ${grade.name}` : subj.name,
    }
  })
  const [busy, setBusy] = useState(false)
  const [subjectForm] = Form.useForm()
  const [cardForm] = Form.useForm()
  const [gradeForm] = Form.useForm()
  const subjectTags = useResource<Row[]>('/subject-tags', [])
  const subjectPresets = [...new Set([...subjectTags.data.map(t => String(t.name)), ...SUBJECT_PRESETS].filter(Boolean))]
  const availableGrades = grades.filter(g => !g.archived)

  useEffect(() => {
    if (focusSubjectId) {
      setOpenSubjects(prev => (prev.includes(focusSubjectId) ? prev : [...prev, focusSubjectId]))
      if (focusGradeId) {
        setClosedGrades(prev => ({ ...prev, [`${focusSubjectId}:${focusGradeId}`]: false }))
      }
    }
  }, [focusSubjectId, focusGradeId])

  useEffect(() => {
    if (!initialConversionTarget || statistics) return
    const subj = projectSubjects.find(s => s.id === initialConversionTarget.subjectId)
    if (!subj) return
    const grade = initialConversionTarget.gradeId
      ? grades.find(g => g.id === initialConversionTarget.gradeId)
      : undefined
    setConversionTarget({
      subjectId: subj.id,
      gradeId: initialConversionTarget.gradeId,
      label: grade ? `${subj.name} · ${grade.name}` : subj.name,
    })
  }, [initialConversionTarget?.subjectId, initialConversionTarget?.gradeId, statistics])

  useEffect(() => {
    if (userToggledRef.current) return
    const next = subjectsWithCards.length > 0
      ? subjectsWithCards
      : projectSubjects.length <= 4
        ? projectSubjects.map(s => s.id)
        : projectSubjects.slice(0, 1).map(s => s.id)
    const desired = focusSubjectId && !next.includes(focusSubjectId) ? [...next, focusSubjectId] : next
    if (!desired.length) return
    setOpenSubjects(prev => {
      const merged = [...new Set([...prev, ...desired])]
      return merged.length === prev.length ? prev : merged
    })
  }, [project.id, subjectsWithCards.join(','), projectSubjects.map(s => s.id).join(','), focusSubjectId])

  useEffect(() => {
    if (!userToggledRef.current) return
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(openSubjects))
    } catch {}
  }, [storageKey, openSubjects])

  const projectGradeOptions = [
    ...new Map(
      projectSubjects
        .flatMap(subject => subjectGrades(subject, groups, grades))
        .map(g => [g.id, { value: g.id, label: g.name }]),
    ).values(),
  ]

  function cardMatchesFilter(card: Row): boolean {
    if (cardStatusFilter === 'draft_template') return !card.template_id
    if (cardStatusFilter === 'unpublished') return !card.frozen
    if (cardStatusFilter === 'published') return !!card.frozen
    return true
  }

  const q = keyword.trim().toLowerCase()
  const hasActiveFilter = Boolean(q || gradeFilter || cardStatusFilter !== 'all')

  const visibleSubjects = projectSubjects
    .map(subject => {
      const subjectMatch = !q || String(subject.name || '').toLowerCase().includes(q)
      const gradeRows = subjectGrades(subject, groups, grades)
      const filteredGrades = gradeRows
        .filter(grade => !gradeFilter || grade.id === gradeFilter)
        .map(grade => {
          const cards = groups.filter(g => g.subject_id === subject.id && groupInGrade(g, grade.id))
          const gradeMatch = subjectMatch || String(grade.name || '').toLowerCase().includes(q)
          const matchedByKeyword = gradeMatch ? cards : cards.filter(c => cardName(c, subject).toLowerCase().includes(q))
          const matchedCards = matchedByKeyword.filter(cardMatchesFilter)
          const keepByStatus = cardStatusFilter === 'all' ? gradeMatch || matchedCards.length > 0 : matchedCards.length > 0
          return {
            grade,
            cards: matchedCards,
            totalGradeCards: cards.length,
            keep: (gradeMatch || matchedByKeyword.length > 0) && keepByStatus,
          }
        })
        .filter(item => item.keep)

      const unitCards = groups.filter(g => g.subject_id === subject.id)
      const matchingUnits = unitCards.filter(card => {
        if (!cardMatchesFilter(card)) return false
        if (gradeFilter && !groupInGrade(card, gradeFilter)) return false
        return (
          subjectMatch
          || cardName(card, subject).toLowerCase().includes(q)
          || groupGradeIds(card).some(id => grades.find(g => g.id === id)?.name?.toLowerCase().includes(q))
        )
      })
      const keepSubject = statistics
        ? (subjectMatch && !gradeFilter && cardStatusFilter === 'all') || matchingUnits.length > 0
        : (subjectMatch && !gradeFilter && cardStatusFilter === 'all') || filteredGrades.length > 0
      return {
        subject,
        gradeRows: filteredGrades,
        gradeCount: gradeRows.length,
        totalCards: unitCards.length,
        matchingUnits,
        keep: keepSubject,
      }
    })
    .filter(item => item.keep)

  const allSubjectIds = visibleSubjects.map(item => item.subject.id)
  const effectiveOpenSubjects = hasActiveFilter ? allSubjectIds : openSubjects
  const allExpanded = allSubjectIds.length > 0 && allSubjectIds.every(id => effectiveOpenSubjects.includes(id))

  function toggleSubject(subjectId: string) {
    if (hasActiveFilter) return
    userToggledRef.current = true
    setOpenSubjects(prev => (prev.includes(subjectId) ? prev.filter(id => id !== subjectId) : [...prev, subjectId]))
  }

  function toggleGrade(gradeKey: string) {
    if (hasActiveFilter) return
    setClosedGrades(prev => ({ ...prev, [gradeKey]: !prev[gradeKey] }))
  }

  async function createSubject(values: { name: string }) {
    if (busy) return
    setBusy(true)
    try {
      const created = (await send('/subjects', { project_id: project.id, name: values.name.trim() })) as Row
      await refresh()
      setCreateSubjectOpen(false)
      subjectForm.resetFields()
      if (created?.id) {
        userToggledRef.current = true
        setOpenSubjects(prev => (prev.includes(created.id) ? prev : [...prev, created.id]))
      }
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
      userToggledRef.current = true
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

  async function saveGradeName(values: { name: string }) {
    if (!editingGrade || busy) return
    setBusy(true)
    try {
      await send(`/grades/${editingGrade.id}`, values, 'PUT')
      await refresh()
      setEditingGrade(null)
      message.success('年级名称已更新')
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
    cardForm.setFieldsValue({
      template_creation: 'native',
      ...(statistics ? { grade_ids: initialGrade ? [initialGrade] : [] } : { grade_id: initialGrade }),
    })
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
          const statusTone = row.frozen
            ? 'is-done'
            : statistics || (row.reopened_at && row.published_at)
              ? 'is-active'
              : 'is-muted'
          const statusLabel = statistics
            ? row.frozen
              ? '收集已结束'
              : '收集中'
            : row.frozen
              ? '成绩已发布'
              : row.reopened_at && row.published_at
                ? '复核中'
                : '成绩未发布'
          const details = [
            row.template_id ? '版式已发布' : '版式待设计',
            rosterText,
            ...(statistics ? [statisticsGradeLabel(row, grades)] : []),
            ...(!statistics && row.conversion_id && row.conversion_mode !== 'none' ? ['已赋分'] : []),
          ].filter(Boolean)

          return (
            <div
              key={row.id}
              {...rowNavigation(() => go(cardLoc), cardName(row, subject), 'exam-tree-card-row')}
            >
              <span className="exam-tree-card-name" title={cardName(row, subject)}>
                {cardName(row, subject)}
              </span>
              <div className="exam-tree-card-meta">
                <span className={`exam-tree-status ${statusTone}`}>
                  <span className="exam-tree-status-dot" aria-hidden="true" />
                  {statusLabel}
                </span>
                {details.map((text, idx) => (
                  <span key={`${idx}:${text}`} className="exam-tree-meta-item">
                    <span className="exam-tree-meta-sep" aria-hidden="true">·</span>
                    {text}
                  </span>
                ))}
              </div>
              <ListActionGroup className="exam-tree-card-actions">
                <ListActionButton onClick={() => go({ ...cardLoc, section: 'template' })}>
                  制版
                </ListActionButton>
                {!statistics && (
                  <ListActionButton onClick={() => go({ ...cardLoc, section: 'answers' })}>
                    答案设置
                  </ListActionButton>
                )}
                <ListMoreMenu
                  ariaLabel={`${cardName(row, subject)}更多操作`}
                  items={[
                    {
                      key: 'open-workspace',
                      label: '进入工作台',
                      onClick: () => go(cardLoc),
                    },
                    {
                      key: 'rename',
                      label: '编辑名称',
                      onClick: () => setRenameTarget({ kind: 'groups', row }),
                    },
                    {
                      key: 'grade',
                      label: row.grade_id ? '调整年级' : '设置年级',
                      disabled: !!row.frozen,
                      onClick: () => setGradeAssignCard(row),
                    },
                    { type: 'divider' },
                    {
                      key: 'delete',
                      label: '删除题卡',
                      danger: true,
                      onClick: () => void openDelete('groups', row),
                    },
                  ]}
                />
              </ListActionGroup>
            </div>
          )
        })}
      </div>
    )
  }

  return (
    <div className="exam-tree-root">
      <div className="exam-tree-toolbar">
        <div className="exam-tree-filters">
          <Input
            allowClear
            prefix={<SearchOutlined />}
            placeholder="搜索科目、年级或题卡"
            value={keyword}
            onChange={e => setKeyword(e.target.value)}
            style={{ width: 240 }}
          />
          {projectGradeOptions.length > 0 && (
            <Select
              allowClear
              placeholder="全部年级"
              aria-label="按年级筛选"
              style={{ minWidth: 130 }}
              value={gradeFilter || undefined}
              options={projectGradeOptions}
              onChange={val => setGradeFilter(val || '')}
            />
          )}
          <Select<CardStatusFilter>
            aria-label="按题卡状态筛选"
            style={{ minWidth: 136 }}
            value={cardStatusFilter}
            onChange={setCardStatusFilter}
            options={[
              { value: 'all', label: '全部题卡状态' },
              { value: 'draft_template', label: '版式待设计' },
              { value: 'unpublished', label: statistics ? '收集中' : '成绩未发布' },
              { value: 'published', label: statistics ? '收集已结束' : '成绩已发布' },
            ]}
          />
          {allSubjectIds.length > 0 && !hasActiveFilter && (
            <Button onClick={() => {
              userToggledRef.current = true
              setOpenSubjects(allExpanded ? [] : allSubjectIds)
            }}>
              {allExpanded ? '全部收起' : '全部展开'}
            </Button>
          )}
          {hasActiveFilter && (
            <Button
              onClick={() => {
                setKeyword('')
                setGradeFilter('')
                setCardStatusFilter('all')
              }}
            >
              清除筛选
            </Button>
          )}
        </div>
        <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreateSubjectOpen(true)}>
          新建科目
        </Button>
      </div>

      {!visibleSubjects.length ? (
        <Card>
          <Empty description={hasActiveFilter ? '没有匹配的科目或题卡' : '当前考试项目还没有科目'}>
            {hasActiveFilter ? (
              <Button
                onClick={() => {
                  setKeyword('')
                  setGradeFilter('')
                  setCardStatusFilter('all')
                }}
              >
                清除筛选条件
              </Button>
            ) : (
              <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreateSubjectOpen(true)}>
                新建科目
              </Button>
            )}
          </Empty>
        </Card>
      ) : (
        <div className="exam-tree-subjects">
          {visibleSubjects.map(({ subject, gradeRows, gradeCount, totalCards, matchingUnits }) => {
            const isSubjectOpen = effectiveOpenSubjects.includes(subject.id)
            const subjectConversionBadge =
              !statistics && subject.conversion_mode === 'none'
                ? '科目不赋分'
                : !statistics && subject.conversion_id
                  ? '已设科目默认赋分'
                  : ''
            return (
              <section key={subject.id} className={`exam-tree-subject ${isSubjectOpen ? 'is-open' : ''}`}>
                <div className="exam-tree-subject-head">
                  <button
                    type="button"
                    className="exam-tree-subject-toggle"
                    aria-expanded={isSubjectOpen}
                    onClick={() => toggleSubject(subject.id)}
                  >
                    <span className="exam-tree-chevron">
                      {isSubjectOpen ? <DownOutlined /> : <RightOutlined />}
                    </span>
                    <span className="exam-tree-subject-name">{subject.name}</span>
                    <span className="exam-tree-subject-meta">
                      {statistics ? `${totalCards} 个扫描单位` : `${gradeCount} 个年级 · ${totalCards} 份题卡`}
                      {subjectConversionBadge ? ` · ${subjectConversionBadge}` : ''}
                    </span>
                  </button>
                  <ListActionGroup className="exam-tree-subject-actions">
                    <ListActionButton
                      icon={<PlusOutlined />}
                      disabled={!availableGrades.length}
                      onClick={() => openCreateCard(subject)}
                    >
                      新建题卡
                    </ListActionButton>
                    <ListMoreMenu
                      ariaLabel={`${subject.name}更多操作`}
                      items={[
                        ...(!statistics && isSystemAdmin
                          ? [
                              {
                                key: 'conversion',
                                label: '赋分设置',
                                onClick: () =>
                                  setConversionTarget({
                                    subjectId: subject.id,
                                    label: subject.name,
                                  }),
                              },
                            ]
                          : []),
                        {
                          key: 'rename',
                          label: '编辑名称',
                          onClick: () => setRenameTarget({ kind: 'subjects', row: subject }),
                        },
                        { type: 'divider' as const },
                        {
                          key: 'delete',
                          label: '删除科目',
                          danger: true,
                          onClick: () => void openDelete('subjects', subject),
                        },
                      ]}
                    />
                  </ListActionGroup>
                </div>

                {isSubjectOpen && (
                  <div className="exam-tree-subject-body">
                    {statistics ? (
                      matchingUnits.length ? (
                        renderCards(subject, matchingUnits)
                      ) : (
                        <div className="exam-tree-empty-hint">
                          <span>该科目下暂无扫描单位，点击右侧「新建题卡」即可创建。</span>
                          {availableGrades.length > 0 ? (
                            <ListActionButton type="primary" icon={<PlusOutlined />} onClick={() => openCreateCard(subject)}>
                              新建题卡
                            </ListActionButton>
                          ) : (
                            <a href="#/people/grades">先去创建年级</a>
                          )}
                        </div>
                      )
                    ) : !gradeRows.length ? (
                      <div className="exam-tree-empty-hint">
                        <span>该科目下暂无题卡，点击右侧「新建题卡」并选择年级即可开始。</span>
                        {availableGrades.length > 0 ? (
                          <ListActionButton type="primary" icon={<PlusOutlined />} onClick={() => openCreateCard(subject)}>
                            新建题卡
                          </ListActionButton>
                        ) : (
                          <a href="#/people/grades">先去创建年级</a>
                        )}
                      </div>
                    ) : (
                      <div className="exam-tree-grades">
                        {gradeRows.map(({ grade, cards, totalGradeCards }) => {
                          const gradeKey = `${subject.id}:${grade.id}`
                          const isUnassigned = grade.id === unassignedGrade
                          const isGradeOpen = hasActiveFilter || !closedGrades[gradeKey]
                          const gradeConversions = (subject.grade_conversions || {}) as Record<string, string | null>
                          const hasGradeConvOverride = Object.prototype.hasOwnProperty.call(gradeConversions, grade.id)
                          const gradeConvLabel = hasGradeConvOverride
                            ? gradeConversions[grade.id]
                              ? '年级已指定赋分'
                              : '年级不赋分'
                            : ''

                          return (
                            <div key={gradeKey} className={`exam-tree-grade ${isGradeOpen ? 'is-open' : ''}`}>
                              <div className="exam-tree-grade-head">
                                <button
                                  type="button"
                                  className="exam-tree-grade-toggle"
                                  aria-expanded={isGradeOpen}
                                  onClick={() => toggleGrade(gradeKey)}
                                >
                                  <span className="exam-tree-chevron">
                                    {isGradeOpen ? <DownOutlined /> : <RightOutlined />}
                                  </span>
                                  <Tag color={isUnassigned ? 'warning' : gradeColor(grade.name)} style={{ marginInlineEnd: 0 }}>
                                    {grade.name}
                                  </Tag>
                                  <span className="exam-tree-grade-count">
                                    {cards.length} 份题卡
                                    {gradeConvLabel ? ` · ${gradeConvLabel}` : ''}
                                  </span>
                                </button>
                                {!isUnassigned && (
                                  <ListActionGroup className="exam-tree-grade-actions">
                                    <ListMoreMenu
                                      ariaLabel={`${subject.name}${grade.name}年级操作`}
                                      items={[
                                        {
                                          key: 'create-card',
                                          label: '在此年级新建题卡',
                                          onClick: () => openCreateCard(subject, grade.id),
                                        },
                                        ...(isSystemAdmin
                                          ? [
                                              {
                                                key: 'conversion',
                                                label: '年级赋分设置',
                                                onClick: () =>
                                                  setConversionTarget({
                                                    subjectId: subject.id,
                                                    gradeId: grade.id,
                                                    label: `${subject.name} · ${grade.name}`,
                                                  }),
                                              },
                                            ]
                                          : []),
                                        {
                                          key: 'edit-grade',
                                          label: '编辑全局年级名称',
                                          onClick: () => {
                                            gradeForm.setFieldsValue({ name: grade.name })
                                            setEditingGrade(grade)
                                          },
                                        },
                                        ...(totalGradeCards === 0
                                          ? [
                                              { type: 'divider' as const },
                                              {
                                                key: 'remove-grade',
                                                label: '移除科目年级关联',
                                                danger: true,
                                                onClick: () => {
                                                  Modal.confirm({
                                                    title: `移除「${subject.name}」与「${grade.name}」的关联？`,
                                                    content: '全局年级、班级和学生资料保留。',
                                                    okText: '确认移除',
                                                    okButtonProps: { danger: true },
                                                    onOk: () => removeSubjectGrade(subject.id, grade.id),
                                                  })
                                                },
                                              },
                                            ]
                                          : []),
                                      ]}
                                    />
                                  </ListActionGroup>
                                )}
                              </div>
                              {isGradeOpen && (
                                <div className="exam-tree-grade-body">
                                  {!cards.length ? (
                                    <div className="exam-tree-empty-hint">
                                      <span>该年级下暂无题卡</span>
                                      {!isUnassigned && (
                                        <ListActionButton onClick={() => openCreateCard(subject, grade.id)}>
                                          新建题卡
                                        </ListActionButton>
                                      )}
                                    </div>
                                  ) : (
                                    renderCards(subject, cards, grade.id)
                                  )}
                                </div>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )}
              </section>
            )
          })}
        </div>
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
          {statistics ? (
            <StatisticsGroupFields grades={availableGrades} />
          ) : (
            <Form.Item name="grade_id" label="所属年级" rules={[{ required: true, message: '请选择所属年级' }]}>
              <TagPicker
                options={availableGrades.map(g => ({ label: g.name, value: g.id, color: gradeColor(g.name) }))}
                emptyText={<a href="#/people/grades">请先创建年级</a>}
              />
            </Form.Item>
          )}
          <Form.Item name="template_creation" label="制卡方式">
            <TemplateCreationField />
          </Form.Item>
          {!statistics && <CardConversionFields projectId={project.id} />}
        </Form>
      </Modal>

      <Modal
        title="编辑年级"
        open={!!editingGrade}
        onCancel={() => !busy && setEditingGrade(null)}
        onOk={() => gradeForm.submit()}
        confirmLoading={busy}
      >
        <Typography.Paragraph type="secondary">
          年级属于全局资料，名称修改会同步显示在所有考试及人员管理中。
        </Typography.Paragraph>
        <Form form={gradeForm} layout="vertical" onFinish={saveGradeName}>
          <Form.Item name="name" label="年级名称" rules={[{ required: true, whitespace: true, message: '请填写年级名称' }]}>
            <TagPicker
              allowCustom
              maxLength={60}
              options={GRADE_PRESETS.map(g => ({ label: g, value: g, color: gradeColor(g) }))}
              customPlaceholder="点击标签快速填充或输入年级名称"
            />
          </Form.Item>
        </Form>
      </Modal>

      <Drawer
        title={conversionTarget ? `赋分设置 · ${conversionTarget.label}` : '赋分设置'}
        width={680}
        open={!!conversionTarget}
        onClose={() => {
          setConversionTarget(null)
          onConversionDrawerClose?.()
        }}
      >
        {conversionTarget && (
          <ScopeConversionPanel
            key={`${conversionTarget.subjectId}:${conversionTarget.gradeId || 'default'}`}
            projectId={project.id}
            kind="subjects"
            targetId={conversionTarget.subjectId}
            gradeId={conversionTarget.gradeId}
            subjectId={conversionTarget.subjectId}
            scopeTitle={conversionTarget.gradeId ? '年级赋分绑定设置' : '科目默认赋分设置'}
            onChanged={refresh}
          />
        )}
      </Drawer>
      <RenameModal target={renameTarget} onClose={() => setRenameTarget(null)} refresh={refresh} />
      <CardGradeModal
        group={gradeAssignCard}
        grades={grades}
        statistics={statistics}
        onClose={() => setGradeAssignCard(null)}
        onSaved={refresh}
      />
      {deleteModal}
    </div>
  )
}
