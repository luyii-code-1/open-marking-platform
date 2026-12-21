import { useMaintenanceMode } from './maintenanceMode'

type Props = {
  compact?: boolean
  onOpenSettings?: () => void
}

export function MaintenanceBanner({ compact = false, onOpenSettings }: Props) {
  const state = useMaintenanceMode()
  if (!state.enabled) return null
  return (
    <div
      className={`maintenance-banner${compact ? ' is-compact' : ''}`}
      role="status"
      aria-live="polite"
    >
      <span className="maintenance-banner-dot" aria-hidden="true" />
      <span className="maintenance-banner-text">
        <strong>维护模式 · 当前为只读状态</strong>
        {state.message ? `：${state.message}` : '（全部数据暂不可修改）'}
      </span>
      {onOpenSettings && (
        <button type="button" className="maintenance-banner-action" onClick={onOpenSettings}>
          维护设置
        </button>
      )}
    </div>
  )
}
