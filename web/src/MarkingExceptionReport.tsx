import { useState } from 'react'
import { App, Input, Modal } from 'antd'
import { send } from './api'
import { ErrorNotice } from './EntityTable'

export function MarkingExceptionReport({ taskId, onClose, afterClose }: {
  taskId: string
  onClose: () => void
  afterClose?: () => void
}) {
  const { message } = App.useApp()
  const [reason, setReason] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  async function report() {
    if (!taskId || saving) return
    setSaving(true)
    setError('')
    try {
      await send(`/tasks/${taskId}/report`, { kind: 'exception', reason: reason.trim() })
      message.success('异常卷已送交管理员核查')
      onClose()
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return <Modal title="报告异常卷" open={!!taskId} width={420} okText="提交核查"
    confirmLoading={saving} maskClosable={!saving} closable={!saving} keyboard={!saving}
    cancelButtonProps={{ disabled: saving }} onCancel={onClose} onOk={() => void report()}
    afterClose={() => { setReason(''); setError(''); afterClose?.() }}>
    <ErrorNotice error={error} />
    <p>将当前作答送交管理员核查。</p>
    <Input.TextArea aria-label="异常说明" placeholder="填写异常说明（选填）" value={reason}
      maxLength={500} rows={3} disabled={saving} onChange={event => setReason(event.target.value)} />
  </Modal>
}
