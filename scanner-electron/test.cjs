const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const { protocol, serverUrl, pageUrl, allowed, navigationAllowed, validateRequest } = require('./policy.cjs')
test('Only the configured scanner page receives native access', () => {
  const local = 'omp-scanner-ui://app/scanner.html', server = 'https://school.example/api/v1/'
  assert.equal(serverUrl('https://school.example'), server)
  assert.equal(pageUrl(server), 'https://school.example/scanner.html')
  assert.equal(allowed('https://school.example/scanner.html?version=2',server,local),true)
  for (const url of ['https://other.example/scanner.html','https://school.example/','https://school.example/other.html','file:///C:/Windows/win.ini']) assert.equal(allowed(url,server,local),false)
  assert.equal(allowed(local,'',local),true)
  const proof='https://school.example/api/waf-pow/?next=%2Fscanner.html'
  assert.equal(navigationAllowed(proof,server,local),true)
  assert.equal(allowed(proof,server,local),false)
  assert.equal(navigationAllowed('https://other.example/api/waf-pow/',server,local),false)
  for (const url of ['file:///C:/test','http://school.example','https://user:pass@school.example']) assert.throws(()=>serverUrl(url))
  assert.equal(serverUrl('http://localhost:8000'),'http://localhost:8000/api/v1/')
})
test('Renderer requests cannot invoke host lifecycle methods', () => {
  const request = {id:'1',protocol,method:'state',args:{}}
  assert.equal(validateRequest(request),request)
  assert.equal(validateRequest({...request,method:'jpegEstimate',args:{quality:80,paper:'A3'}}).method,'jpegEstimate')
  assert.equal(validateRequest({...request,method:'setDefaultServer',args:{server_url:'https://school.example'}}).method,'setDefaultServer')
  assert.equal(validateRequest({...request,method:'checkUpdate',args:{manual:true}}).method,'checkUpdate')
  assert.equal(validateRequest({...request,method:'syncGroup',args:{group_id:'g1'}}).method,'syncGroup')
  assert.equal(validateRequest({...request,method:'uploadNormal',args:{group_id:'g1'}}).method,'uploadNormal')
  assert.equal(validateRequest({...request,method:'batchOperation',args:{operation:'exclude',papers:[]}}).method,'batchOperation')
  assert.equal(validateRequest({...request,method:'enterRecovery',args:{}}).method,'enterRecovery')
  for(const method of ['close','exitStatus','parseActivation','exec','readFile']) assert.throws(()=>validateRequest({...request,method}))
  assert.throws(()=>validateRequest({...request,protocol:'old'}))
  assert.throws(()=>validateRequest({...request,args:[]}))
})
test('Preload preserves the existing WebView message protocol without exposing IPC', () => {
  let exposed,receive;const sent=[]
  const originalChrome={runtime:{marker:'existing Chromium API'}}
  const world=vm.createContext({window:{chrome:originalChrome}})
  const electron={contextBridge:{exposeInMainWorld(name,value){assert.equal(name,'ompScannerHost');assert.equal(Object.hasOwn(world.window,name),false);world.window[name]=value;exposed=value},executeInMainWorld({func}){vm.runInContext('('+func.toString()+')()',world)}},ipcRenderer:{on(channel,listener){assert.equal(channel,'scanner:message');receive=listener},send(...args){sent.push(args)}}}
  vm.runInNewContext(fs.readFileSync(__dirname+'/preload.cjs','utf8'),{require(name){assert.equal(name,'electron');return electron}})
  let message
  const listener=event=>message=event.data
  assert.equal(world.window.chrome,originalChrome)
  assert.equal(world.window.chrome.runtime.marker,'existing Chromium API')
  assert.equal(world.window.chrome.webview,exposed)
  exposed.addEventListener('message',listener)
  exposed.postMessage({id:'one',method:'state'})
  assert.equal(sent[0][0],'scanner:request')
  receive({}, {id:'one',ok:true})
  assert.equal(message.id,'one')
  exposed.removeEventListener('message',listener);message=undefined;receive({},{});assert.equal(message,undefined)
  assert.equal(exposed.ipcRenderer,undefined)
})
