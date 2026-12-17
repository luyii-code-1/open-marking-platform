// Coalesce simultaneous reads and optionally reuse short-lived snapshots per session.
function pathRoot(path: string): string {
  const clean = path.split('?')[0].replace(/^\/+/, '')
  return clean.split('/')[0] || ''
}

function normalizeRoots(roots: string[]): Set<string> {
  const set = new Set<string>()
  for (const root of roots) {
    const clean = root.replace(/^\/+/, '').split('/')[0]
    if (clean) set.add(clean)
  }
  return set
}

type CacheEntry = { value: unknown; expiresAt: number; root: string }

export class ResourceReads {
  private pending = new Map<string, { promise: Promise<unknown>; root: string }>()
  private cache = new Map<string, CacheEntry>()
  private readonly maxEntries = 256

  invalidate(roots?: string[]) {
    if (!roots || roots.length === 0) {
      this.pending.clear()
      this.cache.clear()
      return
    }
    const target = normalizeRoots(roots)
    if (target.size === 0) {
      this.pending.clear()
      this.cache.clear()
      return
    }
    for (const [key, item] of this.pending) {
      if (target.has(item.root)) this.pending.delete(key)
    }
    for (const [key, entry] of this.cache) {
      if (target.has(entry.root)) this.cache.delete(key)
    }
  }

  read<T>(token: string, path: string, load: () => Promise<T>, refresh = false, ttlMs = 0): Promise<T> {
    const key = JSON.stringify([token, path])
    const root = pathRoot(path)
    const now = Date.now()
    if (refresh) {
      this.cache.delete(key)
    } else if (ttlMs > 0) {
      const cached = this.cache.get(key)
      if (cached && cached.expiresAt > now) {
        this.cache.delete(key)
        this.cache.set(key, cached)
        return Promise.resolve(structuredClone(cached.value) as T)
      }
      if (cached) this.cache.delete(key)
    }
    const existing = this.pending.get(key)
    if (existing && !refresh) return existing.promise.then(value => structuredClone(value) as T)
    const entry: { promise: Promise<T>; root: string } = {
      root,
      promise: load().then(value => {
        if (ttlMs > 0 && this.pending.get(key) === entry) {
          this.cache.delete(key)
          this.cache.set(key, { value: structuredClone(value), expiresAt: Date.now() + ttlMs, root })
          while (this.cache.size > this.maxEntries) {
            const oldest = this.cache.keys().next().value
            if (oldest !== undefined) this.cache.delete(oldest)
            else break
          }
        }
        return value
      }).finally(() => {
        if (this.pending.get(key) === entry) this.pending.delete(key)
      }),
    }
    this.pending.set(key, entry)
    return entry.promise
  }
}
