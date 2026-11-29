import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const source = await readFile(new URL('../src/scannerUpdate.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
})
const mod = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)

// Legacy host missing capability fields -> non-crashing legacy_host summary
const legacyHost = mod.summarizeScannerUpdate({
  device_preferences: {},
  session_open: true,
  online: true,
  local_batch_groups: true,
})
assert.equal(legacyHost.supported, false)
assert.equal(legacyHost.kind, 'legacy_host')
assert.equal(legacyHost.showCompactBadge, false)

// WebView2 update available -> compact badge shown
const webviewUpdate = mod.summarizeScannerUpdate({
  session_open: true,
  online: true,
  capabilities: { update_check: true },
  client_update: {
    variant: 'webview2',
    local_version: '0.1.18',
    status: 'checked',
    checking: false,
    available: true,
    latest_version: '0.1.19',
    comparison: 'update_available',
    error: '',
  },
})
assert.equal(webviewUpdate.supported, true)
assert.equal(webviewUpdate.variant, 'webview2')
assert.equal(webviewUpdate.localVersion, '0.1.18')
assert.equal(webviewUpdate.latestVersion, '0.1.19')
assert.equal(webviewUpdate.kind, 'update_available')
assert.equal(webviewUpdate.showCompactBadge, true)

// Electron variant up-to-date
const electronSame = mod.summarizeScannerUpdate({
  session_open: true,
  online: true,
  capabilities: { update_check: true },
  client_update: {
    variant: 'electron',
    local_version: '0.1.16',
    status: 'checked',
    checking: false,
    available: true,
    latest_version: '0.1.16',
    comparison: 'up_to_date',
    error: '',
  },
})
assert.equal(electronSame.variant, 'electron')
assert.equal(electronSame.localVersion, '0.1.16')
assert.equal(electronSame.kind, 'up_to_date')
assert.equal(electronSame.showCompactBadge, false)

// Older server unsupported / network error / offline -> no compact error badge
const unsupported = mod.summarizeScannerUpdate({
  session_open: true,
  online: true,
  capabilities: { update_check: true },
  client_update: { variant: 'webview2', local_version: '0.1.18', status: 'unsupported', checking: false, available: false, error: '当前服务器版本较旧' },
})
assert.equal(unsupported.kind, 'unsupported_server')
assert.equal(unsupported.showCompactBadge, false)

const errored = mod.summarizeScannerUpdate({
  session_open: true,
  online: true,
  capabilities: { update_check: true },
  client_update: { variant: 'webview2', local_version: '0.1.18', status: 'error', checking: false, available: false, error: '检查更新超时' },
})
assert.equal(errored.kind, 'error')
assert.equal(errored.showCompactBadge, false)

const offline = mod.summarizeScannerUpdate({
  session_open: true,
  online: false,
  capabilities: { update_check: true },
  client_update: { variant: 'webview2', local_version: '0.1.18', status: 'offline', checking: false, available: false, error: '当前处于离线状态' },
})
assert.equal(offline.kind, 'offline')
assert.equal(offline.showCompactBadge, false)

// Rendering uses the host's verdict and never advertises stale results while offline.
const unconfirmed = mod.summarizeScannerUpdate({
  session_open: true, online: true, capabilities: { update_check: true },
  client_update: { status: 'checked', available: true, comparison: 'unconfirmed', latest_version: '0.1.100' },
})
assert.equal(unconfirmed.kind, 'unconfirmed')
assert.equal(unconfirmed.showCompactBadge, false)
const cachedOffline = mod.summarizeScannerUpdate({
  session_open: true, online: false, capabilities: { update_check: true },
  client_update: { status: 'checked', available: true, comparison: 'update_available', latest_version: '0.1.100' },
})
assert.equal(cachedOffline.kind, 'offline')
assert.equal(cachedOffline.showCompactBadge, false)
console.log('Scanner update presentation and compatibility checks passed')
