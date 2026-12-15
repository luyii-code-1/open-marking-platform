import { useEffect, useState } from 'react'

export function useScannerInterfaceUpdate(online: boolean, server?: string) {
  const [available, setAvailable] = useState(false)
  useEffect(() => {
    setAvailable(false)
    if (!online || !server) return
    let sameOrigin = false
    try {
      sameOrigin = new URL(server).origin === location.origin
    } catch {
      return
    }
    if (!sameOrigin) return

    const scriptSelector = 'script[type="module"][src]'
    const buildSelector = 'meta[name="omp-build"]'
    const currentScript = document.querySelector(scriptSelector)?.getAttribute('src')
    const currentBuild = document.querySelector(buildSelector)?.getAttribute('content')
    if (!currentScript && !currentBuild) return

    let active = true
    let inFlight = false
    async function check() {
      if (document.hidden || inFlight) return
      inFlight = true
      try {
        const response = await fetch(location.pathname, {
          cache: 'no-store',
          signal: AbortSignal.timeout(6000),
        })
        if (!response.ok || response.redirected) return
        const html = new DOMParser().parseFromString(await response.text(), 'text/html')
        const latestScript = html.querySelector(scriptSelector)?.getAttribute('src')
        const latestBuild = html.querySelector(buildSelector)?.getAttribute('content')
        const changed =
          (!!currentBuild && !!latestBuild && latestBuild !== currentBuild) ||
          (!!currentScript && !!latestScript && latestScript !== currentScript)
        if (active && changed) setAvailable(true)
      } catch {
        /* Keep the current workbench available offline. */
      } finally {
        inFlight = false
      }
    }

    void check()
    const timer = window.setInterval(check, 20000)
    const onFocus = () => void check()
    const onVisible = () => {
      if (!document.hidden) void check()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      active = false
      clearInterval(timer)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [online, server])
  return available
}
