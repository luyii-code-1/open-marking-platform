import { useAction } from './useAction'
import { Button } from './Button'
import { useEffect, useState } from 'react'
import { Alert, App, Card, Descriptions, Input, Modal, Space, Tag, Typography } from 'antd'
import { Table } from './DataTable'
import { request, send, useResource, type Row } from './api'
import { ErrorNotice } from './EntityTable'
import { scannerPath } from './examNavigation'
import { Scans } from './Management'
import { ScannerDeviceLogs } from './ScannerDeviceLogs'
import { probeLocalBridge, type BridgeHealth } from './scanner-bridge'

type Props = { systemAdmin?: boolean; logDeviceId?: string; onLogClose: () => void }

export function ScannerDesk({ systemAdmin = false, logDeviceId, onLogClose }: Props) {
  const release = useResource<any>('/scanner/distribution', null)
  const pluginRelease = useResource<any>('/scanner/distribution?variant=plugin', null)
  const devices = useResource<Row[]>(systemAdmin ? '/scanner/devices' : '/scanner/my-devices', [])
  const users = useResource<Row[]>(systemAdmin ? '/users' : null, [])
  const [pair, setPair] = useState<any>(null)
  const [paired, setPaired] = useState<any>(null)
  const [revoking, setRevoking] = useState<Row | null>(null)
  const [revokeReason, setRevokeReason] = useState('')
  const [bridgeHealth, setBridgeHealth] = useState<BridgeHealth>({ ok: false, port: 18731 })
  const [probingBridge, setProbingBridge] = useState(false)
  const { message } = App.useApp()
  const action = useAction()

  async function checkBridge() {
    setProbingBridge(true)
    try {
      setBridgeHealth(await probeLocalBridge(1500))
    } finally {
      setProbingBridge(false)
    }
  }

  useEffect(() => {
    void checkBridge()
  }, [])

  useEffect(() => {
    if (!pair || paired) return
    const timer = setInterval(async () => {
      try {
        const next = await request<any>('/scanner/pairings/' + pair.id)
        if (next.status === 'paired') {
          setPaired(next.device)
          void devices.reload()
        } else if (next.status !== 'waiting') {
          setPair(null)
          message.info(next.status === 'expired' ? '配对码已过期，请重新生成' : '配对已取消')
        }
      } catch (e) {
        message.error((e as Error).message)
        setPair(null)
      }
    }, 2000)
    return () => clearInterval(timer)
  }, [pair, paired])

  async function create() {
    await action.run('pair', async () => {
      try {
        setPaired(null)
        setPair(await send('/scanner/pairings'))
      } catch (e) {
        message.error((e as Error).message)
      }
    })
  }

  async function getPackage(variant: 'webview2' | 'plugin' = 'plugin') {
    await action.run('download:' + variant, async () => {
      try {
        const value = await send<{ url: string }>('/scanner/download-link', { variant })
        const a = document.createElement('a')
        a.href = value.url
        a.rel = 'noreferrer'
        a.click()
      } catch (e) {
        message.error((e as Error).message)
      }
    })
  }

  async function confirmRevoke() {
    if (!revoking) return
    await action.run('revoke:' + revoking.id, async () => {
      try {
        await send(`/scanner/devices/${revoking.id}/revoke`, { reason: revokeReason.trim() || '操作员在扫描台取消授权' })
        setRevoking(null)
        setRevokeReason('')
        await devices.reload()
        message.success('已取消该机器的扫描授权')
      } catch (e) {
        message.error((e as Error).message)
      }
    })
  }

  const ownerActive = (device: Row) => {
    if (!systemAdmin) return !device.revoked
    const owner = users.data.find(u => u.id === device.owner_id)
    return !device.revoked && (!users.loaded || owner?.role === 'admin' || owner?.role === 'manager')
  }
  const serverOrigin = pair?.server_origin || window.location.origin
  const uri = pair ? 'omp-scanner://connect?' + new URLSearchParams({ server: serverOrigin, code: pair.code }) : ''
  const logDevice = devices.data.find(device => device.id === logDeviceId)
  const webScannerHref = `/scanner.html?bridgePort=${bridgeHealth.port}`

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <ErrorNotice
        error={release.error || pluginRelease.error || devices.error || users.error}
        retry={() => {
          void release.reload()
          void pluginRelease.reload()
          void devices.reload()
          if (systemAdmin) void users.reload()
        }}
      />
      <Card
        title="浏览器扫描台与本地插件"
        extra={
          <Space>
            <Tag color={bridgeHealth.ok ? 'green' : 'default'}>
              {bridgeHealth.ok ? `本地插件已就绪（:${bridgeHealth.port}）` : `未检测到本地插件（:${bridgeHealth.port}）`}
            </Tag>
            <Button size="small" loading={probingBridge} onClick={() => void checkBridge()}>
              重新检测
            </Button>
          </Space>
        }
      >
        <Space direction="vertical" size={18} style={{ width: '100%', maxWidth: 780 }}>
          <Typography.Text>
            推荐使用浏览器打开扫描工作台：在本机安装并运行轻量扫描插件后，浏览器直接与本地插件通信并支持多线程识别与对象存储直传，无需频繁重装大型桌面壳。
          </Typography.Text>
          <Space wrap size={12}>
            <Button type="primary" href={webScannerHref} target="_blank" rel="noopener noreferrer">
              打开浏览器扫描台
            </Button>
            <Button
              disabled={!pluginRelease.data?.available || action.busy}
              loading={action.pending === 'download:plugin'}
              onClick={() => getPackage('plugin')}
            >
              下载本地扫描插件
              {pluginRelease.data?.available ? ` · ${Math.round(pluginRelease.data.size / 1024 / 1024)} MB` : ''}
            </Button>
            <Button
              disabled={!release.data?.available || action.busy}
              loading={action.pending === 'download:webview2'}
              onClick={() => getPackage('webview2')}
            >
              下载 Windows 桌面版（WebView2）
              {release.data?.available ? ` · ${Math.round(release.data.size / 1024 / 1024)} MB` : ''}
            </Button>
            <Button onClick={create} disabled={action.busy} loading={action.pending === 'pair'}>
              连接本机扫描端
            </Button>
          </Space>
          <Typography.Text type="secondary">
            如本机已安装 Windows 桌面版，也可通过命令行参数 <code>--bridge</code> 启动系统托盘插件模式，直接与浏览器工作台通信。
          </Typography.Text>
          {release.data && !release.data.available && pluginRelease.data && !pluginRelease.data.available && (
            <Typography.Text type="secondary">扫描安装包或插件包尚未上传发布，请联系系统管理员。</Typography.Text>
          )}
        </Space>
      </Card>
      <Card
        title="已授权设备"
        extra={
          <Space>
            {systemAdmin && <Button href="#/settings/devices">管理全部扫描设备</Button>}
            <Button onClick={devices.reload} loading={devices.loading}>
              刷新
            </Button>
          </Space>
        }
      >
        <Table
          rowKey="id"
          dataSource={devices.data}
          loading={devices.loading}
          locale={{ emptyText: '尚未连接扫描设备，可点击上方“连接本机扫描端”配对' }}
          pagination={{ defaultPageSize: 50 }}
          columns={[
            {
              title: '设备',
              dataIndex: 'label',
              render: (label: string, row: Row) => (
                <Button type="link" href={scannerPath(row.id)} aria-label={`${label}，查看设备日志`} style={{ paddingInline: 0 }}>
                  {label}
                </Button>
              ),
            },
            ...(systemAdmin ? [{ title: '授权账号', dataIndex: 'owner_id', render: (id: string) => users.data.find(u => u.id === id)?.name || '已失效' }] : []),
            { title: '授权', render: (_: unknown, row: Row) => <Tag color={ownerActive(row) ? 'green' : 'default'}>{ownerActive(row) ? '已授权' : '已停用'}</Tag> },
            {
              title: '最近连接',
              render: (_: unknown, row: Row) => (row.last_authenticated_at ? new Date(row.last_authenticated_at * 1000).toLocaleString() : '—'),
            },
            {
              title: '操作',
              className: 'row-actions',
              render: (_: unknown, row: Row) =>
                ownerActive(row) ? (
                  <Button
                    danger
                    disabled={action.busy}
                    onClick={() => {
                      setRevoking(row)
                      setRevokeReason('')
                    }}
                  >
                    取消授权
                  </Button>
                ) : (
                  <Typography.Text type="secondary">已取消</Typography.Text>
                ),
            },
          ]}
        />
      </Card>
      <Scans />
      {logDeviceId && <ScannerDeviceLogs key={logDeviceId} deviceId={logDeviceId} deviceLabel={logDevice?.label} onClose={onLogClose} />}
      <Modal
        title="取消授权扫描机器"
        open={!!revoking}
        onCancel={() => {
          if (!action.busy) {
            setRevoking(null)
            setRevokeReason('')
          }
        }}
        onOk={confirmRevoke}
        okText="确认取消授权"
        okButtonProps={{ danger: true }}
        confirmLoading={!!revoking && action.pending === 'revoke:' + revoking.id}
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Typography.Paragraph style={{ marginBottom: 0 }}>
            确认取消「{revoking?.label}」的扫描授权？取消后该机器的连接令牌会立即失效，无法继续上传或拉取项目配置；本机尚未上传的扫描文件仍保留在客户端队列中。
          </Typography.Paragraph>
          <Input.TextArea
            rows={2}
            maxLength={200}
            value={revokeReason}
            onChange={e => setRevokeReason(e.target.value)}
            placeholder="取消授权原因（选填，默认记录为操作员在扫描台取消授权）"
          />
        </Space>
      </Modal>
      <Modal
        title="连接扫描端"
        open={!!pair}
        onCancel={() => {
          setPair(null)
          setPaired(null)
        }}
        footer={
          paired ? (
            <Button type="primary" onClick={() => setPair(null)}>
              完成
            </Button>
          ) : null
        }
      >
        {paired ? (
          <Alert type="success" showIcon message={`已连接：${paired.label}`} />
        ) : (
          <Space direction="vertical" size={24} style={{ width: '100%' }}>
            <Typography.Text>将客户端或本地扫描插件绑定到 {pair?.owner_name}，配对码 10 分钟内有效。</Typography.Text>
            <Button type="primary" href={uri}>
              唤起扫描客户端
            </Button>
            <Descriptions
              column={1}
              items={[
                { key: 'server', label: '服务器', children: <Typography.Text copyable>{serverOrigin}</Typography.Text> },
                { key: 'code', label: '手动配对码', children: <Typography.Text code copyable>{pair?.code}</Typography.Text> },
              ]}
            />
            <Typography.Text type="secondary">未能唤起时，请打开浏览器扫描台或本地客户端，在连接设置中填写服务器和配对码。</Typography.Text>
          </Space>
        )}
      </Modal>
    </Space>
  )
}
