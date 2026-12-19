import { useEffect, useState } from 'react'
import { Alert, App, Card, Checkbox, Collapse, Drawer, Empty, Form, Input, Popconfirm, Select, Space, Spin, Switch, Tag, Typography } from 'antd'
import { Button } from './Button'
import { ErrorNotice } from './EntityTable'
import { ListActionButton, ListActionGroup } from './ListActions'
import { announceChanges, send, useResource, type Row } from './api'

const { Text } = Typography
const defaults = { kind: 's3', prefix: 'omp', region: 'us-east-1', addressing: 'path', media_enabled: false, is_default: false }

function ProbeResult({ value }: { value: Row | null }) {
  if (!value) return null
  const passed = value.object_io === 'passed'
  return (
    <Alert
      showIcon
      type={passed ? 'success' : 'error'}
      message={passed ? '读写及删除测试通过' : `连接测试失败：${value.stage || '请求'}（${value.error_type || '请检查配置'}）`}
      description={
        <Space direction="vertical" size={4}>
          {value.media === 'passed' && <span>媒体裁切测试通过</span>}
          {value.media === 'unavailable' && <span>{value.media_message}</span>}
          {value.test_object_deleted === false && <span>测试对象未清理：{value.cleanup_key}</span>}
        </Space>
      }
    />
  )
}

export function StorageConnections() {
  const resource = useResource<Row[]>('/storage-connections', [])
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<Row | null>(null)
  const [busy, setBusy] = useState('')
  const [result, setResult] = useState<Row | null>(null)
  const [form] = Form.useForm()
  const { message } = App.useApp()

  function edit(row: Row | null) {
    setEditing(row)
    setResult(null)
    form.resetFields()
    form.setFieldsValue({ ...defaults, ...row, access_key: '', secret_key: '' })
    setOpen(true)
  }

  async function save() {
    try {
      const value = await form.validateFields()
      setBusy('save')
      await send(editing ? `/storage-connections/${editing.id}` : '/storage-connections', value, editing ? 'PUT' : 'POST')
      setOpen(false)
      form.resetFields()
      await resource.reload()
      message.success('存储连接已保存')
    } catch (e) {
      if (e instanceof Error) message.error(e.message)
    } finally {
      setBusy('')
    }
  }

  async function test(media = false) {
    try {
      const value = await form.validateFields()
      setBusy(media ? 'media' : 'test')
      setResult(await send('/storage-connections/test', { ...value, id: editing?.id, test_media: media }))
    } catch (e) {
      if (e instanceof Error) message.error(e.message)
    } finally {
      setBusy('')
    }
  }

  async function savedTest(row: Row) {
    setBusy(row.id)
    try {
      const probe = await send<Row>(`/storage-connections/${row.id}/test`, { media: row.media_enabled })
      await resource.reload()
      if (probe?.object_io === 'passed') message.success(`「${row.name}」读写测试通过`)
      else message.warning(`「${row.name}」测试未通过：${probe?.error_type || probe?.stage || '请检查配置'}`)
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy('')
    }
  }

  async function toggleDefault(row: Row, enabled: boolean) {
    setBusy('default:' + row.id)
    try {
      await send(`/storage-connections/${row.id}/default`, { is_default: enabled })
      await resource.reload()
      message.success(enabled ? `已将「${row.name}」设为默认存储器` : '已取消默认存储器')
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy('')
    }
  }

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <ErrorNotice error={resource.error} retry={resource.reload} />
      <Card
        title="存储连接"
        extra={
          <Space size={8}>
            <Button loading={resource.loading} disabled={!!busy} onClick={() => void resource.reload()}>
              刷新
            </Button>
            <Button type="primary" disabled={!!busy} onClick={() => edit(null)}>
              添加连接
            </Button>
          </Space>
        }
      >
        <Spin spinning={resource.loading && !resource.loaded}>
          {!resource.data.length ? (
            <Empty description="尚未添加外部存储连接，默认使用服务器本地存储" image={Empty.PRESENTED_IMAGE_SIMPLE}>
              <Button type="primary" onClick={() => edit(null)}>
                添加连接
              </Button>
            </Empty>
          ) : (
            <div className="storage-conn-list">
              {resource.data.map(row => (
                <div key={row.id} className={`storage-conn-row${row.is_default ? ' is-default' : ''}`}>
                  <div className="storage-conn-main">
                    <div className="storage-conn-title">
                      <span className="storage-conn-name">{row.name}</span>
                      {row.is_default && <Tag color="blue">默认存储器</Tag>}
                      <Tag>{row.kind === 'ros' ? '雨云 ROS' : 'S3 / MinIO'}</Tag>
                      <Tag color={row.media_enabled ? 'cyan' : undefined}>{row.media_enabled ? '媒体处理开启' : '媒体处理关闭'}</Tag>
                    </div>
                    <div className="storage-conn-sub">
                      <span>桶：<Text code>{row.bucket}</Text></span>
                      {row.prefix ? <span>前缀：<Text code>{row.prefix}</Text></span> : null}
                      {row.endpoint ? <span title={row.endpoint}>端点：{row.endpoint}</span> : null}
                      <span>关联项目：<strong>{row.project_count ?? 0}</strong></span>
                    </div>
                  </div>
                  <div className="storage-conn-status">
                    {row.last_test ? (
                      <Space size={6} wrap>
                        <Tag color={row.last_test.object_io === 'passed' ? 'green' : 'red'}>
                          {row.last_test.object_io === 'passed' ? '最近测试通过' : '最近测试失败'}
                        </Tag>
                        {row.last_test.media === 'passed' && <Tag color="green">媒体通过</Tag>}
                        {row.last_test.media === 'unavailable' && <Tag color="orange">媒体未就绪</Tag>}
                      </Space>
                    ) : (
                      <Tag>未测试</Tag>
                    )}
                  </div>
                  <div className="storage-conn-actions">
                    <ListActionGroup>
                      <ListActionButton disabled={!!busy} onClick={() => edit(row)}>
                        编辑
                      </ListActionButton>
                      <ListActionButton
                        loading={busy === 'default:' + row.id}
                        disabled={!!busy && busy !== 'default:' + row.id}
                        onClick={() => void toggleDefault(row, !row.is_default)}
                      >
                        {row.is_default ? '取消默认' : '设为默认'}
                      </ListActionButton>
                      <ListActionButton
                        loading={busy === row.id}
                        disabled={!!busy && busy !== row.id}
                        onClick={() => void savedTest(row)}
                      >
                        测试
                      </ListActionButton>
                      <Popconfirm
                        title="删除此存储连接？"
                        okText="删除"
                        okButtonProps={{ danger: true }}
                        disabled={!!row.project_count || !!busy}
                        onConfirm={async () => {
                          setBusy('delete:' + row.id)
                          try {
                            await send(`/storage-connections/${row.id}`, undefined, 'DELETE')
                            await resource.reload()
                            message.success('存储连接已删除')
                          } catch (e) {
                            message.error((e as Error).message)
                          } finally {
                            setBusy('')
                          }
                        }}
                      >
                        <ListActionButton
                          danger
                          loading={busy === 'delete:' + row.id}
                          disabled={!!row.project_count || (!!busy && busy !== 'delete:' + row.id)}
                          title={row.project_count ? '仍有考试项目引用该连接，不可删除' : undefined}
                        >
                          删除
                        </ListActionButton>
                      </Popconfirm>
                    </ListActionGroup>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Spin>
      </Card>

      <Drawer
        title={editing ? '编辑存储连接' : '添加存储连接'}
        width={560}
        open={open}
        onClose={() => {
          if (!busy) {
            setOpen(false)
            form.resetFields()
            setResult(null)
          }
        }}
        extra={
          <Button type="primary" loading={busy === 'save'} disabled={!!busy && busy !== 'save'} onClick={() => void save()}>
            保存
          </Button>
        }
      >
        <Form form={form} layout="vertical" initialValues={defaults} autoComplete="off">
          <Form.Item name="name" label="连接名称" rules={[{ required: true }]}>
            <Input maxLength={100} />
          </Form.Item>
          <Form.Item name="is_default" label="设为默认存储器（新建考试项目将自动使用此存储连接）" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Form.Item name="kind" label="服务类型">
            <Select options={[{ value: 's3', label: 'S3 / MinIO' }, { value: 'ros', label: '雨云 ROS' }]} />
          </Form.Item>
          <Form.Item name="endpoint" label="API 端点" rules={[{ required: true }]}>
            <Input placeholder="https://s3.example.com" />
          </Form.Item>
          <Form.Item name="bucket" label="存储桶" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item name="access_key" label="Access Key" rules={[{ required: !editing }]}>
            <Input.Password autoComplete="new-password" placeholder={editing ? '留空保留原值' : undefined} />
          </Form.Item>
          <Form.Item name="secret_key" label="Secret Key" rules={[{ required: !editing }]}>
            <Input.Password autoComplete="new-password" placeholder={editing ? '留空保留原值' : undefined} />
          </Form.Item>
          <Collapse
            items={[
              {
                key: 'advanced',
                label: '对象路径与区域',
                children: (
                  <>
                    <Form.Item name="prefix" label="对象前缀">
                      <Input />
                    </Form.Item>
                    <Form.Item name="region" label="区域">
                      <Input />
                    </Form.Item>
                    <Form.Item name="addressing" label="寻址方式">
                      <Select options={[{ value: 'path', label: '路径式' }, { value: 'virtual', label: '虚拟主机式' }]} />
                    </Form.Item>
                  </>
                ),
              },
              {
                key: 'media',
                label: '媒体处理（Beta）',
                children: (
                  <>
                    <Form.Item name="media_enabled" label="启用媒体处理" valuePropName="checked">
                      <Switch />
                    </Form.Item>
                    <Form.Item name="media_url" label="存储桶媒体访问地址">
                      <Input placeholder="https://bucket.s3.example.com" />
                    </Form.Item>
                    <Text type="secondary">服务器转发题图；媒体处理不可用时自动使用本地裁切。</Text>
                    <div style={{ marginTop: 16 }}>
                      <Button loading={busy === 'media'} disabled={!!busy && busy !== 'media'} onClick={() => void test(true)}>
                        测试媒体裁切
                      </Button>
                    </div>
                  </>
                ),
              },
            ]}
          />
          <Space direction="vertical" size={16} style={{ width: '100%', marginTop: 20 }}>
            <Button loading={busy === 'test'} disabled={!!busy && busy !== 'test'} onClick={() => void test()}>
              测试读写与删除
            </Button>
            <ProbeResult value={result} />
          </Space>
        </Form>
      </Drawer>
    </Space>
  )
}

export function ProjectStorage({ project, onSaved }: { project: Row; onSaved: () => Promise<void> }) {
  const connections = useResource<Row[]>('/storage-connections/choices', [])
  const [selected, setSelected] = useState<string | undefined>()
  const [saving, setSaving] = useState(false)
  const { message } = App.useApp()
  const [delivery, setDelivery] = useState('direct')
  const [rosOnly, setRosOnly] = useState(false)
  useEffect(() => setRosOnly(!!project.ros_scan_only), [project.id, project.ros_scan_only])

  useEffect(() => setDelivery(project.review_image_delivery || 'direct'), [project.id, project.review_image_delivery])
  useEffect(
    () => setSelected(project.storage_mode === 'local' ? '__local__' : project.storage_connection_id || undefined),
    [project.id, project.storage_connection_id, project.storage_mode],
  )

  async function save() {
    setSaving(true)
    try {
      await send(
        `/projects/${project.id}/storage`,
        {
          connection_id: selected === '__local__' ? null : selected || null,
          storage_mode: selected === '__local__' ? 'local' : selected ? 'connection' : 'default',
          review_image_delivery: delivery,
          ros_scan_only: rosOnly,
        },
        'PUT',
      )
      announceChanges(['projects'])
      await onSaved()
      message.success('项目存储已更新')
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card title="扫描文件存储">
      <ErrorNotice error={connections.error} retry={connections.reload} />
      <Space direction="vertical" size={20} style={{ width: '100%', maxWidth: 520 }}>
        <div>
          <Text>存储连接</Text>
          <Select
            style={{ width: '100%', marginTop: 8 }}
            value={selected}
            allowClear
            placeholder="服务器默认存储"
            loading={connections.loading}
            onChange={setSelected}
            options={[
              { value: '__local__', label: '服务器本地存储' },
              ...connections.data.map(row => ({ value: row.id, label: `${row.name} · ${row.bucket}` })),
            ]}
          />
        </div>
        <Checkbox checked={rosOnly} onChange={event => setRosOnly(event.target.checked)}>
          新扫描仅存 ROS
        </Checkbox>
        {rosOnly && <Text type="secondary">需要选择 ROS 连接并开启扫描端直传。正式入库后自动清理本地待传图片。</Text>}
        <Text type="secondary">新同步的文件使用所选连接，已有远端文件保留原存储归属。连接在系统设置中维护。</Text>
        <div>
          <Text>阅卷图片访问</Text>
          <Select
            style={{ width: '100%', marginTop: 8 }}
            value={delivery}
            onChange={setDelivery}
            options={[{ value: 'direct', label: '直连优先' }, { value: 'proxy', label: '服务器中转' }]}
          />
          <Text type="secondary">直连失败时自动中转；本地存储通过服务器读取。</Text>
        </div>
        <Button type="primary" loading={saving} onClick={() => void save()}>
          保存
        </Button>
      </Space>
    </Card>
  )
}
