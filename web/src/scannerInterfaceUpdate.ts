import { useEffect, useState } from 'react'

export function useScannerInterfaceUpdate(online: boolean, server?: string) {
  const [available, setAvailable] = useState(false)
  useEffect(() => {
    setAvailable(false)
    if (!online || !server || new URL(server).origin !== location.origin) return
    const selector = 'script[type="module"][src]'
    const current = document.querySelector(selector)?.getAttribute('src')
    if (!current) return
    let active = true
    async function check() {
      if (document.hidden) return
      try {
        const response = await fetch(location.pathname, {cache:'no-store',signal:AbortSignal.timeout(6000)})
        if (!response.ok || response.redirected) return
        const html = new DOMParser().parseFromString(await response.text(),'text/html')
        const latest = html.querySelector(selector)?.getAttribute('src')
        if (active && latest) setAvailable(latest !== current)
      } catch { /* Keep the current workbench available offline. */ }
    }
    void check()
    const timer = window.setInterval(check,120000)
    return () => {active=false; clearInterval(timer)}
  },[online,server])
  return available
}
