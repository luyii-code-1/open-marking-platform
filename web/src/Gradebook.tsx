import { useEffect, useMemo, useState } from 'react'
import { ArrowRightOutlined } from '@ant-design/icons'
import { Alert, Card, Empty, Input, Segmented, Select, Space, Tabs, Tag, Typography } from 'antd'
import { UnpublishedResultsNotice } from './UnpublishedResultsNotice'
import { Table } from './DataTable'
import { Button } from './Button'
import { ErrorNotice } from './EntityTable'
import { examOption } from './ExamName'
import { MultipleRecordSelect } from './RecordSelect'
import { ExportPreviewModal, FilterSummaryBar, type FilterChip, type ReportColumn } from './ReportToolkit'
import { ClassTags, DEFAULT_CLASS_TAGS, gradeColor } from './SchoolTags'
import { MultiTagPicker } from './TagPicker'
import { useResource, type Row } from './api'

type Scope = { projectId?: string; subjectId?: string; gradeId?: string; groupId?: string; classId?: string }
type Report = {
  rows: Row[]
  columns: ReportColumn[]
  total: number
  version: string
  options: Record<string, Row[]>
  all_published?: boolean
  in_progress?: boolean
  unpublished_count?: number
  pending_count?: number
  partial_count?: number
}
const blank: Report = { rows: [], columns: [], total: 0, version: '', options: {} }

const statusColors: Record<string, string> = {
  已完成: 'green',
  待结分: 'processing',
  缺考: 'warning',
  未扫描: 'default',
  同科答卷重复: 'error',
}

const numericKeys = new Set(['total', 'rank'])

function formatCell(value: unknown, row: Row, key: string, metric: string, showConversionFlow = true) {
  if (key === 'answer') {
    const label = value === null || value === undefined ? '未设' : String(value)
    return <Tag color={label === '未设' ? 'default' : 'green'}>{label}</Tag>
  }
  if (key.startsWith('opt_') && key !== 'opt_blank') {
    const letter = key.slice(4)
    const isCorrect = Array.isArray(row._option_meta?.answers) && row._option_meta.answers.includes(letter)
    const textVal = value === null || value === undefined || value === '' ? '—' : String(value)
    return isCorrect && textVal !== '—' ? <Tag color="green">{textVal}</Tag> : <span className="numeric-cell">{textVal}</span>
  }
  if (key === 'status') {
    const label = value === null || value === undefined ? '—' : String(value)
    return <Tag color={statusColors[label] || 'default'}>{label}</Tag>
  }
  if (key === 'note') {
    const text = value === null || value === undefined ? '' : String(value)
    return text ? <Typography.Text type="warning">{text}</Typography.Text> : '—'
  }
  if (value === null || value === undefined || value === '') {
    if (metric === 'converted' && row.note && String(row.note).includes('未配置赋分')) {
      return <Typography.Text type="secondary">未配置</Typography.Text>
    }
    return '—'
  }
  if (
    showConversionFlow &&
    metric === 'converted' &&
    typeof value === 'number' &&
    key !== 'rank' &&
    row._raw &&
    typeof row._raw[key] === 'number'
  ) {
    const rawVal = row._raw[key] as number
    const delta = Math.round((value - rawVal) * 100) / 100
    const deltaLabel = delta > 0 ? `+${delta}` : delta < 0 ? String(delta) : '±0'
    const tone = delta > 0 ? 'is-up' : delta < 0 ? 'is-down' : 'is-flat'
    return (
      <span className="conversion-score-flow numeric-cell" title={`原始分 ${rawVal}，赋分变化 ${deltaLabel}，赋分后 ${value}`}>
        <span className="conversion-raw">{rawVal}</span>
        <span className="conversion-link" aria-hidden="true">
          <span className="conversion-line" />
          <span className={`conversion-delta ${tone}`}>{deltaLabel}</span>
          <ArrowRightOutlined className="conversion-arrow" />
        </span>
        <strong className="conversion-final">{value}</strong>
      </span>
    )
  }
  if (key === 'total') {
    return <strong className="numeric-cell">{String(value)}</strong>
  }
  return <span className={typeof value === 'number' || numericKeys.has(key) ? 'numeric-cell' : undefined}>{String(value)}</span>
}

export function Gradebook({ projectId, subjectId, gradeId, groupId, classId, compact, combined, teacher, skipUnpublishedNotice }: Scope & { compact?: boolean; combined?: boolean; teacher?: boolean; skipUnpublishedNotice?: boolean }) {
  const projects = useResource<Row[]>('/analysis/exams', [])
  const schoolTags = useResource<Row[]>(projectId ? null : '/tags?category=school', [])
  const [schoolFilter, setSchoolFilter] = useState('')
  const [chosen, setChosen] = useState('')
  const selectable = useMemo(() => projects.data.filter(
    p => !schoolFilter || (p.school_tags || []).includes(schoolFilter),
  ).reverse().sort((a, b) => (b.created_at || 0) - (a.created_at || 0)), [projects.data, schoolFilter])
  const project = projectId || (selectable.some(p => p.id === chosen) ? chosen : selectable[0]?.id || '')
  const projectName = projects.data.find(p => p.id === project)?.name || ''
  const schoolOptions = useMemo(() => {
    const names = new Set<string>()
    schoolTags.data.filter(t => t.category === 'school').forEach(t => { if (t.name) names.add(String(t.name)) })
    projects.data.forEach(p => (p.school_tags || []).forEach((s: string) => names.add(s)))
    return [...names].sort().map(s => ({ label: s, value: s }))
  }, [schoolTags.data, projects.data])
  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      {!projectId && (
        <Card size="small">
          <Space direction="vertical" size={8} style={{ width: '100%' }}>
            <ErrorNotice error={projects.error} retry={projects.reload} />
            <Space wrap>
              {schoolOptions.length > 0 && (
                <>
                  <span>学校</span>
                  <Select
                    allowClear
                    aria-label="按学校筛选项目"
                    placeholder="全部学校"
                    value={schoolFilter || undefined}
                    options={schoolOptions}
                    onChange={val => setSchoolFilter(val || '')}
                    style={{ minWidth: 160 }}
                  />
                </>
              )}
              <span>考试项目</span>
              <Select
                aria-label="选择考试项目"
                showSearch
                optionFilterProp="searchText"
                placeholder="选择考试项目"
                loading={projects.loading}
                value={project || undefined}
                options={selectable.map(examOption)}
                onChange={setChosen}
                style={{ minWidth: 260, maxWidth: 'min(420px, 85vw)' }}
              />
            </Space>
          </Space>
        </Card>
      )}
      {project ? (
        <GradebookScope
          key={[project, subjectId, gradeId, groupId, classId].join(':')}
          projectId={project}
          projectName={projectName}
          subjectId={subjectId}
          gradeId={gradeId}
          groupId={groupId}
          classId={classId}
          compact={compact}
          combined={combined}
          teacher={teacher}
          skipUnpublishedNotice={skipUnpublishedNotice}
        />
      ) : (
        <Card>
          <Empty description={projects.loading ? '正在加载考试项目…' : '暂无可查看或导出的考试成绩'} />
        </Card>
      )}
    </Space>
  )
}

function summarizeNames(names: string[], limit = 2) {
  const clean = [...new Set(names.map(s => String(s || '').trim()).filter(Boolean))]
  if (!clean.length) return ''
  return clean.length <= limit ? clean.join('、') : `${clean.slice(0, limit).join('、')}等${clean.length}项`
}

function GradebookScope({ projectId, projectName, subjectId, gradeId, groupId, classId, compact, combined, teacher, skipUnpublishedNotice }: Scope & { projectName?: string; compact?: boolean; combined?: boolean; teacher?: boolean; skipUnpublishedNotice?: boolean }) {
  const [view, setView] = useState<'totals' | 'items' | 'options'>('totals')
  const [metric, setMetric] = useState<'raw' | 'converted'>('raw')
  const [section, setSection] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(50)
  const [sortBy, setSortBy] = useState('')
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc' | ''>('')
  const [filters, setFilters] = useState<Record<string, string[]>>({})
  const [text, setText] = useState('')
  const [q, setQ] = useState('')
  const [exporting, setExporting] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)

  const activeMetric = view === 'totals' && !section ? metric : 'raw'
  const itemsScoped = !!(groupId || subjectId || filters.subject_ids?.length || filters.group_ids?.length)
  useEffect(() => { if (view === 'items' && !itemsScoped) setView('totals') }, [view, itemsScoped])
  const baseParams = useMemo(() => {
    const params = new URLSearchParams({ project_id: projectId!, view, metric: activeMetric, q })
    if (subjectId) params.set('subject_id', subjectId)
    if (gradeId) params.set('grade_id', gradeId)
    if (groupId) params.set('group_id', groupId)
    if (section) params.set('section', section)
    Object.entries(filters).forEach(([key, ids]) => {
      if (ids.length) params.set(key, ids.join(','))
    })
    if (classId) params.set('class_ids', classId)
    if (sortBy && sortOrder) {
      params.set('sort_by', sortBy)
      params.set('sort_order', sortOrder)
    }
    return params
  }, [projectId, view, activeMetric, q, subjectId, gradeId, groupId, classId, section, filters, sortBy, sortOrder])

  const snapshotScopeKey = useMemo(() => JSON.stringify([
    projectId, subjectId, gradeId, groupId, classId, section, activeMetric, view,
    filters.subject_ids || [], filters.grade_ids || [], filters.group_ids || [], filters.class_ids || [], filters.school_tags || [],
    refreshKey,
  ]), [projectId, subjectId, gradeId, groupId, classId, section, activeMetric, view, filters.subject_ids, filters.grade_ids, filters.group_ids, filters.class_ids, filters.school_tags, refreshKey])
  const readSnapshot = useMemo(() => crypto.randomUUID(), [snapshotScopeKey])
  const queryParams = new URLSearchParams(baseParams)
  queryParams.set('page', String(page))
  queryParams.set('page_size', String(pageSize))
  queryParams.set('read_snapshot', readSnapshot)
  const data = useResource<Report>(view === 'items' && !itemsScoped ? null : `/gradebook?${queryParams}`, blank)

  const change = (key: string, ids: string[]) => {
    setFilters(current => ({ ...current, [key]: ids }))
    if (key === 'subject_ids' || key === 'group_ids') {
      setSortBy('')
      setSortOrder('')
    }
    setPage(1)
  }

  const resetAll = () => {
    setFilters({})
    setSection('')
    setText('')
    setQ('')
    setSortBy('')
    setSortOrder('')
    setPage(1)
  }

  const filterChips = useMemo<FilterChip[]>(() => {
    const groups: [string, string, Row[]][] = [
      ['school_tags', '学校', data.data.options.schools || []],
      ['subject_ids', '科目', data.data.options.subjects || []],
      ['grade_ids', '年级', data.data.options.grades || []],
      ['class_ids', '班级', data.data.options.classes || []],
      ['student_ids', '学生', data.data.options.students || []],
      ['group_ids', '题卡', data.data.options.groups || []],
      ['statuses', '状态', data.data.options.statuses || []],
    ]
    const chips: FilterChip[] = groups.flatMap(([key, label, options]) =>
      (filters[key] || []).map(id => ({
        key: `${key}:${id}`,
        label: `${label}：${options.find(o => o.id === id)?.name || id}`,
        onRemove: () => change(key, (filters[key] || []).filter(v => v !== id)),
      })),
    )
    if (q.trim()) {
      chips.push({
        key: 'q',
        label: `关键词：${q.trim()}`,
        onRemove: () => {
          setText('')
          setQ('')
          setPage(1)
        },
      })
    }
    return chips
  }, [filters, data.data.options, q])

  const columns = useMemo(() => {
    const cols = data.data.columns
    const pinIdentity = cols.length > 7
    const ascFirstKeys = new Set(['rank', 'candidate_number', 'name', 'grade', 'class_name', 'status', 'note', 'subject', 'group', 'number', 'question_type', 'answer'])
    return cols.map(c => {
      const identity = c.key === 'candidate_number' || c.key === 'name' || c.key === 'subject' || c.key === 'number' || (view === 'items' && c.key === 'total')
      const isMeta = identity && c.key !== 'total' || c.key === 'grade' || c.key === 'class_name' || c.key === 'rank_subjects' || c.key === 'status' || c.key === 'group' || c.key === 'question_type' || c.key === 'answer'
      return {
        key: c.key,
        title: c.label,
        dataIndex: c.key,
        sorter: true,
        sortOrder: sortBy === c.key ? (sortOrder === 'asc' ? ('ascend' as const) : sortOrder === 'desc' ? ('descend' as const) : null) : null,
        sortDirections: ascFirstKeys.has(c.key) ? (['ascend', 'descend'] as ('ascend' | 'descend')[]) : (['descend', 'ascend'] as ('ascend' | 'descend')[]),
        fixed: pinIdentity && identity ? ('left' as const) : undefined,
        width: c.key === 'candidate_number' ? (compact ? 112 : 132) : c.key === 'name' ? (compact ? 92 : 104) : c.key === 'total' ? 84 : c.key === 'rank' ? 86 : c.key === 'status' ? 116 : c.key === 'note' ? 220 : undefined,
        align: !isMeta && c.key !== 'note' ? ('right' as const) : ('left' as const),
        ellipsis: c.key === 'note',
        render: (value: unknown, row: Row) => formatCell(value, row, c.key, activeMetric),
      }
    })
  }, [data.data.columns, activeMetric, compact, view, sortBy, sortOrder])

  const searchPending = text.trim() !== q.trim()

  const defaultFilenameBase = useMemo(() => {
    const opts = data.data.options || {}
    const pickNames = (ids: string[] | undefined, list: Row[] | undefined) =>
      (ids || []).map(id => list?.find(o => o.id === id)?.name || id)
    const gradeNames = pickNames(filters.grade_ids?.length ? filters.grade_ids : gradeId ? [gradeId] : [], opts.grades)
    const tagNames = [...(filters.class_tags || []), ...(filters.tags || [])]
    const subjectNames = pickNames(filters.subject_ids?.length ? filters.subject_ids : subjectId ? [subjectId] : [], opts.subjects)
    const cardName = opts.groups?.find(card => card.id === groupId)?.name
    const classNames = pickNames(classId ? [classId] : filters.class_ids, opts.classes)
    const viewLabel =
      view === 'options'
        ? '选项分布'
        : view === 'items'
          ? '小题分'
          : activeMetric === 'converted'
            ? '成绩(赋分)'
            : '成绩(原始分)'
    const sectionLabel = (opts.subject_sections || []).find(s => s.id === section)?.name
    const parts = [
      summarizeNames(gradeNames),
      summarizeNames(tagNames),
      projectName || '',
      cardName?.replace(/ · Default$/, '') || summarizeNames(subjectNames),
      sectionLabel || '',
      summarizeNames(classNames),
      viewLabel,
    ].filter(Boolean)
    return parts.join('-') || '成绩'
  }, [data.data.options, filters, gradeId, subjectId, groupId, classId, projectName, view, activeMetric, section])

  const searchInput = (
    <Input.Search
      aria-label="搜索考生"
      placeholder="姓名或准考证号"
      style={{ width: 230 }}
      value={text}
      onChange={e => {
        const next = e.target.value
        setText(next)
        if (!next && q) {
          setQ('')
          setPage(1)
        }
      }}
      onSearch={value => {
        setQ(value)
        setPage(1)
      }}
      allowClear
    />
  )

  const filterPanel = (
    <Card size="small">
      <Space direction="vertical" size={10} style={{ width: '100%' }}>
        {!classId && (data.data.options.schools || []).length > 0 && (
          <Space wrap align="center">
            <Typography.Text type="secondary">学校</Typography.Text>
            <MultiTagPicker
              compact
              aria-label="学校"
              options={(data.data.options.schools || []).map(s => ({ value: s.id, label: s.name, color: 'geekblue' }))}
              value={filters.school_tags || []}
              onChange={ids => change('school_tags', ids)}
            />
          </Space>
        )}
        {!classId && !gradeId && (data.data.options.grades || []).length > 0 && (
          <Space wrap align="center">
            <Typography.Text type="secondary">年级</Typography.Text>
            <MultiTagPicker
              compact
              aria-label="年级"
              options={(data.data.options.grades || []).map(g => ({ value: g.id, label: g.name, color: gradeColor(g.name) }))}
              value={filters.grade_ids}
              onChange={ids => change('grade_ids', ids)}
            />
          </Space>
        )}
        {!combined && !subjectId && (data.data.options.subjects || []).length > 0 && (
          <Space wrap align="center">
            <Typography.Text type="secondary">科目</Typography.Text>
            <MultiTagPicker
              compact
              showSelectAll
              aria-label="科目"
              options={(data.data.options.subjects || []).map(s => ({ value: s.id, label: s.name }))}
              value={filters.subject_ids}
              onChange={ids => change('subject_ids', ids)}
            />
          </Space>
        )}
        {!combined && (data.data.options.subject_sections || []).length > 0 && (
          <Space wrap align="center">
            <Typography.Text type="secondary">技术分科</Typography.Text>
            <Segmented
              aria-label="技术分科"
              value={section}
              onChange={v => {
                const next = String(v || '')
                setSection(next)
                if (next) setMetric('raw')
                setSortBy('')
                setSortOrder('')
                setPage(1)
              }}
              options={[
                { value: '', label: '全卷' },
                ...(data.data.options.subject_sections || []).map(s => ({ value: s.id, label: s.name })),
              ]}
            />
            {section && <Typography.Text type="secondary" style={{ fontSize: 12 }}>分科统计按原始分计，赋分仅针对技术总分</Typography.Text>}
          </Space>
        )}
        {(data.data.options.statuses || []).length > 0 && (
          <Space wrap align="center">
            <Typography.Text type="secondary">成绩状态</Typography.Text>
            <MultiTagPicker
              compact
              aria-label="成绩状态"
              options={(data.data.options.statuses || []).map(r => ({ value: r.id, label: r.name }))}
              value={filters.statuses || []}
              onChange={ids => change('statuses', ids)}
            />
          </Space>
        )}
        <Space wrap align="start">
          {!classId && <><MultipleRecordSelect
            title="班级"
            records={data.data.options.classes || []}
            value={filters.class_ids}
            onChange={ids => change('class_ids', ids)}
            fields={[
              {
                key: 'grade',
                label: '年级',
                options: [...new Set((data.data.options.classes || []).map(c => String(c.grade_name || '')).filter(Boolean))].map(value => ({
                  value,
                  label: value,
                })),
                values: c => [c.grade_name || ''],
              },
              {
                key: 'tag',
                label: '班级标签',
                options: [
                  ...new Set(
                    [...DEFAULT_CLASS_TAGS, ...(data.data.options.classes || []).flatMap(c => (Array.isArray(c.tags) ? c.tags.map(String) : []))].filter(
                      Boolean,
                    ),
                  ),
                ].map(value => ({ value, label: value })),
                values: c => c.tags || [],
              },
            ]}
            columns={[
              { title: '班级', render: (_, c) => c.class_name || c.name },
              { title: '年级', render: (_, c) => c.grade_name || '—' },
              { title: '标签', render: (_, c) => <ClassTags tags={c.tags} /> },
            ]}
          />
          <MultipleRecordSelect
            title="学生"
            records={data.data.options.students || []}
            value={filters.student_ids}
            onChange={ids => change('student_ids', ids)}
          /></>}
          {!combined && !groupId && (
            <MultipleRecordSelect
              title="题卡"
              records={data.data.options.groups || []}
              value={filters.group_ids}
              onChange={ids => change('group_ids', ids)}
            />
          )}
          {!compact && searchInput}
          {!compact && searchPending && (
            <Button type="primary" onClick={() => { setQ(text); setPage(1) }}>
              查询
            </Button>
          )}
          {filterChips.length > 0 && <Button onClick={resetAll}>重置条件</Button>}
        </Space>
        <FilterSummaryBar
          chips={filterChips}
          onReset={resetAll}
          summary={data.loaded ? (view === 'options' ? `共 ${data.data.total} 道客观题` : `共 ${data.data.total} 名学生`) : undefined}
        />
      </Space>
    </Card>
  )

  return (
    <Space direction="vertical" size={compact ? 6 : 12} style={{ width: '100%' }}>
      {teacher && !skipUnpublishedNotice && <UnpublishedResultsNotice incomplete={data.loaded && !data.error && data.data.all_published === false} />}
      {compact && <div className="subject-results-tools">
        {searchInput}
        {!classId && <Select
          mode="multiple"
          allowClear
          optionFilterProp="label"
          aria-label="筛选班级"
          placeholder="全部可见班级"
          value={filters.class_ids || []}
          options={(data.data.options.classes || []).map(c => ({ value: c.id, label: c.name }))}
          onChange={ids => change('class_ids', ids)}
        />}
      </div>}
      {compact ? (
        <details className="score-fold">
          <summary>更多筛选{filterChips.length > 0 ? '（已筛选）' : ''}</summary>
          {filterPanel}
        </details>
      ) : filterPanel}

      <Card size={compact ? "small" : "default"}>
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <ErrorNotice error={data.error} retry={data.reload} />
          {data.loaded && (data.data.in_progress || data.data.all_published === false) && (
            <Alert
              type="warning"
              showIcon
              message={
                data.data.all_published === false
                  ? `当前范围包含未发布成绩（${data.data.unpublished_count ?? 0} 张题卡未发布${data.data.partial_count ? `、${data.data.partial_count} 份部分已评` : ''}），总分按目前已评分题目实时累计。`
                  : `当前范围尚有 ${data.data.pending_count ?? 0} 份答卷正在批阅中，已评分题目按当前得分实时累计。`
              }
            />
          )}
          {combined && <Typography.Text type="secondary">汇总当前班级内你可查看的科目。</Typography.Text>}
          {!compact && <Typography.Text type="secondary" style={{ fontSize: 13 }}>
            {view === 'options'
              ? '按当前可见班级与筛选条件统计各客观题选项分布及正答率（绿色高亮为标准答案选项）。'
              : groupId
                ? '当前题卡成绩按总分从高到低排序，同分按高考同分规则及姓名首字母排序；小题分含总分列并按题号排列。'
                : '按当前可见范围实时汇总成绩，默认按总分排序，同分依次按文化总分、语数总分、语数单科最高分、外语、选考单科高分及姓名首字母排序。'}
          </Typography.Text>}
          <Table
          className={compact ? 'gradebook-detail-table' : undefined}
          rowClassName={compact ? (_, index) => index % 2 ? 'gradebook-row-alt' : '' : undefined}
          viewportBottomGap={compact ? 8 : undefined}
          query=""
          serverSort
          columnChooser
          exportable={false}
          rowKey={view === 'options' ? 'row_key' : 'student_id'}
          loading={data.loading}
          dataSource={data.data.rows}
          columns={columns}
          onChange={(_pagination, _filters, sorter) => {
            const current = Array.isArray(sorter) ? sorter[0] : sorter
            const nextKey = current?.order ? String(current.columnKey ?? current.field ?? '') : ''
            const nextOrder = current?.order === 'ascend' ? 'asc' : current?.order === 'descend' ? 'desc' : ''
            if (nextKey !== sortBy || nextOrder !== sortOrder) {
              setSortBy(nextKey)
              setSortOrder(nextOrder)
              setPage(1)
            }
          }}
          locale={{
            emptyText: filterChips.length ? (
              <Empty description="当前筛选条件下暂无成绩记录">
                <Button onClick={resetAll}>重置条件</Button>
              </Empty>
            ) : (
              <Empty description={groupId ? '当前题卡暂无成绩数据' : '当前范围暂无成绩数据'} />
            ),
          }}
          toolbar={
            <div className="gradebook-toolbar">
              <Tabs
                size="small"
                activeKey={view}
                onChange={v => {
                  setView(v as 'totals' | 'items' | 'options')
                  setSortBy('')
                  setSortOrder('')
                  setPage(1)
                }}
                items={[
                  { key: 'totals', label: combined ? '总成绩' : groupId ? '学生总分' : '学生成绩' },
                  ...(itemsScoped ? [{ key: 'items', label: '小题得分' }] : []),
                ]}
              />
              <Space wrap>
                {view === 'totals' && (
                  <Segmented<'raw' | 'converted'>
                    aria-label="总分口径"
                    value={activeMetric}
                    onChange={v => {
                      setMetric(v)
                      setPage(1)
                    }}
                    options={[
                      { value: 'raw', label: '原始分（裸分）' },
                      { value: 'converted', label: '赋分模式', disabled: !!section },
                    ]}
                  />
                )}
                <Button loading={data.loading} onClick={() => { setPage(1); setRefreshKey(key => key + 1) }}>
                  刷新
                </Button>
                {(view !== 'items' || groupId) && <Button type="primary" disabled={!data.loaded || data.loading || !!data.error} onClick={() => setExporting(true)}>
                  导出与预览
                </Button>}
              </Space>
            </div>
          }
          pagination={{
            current: page,
            pageSize,
            total: data.data.total,
            onChange: (nextPage, nextSize) => {
              if (nextSize && nextSize !== pageSize) {
                setPageSize(nextSize)
                setPage(1)
              } else {
                setPage(nextPage)
              }
            },
            showSizeChanger: true,
            pageSizeOptions: ['50', '100', '200'],
            showTotal: (total, range) => `第 ${range[0]}-${range[1]} 条 / 共 ${total} 人`,
          }}
        />
        </Space>
      </Card>

      {exporting && (view !== 'items' || groupId) && (
        <ExportPreviewModal
          key={baseParams.toString()}
          title="导出配置与预览"
          open
          onClose={() => setExporting(false)}
          columns={data.data.columns}
          previewPath="/gradebook"
          baseParams={baseParams}
          rowKey={view === 'options' ? 'row_key' : 'student_id'}
          filenameBase={defaultFilenameBase}
          renderCell={(value, row, key) => formatCell(value, row, key, activeMetric, false)}
        />
      )}
    </Space>
  )
}
