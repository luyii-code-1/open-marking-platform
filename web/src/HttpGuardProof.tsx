import { useEffect, useState } from 'react'
import { Alert, App, Card, Form, InputNumber, Radio, Space, Typography } from 'antd'
import { Button } from './Button'
import { send, useResource } from './api'
import { guardApi } from './httpGuardData'

const labels = { quick: '快速', standard: '标准', strict: '严格' }
type Profile = keyof typeof labels
type Settings = { available: boolean; active: Profile; requested: Profile; capacity: number; revision: number; counts: number[]; estimates: number[] }
const path = guardApi + '/pow'

export function HttpGuardProof() {
  const resource = useResource<Settings | null>(path, null, { live: false })
  const current = resource.data
  const [draft, setDraft] = useState<{ profile: Profile; capacity: number | null; revision: number }>()
  const [saving, setSaving] = useState(false)
  const { message } = App.useApp()
  useEffect(() => {
    if (!current?.available) return
    const timer = window.setInterval(() => { if (!document.hidden) void resource.reload() }, 8000)
    return () => window.clearInterval(timer)
  }, [current?.available, resource.reload])
  if (!current || !current.available) return <Card title="访问验证"><Space>
    {resource.error || (resource.loading ? '正在读取验证池…' : '本部署尚未启用工作量验证')}
    {!resource.loading && <Button size="small" onClick={() => void resource.reload()}>刷新</Button>}</Space></Card>
  const value = draft || { profile: current.requested, capacity: current.capacity, revision: current.revision }
  const stale = !!draft && draft.revision !== current.revision
  async function save() {
    if (!draft || !draft.capacity || stale || saving) return
    setSaving(true)
    try {
      resource.setData(await send<Settings>(path, draft, 'PUT'))
      setDraft(undefined)
      message.success('验证策略已保存')
    } catch (error) {
      message.error((error as Error).message)
      await resource.reload()
    } finally { setSaving(false) }
  }
  return <Card title="访问验证">
    {resource.error && <Alert type="warning" message={resource.error} />}
    {stale && <Alert type="warning" showIcon message="其他管理员已更新配置，请载入最新值后再调整。"
      action={<Button size="small" onClick={() => setDraft(undefined)}>载入最新配置</Button>} />}
    <Form layout="vertical" onFinish={save}>
      <Form.Item label="验证力度">
        <Radio.Group aria-label="验证力度" value={value.profile} disabled={saving} onChange={e => setDraft({ ...value, profile: e.target.value })}
          options={Object.entries(labels).map(([key, label]) => ({ value: key, label }))} />
      </Form.Item>
      <Form.Item label="每档挑战池容量" extra={`待用挑战：普通 ${current.counts[0]}，高风险 ${current.counts[1]}。当前力度：${labels[current.active]}。`}>
        <InputNumber aria-label="每档挑战池容量" min={16} max={10000} precision={0} value={value.capacity} disabled={saving} onChange={capacity => setDraft({ ...value, capacity })} />
      </Form.Item>
      <Space wrap><Button type="primary" htmlType="submit" loading={saving} disabled={!draft || stale || !value.capacity || value.capacity < 16 || value.capacity > 10000}>保存验证策略</Button>
        {draft && <Button onClick={() => setDraft(undefined)}>放弃修改</Button>}
        <Typography.Text type="secondary">{current.active !== current.requested ? '新档位正在备题，就绪后自动切换。' : `预计普通验证约 ${current.estimates[0]} 秒，高风险验证约 ${current.estimates[1]} 秒。实际耗时取决于设备。`}</Typography.Text>
      </Space>
    </Form>
  </Card>
}
