import { useEffect, useRef, useState } from 'react'
import { App, Card, Input, List, Modal, Space, Tag, Typography } from 'antd'
import { CopyOutlined } from '@ant-design/icons'
import { announceChanges, currentToken, send, request, useResource } from './api'
import { Button } from './Button'
import { ErrorNotice } from './ErrorNotice'
import { buildHomeAiPrompt, type HomeAiCredential, type HomeAiPortal, type HomeAiProposal, type HomeAiSession } from './homeAiPrompt'

const maxTaskLength = 4000

async function writePrompt(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

export function HomeAiAssistant({ portal }: { portal: HomeAiPortal }) {
  const { message } = App.useApp()
  const current = useResource<HomeAiSession | null>(`/assistant-sessions/current?portal=${portal}`, null, { live: false })
  const [task, setTask] = useState('')
  const [manualPrompt, setManualPrompt] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [deciding, setDeciding] = useState('')
  const mounted = useRef(false)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const sessionId = current.data?.id
  const reload = current.reload
  useEffect(() => {
    if (!sessionId) return
    const refresh = () => { if (document.visibilityState === 'visible') void reload() }
    const timer = window.setInterval(refresh, 4500)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [reload, sessionId])

  async function copyPrompt() {
    if (!task.trim() || busy || deciding) return
    setBusy(true)
    setError('')
    setManualPrompt('')
    const login = currentToken()
    const active = () => mounted.current && !!login && login === currentToken()
    const prepared = send<HomeAiCredential>('/assistant-sessions', { portal }).then(session => {
      if (!active()) throw new DOMException('会话已切换', 'AbortError')
      return buildHomeAiPrompt(window.location.origin, session, task)
    })
    let direct: Promise<boolean> | undefined
    try {
      if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
        const data = prepared.then(prompt => new Blob([prompt], { type: 'text/plain' }))
        void data.catch(() => {})
        direct = navigator.clipboard.write([new ClipboardItem({
          'text/plain': data,
        })]).then(() => true, () => false)
      }
    } catch {
      // Older browsers handle the plain-text clipboard or the manual dialog.
    }
    try {
      const prompt = await prepared
      let copied = await direct
      if (!active()) return
      if (!copied) copied = await writePrompt(prompt)
      if (!active()) return
      if (copied) message.success('已复制提示词')
      else setManualPrompt(prompt)
      void current.reload()
    } catch (failure) {
      if (active()) setError((failure as Error).message)
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  async function decide(proposal: HomeAiProposal, decision: 'approve' | 'reject') {
    if (!sessionId || deciding || busy) return
    setDeciding(proposal.id)
    setError('')
    try {
      await send(`/assistant-sessions/${sessionId}/proposals/${proposal.id}`, { decision })
      if (decision === 'approve') {
        announceChanges(proposal.action === 'report_exception' ? ['exceptions', 'dashboard'] : ['projects', 'subjects', 'subject-tags', 'dashboard'])
      }
      await current.reload()
      message.success(decision === 'approve' ? '操作已完成' : '已拒绝操作')
    } catch (failure) {
      setError((failure as Error).message)
      void current.reload()
    } finally {
      setDeciding('')
    }
  }

  const proposals = [...(current.data?.proposals || [])].sort((left, right) => {
    const priority = Number(right.status === 'pending_approval') - Number(left.status === 'pending_approval')
    return priority || right.created_at - left.created_at
  })

  async function revoke() {
    if (!current.data || busy || deciding) return
    setBusy(true)
    setError('')
    try {
      await request(`/assistant-sessions/${current.data.id}`, { method: 'DELETE' })
      setManualPrompt('')
      await current.reload()
      message.success('临时凭据已停用')
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return <Card size="small" title="AI 操作助手">
    <Space direction="vertical" size="small" style={{ width: '100%' }}>
      <Typography.Text id="home-ai-help" type="secondary">输入需求，把带临时凭据的提示词粘贴到支持 HTTP 请求的 AI 工具。涉及修改时，在这里确认。</Typography.Text>
      <Input.TextArea aria-label="AI 操作需求" aria-describedby="home-ai-help" maxLength={maxTaskLength}
        placeholder={portal === 'management' ? '例如：查看本次期中考试的扫描进度' : '例如：查一下我还有哪些题目待评阅'}
        autoSize={{ minRows: 2, maxRows: 6 }} value={task} disabled={busy} onChange={event => setTask(event.target.value)} />
      <ErrorNotice error={error || current.error} retry={current.error ? current.reload : undefined} />
      <Space wrap size={[10, 6]}>
        <Button type="primary" icon={<CopyOutlined />} loading={busy} disabled={!task.trim() || !!deciding} onClick={() => void copyPrompt()}>复制提示词</Button>
        {current.data && <>
          <Typography.Text type="secondary">临时凭据有效至 {new Date(current.data.expires_at * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</Typography.Text>
          <Button size="small" type="link" disabled={busy || !!deciding} onClick={() => void revoke()}>停用凭据</Button>
        </>}
      </Space>
      {!!proposals.length && <List size="small" dataSource={proposals} renderItem={proposal => <List.Item actions={proposal.status === 'pending_approval' ? [
        <Button key="approve" type="primary" size="small" loading={deciding === proposal.id} disabled={busy || !!deciding} onClick={() => void decide(proposal, 'approve')}>确认执行</Button>,
        <Button key="reject" type="text" size="small" disabled={busy || !!deciding} onClick={() => void decide(proposal, 'reject')}>拒绝</Button>,
      ] : undefined}>
        <Space wrap>
          <Tag color={proposal.status === 'approved' ? 'green' : proposal.status === 'pending_approval' ? 'orange' : 'default'}>
            {proposal.status === 'approved' ? '已完成' : proposal.status === 'pending_approval' ? '待确认' : '已拒绝'}
          </Tag>
          {proposal.url?.startsWith('#/') ? <a href={proposal.url}>{proposal.summary}</a> : <span>{proposal.summary}</span>}
        </Space>
      </List.Item>} />}
    </Space>
    <Modal title="复制 AI 提示词" open={!!manualPrompt} width={620} footer={null} onCancel={() => setManualPrompt('')}>
      <Typography.Paragraph>请选择全部文字并复制到 AI 工具。</Typography.Paragraph>
      <Input.TextArea aria-label="AI 提示词" readOnly rows={12} value={manualPrompt} onFocus={event => event.target.select()} />
    </Modal>
  </Card>
}
