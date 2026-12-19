import { useEffect, useState } from 'react'
import { Alert, App, Card, Descriptions, Form, InputNumber, Space, Table, Tag, Typography } from 'antd'
import { send, useResource } from './api'
import { Button } from './Button'

type LogStorage = {
  tables: { relname: string; bytes: number; estimated_rows: number }[]
  request_retention_days: number
  scanner_retention_days: number
  scanner_max_per_device: number
}
const logNames: Record<string, string> = {
  audit: '业务审计', request_log: 'HTTP 访问日志', scanner_diagnostic_logs: '扫描设备诊断', score_history: '评分流水',
}
const number = new Intl.NumberFormat('zh-CN')

type Settings = { revision: number; request_retention_days: number }

export default function LogSettings() {
  const settings = useResource<Settings | null>('/system/logging', null, { live: false })
  const storage = useResource<LogStorage | null>('/system/logging/storage', null, { live: false })
  const [form] = Form.useForm<Settings>()
  const { message } = App.useApp()
  const [pending, setPending] = useState(false)
  useEffect(() => { if (settings.data) form.setFieldsValue(settings.data) }, [form, settings.data])

  async function save(values: Settings) {
    setPending(true)
    try {
      await send('/system/logging', { ...values, revision: settings.data?.revision }, 'PUT')
      await Promise.all([settings.reload(), storage.reload()])
      message.success('日志设置已保存')
    } catch (error) {
      message.error((error as Error).message)
    } finally { setPending(false) }
  }

  return <Space direction="vertical" style={{ width: '100%' }}><Card title="日志保留策略" loading={!settings.loaded} extra={<Button onClick={() => void Promise.all([settings.reload(), storage.reload()])} disabled={pending}>刷新</Button>}>
    {settings.error && <Alert type="error" showIcon message={settings.error} action={<Button onClick={() => void settings.reload()}>重试</Button>} />}
    {settings.data && <Form form={form} layout="vertical" disabled={pending} onFinish={save} style={{ maxWidth: 620 }}>
      <Form.Item name="request_retention_days" label="访问日志保留天数" extra="输入 0 保留全部访问日志。" rules={[{ required: true }]}>
        <InputNumber min={0} max={3650} precision={0} />
      </Form.Item>
      <Space><Button type="primary" htmlType="submit" loading={pending}>保存设置</Button></Space>
    </Form>}
  </Card>
  <Card title="日志存储" loading={storage.loading}>
    {storage.error && <Alert type="error" showIcon message={storage.error} action={<Button onClick={() => void storage.reload()}>重试</Button>} />}
    {storage.data && <>
      <Table size="small" rowKey="relname" pagination={false} dataSource={storage.data.tables} columns={[
        { title: '日志', dataIndex: 'relname', render: value => logNames[value] || value },
        { title: '估算条数', dataIndex: 'estimated_rows', render: value => number.format(value ?? 0) },
        { title: '磁盘占用（含索引）', dataIndex: 'bytes', render: value => `${number.format(Math.round(value / 1024))} KB` },
        { title: '保留方式', render: (_, row) => row.relname === 'request_log'
          ? <Tag>{storage.data!.request_retention_days ? `${storage.data!.request_retention_days} 天` : '长期保留'}</Tag>
          : row.relname === 'scanner_diagnostic_logs'
            ? <Tag>{storage.data!.scanner_retention_days} 天</Tag> : <Tag>业务记录</Tag> },
      ]} scroll={{ x: 'max-content' }} />
      <Typography.Text type="secondary">扫描诊断同时限制每台设备最多保留 {number.format(storage.data.scanner_max_per_device)} 条。</Typography.Text>
    </>}
  </Card>
  </Space>
}
