import { useId, useState, type ReactNode } from 'react'
import {
  ArrowRightOutlined, CheckCircleOutlined, ClockCircleOutlined, ExclamationCircleOutlined, HistoryOutlined,
  InfoCircleOutlined, PlusOutlined, ReloadOutlined, SaveOutlined, SearchOutlined,
} from '@ant-design/icons'
import { Alert, Card, Empty, Flex, Form, Input, InputNumber, List, Modal, Segmented, Select, Space, Table, Tag, Typography } from 'antd'
import { Button } from './Button'
import type { Row } from './api'
import { cardName } from './examNavigation'
import { scannerBatchGradeName, type ScannerGrade } from './scannerWorkflow'

export { ScanProjectTree } from './ScanProjectTree'

type ProjectListProps = {
  projects: Row[]
  projectStatus: string
  onStatusChange: (value: string) => void
  localRecovery: Row[]
  orphanedRecovery: Row[]
  cachedMap: { has: (id: string) => boolean }
  recoveryOnly: boolean
  online: boolean
  locked: boolean
  refreshing: boolean
  onRefresh: () => void
  onOpen: (id: string) => void
}

export function ScanProjectList({
  projects, projectStatus, onStatusChange, localRecovery, orphanedRecovery, cachedMap,
  recoveryOnly, online, locked, refreshing, onRefresh, onOpen,
}: ProjectListProps) {
  const [keyword, setKeyword] = useState('')
  const query = keyword.trim().toLowerCase()
  const visible = projects.filter(project =>
    (projectStatus === 'all' || (project.exam_status || 'in_progress') === projectStatus) &&
    String(project.name).toLowerCase().includes(query),
  )
  const pending = new Map<string, number>()
  for (const record of localRecovery) {
    pending.set(record.project_id, (pending.get(record.project_id) || 0) + (record.pending || 0) + (record.blocked || 0) + (record.unconfirmed ?? record.uploaded ?? 0))
  }
  const canOpen = !locked && (online || recoveryOnly)
  return (
    <section className="scan-directory">
      <Flex vertical gap={14}>
        <div className="scan-directory-toolbar">
          <Typography.Title level={3} style={{ margin: 0 }}>{recoveryOnly ? '本机历史待恢复项目' : '考试项目'}</Typography.Title>
          <Space wrap>
            <Segmented aria-label="项目状态" value={projectStatus} onChange={onStatusChange}
              options={[{ value: 'in_progress', label: '进行中' }, { value: 'completed', label: '已完成' }, { value: 'all', label: '全部' }]} />
            <Input aria-label="搜索考试项目" placeholder="搜索项目名称" prefix={<SearchOutlined />} allowClear
              style={{ width: 200 }} value={keyword} onChange={e => setKeyword(e.target.value)} />
            <Button icon={<ReloadOutlined />} loading={refreshing} disabled={locked || !online} onClick={onRefresh}>刷新目录</Button>
          </Space>
        </div>
        {visible.length ? (
          <div className="scan-directory-grid">
            {visible.map(project => {
              const completed = project.exam_status === 'completed'
              const count = pending.get(project.id) || 0
              return (
                <Card key={project.id} size="small" hoverable={canOpen}
                  onClick={canOpen ? () => onOpen(project.id) : undefined}>
                  <Flex vertical align="start" gap={10}>
                    <Typography.Title level={5} style={{ margin: 0 }}>{project.name}</Typography.Title>
                    <Space wrap size={[4, 4]}>
                      <Tag icon={completed ? <CheckCircleOutlined /> : <ClockCircleOutlined />} color={completed ? undefined : 'blue'}>
                        {completed ? '已完成' : '进行中'}
                      </Tag>
                      {count > 0 && <Tag icon={<HistoryOutlined />} color="orange">本机待处理 {count} 页</Tag>}
                    </Space>
                    <Button type="link" size="small" icon={<ArrowRightOutlined />} iconPosition="end" disabled={!canOpen}
                      onClick={e => { e.stopPropagation(); onOpen(project.id) }}>
                      {recoveryOnly ? '查看本地项目' : '打开项目'}
                    </Button>
                  </Flex>
                </Card>
              )
            })}
          </div>
        ) : <Card><Empty description={query ? '没有匹配的项目' : '当前状态下暂无项目'} /></Card>}
        {orphanedRecovery.length > 0 && (
          <Card size="small" title={<Space><HistoryOutlined />本机待恢复记录</Space>}>
            <Alert showIcon type="warning" message="这些记录所属的项目已下线或不在当前授权目录中。" />
            <List dataSource={orphanedRecovery} rowKey={item => item.batch_id}
              renderItem={item => (
                <List.Item actions={cachedMap.has(item.project_id) ? [
                  <Button size="small" key="open" icon={<HistoryOutlined />} disabled={locked} onClick={() => onOpen(item.project_id)}>查看本地记录</Button>,
                ] : undefined}>
                  <List.Item.Meta title={item.label || item.batch_id.slice(0, 8)}
                    description={`待上传 ${item.pending || 0} 面 · 需核对 ${item.blocked || 0} 面 · 已上传待入库 ${item.unconfirmed ?? item.uploaded ?? 0} 面`} />
                </List.Item>
              )} />
          </Card>
        )}
      </Flex>
    </section>
  )
}

type BatchListProps = {
  group: Row
  subject?: Row
  statistics?: boolean
  grades?: ScannerGrade[]
  batches: Row[]
  online: boolean
  canCreate?: boolean
  locked: boolean
  upgradeRequired?: boolean
  onCreate: () => void
  onRefresh: () => void
  onOpen: (batch: Row) => void
  renderStatus: (value: string) => ReactNode
}

export function ScanBatchList({ group, subject, statistics, grades = [], batches, online, canCreate, locked, upgradeRequired, onCreate, onRefresh, onOpen, renderStatus }: BatchListProps) {
  const [keyword, setKeyword] = useState('')
  const query = keyword.trim().toLowerCase()
  const batchName = (batch: Row) => batch.name || `批次 ${String(batch.id).slice(0, 8)}`
  const showBatchGrades = !!statistics && (grades.length > 0 || batches.some(batch => !!batch.statistics_grade_id))
  const visible = batches.filter(batch => String(batchName(batch)).toLowerCase().includes(query)
    || (showBatchGrades && scannerBatchGradeName(batch, grades).toLowerCase().includes(query)))
  const splitCounts = batches.every(batch => batch.received_sheets !== undefined)
  const searchLabel = showBatchGrades ? '搜索批次或年级' : '搜索批次名称'
  return (
    <section className="scan-directory">
      <Flex vertical gap={12}>
        <Card size="small">
          <div className="scan-directory-toolbar">
            <Flex vertical align="start" gap={6}>
              <Typography.Title level={4} style={{ margin: 0 }}>{cardName(group, subject)}</Typography.Title>
              <Space wrap size={[4, 4]}>
                <Typography.Text type="secondary">{[statistics ? '' : group.grade_name, group.template.name].filter(Boolean).join(' · ')}</Typography.Text>
                {grades.map(grade => <Tag color="blue" key={grade.id}>{grade.name}</Tag>)}
                <Tag>{group.template.paper} · {group.template.sides === 2 ? '双面' : '单面'}</Tag>
                {group.frozen && <Tag color="orange" icon={<InfoCircleOutlined />}>{group.statistics_mode ? '收集已结束' : '成绩已发布'}</Tag>}
              </Space>
            </Flex>
            <Space wrap>
              <Button type="primary" icon={<PlusOutlined />} disabled={locked || group.frozen || !(canCreate ?? online) || upgradeRequired} onClick={onCreate}>新建扫描批次</Button>
              <Button icon={<ReloadOutlined />} disabled={!online || locked} onClick={onRefresh}>刷新批次状态</Button>
            </Space>
          </div>
        </Card>
        {upgradeRequired && <Alert type="info" showIcon message="请更新扫描客户端后新建统计扫描批次。" />}
        <Card size="small" title="扫描批次" extra={
          <Input value={keyword} onChange={e => setKeyword(e.target.value)} allowClear prefix={<SearchOutlined />}
            placeholder={searchLabel} aria-label={searchLabel} style={{ width: 180 }} />
        }>
          <Table<Row> size="small" rowKey={batch => batch.scope_key || batch.id} dataSource={visible}
            pagination={{ pageSize: 20, hideOnSinglePage: true, showSizeChanger: false }} scroll={{ x: showBatchGrades ? 920 : 820 }}
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={query ? '没有匹配的批次' : '暂无扫描批次'} /> }}
            onRow={batch => locked ? {} : { className: 'navigable-row', onClick: () => onOpen(batch) }}
            columns={[
              { title: '批次名称', key: 'name', render: (_, batch) => (
                <Flex vertical align="start" gap={2}>
                  <Typography.Text strong>{batchName(batch)}</Typography.Text>
                  <Typography.Text type="secondary">
                    {batch.has_local ? (batch.has_remote ? '本机和服务器' : '本机记录') : '服务器记录'}
                  </Typography.Text>
                  {batch.conflict && <Typography.Text type="danger"><ExclamationCircleOutlined /> {batch.conflict_reason || '批次记录冲突'}</Typography.Text>}
                </Flex>
              ) },
              ...(showBatchGrades ? [{ title: '批次年级', key: 'batch-grade', width: 106, render: (_: unknown, batch: Row) => scannerBatchGradeName(batch, grades) }] : []),
              { title: '状态', dataIndex: 'status', width: 100, render: renderStatus },
              { title: '已扫 / 预计', width: 108, render: (_, batch) => batch.expected_count > 0 ?
                `${batch.scanned_sheets || 0} / ${batch.expected_count}` : `${batch.scanned_sheets || 0} 张` },
              { title: '待核对', dataIndex: 'blocked_sheets', width: 72, align: 'right', render: value => value > 0 ? <Tag color="orange">{value}</Tag> : 0 },
              { title: splitCounts ? '待上传' : '处理中', key: 'pending', width: 72, align: 'right', render: (_, b) =>
                splitCounts ? b.pending_sheets : (b.pending_sheets || 0) + (b.received_sheets || 0) + (b.preparing_sheets || 0) },
              ...(splitCounts ? [{ title: '待入库', dataIndex: 'received_sheets', width: 72, align: 'right' as const }] : []),
              { title: '已入库', dataIndex: 'confirmed_sheets', width: 72, align: 'right' },
              { title: '操作', key: 'actions', width: 108, render: (_, batch) => (
                <Button type="link" size="small" icon={<ArrowRightOutlined />} disabled={locked}
                  onClick={e => { e.stopPropagation(); onOpen(batch) }}>
                  {batch.status === 'paired' ? '查看记录' : '打开批次'}
                </Button>
              ) },
            ]} />
        </Card>
      </Flex>
    </section>
  )
}

type BatchDialogProps = {
  mode: 'create' | 'edit'
  open: boolean
  name: string
  count: number | null
  busy: boolean
  grades?: ScannerGrade[]
  gradeId?: string
  gradeRequired?: boolean
  onGradeChange?: (id: string) => void
  onNameChange: (name: string) => void
  onCountChange: (count: number | null) => void
  onCancel: () => void
  onSubmit: () => void
}

export function ScanBatchDialog({ mode, open, name, count, busy, grades = [], gradeId, gradeRequired, onGradeChange, onNameChange, onCountChange, onCancel, onSubmit }: BatchDialogProps) {
  const formId = useId()
  const creating = mode === 'create'
  const validCount = count === null || (Number.isInteger(count) && count >= 1 && count <= 10000)
  const canSubmit = !busy && validCount && (!gradeRequired || !!gradeId)
  return (
    <Modal open={open} title={creating ? '新建扫描批次' : '编辑批次'} onCancel={onCancel}
      okText={creating ? '新建并进入' : '保存'} confirmLoading={busy}
      okButtonProps={{ icon: creating ? <PlusOutlined /> : <SaveOutlined />, form: formId, htmlType: 'submit', disabled: !canSubmit }}>
      <Form layout="vertical" id={formId} onFinish={() => { if (canSubmit) onSubmit() }}>
        <Form.Item label="批次名称" htmlFor={formId + '-name'}>
          <Input id={formId + '-name'} value={name} onChange={e => onNameChange(e.target.value)} autoFocus />
        </Form.Item>
        <Form.Item label="预计扫描张数（选填）" htmlFor={formId + '-count'} validateStatus={validCount ? undefined : 'error'}
          help={validCount ? undefined : '请输入 1 至 10000 的整数'}>
          <InputNumber id={formId + '-count'} value={count} min={1} max={10000} precision={0} addonAfter="张"
            onChange={onCountChange} style={{ width: '100%' }} />
        </Form.Item>
        {creating && grades.length > 1 && <Form.Item label={gradeRequired ? '批次年级' : '批次年级（选填）'} htmlFor={formId + '-grade'}
          extra={gradeRequired ? undefined : '混合批次可选「单位合计」。'}>
          <Select id={formId + '-grade'} value={gradeRequired ? gradeId || undefined : gradeId || ''}
            placeholder="选择本批次的年级" onChange={onGradeChange} disabled={busy}
            options={[...(gradeRequired ? [] : [{ value: '', label: '单位合计' }]), ...grades.map(grade => ({ value: grade.id, label: grade.name }))]} />
        </Form.Item>}
        <button type="submit" hidden disabled={!canSubmit} />
      </Form>
    </Modal>
  )
}
