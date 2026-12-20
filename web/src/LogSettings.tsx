import { useEffect, useState } from 'react'
import { Alert, App, Card, Form, Input, InputNumber, Select, Space, Switch, Table, Tag, Typography } from 'antd'
import { send, useResource } from './api'
import { bjtDateTime } from './beijingTime'
import { Button } from './Button'

type ArchiveReceipt = {
  id: string
  name: string
  status: 'archived' | 'failed'
  sha256?: string
  bytes?: number
  error?: string
  at?: number
}

type StorageConnection = {
  id: string
  name: string
  kind: string
}

type LogStorage = {
  tables: { relname: string; bytes: number; estimated_rows: number }[]
  request_retention_days: number
  scanner_retention_days: number
  scanner_max_per_device: number
  receipts?: ArchiveReceipt[]
  connections?: StorageConnection[]
}

const logNames: Record<string, string> = {
  audit: '业务审计',
  request_log: 'HTTP 访问日志',
  scanner_diagnostic_logs: '扫描设备诊断',
  business_audit_events: '业务历史事件（持久）',
  business_audit_markers: '业务时间标记（持久）',
  scores: '评分记录',
}
const number = new Intl.NumberFormat('zh-CN')

type Settings = {
  revision: number
  request_retention_days: number
  archive_target: 'none' | 'local' | 's3' | 'ftp'
  archive_connection_id: string
  archive_ftp_url: string
  archive_ftp_user: string
  archive_ftp_password?: string
  archive_ftp_password_saved?: boolean
  delete_on_archive_failure: boolean
}

const ARCHIVE_TARGETS = [
  { value: 'none', label: '不归档（到期直接清理）' },
  { value: 'local', label: '服务器本地目录（log-archives/）' },
  { value: 's3', label: 'S3 / ROS 对象存储连接' },
  { value: 'ftp', label: 'FTP / FTPS 服务器' },
]

export default function LogSettings() {
  const settings = useResource<Settings | null>('/system/logging', null, { live: false })
  const storage = useResource<LogStorage | null>('/system/logging/storage', null, { live: false })
  const [form] = Form.useForm<Settings>()
  const archiveTarget = Form.useWatch('archive_target', form) || settings.data?.archive_target || 'none'
  const { message } = App.useApp()
  const [pending, setPending] = useState(false)

  useEffect(() => {
    if (settings.data) {
      form.setFieldsValue({
        ...settings.data,
        archive_ftp_password: '',
      })
    }
  }, [form, settings.data])

  async function save(values: Settings) {
    setPending(true)
    try {
      const payload: Record<string, unknown> = {
        revision: settings.data?.revision ?? 0,
        request_retention_days: values.request_retention_days,
        archive_target: values.archive_target || 'none',
        archive_connection_id: values.archive_target === 's3' ? (values.archive_connection_id || '') : '',
        archive_ftp_url: values.archive_target === 'ftp' ? (values.archive_ftp_url || '').trim() : '',
        archive_ftp_user: values.archive_target === 'ftp' ? (values.archive_ftp_user || '').trim() : '',
        delete_on_archive_failure: values.delete_on_archive_failure !== false,
      }
      if (values.archive_target === 'ftp' && values.archive_ftp_password) {
        payload.archive_ftp_password = values.archive_ftp_password
      }
      await send('/system/logging', payload, 'PUT')
      await Promise.all([settings.reload(), storage.reload()])
      message.success('日志设置已保存')
    } catch (error) {
      message.error((error as Error).message)
    } finally {
      setPending(false)
    }
  }

  const retentionTag = (relname: string) => {
    if (!storage.data) return null
    if (relname === 'request_log' || relname === 'audit' || relname === 'scanner_diagnostic_logs') {
      const days = storage.data.request_retention_days
      return <Tag color={days ? 'blue' : 'default'}>{days ? `${days} 天（到期归档/清理）` : '长期保留'}</Tag>
    }
    return <Tag color="green">业务持久记录</Tag>
  }

  return (
    <Space direction="vertical" style={{ width: '100%' }}>
      <Card
        title="日志保留与到期归档策略"
        loading={!settings.loaded}
        extra={
          <Button onClick={() => void Promise.all([settings.reload(), storage.reload()])} disabled={pending}>
            刷新
          </Button>
        }
      >
        {settings.error && (
          <Alert
            type="error"
            showIcon
            message={settings.error}
            action={<Button onClick={() => void settings.reload()}>重试</Button>}
            style={{ marginBottom: 12 }}
          />
        )}
        {settings.data && (
          <Form form={form} layout="vertical" disabled={pending} onFinish={save} style={{ maxWidth: 640 }}>
            <Form.Item
              name="request_retention_days"
              label="在线日志保留天数"
              extra="默认 30 天，统一适用于系统访问、运行、扫描诊断与通用业务审计日志（业务依赖记录会自动迁入持久表）；输入 0 表示不自动清理。"
              rules={[{ required: true, message: '请填写保留天数' }]}
            >
              <InputNumber min={0} max={3650} precision={0} style={{ width: 180 }} />
            </Form.Item>

            <Form.Item
              name="archive_target"
              label="到期日志压缩归档目的地"
              extra="超过保留期限的日志将先按批次 gzip 压缩并回读校验 SHA-256，再执行在线清理。"
            >
              <Select options={ARCHIVE_TARGETS} />
            </Form.Item>

            {archiveTarget === 's3' && (
              <Form.Item
                name="archive_connection_id"
                label="S3 / ROS 存储连接"
                rules={[{ required: true, message: '请选择用于日志归档的 S3 / ROS 存储连接' }]}
                extra="归档文件写入独立前缀 log-archives/，不会与考试扫描原图混用。"
              >
                <Select
                  placeholder="请选择已配置的 S3 / ROS 连接"
                  options={(storage.data?.connections || []).map(c => ({
                    value: c.id,
                    label: `${c.name}（${c.kind.toUpperCase()}）`,
                  }))}
                />
              </Form.Item>
            )}

            {archiveTarget === 'ftp' && (
              <>
                <Alert
                  type="info"
                  showIcon
                  style={{ marginBottom: 16 }}
                  message="建议使用 FTPS（ftps://）加密传输；密码仅加密存储于服务端，不会明文回显或写入审计日志。"
                />
                <Form.Item
                  name="archive_ftp_url"
                  label="FTP / FTPS 地址"
                  rules={[{ required: true, message: '请输入不含账号密码的 ftp:// 或 ftps:// 地址' }]}
                  extra="例如 ftps://logs.example.com:21/omp，不要在地址中包含用户名或密码。"
                >
                  <Input placeholder="ftps://host:21/path" />
                </Form.Item>
                <Form.Item
                  name="archive_ftp_user"
                  label="FTP 用户名"
                  rules={[{ required: true, message: '请输入 FTP 用户名' }]}
                >
                  <Input autoComplete="off" />
                </Form.Item>
                <Form.Item
                  name="archive_ftp_password"
                  label="FTP 密码"
                  rules={settings.data.archive_ftp_password_saved ? undefined : [{ required: true, message: '请输入 FTP 密码' }]}
                  extra={settings.data.archive_ftp_password_saved ? '已保存加密密码；留空则保持原密码不变。' : '密码将加密保存，不回显。'}
                >
                  <Input.Password autoComplete="new-password" placeholder={settings.data.archive_ftp_password_saved ? '留空保持原密码' : '输入 FTP 密码'} />
                </Form.Item>
              </>
            )}

            {archiveTarget !== 'none' && (
              <Form.Item
                name="delete_on_archive_failure"
                label="归档上传失败时的处理"
                valuePropName="checked"
                extra="开启后，即使归档上传失败仍按保留期限清理到期日志并记录失败回执；关闭则暂留在线日志，待下次重试。"
              >
                <Switch checkedChildren="失败后仍清理" unCheckedChildren="失败时暂留" />
              </Form.Item>
            )}

            <Space>
              <Button type="primary" htmlType="submit" loading={pending}>
                保存设置
              </Button>
            </Space>
          </Form>
        )}
      </Card>

      <Card title="日志存储与表空间" loading={storage.loading}>
        {storage.error && (
          <Alert
            type="error"
            showIcon
            message={storage.error}
            action={<Button onClick={() => void storage.reload()}>重试</Button>}
          />
        )}
        {storage.data && (
          <>
            <Table
              size="small"
              rowKey="relname"
              pagination={false}
              dataSource={storage.data.tables}
              columns={[
                { title: '日志 / 数据表', dataIndex: 'relname', render: value => logNames[value] || value },
                { title: '估算条数', dataIndex: 'estimated_rows', render: value => number.format(value ?? 0) },
                { title: '磁盘占用（含索引）', dataIndex: 'bytes', render: value => `${number.format(Math.round(value / 1024))} KB` },
                { title: '保留方式', render: (_, row) => retentionTag(row.relname) },
              ]}
              scroll={{ x: 'max-content' }}
            />
            <Typography.Text type="secondary" style={{ display: 'block', marginTop: 8 }}>
              未配置归档时，扫描诊断同时限制每台设备最多保留 {number.format(storage.data.scanner_max_per_device)} 条。
            </Typography.Text>
          </>
        )}
      </Card>

      {!!storage.data?.receipts?.length && (
        <Card title="近期日志归档记录" size="small">
          <Table<ArchiveReceipt>
            size="small"
            rowKey="id"
            pagination={false}
            dataSource={storage.data.receipts}
            scroll={{ x: 'max-content' }}
            columns={[
              { title: '归档批次', dataIndex: 'name' },
              {
                title: '状态',
                dataIndex: 'status',
                render: (status, row) =>
                  status === 'archived'
                    ? <Tag color="green">已归档并校验</Tag>
                    : <Tag color="error">失败{row.error ? `（${row.error}）` : ''}</Tag>,
              },
              {
                title: '压缩大小',
                dataIndex: 'bytes',
                render: value => (typeof value === 'number' ? `${number.format(Math.max(1, Math.round(value / 1024)))} KB` : '—'),
              },
              {
                title: 'SHA-256',
                dataIndex: 'sha256',
                render: value => (value ? <code>{String(value).slice(0, 16)}</code> : '—'),
              },
              {
                title: '处理时间（BJT）',
                dataIndex: 'at',
                render: value => (value ? bjtDateTime(Number(value) * 1000) : '—'),
              },
            ]}
          />
        </Card>
      )}
    </Space>
  )
}
