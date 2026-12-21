import { useState } from 'react'
import { Alert, App, Card, Form, Input, Space, Switch, Tag, Typography } from 'antd'
import { send, useResource } from './api'
import { bjtDateTime } from './beijingTime'
import { Button } from './Button'
import { ErrorNotice } from './ErrorNotice'
import { applyMaintenanceState, type MaintenanceState } from './maintenanceMode'
import { useUnsavedChanges } from './useNavigation'

const { Paragraph, Text } = Typography
const path = '/system/maintenance'

export default function MaintenanceSettings() {
  const resource = useResource<MaintenanceState | null>(path, null, { live: false })
  const { message } = App.useApp()
  const [draftEnabled, setDraftEnabled] = useState<boolean | null>(null)
  const [draftMessage, setDraftMessage] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')

  const data = resource.data
  const envLocked = Boolean(data?.env_locked)
  const currentDbEnabled = Boolean(data?.db_enabled ?? data?.enabled)
  const currentMessage = data?.message ?? ''
  const enabled = draftEnabled ?? currentDbEnabled
  const notice = draftMessage ?? currentMessage
  const dirty = Boolean(data) && !envLocked && (enabled !== currentDbEnabled || notice.trim() !== currentMessage)
  useUnsavedChanges(dirty)

  async function save() {
    if (!dirty || saving || resource.loading || resource.error || envLocked) return
    setSaving(true)
    setSaveError('')
    try {
      const saved = await send<MaintenanceState>(
        path,
        { enabled, message: notice.trim() },
        'PUT',
      )
      applyMaintenanceState(saved)
      resource.setData(saved)
      setDraftEnabled(null)
      setDraftMessage(null)
      message.success(saved.enabled ? '已开启维护模式，全站进入只读状态' : '已关闭维护模式，恢复正常写入')
    } catch (error) {
      setSaveError((error as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card
      title="维护模式"
      extra={
        data ? (
          <Tag color={data.enabled ? 'warning' : 'default'}>
            {data.enabled ? '已开启（只读）' : '未开启'}
          </Tag>
        ) : null
      }
      loading={resource.loading}
    >
      <ErrorNotice error={resource.error || saveError} retry={resource.error ? resource.reload : undefined} />
      {data && !resource.error && (
        <Space direction="vertical" size={16} style={{ width: '100%', maxWidth: 640 }}>
          {envLocked && (
            <Alert
              type="warning"
              showIcon
              message="维护模式已由环境变量强制启用"
              description="当前服务端设置了 OMP_MAINTENANCE_MODE，全站保持只读状态，需在服务器部署配置中移除该环境变量后方可关闭。"
            />
          )}
          {!envLocked && data.enabled && (
            <Alert
              type="warning"
              showIcon
              message="当前全站处于只读维护状态"
              description="除登录/退出、只读查询、导出下载、手动/定时备份及本页开关外，包括系统管理员在内的所有数据写入操作均已拦截。"
            />
          )}
          <Form layout="vertical" onFinish={save}>
            <Form.Item
              label="启用维护模式（全部数据只读）"
              extra="开启后页面顶部将显示黄色维护提示线，所有业务、配置、账号、扫描入库、阅卷评分、删除与日志自动清理均暂停。"
            >
              <Switch
                checked={envLocked ? true : enabled}
                disabled={saving || envLocked}
                checkedChildren="已开启"
                unCheckedChildren="已关闭"
                onChange={checked => {
                  setDraftEnabled(checked)
                  setSaveError('')
                }}
              />
            </Form.Item>
            <Form.Item
              label="维护提示文案（可选）"
              htmlFor="maintenance-message"
              extra="显示在页面顶部黄色维护提示线及只读拦截提示中，最多 200 字。"
            >
              <Input.TextArea
                id="maintenance-message"
                rows={3}
                maxLength={200}
                showCount
                allowClear
                disabled={saving || envLocked}
                value={notice}
                placeholder="例如：本阶段考试运营结束，系统正在复盘优化，暂不支持修改数据。"
                onChange={event => {
                  setDraftMessage(event.target.value)
                  setSaveError('')
                }}
              />
            </Form.Item>
            {data.updated_at ? (
              <Paragraph type="secondary" style={{ marginBottom: 16 }}>
                最近更新：{bjtDateTime(data.updated_at)}
                {data.updated_by_name ? `（${data.updated_by_name}）` : ''}
              </Paragraph>
            ) : null}
            <Space>
              <Button type="primary" htmlType="submit" loading={saving} disabled={!dirty}>
                保存设置
              </Button>
              {dirty && (
                <Button
                  disabled={saving}
                  onClick={() => {
                    setDraftEnabled(null)
                    setDraftMessage(null)
                    setSaveError('')
                  }}
                >
                  重置
                </Button>
              )}
            </Space>
          </Form>
          <div style={{ borderTop: '1px solid var(--border-subtle, #e3e7ed)', paddingTop: 12 }}>
            <Text strong>只读范围说明</Text>
            <ul style={{ margin: '8px 0 0', paddingLeft: 20, color: 'var(--text-secondary, #595959)' }}>
              <li>所有角色（含系统管理员）均可正常登录、退出，并只读查看成绩、原卷、统计和日志。</li>
              <li>报表导出、归档/安装包下载、手动创建备份及每日定时备份保持可用。</li>
              <li>所有数据修改、评分提交、扫描上传/入库、配置变更、删除及日志自动清理一律拦截或暂停。</li>
            </ul>
          </div>
        </Space>
      )}
    </Card>
  )
}
