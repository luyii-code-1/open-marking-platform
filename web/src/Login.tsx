import { useEffect, useState, type FormEvent, type InputHTMLAttributes, type ReactNode } from 'react'
import { ApiError, request, send, setToken, type User, type AuthSession } from './api'
import { loginPasskey, supportsPasskeys } from './passkeys'
import { LoginFooter } from './LoginFooter'
import { MaintenanceBanner } from './MaintenanceBanner'
import { useSiteTitle } from './Brand'
import { THEME_MODE_LABELS, useThemeMode } from './themeMode'

type Mode = 'password' | 'passkey' | 'forgot' | 'bootstrap'
type Props = {
  mobile?: boolean
  assistantAuthorization?: boolean
  sessionNotice?: string
  onDismissSessionNotice?: () => void
  onLogin: (user: User) => void
}
type FieldProps = InputHTMLAttributes<HTMLInputElement> & {
  label: string
  name: string
  prefixIcon?: ReactNode
}

function UserIcon() {
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <circle cx="8" cy="5.2" r="2.6" />
      <path d="M3 13.4c.5-2.3 2.4-3.7 5-3.7s4.5 1.4 5 3.7" strokeLinecap="round" />
    </svg>
  )
}

function LockIcon() {
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <rect x="3.2" y="7" width="9.6" height="6.6" rx="1.5" />
      <path d="M5.4 7V5.2a2.6 2.6 0 0 1 5.2 0V7" strokeLinecap="round" />
    </svg>
  )
}

function KeyIcon() {
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <circle cx="5.6" cy="8" r="2.5" />
      <path d="M8.1 8H13.5M11.3 8v2.1M13.2 8v1.6" strokeLinecap="round" />
    </svg>
  )
}

function Field({ label, name, type = 'text', prefixIcon, ...props }: FieldProps) {
  const [visible, setVisible] = useState(false)
  const password = type === 'password'
  const id = 'login-' + name
  return (
    <div className="login-field">
      <label htmlFor={id}>{label}</label>
      <div className="login-input">
        {prefixIcon && <span className="login-prefix" aria-hidden="true">{prefixIcon}</span>}
        <input id={id} name={name} required type={password && visible ? 'text' : type} {...props} />
        {password && (
          <button
            type="button"
            className="login-eye"
            aria-label={visible ? '隐藏密码' : '显示密码'}
            aria-pressed={visible}
            onClick={() => setVisible(!visible)}
          >
            <span aria-hidden="true" className={'login-glyph ' + (visible ? 'glyph-eye' : 'glyph-eye-off')} />
          </button>
        )}
      </div>
    </div>
  )
}

export function Login({ mobile = false, assistantAuthorization, sessionNotice, onDismissSessionNotice, onLogin }: Props) {
  const [mode, setMode] = useState<Mode>('password')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [resetUsername, setResetUsername] = useState('')
  const [canCreate, setCanCreate] = useState(false)
  const siteTitle = useSiteTitle()

  function selectMode(next: Mode) {
    setMode(next)
    setError('')
    setNotice('')
  }

  useEffect(() => {
    const controller = new AbortController()
    const refresh = async () => {
      try {
        const state = await request<{ available: boolean }>('/auth/bootstrap-status', { cache: 'no-store', signal: controller.signal })
        if (!controller.signal.aborted) {
          setCanCreate(state.available)
          if (!state.available) setMode(current => (current === 'bootstrap' ? 'password' : current))
        }
      } catch {
        if (!controller.signal.aborted) setCanCreate(false)
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    return () => {
      controller.abort()
      window.removeEventListener('focus', refresh)
    }
  }, [])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (loading) return
    const form = new FormData(event.currentTarget)
    const value = (name: string) => String(form.get(name) || '')
    const account = value('username')
    setError('')
    setNotice('')
    if (mode === 'forgot' && value('new_password') !== value('confirm_password')) {
      setError('两次输入的密码不一致')
      return
    }
    setLoading(true)
    try {
      if (mode === 'forgot') {
        await send('/auth/recovery-reset', { username: account, code: value('code').trim(), new_password: value('new_password') })
        setUsername(account)
        setPassword('')
        setMode('password')
        setNotice('密码已重置，请使用新密码登录')
        return
      }
      if (mode === 'bootstrap') {
        await request('/auth/bootstrap', {
          method: 'POST',
          headers: { 'X-OMP-Bootstrap-Token': value('initialization_token').trim() },
          body: JSON.stringify({ username: account, name: value('name'), password: value('password') }),
        })
        setCanCreate(false)
        setMode('password')
        setUsername(account)
      }
      const result = mode === 'passkey'
        ? await loginPasskey(account)
        : await send<AuthSession & { token: string }>('/auth/login', { username: account, password: value('password') })
      setToken(result.token, result)
      onLogin(result.user)
    } catch (e) {
      if (mode === 'bootstrap' && e instanceof ApiError && e.status === 409) {
        setCanCreate(false)
        setMode('password')
      }
      setError((e as Error).message)
    } finally {
      setLoading(false)
    }
  }

  const { mode: themeMode, cycle: cycleTheme } = useThemeMode()
  const recovery = mode === 'forgot'
  const bootstrap = mode === 'bootstrap'
  const passkey = mode === 'passkey'
  const hasPasskey = supportsPasskeys()
  const showAuthTabs = !recovery && !bootstrap && hasPasskey

  const brandName = siteTitle || '开放阅卷平台'
  const headerSubtitle = assistantAuthorization
    ? '登录后确认本次外部 AI 授权请求'
    : '考试制卡、扫描识别与在线阅卷工作台'

  const subTitle = recovery
    ? '使用已保存的一次性恢复码设置新密码，重置后原会话将失效。'
    : bootstrap
      ? '使用部署初始化令牌创建首个系统管理员账号。'
      : ''

  return (
    <div className={`login-screen${mobile ? ' is-mobile' : ''}`}>
      <MaintenanceBanner />
      <div className="login-theme-bar">
        <button type="button" className="login-theme-btn" onClick={cycleTheme}>
          主题：{THEME_MODE_LABELS[themeMode]}
        </button>
      </div>

      <main className="login-content">
        <div className="login-container">
          <div className="login-brand-head">
            <div className="login-brand-title-row">
              <img src="/branding/omp-mark.svg" alt="" width={36} height={36} className="login-brand-mark" />
              <h1 className="login-brand-name">{brandName}</h1>
            </div>
            <p className="login-brand-desc">{headerSubtitle}</p>
          </div>

          <section className="login-card" aria-label="账号登录">
            {(recovery || bootstrap) ? (
              <div className="login-subhead">
                <button type="button" className="login-back" disabled={loading} onClick={() => selectMode('password')}>
                  <span className="login-glyph glyph-back" aria-hidden="true" />
                  返回登录
                </button>
                <h2>{recovery ? '重置密码' : '创建管理员'}</h2>
                {subTitle && <p className="login-subtitle">{subTitle}</p>}
              </div>
            ) : showAuthTabs ? (
              <div className="login-tabs" role="tablist" aria-label="登录方式">
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'password'}
                  className={`login-tab${mode === 'password' ? ' is-active' : ''}`}
                  disabled={loading}
                  onClick={() => selectMode('password')}
                >
                  账号密码登录
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'passkey'}
                  className={`login-tab${mode === 'passkey' ? ' is-active' : ''}`}
                  disabled={loading}
                  onClick={() => selectMode('passkey')}
                >
                  通行密钥登录
                </button>
              </div>
            ) : (
              <div className="login-tabs is-single">
                <span className="login-tab is-active">账号密码登录</span>
              </div>
            )}

            {sessionNotice && (
              <div className="login-alert is-error" role="alert">
                <span className="login-alert-text"><strong>下线提示：</strong>{sessionNotice}</span>
                {onDismissSessionNotice && (
                  <button type="button" className="login-alert-close" onClick={onDismissSessionNotice} aria-label="关闭下线提示">
                    ×
                  </button>
                )}
              </div>
            )}
            {error && <div className="login-alert is-error" role="alert"><span className="login-alert-text">{error}</span></div>}
            {notice && <div className="login-alert is-success" role="status"><span className="login-alert-text">{notice}</span></div>}

            <form onSubmit={submit} key={recovery ? 'reset' : bootstrap ? 'create' : mode}>
              {recovery ? (
                <>
                  <Field name="username" label="账号" placeholder="请输入账号" prefixIcon={<UserIcon />} autoComplete="username" value={resetUsername} onChange={e => setResetUsername(e.target.value)} />
                  <Field name="code" label="恢复码" placeholder="请输入一次性恢复码" prefixIcon={<KeyIcon />} autoComplete="one-time-code" spellCheck={false} pattern={'.*\\S.*'} />
                  <Field name="new_password" type="password" label="新密码" placeholder="至少 10 位字符" prefixIcon={<LockIcon />} autoComplete="new-password" minLength={10} maxLength={200} />
                  <Field name="confirm_password" type="password" label="确认新密码" placeholder="再次输入新密码" prefixIcon={<LockIcon />} autoComplete="new-password" />
                </>
              ) : bootstrap ? (
                <>
                  <Field name="initialization_token" type="password" label="初始化令牌" placeholder="部署时生成的初始化令牌" prefixIcon={<KeyIcon />} autoComplete="one-time-code" minLength={32} maxLength={256} />
                  <Field name="username" label="管理员账号" placeholder="用于登录的用户名" prefixIcon={<UserIcon />} autoComplete="username" />
                  <Field name="name" label="姓名" placeholder="管理员显示姓名" prefixIcon={<UserIcon />} autoComplete="name" pattern={'.*\\S.*'} />
                  <Field name="password" type="password" label="密码" placeholder="至少 10 位字符" prefixIcon={<LockIcon />} autoComplete="new-password" minLength={10} maxLength={200} />
                </>
              ) : (
                <>
                  <Field name="username" label="账号" placeholder="请输入账号" prefixIcon={<UserIcon />} autoComplete="username" value={username} onChange={e => setUsername(e.target.value)} />
                  {mode === 'password' && (
                    <Field name="password" type="password" label="密码" placeholder="请输入密码" prefixIcon={<LockIcon />} autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} />
                  )}
                  {passkey && (
                    <p className="login-passkey-hint">输入账号后，使用设备生物识别或安全密钥完成验证。</p>
                  )}
                </>
              )}

              <button className="login-button primary" type="submit" disabled={loading} aria-busy={loading}>
                {loading
                  ? '正在提交…'
                  : recovery
                    ? '确认重置密码'
                    : bootstrap
                      ? '创建管理员并登录'
                      : passkey
                        ? '使用通行密钥登录'
                        : '登 录'}
              </button>
            </form>

            {recovery && <p className="forgot-help">若未保存恢复码，请联系系统管理员协助重置密码。</p>}

            {!recovery && !bootstrap && (
              <div className="login-links">
                <button type="button" disabled={loading} onClick={() => { setResetUsername(username); selectMode('forgot') }}>
                  忘记密码？
                </button>
                {canCreate && (
                  <button disabled={loading} type="button" onClick={() => selectMode('bootstrap')}>
                    首次部署初始化
                  </button>
                )}
              </div>
            )}
          </section>
        </div>
      </main>
      <LoginFooter />
    </div>
  )
}
