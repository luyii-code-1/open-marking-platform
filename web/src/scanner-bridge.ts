export const scannerProtocol = 'omp-scanner-4'
type NativeMessage = { data: any }
type NativeView = { postMessage: (value: unknown) => void; addEventListener: (event: string, listener: (message: NativeMessage) => void) => void }
const native = (window as unknown as { chrome?: { webview?: NativeView } }).chrome?.webview
const pending = new Map<string, { resolve: (result: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
const events = new EventTarget()

const DEFAULT_BRIDGE_PORT = 18731
const BRIDGE_PORT_KEY = 'omp-scanner-bridge-port'

export function getBridgePort(): number {
  try {
    const param = new URLSearchParams(window.location.search).get('bridgePort')
    const raw = param || localStorage.getItem(BRIDGE_PORT_KEY) || String(DEFAULT_BRIDGE_PORT)
    const parsed = Number(raw)
    if (Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65535) {
      if (param) localStorage.setItem(BRIDGE_PORT_KEY, String(parsed))
      return parsed
    }
  } catch {}
  return DEFAULT_BRIDGE_PORT
}

export function setBridgePort(port: number) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return
  try { localStorage.setItem(BRIDGE_PORT_KEY, String(port)) } catch {}
}

export function bridgeOrigin(): string {
  return `http://127.0.0.1:${getBridgePort()}`
}

export function bridgeMode(): 'webview2' | 'browser' {
  return native ? 'webview2' : 'browser'
}

export type BridgeHealth = { ok: boolean; port: number; version?: string; server?: string }

export async function probeLocalBridge(timeoutMs = 1500): Promise<BridgeHealth> {
  const port = getBridgePort()
  if (native) return { ok: true, port, version: 'webview2' }
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/health`, {
      method: 'GET',
      mode: 'cors',
      credentials: 'omit',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!resp.ok) return { ok: false, port }
    const body = await resp.json().catch(() => ({}))
    return {
      ok: body?.protocol === scannerProtocol,
      port,
      version: typeof body?.version === 'string' ? body.version : undefined,
      server: typeof body?.server === 'string' ? body.server : undefined,
    }
  } catch {
    return { ok: false, port }
  }
}

native?.addEventListener('message', ({ data }) => {
  if (data?.event === 'pendingTasks' && data.protocol === scannerProtocol) { events.dispatchEvent(new Event('pendingTasks')); return }
  if (data?.event === 'changed' && data.protocol === scannerProtocol) { events.dispatchEvent(new Event('change')); return }
  const request = pending.get(data?.id)
  if (!request) return
  pending.delete(data.id); clearTimeout(request.timer)
  if (data.ok) request.resolve(data.result)
  else request.reject(new Error(data.error || '客户端操作未完成'))
})

let bridgeSocket: WebSocket | null = null
let bridgeReconnectTimer: ReturnType<typeof setTimeout> | undefined
let listenerCount = 0

function ensureBridgeSocket() {
  if (native || listenerCount <= 0 || bridgeSocket) return
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${getBridgePort()}/events`)
    bridgeSocket = ws
    ws.onmessage = msg => {
      try {
        const data = JSON.parse(String(msg.data || '{}'))
        if (data?.event === 'pendingTasks' && data.protocol === scannerProtocol) events.dispatchEvent(new Event('pendingTasks'))
        else if (data?.event === 'changed' && data.protocol === scannerProtocol) events.dispatchEvent(new Event('change'))
      } catch {}
    }
    ws.onclose = () => {
      if (bridgeSocket === ws) bridgeSocket = null
      if (listenerCount > 0) {
        clearTimeout(bridgeReconnectTimer)
        bridgeReconnectTimer = setTimeout(ensureBridgeSocket, 2500)
      }
    }
    ws.onerror = () => {
      try { ws.close() } catch {}
    }
  } catch {}
}

function releaseBridgeSocket() {
  if (listenerCount > 0) return
  clearTimeout(bridgeReconnectTimer)
  if (bridgeSocket) {
    try { bridgeSocket.close() } catch {}
    bridgeSocket = null
  }
}

export const hasScannerHost = !!native

export async function scannerCall<T = any>(method: string, args: Record<string, unknown> = {}): Promise<T> {
  const timeout = method === 'reviewRecognition' || (method === 'connect' && (args.pairing_code || args.username)) ? 380_000 : 120_000
  if (native) {
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID(), timer = setTimeout(() => { pending.delete(id); reject(new Error('操作仍未返回，请核查客户端状态后再试')) }, timeout)
      pending.set(id, { resolve, reject, timer }); native.postMessage({ id, protocol: scannerProtocol, method, args })
    })
  }
  let resp: Response
  try {
    resp = await fetch(`${bridgeOrigin()}/rpc`, {
      method: 'POST',
      mode: 'cors',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: crypto.randomUUID(), protocol: scannerProtocol, method, args }),
      signal: AbortSignal.timeout(timeout),
    })
  } catch (err) {
    if ((err as Error)?.name === 'TimeoutError') throw new Error('操作仍未返回，请核查本地扫描插件状态后再试')
    throw new Error('未检测到本机扫描插件（请先安装并启动扫描插件后重试）')
  }
  const payload = await resp.json().catch(() => null)
  if (!payload || typeof payload !== 'object') throw new Error(`本地扫描插件返回异常（HTTP ${resp.status}）`)
  if (!payload.ok) throw new Error(payload.error || '本地扫描插件操作未完成')
  return payload.result as T
}

export function watchScanner(callback: () => void) {
  listenerCount += 1
  events.addEventListener('change', callback)
  ensureBridgeSocket()
  return () => {
    events.removeEventListener('change', callback)
    listenerCount = Math.max(0, listenerCount - 1)
    releaseBridgeSocket()
  }
}

export function watchPendingTasks(callback: () => void) {
  listenerCount += 1
  events.addEventListener('pendingTasks', callback)
  ensureBridgeSocket()
  return () => {
    events.removeEventListener('pendingTasks', callback)
    listenerCount = Math.max(0, listenerCount - 1)
    releaseBridgeSocket()
  }
}
