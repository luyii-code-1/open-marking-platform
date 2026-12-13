import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import ts from 'typescript'

const source = {}
for (const name of ['examNavigation', 'mobilePlatform', 'activityPage', 'useAccountActivity']) {
  const file = new URL('../src/' + name + '.ts', import.meta.url)
  source[name] = ts.transpileModule(await readFile(file, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
}
function load(name, imports = {}, globals = {}) {
  const exports = {}
  vm.runInNewContext(source[name], { exports, require: key => imports[key], URLSearchParams, ...globals })
  return exports
}
const navigation = load('examNavigation')
const platform = load('mobilePlatform', { './examNavigation': navigation, react: {} })
const pages = load('activityPage')
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4})-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/

function events() {
  const listeners = new Map()
  return {
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: (name, fn) => { if (listeners.get(name) === fn) listeners.delete(name) },
    fire: (name, isTrusted = false) => listeners.get(name)?.({ isTrusted }),
    count: () => listeners.size,
  }
}

function newDocument() {
  const timers = new Map(), messages = [], ref = { current: null }
  let now = 0, effect, stop
  const doc = { ...events(), visibilityState: 'visible' }
  const nav = { onLine: true }
  const add = (fn, delay) => { timers.set(fn, delay); return fn }
  const win = {
    ...events(), location: { hash: '' }, setTimeout: add, setInterval: add,
    clearInterval: id => timers.delete(id), clearTimeout: id => timers.delete(id),
  }
  const api = { token: 'first', currentToken: () => api.token }
  const { useAccountActivity } = load('useAccountActivity', {
    './api': api, './mobilePlatform': platform, './activityPage': pages,
    react: { useEffect: fn => { effect = fn }, useRef: () => ref },
  }, {
    window: win, document: doc, navigator: nav, crypto: webcrypto, AbortSignal, Date: { now: () => now },
    fetch: async (path, options) => {
      messages.push({ path, options, ...JSON.parse(options.body) })
      return { ok: false, status: 401 }
    },
  })
  function visit(hash, token = api.token, mode = 'desktop') {
    stop?.()
    win.location.hash = hash
    useAccountActivity(token, 'teacher', navigation.readLocation(hash), mode)
    stop = effect()
  }
  function advance(ms = 0) {
    now += ms
    for (const [fn, delay] of timers) {
      if (delay > ms) continue
      if (!delay) timers.delete(fn)
      fn()
    }
  }
  return { messages, visit, advance, win, doc, nav, api, last: () => messages.at(-1), timers }
}

const { messages, visit, advance, win, doc, nav, api, last, timers } = newDocument()
visit('#/dashboard', '')
advance()
visit('#/settings/title')
advance()
assert.equal(messages.length, 0, 'Login and pending redirects are excluded')
visit('#/dashboard')
visit('#/dashboard')
advance()
assert.equal(messages.length, 1, 'Only the retained StrictMode mount sends a visit')
const first = last()
assert.equal(first.path, '/api/v1/telemetry/activity')
assert.equal(first.options.headers.Authorization, 'Bearer first')
assert.equal(first.options.keepalive, true)
assert.equal(first.options.method, 'POST')
assert.match(first.tab, uuid)
assert.match(first.visit, uuid)
assert.equal(first.idle_ms, null)
assert.equal(first.view, 'dashboard')
assert.equal(first.state, 'visible')
assert.equal(first.pwa, false)
win.fire('pageshow')
doc.fire('keydown', false)
advance(29_999)
assert.equal(messages.length, 1)
doc.fire('keydown', true)
doc.fire('input', true)
assert.equal(messages.length, 2, 'Only the first trusted interaction wakes an idle tab')
assert.equal(last().idle_ms, 0)
advance(30_000)
assert.equal(last().idle_ms, 30_000)
assert.equal(last().visit, first.visit)
doc.visibilityState = 'hidden'
doc.fire('visibilitychange')
doc.fire('click', true)
advance(30_000)
assert.equal(last().state, 'hidden')
assert.equal(last().idle_ms, 60_000)
doc.visibilityState = 'visible'
doc.fire('visibilitychange')
assert.equal(last().state, 'visible')
assert.equal(last().idle_ms, 60_000)
advance(30_000)
doc.fire('wheel', true)
assert.equal(last().idle_ms, 0)
nav.standalone = true
visit('#/dashboard', api.token, 'mobile')
advance(123)
assert.equal(last().tab, first.tab)
assert.notEqual(last().visit, first.visit)
assert.equal(last().view, 'marking')
assert.equal(last().platform, 'mobile')
assert.equal(last().pwa, true)
assert.equal(last().idle_ms, 123)
const mobileVisit = last().visit
win.fire('pagehide')
assert.equal(last().state, 'closed')
const closedCount = messages.length
doc.fire('visibilitychange')
advance(30_000)
assert.equal(messages.length, closedCount)
win.fire('pageshow')
assert.equal(last().visit, mobileVisit)
assert.equal(last().state, 'visible')
nav.onLine = false
const onlineCount = messages.length
visit('#/assistant-oauth?code=BCDF-GHJK')
advance(30_000)
assert.equal(messages.length, onlineCount)
nav.onLine = true
win.fire('online')
assert.equal(last().view, 'assistant-oauth')
assert.deepEqual(last().refs, {})
assert.doesNotMatch(last().options.body, /BCDF|code|first|#\//)
api.token = 'second'
advance(30_000)
assert.equal(messages.length, onlineCount + 1, 'A retired session cannot send another event')
visit('#/account')
advance()
assert.equal(last().idle_ms, null)
assert.equal(last().options.headers.Authorization, 'Bearer second')
assert.ok(messages.every((entry, index) => entry.seq === index + 1))
visit('#/login', '')
assert.equal(doc.count() + win.count() + timers.size, 0)
const other = newDocument()
other.visit('#/dashboard')
other.advance()
assert.notEqual(other.last().tab, first.tab)
console.log('Account activity passed: routing, isolated tabs and users, trusted activity, visibility and reconnection')
