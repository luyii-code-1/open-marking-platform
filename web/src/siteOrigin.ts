import { request } from './api'

export const siteOriginPath = '/system/site-origin'

export async function loadSiteOrigin(): Promise<string> {
  const { origin } = await request<{ origin: string }>(siteOriginPath, { cache: 'no-store' })
  const url = new URL(origin)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.origin !== origin || url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('当前域名地址无效')
  }
  return origin
}
