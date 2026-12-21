import { useSyncExternalStore } from 'react'

export type MaintenanceState = {
  enabled: boolean
  message: string
  env_locked: boolean
  db_enabled?: boolean
  updated_at?: number | null
  updated_by_name?: string
}

const DEFAULT_STATE: MaintenanceState = {
  enabled: false,
  message: '',
  env_locked: false,
}

const listeners = new Set<() => void>()
let state: MaintenanceState = DEFAULT_STATE
let revision = 0

export const getMaintenanceState = () => state

export function subscribeMaintenance(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useMaintenanceMode(): MaintenanceState {
  return useSyncExternalStore(subscribeMaintenance, getMaintenanceState, () => DEFAULT_STATE)
}

export function applyMaintenanceState(next: Partial<MaintenanceState>) {
  revision++
  const merged: MaintenanceState = {
    enabled: Boolean(next.enabled),
    message: typeof next.message === 'string' ? next.message.trim() : '',
    env_locked: Boolean(next.env_locked),
    db_enabled: typeof next.db_enabled === 'boolean' ? next.db_enabled : undefined,
    updated_at: typeof next.updated_at === 'number' ? next.updated_at : null,
    updated_by_name: typeof next.updated_by_name === 'string' ? next.updated_by_name : '',
  }
  if (
    merged.enabled === state.enabled
    && merged.message === state.message
    && merged.env_locked === state.env_locked
    && merged.updated_at === state.updated_at
    && merged.updated_by_name === state.updated_by_name
  ) {
    return
  }
  state = merged
  for (const notify of listeners) notify()
}

export async function refreshMaintenanceMode() {
  const sequence = ++revision
  try {
    const response = await fetch('/api/v1/public/maintenance', {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) return
    const result = (await response.json()) as Partial<MaintenanceState>
    if (sequence === revision && typeof result.enabled === 'boolean') {
      applyMaintenanceState(result)
    }
  } catch {
    // Keep the current state when offline or unreachable.
  }
}

export function initMaintenanceMode() {
  void refreshMaintenanceMode()
  window.addEventListener('online', () => { void refreshMaintenanceMode() })
}
