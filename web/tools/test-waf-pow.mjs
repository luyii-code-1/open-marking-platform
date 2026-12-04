import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

async function load(name) {
  const source = await readFile(new URL('../waf-pow/' + name + '.ts', import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  })
  const linked = outputText.replace("'hash-wasm'", JSON.stringify(import.meta.resolve('hash-wasm')))
  return import('data:text/javascript;base64,' + Buffer.from(linked).toString('base64'))
}

const [solver, navigation] = await Promise.all([load('solver'), load('returnTarget')])
// Generated independently with Python cryptography Argon2id and hashlib.
const challenge = {
  id: 'fixture',
  salt: '00112233445566778899aabbccddeeff',
  target: 'e494525ec395289b9a3efc8a3a882993ccebef7f727f91a8889489b4a66ea63f',
  memory_kib: 32768,
  time_cost: 2,
  parallelism: 1,
  search_space: 2,
  estimated_seconds: 5,
}
assert.equal(await solver.solveChallenge(challenge, () => {}),
  'c01b714bfbf294ec9c589ddcb7db3225511ffa0c2ba6ebbebd61158a020cffae')
await assert.rejects(solver.solveChallenge({ ...challenge, memory_kib: 70000 }, () => {}), /验证参数/)

const { returnTarget } = navigation
const origin = 'https://marking.test'
assert.equal(returnTarget('/?platform=mobile', origin, '#/marking/abc'), origin + '/?platform=mobile#/marking/abc')
assert.equal(returnTarget('/#/http-guard/logs', origin, '#/legacy'), origin + '/#/http-guard/logs')
for (const value of ['//external.test/', '/\\external.test', '/api/waf-pow/?next=%2f', 'https://external.test/']) {
  assert.equal(returnTarget(value, origin, ''), origin + '/')
}
assert.equal(new URL(returnTarget('/.//external.test/', origin, '')).origin, origin)

const { verifySiteAccess } = await load('verifyBrowser')
const nativeFetch = globalThis.fetch, navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
let passed = false, acceptCookies = true, expireFirst = true, issued = 0, attempts = 0
const newWorker = () => ({ terminate() {}, postMessage() { queueMicrotask(() => this.onmessage({ data: { proof: 'fixture' } })) } })
try {
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} })
  globalThis.fetch = async path => {
    if (path.endsWith('/status')) return Response.json(passed ? { status: 'passed', expires_in: 43200 } : { status: 'required', expires_in: 0 })
    if (path.endsWith('/challenge')) { issued++; return Response.json({ ...challenge, expires_in: 300 }) }
    assert.ok(path.endsWith('/verify'))
    attempts++
    if (expireFirst) { expireFirst = false; return Response.json({ code: 'pow_expired' }, { status: 403 }) }
    passed = acceptCookies
    return Response.json({ status: 'passed', expires_in: 43200 })
  }
  assert.equal((await verifySiteAccess(newWorker, () => {})).expires_in, 43200)
  assert.equal(issued, 2); assert.equal(attempts, 2, 'An expired computation is replaced with a fresh challenge')
  await verifySiteAccess(newWorker, () => {})
  assert.equal(issued, 2, 'A usable clearance is reused')
  passed = false
  navigator.locks = { request: async (_name, _options, run) => { passed = true; return run() } }
  assert.equal((await verifySiteAccess(newWorker, () => {})).status, 'passed')
  assert.equal(issued, 2, 'A tab reuses the clearance set by the holder of the browser lock')
  delete navigator.locks
  passed = false; acceptCookies = false
  await assert.rejects(verifySiteAccess(newWorker, () => {}), /Cookie/)
} finally {
  globalThis.fetch = nativeFetch
  if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor)
  else delete globalThis.navigator
}
console.log('PoW verifier passed: Python/WASM proof, expiry recovery, cookie confirmation, cross-tab reuse and return routes')
