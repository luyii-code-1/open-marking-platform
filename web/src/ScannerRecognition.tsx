import { useState } from 'react'
import { Alert, App, Card, Form, Input, Modal, Select, Space, Tag, Typography } from 'antd'
import { EditOutlined } from '@ant-design/icons'
import { Button } from './Button'
import { faceQuestions, type DeskFace, type ScanQuestion } from './scannerWorkflow'

type Snapshot = { candidate_number: string | null; absent_mark: boolean | null; selections: Record<string, string[]> }
function snapshot(face: DeskFace): Snapshot {
  return {candidate_number: face.candidate || null, absent_mark: face.absent ?? null, selections: face.selections ?? {}}
}
type Props = {
  face: DeskFace; questions: ScanQuestion[]; anonymous: boolean; attendance: boolean; online: boolean; locked: boolean
  groupId: string; scopeKey: string; action: (name: string, args: Record<string, unknown>) => Promise<unknown>
}

export function ScannerRecognition({ face, questions, anonymous, attendance, online, locked, groupId, scopeKey, action }: Props) {
  const rows = faceQuestions(face, questions)
  const front = face.side === 'front'
  const [before, setBefore] = useState<Snapshot>()
  const [draft, setDraft] = useState<Snapshot>()
  const [reason, setReason] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [saving, setSaving] = useState(false)
  const { message } = App.useApp()
  const close = () => { setBefore(undefined); setDraft(undefined); setPassword(''); setReason('') }
  async function save() {
    if (!draft || !before) return
    const selections: Record<string,string[]> = {}
    for (const q of rows) {
      const choices = draft.selections[q.id] ?? []
      if ((before.selections[q.id] ?? []).join() !== choices.join() || face.pending_marks?.questions.includes(q.id)) selections[q.id] = choices
    }
    const changes: Record<string,unknown> = {}
    if (Object.keys(selections).length) changes.selections = selections
    if (!anonymous && front && draft.candidate_number !== before.candidate_number) changes.candidate_number = draft.candidate_number
    if (attendance && front && (draft.absent_mark !== before.absent_mark || face.pending_marks?.absent)) changes.absent_mark = draft.absent_mark
    if (!Object.keys(changes).length) { message.info('请先选择需要更正的字段'); return }
    setSaving(true)
    try {
      const result = await action('reviewRecognition', {batch_id:face.batch_id, page_id:face.id, group_id:groupId, scope_key:scopeKey,
        cloud:!!face.synced, before, changes, reason:reason.trim(), username:username.trim(), password})
      if (result && typeof result === 'object' && 'saved' in result && result.saved) { close(); message.success('识读更正已保存') }
    } finally { setSaving(false); setPassword('') }
  }
  return <Card size="small" title="识别结果" extra={face.review_editable && <Button size="small" icon={<EditOutlined />} disabled={!online || locked}
    onClick={() => { const initial = snapshot(face); setBefore(initial); setDraft(initial) }}>管理员核对</Button>}>
    <Space direction="vertical" size={8}>
      {front && !anonymous && <span>准考证号　{face.candidate || '未识读'} {face.student_name}</span>}
      {front && attendance && <span>缺考标记　{face.absent == null ? '待核对' : face.absent ? '缺考' : '未标缺考'}</span>}
      {face.selections == null && rows.length > 0 ? <Typography.Text type="secondary">{typeof face.review_editable === 'boolean' ? '等待识读结果' : '更新本机扫描组件后可查看逐题结果'}</Typography.Text> :
        <div className="scan-choice-results">{rows.map(q => {
          const v = face.selections?.[q.id]
          const over = q.type === 'single' && (v?.length ?? 0) > 1
          return <Tag key={q.id} color={over ? 'warning' : undefined}>{q.number}　{v == null ? '未识读' : v.join('') || '空白'}{over && ' · 多涂'}</Tag>
        })}</div>}
      {(face.linked_submission_id || face.batch_status === 'paired') && <Typography.Text type="secondary">已入库，可在管理后台发起成绩复核。</Typography.Text>}
    </Space>
    <Modal title={'核对' + (front ? '正面' : '背面') + '识读结果'} open={!!draft} onCancel={() => { if (!saving) close() }}
      onOk={() => void save()} okText="验证并保存" confirmLoading={saving} maskClosable={false}
      okButtonProps={{disabled:locked || !online || !face.review_editable || !reason.trim() || !username.trim() || !password}}>
      {draft && <Form layout="vertical" disabled={saving}>
        {front && !anonymous && <Form.Item label="准考证号"><Input aria-label="更正准考证号" inputMode="numeric" value={draft.candidate_number ?? ''}
          onChange={e => setDraft({...draft,candidate_number:e.target.value.trim()})}/></Form.Item>}
        {front && attendance && <Form.Item label="缺考标记"><Select aria-label="更正缺考标记" value={draft.absent_mark ?? undefined}
          options={[{value:false,label:'未标缺考'},{value:true,label:'缺考'}]} onChange={v => setDraft({...draft,absent_mark:v})}/></Form.Item>}
        <div className="scan-choice-editor">{rows.map(q => {
          const multiple = q.type !== 'single'
          const selected = draft.selections[q.id] ?? []
          const labels = Array.from({length:q.options ?? 4}, (_,i) => String.fromCharCode(65+i))
          return <Form.Item key={q.id} label={'第 ' + q.number + ' 题'}><Select allowClear aria-label={'第 ' + q.number + ' 题选项'}
            mode={multiple ? 'multiple' : undefined} value={multiple ? selected : selected.length ? selected.join('') : undefined}
            placeholder="空白" options={labels.map(value => ({value,label:value}))}
            onChange={(value:string | string[] | undefined) => setDraft({...draft,selections:{...draft.selections,
              [q.id]:Array.isArray(value) ? [...value].sort() : value ? [value] : []}})}/></Form.Item>
        })}</div>
        <Form.Item label="更正原因" required><Input maxLength={500} value={reason} onChange={e => setReason(e.target.value)}/></Form.Item>
        <Form.Item label="系统管理员账号" required><Input autoComplete="username" value={username} onChange={e => setUsername(e.target.value)}/></Form.Item>
        <Form.Item label="密码" required><Input.Password autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)}/></Form.Item>
        {!face.review_editable && <Alert type="warning" message="页面状态已更新，请关闭后查看最新记录。"/>}
      </Form>}
    </Modal>
  </Card>
}
