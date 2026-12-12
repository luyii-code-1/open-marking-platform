import { useEffect, useRef, useState } from 'react'
import { Modal, Spin, Typography } from 'antd'
import { MessageOutlined } from '@ant-design/icons'
import { Button } from './Button'
import './workspace-feedback.css'

// Public iframe URL from Zoho Desk's feedback widget 20794000000370178.
const formUrl = 'https://desk.zoho.com.cn/support/fbw?formType=AdvancedWebForm&fbwId=edbsnc05ad8a495f91309e7d6f6a6a0b75435cc92cd250219bd62f11c5bf34212b14c&xnQsjsdp=edbsn7bb14da1ea2fa1ad2fcebc2f519a786f&mode=showNewWidget&displayType=iframe'

function FeedbackForm() {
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
  }, [])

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
  const [open, setOpen] = useState(false)
  return <div className="workspace-feedback">
    <Button className="workspace-feedback-trigger" type="primary" shape={mobile ? 'circle' : 'round'}
      aria-label="意见反馈" aria-haspopup="dialog" aria-expanded={open}
      icon={<MessageOutlined />} onClick={() => setOpen(true)}>
      {mobile ? null : '意见反馈'}
    </Button>
    <Modal title="意见反馈" open={open} onCancel={() => setOpen(false)} centered width={612}
      footer={null} destroyOnHidden maskClosable={false} styles={{ content: { padding: 16 } }}>
      {open && <FeedbackForm />}
    </Modal>
  </div>
}
