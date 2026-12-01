import { useEffect, useRef, useState } from 'react'
import { App, Input, Modal, Popconfirm, Space, Typography } from 'antd'
import { CopyOutlined } from '@ant-design/icons'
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

export function DraftAiActions({ path, templateId, ai, persistDraft, disabled }: Props) {
  const { message } = App.useApp()
  const [pending, setPending] = useState<'copy' | 'revoke'>()
  const [credential, setCredential] = useState<ExternalTemplateAiCredential>()
  const [prompt, setPrompt] = useState<{ sessionId: string; text: string }>()
  const selected = useRef<string | undefined>(templateId)
  useEffect(() => {
    selected.current = templateId
    return () => { selected.current = undefined }
  }, [templateId])

  const session = ai.session?.mode === 'edit' ? ai.session : undefined
  const current = session?.status === 'ready' || session?.status === 'applied' ? session : undefined
  const cached = current && credential?.id === current.id && credential.expires_at === current.expires_at
    && credential.expires_at > Date.now() / 1000 + 15 ? credential : undefined

  async function copyPrompt() {
    setPending('copy')
    try {
      const draft = await persistDraft()
      if (selected.current !== templateId || draft.id !== templateId) return
      const lease = cached && cached.expires_at > Date.now() / 1000 + 15 ? cached : await ai.update(() =>
        current
          ? send<ExternalTemplateAiCredential>(path + '/' + current.id + '/credential')
          : send<ExternalTemplateAiCredential>(path + '/edit', { template_id: draft.id, base_version: draft.draft_version }))
      if (selected.current !== templateId) return
      setCredential(lease)
      const text = buildDraftEditAiSessionPrompt(window.location.origin, lease)
      try {
        await navigator.clipboard.writeText(text)
        message.success('已复制 AI 修改提示词')
      } catch {
        setPrompt({ sessionId: lease.id, text })
      }
    } catch (error) {
      if (selected.current === templateId) message.error((error as Error).message)
    } finally {
      setPending(undefined)
    }
  }

  async function revoke() {
    if (!current) return
    setPending('revoke')
    try {
      await ai.update(() => request<ExternalTemplateAiSession>(path + '/' + current.id, { method: 'DELETE' }))
      if (selected.current !== templateId) return
      setCredential(undefined)
      setPrompt(undefined)
      message.success('AI 会话已结束')
    } catch (error) {
      if (selected.current === templateId) message.error((error as Error).message)
    } finally {
      setPending(undefined)
    }
  }

  const visiblePrompt = current && prompt?.sessionId === current.id ? prompt.text : ''
  return <Space wrap size={6}>
    <Button icon={<CopyOutlined />} loading={pending === 'copy'} disabled={disabled || pending === 'revoke'}
      onClick={() => void copyPrompt()}>
      {current && !cached ? '更新 AI 凭据并复制' : '复制 AI 修改提示词'}
    </Button>
    {current && <Popconfirm title="结束此 AI 会话？" onConfirm={revoke}>
      <Button disabled={disabled || pending === 'copy'} loading={pending === 'revoke'}>结束 AI 会话</Button>
    </Popconfirm>}
    <Modal title="AI 修改提示词" open={!!visiblePrompt} width={680} footer={null} onCancel={() => setPrompt(undefined)}>
      <Typography.Paragraph>复制提示词到支持 HTTP 请求的外部 AI，再说明要修改的题号或区域。</Typography.Paragraph>
      <Input.TextArea aria-label="AI 修改提示词" rows={9} value={visiblePrompt} readOnly onFocus={event => event.target.select()} />
    </Modal>
  </Space>
}
