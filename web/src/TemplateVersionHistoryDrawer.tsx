import { useCallback, useEffect, useState } from 'react'
import { HistoryOutlined, PlusOutlined, RollbackOutlined } from '@ant-design/icons'
import { Alert, App, Drawer, Empty, Input, List, Popconfirm, Space, Spin, Tag, Typography } from 'antd'
import { request, send } from './api'
import { Button } from './Button'

const { Text } = Typography

export type TemplateSnapshotItem = {
  id: string
  version_code?: string
  scope: 'template' | 'teacher'
  target_id: string
  version_number: number
  label?: string
  trigger: string
  actor_name?: string
  created_at?: number
  name?: string
  paper?: string
  sides?: number
  question_count?: number
  total_points?: number
}

const TRIGGER_META: Record<string, { label: string; color: string }> = {
  manual: { label: '手动快照', color: 'blue' },
  export_pdf: { label: '导出 PDF', color: 'purple' },
  save: { label: '自动保存', color: 'default' },
  publish: { label: '审查发布', color: 'green' },
  submit: { label: '推送审核', color: 'cyan' },
  approve: { label: '审核通过', color: 'green' },
  adopt: { label: '采用到考试', color: 'geekblue' },
  restore_backup: { label: '恢复前备份', color: 'orange' },
}

function formatTime(ts?: number): string {
  if (!ts) return '—'
  const d = new Date(ts * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export function TemplateVersionHistoryDrawer({
  open,
  onClose,
  scope,
  identifier,
  canCreateSnapshot,
  canRestoreInPlace,
  canRestoreAsNewDraft = false,
  baseVersion,
  expectedVersion,
  expectedUpdatedAt,
  dirty = false,
  onRestored,
}: {
  open: boolean
  onClose: () => void
  scope: 'exam' | 'teacher'
  identifier?: string
  canCreateSnapshot: boolean
  canRestoreInPlace: boolean
  canRestoreAsNewDraft?: boolean
  baseVersion?: number
  expectedVersion?: number
  expectedUpdatedAt?: number
  dirty?: boolean
  onRestored: (result: any) => void | Promise<void>
}) {
  const { message } = App.useApp()
  const [items, setItems] = useState<TemplateSnapshotItem[]>([])
  const [loading, setLoading] = useState(false)
  const [creating, setCreating] = useState(false)
  const [restoringId, setRestoringId] = useState('')
  const [noteInput, setNoteInput] = useState('')
  const [error, setError] = useState('')

  const basePath = scope === 'teacher'
    ? `/teacher-templates/${identifier}/snapshots`
    : `/templates/${identifier}/snapshots`

  const loadSnapshots = useCallback(async () => {
    if (!identifier) return
    setLoading(true)
    setError('')
    try {
      const rows = await request<TemplateSnapshotItem[]>(basePath, { cache: 'no-store' })
      setItems(Array.isArray(rows) ? rows : [])
    } catch (e) {
      setError((e as Error).message || '加载版本历史失败')
    } finally {
      setLoading(false)
    }
  }, [identifier, basePath])

  useEffect(() => {
    if (open && identifier) {
      void loadSnapshots()
    }
  }, [open, identifier, loadSnapshots])

  async function handleCreate() {
    if (!identifier || creating) return
    setCreating(true)
    try {
      await send(basePath, { label: noteInput.trim() || '手动快照' })
      setNoteInput('')
      message.success('已保存当前版本快照')
      await loadSnapshots()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setCreating(false)
    }
  }

  async function handleRestore(snap: TemplateSnapshotItem) {
    if (!identifier || restoringId) return
    setRestoringId(snap.id)
    try {
      const payload =
        scope === 'teacher'
          ? {
              ...(expectedVersion !== undefined ? { expected_version: expectedVersion } : {}),
              ...(expectedUpdatedAt !== undefined ? { expected_updated_at: expectedUpdatedAt } : {}),
            }
          : {
              mode: canRestoreInPlace ? 'in_place' : 'as_new_draft',
              ...(canRestoreInPlace && baseVersion !== undefined ? { base_version: baseVersion } : {}),
            }
      const res = await send(`${basePath}/${snap.id}/restore`, payload)
      await onRestored(res)
      message.success(
        canRestoreInPlace
          ? `已恢复到 v${snap.version_number}（当前内容已自动备份）`
          : `已从 v${snap.version_number} 创建新草稿`,
      )
      await loadSnapshots()
      onClose()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setRestoringId('')
    }
  }

  const canRestore = canRestoreInPlace || (scope === 'exam' && canRestoreAsNewDraft)

  return (
    <Drawer
      title={
        <Space size={8}>
          <HistoryOutlined />
          <span>版本历史与回滚</span>
        </Space>
      }
      width={520}
      open={open}
      onClose={onClose}
      extra={
        <Button size="small" loading={loading} onClick={() => void loadSnapshots()}>
          刷新
        </Button>
      }
    >
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        {dirty && (
          <Alert
            type="warning"
            showIcon
            message="当前画布有尚未保存的改动，建议先保存草稿再记录快照或恢复历史版本。"
          />
        )}

        {canCreateSnapshot && (
          <div style={{ display: 'flex', gap: 8 }}>
            <Input
              maxLength={80}
              value={noteInput}
              disabled={creating || !identifier}
              placeholder="输入版本备注（选填），例如：调整第 2 题排版前"
              onChange={e => setNoteInput(e.target.value)}
              onPressEnter={() => void handleCreate()}
            />
            <Button
              type="primary"
              icon={<PlusOutlined />}
              loading={creating}
              disabled={!identifier || dirty}
              onClick={() => void handleCreate()}
            >
              保存快照
            </Button>
          </div>
        )}

        {error && <Alert type="error" showIcon message={error} />}

        <Spin spinning={loading}>
          {items.length === 0 ? (
            <Empty description="暂无已记录的版本快照，保存或推送后将自动生成" />
          ) : (
            <List
              size="small"
              dataSource={items}
              renderItem={snap => {
                const tMeta = TRIGGER_META[snap.trigger] || { label: snap.trigger || '版本', color: 'default' }
                return (
                  <List.Item
                    key={snap.id}
                    actions={
                      canRestore
                        ? [
                            <Popconfirm
                              key="restore"
                              title={
                                canRestoreInPlace
                                  ? `将当前题卡恢复到 v${snap.version_number}？`
                                  : `基于 v${snap.version_number} 创建新的可编辑草稿？`
                              }
                              description={
                                canRestoreInPlace
                                  ? '系统会在覆盖前自动为当前已保存内容创建备份快照。'
                                  : '不会影响当前已发布的正式版本，可作为新草稿继续调整。'
                              }
                              okText="确认恢复"
                              cancelText="取消"
                              disabled={dirty || (canRestoreInPlace && restoringId !== '' && restoringId !== snap.id)}
                              onConfirm={() => void handleRestore(snap)}
                            >
                              <Button
                                size="small"
                                icon={<RollbackOutlined />}
                                disabled={dirty}
                                loading={restoringId === snap.id}
                              >
                                {canRestoreInPlace ? '恢复此版' : '存为新草稿'}
                              </Button>
                            </Popconfirm>,
                          ]
                        : undefined
                    }
                  >
                    <List.Item.Meta
                      title={
                        <Space size={6} wrap>
                          <Tag color="geekblue" style={{ marginInlineEnd: 0 }}>
                            v{snap.version_number}
                          </Tag>
                          <Tag style={{ marginInlineEnd: 0, fontFamily: 'monospace' }}>
                            #{snap.version_code || snap.id.replace(/-/g, '').slice(0, 8).toUpperCase()}
                          </Tag>
                          <Tag color={tMeta.color} style={{ marginInlineEnd: 0 }}>
                            {tMeta.label}
                          </Tag>
                          {snap.label && snap.label !== tMeta.label && (
                            <Text strong style={{ fontSize: 13 }}>
                              {snap.label}
                            </Text>
                          )}
                        </Space>
                      }
                      description={
                        <Space direction="vertical" size={2} style={{ fontSize: 12 }}>
                          <Text type="secondary">
                            {snap.question_count ?? 0} 题 · {snap.total_points ?? 0} 分 · {snap.paper || 'A4'}{' '}
                            {snap.sides || 2} 面
                          </Text>
                          <Text type="secondary">
                            {snap.actor_name || '系统'} · {formatTime(snap.created_at)}
                          </Text>
                        </Space>
                      }
                    />
                  </List.Item>
                )
              }}
            />
          )}
        </Spin>
      </Space>
    </Drawer>
  )
}
