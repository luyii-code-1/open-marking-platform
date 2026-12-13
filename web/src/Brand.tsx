import { useSyncExternalStore } from 'react'
import { getSiteTitle, subscribeSiteTitle } from './siteTitle'

export function useSiteTitle() {
  return useSyncExternalStore(subscribeSiteTitle, getSiteTitle)
}

export function Brand({ compact = false, login = false }: { compact?: boolean; login?: boolean }) {
  const title = useSiteTitle()
  return <div className={`brand${compact ? ' brand-collapsed' : ''}${login ? ' brand-login' : ''}`} title={title || undefined}>
    <div className="brand-logo"><img src={login ? '/branding/omp-logo.svg' : '/branding/omp-mark.svg'} alt={title || 'Open Marking Platform'} width={login ? 180 : compact ? 40 : 84} height={login ? 82 : 28} /><span className="brand-commit" aria-label="Commit ID">{__OMP_BUILD__.commit}</span></div>
    {!compact && !login && <span className="brand-name">{title || '开放阅卷平台'}</span>}
  </div>
}
