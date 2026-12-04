import { returnTarget } from './returnTarget'
import { VerificationError, verifyBrowser, verifySiteAccess, type ProofProgress } from './verifyBrowser'
import './style.css'

const verification = document.querySelector<HTMLElement>('main.verification')!
const title = document.querySelector<HTMLHeadingElement>('#title')!
const status = document.querySelector<HTMLParagraphElement>('#status')!
const progress = document.querySelector<HTMLProgressElement>('#progress')!
const retry = document.querySelector<HTMLButtonElement>('#retry')!
const params = new URLSearchParams(location.search)
const handoff = params.get('handoff')

const titles = { idle: '安全验证', working: '正在验证', success: '验证通过', error: '验证未完成' }
function show(state: keyof typeof titles, message: string) {
  verification.dataset.state = state
  title.textContent = titles[state]
  if (status.textContent !== message) status.textContent = message
  progress.hidden = state !== 'working'
}

async function verify() {
  retry.hidden = true
  retry.disabled = true
  try {
    show('working', '正在检查安全验证状态。')
    const createWorker = () => new Worker(new URL('./solver.worker.ts', import.meta.url), { type: 'module' })
    const report = (event: ProofProgress) => {
      show('working', event.message)
      if (event.total) {
        progress.max = event.total
        progress.value = event.attempted ?? 0
      } else progress.removeAttribute('value')
    }
    if (handoff) {
      await verifyBrowser(createWorker, report, handoff)
      show('success', '请返回发起请求的应用继续操作。')
      return
    }
    await verifySiteAccess(createWorker, report)
    show('success', '正在返回原页面。')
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
