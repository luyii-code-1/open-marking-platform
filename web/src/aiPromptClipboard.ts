export async function copyPreparedAiPrompt(prepared: Promise<string | null>) {
  let write: Promise<boolean> | undefined
  if (navigator.clipboard?.write && typeof ClipboardItem === 'function') {
    const blob = prepared.then(text => {
      if (text === null) throw new DOMException('', 'AbortError')
      return new Blob([text], { type: 'text/plain' })
    })
    void blob.catch(() => {})
    try {
      write = navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]).then(() => true, () => false)
    } catch { /* Use the text clipboard after preparation. */ }
  }
  const text = await prepared
  if (text === null) return null
  if (write && await write) return { text, copied: true }
  try {
    await navigator.clipboard.writeText(text)
    return { text, copied: true }
  } catch {
    return { text, copied: false }
  }
}
