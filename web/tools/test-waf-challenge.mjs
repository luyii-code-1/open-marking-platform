import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const source = await readFile(new URL('../src/wafChallenge.ts', import.meta.url), 'utf8')
const compiled = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
}).outputText
const mod = await import('data:text/javascript;base64,' + Buffer.from(compiled).toString('base64'))

const fakeResponse = ({ status = 200, ok = status >= 200 && status < 300, contentType = 'application/json', redirected = false, url = '' } = {}) => ({
  status,
  ok,
  headers: new Headers(contentType ? { 'content-type': contentType } : {}),
  redirected,
  url,
})

// Detect SafeLine / WAF challenge responses
assert.equal(mod.isWafChallengeResponse(fakeResponse({ status: 468, contentType: 'text/html; charset=utf-8' })), true)
assert.equal(mod.isWafChallengeResponse(fakeResponse({ status: 468, contentType: '' })), true)
assert.equal(mod.isWafChallengeResponse(fakeResponse({ status: 200, contentType: 'text/html; charset=utf-8' })), true)
assert.equal(mod.isWafChallengeResponse(fakeResponse({ status: 403, contentType: 'text/html' })), true)
assert.equal(mod.isWafChallengeResponse(fakeResponse({ status: 429, contentType: 'text/html' })), true)
assert.equal(mod.isWafChallengeResponse(fakeResponse({ status: 200, contentType: 'text/plain', redirected: true, url: 'https://omp.suda288.com/.safeline/challenge' })), true)

// Normal API JSON / binary / error responses must not trigger WAF challenge
assert.equal(mod.isWafChallengeResponse(fakeResponse({ status: 200, contentType: 'application/json' })), false)
assert.equal(mod.isWafChallengeResponse(fakeResponse({ status: 204, contentType: '' })), false)
assert.equal(mod.isWafChallengeResponse(fakeResponse({ status: 401, contentType: 'application/json' })), false)
assert.equal(mod.isWafChallengeResponse(fakeResponse({ status: 403, contentType: 'application/json' })), false)
assert.equal(mod.isWafChallengeResponse(fakeResponse({ status: 429, contentType: 'application/json' })), false)
assert.equal(mod.isWafChallengeResponse(fakeResponse({ status: 200, contentType: 'application/pdf' })), false)
assert.equal(mod.isWafChallengeResponse(fakeResponse({ status: 200, contentType: 'image/png' })), false)

// Probe & auto-resolve lifecycle (requires both /version.json and /api/v1/health to clear)
let resolvedCount = 0
const unwatch = mod.watchWafChallengeResolved(() => { resolvedCount++ })
mod.notifyWafChallenge()
assert.equal(mod.currentWafChallenge().active, true)

// Still blocked when /version.json returns 468 even if /api/v1/health returns 200 JSON
const stillBlockedSite = await mod.probeWafClear(async url => (
  String(url).startsWith('/version.json')
    ? fakeResponse({ status: 468, contentType: 'text/html' })
    : fakeResponse({ status: 200, contentType: 'application/json' })
))
assert.equal(stillBlockedSite, false)
assert.equal(mod.currentWafChallenge().active, true)
assert.equal(resolvedCount, 0)

// Still blocked when /api/v1/health returns 468
const stillBlockedApi = await mod.probeWafClear(async url => (
  String(url).startsWith('/version.json')
    ? fakeResponse({ status: 200, contentType: 'application/json' })
    : fakeResponse({ status: 468, contentType: 'text/html' })
))
assert.equal(stillBlockedApi, false)
assert.equal(mod.currentWafChallenge().active, true)
assert.equal(resolvedCount, 0)

// Cleared when both static /version.json and /api/v1/health pass
const cleared = await mod.probeWafClear(async () => fakeResponse({ status: 200, contentType: 'application/json' }))
assert.equal(cleared, true)
assert.equal(mod.currentWafChallenge().active, false)
assert.equal(resolvedCount, 1)
unwatch()

// Verification URL targets site root so SafeLine handles verification directly
assert.match(mod.wafVerificationUrl(), /^\/?\?_waf_verify=\d+$/)

// Auto-expiration check, auto-reload, cooldown guard, unsaved-edits guard, and offline tolerance
const makeStorage = () => {
  const data = new Map()
  return {
    getItem: key => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)) },
    removeItem: key => { data.delete(key) },
  }
}

{
  mod.resetWafStateForTests()
  let now = 100_000
  let reloads = 0
  let fetchedUrls = []
  const storage = makeStorage()

  // Healthy JSON returns 'ok' without reload or modal
  const healthy = await mod.checkWafSessionExpired({
    now: () => now,
    storage,
    reload: () => { reloads++ },
    fetchImpl: async url => {
      fetchedUrls.push(String(url))
      return fakeResponse({ status: 200, contentType: 'application/json' })
    },
  })
  assert.equal(healthy, 'ok')
  assert.equal(reloads, 0)
  assert.equal(mod.currentWafChallenge().active, false)
  assert.match(fetchedUrls[0], /^\/version\.json\?_waf_check=/)

  // Routine throttle skips within 15s unless force: true
  now += 5_000
  const throttled = await mod.checkWafSessionExpired({
    now: () => now,
    storage,
    reload: () => { reloads++ },
    fetchImpl: async () => fakeResponse({ status: 468, contentType: 'text/html' }),
  })
  assert.equal(throttled, 'skipped')
  assert.equal(reloads, 0)

  // Clean state + SafeLine 468 on force check triggers auto-reload once
  const expiredReload = await mod.handleWafChunkLoadError({
    now: () => now,
    storage,
    reload: () => { reloads++ },
    canReload: () => true,
    fetchImpl: async () => fakeResponse({ status: 468, contentType: 'text/html' }),
  })
  assert.equal(expiredReload, 'reloading')
  assert.equal(reloads, 1)
  assert.equal(mod.currentWafChallenge().active, false)

  // Within reload cooldown (15s), another expiration falls back to modal instead of reload loop
  now += 3_000
  const cooledDown = await mod.handleWafChunkLoadError({
    now: () => now,
    storage,
    reload: () => { reloads++ },
    canReload: () => true,
    fetchImpl: async () => fakeResponse({ status: 200, contentType: 'text/html' }),
  })
  assert.equal(cooledDown, 'prompted')
  assert.equal(reloads, 1)
  assert.equal(mod.currentWafChallenge().active, true)
}

{
  mod.resetWafStateForTests()
  let reloads = 0
  const storage = makeStorage()
  // Dirty form or in-flight mutation blocks auto-reload and prompts cleanly
  const dirtyOutcome = await mod.checkWafSessionExpired({
    force: true,
    now: () => 200_000,
    storage,
    canReload: () => false,
    reload: () => { reloads++ },
    fetchImpl: async () => fakeResponse({ status: 200, contentType: 'text/plain', redirected: true, url: 'https://omp.suda288.com/.safeline/verify' }),
  })
  assert.equal(dirtyOutcome, 'prompted')
  assert.equal(reloads, 0)
  assert.equal(mod.currentWafChallenge().active, true)
}

{
  mod.resetWafStateForTests()
  let reloads = 0
  // Offline or transport failure never triggers reload or modal
  const offlineOutcome = await mod.checkWafSessionExpired({
    force: true,
    isOnline: () => false,
    reload: () => { reloads++ },
    fetchImpl: async () => { throw new Error('Should not fetch while offline') },
  })
  assert.equal(offlineOutcome, 'skipped')

  const netErrorOutcome = await mod.checkWafSessionExpired({
    force: true,
    isOnline: () => true,
    reload: () => { reloads++ },
    fetchImpl: async () => { throw new TypeError('Failed to fetch') },
  })
  assert.equal(netErrorOutcome, 'skipped')
  assert.equal(reloads, 0)
  assert.equal(mod.currentWafChallenge().active, false)
}

console.log('WAF challenge detection and recovery passed!')
