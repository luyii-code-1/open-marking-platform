import type { Challenge } from './solver'
import { returnTarget } from './returnTarget'
import './style.css'

const verification = document.querySelector<HTMLElement>('main.verification')!
const title = document.querySelector<HTMLHeadingElement>('#title')!
const status = document.querySelector<HTMLParagraphElement>('#status')!
const progress = document.querySelector<HTMLProgressElement>('#progress')!
const retry = document.querySelector<HTMLButtonElement>('#retry')!
const params = new URLSearchParams(location.search)
const handoff = params.get('handoff')
const renewed = params.get('renew') === '1'
const endpoint = '/api/waf-pow/'

const titles = {
  idle: '安全验证',
  working: '正在验证',
  success: '验证通过',
  error: '验证未完成',
}

function show(state: keyof typeof titles, message: string) {
  verification.dataset.state = state
  title.textContent = titles[state]
  status.textContent = message
  progress.hidden = state !== 'working'
}

class VerificationError extends Error {
  constructor(message: string, readonly retryAfter = 0, readonly canRetry = true, readonly poolBusy = false) { super(message) }
}

async function post<T>(action: string, body: object): Promise<T> {
  const response = await fetch(endpoint + action, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
  })
  if (response.status === 429 || response.status === 503) {
    const delay = Number(response.headers.get('Retry-After'))
    throw new VerificationError('验证服务繁忙，请稍后重试。', Number.isFinite(delay) && delay > 0 ? Math.min(120, delay) : 3, true, response.status === 503)
  }
  if (!response.ok) {
    const failure = await response.json().catch(() => null)
    if (handoff && action === 'challenge' && (failure?.code === 'pow_expired' || response.status === 410)) {
      throw new VerificationError('验证链接已失效，请返回发起请求的应用重新验证。', 0, false)
    }
    if (failure?.code === 'pow_expired' || response.status === 410) {
      throw new VerificationError('本次验证已过期，请重试。')
    }
    throw new VerificationError(response.status === 403 ? '请重新验证。' : '验证服务暂不可用，请重试。')
  }
  return response.json()
}

async function requestChallenge() {
  for (let attempt = 0; ; attempt++) {
    try { return await post<Challenge>('challenge', {client:'browser', ...(handoff ? {handoff_id:handoff} : {})}) }
    catch (error) {
      if (!(error instanceof VerificationError) || !error.poolBusy || error.retryAfter > 8 || attempt >= 2) throw error
      show('working', '正在准备验证，请稍候。')
      await new Promise(resolve => window.setTimeout(resolve, error.retryAfter * 1000))
    }
  }
}

function calculate(challenge: Challenge) {
  return new Promise<string>((resolve, reject) => {
    const worker = new Worker(new URL('./solver.worker.ts', import.meta.url), { type: 'module' })
    const timer = window.setTimeout(() => finish('本次验证已过期，请重试。'), 110000)
    function finish(error?: string, proof?: string) {
      window.clearTimeout(timer)
      worker.terminate()
      if (error) reject(new VerificationError(error))
      else resolve(proof!)
    }
    worker.onmessage = ({ data }: MessageEvent<{ attempted?: number; proof?: string; error?: string }>) => {
      if (data.error) finish(data.error)
      else if (data.proof) finish(undefined, data.proof)
      else if (typeof data.attempted === 'number') progress.value = data.attempted
    }
    worker.onerror = () => finish('无法启动验证，请重试或更换浏览器。')
    worker.postMessage(challenge)
  })
}

async function verify() {
  retry.hidden = true
  retry.disabled = true
  progress.removeAttribute('value')
  show('working', renewed ? '登录已过期，验证后请重新登录。' : '正在连接验证服务。')
  try {
    const challenge = await requestChallenge()
    progress.max = challenge.search_space
    progress.value = 0
    const estimate = Math.max(1, Math.min(120, Math.round(challenge.estimated_seconds) || 1))
    status.textContent = renewed
      ? `通常需要约 ${estimate} 秒，完成后请重新登录。`
      : `通常需要约 ${estimate} 秒，请保持此页面打开。`
    const proof = await calculate(challenge)
    progress.removeAttribute('value')
    status.textContent = '正在确认结果。'
    await post('verify', { id: challenge.id, proof, client: 'browser', ...(handoff ? { handoff_id: handoff } : {}) })
    if (handoff) {
      show('success', '请返回发起请求的应用继续操作。')
      return
    }
    show('success', renewed ? '验证完成后请重新登录。' : '正在返回原页面。')
    location.replace(returnTarget(params.get('next'), location.origin, location.hash))
  } catch (error) {
    const failure = error instanceof VerificationError ? error : new VerificationError('请检查网络后重试。')
    show('error', failure.message)
    if (!failure.canRetry) return
    retry.hidden = false
    retry.textContent = '重新验证'
    if (failure.retryAfter) window.setTimeout(() => { retry.disabled = false }, failure.retryAfter * 1000)
    else retry.disabled = false
  }
}

retry.addEventListener('click', () => void verify())
if (handoff) {
  show('idle', '确认是你发起的连接请求后，请开始验证。通过后，应用可以继续连接。')
  retry.textContent = '开始验证'
  retry.hidden = false
} else {
  void verify()
}
