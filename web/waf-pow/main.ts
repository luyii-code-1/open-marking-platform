import type { Challenge } from './solver'
import { returnTarget } from './returnTarget'
import './style.css'

const status = document.querySelector<HTMLParagraphElement>('#status')!
const progress = document.querySelector<HTMLProgressElement>('#progress')!
const retry = document.querySelector<HTMLButtonElement>('#retry')!
const params = new URLSearchParams(location.search)
const handoff = params.get('handoff')
const renewed = params.get('renew') === '1'
const endpoint = '/api/waf-pow/'

class VerificationError extends Error {
  constructor(message: string, readonly retryAfter = 0) { super(message) }
}

async function post<T>(action: string, body: object): Promise<T> {
  const response = await fetch(endpoint + action, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
  })
  if (response.status === 429 || response.status === 503) {
    const delay = Number(response.headers.get('Retry-After'))
    throw new VerificationError('验证服务繁忙，请稍后重试。', Number.isFinite(delay) && delay > 0 ? Math.min(120, delay) : 3)
  }
  if (!response.ok) {
    const message = response.status === 403 ? '验证未通过，请重新验证。'
      : response.status === 404 || response.status === 410
        ? (handoff ? '验证链接已失效，请让调用方重新发起验证。' : '本次验证已过期，请重试。')
        : '验证服务暂不可用，请重试。'
    throw new VerificationError(message)
  }
  return response.json()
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
      else if (data.attempted) progress.value = data.attempted
    }
    worker.onerror = () => finish('无法启动验证，请重试或更换浏览器。')
    worker.postMessage(challenge)
  })
}

async function verify() {
  retry.hidden = true
  retry.disabled = true
  progress.hidden = false
  progress.removeAttribute('value')
  status.textContent = renewed ? '登录已过期，验证后请重新登录。' : '正在准备验证，请稍候。'
  try {
    const challenge = await post<Challenge>('challenge', { client: 'browser', ...(handoff ? { handoff_id: handoff } : {}) })
    progress.max = challenge.search_space
    progress.value = 0
    const estimate = challenge.estimated_seconds === 20 ? 20 : 5
    status.textContent = renewed
      ? `登录已过期。正在验证，预计约 ${estimate} 秒，通过后请重新登录。`
      : `正在验证，预计约 ${estimate} 秒。请保持此页面打开。`
    const proof = await calculate(challenge)
    progress.value = challenge.search_space
    status.textContent = '正在确认验证结果。'
    await post('verify', { id: challenge.id, proof, client: 'browser', ...(handoff ? { handoff_id: handoff } : {}) })
    if (handoff) {
      progress.hidden = true
      status.textContent = '验证已通过，可以返回 AI 工具继续授权。'
      return
    }
    location.replace(returnTarget(params.get('next'), location.origin, location.hash))
  } catch (error) {
    progress.hidden = true
    retry.hidden = false
    retry.textContent = '重新验证'
    status.textContent = error instanceof VerificationError ? error.message : '验证暂未完成，请检查网络后重试。'
    const delay = error instanceof VerificationError ? error.retryAfter : 0
    if (delay) window.setTimeout(() => { retry.disabled = false }, delay * 1000)
    else retry.disabled = false
  }
}

retry.addEventListener('click', () => void verify())
if (handoff) {
  status.textContent = '通过验证后，发起请求的 AI 工具可以继续申请授权。如果你正在连接该工具，请开始验证。'
  progress.hidden = true
  retry.textContent = '开始验证'
  retry.hidden = false
} else {
  void verify()
}
