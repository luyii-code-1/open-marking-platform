import { useEffect, useState } from 'react'
import { Alert, App, Card, Form, InputNumber, Space } from 'antd'
import { send, useResource } from './api'
import { Button } from './Button'

type Settings = { revision: number; request_retention_days: number }

export default function LogSettings() {
  const settings = useResource<Settings | null>('/system/logging', null, { live: false })
  const [form] = Form.useForm<Settings>()
  const { message } = App.useApp()
  const [pending, setPending] = useState(false)
  useEffect(() => { if (settings.data) form.setFieldsValue(settings.data) }, [form, settings.data])

  async function save(values: Settings) {
    setPending(true)
    try {
      await send('/system/logging', { ...values, revision: settings.data?.revision }, 'PUT')
      await settings.reload()
      message.success('日志设置已保存')
    } catch (error) {
      message.error((error as Error).message)
    } finally { setPending(false) }
  }

  return <Card title="日志设置" loading={!settings.loaded} extra={<Button onClick={() => void settings.reload()} disabled={pending}>刷新</Button>}>
    {settings.error && <Alert type="error" showIcon message={settings.error} action={<Button onClick={() => void settings.reload()}>重试</Button>} />}
    {settings.data && <Form form={form} layout="vertical" disabled={pending} onFinish={save} style={{ maxWidth: 620 }}>
      <Form.Item name="request_retention_days" label="访问日志保留天数" extra="输入 0 保留全部访问日志。" rules={[{ required: true }]}>
        <InputNumber min={0} max={3650} precision={0} />
      </Form.Item>
      <Space><Button type="primary" htmlType="submit" loading={pending}>保存设置</Button></Space>
    </Form>}
  </Card>
}
