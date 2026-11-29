import { useEffect, useState } from 'react'
import { Card, Checkbox, Collapse, Form, Input, Radio, Space, Tag, Typography } from 'antd'
import { ApiOutlined, CheckOutlined, CloudServerOutlined, HistoryOutlined, KeyOutlined, PlusOutlined } from '@ant-design/icons'
import { Button } from './Button'

type ConnectionValues = { server_url: string; pairing_code?: string; set_default?: boolean }
type Props = {
  servers: string[]
  server: string
  defaultServer?: string
  recoveryServers?: string[]
  embedded?: boolean
  busy: boolean
  onConnect: (values: ConnectionValues) => void
  onRecovery?: (server: string) => void
  onDefault: (server: string) => void
}

function serverName(address: string) {
  try { return new URL(address).host } catch { return address }
}

export function ScanConnection({ servers, server, defaultServer, recoveryServers = [], embedded, busy, onConnect, onRecovery, onDefault }: Props) {
  const [form] = Form.useForm<ConnectionValues>()
  const [adding, setAdding] = useState(!servers.length)
  const selected = Form.useWatch('server_url', form) ?? defaultServer ?? server
  useEffect(() => {
    if (!form.isFieldsTouched()) form.setFieldsValue({ server_url: defaultServer || server })
  }, [defaultServer, server, form])

  function choose(value: string) {
    setAdding(false)
    form.setFieldsValue({ server_url: value, pairing_code: '', set_default: false })
  }

  return <section className={embedded ? 'scan-connection embedded' : 'scan-connection'}>
    <Card className="scan-connection-card" bordered={!embedded}
      title={embedded ? undefined : <Space><CloudServerOutlined />连接扫描服务器</Space>}>
      <Form form={form} layout="vertical" initialValues={{ server_url: defaultServer || server, set_default: !defaultServer }} onFinish={onConnect}>
        {servers.length > 0 && <Form.Item label="已保存的服务器">
          <Radio.Group className="scan-server-list" aria-label="已保存的服务器" value={adding ? undefined : selected}
            disabled={busy} onChange={e => choose(e.target.value)}>
            {servers.map(value => <Card size="small" key={value} className={selected === value && !adding ? 'is-selected' : ''}>
              <div className="scan-server-row">
                <Radio value={value}>
                  <Space><CloudServerOutlined /><Typography.Text strong>{serverName(value)}</Typography.Text></Space>
                  <Typography.Text type="secondary" className="scan-server-address">{value}</Typography.Text>
                </Radio>
                {value === defaultServer
                  ? <Tag color="blue" icon={<CheckOutlined />}>默认</Tag>
                  : <Button type="link" size="small" disabled={busy} onClick={() => { choose(value); onDefault(value) }}>设为默认</Button>}
              </div>
            </Card>)}
          </Radio.Group>
          <Button icon={<PlusOutlined />} disabled={busy} onClick={() => {
            setAdding(true)
            form.setFieldsValue({ server_url: '', pairing_code: '', set_default: !defaultServer })
          }}>添加服务器</Button>
        </Form.Item>}
        <Form.Item hidden={!adding && servers.length > 0} label="服务器地址" name="server_url"
          rules={[{ required: true, whitespace: true, message: '请选择或输入服务器地址' }]}>
          <Input disabled={busy} placeholder="管理员提供的 HTTPS 地址" autoComplete="url" />
        </Form.Item>
        {adding && <Form.Item name="set_default" valuePropName="checked"><Checkbox disabled={busy}>设为默认服务器</Checkbox></Form.Item>}
        <Collapse size="small" defaultActiveKey={servers.length ? [] : ['pairing']} className="scan-pairing"
          items={[{ key: 'pairing', label: <Space><KeyOutlined />首次连接配对码</Space>, children:
            <Form.Item name="pairing_code" label="配对码" extra="首次配对时向管理员获取，已配对的设备可直接连接。">
              <Input disabled={busy} autoComplete="one-time-code" maxLength={14} />
            </Form.Item> }]} />
        <Button icon={<ApiOutlined />} type="primary" htmlType="submit" block loading={busy} disabled={!selected?.trim()}>连接服务器</Button>
        {onRecovery && recoveryServers.includes(selected) &&
          <Button className="scan-recovery-button" icon={<HistoryOutlined />} block disabled={busy} onClick={() => onRecovery(selected)}>
            只读恢复本机待传记录
          </Button>}
      </Form>
    </Card>
  </section>
}
