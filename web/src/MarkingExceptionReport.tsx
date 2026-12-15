import { useEffect, useState } from 'react'
import { Input, Modal, Radio, Space } from 'antd'
import { send } from './api'
import { ErrorNotice } from './EntityTable'
import { reviewExceptionOptions, type ReviewExceptionCategory } from './reviewExceptionCategories'

export function MarkingExceptionReport({
  taskId,
  defaultCategory,
  quickSubmit = false,
  onClose,
  onReported,
  beforeReport,
  afterClose,
}: {
  taskId: string
  defaultCategory?: ReviewExceptionCategory
  quickSubmit?: boolean
  onClose: () => void
  beforeReport: () => Promise<void>
  onReported: (taskId: string) => void
  afterClose?: () => void
}) {
  const [category, setCategory] = useState<ReviewExceptionCategory | undefined>(defaultCategory)
  const [reason, setReason] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (taskId) {
      setCategory(defaultCategory ?? (quickSubmit ? reviewExceptionOptions[0]?.value : undefined))
    }
  }, [taskId, defaultCategory, quickSubmit])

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
    okButtonProps={{ disabled: !category, autoFocus: quickSubmit }} cancelButtonProps={{ disabled: saving }}
    onCancel={onClose} onOk={() => void report()}
    afterClose={() => { setCategory(undefined); setReason(''); setError(''); afterClose?.() }}>
    <div
      onKeyDown={event => {
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && category && !saving) {
          event.preventDefault()
          void report()
        }
      }}
    >
      <Space direction="vertical" size={14} style={{ width: '100%' }}>
        <ErrorNotice error={error} />
        <Radio.Group aria-label="异常类别" options={reviewExceptionOptions} value={category}
          disabled={saving} onChange={event => setCategory(event.target.value)} />
        <Input.TextArea aria-label="异常说明" placeholder="异常说明（选填，按 Enter 确认提交，Shift+Enter 换行）" value={reason}
          maxLength={500} rows={3} disabled={saving} onChange={event => setReason(event.target.value)} />
      </Space>
    </div>
  </Modal>
}
