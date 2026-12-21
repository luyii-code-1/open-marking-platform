import { workerBuild } from './buildVersion'
import { lockReviewUpdate, settleReviewWrites } from './reviewStore'
import { hasUnsavedChanges } from './useNavigation'
import { isWorkPage, canAutomaticallyUpdate, hasPendingMutations, watchMutations } from './updatePolicy'

let committing = false
let prepareTimer: ReturnType<typeof setTimeout> | undefined
let lastActivity = 0
let preparing: { source: ServiceWorker | null; requestId: string } | undefined
const editedForms = new Set<HTMLFormElement>()
const stateListeners = new Set<(state: { committing: boolean; aborted: boolean }) => void>()

function emitState(aborted = false) {
  for (const listener of stateListeners) listener({ committing, aborted })
}

export function watchPwaUpdateState(listener: (state: { committing: boolean; aborted: boolean }) => void) {
  stateListeners.add(listener)
  listener({ committing, aborted: false })
  return () => {
    stateListeners.delete(listener)
  }
}

function cancelPreparation() {
  if (!preparing || committing) return
  preparing.source?.postMessage({ type: 'UPDATE_CANCEL', requestId: preparing.requestId })
  preparing = undefined
  clearTimeout(prepareTimer)
  lockReviewUpdate(false)
}

export const workPageActive = () => isWorkPage(window.location.hash)

window.addEventListener('hashchange', () => {
  lastActivity = Date.now()
  if (!workPageActive()) return
  if (committing) {
    committing = false
    lockReviewUpdate(false)
    emitState(true)
  }
  cancelPreparation()
})

export function canPreparePwaUpdate() {
  if (workPageActive()) return false
  for (const form of editedForms) if (!form.isConnected) editedForms.delete(form)
  const focused = document.activeElement as HTMLElement | null
  const editing = !!focused && (focused.matches('input,textarea,select,[role="textbox"]') || focused.isContentEditable)
  return canAutomaticallyUpdate({
    now: Date.now(),
    lastActivity,
    editing,
    mutating: hasPendingMutations(),
    dirty: hasUnsavedChanges() || editedForms.size > 0,
  })
}

function activity(event: Event) {
  lastActivity = Date.now()
  cancelPreparation()
  if (event.type === 'input' || event.type === 'change') {
    const form = (event.target as HTMLElement | null)?.closest?.('form')
    if (form) editedForms.add(form)
  }
}

function clearForm(event: Event) {
  const form = event.target instanceof HTMLFormElement ? event.target : (event.target as HTMLElement | null)?.closest?.('form')
  if (form) editedForms.delete(form)
}

for (const name of ['pointerdown', 'keydown', 'input', 'change']) window.addEventListener(name, activity, { capture: true, passive: true })
for (const name of ['submit', 'reset']) window.addEventListener(name, clearForm, { capture: true, passive: true })
watchMutations(cancelPreparation)

export function reportPwaReady() {
  navigator.serviceWorker?.controller?.postMessage({
    type: 'CLIENT_READY',
    build: document.querySelector('meta[name="omp-build"]')?.getAttribute('content'),
  })
}

async function waitForInstalled(worker: ServiceWorker): Promise<void> {
  if (worker.state === 'installed' || worker.state === 'activated' || worker.state === 'redundant') return
  await new Promise<void>(resolve => {
    const timer = setTimeout(() => {
      worker.removeEventListener('statechange', onChange)
      resolve()
    }, 8000)
    function onChange() {
      if (worker.state === 'installed' || worker.state === 'activated' || worker.state === 'redundant') {
        clearTimeout(timer)
        worker.removeEventListener('statechange', onChange)
        resolve()
      }
    }
    worker.addEventListener('statechange', onChange)
  })
}

export async function requestPwaUpdateNow(expectedVersion?: string, options?: { manual?: boolean }): Promise<'committed' | 'deferred' | 'reloading' | 'unavailable'> {
  const manual = Boolean(options?.manual)
  if (!manual && (workPageActive() || hasUnsavedChanges() || hasPendingMutations())) return 'deferred'
  if (manual && hasPendingMutations()) return 'deferred'
  await settleReviewWrites()
  if (!('serviceWorker' in navigator)) {
    if (!manual && workPageActive()) return 'deferred'
    window.location.reload()
    return 'reloading'
  }
  const registration = await navigator.serviceWorker.getRegistration()
  if (!registration) {
    if (!manual && workPageActive()) return 'deferred'
    window.location.reload()
    return 'reloading'
  }
  await registration.update().catch(() => {})
  if (registration.installing) await waitForInstalled(registration.installing)
  const waiting = registration.waiting
  if (waiting) {
    if (expectedVersion) {
      const version = await workerBuild(waiting).catch(() => '')
      if (version && version !== expectedVersion) return 'unavailable'
    }
    if (!manual && workPageActive()) return 'deferred'
    lastActivity = 0
    editedForms.clear()
    if (manual) {
      waiting.postMessage({ type: 'SKIP_WAITING' })
      window.location.reload()
      return 'reloading'
    }
    const outcome = new Promise<'committed' | 'deferred'>(resolve => {
      const timer = setTimeout(() => {
        unwatch()
        resolve('deferred')
      }, 9500)
      const unwatch = watchPwaUpdateState(state => {
        if (state.committing) {
          clearTimeout(timer)
          unwatch()
          resolve('committed')
        } else if (state.aborted) {
          clearTimeout(timer)
          unwatch()
          resolve('deferred')
        }
      })
    })
    waiting.postMessage({ type: 'PREPARE_UPDATE' })
    return await outcome
  }
  if (!manual && workPageActive()) return 'deferred'
  window.location.reload()
  return 'reloading'
}

export async function forceReloadClient(): Promise<void> {
  try {
    await settleReviewWrites()
  } catch {}
  try {
    if ('caches' in window) {
      const keys = await caches.keys()
      await Promise.all(keys.filter(key => key.startsWith('omp-shell-')).map(key => caches.delete(key)))
    }
  } catch {}
  try {
    if (workPageActive()) return
    if ('serviceWorker' in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations()
      await Promise.all(registrations.map(reg => reg.unregister()))
    }
  } catch {}
  if (!workPageActive()) window.location.reload()
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', event => {
    const value = event.data
    if (value?.type === 'CHECK_UPDATE') {
      if (!canPreparePwaUpdate()) {
        ;(event.source as ServiceWorker | null)?.postMessage({ type: 'UPDATE_READY', requestId: value.requestId, ready: false })
        return
      }
      preparing = { source: event.source as ServiceWorker | null, requestId: value.requestId }
      lockReviewUpdate(true)
      clearTimeout(prepareTimer)
      prepareTimer = setTimeout(cancelPreparation, 12000)
      void settleReviewWrites()
        .then(() => {
          ;(event.source as ServiceWorker | null)?.postMessage({
            type: 'UPDATE_READY',
            requestId: value.requestId,
            ready: preparing?.requestId === value.requestId && canPreparePwaUpdate(),
          })
        })
        .catch(() => (event.source as ServiceWorker | null)?.postMessage({ type: 'UPDATE_READY', requestId: value.requestId, ready: false }))
    } else if (value?.type === 'UPDATE_ABORTED') {
      clearTimeout(prepareTimer)
      lockReviewUpdate(false)
      committing = false
      preparing = undefined
      emitState(true)
    } else if (value?.type === 'UPDATE_COMMIT') {
      clearTimeout(prepareTimer)
      if (workPageActive()) { cancelPreparation(); return }
      committing = true
      preparing = undefined
      emitState(false)
    }
  })
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (committing && !workPageActive()) location.reload()
    else if (committing) { committing = false; lockReviewUpdate(false); emitState(true) }
    else reportPwaReady()
  })
  reportPwaReady()
}
