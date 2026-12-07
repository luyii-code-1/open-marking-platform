type ScannerVariant = 'webview2' | 'plugin' | 'browser'
type UpdateKind = 'legacy_host' | 'update_available' | 'up_to_date' | 'local_newer'
  | 'checking' | 'offline' | 'unsupported_server' | 'error' | 'unconfirmed' | 'idle'

const download = '请在管理后台的「扫描台」查看对应安装包。'
const labels: Record<UpdateKind, { status: string; next?: string }> = {
  legacy_host: { status: '此版本仅支持在管理后台查看更新', next: download },
  update_available: { status: '发现新版本', next: '请在管理后台的「扫描台」下载对应安装包，完成扫描与上传后再安装。' },
  up_to_date: { status: '已是最新版本' },
  local_newer: { status: '本机版本高于服务器发布版本' },
  checking: { status: '正在检查更新…' },
  offline: { status: '待联网检查', next: '连接服务器后会自动检查更新。' },
  unsupported_server: { status: '当前服务器暂不支持版本检查', next: download },
  error: { status: '检查更新失败' },
  unconfirmed: { status: '无法确认更新', next: download },
  idle: { status: '尚未检查更新', next: '点击「检查更新」查询当前服务器。' },
}

type UpdateSnapshot = {
  variant?: ScannerVariant
  local_version?: string
  status?: 'idle' | 'checking' | 'checked' | 'unsupported' | 'error'
  available?: boolean
  latest_version?: string
  comparison?: 'update_available' | 'up_to_date' | 'local_newer' | 'unconfirmed'
  checked_at?: string
  error?: string
}

type ScannerUpdateState = {
  client_update?: UpdateSnapshot
  capabilities?: { update_check?: boolean }
  online?: boolean
  session_open?: boolean
}

function updateKind(state: ScannerUpdateState, snapshot: UpdateSnapshot, supported: boolean): UpdateKind {
  if (!supported) return 'legacy_host'
  if (!state.session_open || !state.online) return 'offline'
  switch (snapshot.status) {
    case 'checking': return 'checking'
    case 'unsupported': return 'unsupported_server'
    case 'error': return 'error'
    case 'checked': return snapshot.comparison ?? 'unconfirmed'
    default: return 'idle'
  }
}

export function summarizeScannerUpdate(state: ScannerUpdateState = {}) {
  const snapshot = state?.client_update ?? {}
  const supported = state?.capabilities?.update_check === true
  const kind = updateKind(state ?? {}, snapshot, supported)
  const copy = labels[kind]
  const variant = snapshot.variant
  const variantLabel = variant === 'plugin' ? '浏览器扫描台（本地插件）'
    : variant === 'browser' ? '浏览器扫描台'
      : variant === 'webview2' ? 'Windows 桌面版（WebView2）' : 'Windows 扫描端'
  const showResult = snapshot.status === 'checked' && Boolean(state?.online && state?.session_open)
  const latestVersion = showResult
    ? snapshot.available ? snapshot.latest_version || '未标注' : '尚未发布'
    : kind === 'checking' ? '检查中…' : '待确认'
  const showCompactBadge = kind === 'update_available'
  const detail = kind === 'unconfirmed' || kind === 'error' ? snapshot.error || '' : ''
  return {
    supported, variant, variantLabel, kind, latestVersion, showCompactBadge, detail,
    localVersion: snapshot.local_version || '',
    checking: kind === 'checking',
    statusText: showCompactBadge ? copy.status + ' ' + latestVersion : copy.status,
    nextStep: copy.next,
    checkedAt: kind === 'offline' ? '' : snapshot.checked_at || '',
  }
}
