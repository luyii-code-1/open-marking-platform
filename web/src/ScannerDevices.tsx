import { bjtDateTime } from './beijingTime'
import { useState } from 'react'
import { App, Card, Input, Modal, Popconfirm, Tag, Typography } from 'antd'
import { Table } from './DataTable'
import { Button } from './Button'
import { ErrorNotice } from './EntityTable'
import { ListActionButton, ListActionGroup } from './ListActions'
import { request, send, useResource, type Row } from './api'

export function ScannerDevices() {
  const devices = useResource<Row[]>('/scanner/devices', [])
  const users = useResource<Row[]>('/users', [])
  const [selected, setSelected] = useState<Row | null>(null)
  const [reason, setReason] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [deletingId, setDeletingId] = useState('')
  const { message } = App.useApp()

  const enabled = (device: Row) => !device.revoked && ['admin', 'manager'].includes(users.data.find(u => u.id === device.owner_id)?.role)

  function open(device: Row) {
    setSelected(device)
    setReason('')
    setPassword('')
  }

  async function save() {
    if (!selected) return
    setBusy(true)
    try {
      await send(`/scanner/devices/${selected.id}/status`, { enabled: !enabled(selected), reason, password })
      setSelected(null)
      await devices.reload()
      message.success('设备授权已更新')
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function deleteRevoked(device: Row) {
    setDeletingId(device.id)
    try {
      await request(`/scanner/devices/${device.id}`, { method: 'DELETE' })
      await devices.reload()
      message.success(`已删除已停用设备「${device.label}」的记录`)
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setDeletingId('')
    }
  }

  const reloadAll = () => {
    void devices.reload()
    void users.reload()
  }

  return (
    <Card title="扫描设备授权" extra={<Button onClick={reloadAll} loading={devices.loading}>刷新</Button>}>
      <ErrorNotice error={devices.error || users.error} retry={reloadAll} />
      <Typography.Paragraph type="secondary">
        扫描端首次配对或使用管理员账号注册，之后可选择“已注册设备连接”。停用将立即阻断连接，已取消授权的设备记录可直接删除。
      </Typography.Paragraph>
      <Table
        rowKey="id"
        size="small"
        query=""
        exportable={false}
        columnChooser={false}
        pagination={{ defaultPageSize: 50, hideOnSinglePage: true }}
        dataSource={devices.data}
        loading={devices.loading || users.loading}
        scroll={{ x: 'max-content' }}
        columns={[
          { title: '设备', dataIndex: 'label' },
          { title: '授权管理员', dataIndex: 'owner_id', render: id => users.data.find(u => u.id === id)?.name || '已失效' },
          { title: '状态', render: (_, row) => <Tag color={enabled(row) ? 'green' : 'red'}>{enabled(row) ? '已启用' : '已取消授权'}</Tag> },
          { title: '最近连接', dataIndex: 'last_authenticated_at', render: value => value ? bjtDateTime(value * 1000, {}, 'milliseconds') : '—' },
          { title: '公钥指纹', dataIndex: 'fingerprint', render: value => <Typography.Text copyable ellipsis style={{ maxWidth: 220 }}>{value}</Typography.Text> },
          {
            title: '操作',
            className: 'row-actions',
            render: (_, row) => (
              <ListActionGroup>
                <ListActionButton disabled={users.loading || !!deletingId} danger={enabled(row)} onClick={() => open(row)}>
                  {enabled(row) ? '停用' : '重新启用'}
                </ListActionButton>
                {row.revoked && (
                  <Popconfirm
                    title={`确认删除已停用设备「${row.label}」的记录？`}
                    description="仅移除设备登记记录，已入库的扫描与成绩保留。"
                    okText="确认删除"
                    okButtonProps={{ danger: true }}
                    onConfirm={() => void deleteRevoked(row)}
                  >
                    <ListActionButton danger disabled={!!deletingId} loading={deletingId === row.id}>
                      删除记录
                    </ListActionButton>
                  </Popconfirm>
                )}
              </ListActionGroup>
            ),
          },
        ]}
      />
      <Modal
        title={selected && enabled(selected) ? '停用扫描设备' : '重新启用扫描设备'}
        open={!!selected}
        onCancel={() => !busy && setSelected(null)}
        onOk={save}
        confirmLoading={busy}
        okButtonProps={{ disabled: !!selected && !enabled(selected) && !password.trim() }}
      >
        {selected && !enabled(selected) ? (
          <>
            <Typography.Paragraph>确认该设备仍在你控制下。重新启用会重新授权原设备密钥，旧连接令牌保持失效。</Typography.Paragraph>
            <Input.Password value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" placeholder="验证当前管理员密码" />
          </>
        ) : (
          <Typography.Paragraph>设备将不能继续上传，新收到的本地扫描页仍保留在设备队列中。</Typography.Paragraph>
        )}
        <Input.TextArea rows={3} value={reason} onChange={e => setReason(e.target.value)} placeholder="操作说明（选填）" style={{ marginTop: 12 }} />
      </Modal>
    </Card>
  )
}
