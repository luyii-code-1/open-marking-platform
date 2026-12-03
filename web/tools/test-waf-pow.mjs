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
console.log('PoW verifier passed: Python/WASM proof, bounded parameters, mobile and admin return routes, same-origin redirects')
