import type { Challenge } from './solver'

export const proofEndpoint = '/api/waf-pow/'
export type ProofProgress = { message: string; total?: number; attempted?: number }
export type ProofLease = { status: 'passed'; expires_in: number } | { status: 'required' | 'disabled' }
type Report = (progress: ProofProgress) => void

export class VerificationError extends Error {
  constructor(message: string, readonly retryAfter = 0, readonly canRetry = true, readonly code = '') {
    super(message)
  }
}

async function post<T>(action: string, body: object, handoff?: string | null): Promise<T> {
  const response = await fetch(proofEndpoint + action, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, client: 'browser', ...(handoff ? { handoff_id: handoff } : {}) }),
  })
  if (response.status === 429 || response.status === 503) {
    const delay = Number(response.headers.get('Retry-After'))
    throw new VerificationError('验证服务繁忙，请稍后重试。', Number.isFinite(delay) && delay > 0 ? Math.min(120, delay) : 3,
      true, response.status === 503 ? 'busy' : 'throttled')
  }
  if (!response.ok) {
    const failure = await response.json().catch(() => null)
    if (failure?.code === 'pow_expired' || response.status === 410) {
      if (handoff && action === 'challenge') throw new VerificationError('验证链接已失效，请返回发起请求的应用重新验证。', 0, false)
      throw new VerificationError('本次验证已过期，请重试。', 0, true, 'expired')
    }
    throw new VerificationError(response.status === 403 ? '请重新验证。' : '验证服务暂不可用，请重试。')
  }
  return response.json()
}

async function issue(report: Report, handoff?: string | null) {
  for (let attempt = 0; ; attempt++) {
    const started = Date.now()
    try {
      const challenge = await post<Challenge>('challenge', {}, handoff)
      if (!Number.isSafeInteger(challenge.expires_in) || challenge.expires_in <= 0) throw new VerificationError('验证期限无效，请重新验证。')
      return { challenge, deadline: started + challenge.expires_in * 1000 }
    } catch (error) {
      if (!(error instanceof VerificationError) || error.code !== 'busy' || error.retryAfter > 8 || attempt >= 2) throw error
      report({ message: '正在准备验证，请稍候。' })
      await new Promise(resolve => setTimeout(resolve, error.retryAfter * 1000))
    }
  }
}

function calculate(challenge: Challenge, deadline: number, createWorker: () => Worker, report: Report) {
  return new Promise<string>((resolve, reject) => {
    const worker = createWorker()
    const expired = () => new VerificationError('本次验证已过期，请重试。', 0, true, 'expired')
    const timer = setTimeout(() => finish(expired()), Math.max(0, deadline - Date.now()))
    const estimate = Math.max(1, Math.round(challenge.estimated_seconds) || 1)
    const progress = (attempted: number) => report({ message: `通常需要约 ${estimate} 秒。`, total: challenge.search_space, attempted })
    function finish(error?: VerificationError, proof?: string) {
      clearTimeout(timer)
      worker.terminate()
      if (error) reject(error)
      else resolve(proof!)
    }
    worker.onmessage = ({ data }: MessageEvent<{ attempted?: number; proof?: string; error?: string }>) => {
      if (Date.now() >= deadline) finish(expired())
      else if (data.error) finish(new VerificationError(data.error))
      else if (data.proof) finish(undefined, data.proof)
      else if (typeof data.attempted === 'number') progress(data.attempted)
    }
    worker.onerror = () => finish(new VerificationError('无法启动验证，请重试。'))
    progress(0)
    worker.postMessage(challenge)
  })
}

export async function verifyBrowser(createWorker: () => Worker, report: Report, handoff?: string | null) {
  for (let attempt = 0; ; attempt++) {
    report({ message: attempt ? '验证已到期，正在领取新的验证任务。' : '正在连接验证服务。' })
    try {
      const { challenge, deadline } = await issue(report, handoff)
      const proof = await calculate(challenge, deadline, createWorker, report)
      report({ message: '正在确认验证结果。' })
      return await post<{ status: 'passed'; expires_in: number }>('verify', { id: challenge.id, proof }, handoff)
    } catch (error) {
      if (error instanceof VerificationError && error.code === 'expired' && attempt === 0) continue
      throw error instanceof VerificationError ? error : new VerificationError('请检查网络后重试。')
    }
  }
}

async function readLease(): Promise<ProofLease> {
  const response = await fetch(proofEndpoint + 'status', { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(12000) })
  if (!response.ok) throw new VerificationError('无法查询安全验证状态，请稍后重试。')
  const value = await response.json()
  if (value.status === 'disabled' || value.status === 'required' || (value.status === 'passed' && Number.isSafeInteger(value.expires_in) && value.expires_in > 0)) return value
  throw new VerificationError('安全验证状态无效，请重试。')
}

export async function verifySiteAccess(createWorker: () => Worker, report: Report): Promise<ProofLease> {
  const initial = await readLease()
  if (initial.status !== 'required') return initial
  const solve = async () => {
    await verifyBrowser(createWorker, report)
    const confirmed = await readLease()
    if (confirmed.status === 'required') throw new VerificationError('浏览器未能保留验证结果，请检查本站 Cookie 后重试。')
    return confirmed
  }
  if (!navigator.locks) return solve()
  report({ message: '正在准备安全验证。' })
  // A tab that already owns this lock may be setting the shared cookie.
  return navigator.locks.request('omp-browser-proof', { signal: AbortSignal.timeout(660000) }, async () => {
    const latest = await readLease()
    return latest.status === 'required' ? solve() : latest
  })
}
