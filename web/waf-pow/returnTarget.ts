export function returnTarget(value: string | null, origin: string, inheritedHash: string) {
  const home = origin + '/'
  try {
    const next = value || '/'
    if (!next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return home
    const target = new URL(next, origin)
    if (target.origin !== origin
      || target.pathname === '/api/waf-pow'
      || target.pathname.startsWith('/api/waf-pow/')) return home
    if (!target.hash) target.hash = inheritedHash
    return target.href
  } catch {
    return home
  }
}
