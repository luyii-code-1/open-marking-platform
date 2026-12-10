import { useState } from 'react'
import { Input, Modal, Radio, Space } from 'antd'
import { send } from './api'
import { ErrorNotice } from './EntityTable'
import { reviewExceptionOptions, type ReviewExceptionCategory } from './reviewExceptionCategories'

export function MarkingExceptionReport({ taskId, onClose, onReported, beforeReport, afterClose }: {
  taskId: string
  onClose: () => void
  beforeReport: () => Promise<void>
  onReported: (taskId: string) => void
  afterClose?: () => void
}) {
  const [category, setCategory] = useState<ReviewExceptionCategory>()
  const [reason, setReason] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  async function report() {
    if (!taskId || !category || saving) return
    setSaving(true)
    setError('')
    try {
      await beforeReport()
      await send(`/tasks/${taskId}/report`, { kind: 'exception', category, reason: reason.trim() })
      onReported(taskId)
      onClose()
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return <Modal title="报告异常卷" open={!!taskId} width={420} okText="提交报告"
    confirmLoading={saving} maskClosable={!saving} closable={!saving} keyboard={!saving}
    okButtonProps={{ disabled: !category }} cancelButtonProps={{ disabled: saving }}
    onCancel={onClose} onOk={() => void report()}
    afterClose={() => { setCategory(undefined); setReason(''); setError(''); afterClose?.() }}>
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      <ErrorNotice error={error} />
      <Radio.Group aria-label="异常类别" options={reviewExceptionOptions} value={category}
        disabled={saving} onChange={event => setCategory(event.target.value)} />
      <Input.TextArea aria-label="异常说明" placeholder="异常说明（选填）" value={reason}
        maxLength={500} rows={3} disabled={saving} onChange={event => setReason(event.target.value)} />
    </Space>
  </Modal>
}
