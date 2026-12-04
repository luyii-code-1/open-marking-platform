import { proofEndpoint, VerificationError, verifySiteAccess, type ProofLease, type ProofProgress } from '../waf-pow/verifyBrowser'

type ProofState = { state: 'idle' } | ({ state: 'working' } & ProofProgress) | { state: 'error'; message: string; retryAt: number }
let state: ProofState = { state: 'idle' }
let pending: Promise<void> | undefined
let reportFailure = false
let expiresAt = 0
let lastCheck = -Infinity
let deadlineTimer: ReturnType<typeof setTimeout> | undefined
let monitoring = false
const listeners = new Set<() => void>()
export const proofState = () => state
export function watchProof(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
function publish(next: ProofState) {
  state = next
  for (const listener of listeners) listener()
}

function remember(value: ProofLease) {
  clearTimeout(deadlineTimer)
  expiresAt = value.status === 'passed' ? Date.now() + value.expires_in * 1000 : 0
  if (monitoring && expiresAt) deadlineTimer = setTimeout(checkVisible, expiresAt - Date.now() + 250)
}

export function ensureSiteProof(foreground = true): Promise<void> {
  if (foreground) reportFailure = true
  if (pending) return pending
  if (state.state === 'error' && Date.now() < state.retryAt) return Promise.reject(new VerificationError(state.message))
  reportFailure = foreground
  lastCheck = Date.now()
  const wasError = state.state === 'error'
  const work = verifySiteAccess(() => new Worker(proofEndpoint + 'assets/pow-worker-v1.js', { type: 'module' }),
    progress => publish({ state: 'working', ...progress }))
  pending = work.then(value => {
    remember(value)
    publish({ state: 'idle' })
    if (wasError) window.dispatchEvent(new Event('omp-proof-restored'))
  }).catch(error => {
    const failure = error instanceof VerificationError ? error : new VerificationError('请检查网络后重试安全验证。')
    if (reportFailure || state.state !== 'idle') {
      publish({ state: 'error', message: failure.message, retryAt: Date.now() + failure.retryAfter * 1000 })
    }
    throw failure
  }).finally(() => { pending = undefined })
  return pending
}

function checkVisible(force = false) {
  if (!navigator.onLine || document.visibilityState === 'hidden') return
  if (!force && Date.now() - lastCheck < 10000 && !(expiresAt && expiresAt <= Date.now())) return
  void ensureSiteProof(false).catch(() => {})
}

export function monitorSiteProof() {
  monitoring = true
  checkVisible()
  if (expiresAt > Date.now()) deadlineTimer = setTimeout(checkVisible, expiresAt - Date.now() + 250)
  const restored = () => checkVisible(true)
  const visible = () => checkVisible()
  window.addEventListener('online', restored)
  window.addEventListener('pageshow', visible)
  window.addEventListener('focus', visible)
  document.addEventListener('visibilitychange', visible)
  return () => {
    monitoring = false
    clearTimeout(deadlineTimer)
    window.removeEventListener('online', restored)
    window.removeEventListener('pageshow', visible)
    window.removeEventListener('focus', visible)
    document.removeEventListener('visibilitychange', visible)
  }
}

async function proofRequired(response: Response) {
  if (response.status !== 401) return false
  if (response.headers.get('X-OMP-PoW-Required') === '1') return true
  return (await response.clone().json().catch(() => null))?.code === 'pow_required'
}

export async function withSiteProof(send: () => Promise<Response>, current: () => boolean, signal?: AbortSignal | null, replayable = true) {
  const first = await send()
  if (!await proofRequired(first)) return first
  const checkOwner = () => {
    signal?.throwIfAborted()
    if (!current()) throw new Error('账号已切换，请在当前账号重新操作。')
  }
  checkOwner()
  const renewal = ensureSiteProof()
  if (signal) {
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      renewal.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    })
  } else await renewal
  checkOwner()
  if (!replayable) throw new Error('安全验证已完成，请重新提交文件。')
  // The gate replied before the business handler ran. Only this explicit rejection can replay a write.
  const response = await send()
  if (await proofRequired(response)) {
    const message = '安全验证仍未通过，请重新验证。'
    publish({ state: 'error', message, retryAt: 0 })
    throw new VerificationError(message)
  }
  return response
}
