import { useMemo, useState } from 'react'
import { Alert, Card, Checkbox, Col, Empty, Row as AntRow, Space, Statistic, Tag, Typography } from 'antd'
import { ArrowLeftOutlined } from '@ant-design/icons'
import { Table } from './DataTable'
import { ErrorNotice } from './EntityTable'
import { Button } from './Button'
import { useResource, type Row } from './api'

const fmt = (value: unknown, suffix = '') =>
  value === null || value === undefined || value === '' ? '—' : `${value}${suffix}`

export function SingleSubjectOverview({
  groupId,
  classIds,
  schoolTags,
  title,
  onBack,
}: {
  groupId: string
  classIds?: string[]
  schoolTags?: string[]
  title?: string
  onBack?: () => void
}) {
  const [includeAbsent, setIncludeAbsent] = useState(false)

  const query = useMemo(() => {
    const params = new URLSearchParams({ group_id: groupId })
    if (includeAbsent) params.set('include_absent', 'true')
    if (classIds?.length) params.set('class_ids', classIds.join(','))
    if (schoolTags?.length) params.set('school_tags', schoolTags.join(','))
    return `/analysis/group?${params}`
  }, [groupId, includeAbsent, classIds, schoolTags])

  const res = useResource<Row | null>(query, null)
  const data = res.data
  const summary: Row = data?.summary || ({} as Row)
  const classes: Row[] = Array.isArray(data?.classes) ? data.classes : []
  const schools: Row[] = Array.isArray(data?.schools) ? data.schools : []
  const displayTitle = title || [data?.subject_name, data?.group_name].filter(Boolean).join(' · ') || '单科成绩总览'

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <ErrorNotice error={res.error} retry={res.reload} />
      {data && (!data.published || data.in_progress) && (
        <Alert
          type="warning"
          showIcon
          message={!data.published ? '该科目成绩尚未发布' : '部分答卷仍在评阅中'}
          description="以下单科平均分、中位数与分班/分校统计均按目前已评分题目实时累计计算。"
        />
      )}

      {!data && !res.loading && !res.error ? (
        <Card>
          <Empty description="暂无单科成绩数据" />
        </Card>
      ) : (
        <>
          <Card
            size="small"
            loading={res.loading && !data}
            title={
              <Space wrap>
                {onBack && (
                  <Button size="small" icon={<ArrowLeftOutlined />} onClick={onBack}>
                    返回全科总览
                  </Button>
                )}
                <span>{displayTitle}</span>
                {Array.isArray(data?.school_tags) &&
                  data.school_tags.map((tag: string) => (
                    <Tag key={tag} color="blue">
                      {tag}
                    </Tag>
                  ))}
                {data && (
                  <Tag color={data.published ? 'green' : 'orange'}>
                    {data.published ? '已发布' : '未发布'}
                  </Tag>
                )}
                {data?.in_progress && summary.pending > 0 && (
                  <Tag color="processing">批阅中 {summary.pending}</Tag>
                )}
              </Space>
            }
            extra={
              <Space wrap>
                <Checkbox checked={includeAbsent} onChange={e => setIncludeAbsent(e.target.checked)}>
                  缺考按 0 分计入
                </Checkbox>
                <Button size="small" loading={res.loading} onClick={() => void res.reload()}>
                  刷新
                </Button>
              </Space>
            }
          >
            <AntRow gutter={[16, 12]}>
              <Col xs={12} sm={8} md={6} lg={3}>
                <Statistic title="应考 / 已算分" value={`${fmt(summary.records)} / ${fmt(summary.analyzed)}`} />
              </Col>
              <Col xs={12} sm={8} md={6} lg={3}>
                <Statistic title="单科平均分" value={fmt(summary.average)} suffix={data?.full_score ? `/ ${data.full_score}` : undefined} />
              </Col>
              <Col xs={12} sm={8} md={6} lg={3}>
                <Statistic title="单科中位数" value={fmt(summary.median)} />
              </Col>
              <Col xs={12} sm={8} md={6} lg={3}>
                <Statistic title="最高 / 最低" value={`${fmt(summary.maximum)} / ${fmt(summary.minimum)}`} />
              </Col>
              <Col xs={12} sm={8} md={6} lg={3}>
                <Statistic title="标准差" value={fmt(summary.standard_deviation)} />
              </Col>
              <Col xs={12} sm={8} md={6} lg={3}>
                <Statistic title="平均得分率" value={fmt(summary.score_rate, '%')} />
              </Col>
              <Col xs={12} sm={8} md={6} lg={3}>
                <Statistic title="及格率" value={fmt(summary.pass_rate, '%')} />
              </Col>
              <Col xs={12} sm={8} md={6} lg={3}>
                <Statistic title="优秀率" value={fmt(summary.excellent_rate, '%')} />
              </Col>
            </AntRow>
          </Card>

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
                  { title: '算分人数', dataIndex: 'analyzed', align: 'right' },
                  { title: '已结 / 批阅中 / 缺考', render: (_, r) => `${r.completed} / ${r.pending} / ${r.absent}`, align: 'right' },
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

          {schools.length > 1 && (
            <Card size="small" title="各校单科成绩对比">
              <Table<Row>
                rowKey="school"
                loading={res.loading}
                dataSource={schools}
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
            提示：未发布或批阅中科目按目前已评分客观题与主观题得分实时计算均值、中位数与三率。
          </Typography.Text>
        </>
      )}
    </Space>
  )
}
