import { useEffect, useMemo, useRef, useState } from 'react'
import {
  CheckOutlined,
  CompressOutlined,
  DeleteOutlined,
  RotateRightOutlined,
  SaveOutlined,
  ScanOutlined,
  ZoomInOutlined,
  ZoomOutOutlined,
} from '@ant-design/icons'
import { Alert, App, Card, Checkbox, Empty, Input, Modal, Popconfirm, Segmented, Select, Space, Spin, Tag, Typography } from 'antd'
import { AlignmentEditor } from './AlignmentEditor'
import { Button } from './Button'
import { announceChanges, requestBlob, send, type Row } from './api'

type Props = {
  open: boolean
  title?: string
  pages: Row[]
  objectiveQuestions: Row[]
  initialPageId?: string
  initialReason?: string
  frozen?: boolean
  onClose: () => void
  onSaved: () => Promise<void> | void
}

const MIN_ZOOM = 0.5
const MAX_ZOOM = 4

export function WebPaperCorrectionModal({
  open,
  title = '网页端答题卡纠错工作台',
  pages,
  objectiveQuestions,
  initialPageId,
  initialReason = '',
  frozen = false,
  onClose,
  onSaved,
}: Props) {
  const { message } = App.useApp()
  const [activePageId, setActivePageId] = useState('')
  const [zoom, setZoom] = useState(1)
  const [rotate, setRotate] = useState(0)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [imgLoading, setImgLoading] = useState(false)
  const [imgError, setImgError] = useState('')
  const [blobUrl, setBlobUrl] = useState('')
  const [alignMode, setAlignMode] = useState(false)

  const [candidate, setCandidate] = useState('')
  const [absent, setAbsent] = useState(false)
  const [selections, setSelections] = useState<Record<string, string[]>>({})
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  const [pairWarning, setPairWarning] = useState('')

  const drag = useRef<{ x: number; y: number; px: number; py: number } | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const urlCache = useRef<Map<string, string>>(new Map())

  useEffect(() => {
    if (!open) {
      urlCache.current.forEach(url => URL.revokeObjectURL(url))
      urlCache.current.clear()
      setBlobUrl('')
      setAlignMode(false)
      setPairWarning('')
      return
    }
    const target = pages.find(p => p.id === initialPageId) || pages[0]
    setActivePageId(target?.id || '')
    setReason(initialReason || '')
  }, [open, initialPageId, pages, initialReason])

  useEffect(() => {
    return () => {
      urlCache.current.forEach(url => URL.revokeObjectURL(url))
      urlCache.current.clear()
    }
  }, [])

  const page = useMemo(
    () => pages.find(p => p.id === activePageId) || pages[0] || null,
    [pages, activePageId],
  )

  const pageQuestions = useMemo(() => {
    if (!page) return []
    const sideNum = page.side === 'back' ? 2 : 1
    return objectiveQuestions.filter(
      (q: Row) => !Array.isArray(q.pages) || !q.pages.length || q.pages.includes(sideNum),
    )
  }, [page, objectiveQuestions])

  useEffect(() => {
    if (!page) return
    setCandidate(String(page.candidate_number || '').replace(/\?/g, ''))
    setAbsent(Boolean(page.absent_mark))
    const raw: Record<string, string[]> =
      page.raw_selections && typeof page.raw_selections === 'object' ? page.raw_selections : {}
    const nextSel: Record<string, string[]> = {}
    for (const q of pageQuestions) {
      nextSel[q.id] = Array.isArray(raw[q.id]) ? [...raw[q.id]] : []
    }
    setSelections(nextSel)
    setZoom(1)
    setRotate(0)
    setPan({ x: 0, y: 0 })
    setAlignMode(false)
    setPairWarning('')
  }, [page?.id, pageQuestions])

  useEffect(() => {
    if (!open || alignMode) return
    const el = viewportRef.current
    if (!el) return
    const onNativeWheel = (e: WheelEvent) => {
      e.preventDefault()
      e.stopPropagation()
      const delta = e.deltaY < 0 ? 0.2 : -0.2
      setZoom(z => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number((z + delta).toFixed(2)))))
    }
    el.addEventListener('wheel', onNativeWheel, { passive: false })
    return () => el.removeEventListener('wheel', onNativeWheel)
  }, [open, alignMode, page?.id])

  useEffect(() => {
    if (!open || !page?.image_url) {
      setBlobUrl('')
      setImgError('')
      return
    }
    const src = String(page.image_url)
    const cached = urlCache.current.get(src)
    if (cached) {
      setBlobUrl(cached)
      setImgError('')
      setImgLoading(false)
      return
    }
    let cancelled = false
    setImgLoading(true)
    setImgError('')
    setBlobUrl('')
    void (async () => {
      try {
        const target = new URL(src, window.location.origin)
        const blob = target.origin === window.location.origin && target.pathname.startsWith('/api/v1/')
          ? await requestBlob(target.pathname.slice('/api/v1'.length) + target.search, { timeoutMs: 30000 })
          : await fetch(target.href).then(async r => {
              if (!r.ok) throw new Error(`原图加载失败（${r.status}）`)
              return r.blob()
            })
        if (cancelled) return
        const url = URL.createObjectURL(blob)
        urlCache.current.set(src, url)
        setBlobUrl(url)
      } catch (err) {
        if (!cancelled) setImgError((err as Error).message || '原图加载失败')
      } finally {
        if (!cancelled) setImgLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [open, page?.image_url])

  const cloud = page?.cloud_recognition && typeof page.cloud_recognition === 'object' ? page.cloud_recognition : null

  async function saveCorrection(overwriteExisting = false) {
    if (!page || frozen) return
    setSaving(true)
    setPairWarning('')
    try {
      const payload: Record<string, unknown> = {
        resolve_exceptions: true,
        overwrite_existing: overwriteExisting,
        reason: reason.trim() || '网页端纠错工作台修正识读结果',
      }
      if (page.side === 'front') {
        const trimmed = candidate.trim()
        if (trimmed) payload.candidate_number = trimmed
        payload.absent_mark = absent
      }
      if (pageQuestions.length > 0) {
        payload.selections = selections
      }
      const res = await send(`/pages/${page.id}`, payload, 'PUT')
      announceChanges(['pages', 'exceptions', 'scan-batches', 'submissions', 'results'])
      if (res?.auto_paired) {
        message.success('已保存修正并自动配对入库')
      } else if (res?.auto_pair_error) {
        setPairWarning(`修正已保存，但自动入库未完成：${res.auto_pair_error}`)
        message.warning(`修正已保存，尚未入库：${res.auto_pair_error}`)
      } else {
        message.success('已保存纠错结果')
      }
      await onSaved()
    } catch (err) {
      message.error((err as Error).message || '保存纠错失败')
    } finally {
      setSaving(false)
    }
  }

  async function excludePage() {
    if (!page || frozen) return
    setSaving(true)
    try {
      await send(`/pages/${page.id}`, {
        excluded: true,
        reason: reason.trim() || '网页端纠错工作台排除无效页',
      }, 'PUT')
      announceChanges(['pages', 'exceptions', 'scan-batches', 'submissions', 'results'])
      message.success('已排除该扫描页并关闭关联异常')
      await onSaved()
      onClose()
    } catch (err) {
      message.error((err as Error).message || '排除页面失败')
    } finally {
      setSaving(false)
    }
  }

  function applyCloudSelections() {
    if (!cloud) return
    if (page?.side === 'front') {
      if (cloud.candidate_number) setCandidate(String(cloud.candidate_number).replace(/\?/g, ''))
      setAbsent(Boolean(cloud.absent_mark))
    }
    if (cloud.selections && typeof cloud.selections === 'object') {
      const next: Record<string, string[]> = { ...selections }
      for (const q of pageQuestions) {
        next[q.id] = Array.isArray(cloud.selections[q.id]) ? [...cloud.selections[q.id]] : []
      }
      setSelections(next)
    }
    message.info('已填入云端识读结果，核对后点击保存')
  }

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      width="96vw"
      style={{ top: 12, maxWidth: 1480, paddingBottom: 0 }}
      styles={{
        content: { padding: '12px 16px' },
        body: { paddingTop: 8 },
      }}
      title={
        <Space wrap size={10}>
          <span>{title}</span>
          {pages.length > 1 && (
            <Segmented
              size="small"
              value={page?.id}
              onChange={v => setActivePageId(String(v))}
              options={pages.map((p, idx) => ({
                value: p.id,
                label: p.side === 'front' ? '正面' : p.side === 'back' ? '背面' : `第 ${idx + 1} 面`,
              }))}
            />
          )}
          {page?.dual_recognition === 'mismatch' && <Tag color="orange">本地/云端识读不一致</Tag>}
          {page?.candidate_number && String(page.candidate_number).includes('?') && <Tag color="red">准考证号缺失/存疑</Tag>}
        </Space>
      }
      destroyOnHidden
    >
      {!page ? (
        <Empty description="暂无可纠错的扫描页面" />
      ) : (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'minmax(0, 1.45fr) minmax(340px, 0.95fr)',
            gap: 14,
            minHeight: 'calc(100vh - 140px)',
            alignItems: 'stretch',
          }}
        >
          {/* Left: High-res sheet viewer / 4-corner manual alignment */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minHeight: 0 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <Space wrap size={6}>
                <Button
                  size="small"
                  type={alignMode ? 'primary' : 'default'}
                  icon={<ScanOutlined />}
                  disabled={frozen}
                  onClick={() => setAlignMode(v => !v)}
                >
                  {alignMode ? '返回原图浏览' : '手动四点定位重识读'}
                </Button>
              </Space>
              {!alignMode && (
                <Space wrap size={6}>
                  <Button size="small" icon={<ZoomOutOutlined />} disabled={zoom <= MIN_ZOOM}
                    onClick={() => setZoom(z => Math.max(MIN_ZOOM, Number((z - 0.25).toFixed(2))))}>缩小</Button>
                  <Button size="small" icon={<CompressOutlined />}
                    onClick={() => { setZoom(1); setRotate(0); setPan({ x: 0, y: 0 }) }}>{Math.round(zoom * 100)}% 复位</Button>
                  <Button size="small" icon={<ZoomInOutlined />} disabled={zoom >= MAX_ZOOM}
                    onClick={() => setZoom(z => Math.min(MAX_ZOOM, Number((z + 0.25).toFixed(2))))}>放大</Button>
                  <Button size="small" icon={<RotateRightOutlined />}
                    onClick={() => setRotate(r => (r + 90) % 360)}>旋转 90°</Button>
                </Space>
              )}
            </div>

            {alignMode ? (
              <Card size="small" style={{ flex: 1, overflow: 'auto' }}>
                <AlignmentEditor
                  key={page.id}
                  pageId={page.id}
                  initialReason={reason || '网页端纠错工作台手动四点定位重识读'}
                  onSaved={async () => {
                    setAlignMode(false)
                    announceChanges(['pages', 'exceptions', 'scan-batches', 'submissions', 'results'])
                    await onSaved()
                  }}
                />
              </Card>
            ) : (
              <div
                ref={viewportRef}
                style={{
                  flex: 1,
                  minHeight: 480,
                  position: 'relative',
                  overflow: 'hidden',
                  overscrollBehavior: 'contain',
                  borderRadius: 8,
                  background: '#0f172a',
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
                {imgLoading ? (
                  <Spin size="large" tip="正在加载高清原卷…" />
                ) : imgError ? (
                  <Alert type="error" showIcon message={imgError} />
                ) : blobUrl ? (
                  <img
                    src={blobUrl}
                    alt="答卷原图"
                    draggable={false}
                    style={{
                      maxWidth: '100%',
                      maxHeight: '100%',
                      objectFit: 'contain',
                      background: '#ffffff',
                      boxShadow: '0 8px 32px rgba(0,0,0,0.45)',
                      transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom}) rotate(${rotate}deg)`,
                      transformOrigin: 'center center',
                    }}
                  />
                ) : (
                  <Empty description={<span style={{ color: '#cbd5e1' }}>暂无原卷图像</span>} />
                )}
              </div>
            )}
          </div>

          {/* Right: Structured correction form */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto', maxHeight: 'calc(100vh - 140px)', paddingRight: 4 }}>
            {frozen && <Alert type="warning" showIcon message="该题卡成绩已发布锁定，当前仅可查看，需先发起成绩复核方可修改。" />}
            {pairWarning && (
              <Alert
                type="warning"
                showIcon
                message={pairWarning}
                action={
                  pairWarning.includes('已有答卷') || pairWarning.includes('重复') ? (
                    <Button size="small" type="primary" loading={saving} onClick={() => void saveCorrection(true)}>
                      覆盖旧卷并入库
                    </Button>
                  ) : undefined
                }
              />
            )}

            {cloud && (
              <Card size="small" title="双端识读参考">
                <Space wrap>
                  <Button size="small" icon={<CheckOutlined />} disabled={frozen || saving} onClick={applyCloudSelections}>
                    填入云端识读结果
                  </Button>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    云端考号：{cloud.candidate_number || '未识别'}
                  </Typography.Text>
                </Space>
              </Card>
            )}

            {page.side === 'front' && (
              <Card size="small" title="准考证号与缺考标记">
                <Space direction="vertical" size={10} style={{ width: '100%' }}>
                  <div>
                    <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 4 }}>
                      准考证号（当前识读：{page.candidate_number || '空'}）
                    </Typography.Text>
                    <Input
                      aria-label="修正准考证号"
                      placeholder="请输入纯数字准考证号"
                      value={candidate}
                      disabled={frozen || saving}
                      onChange={e => setCandidate(e.target.value.replace(/[^\d]/g, ''))}
                    />
                  </div>
                  <Checkbox checked={absent} disabled={frozen || saving} onChange={e => setAbsent(e.target.checked)}>
                    标记该生缺考
                  </Checkbox>
                </Space>
              </Card>
            )}

            <Card size="small" title={`客观题选项核对（${pageQuestions.length} 题）`}>
              {pageQuestions.length === 0 ? (
                <Typography.Text type="secondary">当前面无客观题</Typography.Text>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 8 }}>
                  {pageQuestions.map(q => (
                    <div key={q.id} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <Typography.Text strong style={{ fontSize: 12 }}>
                        第 {q.number} 题{q.type === 'multiple' ? '（多选）' : ''}
                      </Typography.Text>
                      <Select
                        size="small"
                        mode="multiple"
                        allowClear
                        placeholder="空白"
                        disabled={frozen || saving}
                        value={selections[q.id] || []}
                        options={Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ'.slice(0, q.options || 4), v => ({ label: v, value: v }))}
                        onChange={vals => setSelections(prev => ({ ...prev, [q.id]: vals }))}
                      />
                    </div>
                  ))}
                </div>
              )}
            </Card>

            <Card size="small" title="核查说明与提交">
              <Space direction="vertical" size={10} style={{ width: '100%' }}>
                <Input.TextArea
                  rows={2}
                  maxLength={500}
                  disabled={frozen || saving}
                  value={reason}
                  onChange={e => setReason(e.target.value)}
                  placeholder="填写纠错原因或核查说明（选填）"
                />
                <Space wrap>
                  <Button
                    type="primary"
                    icon={<SaveOutlined />}
                    loading={saving}
                    disabled={frozen}
                    onClick={() => void saveCorrection(false)}
                  >
                    保存修正并尝试入库
                  </Button>
                  <Popconfirm
                    title="排除此扫描页？"
                    description="排除后该页将不再参与入库统计，且会自动关闭关联的待处理异常。"
                    okText="确认排除"
                    okButtonProps={{ danger: true }}
                    onConfirm={() => void excludePage()}
                  >
                    <Button danger icon={<DeleteOutlined />} disabled={frozen || saving}>
                      排除此无效页
                    </Button>
                  </Popconfirm>
                </Space>
              </Space>
            </Card>
          </div>
        </div>
      )}
    </Modal>
  )
}
