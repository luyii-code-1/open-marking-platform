import { useMemo, useState } from 'react'
import { Card, Checkbox, Col, Empty, Row as AntRow, Segmented, Space, Statistic, Tag, Typography, type TableColumnsType } from 'antd'
import { ArrowLeftOutlined, ArrowRightOutlined } from '@ant-design/icons'
import { Table } from './DataTable'
import { ErrorNotice } from './EntityTable'
import { Button } from './Button'
import { useResource, type Row } from './api'

const fmt = (value: unknown, suffix = '') =>
  value === null || value === undefined || value === '' ? '—' : `${value}${suffix}`

type GradeAverages = { grade: string; average: number | null; classes: Row[] }

function ClassAverages({ rows, mean, fullScore, label, grade }: {
  rows: Row[]
  mean: number | null
  fullScore: number
  label: string
  grade?: string
}) {
  const ordered = [...rows].sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-CN', { numeric: true }))
  const scale = Math.max(1, fullScore || 0, mean || 0, ...rows.map(row => row.average || 0))
  return <figure className="class-averages">
    <figcaption><strong>{grade ? grade + ' · ' : ''}各班平均分</strong><span>{label} {fmt(mean)}</span></figcaption>
    <div className="class-scroll" tabIndex={0} role="region" aria-label="班级均分柱状图">
      <div className="class-plot" style={{ minWidth: ordered.length * 72 }}>
        {ordered.map((row, index) => <div key={row.id ?? index}>
          <div className="class-column">
            <b>{fmt(row.average)}</b>
            {row.average != null && <i style={{ height: (100 * row.average / scale) + '%' }} />}
          </div>
          <span>{row.name}</span>
        </div>)}
        {mean != null && <div className="class-guide" aria-hidden="true"><div className="class-mean" style={{ top: (100 - 100 * mean / scale) + '%' }} /></div>}
      </div>
    </div>
  </figure>
}

export function cardMetrics(rows: Row[]): TableColumnsType<Row> {
  const columns: TableColumnsType<Row> = [
    { title: '统计样本（份）', dataIndex: 'analyzed', align: 'right', render: (value, r) => (
      <span><strong>{value}</strong>{r.partial_count > 0 && <Typography.Text type="secondary">（含批阅中 {r.partial_count}）</Typography.Text>}</span>
    ) },
    { title: '已结分 / 批阅中', align: 'right', render: (_, r) => r.completed + ' / ' + r.pending },
    { title: '未扫描 / 缺考', align: 'right', render: (_, r) => r.unscanned + ' / ' + r.absent },
  ]
  if (rows.some(r => r.duplicate > 0)) columns.push({ title: '异常卷', dataIndex: 'duplicate', align: 'right' })
  if (rows.some(r => r.analyzed > 0)) columns.push(
    { title: '平均分', dataIndex: 'average', align: 'right', render: v => <strong>{fmt(v)}</strong> },
    { title: '中位数', dataIndex: 'median', align: 'right', render: v => fmt(v) },
    { title: '最高分', dataIndex: 'maximum', align: 'right', render: v => fmt(v) },
    { title: '最低分', dataIndex: 'minimum', align: 'right', render: v => fmt(v) },
    { title: '标准差', dataIndex: 'standard_deviation', align: 'right', render: v => fmt(v) },
    { title: '得分率', dataIndex: 'score_rate', align: 'right', render: v => fmt(v, '%') },
    { title: '及格率', dataIndex: 'pass_rate', align: 'right', render: v => fmt(v, '%') },
    { title: '优秀率', dataIndex: 'excellent_rate', align: 'right', render: v => fmt(v, '%') },
  )
  return columns
}

function SingleSubjectSummary({ summary, fullScore, includeAbsent }: {
  summary: Row
  fullScore: number
  includeAbsent: boolean
}) {
  if (!summary.records) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前范围暂无答卷记录" />
  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Space wrap size={[16, 4]}>
        <strong>共 {summary.records} 份记录</strong>
        <span>已结分 {summary.completed} 份</span>
        <span>批阅中 {summary.pending} 份{summary.pending > 0 && `（其中 ${summary.partial_count} 份已计入统计）`}</span>
        <span>缺考 {summary.absent} 份{includeAbsent && summary.absent > 0 && '（计 0 分）'}</span>
        <span>未扫描 {summary.unscanned} 份</span>
        <span>异常卷 {summary.duplicate} 份{summary.duplicate > 0 && '（已排除）'}</span>
      </Space>
      {summary.analyzed > 0 ? (
        <AntRow gutter={[16, 12]}>
          <Col xs={12} sm={8} md={6} lg={3}><Statistic title="统计样本（份）" value={summary.analyzed} /></Col>
          <Col xs={12} sm={8} md={6} lg={3}>
            <Statistic title="单科平均分" value={fmt(summary.average)} suffix={fullScore ? `/ ${fullScore}` : undefined} />
          </Col>
          <Col xs={12} sm={8} md={6} lg={3}><Statistic title="单科中位数" value={fmt(summary.median)} /></Col>
          <Col xs={12} sm={8} md={6} lg={3}><Statistic title="最高 / 最低" value={`${fmt(summary.maximum)} / ${fmt(summary.minimum)}`} /></Col>
          <Col xs={12} sm={8} md={6} lg={3}><Statistic title="标准差" value={fmt(summary.standard_deviation)} /></Col>
          <Col xs={12} sm={8} md={6} lg={3}><Statistic title="平均得分率" value={fmt(summary.score_rate, '%')} /></Col>
          <Col xs={12} sm={8} md={6} lg={3}><Statistic title="及格率" value={fmt(summary.pass_rate, '%')} /></Col>
          <Col xs={12} sm={8} md={6} lg={3}><Statistic title="优秀率" value={fmt(summary.excellent_rate, '%')} /></Col>
        </AntRow>
      ) : (
        <Typography.Text type="secondary">当前范围暂无可计入统计的成绩。</Typography.Text>
      )}
      {summary.partial_count > 0 && (
        <Typography.Text type="secondary">批阅中的答卷按已评题目的累计得分计入统计，分数会随批阅进度更新。</Typography.Text>
      )}
    </Space>
  )
}

export function SingleSubjectOverview({
  groupId,
  classIds,
  schoolTags,
  title,
  onBack,
  includeAbsent: controlledAbsent,
  onIncludeAbsentChange,
  section: controlledSection,
  onSectionChange,
}: {
  groupId: string
  classIds?: string[]
  schoolTags?: string[]
  title?: string
  onBack?: () => void
  includeAbsent?: boolean
  onIncludeAbsentChange?: (value: boolean) => void
  section?: string
  onSectionChange?: (value: string) => void
}) {
  const [localAbsent, setLocalAbsent] = useState(false)
  const [localSection, setLocalSection] = useState('')
  const includeAbsent = controlledAbsent ?? localAbsent
  const setIncludeAbsent = onIncludeAbsentChange ?? setLocalAbsent
  const section = controlledSection ?? localSection
  const setSection = onSectionChange ?? setLocalSection
  const query = useMemo(() => {
    const params = new URLSearchParams({ group_id: groupId, include_students: 'false' })
    if (includeAbsent) params.set('include_absent', 'true')
    if (classIds?.length) params.set('class_ids', classIds.join(','))
    if (schoolTags?.length) params.set('school_tags', schoolTags.join(','))
    if (section) params.set('section', section)
    return `/analysis/group?${params}`
  }, [groupId, includeAbsent, classIds, schoolTags, section])

  const res = useResource<Row | null>(query, null)
  const data = res.error ? null : res.data
  const classes: Row[] = data?.classes || []
  const gradeAverages: GradeAverages[] = data?.grade_averages || []
  const schools: Row[] = data?.schools || []
  const subjectSections: Row[] = data?.subject_sections || []
  const sectionSubtotals: Row[] = data?.section_subtotals || []
  const activeSectionObj = subjectSections.find(s => s.key === section)
  const displayTitle = [title || [data?.subject_name, data?.group_name].filter(Boolean).join(' · ') || '单科成绩总览', activeSectionObj?.label].filter(Boolean).join(' · ')
  const schoolNames: string[] = schoolTags?.length ? schoolTags : data?.school_tags || []

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Card
        size="small"
        loading={!res.loaded && !data}
        title={
          <Space wrap>
            {onBack && (
              <Button size="small" icon={<ArrowLeftOutlined />} onClick={onBack}>
                返回项目总览
              </Button>
            )}
            <span>{displayTitle}</span>
            {schoolNames.map(tag => <Tag key={tag} color="blue">{tag}</Tag>)}
            {data && <Tag color={data.published ? 'green' : 'orange'}>{data.published ? '已发布' : '未发布'}</Tag>}
            {activeSectionObj && <Tag color={activeSectionObj.key === 'it' ? 'blue' : 'cyan'}>分科原始分（满分 {activeSectionObj.points} 分）</Tag>}
          </Space>
        }
        extra={
          <Space wrap>
            {subjectSections.length > 0 && (
              <Segmented
                size="small"
                aria-label="技术分科筛选"
                value={section}
                onChange={v => setSection(String(v || ''))}
                options={[
                  { value: '', label: '技术（全卷）' },
                  ...subjectSections.map(s => ({ value: s.key, label: s.label })),
                ]}
              />
            )}
            <Checkbox checked={includeAbsent} onChange={e => setIncludeAbsent(e.target.checked)}>
              缺考按 0 分计入统计
            </Checkbox>
            <Button size="small" loading={res.loading} onClick={() => void res.reload()}>
              刷新
            </Button>
          </Space>
        }
      >
        <ErrorNotice error={res.error} retry={res.reload} />
        {data && (gradeAverages.length > 0 ? (
          <>
            {gradeAverages.map((cohort, index) => <ClassAverages key={index} rows={cohort.classes}
              mean={cohort.average} fullScore={data.full_score} grade={cohort.grade} label="年级平均分" />)}
            {(classIds?.length || schoolTags?.length || includeAbsent) ? (
              <Typography.Text type="secondary">图表按全年级统计，缺考不计入均分。</Typography.Text>
            ) : null}
          </>
        ) : classes.length > 0 && (
          <ClassAverages rows={classes} mean={data.summary.average} fullScore={data.full_score}
            label={classIds?.length || schoolTags?.length ? '筛选范围均分' : data.rank_scope === 'group' ? '年级平均分' : '可见范围均分'} />
        ))}
        {data && <details className="score-fold"><summary>统计指标与批阅进度</summary><SingleSubjectSummary summary={data.summary} fullScore={data.full_score} includeAbsent={data.include_absent} /></details>}
        {!section && sectionSubtotals.length > 0 && (
          <AntRow gutter={[12, 12]} style={{ marginTop: 12 }}>
            {sectionSubtotals.map(sec => (
              <Col xs={24} md={12} key={sec.key}>
                <Card
                  size="small"
                  hoverable
                  onClick={() => setSection(sec.key)}
                  title={
                    <Space size={6}>
                      <Tag color={sec.key === 'it' ? 'blue' : 'cyan'} style={{ marginInlineEnd: 0 }}>{sec.label}</Tag>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {sec.question_count} 题 · 满分 {sec.full_score} 分
                      </Typography.Text>
                    </Space>
                  }
                  extra={<Typography.Link style={{ fontSize: 12 }}>单独查看 <ArrowRightOutlined /></Typography.Link>}
                >
                  <Space wrap size={[16, 4]}>
                    <span>均分 <strong>{fmt(sec.average)}</strong></span>
                    <span>得分率 {fmt(sec.score_rate, '%')}</span>
                    <span>及格率 {fmt(sec.pass_rate, '%')}</span>
                    <span>优秀率 {fmt(sec.excellent_rate, '%')}</span>
                  </Space>
                </Card>
              </Col>
            ))}
          </AntRow>
        )}
      </Card>
      {(classes.length > 0 || data?.question_groups?.length > 0 || schools.length > 1) && <details className="score-fold"><summary>班级、大题与学校明细</summary>
      {classes.length > 0 && (
        <Card size="small" title="各班单科成绩指标">
          <Table<Row>
            rowKey="id"
            loading={res.loading}
            dataSource={classes}
            pagination={false}
            scroll={{ x: 'max-content' }}
            columns={[
              { title: '班级', dataIndex: 'name', fixed: 'left' },
              { title: '年级', dataIndex: 'grade', render: v => v || '—' },
              ...cardMetrics(classes),
            ]}
          />
        </Card>
      )}
      {Array.isArray(data?.question_groups) && data.question_groups.length > 0 && (
        <Card size="small" title="大题自动归组汇总">
          <Table<Row>
            rowKey={row => String(row.major ?? row.label)}
            loading={res.loading}
            dataSource={data.question_groups}
            pagination={false}
            scroll={{ x: 'max-content' }}
            columns={[
              { title: '大题', dataIndex: 'label', fixed: 'left', width: 100 },
              { title: '包含题号', dataIndex: 'question_labels', render: (v: string[]) => Array.isArray(v) ? v.join('、') : '—' },
              { title: '满分', dataIndex: 'points', render: v => v ?? '—' },
              { title: '均分', dataIndex: 'mean', render: v => v ?? '—' },
              { title: '得分率', dataIndex: 'score_rate', render: v => v != null ? `${v}%` : '—' },
              { title: '最高分', dataIndex: 'maximum', render: v => v ?? '—' },
              { title: '最低分', dataIndex: 'minimum', render: v => v ?? '—' },
              { title: '标准差', dataIndex: 'std', render: v => v ?? '—' },
            ]}
          />
        </Card>
      )}
      {schools.length > 1 && (
        <Card size="small" title="各校单科成绩对比">
          <Table<Row>
            rowKey="school"
            loading={res.loading}
            dataSource={schools}
            pagination={false}
            scroll={{ x: 'max-content' }}
            columns={[
              { title: '学校', dataIndex: 'school', fixed: 'left', render: v => <Tag color="blue">{v}</Tag> },
              ...cardMetrics(schools),
            ]}
          />
        </Card>
      )}
      </details>}
    </Space>
  )
}
