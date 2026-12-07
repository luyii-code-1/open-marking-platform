import { useEffect, useState, type CSSProperties } from 'react'
import {
  currentWafChallenge,
  dismissWafChallenge,
  isIosStandalonePwa,
  isStandalonePwa,
  probeWafClear,
  wafVerificationUrl,
  watchWafChallenge,
  type WafChallengeState,
} from './wafChallenge'

const backdropStyle: CSSProperties = {
  position: 'fixed',
  inset: 0,
  zIndex: 2000,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 16,
  background: 'rgba(15, 23, 42, 0.45)',
  backdropFilter: 'blur(3px)',
}

const dialogStyle: CSSProperties = {
  width: '100%',
  maxWidth: 460,
  borderRadius: 12,
  border: '1px solid var(--border-subtle, #e5e7eb)',
  background: 'var(--bg-surface, #ffffff)',
  color: 'var(--text-primary, #1f2937)',
  boxShadow: '0 18px 48px rgba(15, 23, 42, 0.22)',
  padding: '20px 22px',
  display: 'flex',
  flexDirection: 'column',
  gap: 14,
}

const headerStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  fontSize: 16,
  fontWeight: 600,
  lineHeight: 1.4,
}

const bodyStyle: CSSProperties = {
  margin: 0,
  fontSize: 14,
  lineHeight: 1.65,
  color: 'var(--text-primary, #1f2937)',
}

const warningStyle: CSSProperties = {
  borderRadius: 8,
  border: '1px solid #f59e0b',
  background: 'rgba(245, 158, 11, 0.12)',
  color: 'var(--text-primary, #92400e)',
  padding: '8px 12px',
  fontSize: 13,
  lineHeight: 1.5,
}

const buttonRowStyle: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: 8,
}

const baseButtonStyle: CSSProperties = {
  appearance: 'none',
  borderRadius: 8,
  padding: '8px 14px',
  fontSize: 13,
  fontWeight: 500,
  lineHeight: 1.4,
  cursor: 'pointer',
  border: '1px solid var(--border-subtle, #d1d5db)',
  background: 'var(--bg-surface, #ffffff)',
  color: 'var(--text-primary, #1f2937)',
}

const primaryButtonStyle: CSSProperties = {
  ...baseButtonStyle,
  border: '1px solid var(--accent, #1677ff)',
  background: 'var(--accent, #1677ff)',
  color: '#ffffff',
}

const footerStyle: CSSProperties = {
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
  gap: 10,
}

const hintStyle: CSSProperties = {
  fontSize: 12,
  lineHeight: 1.5,
  color: 'var(--text-secondary, #6b7280)',
}

const linkButtonStyle: CSSProperties = {
  appearance: 'none',
  border: 'none',
  background: 'transparent',
  padding: 0,
  fontSize: 12,
  color: 'var(--accent, #1677ff)',
  cursor: 'pointer',
  flexShrink: 0,
}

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

  if (!challenge.active) return null

  const standalone = isStandalonePwa()
  const iosStandalone = isIosStandalonePwa()

  function openVerifyWindow() {
    const popup = window.open(wafVerificationUrl(), '_blank', 'noopener')
    if (!popup) {
      window.location.reload()
    }
  }

  return (
    <div style={backdropStyle} role="dialog" aria-modal="true" aria-labelledby="waf-challenge-title">
      <div style={dialogStyle}>
        <div id="waf-challenge-title" style={headerStyle}>
          <span aria-hidden="true" style={{ color: 'var(--accent, #1677ff)', fontWeight: 700 }}>✓</span>
          <span>需要完成安全人机验证</span>
        </div>
        <p style={bodyStyle}>
          {iosStandalone
            ? '安全人机验证会话已过期。由于 iOS 主屏幕应用与系统浏览器 Cookie 相互隔离，新窗口验证不会同步回当前应用；建议直接点击「刷新当前页验证」完成验证。'
            : standalone
              ? '安全人机验证会话已过期；为保护当前页面编辑状态，暂未直接刷新页面。可在新窗口完成验证后自动恢复；若新窗口在浏览器打开后未自动同步，请点击「刷新当前页验证」在当前应用窗口完成验证。'
              : '安全人机验证会话已过期；为保护当前页面编辑状态，暂未直接刷新页面。请在新窗口完成验证，或直接刷新当前页验证，验证通过后页面将'}
          {!standalone && <strong>自动恢复</strong>}
          {!standalone && '。'}
        </p>
        {challenge.lastError && (
          <div style={warningStyle} role="alert">
            {challenge.lastError}
          </div>
        )}
        <div style={buttonRowStyle}>
          {iosStandalone ? (
            <>
              <button type="button" style={primaryButtonStyle} onClick={() => window.location.reload()}>
                刷新当前页验证
              </button>
              <button
                type="button"
                style={{ ...baseButtonStyle, opacity: challenge.checking ? 0.65 : 1 }}
                disabled={challenge.checking}
                onClick={() => void probeWafClear()}
              >
                {challenge.checking ? '正在检查…' : '重新检查'}
              </button>
              <button type="button" style={baseButtonStyle} onClick={openVerifyWindow}>
                新窗口验证
              </button>
            </>
          ) : (
            <>
              <button type="button" style={primaryButtonStyle} onClick={openVerifyWindow}>
                新窗口完成验证
              </button>
              <button
                type="button"
                style={{ ...baseButtonStyle, opacity: challenge.checking ? 0.65 : 1 }}
                disabled={challenge.checking}
                onClick={() => void probeWafClear()}
              >
                {challenge.checking ? '正在检查…' : '我已完成，立即恢复'}
              </button>
              <button type="button" style={baseButtonStyle} onClick={() => window.location.reload()}>
                刷新当前页验证
              </button>
            </>
          )}
        </div>
        <div style={footerStyle}>
          <span style={hintStyle}>
            {iosStandalone
              ? '完成刷新验证后返回本应用即可继续操作；若当前有未保存内容，请先记录后刷新。'
              : '在新窗口完成人机验证并看到系统页面后关闭新窗口，本页会自动恢复。'}
          </span>
          <button type="button" style={linkButtonStyle} onClick={dismissWafChallenge}>
            稍后处理
          </button>
        </div>
      </div>
    </div>
  )
}
