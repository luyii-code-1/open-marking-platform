import { useEffect, useState } from 'react'
import { App, Dropdown, Form, Input, Modal, Space, Tag } from 'antd'
import { ListActionButton } from './ListActions'
import { gradeColor } from './SchoolTags'
import { MultiTagPicker, TagPicker } from './TagPicker'
import { announceChanges, send, type Row } from './api'
import { groupGradeIds } from './examNavigation'
import { loadPage } from './loadPage'

export const StatisticsResults = loadPage(() => import('./StatisticsWorkspace').then(module => ({ default: module.StatisticsResults })))
export const StatisticsOverviewPanel = loadPage(() => import('./StatisticsWorkspace').then(module => ({ default: module.StatisticsOverviewPanel })))

export function ExamStatusTag({ row }: { row: Row }) {
  const status = row.exam_status || 'in_progress'
  const manual = row.exam_status_mode && row.exam_status_mode !== 'auto'
  const label = status === 'completed' ? '已完成' : status === 'pending_review' ? '等待审查' : '进行中'
  const color = status === 'completed' ? 'default' : status === 'pending_review' ? 'warning' : 'processing'
  return (
    <Space size={4}>
      <Tag color={color} style={{ marginInlineEnd: 0 }}>
        {label}
      </Tag>
      {manual && <Tag style={{ marginInlineEnd: 0 }}>手动</Tag>}
    </Space>
  )
}

export function ExamStatusMenu({ row, refresh }: { row: Row; refresh: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const { message } = App.useApp()
  const mode = row.exam_status_mode || 'auto'
  const autoText = row.auto_exam_status === 'pending_review' ? '等待审查' : '进行中'

  async function update(nextMode: 'auto' | 'in_progress' | 'pending_review' | 'completed') {
    if (busy || nextMode === mode) return
    setBusy(true)
    try {
      await send(`/projects/${row.id}/exam-status`, { mode: nextMode }, 'PUT')
      announceChanges(['projects', 'exam-catalog', 'review-projects'])
      await refresh()
      message.success(
        nextMode === 'auto'
          ? '已恢复自动判断考试状态'
          : nextMode === 'completed'
            ? '已手动结束并标记为已完成'
            : nextMode === 'pending_review'
              ? '已设为等待审查'
              : '已设为进行中',
      )
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dropdown
      menu={{
        selectedKeys: [mode],
        items: [
          { key: 'auto', label: `自动判断（当前自动：${autoText}）`, onClick: () => void update('auto') },
          { key: 'in_progress', label: '手动设为进行中', onClick: () => void update('in_progress') },
          { key: 'pending_review', label: '手动设为等待审查', onClick: () => void update('pending_review') },
          { key: 'completed', label: '手动结束（标记为已完成）', onClick: () => void update('completed') },
        ],
      }}
    >
      <ListActionButton loading={busy}>
        考试状态
      </ListActionButton>
    </Dropdown>
  )
}

export function RenameModal({
  target,
  onClose,
  refresh,
}: {
  target: { kind: string; row: Row } | null
  onClose: () => void
  refresh: () => Promise<void>
}) {
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const { message } = App.useApp()

  useEffect(() => {
    if (target) setName(String(target.row.name || ''))
  }, [target])

  return (
    <Modal
      title="编辑名称"
      open={!!target}
      onCancel={() => !busy && onClose()}
      confirmLoading={busy}
      okButtonProps={{ disabled: !name.trim() }}
      onOk={async () => {
        if (!target) return
        setBusy(true)
        try {
          await send(`/${target.kind}/${target.row.id}/name`, { name }, 'PUT')
          onClose()
          await refresh()
        } catch (e) {
          message.error((e as Error).message)
        } finally {
          setBusy(false)
        }
      }}
    >
      <Input value={name} onChange={e => setName(e.target.value)} maxLength={100} />
    </Modal>
  )
}

export function Rename({ kind, row, refresh }: { kind: string; row: Row; refresh: () => Promise<void> }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <ListActionButton onClick={() => setOpen(true)}>
        编辑
      </ListActionButton>
      <RenameModal target={open ? { kind, row } : null} onClose={() => setOpen(false)} refresh={refresh} />
    </>
  )
}

export function StatisticsGradeField({ grades, initialValue, retained = [] }: {
  grades: Row[]; initialValue?: string[]; retained?: string[]
}) {
  return (
    <Form.Item name="grade_ids" label="适用年级" initialValue={initialValue}
      rules={[{ type: 'array', required: true, min: 1, message: '请至少选择一个年级' }]}>
      <MultiTagPicker aria-label="适用年级" options={grades.filter(g => !g.archived || retained.includes(g.id))
        .map(g => ({ label: g.name, value: g.id, color: gradeColor(g.name) }))}
        emptyText={<a href="#/people/grades">请先创建年级</a>} />
    </Form.Item>
  )
}

export function CardGradeModal({
  group,
  grades,
  onClose,
  onSaved,
  statistics = false,
}: {
  group: Row | null
  grades: Row[]
  onClose: () => void
  onSaved: (updated?: Row) => Promise<void>
  statistics?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [form] = Form.useForm()
  const { message } = App.useApp()

  useEffect(() => {
    if (group) {
      form.setFieldsValue(statistics ? { grade_ids: groupGradeIds(group) } : { grade_id: group.grade_id })
    }
  }, [group, statistics, form])

  async function save(body: { grade_id?: string; grade_ids?: string[] }) {
    if (!group) return
    setBusy(true)
    try {
      const updated = await send<Row>(`/groups/${group.id}/grade`, body, 'PUT')
      onClose()
      await onSaved(updated || { ...group, ...body })
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={group ? `设置年级 · ${group.name === 'Default' ? '默认题卡' : group.name}` : '设置年级'}
      open={!!group}
      onCancel={() => !busy && onClose()}
      onOk={() => form.submit()}
      confirmLoading={busy}
    >
      {group && (
        <Form form={form} layout="vertical" onFinish={save}>
          {statistics ? (
            <StatisticsGradeField grades={grades} retained={groupGradeIds(group)} />
          ) : (
            <Form.Item name="grade_id" label="全局年级" rules={[{ required: true, message: '请选择年级' }]}>
              <TagPicker
                options={grades
                  .filter(g => !g.archived || g.id === group.grade_id)
                  .map(g => ({ label: g.name, value: g.id, color: gradeColor(g.name) }))}
              />
            </Form.Item>
          )}
        </Form>
      )}
    </Modal>
  )
}

export function CardGrade({ group, grades, onSaved, statistics = false }: {
  group: Row; grades: Row[]; onSaved: (updated?: Row) => Promise<void>; statistics?: boolean
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <ListActionButton disabled={group.frozen} onClick={() => setOpen(true)}>
        {group.grade_id ? '调整年级' : '设置年级'}
      </ListActionButton>
      <CardGradeModal
        group={open ? group : null}
        grades={grades}
        statistics={statistics}
        onClose={() => setOpen(false)}
        onSaved={onSaved}
      />
    </>
  )
}
