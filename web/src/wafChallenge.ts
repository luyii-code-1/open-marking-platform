export const WAF_CHALLENGE_CODE = 'WAF_CHALLENGE'
export const WAF_CHALLENGE_MESSAGE = '当前操作触发了安全人机验证，请完成验证后自动恢复页面。'

export type WafChallengeState = {
  active: boolean
  checking: boolean
  triggeredAt: number
  lastError: string
}

type Listener = (state: WafChallengeState) => void
type ResolvedListener = () => void

let state: WafChallengeState = {
  active: false,
  checking: false,
  triggeredAt: 0,
  lastError: '',
}

const listeners = new Set<Listener>()
const resolvedListeners = new Set<ResolvedListener>()

function emit() {
  const snapshot = { ...state }
  for (const listener of listeners) listener(snapshot)
}

export function isWafChallengeResponse(response: Pick<Response, 'status' | 'ok' | 'headers' | 'redirected' | 'url'>): boolean {
  if (response.status === 468) return true
  const contentType = (response.headers?.get?.('content-type') || '').toLowerCase()
  const isHtml = contentType.includes('text/html') || contentType.includes('application/xhtml+xml')
  if (isHtml) {
    // API endpoints never return HTML documents; HTML on 200/403/429/468 indicates a WAF challenge or block page.
    if (response.ok || response.status === 403 || response.status === 429) return true
  }
  if (response.redirected && typeof response.url === 'string' && /\/\.safeline\//i.test(response.url)) {
    return true
  }
  return false
}

export function currentWafChallenge(): WafChallengeState {
  return { ...state }
}

export function watchWafChallenge(listener: Listener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function watchWafChallengeResolved(listener: ResolvedListener): () => void {
  resolvedListeners.add(listener)
  return () => { resolvedListeners.delete(listener) }
}

export function notifyWafChallenge(): void {
  const now = Date.now()
  if (state.active && now - state.triggeredAt < 1000) return
  state = {
    active: true,
    checking: false,
    triggeredAt: now,
    lastError: '',
  }
  emit()
}

export function dismissWafChallenge(): void {
  if (!state.active) return
  state = { active: false, checking: false, triggeredAt: 0, lastError: '' }
  emit()
}

export function resolveWafChallenge(): void {
  const wasActive = state.active
  state = { active: false, checking: false, triggeredAt: 0, lastError: '' }
  emit()
  if (wasActive) {
    for (const listener of resolvedListeners) listener()
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('omp-waf-restored'))
    }
  }
}

export async function probeWafClear(fetchImpl: typeof fetch = fetch): Promise<boolean> {
  if (!state.active || state.checking) return false
  state = { ...state, checking: true, lastError: '' }
  emit()
  try {
    const response = await fetchImpl(`/api/v1/health?_waf_probe=${Date.now()}`, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
    })
    if (isWafChallengeResponse(response)) {
      state = { ...state, checking: false }
      emit()
      return false
    }
    const contentType = (response.headers?.get?.('content-type') || '').toLowerCase()
    if (response.ok && contentType.includes('application/json')) {
      resolveWafChallenge()
      return true
    }
    state = { ...state, checking: false }
    emit()
    return false
  } catch {
    state = { ...state, checking: false, lastError: '暂时无法连接服务器，请稍后重试。' }
    emit()
    return false
  }
}

export function wafVerificationUrl(): string {
  const base = typeof window !== 'undefined' ? window.location.origin : ''
  return `${base}/api/v1/health?_waf_verify=${Date.now()}`
}
