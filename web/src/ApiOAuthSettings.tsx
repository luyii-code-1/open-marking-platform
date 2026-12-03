import { useEffect, useState } from 'react'
import { App, Card, Descriptions, Input, Space, Tag, Typography } from 'antd'
import { request, send, useResource } from './api'
import { copyPreparedAiPrompt } from './aiPromptClipboard'
import { Button } from './Button'
import { Table } from './DataTable'
import { ErrorNotice } from './ErrorNotice'
import { buildOAuthInstructions, externalOAuthScopes, type ExternalOAuthScope } from './externalAiOAuth'
import { loadSiteOrigin, siteOriginPath } from './siteOrigin'

type Scope = { id: ExternalOAuthScope; label: string; enabled: boolean }
type Grant = {
  id: string
  scope: ExternalOAuthScope
  owner_name: string
  owner_username: string
  issued_at: number | null
  expires_at: number
  resource_label?: string
}
type OAuthSettings = { client_id: string; scopes: Scope[]; grants: Grant[]; has_more: boolean }

const root = '/system/oauth'
const base = '/api/v1/assistant-oauth'
const pageSize = 50
const date = (value: number | null) => value ? new Date(value * 1000).toLocaleString() : '—'

export default function ApiOAuthSettings({ view }: { view: 'api' | 'oauth' }) {
  const { message, modal } = App.useApp()
  const [busy, setBusy] = useState('')
  const [copying, setCopying] = useState(false)
  const [offset, setOffset] = useState(0)
  const site = useResource<{ origin: string } | null>(view === 'api' ? siteOriginPath : null, null)
  const resource = useResource<OAuthSettings | null>(
    root + (view === 'api' ? '?limit=1' : '?offset=' + offset + '&limit=' + pageSize), null, { live: false },
  )
  const { reload } = resource

  useEffect(() => {
    if (view !== 'oauth') return
    const refresh = () => { if (document.visibilityState === 'visible') void reload() }
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [reload, view])

  async function changeScope(scope: Scope) {
    setBusy(scope.id)
    try {
      await send(root + '/scopes/' + encodeURIComponent(scope.id), { enabled: !scope.enabled }, 'PUT')
      await reload()
      message.success(scope.enabled ? '已停用授权范围' : '已启用授权范围')
    } catch (error) {
      message.error((error as Error).message)
      throw error
    } finally {
      setBusy('')
    }
  }

  async function revoke(grant: Grant) {
    setBusy(grant.id)
    try {
      await request(root + '/grants/' + grant.id, { method: 'DELETE' })
      await reload()
      message.success('已撤销授权')
    } catch (error) {
      message.error((error as Error).message)
      throw error
    } finally {
      setBusy('')
    }
  }

  async function copySchoolPrompt() {
    if (copying) return
    setCopying(true)
    try {
      const prepared = loadSiteOrigin().then(origin => [
        ...buildOAuthInstructions(origin, 'school:administration'),
        '读取授权后返回的校务操作目录。请等待我提供具体校务任务，再按目录处理。',
      ].join('\n'))
      const result = await copyPreparedAiPrompt(prepared)
      if (result?.copied) message.success('已复制校务接入提示词')
      else if (result) {
        modal.info({ title: '复制校务接入提示词', width: 680,
          content: <Input.TextArea aria-label="校务接入提示词" autoSize={{ minRows: 7, maxRows: 13 }}
            readOnly value={result.text} onFocus={event => event.target.select()} /> })
      }
    } catch (error) {
      message.error((error as Error).message)
    } finally {
      setCopying(false)
    }
  }

  const copyEndpoint = (path: string) => site.data ? { text: site.data.origin + path } : false
  const scopes = resource.data?.scopes ?? []
  const scopeStatus = (scope: Scope) => <Tag color={scope.enabled ? 'success' : 'default'}>{scope.enabled ? '已启用' : '已停用'}</Tag>
  const scopeTable = <Table<Scope> rowKey="id" size="small" pagination={false} loading={resource.loading} exportable={false} columnChooser={false}
    dataSource={scopes} scroll={{ x: 600 }} columns={[
      { title: '授权范围', dataIndex: 'label', render: (_, scope) => <Space direction="vertical" size={2}>
        <span>{scope.label}</span><Typography.Text type="secondary" code>{scope.id}</Typography.Text>
      </Space> },
      { title: '可执行操作', render: (_, scope) => externalOAuthScopes[scope.id]?.description },
      { title: '状态', render: (_, scope) => scopeStatus(scope), width: 95 },
      ...(view === 'oauth' ? [{
        title: '操作', width: 95, render: (_: unknown, scope: Scope) => <Button size="small" disabled={!!busy || resource.loading}
          loading={busy === scope.id} onClick={() => {
            if (scope.enabled) modal.confirm({
              title: '停用' + scope.label,
              content: '该范围的现有授权会立即撤销。重新启用后，用户需要重新授权。',
              okText: '停用', okButtonProps: { danger: true }, onOk: () => changeScope(scope),
            })
            else void changeScope(scope).catch(() => {})
          }}>{scope.enabled ? '停用' : '启用'}</Button>,
      }] : []),
    ]} />

  return <Space direction="vertical" size="middle" style={{ width: '100%' }}>
    <ErrorNotice error={resource.error} retry={reload} />
    {view === 'api' ? <>
      <Card title="外部 AI 接入">
        <ErrorNotice error={site.error} retry={site.reload} />
        <Typography.Paragraph>外部工具完成安全验证后发起授权，由用户在系统中登录并确认。工具随后取得短期访问令牌和操作目录。</Typography.Paragraph>
        <Descriptions size="small" column={1} items={[
          { key: 'pow', label: '安全验证', children: <Typography.Text code copyable={copyEndpoint('/api/waf-pow/challenge')}>POST /api/waf-pow/challenge</Typography.Text> },
          { key: 'method', label: '授权方式', children: 'OAuth 2.0 设备授权' },
          { key: 'client', label: '客户端 ID', children: <Typography.Text code copyable>{resource.data?.client_id ?? 'openmarking-assistant'}</Typography.Text> },
          { key: 'device', label: '请求授权', children: <Typography.Text code copyable={copyEndpoint(base + '/device-authorization')}>POST {base}/device-authorization</Typography.Text> },
          { key: 'token', label: '兑换令牌', children: <Typography.Text code copyable={copyEndpoint(base + '/token')}>POST {base}/token</Typography.Text> },
        ]} />
        <Space wrap>
          <Button onClick={() => void copySchoolPrompt()} loading={copying} disabled={!scopes.some(scope => scope.id === 'school:administration' && scope.enabled)}>复制校务接入提示词</Button>
          <Button type="link" href="#/settings/oauth">管理 OAuth 授权</Button>
        </Space>
      </Card>
      <Card title="授权范围">{scopeTable}</Card>
    </> : <>
      <Card title="授权范围">{scopeTable}</Card>
      <Card title="有效授权" extra={<Button loading={resource.loading} onClick={() => void reload()}>刷新</Button>}>
        <Table<Grant> rowKey="id" size="small" pagination={false} loading={resource.loading} exportable={false} columnChooser={false} dataSource={resource.data?.grants ?? []}
          locale={{ emptyText: '当前没有有效授权' }} scroll={{ x: 720 }} columns={[
            { title: '授权账号', render: (_, grant) => grant.owner_name
              ? <Space direction="vertical" size={2}><span>{grant.owner_name}</span><Typography.Text type="secondary">{grant.owner_username}</Typography.Text></Space>
              : grant.owner_username },
            { title: '范围', render: (_, grant) => scopes.find(scope => scope.id === grant.scope)?.label ?? grant.scope },
            { title: '关联内容', render: (_, grant) => grant.resource_label ?? '—' },
            { title: '授权时间', dataIndex: 'issued_at', render: date },
            { title: '有效至', dataIndex: 'expires_at', render: date },
            { title: '操作', render: (_, grant) => <Button size="small" danger disabled={!!busy || resource.loading} loading={busy === grant.id}
              onClick={() => modal.confirm({ title: '撤销此授权', content: '撤销后，外部工具需要重新授权。',
                okText: '撤销', okButtonProps: { danger: true }, onOk: () => revoke(grant) })}>撤销</Button> },
          ]} />
        {!!(offset || resource.data?.has_more) && <Space wrap style={{ marginTop: 12 }}>
          <Button size="small" disabled={!offset || resource.loading || !!busy}
            onClick={() => setOffset(Math.max(0, offset - pageSize))}>上一页</Button>
          <Typography.Text type="secondary">第 {offset / pageSize + 1} 页</Typography.Text>
          <Button size="small" disabled={!resource.data?.has_more || resource.loading || !!busy}
            onClick={() => setOffset(offset + pageSize)}>下一页</Button>
        </Space>}
      </Card>
    </>}
  </Space>
}
