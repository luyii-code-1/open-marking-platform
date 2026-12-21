import { useEffect, useState } from 'react'
import { serverBuild, workerBuild, type BuildMetadata } from './buildVersion'
import { workPageActive, canPreparePwaUpdate, forceReloadClient, requestPwaUpdateNow, watchPwaUpdateState } from './pwaCoordinator'
import { settleReviewWrites } from './reviewStore'
import { hasUnsavedChanges } from './useNavigation'

const UPDATE_NOTICE_SECONDS = 5

export function BuildVersionMonitor() {
  const [committing, setCommitting] = useState(false)
  const [reloading, setReloading] = useState(false)
  const [available, setAvailable] = useState<BuildMetadata | null>(null)
  const [dismissed, setDismissed] = useState('')
  const [applying, setApplying] = useState(false)
  const [forcing, setForcing] = useState(false)
  const [notice, setNotice] = useState('')

  useEffect(() => watchPwaUpdateState(state => setCommitting(state.committing)), [])

  const [working, setWorking] = useState(workPageActive)
  useEffect(() => {
    function routeChanged() {
      setWorking(workPageActive())
      if (workPageActive()) {
        setReloading(false)
        setForcing(false)
      }
    }
    window.addEventListener('hashchange', routeChanged)
    return () => window.removeEventListener('hashchange', routeChanged)
  }, [])

  useEffect(() => {
    if (!import.meta.env.PROD) return
    let stopped = false
    let checking = false
    let checkedAt = 0
    let pending = false
    let lastPrepareAt = 0

    async function check() {
      if (checking || !navigator.onLine || document.visibilityState !== 'visible' || Date.now() - checkedAt < (pending ? 4000 : 20000)) return
      checking = true
      try {
        const remote = await serverBuild()
        const current = document.querySelector('meta[name="omp-build"]')?.getAttribute('content')
        const controller = navigator.serviceWorker?.controller
        const controlled = controller ? await workerBuild(controller).catch(() => undefined) : undefined
        if (stopped) return
        checkedAt = Date.now()
        const matches = remote.shell_version === current && (!controller || controlled === current)
        pending = !matches
        if (matches) {
          setAvailable(null)
          setNotice('')
          return
        }
        setAvailable(remote)
        const registration = await navigator.serviceWorker?.getRegistration()
        await registration?.update().catch(() => {})
        if (stopped) return
        if (registration?.installing) {
          const installing = registration.installing
          await new Promise<void>(resolve => {
            const done = () => {
              clearTimeout(waitTimer)
              installing.removeEventListener('statechange', onState)
              resolve()
            }
            const onState = () => {
              if (installing.state === 'installed' || installing.state === 'activated' || installing.state === 'redundant') done()
            }
            const waitTimer = setTimeout(done, 8000)
            if (installing.state === 'installed' || installing.state === 'activated' || installing.state === 'redundant') done()
            else installing.addEventListener('statechange', onState)
          })
          if (stopped) return
        }
        const waiting = registration?.waiting
        if (waiting) {
          const waitingVersion = await workerBuild(waiting).catch(() => undefined)
          if (!stopped && waitingVersion === remote.shell_version && canPreparePwaUpdate() && Date.now() - lastPrepareAt >= 5000) {
            lastPrepareAt = Date.now()
            waiting.postMessage({ type: 'PREPARE_UPDATE' })
            return
          }
        }
        const reloadKey = `omp-refreshed-build:${remote.shell_version}`
        if ((controlled === remote.shell_version || !controller) && current !== remote.shell_version && canPreparePwaUpdate() && !sessionStorage.getItem(reloadKey)) {
          setReloading(true)
          await settleReviewWrites()
          if (!stopped && canPreparePwaUpdate()) {
            sessionStorage.setItem(reloadKey, '1')
            window.location.reload()
          } else if (!stopped) {
            setReloading(false)
          }
        }
      } catch {
        /* Retry after connectivity recovers. */
      } finally {
        checking = false
      }
    }

    // Every application launch verifies the server build, including uncontrolled tabs.
    void check()
    const timer = setInterval(check, 4000)
    const offline = () => {
      setReloading(false)
      setApplying(false)
    }
    window.addEventListener('offline', offline)
    window.addEventListener('online', check)
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      stopped = true
      clearInterval(timer)
      window.removeEventListener('offline', offline)
      window.removeEventListener('online', check)
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [])

  async function applyNow() {
    if (!available || applying || forcing) return
    if (hasUnsavedChanges() && !window.confirm('当前页面有尚未保存的修改，立即更新将刷新页面。确定继续？')) return
    setApplying(true)
    setNotice('')
    const fallbackTimer = setTimeout(() => {
      setNotice('更新耗时较长，可稍候或点击「强制刷新」从服务端重新加载。')
    }, UPDATE_NOTICE_SECONDS * 1000)
    try {
      const result = await requestPwaUpdateNow(available.shell_version, { manual: true })
      if (result === 'committed' || result === 'reloading') {
        setReloading(true)
        return
      }
      clearTimeout(fallbackTimer)
      if (result === 'deferred') {
        setNotice('当前仍有请求正在提交，请稍后再试或点击「强制刷新」。')
      } else if (result === 'unavailable') {
        setNotice('新版资源正在同步，可稍候重试或点击「强制刷新」。')
      }
    } finally {
      clearTimeout(fallbackTimer)
      setApplying(false)
    }
  }

  async function forceNow() {
    if (forcing || !window.confirm('强制刷新将清除离线缓存并重新加载页面，未保存的修改可能丢失。确定刷新？')) return
    setForcing(true)
    setReloading(true)
    await forceReloadClient()
  }

  if (committing || reloading) {
    return <aside role="status" className="pwa-update-toast">
      <div className="pwa-update-toast-head">
        <span className="pwa-update-dot is-busy" aria-hidden="true" />
        <strong>正在切换至新版本…</strong>
      </div>
      <div className="pwa-update-toast-actions">
        <button type="button" className="pwa-update-btn" disabled={forcing} onClick={() => void forceNow()}>强制刷新</button>
      </div>
    </aside>
  }

  if (!available || dismissed === available.shell_version) return null

  return (
    <aside role="status" aria-live="polite" className="pwa-update-toast">
      <div className="pwa-update-toast-body">
        <div className="pwa-update-toast-head">
          <span className="pwa-update-dot" aria-hidden="true" />
          <strong>发现新版本</strong>
          <span className="pwa-update-ver">{available.build_number}</span>
        </div>
        <span>
          {notice || (working ? '当前处于工作区，已暂停自动更新；可随时手动更新。' : '空闲时将自动更新，也可点击立即更新。')}
        </span>
      </div>
      <div className="pwa-update-toast-actions">
        <button type="button" className="pwa-update-btn primary" disabled={applying || forcing} onClick={() => void applyNow()}>
          {applying ? '正在更新…' : '立即更新'}
        </button>
        {notice && (
          <button type="button" className="pwa-update-btn" disabled={forcing} onClick={() => void forceNow()}>
            {forcing ? '刷新中…' : '强制刷新'}
          </button>
        )}
        <button type="button" className="pwa-update-btn ghost" disabled={applying || forcing} onClick={() => setDismissed(available.shell_version)}>
          稍后
        </button>
      </div>
    </aside>
  )
}
