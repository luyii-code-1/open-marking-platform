import { useMemo, useState } from 'react'
import { Alert, Card, Checkbox, Col, Empty, Row as AntRow, Select, Space, Statistic, Tag, Typography } from 'antd'
import { Table } from './DataTable'
import { ErrorNotice } from './EntityTable'
import { Button } from './Button'
import { ListActionButton, ListActionGroup } from './ListActions'
import { SingleSubjectOverview } from './SingleSubjectOverview'
import { useResource, type Row } from './api'

type OverviewPayload = {
  project_id: string
  project_name: string
  school_tags: string[]
  all_published: boolean
  in_progress: boolean
  unpublished_count: number
  pending_submissions: number
  notice: string
  total_summary: Row
  subjects: Row[]
  schools: Row[]
  filter_options: {
    schools: string[]
    grades: { id: string; name: string }[]
    classes: { id: string; name: string; grade: string; school_tags: string[] }[]
  }
}

const fmt = (value: unknown, suffix = '') =>
  value === null || value === undefined || value === '' ? '—' : `${value}${suffix}`

export function ExamScoreOverview({
  initialProjectId,
  onOpenCard,
}: {
  initialProjectId?: string
  onOpenCard?: (projectId: string, groupId: string) => void
}) {
  const projects = useResource<Row[]>('/projects', [])
  const tags = useResource<Row[]>('/tags?category=school', [])
  const [schoolFilter, setSchoolFilter] = useState('')
  const [chosenProject, setChosenProject] = useState(initialProjectId || '')
  const [gradeId, setGradeId] = useState('')
  const [classId, setClassId] = useState('')
  const [focusGroupId, setFocusGroupId] = useState('')
  const [includeAbsent, setIncludeAbsent] = useState(false)

  const examProjects = useMemo(() => {
    const base = projects.data.filter(p => p.category !== 'statistics')
    if (!schoolFilter) return base
    return base.filter(p => (p.school_tags || []).includes(schoolFilter))
  }, [projects.data, schoolFilter])

  const projectId = useMemo(() => {
    if (chosenProject && examProjects.some(p => p.id === chosenProject)) return chosenProject
    return examProjects[0]?.id || ''
  }, [chosenProject, examProjects])

  const schoolOptions = useMemo(() => {
    const set = new Set<string>()
    tags.data.filter(t => t.category === 'school').forEach(t => { if (t.name) set.add(t.name) })
    projects.data.forEach(p => (p.school_tags || []).forEach((s: string) => set.add(s)))
    return [...set].sort().map(s => ({ value: s, label: s }))
  }, [tags.data, projects.data])

  const query = useMemo(() => {
    if (!projectId) return null
    const params = new URLSearchParams({ project_id: projectId, include_absent: String(includeAbsent) })
    if (schoolFilter) params.set('school_tag', schoolFilter)
    if (gradeId) params.set('grade_id', gradeId)
    if (classId) params.set('class_id', classId)
    return `/analysis/project-overview?${params}`
  }, [projectId, schoolFilter, gradeId, classId, includeAbsent])

  const overview = useResource<OverviewPayload | null>(query, null)
  const data = overview.data
  const total: Row = data?.total_summary || ({} as Row)

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <ErrorNotice error={projects.error || overview.error} retry={overview.reload} />
      <Card size="small">
        <Space wrap size={10}>
          <Select
            allowClear
            showSearch
            placeholder="全部学校"
            style={{ minWidth: 160 }}
            value={schoolFilter || undefined}
            options={schoolOptions}
            onChange={value => {
              setSchoolFilter(value || '')
              setClassId('')
              setFocusGroupId('')
            }}
          />
          <Select
            showSearch
            optionFilterProp="label"
            placeholder="选择考试项目"
            style={{ minWidth: 260, maxWidth: 'min(420px, 85vw)' }}
            loading={projects.loading}
            value={projectId || undefined}
            options={examProjects.map(p => ({
              value: p.id,
              label: (p.school_tags?.length ? `${p.name}（${p.school_tags.join('、')}）` : p.name),
            }))}
            onChange={value => {
              setChosenProject(value)
              setGradeId('')
              setClassId('')
              setFocusGroupId('')
            }}
          />
          <Select
            allowClear
            showSearch
            optionFilterProp="label"
            placeholder="查看范围（默认全部科目）"
            style={{ minWidth: 200 }}
            value={focusGroupId || undefined}
            options={(data?.subjects || []).map(s => ({
              value: s.group_id,
              label: [s.subject_name, s.grade_name, s.group_name].filter(Boolean).join(' · '),
            }))}
            onChange={value => setFocusGroupId(value || '')}
          />
          <Select
            allowClear
            placeholder="全部年级"
            style={{ minWidth: 140 }}
            value={gradeId || undefined}
            options={(data?.filter_options.grades || []).map(g => ({ value: g.id, label: g.name }))}
            onChange={value => {
              setGradeId(value || '')
              setClassId('')
            }}
          />
          <Select
            allowClear
            showSearch
            optionFilterProp="label"
            placeholder="全部班级"
            style={{ minWidth: 180 }}
            value={classId || undefined}
            options={(data?.filter_options.classes || []).map(c => ({
              value: c.id,
              label: c.grade ? `${c.grade} · ${c.name}` : c.name,
            }))}
            onChange={value => setClassId(value || '')}
          />
          {!focusGroupId && (
            <Checkbox checked={includeAbsent} onChange={e => setIncludeAbsent(e.target.checked)}>
              缺考按 0 分计入统计
            </Checkbox>
          )}
          <Button onClick={() => void overview.reload()} loading={overview.loading} disabled={!projectId}>
            刷新
          </Button>
        </Space>
      </Card>

      {!projectId ? (
        <Card>
          <Empty description={projects.loading ? '正在加载考试项目…' : '当前筛选下暂无考试项目'} />
        </Card>
      ) : focusGroupId ? (
        <SingleSubjectOverview
          key={focusGroupId}
          groupId={focusGroupId}
          classIds={classId ? [classId] : undefined}
          schoolTags={schoolFilter ? [schoolFilter] : undefined}
          onBack={() => setFocusGroupId('')}
        />
      ) : (
        <>
          {data?.in_progress && (
            <Alert
              type="warning"
              showIcon
              message={data.all_published ? '部分答卷仍在评阅中' : '包含未发布或批阅中科目'}
              description={data.notice || '以下总分与各科数据基于目前已评分题目实时计算，供内部及时跟踪学情。'}
            />
          )}
          <Card
            size="small"
            title={
              <Space wrap>
                <span>{data?.project_name || '全科总览'}</span>
                {(data?.school_tags || []).map(tag => (
                  <Tag key={tag} color="blue">{tag}</Tag>
                ))}
                {data && (
                  <Tag color={data.all_published ? 'green' : 'orange'}>
                    {data.all_published ? '全部已发布' : '含未发布科目'}
                  </Tag>
                )}
              </Space>
            }
          >
            <AntRow gutter={[16, 12]}>
              <Col xs={12} sm={8} md={6} lg={3}>
                <Statistic title="应考 / 已算分" value={`${fmt(total.records)} / ${fmt(total.analyzed)}`} />
              </Col>
              <Col xs={12} sm={8} md={6} lg={3}>
                <Statistic
                  title="全科平均分"
                  value={fmt(total.average)}
                  suffix={
                    total.full_score != null
                      ? `/ ${total.full_score}`
                      : total.mixed_full_scores && total.full_score_min != null && total.full_score_max != null
                        ? `（满分 ${total.full_score_min}–${total.full_score_max}）`
                        : undefined
                  }
                />
              </Col>
              <Col xs={12} sm={8} md={6} lg={3}>
                <Statistic title="全科中位数" value={fmt(total.median)} />
              </Col>
              <Col xs={12} sm={8} md={6} lg={3}>
                <Statistic title="最高 / 最低" value={`${fmt(total.maximum)} / ${fmt(total.minimum)}`} />
              </Col>
              <Col xs={12} sm={8} md={6} lg={3}>
                <Statistic title="标准差" value={fmt(total.standard_deviation)} />
              </Col>
              <Col xs={12} sm={8} md={6} lg={3}>
                <Statistic title="平均得分率" value={fmt(total.score_rate, '%')} />
              </Col>
              <Col xs={12} sm={8} md={6} lg={3}>
                <Statistic title="及格率" value={fmt(total.pass_rate, '%')} />
              </Col>
              <Col xs={12} sm={8} md={6} lg={3}>
                <Statistic title="优秀率" value={fmt(total.excellent_rate, '%')} />
              </Col>
            </AntRow>
          </Card>

          <Card size="small" title="各科成绩指标总览">
            <Table<Row>
              rowKey="group_id"
              loading={overview.loading}
              dataSource={data?.subjects || []}
              pagination={false}
              scroll={{ x: 'max-content' }}
              columns={[
                { title: '科目', dataIndex: 'subject_name', fixed: 'left' },
                { title: '年级', dataIndex: 'grade_name', render: v => v || '—' },
                { title: '题卡', dataIndex: 'group_name' },
                {
                  title: '状态',
                  render: (_, row) => (
                    <Space size={4}>
                      <Tag color={row.published ? 'green' : 'orange'}>{row.published ? '已发布' : '未发布'}</Tag>
                      {row.pending > 0 && <Tag color="processing">批阅中 {row.pending}</Tag>}
                    </Space>
                  ),
                },
                { title: '满分', dataIndex: 'full_score', align: 'right' },
                { title: '有效人数', dataIndex: 'analyzed', align: 'right' },
                { title: '已结 / 批阅中 / 缺考', render: (_, r) => `${r.completed} / ${r.pending} / ${r.absent}`, align: 'right' },
                { title: '平均分', dataIndex: 'average', align: 'right', render: v => <strong>{fmt(v)}</strong> },
                { title: '中位数', dataIndex: 'median', align: 'right', render: v => fmt(v) },
                { title: '最高分', dataIndex: 'maximum', align: 'right', render: v => fmt(v) },
                { title: '最低分', dataIndex: 'minimum', align: 'right', render: v => fmt(v) },
                { title: '标准差', dataIndex: 'standard_deviation', align: 'right', render: v => fmt(v) },
                { title: '得分率', dataIndex: 'score_rate', align: 'right', render: v => fmt(v, '%') },
                { title: '及格率', dataIndex: 'pass_rate', align: 'right', render: v => fmt(v, '%') },
                { title: '优秀率', dataIndex: 'excellent_rate', align: 'right', render: v => fmt(v, '%') },
                {
                  title: '操作',
                  className: 'row-actions',
                  render: (_: unknown, row: Row) => (
                    <ListActionGroup>
                      <ListActionButton onClick={() => setFocusGroupId(row.group_id)}>
                        单科总览
                      </ListActionButton>
                      {onOpenCard && (
                        <ListActionButton onClick={() => onOpenCard(data!.project_id, row.group_id)}>
                          项目明细
                        </ListActionButton>
                      )}
                    </ListActionGroup>
                  ),
                },
              ]}
            />
          </Card>

          {(data?.schools.length || 0) > 1 && (
            <Card size="small" title="多校总分对比">
              <Table<Row>
                rowKey="school"
                loading={overview.loading}
                dataSource={data?.schools || []}
                pagination={false}
                scroll={{ x: 'max-content' }}
                columns={[
                  { title: '学校', dataIndex: 'school', render: v => <Tag color="blue">{v}</Tag> },
                  { title: '算分人数', dataIndex: 'analyzed', align: 'right' },
                  { title: '平均分', dataIndex: 'average', align: 'right', render: v => <strong>{fmt(v)}</strong> },
                  { title: '中位数', dataIndex: 'median', align: 'right', render: v => fmt(v) },
                  { title: '最高分', dataIndex: 'maximum', align: 'right', render: v => fmt(v) },
                  { title: '最低分', dataIndex: 'minimum', align: 'right', render: v => fmt(v) },
                  { title: '标准差', dataIndex: 'standard_deviation', align: 'right', render: v => fmt(v) },
                  { title: '得分率', dataIndex: 'score_rate', align: 'right', render: v => fmt(v, '%') },
                  { title: '及格率', dataIndex: 'pass_rate', align: 'right', render: v => fmt(v, '%') },
                  { title: '优秀率', dataIndex: 'excellent_rate', align: 'right', render: v => fmt(v, '%') },
                ]}
              />
            </Card>
          )}
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            提示：未发布或批阅中科目会按每名考生目前已完成评分的客观题与主观题实时累加总分；正式发布后自动锁定快照并支持赋分。
          </Typography.Text>
        </>
      )}
    </Space>
  )
}
