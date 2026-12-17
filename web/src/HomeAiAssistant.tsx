import { bjtTime } from './beijingTime'
import { useEffect, useRef, useState } from 'react'
import { Badge, Card, Input, List, Modal, Space, Tag, Typography, App } from 'antd'
import { CopyOutlined, DownOutlined, RobotOutlined, UpOutlined } from '@ant-design/icons'
import { announceChanges, currentToken, send, request, useResource } from './api'
import { Button } from './Button'
import { ErrorNotice } from './ErrorNotice'
import { copyPreparedAiPrompt } from './aiPromptClipboard'
import { buildHomeAiPrompt, type HomeAiPortal, type HomeAiProposal, type HomeAiSession } from './homeAiPrompt'
import { loadSiteOrigin } from './siteOrigin'

const maxTaskLength = 4000
const newAuthorizationWatchMs = 15 * 60_000

export function HomeAiAssistant({ portal, defaultExpanded = false }: { portal: HomeAiPortal; defaultExpanded?: boolean }) {
  const { message } = App.useApp()
  const current = useResource<HomeAiSession | null>(`/assistant-sessions/current?portal=${portal}`, null, { live: false })
  const [task, setTask] = useState('')
  const [manualPrompt, setManualPrompt] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [deciding, setDeciding] = useState('')
  const [watchUntil, setWatchUntil] = useState(0)
  const [expanded, setExpanded] = useState(defaultExpanded)
  const mounted = useRef(false)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const sessionId = current.data?.id
  const reload = current.reload
  useEffect(() => {
    let refreshing = false
    const refresh = () => {
      if (document.visibilityState !== 'visible' || refreshing) return
      refreshing = true
      void reload().finally(() => { refreshing = false })
    }
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('focus', refresh)
    const timer = sessionId || watchUntil ? window.setInterval(() => {
      if (sessionId || Date.now() < watchUntil) refresh()
      else window.clearInterval(timer)
    }, 4500) : undefined
    return () => {
      if (timer !== undefined) window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [reload, sessionId, watchUntil])

  const proposals = [...(current.data?.proposals || [])].sort((left, right) => {
    const priority = Number(right.status === 'pending_approval') - Number(left.status === 'pending_approval')
    return priority || right.created_at - left.created_at
  })
  const pendingCount = proposals.filter(p => p.status === 'pending_approval').length
  const hasActiveSession = !!current.data || pendingCount > 0 || !!error || !!current.error
  const isOpen = expanded || hasActiveSession

  async function copyPrompt() {
    if (!task.trim() || busy || deciding) return
    setBusy(true)
    setError('')
    setManualPrompt('')
    const login = currentToken()
    const active = () => mounted.current && login === currentToken()
    try {
      const result = await copyPreparedAiPrompt(loadSiteOrigin().then(origin =>
        active() ? buildHomeAiPrompt(origin, portal, task) : null,
      ))
      if (!result || !active()) return
      setWatchUntil(Date.now() + newAuthorizationWatchMs)
      if (result.copied) message.success('已复制提示词，请粘贴到 AI 工具')
      else setManualPrompt(result.text)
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

  async function revoke() {
    if (!current.data || busy || deciding) return
    setBusy(true)
    setError('')
    try {
      await request(`/assistant-sessions/${current.data.id}`, { method: 'DELETE' })
      setManualPrompt('')
      await current.reload()
      message.success('AI 助手授权已撤销')
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const headerTitle = (
    <Space size={8}>
      <span className="home-ai-icon"><RobotOutlined /></span>
      <span>AI 操作助手</span>
      {pendingCount > 0 && <Badge count={pendingCount} size="small" />}
      {current.data && pendingCount === 0 && <Tag color="processing" style={{ marginInlineEnd: 0 }}>已授权</Tag>}
    </Space>
  )

  return (
    <Card
      size="small"
      className={`home-ai-card${isOpen ? ' is-open' : ' is-collapsed'}`}
      title={headerTitle}
      extra={
        !hasActiveSession ? (
          <Button size="small" type="text" icon={isOpen ? <UpOutlined /> : <DownOutlined />} onClick={() => setExpanded(v => !v)}>
            {isOpen ? '收起' : '展开使用'}
          </Button>
        ) : undefined
      }
    >
      {!isOpen ? (
        <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
          通过一次性授权提示词，让外部 AI 工具协助查询考试进度、待评任务或发起配置操作。
        </Typography.Text>
      ) : (
        <Space direction="vertical" size="small" style={{ width: '100%' }}>
          <Typography.Text id="home-ai-help" type="secondary" style={{ fontSize: 12.5 }}>
            将提示词粘贴到支持 HTTP 请求的 AI 工具；授权确认后，涉及修改的操作会在这里等你确认。
          </Typography.Text>
          <Input.TextArea
            aria-label="AI 操作需求"
            aria-describedby="home-ai-help"
            maxLength={maxTaskLength}
            placeholder={portal === 'management' ? '例如：查看本次期中考试的扫描进度' : '例如：查一下我还有哪些题目待评阅'}
            autoSize={{ minRows: 2, maxRows: 5 }}
            value={task}
            disabled={busy}
            onChange={event => setTask(event.target.value)}
          />
          <ErrorNotice error={error || current.error} retry={current.error ? current.reload : undefined} />
          <Space wrap size={[10, 6]}>
            <Button type="primary" size="small" icon={<CopyOutlined />} loading={busy} disabled={!task.trim() || !!deciding} onClick={() => void copyPrompt()}>
              复制提示词
            </Button>
            {current.data && (
              <>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  授权有效至 {bjtTime(current.data.expires_at * 1000, { hour: '2-digit', minute: '2-digit' }, 'milliseconds')}
                </Typography.Text>
                <Button size="small" type="link" disabled={busy || !!deciding} onClick={() => void revoke()}>
                  撤销授权
                </Button>
              </>
            )}
          </Space>
          {!!proposals.length && (
            <List
              size="small"
              dataSource={proposals}
              renderItem={proposal => (
                <List.Item
                  actions={
                    proposal.status === 'pending_approval'
                      ? [
                          <Button key="approve" type="primary" size="small" loading={deciding === proposal.id} disabled={busy || !!deciding} onClick={() => void decide(proposal, 'approve')}>
                            确认执行
                          </Button>,
                          <Button key="reject" type="text" size="small" disabled={busy || !!deciding} onClick={() => void decide(proposal, 'reject')}>
                            拒绝
                          </Button>,
                        ]
                      : undefined
                  }
                >
                  <Space wrap>
                    <Tag color={proposal.status === 'approved' ? 'green' : proposal.status === 'pending_approval' ? 'orange' : 'default'}>
                      {proposal.status === 'approved' ? '已完成' : proposal.status === 'pending_approval' ? '待确认' : '已拒绝'}
                    </Tag>
                    {proposal.url?.startsWith('#/') ? <a href={proposal.url}>{proposal.summary}</a> : <span>{proposal.summary}</span>}
                  </Space>
                </List.Item>
              )}
            />
          )}
        </Space>
      )}
      <Modal title="复制 AI 提示词" open={!!manualPrompt} width={620} footer={null} onCancel={() => setManualPrompt('')}>
        <Typography.Paragraph>请选择全部文字并复制到 AI 工具。</Typography.Paragraph>
        <Input.TextArea aria-label="AI 提示词" readOnly rows={12} value={manualPrompt} onFocus={event => event.target.select()} />
      </Modal>
    </Card>
  )
}
