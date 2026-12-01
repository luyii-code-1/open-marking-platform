import { Card, Empty, Flex, Space, Tag, Typography } from 'antd'
import { AppstoreOutlined, CheckOutlined, DeleteOutlined, DownloadOutlined, ReloadOutlined } from '@ant-design/icons'
import { useState } from 'react'
import { Button } from './Button'

type MarketPlugin = {
  id: string; hash: string; name: string; version: string; description: string
  builtin: boolean; installed: boolean; latest: boolean
}
export type MarketCatalog = { source: string; revision: number; plugins: MarketPlugin[] }
type Props = {
  catalog: MarketCatalog; activeHash?: string; legacyHi: boolean; locked: boolean
  action: (method: string, args?: Record<string, unknown>) => Promise<unknown>
}

export function ScannerPluginMarket({ catalog, activeHash, legacyHi, locked, action }: Props) {
  const [pending, setPending] = useState('')
  async function run(key: string, method: string, args?: Record<string, unknown>) {
    setPending(key)
    try { await action(method, args) } finally { setPending('') }
  }
  const disabled = locked || !!pending
  return <Card size="small" title={<Space><AppstoreOutlined />扫描插件市场</Space>}
    extra={<Button type="text" size="small" icon={<ReloadOutlined />} disabled={disabled} loading={pending === 'refresh'}
      onClick={() => run('refresh', 'marketRefresh')}>刷新清单</Button>}>
    <Flex vertical gap={8}>
      <Typography.Text type="secondary">{catalog.source} · 目录 v{catalog.revision}</Typography.Text>
      {catalog.plugins.length === 0 && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无扫描插件" />}
      {catalog.plugins.map(p => {
        const active = activeHash === p.hash || (legacyHi && p.builtin && p.id === 'hi5100s')
        return <Card size="small" type="inner" key={p.hash} aria-label={p.name + ' ' + p.version}>
          <Flex wrap gap={6} align="center">
            <Typography.Text strong>{p.name}</Typography.Text>
            <Typography.Text type="secondary">v{p.version}</Typography.Text>
            <Tag color={active ? 'success' : undefined}>{active ? '使用中' : p.builtin ? '内置' : p.installed ? '已安装' : '可下载'}</Tag>
            {!p.latest && <Tag>历史版本</Tag>}
          </Flex>
          {p.description && <Typography.Paragraph type="secondary">{p.description}</Typography.Paragraph>}
          <Space wrap>
            {active ? <Button size="small" disabled={disabled} loading={pending === p.hash}
              onClick={() => run(p.hash, 'selectDriver', { driver: 'Twain' })}>取消使用</Button>
              : <Button size="small" icon={p.installed ? <CheckOutlined /> : <DownloadOutlined />}
                disabled={disabled} loading={pending === p.hash} onClick={() => p.installed
                  ? run(p.hash, 'selectDriver', { driver: 'market', plugin_id: p.hash })
                  : run(p.hash, 'marketInstall', { hash: p.hash })}>{p.installed ? '启用' : '安装'}</Button>}
            {p.installed && !p.builtin && !active && <Button size="small" danger icon={<DeleteOutlined />} disabled={disabled}
              onClick={() => run('remove-' + p.hash, 'marketRemove', { hash: p.hash })}>移除</Button>}
          </Space>
        </Card>
      })}
    </Flex>
  </Card>
}
