import { bjtFormatter } from './beijingTime'
import { useEffect, useState } from 'react'
import { Drawer, Space, Table, Tag, Typography, type TableColumnsType } from 'antd'
import { request } from './api'
import { Button } from './Button'
import { ErrorNotice } from './ErrorNotice'

type LogLevel = 'info' | 'warning' | 'error'
type LogEntry = {
  id: string
  occurred_at: number
  event: string
  level: LogLevel
  pages?: number | null
  failed?: number | null
  reason?: string | null
  client_version: string
}
type LogPage = { items: LogEntry[]; next_cursor: string | null }
type Cursors = (string | null)[]
type LogResult = { cursors: Cursors; data?: LogPage; error?: string }

const events: Record<string, string> = {
  client_started: '客户端启动',
  connection_failed: '连接失败',
  capture_started: '开始采集',
  capture_progress: '采集进度',
  capture_completed: '采集完成',
  capture_stopped: '采集停止',
  capture_failed: '采集失败',
  recognition_completed: '识读完成',
  recognition_failed: '识读失败',
  upload_started: '开始上传',
  upload_completed: '上传完成',
  upload_failed: '上传失败',
}
const reasons: Record<string, string> = {
  device_not_selected: '未选择扫描仪',
  device_offline: '扫描仪未连接',
  device_busy: '扫描仪忙碌',
  paper_jam: '卡纸或纸张歪斜',
  no_pages: '未收到页面',
  timeout: '操作超时',
  cancelled: '操作取消',
  driver_error: '驱动错误',
  missing_binding: '未找到题卡或版式配置',
  missing_qr: '未识别到二维码',
  wrong_paper: '题卡或扫描面不匹配',
  multiple_qr: '识别到多个二维码',
  missing_markers: '未识别到定位标记',
  low_resolution: '分辨率过低',
  blur: '页面模糊',
  too_large: '图像超过大小限制',
  recognition_error: '识读引擎异常',
  offline: '网络未连接',
  server_rejected: '服务器拒绝请求',
  upload_error: '上传处理异常',
}
const levels: Record<LogLevel, { text: string; color: string }> = {
  info: { text: '信息', color: 'default' },
  warning: { text: '警告', color: 'gold' },
  error: { text: '错误', color: 'red' },
}
const dates = bjtFormatter({
  dateStyle: 'short',
  timeStyle: 'medium',
  hour12: false,
})
const columns: TableColumnsType<LogEntry> = [
  {
    title: '发生时间',
    dataIndex: 'occurred_at',
    width: 155,
    render: (time: number) => dates.format(time * 1000),
  },
  {
    title: '级别',
    dataIndex: 'level',
    width: 78,
    render: (level: LogLevel) => <Tag color={levels[level]?.color}>{levels[level]?.text ?? level}</Tag>,
  },
  {
    title: '事件',
    dataIndex: 'event',
    render: (event: string, row) => {
      const details = [
        row.reason ? reasons[row.reason] ?? row.reason : null,
        row.pages != null ? row.pages + ' 页' : null,
        row.failed != null ? '失败 ' + row.failed + ' 页' : null,
      ].filter(Boolean)
      return <Space direction="vertical" size={0}>
        <Typography.Text>{events[event] ?? event}</Typography.Text>
        {!!details.length && <Typography.Text type="secondary">{details.join(' · ')}</Typography.Text>}
      </Space>
    },
  },
  { title: '客户端版本', dataIndex: 'client_version', width: 110 },
]

type Props = { deviceId: string; deviceLabel?: string; onClose: () => void }

export function ScannerDeviceLogs({ deviceId, deviceLabel, onClose }: Props) {
  const [cursors, setCursors] = useState<Cursors>([null])
  const [result, setResult] = useState<LogResult>()
  const current = result?.cursors === cursors ? result : undefined
  const page = current?.data

  useEffect(() => {
    const controller = new AbortController()
    const params = new URLSearchParams({ limit: '50' })
    const before = cursors.at(-1)
    if (before) params.set('before', before)
    const path = '/scanner/devices/' + encodeURIComponent(deviceId) + '/diagnostic-logs?' + params.toString()
    void request<LogPage>(path, { cache: 'no-store', signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setResult({ cursors, data })
    }, error => {
      if (!controller.signal.aborted) {
        setResult({ cursors, error: error instanceof Error ? error.message : '读取日志失败' })
      }
    })
    return () => controller.abort()
  }, [deviceId, cursors])

  const older = page?.next_cursor
  return <Drawer
    title={deviceLabel ? '设备日志 · ' + deviceLabel : '设备日志'}
    open
    onClose={onClose}
    width="min(740px, 100vw)"
    extra={<Button onClick={() => setCursors([null])} loading={!current && cursors.length === 1}>刷新最新</Button>}
    footer={(older || cursors.length > 1) && <Space wrap>
      <Button disabled={cursors.length === 1 || !current} onClick={() => setCursors(cursors.slice(0, -1))}>较新</Button>
      <Typography.Text type="secondary">第 {cursors.length} 页</Typography.Text>
      <Button disabled={!older} onClick={() => { if (older) setCursors([...cursors, older]) }}>较早</Button>
    </Space>}
  >
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Typography.Text type="secondary">日志保留 30 天。</Typography.Text>
      {current?.error ? <ErrorNotice error={current.error} retry={() => setCursors([...cursors])}/> : <Table
        rowKey="id"
        size="small"
        columns={columns}
        dataSource={page?.items ?? []}
        loading={!current}
        pagination={false}
        scroll={{ x: 510 }}
        locale={{ emptyText: current ? '暂无日志。设备更新客户端并联网后会自动同步。' : null }}
      />}
    </Space>
  </Drawer>
}
