import { useEffect, useState } from 'react'
import { Alert, App, Card, Checkbox, Form, Input, InputNumber, Select, Space, Switch, Typography } from 'antd'
import { request, send, useResource } from './api'
import { Button } from './Button'

type Syslog = {
  enabled: boolean; host: string; port: number; transport: 'tls' | 'tcp'; facility: number
  minimum_level: 'error' | 'warning' | 'notice' | 'info'; sources: ('audit' | 'requests')[]; ca_pem: string
}
type Settings = {
  revision: number; request_retention_days: number; syslog: Syslog
  delivery?: { last_error: string | null; last_success_at: string | null
    expired_unsent?: { count: number; first: string; last: string; at: string } | null }
}

const facilities = ['kern','user','mail','daemon','auth','syslog','lpr','news','uucp','clock','authpriv',
  'ftp','ntp','audit','alert','clock2','local0','local1','local2','local3','local4','local5','local6','local7']

export default function LogSettings() {
  const settings = useResource<Settings | null>('/system/logging', null, { live: false })
  const [form] = Form.useForm<Settings>()
  const { message } = App.useApp()
  const [pending, setPending] = useState<'save' | 'test' | null>(null)
  const transport = Form.useWatch(['syslog', 'transport'], form)
  const enabled = Form.useWatch(['syslog', 'enabled'], form)
  const gap = settings.data?.delivery?.expired_unsent
  useEffect(() => { if (settings.data) form.setFieldsValue(settings.data) }, [form, settings.data])

  async function save(values: Settings) {
    setPending('save')
    try {
      await send('/system/logging', { ...values, revision: settings.data?.revision }, 'PUT')
      await settings.reload()
      message.success('日志设置已保存')
    } catch (error) {
      message.error((error as Error).message)
    } finally {
      setPending(null)
    }
  }

  async function test() {
    const config = form.getFieldValue('syslog') as Syslog
    setPending('test')
    try {
      await request('/system/logging/syslog/test', { method: 'POST', body: JSON.stringify(config) })
      message.success('测试消息已发送，请在接收端查看')
    } catch (error) {
      message.error((error as Error).message)
    } finally {
      setPending(null)
    }
  }

  return <Card title="日志设置" loading={!settings.loaded} extra={<Button onClick={() => void settings.reload()} disabled={!!pending}>刷新状态</Button>}>
    {settings.error && <Alert type="error" showIcon message={settings.error} action={<Button onClick={() => void settings.reload()}>重试</Button>} />}
    {settings.data && <Form form={form} layout="vertical" disabled={!!pending} onFinish={save} style={{ maxWidth: 620 }}>
      <Form.Item name="request_retention_days" label="访问日志保留天数" extra="输入 0 保留全部访问日志。" rules={[{ required: true }]}>
        <InputNumber min={0} max={3650} precision={0} />
      </Form.Item>
      <Form.Item name={['syslog', 'enabled']} label="Syslog 转发" valuePropName="checked"><Switch /></Form.Item>
      <Form.Item name={['syslog', 'host']} label="接收主机" rules={[{ required: enabled, whitespace: true, message: '请输入接收主机名或 IP 地址' }]}>
        <Input maxLength={254} />
      </Form.Item>
      <Space align="start" wrap>
        <Form.Item name={['syslog', 'transport']} label="传输协议" rules={[{ required: true }]}>
          <Select style={{ minWidth: 120 }} options={[{ value: 'tls', label: 'TLS' }, { value: 'tcp', label: 'TCP' }]} />
        </Form.Item>
        <Form.Item name={['syslog', 'port']} label="端口" rules={[{ required: true }]}><InputNumber min={1} max={65535} precision={0} /></Form.Item>
        <Form.Item name={['syslog', 'facility']} label="Facility" rules={[{ required: true }]}>
          <Select style={{ minWidth: 105 }} options={facilities.map((label, value) => ({ label, value }))} />
        </Form.Item>
        <Form.Item name={['syslog', 'minimum_level']} label="最低级别" rules={[{ required: true }]}>
          <Select style={{ minWidth: 105 }} options={['info', 'notice', 'warning', 'error'].map(value => ({ label: value, value }))} />
        </Form.Item>
      </Space>
      <Form.Item name={['syslog', 'sources']} label="日志来源" rules={enabled ? [{ required: true, type: 'array', min: 1, message: '请至少选择一种日志来源' }] : []}>
        <Checkbox.Group options={[{ label: '操作审计', value: 'audit' }, { label: 'HTTP 访问', value: 'requests' }]} />
      </Form.Item>
      <Form.Item name={['syslog', 'ca_pem']} label="CA 证书（PEM，可选）" hidden={transport !== 'tls'}>
        <Input.TextArea rows={3} maxLength={32768} placeholder="留空使用系统信任库" />
      </Form.Item>
      {settings.data.delivery?.last_error && <Alert type="warning" showIcon message={settings.data.delivery.last_error} />}
      {gap && <Alert type="warning" showIcon message={`累计 ${gap.count} 条访问日志到期时未能转发`}
        description={`涉及 ${new Date(gap.first).toLocaleString()} 至 ${new Date(gap.last).toLocaleString()} 的记录。可在操作审计中核对各批次。`} />}
      {settings.data.delivery?.last_success_at && <Typography.Paragraph type="secondary">
        最近发送于 {new Date(settings.data.delivery.last_success_at).toLocaleString()}
      </Typography.Paragraph>}
      <Space>
        <Button type="primary" htmlType="submit" loading={pending === 'save'}>保存设置</Button>
        <Button onClick={() => void test()} loading={pending === 'test'}>发送测试消息</Button>
      </Space>
    </Form>}
  </Card>
}
