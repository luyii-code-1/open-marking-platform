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

// Probe & auto-resolve lifecycle
let resolvedCount = 0
const unwatch = mod.watchWafChallengeResolved(() => { resolvedCount++ })
mod.notifyWafChallenge()
assert.equal(mod.currentWafChallenge().active, true)

// Still blocked by 468
const blocked = await mod.probeWafClear(async () => fakeResponse({ status: 468, contentType: 'text/html' }))
assert.equal(blocked, false)
assert.equal(mod.currentWafChallenge().active, true)
assert.equal(resolvedCount, 0)

// Cleared after user completes SafeLine challenge
const cleared = await mod.probeWafClear(async () => fakeResponse({ status: 200, contentType: 'application/json' }))
assert.equal(cleared, true)
assert.equal(mod.currentWafChallenge().active, false)
assert.equal(resolvedCount, 1)
unwatch()

console.log('WAF challenge detection and recovery passed!')
