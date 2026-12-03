import { useEffect, useRef, useState } from 'react'
import { currentToken, request } from './api'
import { readLocation, type ApiDocsPath } from './examNavigation'

const retryWindowMs = 30_000

export default function ApiDocsAccess({ target, authToken, offline }: {
  target: ApiDocsPath; authToken: string; offline: boolean
}) {
  const redirectKey = `omp-api-docs-redirect:${target}`
  const [error, setError] = useState(() => {
    try {
      if (Date.now() < Number(sessionStorage.getItem(redirectKey)) + retryWindowMs) {
        return '未能打开 API 文档。请允许本站使用 Cookie 后重试。'
      }
    } catch {}
    return ''
  })
  const [attempt, setAttempt] = useState(0)
  const flight = useRef<{ attempt: number; result: Promise<{ ready: boolean }> } | null>(null)

  useEffect(() => {
    if (offline || error || !authToken || currentToken() !== authToken) return
    let active = true
    if (flight.current?.attempt !== attempt) {
      flight.current = { attempt, result: request('/auth/api-docs-session', {
        method: 'POST', headers: { Authorization: `Bearer ${authToken}` }, body: '{}', cache: 'no-store',
        signal: AbortSignal.timeout(8000),
      }) }
    }
    void flight.current.result.then(result => {
      if (!active || currentToken() !== authToken || readLocation(window.location.hash).apiDocs !== target) return
      if (result?.ready !== true) throw new Error('未能开启 API 文档访问。')
      try { sessionStorage.setItem(redirectKey, String(Date.now())) } catch {}
      window.location.replace(target)
    }).catch(failure => {
      if (active) setError((failure as Error).message || '未能打开 API 文档，请重试。')
    })
    return () => { active = false }
  }, [attempt, authToken, error, offline, redirectKey, target])

  function retry() {
    if (offline) {
      window.location.reload()
      return
    }
    setError('')
    setAttempt(value => value + 1)
  }

  return <main className="screen-center login-content">
    {offline || error ? <section className="login-card">
      <h3>API 文档</h3>
      <div className="login-error" role="alert">{offline ? '请联网后重试。' : error}</div>
      <button type="button" className="login-button primary" onClick={retry}>重试</button>
      <a className="login-button" href="#/dashboard">返回系统</a>
    </section> : <div className="route-loading" role="status">正在打开 API 文档…</div>}
  </main>
}
