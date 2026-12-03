import { useEffect, useState, type FormEvent } from 'react'
import { ApiError, request, type User } from './api'
import { Brand } from './Brand'
import { LoginFooter } from './LoginFooter'
import { normalizeAssistantUserCode } from './examNavigation'
import type { HomeAiPortal } from './homeAiPrompt'
import './assistant-authorization.css'

type Decision = 'approve' | 'deny'
type Verification = {
  user_code: string
  portal: HomeAiPortal
  status: 'pending' | 'approved' | 'denied'
  expires_at: number
}

const scope = {
  management: { title: '管理后台', description: '查询考试和扫描进度，提交待确认的考试项目或科目操作。' },
  teaching: { title: '教师工作台', description: '查询本人阅卷任务和进度，提交待确认的异常卷报告。' },
}

function failureMessage(error: unknown) {
  return error instanceof ApiError ? error.message : '暂时无法连接系统，请重试。'
}

export default function AssistantAuthorization({ code, home, mobile, offline, onCode, user }: {
  code?: string
  home: string
  mobile: boolean
  offline: boolean
  onCode: (code?: string) => void
  user: User
}) {
  const [enteredCode, setEnteredCode] = useState('')
  const [verification, setVerification] = useState<Verification>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [decision, setDecision] = useState<Decision>()

  useEffect(() => {
    if (!code || offline) return
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(new DOMException('授权申请请求超时', 'TimeoutError')), 12_000)
    const query = new URLSearchParams({ user_code: code })
    void request<Verification>('/assistant-oauth/verification?' + query, { cache: 'no-store', signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setVerification(value) })
      .catch(failure => {
        if (controller.signal.reason?.name !== 'AbortError') setError(failureMessage(failure))
      })
      .finally(() => window.clearTimeout(timeout))
    return () => { window.clearTimeout(timeout); controller.abort() }
  }, [attempt, code, offline])

  function enterCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const normalized = normalizeAssistantUserCode(enteredCode)
    if (normalized) onCode(normalized)
    else setError('请输入 AI 工具显示的 8 位授权码。')
  }

  function retry() {
    setVerification(undefined)
    setError('')
    setAttempt(value => value + 1)
  }

  async function decide(value: Decision) {
    if (!verification || verification.status !== 'pending' || decision) return
    setDecision(value)
    setError('')
    try {
      setVerification(await request<Verification>('/assistant-oauth/decision', {
        method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(12_000),
        body: JSON.stringify({ user_code: verification.user_code, decision: value }),
      }))
    } catch (failure) {
      setError(failureMessage(failure))
    } finally {
      setDecision(undefined)
    }
  }

  const pending = verification?.status === 'pending'
  const approved = verification?.status === 'approved'
  const permission = verification && scope[verification.portal]
  return <div className={`login-screen${mobile ? ' is-mobile' : ''}`}>
    <main className="login-content">
      <section className="login-card assistant-authorization" aria-labelledby="assistant-authorization-title">
        <Brand login />
        <h1 id="assistant-authorization-title">AI 助手授权</h1>
        {offline ? <>
          <div className="login-error" role="alert">请联网后重新打开授权页面。</div>
          <button className="login-button primary" type="button" onClick={() => window.location.reload()}>重新加载</button>
        </> : !code ? <form onSubmit={enterCode}>
          <p>输入 AI 工具显示的授权码，查看本次申请。</p>
          {error && <div className="login-error" role="alert">{error}</div>}
          <div className="login-field">
            <label htmlFor="assistant-user-code">授权码</label>
            <div className="login-input"><input id="assistant-user-code" type="text" maxLength={16} required
              autoCapitalize="characters" autoComplete="off" spellCheck={false} placeholder="XXXX-XXXX"
              value={enteredCode} onChange={event => { setEnteredCode(event.target.value); setError('') }} /></div>
          </div>
          <button className="login-button primary" type="submit">查看申请</button>
        </form> : error ? <>
          <div className="login-error" role="alert">{error}</div>
          <div className="assistant-authorization-actions">
            <button className="login-button" type="button" onClick={() => onCode()}>输入其他授权码</button>
            <button className="login-button primary" type="button" onClick={retry}>重试</button>
          </div>
        </> : !verification ? <div className="route-loading" role="status">正在加载授权申请…</div>
          : pending && permission ? <>
            <p>核对下方授权码与你的 AI 工具显示的一致后，再确认本次授权。</p>
            <code className="assistant-authorization-code">{verification.user_code}</code>
            <dl className="assistant-authorization-details">
              <div><dt>授权账号</dt><dd>{user.name || user.username}</dd></div>
              <div><dt>访问范围</dt><dd>{permission.title}</dd></div>
              <div><dt>申请有效至</dt><dd>{new Date(verification.expires_at * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</dd></div>
            </dl>
            <p>{permission.description} 待确认的操作仍需在系统首页确认后执行。</p>
            <div className="assistant-authorization-actions">
              <button className="login-button" type="button" disabled={!!decision} onClick={() => void decide('deny')}>{decision === 'deny' ? '正在拒绝…' : '拒绝授权'}</button>
              <button className="login-button primary" type="button" disabled={!!decision} onClick={() => void decide('approve')}>{decision === 'approve' ? '正在授权…' : '确认授权'}</button>
            </div>
          </> : <>
            <div className="login-notice" role="status">{approved ? '已确认授权' : '已拒绝授权'}</div>
            <p>{approved ? '回到 AI 工具继续。本次访问可在系统首页撤销。' : '如果要重新授权，请让 AI 工具生成新的授权链接。'}</p>
          </>}
        <a className="assistant-authorization-home" href={home}>返回工作台</a>
      </section>
    </main>
    <LoginFooter />
  </div>
}
