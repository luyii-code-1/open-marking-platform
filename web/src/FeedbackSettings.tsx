import { useState } from 'react'
import { App, Card, Form, Input, Switch } from 'antd'
import { announceChanges, send, useResource } from './api'
import { Button } from './Button'
import { ErrorNotice } from './ErrorNotice'
import { useUnsavedChanges } from './useNavigation'

type Settings = { enabled: boolean; url: string }
const path = '/system/feedback'

export default function FeedbackSettings() {
  const resource = useResource<Settings | null>(path, null, { live: false })
  const { message } = App.useApp()
  const [draft, setDraft] = useState<Settings | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const settings = draft ?? resource.data
  const dirty = !!draft && (draft.enabled !== resource.data?.enabled || draft.url !== resource.data?.url)
  const missingUrl = settings?.enabled && !settings.url.trim()
  useUnsavedChanges(dirty)

  function edit(next: Settings) {
    setDraft(next)
    setSaveError('')
  }

  async function save() {
    if (!settings || !dirty || saving || missingUrl || resource.error || resource.loading) return
    setSaving(true)
    setSaveError('')
    try {
      const saved = await send<Settings>(path, { enabled: settings.enabled, url: settings.url.trim() }, 'PUT')
      resource.setData(saved)
      setDraft(null)
      announceChanges(['workspace-feedback'])
      message.success('意见反馈设置已保存')
    } catch (error) {
      setSaveError((error as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return <Card title="意见反馈" loading={resource.loading}>
    <ErrorNotice error={resource.error || saveError} retry={resource.error ? resource.reload : undefined} />
    {settings && !resource.error && <Form layout="vertical" onFinish={save} style={{ maxWidth: 720 }}>
      <Form.Item label="在工作台首页显示反馈气泡" htmlFor="feedback-enabled"
        extra="登录后，用户可在电脑和手机首页提交反馈。工单由本站配置的 Zoho Desk 接收。">
        <Switch id="feedback-enabled" checked={settings.enabled} disabled={saving}
          onChange={enabled => edit({ ...settings, enabled })} />
      </Form.Item>
      <Form.Item label="Zoho Desk 反馈地址" htmlFor="feedback-url" required={settings.enabled}
        validateStatus={missingUrl ? 'error' : undefined} help={missingUrl ? '启用前请填写反馈地址。' : undefined}
        extra="从 Zoho Desk 中国站复制反馈小部件的地址或嵌入代码。保存后显示表单地址，关闭气泡时可保留或清空地址。">
        <Input.TextArea id="feedback-url" className="code-input" value={settings.url}
          placeholder="粘贴表单链接、iframe 或 script 嵌入代码" autoSize={{ minRows: 3, maxRows: 6 }}
          disabled={saving} spellCheck={false} maxLength={4096} allowClear
          onChange={event => edit({ ...settings, url: event.target.value })} />
      </Form.Item>
      <Button type="primary" htmlType="submit" loading={saving} disabled={!dirty || missingUrl}>保存</Button>
    </Form>}
  </Card>
}
