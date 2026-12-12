import { useEffect, useRef, useState } from 'react'
import { Modal, Spin, Typography } from 'antd'
import { MessageOutlined } from '@ant-design/icons'
import { Button } from './Button'
import { useResource } from './api'
import './workspace-feedback.css'

function FeedbackForm({ formUrl }: { formUrl: string }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      const current = frame.current
      if (!current || event.source !== current.contentWindow || event.origin !== new URL(formUrl).origin) return
      if (event.data === 'reloadZsIframe') {
        setLoading(true)
        current.src = formUrl
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [formUrl])

  return <>
    <div className="workspace-feedback-note">
      <Typography.Text type="secondary">上传截图前，请遮挡学生姓名、考号和成绩。</Typography.Text>
      <a href={formUrl} target="_blank" rel="noopener noreferrer">新窗口打开</a>
    </div>
    <div className="workspace-feedback-form" aria-busy={loading}>
      {loading && <Spin aria-label="正在加载反馈表单" />}
      <iframe ref={frame} title="Zoho Desk 反馈表单" src={formUrl}
        sandbox="allow-scripts allow-forms allow-same-origin" referrerPolicy="no-referrer"
        onLoad={() => setLoading(false)} />
    </div>
  </>
}

export function WorkspaceFeedback({ mobile = false }: { mobile?: boolean }) {
  const { data } = useResource('/workspace-feedback', { url: '' })
  if (!data.url.startsWith('https://desk.zoho.com.cn/support/fbw?')) return null
  return <FeedbackLauncher key={data.url} formUrl={data.url} mobile={mobile} />
}

function FeedbackLauncher({ formUrl, mobile }: { formUrl: string; mobile: boolean }) {
  const [open, setOpen] = useState(false)
  return <div className="workspace-feedback">
    <Button className="workspace-feedback-trigger" type="primary" shape={mobile ? 'circle' : 'round'}
      aria-label="意见反馈" aria-haspopup="dialog" aria-expanded={open}
      icon={<MessageOutlined />} onClick={() => setOpen(true)}>
      {mobile ? null : '意见反馈'}
    </Button>
    <Modal title="意见反馈" open={open} onCancel={() => setOpen(false)} centered width={612}
      footer={null} destroyOnHidden maskClosable={false} styles={{ content: { padding: 16 } }}>
      {open && <FeedbackForm formUrl={formUrl} />}
    </Modal>
  </div>
}
