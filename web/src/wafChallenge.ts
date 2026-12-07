export const WAF_CHALLENGE_CODE = 'WAF_CHALLENGE'
export const WAF_CHALLENGE_MESSAGE = '当前操作触发了安全人机验证，请完成验证后自动恢复页面。'
export const WAF_CHECK_URL = '/version.json'
export const WAF_RELOAD_STORAGE_KEY = 'omp-waf-auto-reload-at'
export const WAF_RELOAD_COOLDOWN_MS = 15_000
export const WAF_ROUTINE_MIN_INTERVAL_MS = 15_000
export const WAF_PERIODIC_INTERVAL_MS = 120_000

export type WafChallengeState = {
  active: boolean
  checking: boolean
  triggeredAt: number
  lastError: string
}

export type WafStorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export type WafRecoveryOptions = {
  canReload?: () => boolean
  reload?: () => void
  fetchImpl?: typeof fetch
  isOnline?: () => boolean
  isVisible?: () => boolean
  storage?: WafStorageLike | null
  now?: () => number
}

export type WafCheckOutcome = 'ok' | 'reloading' | 'prompted' | 'skipped'
export type WafRecoveryOutcome = 'reloading' | 'prompted'

type Listener = (state: WafChallengeState) => void
type ResolvedListener = () => void

let state: WafChallengeState = {
  active: false,
  checking: false,
  triggeredAt: 0,
  lastError: '',
}

let lastRoutineCheckAt = -Infinity
let lastReloadAt = -Infinity
let inFlightCheck: Promise<WafCheckOutcome> | null = null

const defaultConfig = (): Required<WafRecoveryOptions> => ({
  canReload: () => true,
  reload: () => {
    if (typeof window !== 'undefined') window.location.reload()
  },
  fetchImpl: typeof fetch !== 'undefined' ? fetch : (() => Promise.reject(new Error('fetch unavailable'))) as unknown as typeof fetch,
  isOnline: () => (typeof navigator === 'undefined' ? true : navigator.onLine !== false),
  isVisible: () => (typeof document === 'undefined' ? true : document.visibilityState === 'visible'),
  storage: defaultStorage(),
  now: () => Date.now(),
})

function defaultStorage(): WafStorageLike | null {
  try {
    return typeof window !== 'undefined' && window.sessionStorage ? window.sessionStorage : null
  } catch {
    return null
  }
}

let recoveryConfig: Required<WafRecoveryOptions> = defaultConfig()

const listeners = new Set<Listener>()
const resolvedListeners = new Set<ResolvedListener>()

function emit() {
  const snapshot = { ...state }
  for (const listener of listeners) listener(snapshot)
}

function mergeConfig(options?: WafRecoveryOptions): Required<WafRecoveryOptions> {
  if (!options) return recoveryConfig
  return {
    canReload: options.canReload ?? recoveryConfig.canReload,
    reload: options.reload ?? recoveryConfig.reload,
    fetchImpl: options.fetchImpl ?? recoveryConfig.fetchImpl,
    isOnline: options.isOnline ?? recoveryConfig.isOnline,
    isVisible: options.isVisible ?? recoveryConfig.isVisible,
    storage: options.storage !== undefined ? options.storage : recoveryConfig.storage,
    now: options.now ?? recoveryConfig.now,
  }
}

function isJsonResponse(response: Pick<Response, 'ok' | 'headers'>): boolean {
  const contentType = (response.headers?.get?.('content-type') || '').toLowerCase()
  return response.ok && contentType.includes('application/json')
}

function readCooldownTimestamp(storage: WafStorageLike | null): number {
  if (!storage) return 0
  try {
    const raw = storage.getItem(WAF_RELOAD_STORAGE_KEY)
    const parsed = raw ? Number(raw) : 0
    return Number.isFinite(parsed) ? parsed : 0
  } catch {
    return 0
  }
}

function writeCooldownTimestamp(storage: WafStorageLike | null, timestamp: number): void {
  if (!storage) return
  try {
    storage.setItem(WAF_RELOAD_STORAGE_KEY, String(timestamp))
  } catch {}
}

function clearExpiredCooldown(storage: WafStorageLike | null, timestamp: number): void {
  const previous = readCooldownTimestamp(storage)
  if (previous > 0 && timestamp - previous >= WAF_RELOAD_COOLDOWN_MS) {
    try {
      storage?.removeItem(WAF_RELOAD_STORAGE_KEY)
    } catch {}
  }
}

export function configureWafRecovery(options?: WafRecoveryOptions): void {
  recoveryConfig = mergeConfig(options)
}

export function resetWafStateForTests(): void {
  state = { active: false, checking: false, triggeredAt: 0, lastError: '' }
  lastRoutineCheckAt = -Infinity
  lastReloadAt = -Infinity
  inFlightCheck = null
  recoveryConfig = defaultConfig()
  listeners.clear()
  resolvedListeners.clear()
}

export function isWafChallengeResponse(response: Pick<Response, 'status' | 'ok' | 'headers' | 'redirected' | 'url'>): boolean {
  if (response.status === 468) return true
  const contentType = (response.headers?.get?.('content-type') || '').toLowerCase()
  const isHtml = contentType.includes('text/html') || contentType.includes('application/xhtml+xml')
  if (isHtml) {
    // API and JSON probes never return HTML documents; HTML on 200/403/429/468 indicates a WAF challenge or block page.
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
  const now = recoveryConfig.now()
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

export function triggerWafRecovery(options?: WafRecoveryOptions): WafRecoveryOutcome {
  const config = mergeConfig(options)
  const currentTime = config.now()
  const storedReloadAt = readCooldownTimestamp(config.storage)
  const latestReloadAt = Math.max(lastReloadAt, storedReloadAt || -Infinity)
  const withinCooldown = latestReloadAt > -Infinity && currentTime - latestReloadAt < WAF_RELOAD_COOLDOWN_MS

  if (config.isOnline() && config.canReload() && !withinCooldown) {
    lastReloadAt = currentTime
    writeCooldownTimestamp(config.storage, currentTime)
    config.reload()
    return 'reloading'
  }

  notifyWafChallenge()
  return 'prompted'
}

export async function checkWafSessionExpired(options?: WafRecoveryOptions & { force?: boolean }): Promise<WafCheckOutcome> {
  const config = mergeConfig(options)
  const force = options?.force === true

  if (!config.isOnline()) return 'skipped'
  if (state.active && !force) return 'skipped'

  const currentTime = config.now()
  if (!force && currentTime - lastRoutineCheckAt < WAF_ROUTINE_MIN_INTERVAL_MS) {
    return 'skipped'
  }

  if (inFlightCheck) return inFlightCheck

  lastRoutineCheckAt = currentTime
  inFlightCheck = (async (): Promise<WafCheckOutcome> => {
    try {
      const response = await config.fetchImpl(`${WAF_CHECK_URL}?_waf_check=${config.now()}`, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'same-origin',
        redirect: 'follow',
      })
      if (isWafChallengeResponse(response)) {
        return triggerWafRecovery(config)
      }
      if (isJsonResponse(response)) {
        clearExpiredCooldown(config.storage, config.now())
        if (state.active) resolveWafChallenge()
        return 'ok'
      }
      return 'skipped'
    } catch {
      return 'skipped'
    } finally {
      inFlightCheck = null
    }
  })()

  return inFlightCheck
}

export function handleWafChunkLoadError(options?: WafRecoveryOptions): Promise<WafCheckOutcome> {
  return checkWafSessionExpired({ ...options, force: true })
}

export function startWafExpirationMonitor(options?: WafRecoveryOptions): () => void {
  configureWafRecovery(options)
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {}
  }

  const checkRoutine = () => {
    if (recoveryConfig.isVisible() && recoveryConfig.isOnline()) {
      void checkWafSessionExpired()
    }
  }
  const handleOnline = () => {
    void checkWafSessionExpired()
  }
  const handleVisibility = () => {
    if (recoveryConfig.isVisible()) void checkWafSessionExpired()
  }
  const handlePreloadError = () => {
    void handleWafChunkLoadError()
  }

  const timer = window.setInterval(() => {
    if (recoveryConfig.isVisible() && recoveryConfig.isOnline() && !state.active) {
      void checkWafSessionExpired()
    }
  }, WAF_PERIODIC_INTERVAL_MS)

  document.addEventListener('visibilitychange', handleVisibility)
  window.addEventListener('focus', checkRoutine)
  window.addEventListener('online', handleOnline)
  window.addEventListener('vite:preloadError', handlePreloadError)

  return () => {
    window.clearInterval(timer)
    document.removeEventListener('visibilitychange', handleVisibility)
    window.removeEventListener('focus', checkRoutine)
    window.removeEventListener('online', handleOnline)
    window.removeEventListener('vite:preloadError', handlePreloadError)
  }
}

export async function probeWafClear(fetchImpl: typeof fetch = recoveryConfig.fetchImpl): Promise<boolean> {
  if (!state.active || state.checking) return false
  state = { ...state, checking: true, lastError: '' }
  emit()
  try {
    const requestInit: RequestInit = {
      method: 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
      redirect: 'follow',
    }
    const checkTime = recoveryConfig.now()
    const siteResponse = await fetchImpl(`${WAF_CHECK_URL}?_waf_probe=${checkTime}`, requestInit)
    if (isWafChallengeResponse(siteResponse) || !isJsonResponse(siteResponse)) {
      state = { ...state, checking: false }
      emit()
      return false
    }

    const apiResponse = await fetchImpl(`/api/v1/health?_waf_probe=${checkTime}`, requestInit)
    if (isWafChallengeResponse(apiResponse) || !isJsonResponse(apiResponse)) {
      state = { ...state, checking: false }
      emit()
      return false
    }

    resolveWafChallenge()
    return true
  } catch {
    state = { ...state, checking: false, lastError: '暂时无法连接服务器，请稍后重试。' }
    emit()
    return false
  }
}

export function wafVerificationUrl(): string {
  const base = typeof window !== 'undefined' ? window.location.origin : ''
  return `${base}/?_waf_verify=${Date.now()}`
}

export function isStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false
  const iosStandalone = typeof navigator !== 'undefined' && Boolean((navigator as { standalone?: boolean }).standalone)
  const mediaStandalone = typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches
  return iosStandalone || mediaStandalone
}

export function isIosStandalonePwa(): boolean {
  if (!isStandalonePwa() || typeof navigator === 'undefined') return false
  const ua = navigator.userAgent || ''
  if (/iphone|ipad|ipod/i.test(ua)) return true
  return /macintosh/i.test(ua) && (navigator.maxTouchPoints || 0) > 1
}
