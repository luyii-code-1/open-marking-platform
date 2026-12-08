import { useEffect, useRef, useState } from 'react'
import { Alert, Drawer, Empty, Segmented, Space, Tag, Typography } from 'antd'
import { ZoomInOutlined, ZoomOutOutlined } from '@ant-design/icons'
import { Button } from './Button'
import { request, requestBlob } from './api'
import { validatePage } from './reviewImages'

type FullSheetPageSource = {
  key: string
  sha256?: string
  direct_url?: string
  proxy_url: string
  width?: number
  height?: number
  side?: string
  page_num?: number
  redact_boxes?: number[][]
  server_redacted?: boolean
}

type FullSheetManifest = {
  delivery: string
  pages: FullSheetPageSource[]
}

type RedactedPage = {
  key: string
  side: string
  pageNum: number
  width: number
  height: number
  url: string
}

async function fetchPageBlob(source: FullSheetPageSource): Promise<Blob> {
  if (source.direct_url) {
    try {
      const resp = await fetch(source.direct_url, {
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(12000),
      })
      if (resp.ok) {
        const verified = await validatePage(await resp.blob(), source)
        return verified.blob
      }
    } catch {
      // Fallback to authenticated proxy URL when direct object-storage request fails CORS/expiry.
    }
  }
  const verified = await validatePage(await requestBlob(source.proxy_url, { timeoutMs: 30000 }), source)
  return verified.blob
}

async function redactInBrowser(source: FullSheetPageSource, blob: Blob): Promise<RedactedPage> {
  const bitmap = await createImageBitmap(blob)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('浏览器画布初始化失败')
    ctx.drawImage(bitmap, 0, 0)
    const boxes = source.redact_boxes || []
    for (const [rx, ry, rw, rh] of boxes) {
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(rx, ry, rw, rh)
      ctx.strokeStyle = '#cbd5e1'
      ctx.lineWidth = 2
      ctx.strokeRect(rx + 1, ry + 1, Math.max(2, rw - 2), Math.max(2, rh - 2))
      ctx.fillStyle = '#64748b'
      ctx.font = `${Math.max(14, Math.min(26, Math.floor(rh * 0.14)))}px sans-serif`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText('考生信息已脱敏隐藏', rx + rw / 2, ry + rh / 2)
    }
    const sanitizedBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(result => (result ? resolve(result) : reject(new Error('生成脱敏全卷失败'))), 'image/jpeg', 0.92)
    })
    return {
      key: source.key,
      side: source.side || 'front',
      pageNum: source.page_num || 1,
      width: bitmap.width,
      height: bitmap.height,
      url: URL.createObjectURL(sanitizedBlob),
    }
  } finally {
    bitmap.close()
  }
}

export function FullSheetViewer({
  taskId,
  open,
  onClose,
  afterClose,
}: {
  taskId: string
  open: boolean
  onClose: () => void
  afterClose?: () => void
}) {
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [pages, setPages] = useState<RedactedPage[]>([])
  const [activeIdx, setActiveIdx] = useState(0)
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const drag = useRef<{ x: number; y: number; px: number; py: number } | null>(null)
  const urlsRef = useRef<string[]>([])

  useEffect(() => {
    urlsRef.current.forEach(url => URL.revokeObjectURL(url))
    urlsRef.current = []
    setPages([])
    if (!open || !taskId) return
    let active = true
    setLoading(true)
    setError('')
    setZoom(1)
    setPan({ x: 0, y: 0 })
    setActiveIdx(0)
    void (async () => {
      const rendered: RedactedPage[] = []
      try {
        const manifest = await request<FullSheetManifest>(`/tasks/${taskId}/full-sheet-manifest`, {
          timeoutMs: 15000,
          cache: 'no-store',
        })
        for (const source of manifest.pages) {
          const rawBlob = await fetchPageBlob(source)
          if (!active) {
            rendered.forEach(p => URL.revokeObjectURL(p.url))
            return
          }
          rendered.push(await redactInBrowser(source, rawBlob))
        }
        if (!active) {
          rendered.forEach(p => URL.revokeObjectURL(p.url))
          return
        }
        urlsRef.current.forEach(url => URL.revokeObjectURL(url))
        urlsRef.current = rendered.map(p => p.url)
        setPages(rendered)
      } catch (e) {
        rendered.forEach(p => URL.revokeObjectURL(p.url))
        if (active) {
          setPages([])
          setError((e as Error).message || '无法加载完整答卷')
        }
      } finally {
        if (active) setLoading(false)
      }
    })()
    return () => {
      active = false
    }
  }, [open, taskId])

  useEffect(() => {
    return () => {
      urlsRef.current.forEach(url => URL.revokeObjectURL(url))
      urlsRef.current = []
    }
  }, [])

  const current = pages[activeIdx]

  return (
    <Drawer
      title={
        <Space>
          <span>查看全卷（已脱敏）</span>
          <Tag color="blue">浏览器本地自动去个人信息</Tag>
        </Space>
      }
      width="min(960px, 94vw)"
      open={open}
      onClose={onClose}
      afterOpenChange={nextOpen => {
        if (!nextOpen) afterClose?.()
      }}
      destroyOnClose
    >
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <Alert
          type="info"
          showIcon
          message="此全卷仅用于辅助结合上下文判卷，浏览器已在本地将姓名、准考证号与条码区域覆盖隐藏。"
        />
        {error && <Alert type="error" showIcon message={error} />}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          {pages.length > 1 ? (
            <Segmented
              value={activeIdx}
              onChange={value => {
                setActiveIdx(Number(value))
                setPan({ x: 0, y: 0 })
              }}
              options={pages.map((p, idx) => ({
                value: idx,
                label: p.side === 'back' ? `第 ${idx + 1} 页（背面）` : `第 ${idx + 1} 页（正面）`,
              }))}
            />
          ) : (
            <Typography.Text type="secondary">{current ? '单面答卷' : ''}</Typography.Text>
          )}
          <Space size={4}>
            <Button size="small" icon={<ZoomOutOutlined />} onClick={() => setZoom(z => Math.max(0.5, z - 0.25))} />
            <Button size="small" onClick={() => { setZoom(1); setPan({ x: 0, y: 0 }) }}>{Math.round(zoom * 100)}%</Button>
            <Button size="small" icon={<ZoomInOutlined />} onClick={() => setZoom(z => Math.min(3.5, z + 0.25))} />
          </Space>
        </div>
        <div
          style={{
            position: 'relative',
            width: '100%',
            height: 'min(72vh, 760px)',
            overflow: 'hidden',
            border: '1px solid var(--border-subtle, #e2e8f0)',
            borderRadius: 8,
            background: '#f8fafc',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: drag.current ? 'grabbing' : 'grab',
            userSelect: 'none',
            touchAction: 'none',
          }}
          onPointerDown={e => {
            drag.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y }
            e.currentTarget.setPointerCapture(e.pointerId)
          }}
          onPointerMove={e => {
            const d = drag.current
            if (d) setPan({ x: d.px + e.clientX - d.x, y: d.py + e.clientY - d.y })
          }}
          onPointerUp={() => { drag.current = null }}
          onPointerCancel={() => { drag.current = null }}
        >
          {loading ? (
            <Empty description="正在加载并处理全卷脱敏图像…" />
          ) : current ? (
            <img
              src={current.url}
              alt="脱敏全卷"
              draggable={false}
              style={{
                maxWidth: '100%',
                maxHeight: '100%',
                objectFit: 'contain',
                transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                transformOrigin: 'center center',
              }}
            />
          ) : (
            !error && <Empty description="暂无全卷图像" />
          )}
        </div>
      </Space>
    </Drawer>
  )
}
