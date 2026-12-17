import { bjtDateTime } from './beijingTime'
import { useAction } from './useAction'
import { Button } from './Button'
import { useEffect, useState } from 'react'
import { Alert, App, Card, Col, Descriptions, Input, Modal, Popconfirm, Row as AntRow, Space, Statistic, Tag, Typography } from 'antd'
import { Table } from './DataTable'
import { request, send, useResource, type Row } from './api'
import { ErrorNotice } from './EntityTable'
import { scannerPath } from './examNavigation'
import { ScannerDeviceLogs } from './ScannerDeviceLogs'

type Props = { systemAdmin?: boolean; logDeviceId?: string; onLogClose: () => void }

type Overview24h = {
  window_hours: number
  scanned_pages_24h: number
  scanned_sheets_24h: number
  exceptions_24h: number
  resolved_24h: number
  pending_exceptions: number
}

export function ScannerDesk({ systemAdmin = false, logDeviceId, onLogClose }: Props) {
  const release = useResource<any>('/scanner/distribution', null)
  const devices = useResource<Row[]>(systemAdmin ? '/scanner/devices' : '/scanner/my-devices', [])
  const overview = useResource<Overview24h>('/scanner/overview-24h', {
    window_hours: 24,
    scanned_pages_24h: 0,
    scanned_sheets_24h: 0,
    exceptions_24h: 0,
    resolved_24h: 0,
    pending_exceptions: 0,
  })
  const users = useResource<Row[]>(systemAdmin ? '/users' : null, [])
  const [pair, setPair] = useState<any>(null)
  const [paired, setPaired] = useState<any>(null)
  const [revoking, setRevoking] = useState<Row | null>(null)
  const [revokeReason, setRevokeReason] = useState('')
  const { message } = App.useApp()
  const action = useAction()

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

  async function getPackage() {
    await action.run('download', async () => {
      try {
        const value = await send<{ url: string }>('/scanner/download-link')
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

  async function deleteDevice(device: Row) {
    await action.run('delete:' + device.id, async () => {
      try {
        await request(`/scanner/devices/${device.id}`, { method: 'DELETE' })
        await devices.reload()
        message.success(`已删除已停用设备「${device.label}」的记录`)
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
  const ov = overview.data

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <ErrorNotice
        error={release.error || devices.error || users.error || overview.error}
        retry={() => {
          void release.reload()
          void devices.reload()
          void overview.reload()
          if (systemAdmin) void users.reload()
        }}
      />

      <Card
        size="small"
        title="近 24 小时扫描与异常概览"
        extra={
          <Space size={8}>
            <Button size="small" href="#/exceptions">前往异常核查</Button>
            <Button size="small" onClick={overview.reload} loading={overview.loading}>刷新概览</Button>
          </Space>
        }
      >
        <AntRow gutter={[16, 12]}>
          <Col xs={12} sm={6}>
            <Statistic
              title="24H 扫描页数"
              value={ov.scanned_pages_24h}
              suffix={<Typography.Text type="secondary" style={{ fontSize: 12 }}>页（约 {ov.scanned_sheets_24h} 份）</Typography.Text>}
            />
          </Col>
          <Col xs={12} sm={6}>
            <Statistic
              title="24H 新增异常"
              value={ov.exceptions_24h}
              valueStyle={{ color: ov.exceptions_24h > 0 ? '#d97706' : undefined }}
              suffix="项"
            />
          </Col>
          <Col xs={12} sm={6}>
            <Statistic
              title="24H 已处理"
              value={ov.resolved_24h}
              valueStyle={{ color: '#16a34a' }}
              suffix="项"
            />
          </Col>
          <Col xs={12} sm={6}>
            <Statistic
              title="当前待处理异常"
              value={ov.pending_exceptions}
              valueStyle={{ color: ov.pending_exceptions > 0 ? '#dc2626' : '#16a34a' }}
              suffix="项"
            />
          </Col>
        </AntRow>
      </Card>

      <Card title="Windows 扫描客户端">
        <Space direction="vertical" size={18} style={{ width: '100%', maxWidth: 780 }}>
          <Space wrap size={12}>
            <Button
              type="primary"
              disabled={!release.data?.available || action.busy}
              loading={action.pending === 'download'}
              onClick={getPackage}
            >
              下载 Windows 桌面版（WebView2）
              {release.data?.available ? ` · ${Math.round(release.data.size / 1024 / 1024)} MB` : ''}
            </Button>
            <Button onClick={create} disabled={action.busy} loading={action.pending === 'pair'}>
              连接本机扫描端
            </Button>
          </Space>
          {release.data && !release.data.available && (
            <Typography.Text type="secondary">扫描安装包尚未发布，请联系系统管理员。</Typography.Text>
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
            { title: '授权状态', render: (_: unknown, row: Row) => <Tag color={ownerActive(row) ? 'green' : 'default'}>{ownerActive(row) ? '已授权' : '已取消授权'}</Tag> },
            {
              title: '最近连接',
              render: (_: unknown, row: Row) => (row.last_authenticated_at ? bjtDateTime(row.last_authenticated_at * 1000, {}, 'milliseconds') : '—'),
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
                ) : row.revoked ? (
                  <Popconfirm
                    title={`确认删除已取消授权的设备记录「${row.label}」？`}
                    description="删除后仅移除设备登记记录，不影响已入库的历史扫描与成绩。"
                    okText="确认删除"
                    okButtonProps={{ danger: true }}
                    onConfirm={() => void deleteDevice(row)}
                  >
                    <Button
                      danger
                      type="text"
                      disabled={action.busy}
                      loading={action.pending === 'delete:' + row.id}
                    >
                      删除记录
                    </Button>
                  </Popconfirm>
                ) : (
                  <Typography.Text type="secondary">账号已停用</Typography.Text>
                ),
            },
          ]}
        />
      </Card>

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
