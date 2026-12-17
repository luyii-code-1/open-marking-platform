import { bjtFormatter } from './beijingTime'
import { useEffect, useRef, useState } from 'react'
import { request, requestBlob, type Template } from './api'

type ExternalTemplateAiMode = 'paper' | 'compatible' | 'edit'

export type ExternalTemplateAiSession = {
  id: string
  mode?: ExternalTemplateAiMode
  statistics?: boolean
  candidate_enabled?: boolean
  status: 'awaiting_corners' | 'awaiting_layout' | 'awaiting_paper' | 'ready' | 'applied' | 'cancelled' | 'expired'
  authorization_expires_at: number | null
  retention_until?: number
  samples: { id: string; page: number; width: number; height: number; calibrated: boolean }[]
  pages: { page: number; calibrated: boolean; laid_out: boolean; combined_count?: number; image_revision?: number }[]
  warnings?: string[]
  message?: string | null
  template_version: number
  revision: number
  template?: Template
}

export function templateAiAuthorization(session?: ExternalTemplateAiSession) {
  const expiresAt = session?.authorization_expires_at
  return expiresAt && expiresAt > Date.now() / 1000
    ? bjtFormatter({ hour: '2-digit', minute: '2-digit', hour12: false }).format(expiresAt * 1000)
    : ''
}

export function useExternalTemplateAi(path: string, templateId: string, enabled: boolean, page?: number, mode?: ExternalTemplateAiMode) {
  const [result, setResult] = useState<{ templateId: string; session?: ExternalTemplateAiSession | null; error?: string }>()
  const [preview, setPreview] = useState<{ key: string; url: string }>()
  const [refreshing, setRefreshing] = useState(false)
  const refreshSession = useRef<() => Promise<ExternalTemplateAiSession | null | undefined>>(undefined)
  const epoch = useRef(0)
  const session = result?.templateId === templateId ? result.session : undefined
  const error = result?.templateId === templateId ? result.error ?? '' : ''
  const poll = enabled && !!session && session.status !== 'cancelled' && session.status !== 'expired'
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let inFlight: Promise<ExternalTemplateAiSession | null | undefined> | undefined
    async function fetchSession() {
      const started = epoch.current
      try {
        const params = new URLSearchParams({ template_id: templateId })
        if (mode) params.set('mode', mode)
        const latest = await request<ExternalTemplateAiSession | null>(path + '?' + params, {
          signal: controller.signal, cache: 'no-store',
        })
        if (!controller.signal.aborted && started === epoch.current) {
          setResult({ templateId, session: latest })
          return latest
        }
      } catch (failure) {
        if (!controller.signal.aborted && started === epoch.current) {
          setResult(previous => ({ templateId, session: previous?.templateId === templateId ? previous.session : undefined, error: (failure as Error).message }))
          throw failure
        }
      }
    }
    function checkSession() {
      if (inFlight) return inFlight
      clearTimeout(timer)
      inFlight = fetchSession().finally(() => {
        inFlight = undefined
        if (!controller.signal.aborted && poll) timer = setTimeout(checkQuietly, 2500)
      })
      return inFlight
    }
    function checkQuietly() { void checkSession().catch(() => {}) }
    refreshSession.current = checkSession
    checkQuietly()
    window.addEventListener('focus', refreshOnFocus)
    function refreshOnFocus() {
      if (!poll || mode === 'edit') checkQuietly()
    }
    return () => {
      controller.abort()
      if (refreshSession.current === checkSession) refreshSession.current = undefined
      clearTimeout(timer)
      window.removeEventListener('focus', refreshOnFocus)
    }
  }, [enabled, path, templateId, mode, poll])

  const previewId = page && session && session.status !== 'cancelled' && session.status !== 'expired'
    && (session.revision > 0 || session.status === 'applied') && session.pages.some(item => item.page === page && item.calibrated)
    ? session.id : undefined
  const previewKey = previewId ? previewId + ':' + session?.revision + ':' + page : ''
  useEffect(() => {
    if (!enabled || !previewId) return
    const controller = new AbortController()
    let url = ''
    void requestBlob(path + '/' + previewId + '/pages/' + page, { signal: controller.signal, cache: 'no-store' }).then(blob => {
      if (controller.signal.aborted) return
      url = URL.createObjectURL(blob)
      setPreview({ key: previewKey, url })
    }).catch(failure => {
      if (!controller.signal.aborted) {
        setResult(previous => ({ templateId, session: previous?.templateId === templateId ? previous.session : undefined, error: (failure as Error).message }))
      }
    })
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [enabled, path, page, previewId, previewKey, templateId])

  async function update<T extends ExternalTemplateAiSession | null>(operation: () => Promise<T>, targetId = templateId) {
    const started = ++epoch.current
    try {
      const next = await operation()
      if (started === epoch.current) setResult({ templateId: targetId, session: next })
      return next
    } finally {
      if (started === epoch.current) ++epoch.current
    }
  }

  async function refresh() {
    const check = refreshSession.current
    if (!check) return undefined
    setRefreshing(true)
    try { return await check() }
    finally { setRefreshing(false) }
  }

  return { session, error, enabled, refresh, refreshing, preview: preview?.key === previewKey ? preview.url : undefined, update }
}
