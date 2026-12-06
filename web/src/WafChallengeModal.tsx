import { useEffect, useState } from 'react'
import { Alert, Modal, Space, Typography } from 'antd'
import { ReloadOutlined, SafetyCertificateOutlined, ExportOutlined } from '@ant-design/icons'
import { Button } from './Button'
import {
  currentWafChallenge,
  dismissWafChallenge,
  probeWafClear,
  wafVerificationUrl,
  watchWafChallenge,
  type WafChallengeState,
} from './wafChallenge'

const { Paragraph, Text } = Typography

export function WafChallengeModal() {
  const [challenge, setChallenge] = useState<WafChallengeState>(currentWafChallenge)

  useEffect(() => watchWafChallenge(setChallenge), [])

  useEffect(() => {
    if (!challenge.active) return
    const check = () => {
      if (document.visibilityState === 'visible') void probeWafClear()
    }
    const timer = window.setInterval(check, 2500)
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [challenge.active])

  function openVerifyWindow() {
    const popup = window.open(wafVerificationUrl(), '_blank', 'noopener')
    if (!popup) {
      window.location.reload()
    }
  }

  return (
    <Modal
      open={challenge.active}
      centered
      closable={false}
      maskClosable={false}
      keyboard={false}
      width={460}
      zIndex={2000}
      footer={null}
      title={
        <Space size={8}>
          <SafetyCertificateOutlined style={{ color: 'var(--ant-color-primary, #1677ff)' }} />
          <span>需要完成安全人机验证</span>
        </Space>
      }
    >
      <Space direction="vertical" size={14} style={{ width: '100%' }}>
        <Paragraph style={{ marginBottom: 0 }}>
          安全防护已触发人机验证，当前接口请求暂时被拦截。请点击下方按钮完成验证，验证通过后本页将<strong>自动恢复并重新加载数据</strong>，不会丢失当前页面状态。
        </Paragraph>
        {challenge.lastError && <Alert type="warning" showIcon message={challenge.lastError} />}
        <Space wrap size={8}>
          <Button type="primary" icon={<ExportOutlined />} onClick={openVerifyWindow}>
            新窗口完成验证
          </Button>
          <Button icon={<ReloadOutlined />} loading={challenge.checking} onClick={() => void probeWafClear()}>
            我已完成，立即恢复
          </Button>
          <Button onClick={() => window.location.reload()}>
            刷新当前页验证
          </Button>
        </Space>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
          <Text type="secondary" style={{ fontSize: 12 }}>
            在新窗口看到健康检查页面（JSON）后关闭新窗口即可自动恢复。
          </Text>
          <Button type="link" size="small" style={{ paddingInline: 0 }} onClick={dismissWafChallenge}>
            稍后处理
          </Button>
        </div>
      </Space>
    </Modal>
  )
}
