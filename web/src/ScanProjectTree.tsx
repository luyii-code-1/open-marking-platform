import { useMemo, useState } from 'react'
import {
  CheckCircleOutlined, CopyOutlined, HistoryOutlined, InfoCircleOutlined,
  ReloadOutlined, ScanOutlined, SearchOutlined,
} from '@ant-design/icons'
import { App, Card, Empty, Flex, Input, Segmented, Space, Table, Tag, Tooltip, Typography } from 'antd'
import type { Row } from './api'
import { Button } from './Button'
import { cardName } from './examNavigation'
import { scannerGroupGrades } from './scannerWorkflow'

type TreeProps = {
  project: Row
  subjects: Row[]
  groups: Row[]
  localRecovery: Row[]
  online: boolean
  locked: boolean
  storageKey?: string
  onRefresh: () => void
  onOpen: (group: Row) => void
}

type SheetRow = {
  id: string
  group: Row
  subject?: Row
  subjectName: string
  title: string
  gradeTags: { id: string; name: string }[]
  paper: string
  sides: number
  frozen: boolean
  statistics: boolean
  confirmedCount: number
  localPending: number
  localBlocked: number
}

export function ScanProjectTree({ project, subjects, groups, localRecovery, online, locked, onOpen, onRefresh }: TreeProps) {
  const [keyword, setKeyword] = useState('')
  const [subjectFilter, setSubjectFilter] = useState('all')

  const subjectById = useMemo(() => new Map(subjects.map(s => [s.id, s])), [subjects])

  const localByGroup = useMemo(() => {
    const map = new Map<string, { pending: number; blocked: number }>()
    for (const rec of localRecovery) {
      if (rec.project_id !== project.id) continue
      const cur = map.get(rec.group_id) || { pending: 0, blocked: 0 }
      cur.pending += Number(rec.pending || 0) + Number(rec.unconfirmed ?? rec.uploaded ?? 0)
      cur.blocked += Number(rec.blocked || 0)
      map.set(rec.group_id, cur)
    }
    return map
  }, [localRecovery, project.id])

  const allRows: SheetRow[] = useMemo(() => {
    return groups.map(group => {
      const subject = subjectById.get(group.subject_id)
      const isStats = group.statistics_mode === true || group.template?.statistics_sheet === true || project.category === 'statistics'
      const gradeTags = isStats
        ? scannerGroupGrades(group)
        : group.grade_name ? [{ id: group.grade_id || 'g', name: group.grade_name }] : []
      const local = localByGroup.get(group.id)
      const confirmedCount = Array.isArray(group.confirmed_candidates) ? group.confirmed_candidates.length : 0
      return {
        id: group.id,
        group,
        subject,
        subjectName: subject?.name || '未分科',
        title: cardName(group, subject),
        gradeTags,
        paper: group.template?.paper || 'A4',
        sides: group.template?.sides || 1,
        frozen: !!group.frozen,
        statistics: isStats,
        confirmedCount,
        localPending: local?.pending || 0,
        localBlocked: local?.blocked || 0,
      }
    })
  }, [groups, subjectById, project.category, localByGroup])

  const { message } = App.useApp()
  const query = keyword.trim().toLowerCase()
  const visible = useMemo(() => {
    return allRows.filter(row => {
      if (subjectFilter !== 'all' && row.group.subject_id !== subjectFilter) return false
      if (!query) return true
      const haystack = [row.subjectName, row.title, row.id, ...row.gradeTags.map(g => g.name), row.paper].join(' ').toLowerCase()
      return haystack.includes(query)
    })
  }, [allRows, subjectFilter, query])

  function copyId(e: React.MouseEvent, id: string, label: string) {
    e.stopPropagation()
    void navigator.clipboard?.writeText(id).then(() => message.success(`已复制${label} ID：${id.slice(0, 8)}`)).catch(() => message.info(`${label} ID：${id}`))
  }

  const subjectOptions = useMemo(() => {
    const present = subjects.filter(s => groups.some(g => g.subject_id === s.id))
    return [{ value: 'all', label: `全部科目 (${allRows.length})` }, ...present.map(s => ({
      value: s.id,
      label: `${s.name} (${allRows.filter(r => r.group.subject_id === s.id).length})`,
    }))]
  }, [subjects, groups, allRows])

  return (
    <section className="scan-directory">
      <Flex vertical gap={12}>
        <div className="scan-directory-toolbar">
          <Space wrap size={8} align="center">
            <Typography.Title level={4} style={{ margin: 0 }}>{project.name}</Typography.Title>
            {project.id && (
              <Tooltip title={`项目 ID：${project.id}（点击复制）`}>
                <Tag className="scan-id-tag" onClick={e => copyId(e, project.id, '项目')}>
                  #{String(project.id).replace(/-/g, '').slice(0, 8)} <CopyOutlined />
                </Tag>
              </Tooltip>
            )}
            <Tag color={project.category === 'statistics' ? 'purple' : 'geekblue'}>
              {project.category === 'statistics' ? '统计项目' : '考试项目'}
            </Tag>
            <Tag>共 {allRows.length} 份题卡</Tag>
          </Space>
          <Space wrap>
            <Input size="small" allowClear prefix={<SearchOutlined />} placeholder="搜索科目、年级或题卡" aria-label="搜索科目、年级或题卡"
              value={keyword} onChange={e => setKeyword(e.target.value)} style={{ width: 220 }} />
            <Button size="small" icon={<ReloadOutlined />} disabled={locked || !online} onClick={onRefresh}>刷新项目配置</Button>
          </Space>
        </div>

        {subjectOptions.length > 2 && (
          <div className="scan-subject-strip">
            <Segmented size="small" value={subjectFilter} onChange={v => setSubjectFilter(String(v))} options={subjectOptions} />
          </div>
        )}

        <Card size="small" className="scan-list-card" styles={{ body: { padding: 0 } }}>
          <Table<SheetRow>
            size="small"
            rowKey="id"
            dataSource={visible}
            pagination={{ pageSize: 30, hideOnSinglePage: true, showSizeChanger: false }}
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={query ? '没有匹配的科目或题卡' : '当前项目暂无可扫描题卡'} /> }}
            onRow={row => locked ? {} : { className: 'navigable-row', onClick: () => onOpen(row.group) }}
            columns={[
              {
                title: '科目',
                dataIndex: 'subjectName',
                width: 112,
                render: (name: string) => <Tag color="blue">{name}</Tag>,
              },
              {
                title: '题卡名称与规格',
                render: (_, row) => (
                  <Space wrap size={[6, 4]}>
                    <Typography.Text strong>{row.title}</Typography.Text>
                    <Tooltip title={`题卡 ID：${row.id}（点击复制）`}>
                      <Tag className="scan-id-tag" onClick={e => copyId(e, row.id, '题卡')}>
                        #{String(row.id).replace(/-/g, '').slice(0, 8)} <CopyOutlined />
                      </Tag>
                    </Tooltip>
                    {row.gradeTags.map(g => <Tag key={g.id} color="geekblue">{g.name}</Tag>)}
                    <Tag>{row.paper} · {row.sides === 2 ? '双面' : '单面'}</Tag>
                  </Space>
                ),
              },
              {
                title: '进度与状态标签',
                width: 340,
                render: (_, row) => (
                  <Space wrap size={[4, 4]}>
                    {row.frozen
                      ? <Tag icon={<InfoCircleOutlined />}>{row.statistics ? '收集已结束' : '成绩已发布'}</Tag>
                      : <Tag color="green" icon={<CheckCircleOutlined />}>可扫描</Tag>}
                    {!row.statistics && <Tag color="success">云端已入库 {row.confirmedCount}</Tag>}
                    {row.localBlocked > 0 && <Tag color="orange" icon={<HistoryOutlined />}>待核对 {row.localBlocked} 面</Tag>}
                    {row.localPending > 0 && <Tag color="processing">待上传 {row.localPending} 面</Tag>}
                  </Space>
                ),
              },
              {
                title: '操作',
                width: 112,
                align: 'right',
                render: (_, row) => (
                  <Button size="small" type="link" icon={<ScanOutlined />} disabled={locked}
                    onClick={e => { e.stopPropagation(); onOpen(row.group) }}>
                    {row.frozen ? '查看记录' : '进入扫描'}
                  </Button>
                ),
              },
            ]}
          />
        </Card>
      </Flex>
    </section>
  )
}
