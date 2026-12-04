const { app, BrowserWindow, ipcMain, dialog, session, screen, protocol: electronProtocol, net } = require('electron')
const { spawn } = require('node:child_process')
const { createInterface } = require('node:readline')
const path = require('node:path')
const { protocol, serverUrl, pageUrl, allowed, navigationAllowed, validateRequest, localUrl } = require('./policy.cjs')

const base = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', 'dist', 'scanner-electron', 'resources')
electronProtocol.registerSchemesAsPrivileged([{ scheme: 'omp-scanner-ui', privileges: { standard: true, secure: true, supportFetchAPI: true } }])
const localPage = 'omp-scanner-ui://app/scanner.html'
let window, host, server = '', quitting = false, ready = false, sequence = 0, pageGeneration = 0
const pending = new Map()
const activations = process.argv.filter(value => value.startsWith('omp-scanner:'))
function send(value) { if (window && !window.isDestroyed() && allowed(window.webContents.getURL(), server, localPage)) window.webContents.send('scanner:message', value) }
function invoke(method, args = {}, timeout = method === 'reviewRecognition' || method === 'connect' && (args.pairing_code || args.username) ? 370_000 : 120_000) {
  return new Promise((resolve, reject) => {
    if (!host || host.killed || !ready) return reject(new Error('扫描服务尚未就绪。'))
    const id = 'host-' + ++sequence
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('扫描服务响应超时。')) }, timeout)
    pending.set(id, { method, resolve, reject, timer })
    host.stdin.write(JSON.stringify({ id, protocol, method, args }) + '\n')
  })
}
async function navigate(target) {
  if (!allowed(target, server, localPage)) throw new Error('扫描页面地址无效。')
  try { await window.loadURL(target) } catch { if (target !== localPage) await window.loadURL(localPage) }
}
async function confirmServer(target) {
  const normalized = serverUrl(target)
  if (normalized === server) return normalized
  const result = await dialog.showMessageBox(window, { type: 'question', title: '连接扫描服务器', message: '将本机连接到：\n' + new URL(normalized).origin, buttons: ['连接', '取消'], defaultId: 1, cancelId: 1 })
  if (result.response !== 0) throw new Error('已取消服务器切换。')
  return normalized
}
async function activate(uri) {
  if (window?.closing) return
  if (!ready || !window) { activations.push(uri); return }
  if (window.isMinimized()) window.restore()
  window.focus()
  if (!uri) return
  try {
    const pairing = await invoke('parseActivation', { uri })
    const next = await confirmServer(pairing.server)
    if (window.closing) return
    const result = await invoke('connect', { server_url: next, pairing_code: pairing.code })
    server = next; await navigate(result.page_url)
  } catch (error) { await dialog.showMessageBox(window, { type: 'error', message: error.message }) }
}

async function closeWindow() {
  const finish = () => {
    quitting = true
    host?.stdin.end()
    window.destroy()
    app.quit()
  }
  try {
    const active = [...pending.values()].find(item => item.method !== 'state')
    if (active) {
      const uploading = ['upload', 'uploadNormal', 'sendForReview'].includes(active.method)
      await dialog.showMessageBox(window, { type: 'info', title: uploading ? '正在上传答卷' : '扫描台仍在处理',
        message: uploading ? '请保持扫描台打开，等待上传与入库确认完成后再退出。' : '请等待当前操作完成后再退出。', buttons: ['继续等待'] })
      return
    }
    if (!ready && (!host || host.exitCode !== null || host.signalCode !== null)) {
      const choice = await dialog.showMessageBox(window, { type: 'warning', title: '扫描服务已关闭',
        message: '暂时无法检查本机队列。重新打开扫描台可查看已保存的记录。',
        buttons: ['返回扫描台', '退出'], defaultId: 0, cancelId: 0 })
      if (choice.response === 1) finish()
      return
    }
    const status = await invoke('exitStatus', {}, 5000)
    if (status.busy) {
      await dialog.showMessageBox(window, { type: 'info', title: status.title, message: status.message, buttons: ['继续等待'] })
      return
    }
    if (status.pending) {
      const choice = await dialog.showMessageBox(window, { type: 'warning', title: status.title, message: status.message,
        buttons: ['继续处理', '保留队列并退出'], defaultId: 0, cancelId: 0 })
      if (choice.response !== 1) {
        if (allowed(window.webContents.getURL(),server,localPage)) send({ event: 'pendingTasks', protocol })
        else await navigate(localPage+'#pending-tasks')
        return
      }
    }
    const result = await invoke('close', { keep_pending: status.pending })
    if (result.closed) finish()
    else await dialog.showMessageBox(window, { type: 'info', title: result.status.title, message: result.status.message, buttons: ['返回扫描台'] })
  } catch (error) {
    if (window && !window.isDestroyed()) await dialog.showMessageBox(window, { type: 'warning', title: '扫描台退出检查',
      message: '暂时无法完成退出。请稍后重试。', detail: error.message, buttons: ['返回扫描台'] })
  } finally { if (!quitting && window && !window.isDestroyed()) window.closing = false }
}

if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', (_event, argv) => { void activate(argv.find(value => value.startsWith('omp-scanner:')) || '') })
  app.on('before-quit', event => { if (!quitting && window) { event.preventDefault(); window.close() } })
  app.on('window-all-closed', () => app.quit())
  app.whenReady().then(async () => {
    electronProtocol.handle('omp-scanner-ui', request => {
      const url = new URL(request.url)
      const root = path.join(base, 'native', 'ui')
      const file = path.resolve(root, '.' + decodeURIComponent(url.pathname))
      if (url.host !== 'app' || !file.startsWith(root + path.sep)) return new Response('', { status: 403 })
      return net.fetch(localUrl(file))
    })
    app.setAppUserModelId('cn.omp.scanner.electron')
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    session.defaultSession.setPermissionCheckHandler(() => false)
    session.defaultSession.on('will-download', event => event.preventDefault())
    const area=screen.getPrimaryDisplay().workAreaSize
    window = new BrowserWindow({ width: Math.min(1280,area.width), height: Math.min(850,area.height), minWidth: Math.min(960,area.width), minHeight: Math.min(640,area.height), title: '扫描工作台', backgroundColor: '#f3f5f4', show: false, autoHideMenuBar: false,
      webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true } })
    window.removeMenu()
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', (event, url) => { if (!navigationAllowed(url, server, localPage)) event.preventDefault() })
    window.webContents.on('will-redirect', (event, url) => { if (!navigationAllowed(url, server, localPage)) event.preventDefault() })
    window.webContents.on('did-start-navigation', (_event, _url, _inPlace, mainFrame) => { if (mainFrame) pageGeneration++ })
    window.on('close', event => {
      if (quitting) return
      event.preventDefault()
      if (window.closing) return
      window.closing = true
      void closeWindow()
    })
    ipcMain.on('scanner:request', async (event, value) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || !allowed(event.senderFrame.url, server, localPage)) return
      const generation = pageGeneration
      try {
        validateRequest(value)
        if (window.closing && value.method !== 'state') throw new Error('正在确认退出，请稍后操作。')
        if (value.method === 'offlinePage') { send({ id: value.id, ok: true, result: {} }); await navigate(localPage); return }
        const next = value.method === 'connect' ? await confirmServer(value.args.server_url) : null
        if (window.closing && next) throw new Error('正在确认退出，请稍后操作。')
        const result = await invoke(value.method, value.args)
        if (next) server = next
        if (generation !== pageGeneration) return
        send({ id: value.id, ok: true, result })
        if (['connect', 'onlinePage'].includes(value.method) && result?.page_url) await navigate(result.page_url)
      } catch (error) { if (generation === pageGeneration && typeof value?.id === 'string') send({ id: value.id, ok: false, error: error.message }) }
    })
    host = spawn(path.join(base, 'native', 'OMP.Scanner.Host.exe'), [], { windowsHide: true, stdio: ['pipe','pipe','pipe'] })
    host.stderr.on('data', () => {})
    host.on('error', error => { dialog.showErrorBox('扫描服务启动失败', error.message); quitting = true; app.quit() })
    host.on('exit', () => {
      ready = false
      for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('扫描服务已关闭。')) }
      pending.clear()
      if (!quitting && !window.closing) { dialog.showErrorBox('扫描服务已关闭', '请重新打开扫描客户端。'); quitting = true; app.quit() }
    })
    createInterface({ input: host.stdout }).on('line', async line => {
      let value
      try { value = JSON.parse(line) } catch { return }
      if (value.event === 'ready') {
        ready = true; server = value.server
        window.setMenu(null)
        await navigate(localPage); window.show()
        for (const uri of activations.splice(0)) await activate(uri)
      } else if (value.event === 'changed') send(value)
      else {
        const item = pending.get(value.id)
        if (!item) return
        clearTimeout(item.timer); pending.delete(value.id)
        if (value.ok) item.resolve(value.result); else item.reject(new Error(value.error || '扫描操作失败。'))
      }
    })
  }).catch(error => { dialog.showErrorBox('扫描客户端', error.message); quitting = true; app.quit() })
}
