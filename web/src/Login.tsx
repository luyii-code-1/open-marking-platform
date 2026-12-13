import { useEffect, useState, useSyncExternalStore, type FormEvent, type InputHTMLAttributes } from 'react'
import { ApiError, request, send, setToken, type User, type AuthSession } from './api'
import { loginPasskey, supportsPasskeys } from './passkeys'
import { LoginFooter } from './LoginFooter'
import { getSiteTitle, subscribeSiteTitle } from './siteTitle'
import { THEME_MODE_LABELS, useThemeMode } from './themeMode'

type Mode = 'password' | 'passkey' | 'forgot' | 'bootstrap'
type Props = {
  mobile?: boolean
  assistantAuthorization?: boolean
  sessionNotice?: string
  onDismissSessionNotice?: () => void
  onLogin: (user: User) => void
}
type FieldProps = InputHTMLAttributes<HTMLInputElement> & { label: string; name: string }

function Field({ label, name, type = 'text', ...props }: FieldProps) {
  const [visible, setVisible] = useState(false)
  const password = type === 'password'
  const id = 'login-' + name
  return <div className="login-field">
    <label htmlFor={id}>{label}</label>
    <div className="login-input">
      <input id={id} name={name} required type={password && visible ? 'text' : type} {...props}/>
      {password && <button type="button" className="login-eye" aria-label={visible ? '隐藏密码' : '显示密码'} aria-pressed={visible}
        onClick={() => setVisible(!visible)}><span aria-hidden="true" className={'login-glyph ' + (visible ? 'glyph-eye' : 'glyph-eye-off')}/></button>}
    </div>
  </div>
}

export function Login({ mobile = false, assistantAuthorization, sessionNotice, onDismissSessionNotice, onLogin }: Props) {
  const [mode, setMode] = useState<Mode>('password'), [loading, setLoading] = useState(false)
  const [error, setError] = useState(''), [notice, setNotice] = useState('')
  const [username, setUsername] = useState(''), [password, setPassword] = useState('')
  const [resetUsername, setResetUsername] = useState(''), [canCreate, setCanCreate] = useState(false)

  function selectMode(next: Mode) { setMode(next); setError(''); setNotice('') }

  useEffect(() => {
    const controller = new AbortController()
    const refresh = async () => {
      try {
        const state = await request<{available:boolean}>('/auth/bootstrap-status', {cache:'no-store', signal:controller.signal})
        if (!controller.signal.aborted) {
          setCanCreate(state.available)
          if (!state.available) setMode(current => current === 'bootstrap' ? 'password' : current)
        }
      } catch { if (!controller.signal.aborted) setCanCreate(false) }
    }
    void refresh()
    window.addEventListener('focus',refresh)
    return () => { controller.abort(); window.removeEventListener('focus',refresh) }
  }, [])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (loading) return
    const form = new FormData(event.currentTarget)
    const value = (name: string) => String(form.get(name) || '')
    const account = value('username')
    setError(''); setNotice('')
    if (mode === 'forgot' && value('new_password') !== value('confirm_password')) {
      setError('两次输入的密码不一致')
      return
    }
    setLoading(true)
    try {
      if (mode === 'forgot') {
        await send('/auth/recovery-reset', { username: account, code: value('code').trim(), new_password: value('new_password') })
        setUsername(account); setPassword(''); setMode('password'); setNotice('密码已重置，请使用新密码登录')
        return
      }
      if (mode === 'bootstrap') {
        await request('/auth/bootstrap', {
          method: 'POST',
          headers: { 'X-OMP-Bootstrap-Token': value('initialization_token').trim() },
          body: JSON.stringify({ username: account, name: value('name'), password: value('password') }),
        })
        setCanCreate(false); setMode('password'); setUsername(account)
      }
      const result = mode === 'passkey' ? await loginPasskey(account)
        : await send<AuthSession & {token:string}>('/auth/login', { username: account, password: value('password') })
      setToken(result.token, result)
      onLogin(result.user)
    } catch (e) {
      if (mode === 'bootstrap' && e instanceof ApiError && e.status === 409) { setCanCreate(false); setMode('password') }
      setError((e as Error).message)
    } finally { setLoading(false) }
  }

  const { mode: themeMode, cycle: cycleTheme } = useThemeMode()
  const siteTitle = useSyncExternalStore(subscribeSiteTitle, getSiteTitle)
  const recovery = mode === 'forgot', bootstrap = mode === 'bootstrap'
  const passkey = mode === 'passkey'
  const showPasskey = mode === 'password' && supportsPasskeys()
  const title = recovery ? '重置密码' : bootstrap ? '创建管理员' : passkey ? '通行密钥登录' : '登录到系统'
  const subtitle = recovery
    ? '使用已保存的恢复码设置新密码。恢复码仅可使用一次，重置后原登录会话失效。'
    : bootstrap
      ? '使用部署初始化令牌创建首个系统管理员账号。'
      : assistantAuthorization
        ? '登录后确认本次外部 AI 授权。'
        : passkey
          ? '输入账号后使用设备生物识别或安全密钥验证登录。'
          : '请使用教务或阅卷账号登录'
  return <div className={`login-screen${mobile ? ' is-mobile' : ''}`}><div className="login-theme-bar"><button type="button" className="login-theme-btn" onClick={cycleTheme}>{THEME_MODE_LABELS[themeMode]}</button></div><main className="login-content"><section className="login-card">
    {(recovery || bootstrap || passkey) && <button type="button" className="login-back" disabled={loading} onClick={() => selectMode('password')}>
      <span className="login-glyph glyph-back" aria-hidden="true"/>返回密码登录</button>}
    {!recovery && !bootstrap && !passkey && <div className="login-brand">
      <img src="/branding/omp-logo-square.svg" alt="" width={34} height={34}/>
      <span className="login-brand-name">{siteTitle || '开放阅卷平台'}</span>
    </div>}
    <h3>{title}</h3>
    <p className="login-subtitle">{subtitle}</p>
    {sessionNotice && <div className="login-error" role="alert" style={{display:'flex',justifyContent:'space-between',alignItems:'flex-start',gap:8}}>
      <span><strong>下线提示：</strong>{sessionNotice}</span>
      {onDismissSessionNotice && <button type="button" onClick={onDismissSessionNotice} aria-label="关闭下线提示" style={{border:'none',background:'transparent',color:'inherit',cursor:'pointer',padding:'0 4px',fontSize:16,lineHeight:1}}>×</button>}
    </div>}
    {error && <div className="login-error" role="alert">{error}</div>}
    {notice && <div className="login-notice" role="status">{notice}</div>}
    <form onSubmit={submit} key={recovery ? 'reset' : bootstrap ? 'create' : 'login'}>
      {recovery ? <>
        <Field name="username" label="账号" autoComplete="username" value={resetUsername} onChange={e => setResetUsername(e.target.value)}/>
        <Field name="code" label="恢复码" autoComplete="one-time-code" spellCheck={false} pattern={'.*\\S.*'}/>
        <Field name="new_password" type="password" label="新密码" autoComplete="new-password" minLength={10} maxLength={200}/>
        <Field name="confirm_password" type="password" label="确认新密码" autoComplete="new-password"/>
      </> : bootstrap ? <>
        <Field name="initialization_token" type="password" label="初始化令牌" autoComplete="one-time-code" minLength={32} maxLength={256}/>
        <Field name="username" label="账号" autoComplete="username"/><Field name="name" label="姓名" autoComplete="name" pattern={'.*\\S.*'}/>
        <Field name="password" type="password" label="密码" autoComplete="new-password" minLength={10} maxLength={200}/>
      </> : <>
        <Field name="username" label="账号" autoComplete="username" value={username} onChange={e => setUsername(e.target.value)}/>
        {mode === 'password' && <Field name="password" type="password" label="密码" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)}/>}
      </>}
      <button className="login-button primary" type="submit" disabled={loading} aria-busy={loading}>
        {loading ? '正在提交…' : recovery ? '重置密码' : bootstrap ? '创建并登录' : passkey ? '使用通行密钥登录' : '登录到系统'}</button>
    </form>
    {recovery && <p className="forgot-help">没有可用恢复码时，请联系管理员重置密码。</p>}
    {!recovery && !bootstrap && <>
      <div className="login-links"><button type="button" disabled={loading} onClick={() => { setResetUsername(username); selectMode('forgot') }}>忘记密码</button>
        {canCreate && !passkey && <button disabled={loading} type="button" onClick={() => selectMode('bootstrap')}>首次部署创建管理员</button>}</div>
      {showPasskey && <>
        <div className="login-divider">其他登录方式</div>
        <button type="button" className="login-button" disabled={loading} onClick={() => selectMode('passkey')}>
          <span className="login-glyph glyph-key" aria-hidden="true"/>使用通行密钥登录
        </button>
      </>}
    </>}
  </section></main><LoginFooter/></div>
}
