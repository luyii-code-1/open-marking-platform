import { useEffect, useRef, useState } from 'react'
import { Alert, App, Input, Modal, Popconfirm, Space, Tag, Typography } from 'antd'
import { CopyOutlined, DownOutlined, ReloadOutlined } from '@ant-design/icons'
import { request, send, type Template } from './api'
import { Button } from './Button'
import { buildDraftEditAiSessionPrompt, type ExternalTemplateAiCredential, type ExternalTemplateAiSession, type useExternalTemplateAi } from './externalTemplateAi'

type Props = {
  path: string
  templateId: string
  ai: ReturnType<typeof useExternalTemplateAi>
  persistDraft: () => Promise<Template>
  disabled?: boolean
}

function activeEditSession(session?: ExternalTemplateAiSession | null) {
  return session?.mode === 'edit' && (session.status === 'ready' || session.status === 'applied')
    ? session : undefined
}

const valid = (credential?: { expires_at: number }) => !!credential && credential.expires_at > Date.now() / 1000

export function DraftAiActions({ path, templateId, ai, persistDraft, disabled }: Props) {
  const { message } = App.useApp()
  const [pending, setPending] = useState<'copy' | 'show' | 'revoke'>()
  const [open, setOpen] = useState(false)
  const [showPrompt, setShowPrompt] = useState(false)
  const [actionError, setActionError] = useState('')
  const selected = useRef<string | undefined>(templateId)
  const operation = useRef(false)

  useEffect(() => {
    selected.current = templateId
    return () => { selected.current = undefined }
  }, [templateId])

  const current = activeEditSession(ai.session)
  const accessValid = valid(current)
  const cached = valid(ai.credential) ? ai.credential : undefined
  const loaded = !ai.enabled || ai.session !== undefined
  const quickCopy = loaded && (!current || !!cached)

  function openPanel() {
    setOpen(true)
    setActionError('')
    if (ai.enabled) void ai.refresh().catch(() => {})
  }

  async function preparePrompt(action: 'copy' | 'show', replace = false) {
    if (operation.current || disabled) return
    operation.current = true
    setPending(action)
    setActionError('')
    try {
      const draft = await persistDraft()
      if (selected.current !== templateId || draft.id !== templateId) return

      let lease = !replace && valid(cached) ? cached : undefined
      if (!lease) {
        const latest = ai.enabled ? await ai.refresh() : null
        if (selected.current !== templateId) return
        if (latest === undefined) throw new Error('暂未取得会话状态，请重新检查')
        const target = activeEditSession(latest)
        if (target && !replace) {
          setOpen(true)
          return
        }
        if (target && (target.id !== current?.id || target.expires_at !== current.expires_at)) {
          throw new Error('会话刚刚发生更新，请核对后再试')
        }
        lease = await ai.update(() => target
          ? send<ExternalTemplateAiCredential>(path + '/' + target.id + '/credential')
          : send<ExternalTemplateAiCredential>(path + '/edit', { template_id: draft.id, base_version: draft.draft_version }))
      }

      if (selected.current !== templateId) return
      if (action === 'copy') {
        try {
          await navigator.clipboard.writeText(buildDraftEditAiSessionPrompt(window.location.origin, lease))
          if (selected.current === templateId) message.success('已复制 AI 修改提示词')
          return
        } catch { /* Show the prompt for manual copying. */ }
      }
      if (selected.current === templateId) {
        setOpen(true)
        setShowPrompt(true)
      }
    } catch (error) {
      if (selected.current === templateId) {
        setActionError((error as Error).message)
        setOpen(true)
      }
    } finally {
      operation.current = false
      setPending(undefined)
    }
  }

  async function checkForChanges() {
    setActionError('')
    try {
      if (await ai.refresh() !== undefined && selected.current === templateId) message.success('已检查草稿更新')
    } catch { /* The panel shows the request error. */ }
  }

  async function revoke() {
    if (!current || operation.current) return
    operation.current = true
    setPending('revoke')
    setActionError('')
    try {
      await ai.update(() => request<ExternalTemplateAiSession>(path + '/' + current.id, { method: 'DELETE' }))
      if (selected.current !== templateId) return
      setShowPrompt(false)
      message.success('AI 会话已结束')
    } catch (error) {
      if (selected.current === templateId) setActionError((error as Error).message)
    } finally {
      operation.current = false
      setPending(undefined)
    }
  }

  const status = current ? accessValid ? '会话有效' : '凭据已到期'
    : !loaded ? ai.error ? '状态待确认' : '正在读取会话' : '未开启会话'
  const validUntil = current && accessValid ? new Intl.DateTimeFormat('zh-CN', {
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(current.expires_at * 1000) : ''

  return <>
    <Space.Compact>
      {quickCopy
        ? <Button icon={<CopyOutlined />} loading={pending === 'copy'} disabled={disabled || pending === 'revoke'}
          onClick={() => void preparePrompt('copy')}>复制 AI 修改提示词</Button>
        : <Button onClick={openPanel}>{current && !accessValid ? 'AI 凭据已到期' : 'AI 协作'}</Button>}
      {quickCopy && <Button icon={<DownOutlined />} title="AI 会话" aria-label="AI 会话" onClick={openPanel} />}
    </Space.Compact>
    <Modal title="AI 协作" open={open} width={680} footer={null} onCancel={() => { setOpen(false); setShowPrompt(false) }}>
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <Space wrap>
          <Tag color={current ? accessValid ? 'success' : 'warning' : undefined}>{status}</Tag>
          {validUntil && <Typography.Text type="secondary">有效至 {validUntil}</Typography.Text>}
        </Space>
        {(actionError || ai.error) && <Alert type="warning" showIcon message={actionError || ai.error} />}
        <Typography.Text type="secondary">
          {current && accessValid && !cached
            ? '原 AI 对话可以继续修改。需要在新对话中使用时，可更新凭据并复制提示词。'
            : '把提示词发给外部 AI，说明要改的题号或区域。'}
        </Typography.Text>
        <Space wrap>
          {cached || !current ? <>
            <Button type="primary" icon={<CopyOutlined />} loading={pending === 'copy'}
              disabled={!loaded || disabled || !!pending && pending !== 'copy'} onClick={() => void preparePrompt('copy')}>复制提示词</Button>
            <Button loading={pending === 'show'} disabled={!loaded || disabled || !!pending && pending !== 'show'}
              onClick={() => void preparePrompt('show')}>查看提示词</Button>
          </> : accessValid
            ? <Popconfirm title="更新 AI 凭据？" description="已有 AI 对话需粘贴新的提示词才能继续修改。"
              okText="更新并复制" onConfirm={() => preparePrompt('copy', true)}>
              <Button type="primary" loading={pending === 'copy'} disabled={disabled || pending === 'revoke'}>更新凭据并复制</Button>
            </Popconfirm>
            : <Button type="primary" loading={pending === 'copy'} disabled={disabled || pending === 'revoke'}
              onClick={() => void preparePrompt('copy', true)}>续期并复制提示词</Button>}
          {ai.enabled && <Button icon={<ReloadOutlined />} loading={ai.refreshing && !pending} disabled={!!pending}
            onClick={() => void checkForChanges()}>检查草稿更新</Button>}
          {current && <Popconfirm title="结束 AI 会话？" description="对应的 AI 对话将停止修改此草稿。" onConfirm={revoke}>
            <Button loading={pending === 'revoke'} disabled={disabled || !!pending && pending !== 'revoke'}>结束会话</Button>
          </Popconfirm>}
        </Space>
        {showPrompt && cached && <Input.TextArea aria-label="AI 修改提示词" rows={9} readOnly
          value={buildDraftEditAiSessionPrompt(window.location.origin, cached)} onFocus={event => event.target.select()} />}
      </Space>
    </Modal>
  </>
}
