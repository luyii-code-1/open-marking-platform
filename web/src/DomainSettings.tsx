import { useState } from 'react'
import { App, Card, Select, Space, Typography } from 'antd'
import { announceChanges, send, useResource } from './api'
import { Button } from './Button'
import { ErrorNotice } from './ErrorNotice'

type SiteDomain = {
  domain: string
  origin: string
  https_ready: boolean
}

type DomainConfiguration = {
  current_domain: string
  domains: SiteDomain[]
}

const path = '/system/site-domains'

export default function DomainSettings() {
  const resource = useResource<DomainConfiguration | null>(path, null, { live: false })
  const { message } = App.useApp()
  const [selection, setSelection] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const current = resource.data?.current_domain
  const domains = resource.data?.domains ?? []
  const active = domains.find(domain => domain.domain === current)
  const selected = domains.find(domain => domain.domain === selection) ?? active
  const canSave = !!selected?.https_ready && selected.domain !== current && !resource.loading && !resource.error

  async function save() {
    if (!selected || !canSave || saving) return
    setSaveError('')
    setSaving(true)
    try {
      const result = await send<DomainConfiguration>(path, { domain: selected.domain }, 'PUT')
      resource.setData(result)
      setSelection('')
      announceChanges(['system'])
      message.success('当前域名已更新')
    } catch (error) {
      setSaveError((error as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return <Card title="网站域名" extra={<Button size="small" disabled={saving} loading={resource.loading}
    onClick={() => { setSaveError(''); void resource.reload() }}>刷新状态</Button>}>
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <ErrorNotice error={resource.error || saveError} retry={resource.error ? resource.reload : undefined} />
      <Typography.Text type="secondary">
        当前域名用于系统生成的对外链接，包括 AI 授权和扫描设备配对。各个已接入域名均可访问系统，浏览器登录状态按域名保存。
      </Typography.Text>
      {resource.data && <Space direction="vertical" size="small" style={{ width: '100%', maxWidth: 480 }}>
        <Typography.Text id="current-site-domain-label">当前域名</Typography.Text>
        <Select
          aria-labelledby="current-site-domain-label"
          style={{ width: '100%' }}
          loading={resource.loading}
          disabled={saving || resource.loading}
          value={selected?.domain}
          onChange={(domain: string) => { setSelection(domain); setSaveError('') }}
          options={domains.map(domain => ({
            value: domain.domain,
            label: domain.https_ready ? domain.domain : domain.domain + '（HTTPS 待就绪）',
            disabled: !domain.https_ready,
          }))}
          placeholder="选择已接入 HTTPS 的域名"
          notFoundContent="暂无可选择的域名"
        />
        <Space wrap>
          <Button type="primary" disabled={!canSave} loading={saving} onClick={() => void save()}>保存</Button>
          {active?.https_ready && <Button href={active.origin} target="_blank" rel="noopener noreferrer">打开当前域名</Button>}
        </Space>
      </Space>}
    </Space>
  </Card>
}
