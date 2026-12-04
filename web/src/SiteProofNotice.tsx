import { useEffect, useState, useSyncExternalStore } from 'react'
import { ensureSiteProof, monitorSiteProof, proofState, watchProof } from './siteProof'

export function SiteProofNotice() {
  const proof = useSyncExternalStore(watchProof, proofState)
  const [, update] = useState(0)
  useEffect(monitorSiteProof, [])
  useEffect(() => {
    if (proof.state !== 'error' || proof.retryAt <= Date.now()) return
    const timer = setTimeout(() => update(value => value + 1), proof.retryAt - Date.now() + 1)
    return () => clearTimeout(timer)
  }, [proof])
  if (proof.state === 'idle') return null
  return <aside className="site-proof-notice" aria-label="安全验证">
    <div role="status"><strong>{proof.state === 'error' ? '验证未完成' : '正在进行安全验证'}</strong> {proof.message}</div>
    {proof.state === 'working' && <progress aria-label="安全验证进度" max={proof.total} value={proof.attempted}/>}
    {proof.state === 'error' && <button type="button" disabled={Date.now() < proof.retryAt}
      onClick={() => void ensureSiteProof().catch(() => {})}>重新验证</button>}
  </aside>
}
