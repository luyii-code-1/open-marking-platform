import { useState } from 'react'
import { App, Card, Form, Input } from 'antd'
import { send, useResource } from './api'
import { Button } from './Button'
import { ErrorNotice } from './ErrorNotice'
import { applySiteTitle, defaultSiteTitle, type SiteTitle } from './siteTitle'
import { useUnsavedChanges } from './useNavigation'

const path = '/system/site-title'

export default function SiteTitleSettings() {
  const resource = useResource<SiteTitle | null>(path, null, { live: false })
  const { message } = App.useApp()
  const [draft, setDraft] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const title = draft ?? resource.data?.title ?? ''
  const dirty = !!resource.data && title.trim() !== resource.data.title
  useUnsavedChanges(dirty)

  async function save() {
    if (!dirty || saving || resource.loading || resource.error) return
    setSaving(true)
    setSaveError('')
    try {
      const saved = await send<SiteTitle>(path, { title: title.trim() }, 'PUT')
      applySiteTitle(saved.title)
      resource.setData(saved)
      setDraft(null)
      message.success(saved.title ? '网站标题已保存' : '已恢复默认标题')
    } catch (error) {
      setSaveError((error as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return <Card title="网站标题" loading={resource.loading}>
    <ErrorNotice error={resource.error || saveError} retry={resource.error ? resource.reload : undefined} />
    {resource.data && !resource.error && <Form layout="vertical" onFinish={save} style={{ maxWidth: 560 }}>
      <Form.Item label="网站名称" htmlFor="site-title"
        extra="显示在浏览器标签页、电脑端侧栏和手机端首页。留空保存可恢复默认名称。">
        <Input id="site-title" maxLength={80} showCount allowClear disabled={saving}
          value={title} placeholder={defaultSiteTitle}
          onChange={event => { setDraft(event.target.value); setSaveError('') }} />
      </Form.Item>
      <Button type="primary" htmlType="submit" loading={saving} disabled={!dirty}>保存</Button>
    </Form>}
  </Card>
}
