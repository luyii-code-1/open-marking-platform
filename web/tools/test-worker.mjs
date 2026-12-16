import assert from 'node:assert/strict'
import vm from 'node:vm'
import path from 'node:path'
import {readFile} from 'node:fs/promises'

const origin='https://marking.test',root=path.resolve('dist'),handlers=new Map(),stores=new Map()
let offline=false,proxyResponse='',skipped=0,claimed=0
let clients=[],replies=new Map(),messages=[]
const key=request=>new URL(typeof request==='string'?request:request.url,origin).pathname
const freezeResponse=response=>{
  if(!(response instanceof Response))return response
  return {pending:response.arrayBuffer().then(buf=>({body:Buffer.from(buf),status:response.status,headers:[...response.headers.entries()]}))}
}
async function materialize(entry){
  const saved=entry.pending?await entry.pending:entry
  return new Response(saved.body,{status:saved.status,headers:saved.headers})
}
const caches={
  async keys(){return [...stores.keys()]},
  async delete(name){return stores.delete(name)},
  async open(name){
    if(!stores.has(name))stores.set(name,new Map())
    const data=stores.get(name)
    return {
      async addAll(urls){
        if(offline&&urls.length)throw new TypeError('Shell request failed')
        if(proxyResponse==='unavailable'&&urls.length)throw new TypeError('Upstream request failed')
        if(proxyResponse==='200html'&&urls.length){
          for(const url of urls)data.set(key(url),freezeResponse(new Response('<html>Unexpected page</html>',{status:200,headers:{'Content-Type':'text/html; charset=utf-8'}})))
          return
        }
        for(const url of urls)data.set(key(url),{body:await readFile(path.join(root,key(url))),status:200,headers:[]})
      },
      async match(request){
        const k=key(request),entry=data.get(k)
        if(!entry)return undefined
        const wrapped=entry instanceof Response?freezeResponse(entry):entry
        if(wrapped!==entry)data.set(k,wrapped)
        return materialize(wrapped)
      },
      async put(request,response){data.set(key(request),freezeResponse(response))},
      async delete(request){return data.delete(key(request))},
    }
  },
}
// The app must neither read nor delete an unrelated app's cache.
stores.set('unrelated',new Map([['/index.html',new Response('other app')]]))
stores.set('omp-shell-old',new Map([['/assets/previous.js',new Response('previous-version')]]))
stores.set('omp-shell-older',new Map())
stores.set('omp-review-private',new Map())
const self={location:{origin},addEventListener:(name,callback)=>handlers.set(name,callback),clients:{async claim(){claimed++},async matchAll(){return clients}},async skipWaiting(){skipped++}}
const context=vm.createContext({self,caches,URL,Response,setTimeout:(f,ms)=>setTimeout(f,Math.min(ms,50)),clearTimeout,fetch:async request=>{
  if(offline)throw new TypeError('offline')
  if(proxyResponse==='unavailable')return new Response('<html>Upstream error</html>',{status:503,headers:{'Content-Type':'text/html'}})
  if(proxyResponse==='200html')return new Response('<!doctype html><html><body>Unexpected HTML</body></html>',{status:200,headers:{'Content-Type':'text/html; charset=utf-8'}})
  return new Response(`network:${key(request)}`)
}})
vm.runInContext(await readFile(path.join(root,'worker.js'),'utf8'),context)
async function event(name,value={}) {
  const waits=[];let response
  handlers.get(name)({...value,waitUntil:promise=>waits.push(promise),respondWith:promise=>{response=Promise.resolve(promise)}})
  await Promise.all(waits)
  return response
}
await event('install')
assert.equal(skipped,0,'Installing an update must not activate it before readiness')
const current=(await caches.keys()).find(name=>stores.get(name)?.has('/index.html')&&name.startsWith('omp-shell-'))
assert.ok(current)
const manifest=JSON.parse(await readFile(path.join(root,'.vite/manifest.json'),'utf8'))
const indexHtml=await readFile(path.join(root,'index.html'),'utf8')
assert.match(indexHtml,/<main class="omp-start"/)
assert.doesNotMatch(indexHtml,/<link[^>]+rel="stylesheet"/,'The initial HTML frame should not wait for external CSS')
const entrypoints=['index.html',manifest['index.html'].dynamicImports.find(key=>manifest[key].name==='main')]
const dependencies=new Set()
function checkHints(key){
  if(dependencies.has(key))return
  dependencies.add(key)
  const chunk=manifest[key]
  for(const url of [chunk.file,...chunk.css||[]])assert.ok(indexHtml.includes('"/'+url+'"'),'Missing startup resource hint for '+url)
  for(const imported of chunk.imports||[])checkHints(imported)
}
entrypoints.forEach(checkHints)
const assetFor=name=>'/'+Object.values(manifest).find(chunk=>chunk.name===name&&chunk.isDynamicEntry).file
const reviewAssets=['AuthenticatedApp','ReviewTasks','Marking','MobileTeacherApp'].map(assetFor)
const adminAsset=assetFor('SiteTraffic')
for(const url of [...reviewAssets,adminAsset])assert.ok(!stores.get(current).has(url),'Anonymous install fetched '+url)
await event('activate')
assert.equal(claimed,1);assert.ok(stores.has('unrelated'));assert.ok(stores.has('omp-shell-old'),'Old shell must remain while old windows are open')
for(const request of [
  {url:origin+'/api/v1/results?group_id=x',method:'GET',mode:'cors'},
  {url:origin+'/api/v1/tasks/x/score',method:'POST',mode:'cors'},
  {url:origin+'/api/v1/archive-download/secret',method:'GET',mode:'navigate'},
  {url:origin+'/api/card/v1/templates/versions',method:'GET',mode:'cors'},
  ...['/docs','/redoc','/openapi.json'].map(path=>({url:origin+path,method:'GET',mode:'navigate'})),
  {url:'https://external.test/index.html',method:'GET',mode:'cors'},
])assert.equal(await event('fetch',{request}),undefined,'Private/API/cross-origin requests must bypass the worker')
const onlinePage=await event('fetch',{request:{url:origin+'/',method:'GET',mode:'navigate'}})
assert.equal(await onlinePage.text(),'network:/','Online navigation must reach the site')
offline=true
const page=await event('fetch',{request:{url:origin+'/',method:'GET',mode:'navigate'}})
assert.match(await page.text(),/Open Marking Platform/)
const asset=[...stores.get(current).keys()].find(name=>name.endsWith('.js'))
assert.ok(asset)
assert.ok((await event('fetch',{request:{url:origin+asset,method:'GET',mode:'cors'}})).ok)
assert.equal(await event('fetch',{request:{url:origin+asset+'?private=1',method:'GET',mode:'cors'}}),undefined)
assert.ok(![...stores.get(current).keys()].some(url=>url.startsWith('/api/')))
offline=false
assert.ok((await event('fetch',{request:{url:origin+adminAsset,method:'GET',mode:'cors'}})).ok)
offline=true
assert.ok((await event('fetch',{request:{url:origin+adminAsset,method:'GET',mode:'cors'}})).ok,'Visited routes should be available offline')
offline=false
await event('message',{data:{type:'PREPARE_REVIEW_SHELL'}})
offline=true
for(const url of reviewAssets)assert.ok(stores.get(current).has(url),'Offline review dependency missing: '+url)
await event('message',{data:{type:'OTHER'}});assert.equal(skipped,0)
function client(id){return {id,url:origin+'/',postMessage(data){messages.push({id,...data});if(data.type==='CHECK_UPDATE'&&replies.has(id))queueMicrotask(()=>void event('message',{source:{id},data:{type:'UPDATE_READY',requestId:data.requestId,ready:replies.get(id)}}))}}}
clients=[client('one'),client('two')];replies.set('one',true);replies.set('two',false)
await event('message',{source:client('one'),data:{type:'PREPARE_UPDATE'}})
assert.equal(skipped,0);assert.ok(messages.some(m=>m.type==='UPDATE_ABORTED'))
messages=[];replies.delete('two')
const preparing=event('message',{source:client('one'),data:{type:'PREPARE_UPDATE'}})
await new Promise(resolve=>setTimeout(resolve,0))
const requestId=messages.find(m=>m.type==='CHECK_UPDATE').requestId
await event('message',{source:{id:'one'},data:{type:'UPDATE_CANCEL',requestId}})
await preparing
assert.equal(skipped,0,'A ready window resuming work must cancel the pending update')
assert.ok(messages.some(m=>m.type==='UPDATE_ABORTED'))
messages=[];replies.set('two',true)
await event('message',{source:client('one'),data:{type:'PREPARE_UPDATE'}})
assert.equal(skipped,1);assert.equal(messages.filter(m=>m.type==='UPDATE_COMMIT').length,2)
replies.delete('two');messages=[]
await event('message',{source:client('one'),data:{type:'PREPARE_UPDATE'}})
assert.equal(skipped,1,'Non-responsive windows must prevent update');assert.ok(messages.some(m=>m.type==='UPDATE_ABORTED'))
await event('message',{source:client('one'),data:{type:'SKIP_WAITING'}})
assert.equal(skipped,1,'Legacy clients must not force-update other windows')
assert.equal(await (await event('fetch',{request:{url:origin+'/assets/previous.js',method:'GET',mode:'cors'}})).text(),'previous-version')
const version=current.slice('omp-shell-'.length)
let reported
await event('message',{data:{type:'GET_BUILD_VERSION'},ports:[{postMessage(value){reported=value}}]})
assert.equal(reported.version,version)
assert.equal(reported.type,'BUILD_VERSION')
await event('message',{source:client('one'),data:{type:'CLIENT_READY',build:version}})
assert.ok(stores.has('omp-shell-older'))
await event('message',{source:{id:'two'},data:{type:'CLIENT_READY',build:version}})
assert.equal([...stores.keys()].filter(k=>k.startsWith('omp-shell-')).length,2)
assert.ok(stores.has('unrelated')&&stores.has('omp-review-private'),'Only shell caches may be pruned')
// A teacher upgrading from the old eager shell can still open the grading view offline.
stores.set('omp-shell-legacy',new Map([['/scanner.html',new Response('legacy')]]))
stores.get(current).delete('/.omp-offline-review')
for(const url of reviewAssets)stores.get(current).delete(url)
offline=false
await event('install')
for(const url of reviewAssets)assert.ok(stores.get(current).has(url),'Upgrade dropped offline grading')
clients=[client('one')]
await event('message',{source:client('one'),data:{type:'SKIP_WAITING'}});assert.equal(skipped,2)

// Upstream error & 200 text/html verification must never poison non-HTML or review caches.
stores.delete(current)
proxyResponse='unavailable'
await assert.rejects(event('install'),/Upstream request failed/)
assert.ok(!stores.get(current)?.has('/.omp-split-shell'),'Upstream error must defer core shell without marking ready')
proxyResponse='200html'
await assert.rejects(event('install'),/Shell version mismatch/)
assert.ok(!stores.get(current)?.has('/.omp-split-shell'),'Unexpected HTML 200 HTML must fail shell verification')
assert.ok(!stores.get(current)?.has('/branding/omp-logo.svg'),'Poisoned non-HTML core asset must be purged')
const svgAsset='/branding/omp-logo.svg'
const upstreamAssetResponse=await event('fetch',{request:{url:origin+svgAsset,method:'GET',mode:'cors'}})
assert.equal(upstreamAssetResponse.status,200)
assert.ok(!stores.get(current)?.has(svgAsset),'Unexpected HTML HTML on SVG/PNG must not be cached')
const freshManifestAsset='/'+manifest[entrypoints[1]].file
stores.get(current).delete(freshManifestAsset)
await event('fetch',{request:{url:origin+freshManifestAsset,method:'GET',mode:'cors'}})
assert.ok(!stores.get(current)?.has(freshManifestAsset),'Unexpected HTML HTML on JS must not be cached')
stores.get(current).delete('/.omp-offline-review')
for(const url of reviewAssets)stores.get(current).delete(url)
await event('message',{data:{type:'PREPARE_REVIEW_SHELL'}})
assert.ok(!stores.get(current)?.has('/.omp-offline-review'),'Unexpected HTML HTML must not write REVIEW_MARK')
for(const url of reviewAssets)assert.ok(!stores.get(current)?.has(url),'Unexpected HTML HTML must be purged from review chunk cache: '+url)
proxyResponse=''
console.log('PWA worker passed: offline fallback, API bypass, two-window update coordination, isolated cache pruning and invalid content rejection')
