import { useMemo, useState } from 'react'
import {
  ArrowRightOutlined, CheckCircleOutlined, ClockCircleOutlined, CopyOutlined, HistoryOutlined,
  ReloadOutlined, SearchOutlined,
} from '@ant-design/icons'
import { Alert, App, Card, Empty, Flex, Input, List, Segmented, Space, Table, Tag, Tooltip, Typography } from 'antd'
import { Button } from './Button'
import type { Row } from './api'

export { ScanProjectTree } from './ScanProjectTree'

type ProjectListProps = {
  projects: Row[]
  projectStatus: string
  onStatusChange: (value: string) => void
  localRecovery: Row[]
  orphanedRecovery: Row[]
  cachedMap: { has: (id: string) => boolean }
  online: boolean
  locked: boolean
  refreshing: boolean
  onRefresh: () => void
  onOpen: (id: string) => void
}

export function ScanProjectList({
  projects, projectStatus, onStatusChange, localRecovery, orphanedRecovery,
  online, locked, refreshing, onRefresh, onOpen,
}: ProjectListProps) {
  const { message } = App.useApp()
  const [keyword, setKeyword] = useState('')
  const query = keyword.trim().toLowerCase()
  const visible = useMemo(() => projects.filter(project =>
    (projectStatus === 'all' || (project.exam_status || 'in_progress') === projectStatus) &&
    (String(project.name || '').toLowerCase().includes(query) || String(project.id || '').toLowerCase().includes(query)),
  ), [projects, projectStatus, query])

  function copyId(e: React.MouseEvent, id: string) {
    e.stopPropagation()
    void navigator.clipboard?.writeText(id).then(() => message.success(`已复制项目 ID：${id.slice(0, 8)}`)).catch(() => message.info(`项目 ID：${id}`))
  }

  const localStats = useMemo(() => {
    const map = new Map<string, { pending: number; blocked: number; unconfirmed: number }>()
    for (const record of localRecovery) {
      const cur = map.get(record.project_id) || { pending: 0, blocked: 0, unconfirmed: 0 }
      cur.pending += Number(record.pending || 0)
      cur.blocked += Number(record.blocked || 0)
      cur.unconfirmed += Number(record.unconfirmed ?? record.uploaded ?? 0)
      map.set(record.project_id, cur)
    }
    return map
  }, [localRecovery])

  const canOpen = !locked && online
  const inProgressCount = projects.filter(p => (p.exam_status || 'in_progress') === 'in_progress').length
  const completedCount = projects.filter(p => p.exam_status === 'completed').length

  return (
    <section className="scan-directory">
      <Flex vertical gap={12}>
        <div className="scan-directory-toolbar">
          <Space wrap size={10} align="center">
            <Typography.Title level={4} style={{ margin: 0 }}>考试项目</Typography.Title>
            <Tag color="blue">进行中 {inProgressCount}</Tag>
            <Tag>已完成 {completedCount}</Tag>
          </Space>
          <Space wrap>
            <Segmented aria-label="项目状态" size="small" value={projectStatus} onChange={onStatusChange}
              options={[{ value: 'in_progress', label: '进行中' }, { value: 'completed', label: '已完成' }, { value: 'all', label: '全部' }]} />
            <Input size="small" aria-label="搜索考试项目" placeholder="搜索项目名称或 ID" prefix={<SearchOutlined />} allowClear
              style={{ width: 230 }} value={keyword} onChange={e => setKeyword(e.target.value)} />
            <Button size="small" icon={<ReloadOutlined />} loading={refreshing} disabled={locked || !online} onClick={onRefresh}>刷新目录</Button>
          </Space>
        </div>

        <Card size="small" className="scan-list-card" styles={{ body: { padding: 0 } }}>
          <Table<Row>
            size="small"
            rowKey="id"
            dataSource={visible}
            pagination={{ pageSize: 20, hideOnSinglePage: true, showSizeChanger: false }}
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={query ? '没有匹配的项目' : '当前状态下暂无项目'} /> }}
            onRow={project => canOpen ? { className: 'navigable-row', onClick: () => onOpen(project.id) } : {}}
            columns={[
              {
                title: '项目名称',
                dataIndex: 'name',
                render: (name: string, project) => {
                  const isStats = project.category === 'statistics'
                  const shortId = String(project.id || '').replace(/-/g, '').slice(0, 8)
                  return (
                    <Space size={8} wrap>
                      <Typography.Text strong>{name}</Typography.Text>
                      {shortId && (
                        <Tooltip title={`项目 ID：${project.id}（点击复制）`}>
                          <Tag className="scan-id-tag" onClick={e => copyId(e, project.id)}>
                            #{shortId} <CopyOutlined />
                          </Tag>
                        </Tooltip>
                      )}
                      <Tag color={isStats ? 'purple' : 'geekblue'}>{isStats ? '统计项目' : '考试项目'}</Tag>
                    </Space>
                  )
                },
              },
              {
                title: '状态与标签',
                width: 320,
                render: (_, project) => {
                  const completed = project.exam_status === 'completed'
                  const st = localStats.get(project.id)
                  const totalPending = st ? st.pending + st.blocked + st.unconfirmed : 0
                  return (
                    <Space size={[4, 4]} wrap>
                      <Tag icon={completed ? <CheckCircleOutlined /> : <ClockCircleOutlined />} color={completed ? 'default' : 'blue'}>
                        {completed ? '已完成' : '进行中'}
                      </Tag>
                      {st && st.blocked > 0 && <Tag color="orange">本机待核对 {st.blocked} 面</Tag>}
                      {st && st.pending > 0 && <Tag color="cyan">本机待上传 {st.pending} 面</Tag>}
                      {st && st.unconfirmed > 0 && <Tag color="blue">待入库 {st.unconfirmed} 面</Tag>}
                      {totalPending === 0 && !completed && <Tag color="green">无积压</Tag>}
                    </Space>
                  )
                },
              },
              {
                title: '操作',
                width: 112,
                align: 'right',
                render: (_, project) => (
                  <Button type="link" size="small" icon={<ArrowRightOutlined />} iconPosition="end" disabled={!canOpen}
                    onClick={e => { e.stopPropagation(); onOpen(project.id) }}>
                    进入项目
                  </Button>
                ),
              },
            ]}
          />
        </Card>

        {orphanedRecovery.length > 0 && (
          <Card size="small" title={<Space><HistoryOutlined />本机历史未同步记录</Space>}>
            <Alert showIcon type="warning" message="这些记录所属的项目已下线或不在当前授权目录中，可在设置中清理本机过期缓存。" />
            <List size="small" dataSource={orphanedRecovery} rowKey={item => item.batch_id}
              renderItem={item => (
                <List.Item>
                  <List.Item.Meta title={item.label || item.batch_id.slice(0, 8)}
                    description={`待上传 ${item.pending || 0} 面 · 需核对 ${item.blocked || 0} 面 · 待入库 ${item.unconfirmed ?? item.uploaded ?? 0} 面`} />
                </List.Item>
              )} />
          </Card>
        )}
      </Flex>
    </section>
  )
}
