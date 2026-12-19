import { BlobReader, BlobWriter, TextReader, Uint8ArrayWriter, ZipReader, ZipWriter } from '@zip.js/zip.js'
import { requestBlob, send } from './api'

export type ObjectArchiveScope = 'all_objects' | 'ros_originals'
export type ObjectArchivePlan = { id: string; archive_scope: ObjectArchiveScope; files: { remote_id: string; archive_path: string; sha256: string; size?: number }[] }
type WritableFile = { createWritable: () => Promise<WritableStream<Uint8Array>> }
type SaveWindow = Window & { showSaveFilePicker?: (options: { suggestedName: string }) => Promise<WritableFile> }

async function sha256(data: ArrayBuffer) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function saveObjectArchive(projectId: string, filename: string, update: (text: string) => void, scope: ObjectArchiveScope = 'all_objects') {
  const savePicker = (window as SaveWindow).showSaveFilePicker
  const target = savePicker ? await savePicker.call(window, { suggestedName: filename }) : null
  const endpoint = `/projects/${projectId}/browser-archive`
  const plan = await send<ObjectArchivePlan>(endpoint + '?' + new URLSearchParams({ archive_scope: scope }))
  const limit = 384 * 1024 * 1024
  if (!target && plan.files.reduce((bytes, item) => bytes + (item.size || 0), 0) > limit) {
    throw new Error('此归档体积较大，请使用支持直接保存 ZIP 的桌面浏览器')
  }
  const stream = target ? await target.createWritable() : null
  const zip = new ZipWriter(stream || new BlobWriter('application/zip'))
  try {
    let totalBytes = 0
    for (const [index, item] of plan.files.entries()) {
      update(`正在打包 ${index + 1} / ${plan.files.length}`)
      const blob = await requestBlob(`${endpoint}/${plan.id}/objects/${item.remote_id}`)
      totalBytes += blob.size
      if (!stream && totalBytes > limit) throw new Error('此归档体积较大，请使用支持直接保存 ZIP 的桌面浏览器')
      if (await sha256(await blob.arrayBuffer()) !== item.sha256) throw new Error('对象校验失败，请重新生成归档')
      await zip.add(item.archive_path, new BlobReader(blob), { level: 0 })
    }
    await zip.add('manifest.json', new TextReader(JSON.stringify({ projectId, ...plan }, null, 2)))
    const output = await zip.close()
    if (output instanceof Blob) {
      const url = URL.createObjectURL(output)
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      link.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
    }
    return plan
  } catch (error) {
    if (stream && !stream.locked) await stream.abort().catch(() => {})
    throw error
  }
}

export async function verifySavedArchive(file: File, plan: ObjectArchivePlan, update: (text: string) => void) {
  const zip = new ZipReader(new BlobReader(file))
  try {
    const directory = await zip.getEntries()
    const entries = new Map(directory.map(entry => [entry.filename, entry]))
    if (directory.length !== plan.files.length + 1 || entries.size !== directory.length || !entries.has('manifest.json')) {
      throw new Error('ZIP 的对象清单不匹配')
    }
    const hashes: Record<string, string> = {}
    for (const [index, item] of plan.files.entries()) {
      update(`正在校验 ${index + 1} / ${plan.files.length}`)
      const entry = entries.get(item.archive_path)
      if (!entry || entry.directory) throw new Error('ZIP 缺少归档对象')
      if (item.size != null && entry.uncompressedSize !== item.size) throw new Error('ZIP 内对象大小不匹配')
      const data = await entry.getData(new Uint8ArrayWriter(), { checkSignature: true })
      const hash = await sha256(new Uint8Array(data).buffer)
      if (hash !== item.sha256) throw new Error('ZIP 内对象摘要不匹配')
      hashes[item.remote_id] = hash
    }
    return hashes
  } finally {
    await zip.close()
  }
}
