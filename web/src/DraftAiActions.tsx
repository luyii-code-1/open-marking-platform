import { useEffect, useRef, useState } from 'react'
import { Alert, App, Input, Modal, Popconfirm, Space, Tag, Typography } from 'antd'
import { CopyOutlined, DownOutlined, ReloadOutlined } from '@ant-design/icons'
import { request, send, type Template } from './api'
import { copyPreparedAiPrompt } from './aiPromptClipboard'
import { Button } from './Button'
import { templateAiAuthorization, type ExternalTemplateAiSession, type useExternalTemplateAi } from './externalTemplateAi'
import { buildDraftEditAiSessionPrompt } from './externalTemplateAiPrompt'
import { loadSiteOrigin } from './siteOrigin'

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

export function DraftAiActions({ path, templateId, ai, persistDraft, disabled }: Props) {
  const { message } = App.useApp()
  const [pending, setPending] = useState<'copy' | 'show' | 'revoke' | 'close'>()
  const [open, setOpen] = useState(false)
  const [showPrompt, setShowPrompt] = useState('')
  const [actionError, setActionError] = useState('')
  const selected = useRef<string | undefined>(templateId)
  const operation = useRef(false)

  useEffect(() => {
    selected.current = templateId
    return () => { selected.current = undefined }
  }, [templateId])

  const current = activeEditSession(ai.session)
  const validUntil = templateAiAuthorization(current)
  const loaded = !ai.enabled || ai.session !== undefined

  function openPanel() {
    setOpen(true)
    setActionError('')
    if (ai.enabled) void ai.refresh().catch(() => {})
  }

  async function preparePrompt(action: 'copy' | 'show') {
    if (operation.current || disabled) return
    operation.current = true
    setPending(action)
    setActionError('')
    async function prepare() {
      const origin = await loadSiteOrigin()
      if (selected.current !== templateId) return null
      const draft = await persistDraft()
      if (selected.current !== templateId || draft.id !== templateId) return null

      const latest = ai.enabled ? await ai.refresh() : null
      if (selected.current !== templateId) return null
      if (latest === undefined) throw new Error('暂未取得 AI 任务状态，请重新检查')
      const session = activeEditSession(latest) ?? await ai.update(() =>
        send<ExternalTemplateAiSession>(path + '/edit', { template_id: draft.id, base_version: draft.draft_version }))
      return selected.current === templateId ? buildDraftEditAiSessionPrompt(origin, session) : null
    }
    try {
      const prepared = prepare()
      let prompt: string | null
      if (action === 'copy') {
        const result = await copyPreparedAiPrompt(prepared)
        if (!result || selected.current !== templateId) return
        if (result.copied) {
          message.success('已复制提示词，请在外部 AI 发起授权')
          return
        }
        prompt = result.text
      } else prompt = await prepared
      if (prompt && selected.current === templateId) {
        setOpen(true)
        setShowPrompt(prompt)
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

  async function stopTask(action: 'revoke' | 'close') {
    if (!current || operation.current) return
    operation.current = true
    setPending(action)
    setActionError('')
    try {
      const resource = path + '/' + current.id + (action === 'revoke' ? '/authorization' : '')
      await ai.update(() => request<ExternalTemplateAiSession>(resource, { method: 'DELETE' }))
      if (selected.current !== templateId) return
      if (action === 'close') setShowPrompt('')
      message.success(action === 'revoke' ? '已撤销 AI 授权' : '已结束协作任务')
    } catch (error) {
      if (selected.current === templateId) setActionError((error as Error).message)
    } finally {
      operation.current = false
      setPending(undefined)
    }
  }

  const status = current ? validUntil ? '已授权' : '待授权'
    : !loaded ? ai.error ? '状态待确认' : '正在读取任务' : '未开启任务'

  return <>
    <Space.Compact>
      <Button icon={<CopyOutlined />} loading={pending === 'copy'} disabled={!loaded || disabled || !!pending && pending !== 'copy'}
        onClick={() => void preparePrompt('copy')}>复制 AI 修改提示词</Button>
      <Button icon={<DownOutlined />} title="AI 协作" aria-label="AI 协作" onClick={openPanel} />
    </Space.Compact>
    <Modal title="AI 协作" open={open} width={680} footer={null} onCancel={() => { setOpen(false); setShowPrompt('') }}>
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <Space wrap>
          <Tag color={validUntil ? 'success' : undefined}>{status}</Tag>
          {validUntil && <Typography.Text type="secondary">授权有效至 {validUntil}</Typography.Text>}
        </Space>
        {(actionError || ai.error) && <Alert type="warning" showIcon message={actionError || ai.error} />}
        <Typography.Text type="secondary">把提示词和需要修改的内容发给外部 AI，在自动打开的浏览器页面或授权链接中确认授权。</Typography.Text>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <Space wrap size={8}>
            <Button type="primary" icon={<CopyOutlined />} loading={pending === 'copy'}
              disabled={!loaded || disabled || !!pending && pending !== 'copy'} onClick={() => void preparePrompt('copy')}>复制提示词</Button>
            <Button loading={pending === 'show'} disabled={!loaded || disabled || !!pending && pending !== 'show'}
              onClick={() => void preparePrompt('show')}>查看提示词</Button>
            {ai.enabled && <Button icon={<ReloadOutlined />} loading={ai.refreshing && !pending} disabled={!!pending}
              onClick={() => void checkForChanges()}>检查草稿更新</Button>}
          </Space>
          {current && <Space wrap size={4}>
            {validUntil && <Button type="text" loading={pending === 'revoke'} disabled={disabled || !!pending && pending !== 'revoke'}
              onClick={() => void stopTask('revoke')}>撤销授权</Button>}
            <Popconfirm title="结束协作任务？" description="之后可以从当前草稿发起新任务。" onConfirm={() => stopTask('close')}>
              <Button type="text" danger loading={pending === 'close'} disabled={disabled || !!pending && pending !== 'close'}>结束任务</Button>
            </Popconfirm>
          </Space>}
        </div>
        {showPrompt && <Input.TextArea aria-label="AI 修改提示词" rows={9} readOnly
          value={showPrompt} onFocus={event => event.target.select()} />}
      </Space>
    </Modal>
  </>
}
