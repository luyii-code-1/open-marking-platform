import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const html = await readFile(new URL('../index.html', import.meta.url), 'utf8')
const original = html.match(/<title>([^<]+)<\/title>/)[1]
const startup = { textContent: '' }
globalThis.document = { title: original, querySelector: () => startup }
globalThis.window = new EventTarget()
const cache = new Map([['omp-site-title', '已缓存的站点']])
globalThis.localStorage = {
  getItem: key => cache.get(key),
  setItem: (key, value) => cache.set(key, value),
  removeItem: key => cache.delete(key),
}
const source = await readFile(new URL('../src/siteTitle.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, { compilerOptions: {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022,
} })
const site = await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'))
let resolveStartup
globalThis.fetch = () => new Promise(resolve => { resolveStartup = resolve })
let brand
const unsubscribe = site.subscribeSiteTitle(() => { brand = site.getSiteTitle() })
site.initSiteTitle()
assert.equal(document.title, '已缓存的站点')
assert.equal(brand, document.title)
const saved = '第一中学 · <阅卷> & 教研'
site.applySiteTitle(saved)
resolveStartup(Response.json({ title: '旧值' }))
await new Promise(resolve => setImmediate(resolve))
assert.equal(document.title, saved)
assert.equal(startup.textContent, saved)
assert.equal(brand, saved)
assert.equal(cache.get('omp-site-title'), saved)
globalThis.fetch = async () => { throw new Error('offline') }
await site.refreshSiteTitle()
assert.equal(document.title, saved)
globalThis.fetch = async () => Response.json({ title: '' })
await site.refreshSiteTitle()
assert.equal(brand, '')
assert.equal(document.title, original)
assert.equal(startup.textContent, '开放阅卷平台')
assert.equal(cache.has('omp-site-title'), false)
unsubscribe()
console.log('Site title passed: cached startup, save, late read, offline fallback and reset')
