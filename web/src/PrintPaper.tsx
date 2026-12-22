import { CompressOutlined, ExpandOutlined, WarningOutlined, ZoomInOutlined, ZoomOutOutlined } from '@ant-design/icons'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Alert, App, Modal, Popover, Space, Switch, Tag, Tooltip, Typography } from 'antd'
import { Button } from './Button'
import { ApiError, requestBlob, requestBlobWithHeaders, type ImageBox, type ObjectiveGroup, type PrintNote, type Region, type Template } from './api'
import { collectTemplateAssetIds, encodePageBits, renderSheetToCanvas, v4FiducialsMm } from './SheetCanvasRenderer'
import { sanitizeRichHtml } from './sanitizeRichHtml'
import { RichEditor, fitLines } from './RichEditor'
import { choiceCenters, compactChoice, formatQuestionRanges } from './objectiveLayout'
import { analyzeTemplateConflicts, type TemplateConflict } from './sheetConflicts'
import {
  SHEET_BODY_BOTTOM,
  columnBounds,
  forbiddenRegion,
  intersects,
  isOverlayNote,
  measureHtmlHeightMm,
  moveLinkedSplitRegions,
  noteRegion,
  resolveRegionConfig,
  sheetBodyTop,
  subjectiveHeaderHeightMm,
  subjectiveInsetXMm,
  subjectiveRegion,
  subjectiveRichTopPadMm,
  templateFontSizePt,
  templateFontStack,
  trimNoteHtml,
} from './sheetRegions'
import { compareQuestionNumbers, questionAllNumbers, questionNumberStr } from './questionNumbers'
import { promptForRegion, type QuestionMetaPatch, type TextTarget } from './sheetEditing'

export type { TextTarget } from './sheetEditing'
export type RegionUpdate = { id: string; index: number; region: Region }
type GroupItem = { qid: string; index: number; region: Region }
type Drag = {
  x: number
  y: number
  qid: string
  index?: number
  region?: Region | PrintNote
  objGroup?: ObjectiveGroup
  forbidden?: boolean
  note?: boolean
  resize?: boolean
  marquee?: boolean
  shift?: boolean
  group?: GroupItem[]
  qImage?: { region: Region; box: ImageBox }
  bgImage?: { box: ImageBox }
}

function defaultQuestionImageBox(r: Region, imageHeight?: number): ImageBox {
  const h = Math.max(1, Math.min(Math.max(1, r.height - 8.5), imageHeight ?? 25))
  const w = Math.max(1, r.width - 3)
  return { x: 1.5, y: Math.max(6, r.height - 1.5 - h), width: w, height: h }
}
const roundBox = (b: ImageBox): ImageBox => ({
  x: Math.round(b.x * 100) / 100,
  y: Math.round(b.y * 100) / 100,
  width: Math.round(b.width * 100) / 100,
  height: Math.round(b.height * 100) / 100,
})

function buildVisualPreviewPayload(t: Template): string {
  return JSON.stringify({
    name: t.name,
    subtitle: t.subtitle,
    font_size: t.font_size,
    leading: t.leading,
    typography: t.typography,
    paper: t.paper,
    sides: t.sides,
    sheet_columns: t.sheet_columns,
    layout_version: t.layout_version,
    notice_template: t.notice_template,
    notice_layout: t.notice_layout,
    print_style: t.print_style,
    column_frame: t.column_frame,
    uniform_subjective: t.uniform_subjective,
    auto_subjective_layout: t.auto_subjective_layout,
    auto_split_across_pages: t.auto_split_across_pages,
    auto_forbidden_regions: t.auto_forbidden_regions,
    objective_groups: t.objective_groups,
    print_notes: t.print_notes,
    forbidden_regions: t.forbidden_regions,
    background_assets: t.background_assets,
    background_boxes: t.background_boxes,
    external_sheet: t.external_sheet,
    candidate_length: t.candidate_length,
    candidate_enabled: t.candidate_enabled,
    statistics_sheet: t.statistics_sheet,
    statistics_mode: t.statistics_mode,
    statistics_layout: t.statistics_layout,
    questions: t.questions.map(q => ({
      id: q.id,
      number: q.number,
      type: q.type,
      options: q.options,
      answer: [],
      regions: q.regions,
      choice_group: q.choice_group,
      choice_style: q.choice_style,
      shared_choice_frame: q.shared_choice_frame,
      show_number: q.show_number,
      print_label: q.print_label,
      note: q.note,
      style: q.style,
      lines: q.lines,
      line_fill: q.line_fill,
      line_spacing: q.line_spacing,
      cell_size: q.cell_size,
      scoring_points: q.scoring_points,
      content_html: q.content_html,
      image_asset_id: q.image_asset_id,
      image_height: q.image_height,
      image_box: q.image_box,
      parts: q.parts,
      print_parts: q.print_parts,
      group_mode: q.group_mode,
      group_items: q.group_items,
    })),
  })
}

type PreviewCacheEntry = { url: string; warnings: string[] }

function parsePreviewWarnings(headers: Headers): string[] {
  const raw = headers.get('X-OMP-Preview-Warnings')
  if (!raw) return []
  try {
    return decodeURIComponent(raw).split('；').map(s => s.trim()).filter(Boolean)
  } catch {
    return raw.split('；').map(s => s.trim()).filter(Boolean)
  }
}

function isTransientPreviewError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return true
  return err.status === 0 || err.status === 408 || err.status === 429 || err.status >= 500
}

type SnapGuide = { y: number; x: number; width: number; label: string }
type DragObstacle = { label: string; rect: Region }

function collectObstacles(
  value: Template,
  page: number,
  exclude: { qid?: string; rIndex?: number; objGroupId?: string; noteId?: string; forbiddenIdx?: number },
): DragObstacle[] {
  const list: DragObstacle[] = []
  for (const grp of value.objective_groups || []) {
    if (grp.page === page && grp.id !== exclude.objGroupId) {
      list.push({ label: '选择题组', rect: { page, x: grp.x, y: grp.y, width: grp.width, height: grp.height } })
    }
  }
  const groupIds = new Set((value.objective_groups || []).map(g => g.id))
  for (const q of value.questions) {
    if (q.type !== 'subjective' && q.choice_group && groupIds.has(q.choice_group)) continue
    q.regions.forEach((r, idx) => {
      if (r.page !== page) return
      if (exclude.qid === q.id && (exclude.rIndex === undefined || exclude.rIndex === idx)) return
      list.push({ label: `第${q.number}题`, rect: r })
    })
  }
  for (const n of value.print_notes || []) {
    if (n.page === page && !isOverlayNote(n) && n.id !== exclude.noteId) {
      list.push({ label: '版面文字', rect: n })
    }
  }
  ;(value.forbidden_regions || []).forEach((r, idx) => {
    if (r.page === page && idx !== exclude.forbiddenIdx) {
      list.push({ label: `禁答区${idx + 1}`, rect: r })
    }
  })
  return list
}

function snapVerticalPosition(
  template: Template,
  candidate: Region,
  obstacles: DragObstacle[],
  disableSnap: boolean,
): { rect: Region; guides: SnapGuide[]; collisionLabel: string } {
  const bounds = columnBounds(template, candidate.page, candidate.x)
  const sameCol = obstacles.filter(o => o.rect.x < bounds.right - 0.1 && o.rect.x + o.rect.width > bounds.left + 0.1)
  let bestY = candidate.y
  const guides: SnapGuide[] = []
  if (!disableSnap) {
    const threshold = 2.5
    const gap = 1.5
    const targets: { targetY: number; guideY: number; label: string }[] = [
      { targetY: bounds.top, guideY: bounds.top, label: '对齐栏顶' },
      { targetY: bounds.bottom - candidate.height, guideY: bounds.bottom, label: '对齐栏底' },
    ]
    for (const o of sameCol) {
      targets.push(
        { targetY: o.rect.y + o.rect.height + gap, guideY: o.rect.y + o.rect.height + gap, label: `距${o.label} 1.5mm` },
        { targetY: o.rect.y - gap - candidate.height, guideY: o.rect.y - gap, label: `距${o.label} 1.5mm` },
        { targetY: o.rect.y, guideY: o.rect.y, label: `齐${o.label}顶` },
      )
    }
    let bestDist = threshold
    let picked: (typeof targets)[number] | null = null
    for (const t of targets) {
      if (t.targetY < bounds.top - 0.01 || t.targetY + candidate.height > bounds.bottom + 0.01) continue
      const dist = Math.abs(candidate.y - t.targetY)
      if (dist < bestDist) {
        bestDist = dist
        picked = t
      }
    }
    if (picked) {
      bestY = Math.round(picked.targetY * 1000) / 1000
      guides.push({ y: picked.guideY, x: bounds.left, width: bounds.width, label: picked.label })
    }
  }
  const snappedRect: Region = { ...candidate, y: bestY }
  const hit = sameCol.find(o => intersects(o.rect, snappedRect))
  return { rect: snappedRect, guides, collisionLabel: hit ? `与${hit.label}重叠` : '' }
}

function computeSubjectiveTextBox(
  template: Template,
  q: Template['questions'][number],
  r: Region,
  idx: number,
  fontPt: number,
  leadingPt: number,
) {
  const inset = subjectiveInsetXMm(template)
  const rcfg = resolveRegionConfig(q, r, idx)
  const pmt = promptForRegion(q, idx)
  const showNum = !rcfg.is_auto_cont && rcfg.show_number !== false
  const numText = pmt?.print_label ?? q.print_label ?? String(r.part_number ?? q.number ?? '')
  const hm = !rcfg.is_auto_cont && (showNum || rcfg.note)
    ? subjectiveHeaderHeightMm(showNum, numText, rcfg.note, r.width)
    : { headerTopMm: 2.0, extraHeightMm: 0 }
  const w = Math.max(4, r.width - 2 * inset)
  const trimmed = trimNoteHtml(pmt?.content_html || '')
  const availRichH = Math.max(0, r.height - hm.headerTopMm - 2.5 - hm.extraHeightMm)
  const textH = trimmed ? Math.min(availRichH, measureHtmlHeightMm(trimmed, w, fontPt, leadingPt, true, templateFontStack(template, 'subjective'))) : 0
  const desiredPad = trimmed ? subjectiveRichTopPadMm(trimmed, fontPt, leadingPt) : 0
  const richTopPad = trimmed ? Math.min(desiredPad, Math.max(0, availRichH - textH)) : 0
  const pdfTop = r.y + hm.headerTopMm + hm.extraHeightMm + richTopPad
  const halfLeadingMm = Math.max(0, (leadingPt - fontPt) * 0.5) * (25.4 / 72)
  const boxY = Math.max(r.y + 0.4, pdfTop - halfLeadingMm)
  const hasAutoImg = !rcfg.is_auto_cont && !!pmt?.image_asset_id && !rcfg.image_box
  const imgReserve = hasAutoImg
    ? Math.min(Math.max(0, r.height - hm.headerTopMm - 2.5 - hm.extraHeightMm), pmt?.image_height ?? 25)
    : 0
  const bottomY = r.y + r.height - 1.5 - imgReserve
  return {
    x: r.x + inset,
    y: boxY,
    w,
    h: Math.max(4, bottomY - boxY),
    halfLeadingMm: 0,
  }
}

export function Paper({
  value,
  page,
  selected,
  selectedGroup,
  draw,
  answerMode = false,
  forbiddenMode = false,
  readOnly = false,
  noteMode = false,
  bgMode = false,
  selectedNote,
  editing,
  onEdit,
  onTextChange,
  onApplyMeta,
  onNoteSelect,
  onNoteRegion,
  onNoteUpdate,
  onAutoFix,
  onSelect,
  onSelectGroup,
  onMoveObjectiveGroup,
  onRegion,
  onQuestionRegions,
  onBatchRegions,
  onAnswer,
  onForbidden,
  onQuestionImageBox,
  onBackgroundBox,
}: {
  value: Template
  page: number
  selected?: string
  selectedGroup?: string
  draw: boolean
  answerMode?: boolean
  forbiddenMode?: boolean
  readOnly?: boolean
  noteMode?: boolean
  bgMode?: boolean
  selectedNote?: string
  editing?: TextTarget | null
  onEdit?: (target: TextTarget | null) => void
  onTextChange?: (target: TextTarget, html: string) => void
  onApplyMeta?: (target: TextTarget, meta: QuestionMetaPatch) => void
  onNoteSelect?: (id: string) => void
  onNoteRegion?: (region: Region, id?: string) => void
  onNoteUpdate?: (id: string, patch: Partial<PrintNote>) => void
  onAutoFix?: () => void
  onSelect: (id: string, page?: number) => void
  onSelectGroup?: (id: string, page?: number) => void
  onMoveObjectiveGroup?: (id: string, target: { page: number; x: number; y: number }) => void
  onRegion: (id: string, region: Region, index?: number) => void
  onQuestionRegions?: (id: string, regions: Region[]) => void
  onBatchRegions?: (updates: RegionUpdate[]) => void
  onAnswer?: (id: string, letter: string) => void
  onForbidden?: (regions: Region[]) => void
  onQuestionImageBox?: (id: string, box: ImageBox, regionIndex?: number) => void
  onBackgroundBox?: (page: number, box: ImageBox) => void
}) {
  const { modal } = App.useApp()
  const width = value.paper === 'A3' ? 420 : 210
  const height = 297
  const svg = useRef<SVGSVGElement>(null)
  const start = useRef<Drag | null>(null)
  const [toolsHost, setToolsHost] = useState<HTMLDivElement | null>(null)
  const [expandedToolsHost, setExpandedToolsHost] = useState<HTMLDivElement | null>(null)
  const [expandedEditor, setExpandedEditor] = useState(false)
  useEffect(() => {
    if (!editing) setExpandedEditor(false)
  }, [editing])

  const editQ = editing?.kind === 'question' ? value.questions.find(q => q.id === editing.id) : undefined
  const editNote = editing?.kind === 'note' ? value.print_notes?.find(n => n.id === editing.id) : undefined
  const editRegion = editNote ?? editQ?.regions[editing?.index ?? 0]
  const prompt = editQ && editing ? promptForRegion(editQ, editing.index) : undefined
  const promptLabel = prompt?.print_label ?? editQ?.print_label ?? `第 ${editRegion?.part_number ?? editQ?.number} 题`
  const activeFontSize = templateFontSizePt(value, editNote ? 'note' : 'subjective')
  const activeLeading = value.leading ?? Math.max(activeFontSize, editNote ? 13 : 18)
  const editorBox =
    editing && editRegion?.page === page && !readOnly
      ? editNote
        ? {
            x: editNote.x,
            y: editNote.y,
            w: Math.max(4, editNote.width),
            h: Math.max(4, editNote.height),
            halfLeadingMm: Math.max(0, (activeLeading - activeFontSize) * 0.5) * (25.4 / 72),
          }
        : editQ
          ? computeSubjectiveTextBox(value, editQ, editRegion, editing.index, activeFontSize, activeLeading)
          : null
      : null

  const conflictSummary = useMemo(() => analyzeTemplateConflicts(value), [value])
  const pageConflicts = useMemo(() => conflictSummary.byPage(page), [conflictSummary, page])
  const [conflictsOpen, setConflictsOpen] = useState(false)

  function editAt(e: React.MouseEvent) {
    if (readOnly || forbiddenMode || !onEdit) return
    const box = svg.current!.getBoundingClientRect()
    const x = ((e.clientX - box.left) * width) / box.width
    const y = ((e.clientY - box.top) * height) / box.height
    const hit = (r: Region) => r.page === page && x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height
    const n = [...(value.print_notes || [])].sort((a, b) => Number(isOverlayNote(b)) - Number(isOverlayNote(a))).find(hit)
    if (n) {
      onNoteSelect?.(n.id)
      onEdit?.({ kind: 'note', id: n.id, index: 0 })
      return
    }
    for (const grp of value.objective_groups || []) {
      if (hit({ page: grp.page, x: grp.x, y: grp.y, width: grp.width, height: grp.height })) {
        onEdit?.(null)
        onSelectGroup?.(grp.id, grp.page)
        return
      }
    }
    for (const q of value.questions) {
      if (q.type !== 'subjective') continue
      const index = q.regions.findIndex(hit)
      if (index >= 0) {
        onSelect(q.id)
        onEdit?.({ kind: 'question', id: q.id, index })
        return
      }
    }
  }

  const [zoom, setZoom] = useState<number | null>(null)
  const [fitMode, setFitMode] = useState<'width' | 'page'>('width')
  const scroll = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const domLayerRef = useRef<HTMLDivElement>(null)
  const inlineHostRef = useRef<HTMLDivElement>(null)
  const [stageWidthPx, setStageWidthPx] = useState(0)
  const [fitPage, setFitPage] = useState(80)
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const update = () => setStageWidthPx(el.clientWidth)
    const ro = new ResizeObserver(update)
    ro.observe(el)
    update()
    return () => ro.disconnect()
  }, [width, height])
  useEffect(() => {
    const box = scroll.current
    if (!box) return
    function measure() {
      if (!box) return
      const css = getComputedStyle(box)
      const w = box.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight)
      const h = box.clientHeight - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom)
      if (w > 0 && h > 0) {
        setFitPage(Math.max(10, Math.min(100, Math.floor(((h * width) / (height * w)) * 100))))
      }
    }
    const observer = new ResizeObserver(measure)
    observer.observe(box)
    measure()
    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [width, height])

  const defaultWidthScale = value.paper === 'A3' ? 96 : 86
  const scale = zoom ?? (fitMode === 'width' ? defaultWidthScale : fitPage)
  useEffect(() => {
    const box = scroll.current
    if (!box) return
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      setZoom(cur => Math.max(10, Math.min(300, (cur ?? (fitMode === 'width' ? defaultWidthScale : fitPage)) + (event.deltaY < 0 ? 10 : -10))))
    }
    box.addEventListener('wheel', onWheel, { passive: false })
    return () => box.removeEventListener('wheel', onWheel)
  }, [fitMode, fitPage, defaultWidthScale])
  const [selectedForbidden, setSelectedForbidden] = useState<number | null>(null)
  const [multiIds, setMultiIds] = useState<string[]>([])
  const [groupOffset, setGroupOffset] = useState<{ dx: number; dy: number } | null>(null)
  const [draft, setDraft] = useState<Region | null>(null)
  const [snapGuides, setSnapGuides] = useState<SnapGuide[]>([])
  const [dragCollision, setDragCollision] = useState('')
  const [dragOrigin, setDragOrigin] = useState<Region | null>(null)
  const [optimisticCover, setOptimisticCover] = useState<{ origin: Region; target: Region; label: string; key: string } | null>(null)
  const moveRaf = useRef<number | null>(null)
  const [preview, setPreview] = useState<{ url: string; paper: string; page: number; key: string } | null>(null)
  const [showOsd, setShowOsd] = useState(false)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const assetImagesRef = useRef<Map<string, HTMLImageElement>>(new Map())
  const assetBlobUrlsRef = useRef<Map<string, string>>(new Map())
  const [assetTick, setAssetTick] = useState(0)
  const supportsRealtimeCanvas = !value.external_sheet
  const [previewWarnings, setPreviewWarnings] = useState<string[]>([])
  const [error, setError] = useState('')
  const [retrying, setRetrying] = useState(false)
  const [retry, setRetry] = useState(0)
  const previewCache = useRef<Map<string, PreviewCacheEntry>>(new Map())
  const activePreviewUrlRef = useRef('')
  activePreviewUrlRef.current = preview?.url || ''
  const payload = useMemo(() => buildVisualPreviewPayload(value), [value])
  const key = `${page}:${payload}`

  function storePreviewCache(cacheKey: string, entry: PreviewCacheEntry) {
    const map = previewCache.current
    const prev = map.get(cacheKey)
    if (prev && prev.url !== entry.url && prev.url !== activePreviewUrlRef.current) {
      URL.revokeObjectURL(prev.url)
    }
    map.delete(cacheKey)
    map.set(cacheKey, entry)
    while (map.size > 24) {
      const oldest = map.keys().next().value
      if (!oldest) break
      const oldEntry = map.get(oldest)
      map.delete(oldest)
      if (oldEntry && oldEntry.url !== entry.url && oldEntry.url !== activePreviewUrlRef.current) {
        URL.revokeObjectURL(oldEntry.url)
      }
    }
  }

  useEffect(() => {
    return () => {
      assetBlobUrlsRef.current.forEach(url => URL.revokeObjectURL(url))
      assetBlobUrlsRef.current.clear()
      assetImagesRef.current.clear()
    }
  }, [])

  useEffect(() => {
    if (!supportsRealtimeCanvas) return
    const needed = collectTemplateAssetIds(value, page)
    let cancelled = false
    for (const id of needed) {
      if (assetImagesRef.current.has(id)) continue
      void requestBlob(`/assets/${encodeURIComponent(id)}`)
        .then(blob => {
          if (cancelled) return
          const url = URL.createObjectURL(blob)
          const img = new Image()
          img.onload = () => {
            if (!cancelled) setAssetTick(t => t + 1)
          }
          img.src = url
          assetBlobUrlsRef.current.set(id, url)
          assetImagesRef.current.set(id, img)
        })
        .catch(() => {})
    }
    return () => {
      cancelled = true
    }
  }, [supportsRealtimeCanvas, value, page])

  useEffect(() => {
    if (!supportsRealtimeCanvas || !canvasRef.current) return
    renderSheetToCanvas(canvasRef.current, value, page, {
      showOsd: false,
      answerMode,
      editing: expandedEditor ? null : editing,
      skipRichText: true,
      assetImages: assetImagesRef.current,
    })
  }, [supportsRealtimeCanvas, value, page, answerMode, editing, expandedEditor, assetTick])

  useLayoutEffect(() => {
    if (!supportsRealtimeCanvas || !domLayerRef.current) return
    const layer = domLayerRef.current
    const run = () => {
      layer.querySelectorAll<HTMLElement>('.rich-editor').forEach(el => fitLines(el))
    }
    run()
    let cancelled = false
    const onFonts = () => {
      if (!cancelled) run()
    }
    void document.fonts?.ready?.then(onFonts).catch(() => {})
    document.fonts?.addEventListener?.('loadingdone', onFonts)
    return () => {
      cancelled = true
      document.fonts?.removeEventListener?.('loadingdone', onFonts)
    }
  }, [supportsRealtimeCanvas, value, page, stageWidthPx, editing, expandedEditor])

  useEffect(() => {
    if (supportsRealtimeCanvas) {
      setError('')
      setRetrying(false)
      setOptimisticCover(null)
      return
    }
    const cached = previewCache.current.get(key)
    if (cached) {
      previewCache.current.delete(key)
      previewCache.current.set(key, cached)
      setError('')
      setRetrying(false)
      setPreviewWarnings(cached.warnings)
      setPreview({ url: cached.url, paper: value.paper, page, key })
      setOptimisticCover(null)
      return
    }
    let cancelled = false
    let activeAbort: AbortController | null = null
    setError('')
    setRetrying(false)
    const sameContext = preview && preview.paper === value.paper && preview.page === page
    const delay = supportsRealtimeCanvas ? 350 : (sameContext ? (optimisticCover ? 80 : 180) : 25)
    const timers: number[] = []

    const fetchWithRetry = async (attempt: number) => {
      if (cancelled) return
      const attemptAbort = new AbortController()
      activeAbort = attemptAbort
      const timeoutId = window.setTimeout(() => attemptAbort.abort(), 20000)
      timers.push(timeoutId)
      try {
        const { blob, headers } = await requestBlobWithHeaders(`/templates/preview?page=${page}`, {
          method: 'POST',
          body: payload,
          signal: attemptAbort.signal,
        })
        window.clearTimeout(timeoutId)
        if (cancelled) return
        const warnings = parsePreviewWarnings(headers)
        const url = URL.createObjectURL(blob)
        storePreviewCache(key, { url, warnings })
        setPreviewWarnings(warnings)
        setPreview({ url, paper: value.paper, page, key })
        setError('')
        setRetrying(false)
        setOptimisticCover(null)
      } catch (e) {
        window.clearTimeout(timeoutId)
        if (cancelled) return
        if (attempt < 2 && isTransientPreviewError(e)) {
          setRetrying(true)
          const waitTimer = window.setTimeout(() => { void fetchWithRetry(attempt + 1) }, 600 * (attempt + 1))
          timers.push(waitTimer)
          return
        }
        setRetrying(false)
        setOptimisticCover(null)
        setError((e as Error)?.message || '预览生成失败，请重试')
      }
    }

    const startTimer = window.setTimeout(() => { void fetchWithRetry(0) }, delay)
    timers.push(startTimer)
    return () => {
      cancelled = true
      for (const id of timers) window.clearTimeout(id)
      activeAbort?.abort()
    }
  }, [supportsRealtimeCanvas, editing, expandedEditor, payload, page, key, retry, value.paper])

  // Silently prefetch the opposite side when idle on 2-sided sheets for instant page flips
  useEffect(() => {
    if (supportsRealtimeCanvas || value.sides !== 2 || !preview || preview.key !== key || error || retrying || start.current !== null || editing) return
    const otherPage = page === 1 ? 2 : 1
    const otherKey = `${otherPage}:${payload}`
    if (previewCache.current.has(otherKey)) return
    const abort = new AbortController()
    const timer = window.setTimeout(async () => {
      if (start.current !== null) return
      try {
        const { blob, headers } = await requestBlobWithHeaders(`/templates/preview?page=${otherPage}`, {
          method: 'POST',
          body: payload,
          signal: abort.signal,
        })
        if (abort.signal.aborted) return
        const url = URL.createObjectURL(blob)
        storePreviewCache(otherKey, { url, warnings: parsePreviewWarnings(headers) })
      } catch {
        // Silent best-effort prefetch
      }
    }, 350)
    return () => {
      window.clearTimeout(timer)
      abort.abort()
    }
  }, [value.sides, page, payload, key, preview, error, retrying])

  useEffect(() => () => {
    if (moveRaf.current !== null) cancelAnimationFrame(moveRaf.current)
    for (const entry of previewCache.current.values()) URL.revokeObjectURL(entry.url)
    previewCache.current.clear()
  }, [])

  useEffect(() => {
    start.current = null
    setDraft(null)
    setGroupOffset(null)
    setMultiIds([])
    setSelectedForbidden(null)
    setSnapGuides([])
    setDragCollision('')
    setDragOrigin(null)
    setOptimisticCover(null)
  }, [page, value.id, forbiddenMode, noteMode, draw, answerMode, readOnly])

  function handleCanvasKeyDown(event: React.KeyboardEvent) {
    if (editorBox) return
    if (answerMode) {
      answerKey(event)
      return
    }
    if (readOnly || draw || forbiddenMode || event.ctrlKey || event.metaKey || event.altKey) return
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    const delta = (event.key === 'ArrowUp' ? -1 : 1) * (event.shiftKey ? 5 : 1)
    if (selectedGroupIdSafe(selectedGroup)) {
      const grp = (value.objective_groups || []).find(g => g.id === selectedGroup && g.page === page)
      if (!grp) return
      event.preventDefault()
      const bounds = columnBounds(value, page, grp.x)
      const nextY = Math.round(Math.max(bounds.top, Math.min(Math.max(bounds.top, bounds.bottom - grp.height), grp.y + delta)) * 1000) / 1000
      if (nextY !== grp.y) onMoveObjectiveGroup?.(grp.id, { page, x: grp.x, y: nextY })
      return
    }
    if (selected) {
      const q = value.questions.find(item => item.id === selected && item.type === 'subjective')
      const idx = q?.regions.findIndex(r => r.page === page) ?? -1
      if (q && idx >= 0) {
        event.preventDefault()
        const reg = q.regions[idx]
        const bounds = columnBounds(value, page, reg.x)
        const nextY = Math.round(Math.max(bounds.top, Math.min(Math.max(bounds.top, bounds.bottom - reg.height), reg.y + delta)) * 1000) / 1000
        if (nextY !== reg.y) {
          const moved = { ...reg, y: nextY, anchor_y: nextY }
          const isLinked = onQuestionRegions && !q.parts && !q.print_parts && (q.regions.some(r => r.auto_split) || (q.regions.length > 1 && value.auto_split_across_pages))
          if (isLinked) {
            onQuestionRegions(q.id, moveLinkedSplitRegions(value, q, idx, moved, false))
          } else {
            onRegion(q.id, moved, idx)
          }
        }
        return
      }
    }
    if (selectedNote) {
      const note = (value.print_notes || []).find(n => n.id === selectedNote && n.page === page)
      if (note) {
        event.preventDefault()
        const bounds = columnBounds(value, page, note.x)
        const overlay = isOverlayNote(note)
        const minY = overlay ? 0 : bounds.top
        const maxY = Math.max(minY, (overlay ? 297 : bounds.bottom) - note.height)
        const nextY = Math.round(Math.max(minY, Math.min(maxY, note.y + delta)) * 1000) / 1000
        if (nextY !== note.y) onNoteRegion?.({ page, x: note.x, y: nextY, width: note.width, height: note.height }, note.id)
      }
    }
  }
  function selectedGroupIdSafe(gid?: string) {
    return !!gid && (value.objective_groups || []).some(g => g.id === gid && g.page === page)
  }

  useEffect(() => {
    if (answerMode && selected) svg.current?.querySelector(`[data-question-id="${selected}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [selected, page, answerMode])

  const objective = value.questions.filter(q => q.type !== 'subjective').sort((a, b) => compareQuestionNumbers(a.number, b.number))
  function answerKey(event: React.KeyboardEvent) {
    if (!answerMode || readOnly || event.ctrlKey || event.metaKey || event.altKey) return
    const index = Math.max(0, objective.findIndex(q => q.id === selected))
    const q = objective[index]
    if (!q) return
    const letter = /^[1-7]$/.test(event.key) ? 'ABCDEFG'[Number(event.key) - 1] : /^[a-g]$/i.test(event.key) ? event.key.toUpperCase() : ''
    if (letter && 'ABCDEFG'.slice(0, q.options).includes(letter)) {
      event.preventDefault()
      onAnswer?.(q.id, letter)
    } else if (['Enter', '8', 'ArrowRight', 'ArrowLeft'].includes(event.key) || (event.key === '6' && q.options <= 5)) {
      event.preventDefault()
      const next = objective[Math.max(0, Math.min(objective.length - 1, index + (event.key === 'ArrowLeft' ? -1 : 1)))]
      onSelect(next.id, next.regions[0]?.page)
    }
  }

  const visible = preview?.paper === value.paper && preview.page === page ? preview : null
  const pending = preview?.key !== key
  function minimumY(x: number) {
    const panels = value.paper === 'A3' ? value.sheet_columns || 2 : 1
    const panelWidth = (width - 24 - (panels - 1) * 8) / panels
    return sheetBodyTop(value, page, x < 12 + panelWidth ? 0 : 1)
  }
  function point(event: React.PointerEvent) {
    const rect = svg.current!.getBoundingClientRect()
    const x = Math.max(0, Math.min(width, ((event.clientX - rect.left) / rect.width) * width))
    return { x, y: Math.max(0, Math.min(height, ((event.clientY - rect.top) / rect.height) * height)) }
  }
  function computeImageBox(p: { x: number; y: number }, s: Drag, maxW: number, maxH: number, base: ImageBox): ImageBox {
    if (s.resize) {
      const w = Math.max(8, Math.min(maxW - base.x, base.width + (p.x - s.x)))
      const h = Math.max(8, Math.min(maxH - base.y, base.height + (p.y - s.y)))
      return { x: base.x, y: base.y, width: w, height: h }
    }
    const nx = Math.max(0, Math.min(maxW - base.width, base.x + (p.x - s.x)))
    const ny = Math.max(0, Math.min(maxH - base.height, base.y + (p.y - s.y)))
    return { x: nx, y: ny, width: base.width, height: base.height }
  }

  function objGroupDraftRegion(p: { x: number; y: number }, s: Drag): Region {
    const grp = s.objGroup!
    const targetX = grp.x + (p.x - s.x)
    const bounds = columnBounds(value, page, targetX)
    const rawY = grp.y + (p.y - s.y)
    const maxY = Math.max(bounds.top, SHEET_BODY_BOTTOM - grp.height)
    const y = Math.round(Math.max(bounds.top, Math.min(maxY, rawY)) * 1000) / 1000
    return { page, x: bounds.left, y, width: bounds.width, height: grp.height }
  }

  function regionAt(p: { x: number; y: number }, s: Drag): Region {
    if (s.objGroup) return objGroupDraftRegion(p, s)
    if (s.bgImage) {
      const b = computeImageBox(p, s, width, height, s.bgImage.box)
      return { page, x: b.x, y: b.y, width: b.width, height: b.height }
    }
    if (s.qImage) {
      const r = s.qImage.region
      const b = computeImageBox(p, s, r.width, r.height, s.qImage.box)
      return { page, x: r.x + b.x, y: r.y + b.y, width: b.width, height: b.height }
    }
    if (s.note) return noteRegion(value, page, s, p, s.region, s.resize)
    if (!s.forbidden && value.questions.find(q => q.id === s.qid)?.type === 'subjective') return subjectiveRegion(value, page, s, p, s.region, s.resize)
    if (s.forbidden) return forbiddenRegion(value, page, s, p, s.region, s.resize)
    const bottom = value.print_style === 'standard-v2' ? SHEET_BODY_BOTTOM : height - 8
    const x = s.region ? Math.max(0, Math.min(width - 8 - s.region.width, s.region.x + p.x - s.x)) : Math.min(s.x, p.x)
    return s.region
      ? { ...s.region, x, y: Math.max(minimumY(x), Math.min(bottom - s.region.height, s.region.y + p.y - s.y)) }
      : { page, x, y: Math.max(minimumY(x), Math.min(s.y, p.y)), width: Math.abs(s.x - p.x), height: Math.abs(Math.min(s.y, bottom) - Math.min(p.y, bottom)) }
  }

  function clampGroupDelta(items: GroupItem[], dx: number, dy: number) {
    const bottom = value.print_style === 'standard-v2' ? SHEET_BODY_BOTTOM : height - 8
    let minDx = -Infinity, maxDx = Infinity, minDy = -Infinity, maxDy = Infinity
    for (const { region: r } of items) {
      minDx = Math.max(minDx, -r.x)
      maxDx = Math.min(maxDx, width - 8 - r.x - r.width)
      minDy = Math.max(minDy, 8 - r.y)
      maxDy = Math.min(maxDy, bottom - r.y - r.height)
    }
    return { dx: Math.max(minDx, Math.min(maxDx, dx)), dy: Math.max(minDy, Math.min(maxDy, dy)) }
  }

  function computeMoveSnap(p: { x: number; y: number }, s: Drag, disableSnap: boolean) {
    const raw = regionAt(p, s)
    if (s.marquee || s.bgImage || s.qImage || (s.note && (!s.region || !('overlay' in s.region) || isOverlayNote(s.region as PrintNote)))) {
      return { rect: raw, guides: [] as SnapGuide[], collisionLabel: '' }
    }
    if (s.resize) {
      return { rect: raw, guides: [] as SnapGuide[], collisionLabel: '' }
    }
    const obstacles = collectObstacles(value, page, {
      qid: s.qid || undefined,
      rIndex: s.index,
      objGroupId: s.objGroup?.id,
      noteId: s.note ? s.qid : undefined,
      forbiddenIdx: s.forbidden ? s.index : undefined,
    })
    return snapVerticalPosition(value, raw, obstacles, disableSnap)
  }

  function finish(event: React.PointerEvent) {
    if (moveRaf.current !== null) {
      cancelAnimationFrame(moveRaf.current)
      moveRaf.current = null
    }
    const s = start.current
    start.current = null
    setDraft(null)
    setGroupOffset(null)
    setSnapGuides([])
    setDragCollision('')
    setDragOrigin(null)
    if (!s || readOnly) return
    const p = point(event)
    if (s.marquee) {
      const box: Region = { page, x: Math.min(s.x, p.x), y: Math.min(s.y, p.y), width: Math.abs(p.x - s.x), height: Math.abs(p.y - s.y) }
      if (box.width < 1 && box.height < 1) {
        if (!s.shift) setMultiIds([])
        return
      }
      const hits = value.questions.filter(q => q.regions.some(r => r.page === page && intersects(r, box))).map(q => q.id)
      const next = s.shift ? [...new Set([...multiIds, ...hits])] : hits
      setMultiIds(next)
      if (hits.length) onSelect(hits[0])
      return
    }
    if (s.objGroup) {
      if (Math.abs(p.x - s.x) + Math.abs(p.y - s.y) < 0.5) return
      const { rect: next } = computeMoveSnap(p, s, event.altKey)
      setOptimisticCover({
        origin: { page, x: s.objGroup.x, y: s.objGroup.y, width: s.objGroup.width, height: s.objGroup.height },
        target: next,
        label: '选择题组',
        key,
      })
      onMoveObjectiveGroup?.(s.objGroup.id, { page, x: next.x, y: next.y })
      return
    }
    if (s.group) {
      if (Math.abs(p.x - s.x) + Math.abs(p.y - s.y) < 0.5) return
      const { dx, dy } = clampGroupDelta(s.group, p.x - s.x, p.y - s.y)
      const updates: RegionUpdate[] = s.group.map(item => ({
        id: item.qid,
        index: item.index,
        region: {
          ...item.region,
          x: Math.round((item.region.x + dx) * 1000) / 1000,
          y: Math.round((item.region.y + dy) * 1000) / 1000,
        },
      }))
      if (onBatchRegions) onBatchRegions(updates)
      else for (const u of updates) onRegion(u.id, u.region, u.index)
      return
    }
    if ((s.region || s.qImage || s.bgImage) && Math.abs(p.x - s.x) + Math.abs(p.y - s.y) < 0.5) {
      if (!s.resize && !s.forbidden && !s.qImage && !s.bgImage && onEdit) {
        if (s.note && s.qid) {
          onNoteSelect?.(s.qid)
          onEdit({ kind: 'note', id: s.qid, index: 0 })
        } else if (s.qid && s.index !== undefined) {
          const clickedQ = value.questions.find(item => item.id === s.qid)
          if (clickedQ?.type === 'subjective') {
            onEdit({ kind: 'question', id: clickedQ.id, index: s.index })
          }
        }
      }
      return
    }
    if (s.bgImage) {
      onBackgroundBox?.(page, roundBox(computeImageBox(p, s, width, height, s.bgImage.box)))
      return
    }
    if (s.qImage) {
      const r = s.qImage.region
      onQuestionImageBox?.(s.qid, roundBox(computeImageBox(p, s, r.width, r.height, s.qImage.box)), s.index)
      return
    }
    const { rect: next } = computeMoveSnap(p, s, event.altKey)
    if (s.note) {
      if (s.region) {
        setOptimisticCover({ origin: s.region, target: next, label: '版面文字', key })
      }
      onNoteRegion?.(next, s.region ? s.qid : undefined)
    } else if (s.forbidden) {
      if (next.width < 10 || next.height < 8) return
      const areas = [...(value.forbidden_regions || [])]
      if (s.index === undefined) {
        areas.push(next)
        setSelectedForbidden(areas.length - 1)
      } else areas[s.index] = next
      onForbidden?.(areas)
    } else if (next.width > 2 && next.height > 2) {
      const rounded = Object.fromEntries(Object.entries(next).map(([k, v]) => [k, typeof v === 'number' ? Math.round(v * 1000) / 1000 : v])) as Region
      const q = value.questions.find(item => item.id === s.qid)
      const shouldLinkSplit =
        !!q &&
        q.type === 'subjective' &&
        !q.parts &&
        !q.print_parts &&
        s.index !== undefined &&
        !!onQuestionRegions &&
        (q.regions.some(r => r.auto_split) || value.auto_split_across_pages !== false)
      if (shouldLinkSplit && q && s.index !== undefined) {
        const linked = moveLinkedSplitRegions(value, q, s.index, rounded, !!s.resize)
        const samePageSeg = linked.find(r => r.page === page) || linked[0]
        if (s.region && samePageSeg) {
          setOptimisticCover({ origin: s.region, target: samePageSeg, label: `第${q.number}题`, key })
        }
        onQuestionRegions(q.id, linked)
      } else {
        if (s.region) {
          setOptimisticCover({ origin: s.region, target: rounded, label: `第${q?.number ?? ''}题`, key })
        }
        onRegion(s.qid, rounded, s.index)
      }
    }
  }

  function dragNote(e: React.PointerEvent, note: PrintNote) {
    e.stopPropagation()
    onNoteSelect?.(note.id)
    if (readOnly) return
    if (editorBox) {
      onEdit?.(null)
      return
    }
    setDragOrigin(note)
    start.current = { ...point(e), qid: note.id, note: true, region: note }
    svg.current!.setPointerCapture(e.pointerId)
  }

  function focusConflict(conflict: TemplateConflict) {
    if (conflict.page) {
      // page switch happens via target callbacks when available
    }
    const first = conflict.targets[0]
    if (!first) return
    if (first.kind === 'objective_group') {
      onSelectGroup?.(first.id, conflict.page)
    } else if (first.kind === 'question') {
      onSelect(first.id, conflict.page)
    } else if (first.kind === 'print_note') {
      onNoteSelect?.(first.id)
      onEdit?.({ kind: 'note', id: first.id, index: 0 })
    }
  }

  const managedGroupIds = new Set((value.objective_groups || []).map(g => g.id))
  const CSS_PX_PER_MM = 96 / 25.4
  const pxPerMm = stageWidthPx > 0 ? stageWidthPx / width : CSS_PX_PER_MM
  const stageScale = pxPerMm / CSS_PX_PER_MM
  const editorTextStyle = {
    fontFamily: templateFontStack(value, editNote ? 'note' : 'subjective'),
    fontSize: activeFontSize + 'pt',
    lineHeight: activeLeading + 'pt',
  }
  const activeHtml = editNote?.html ?? prompt?.content_html ?? ''
  const editingKey = editing ? `${editing.kind}:${editing.id}:${editing.index}` : ''
  useEffect(() => {
    if (!editing || expandedEditor || readOnly || !editorBox || !editRegion) return
    const raf = requestAnimationFrame(() => {
      const editorEl = inlineHostRef.current?.querySelector('.rich-editor') as HTMLElement | null
      if (!editorEl) return
      const overflowPx = editorEl.scrollHeight - editorEl.clientHeight
      if (overflowPx <= 2) return
      const extraMm = Math.ceil((overflowPx / CSS_PX_PER_MM) * 2) / 2 + 2
      const maxH = Math.max(editRegion.height, SHEET_BODY_BOTTOM - editRegion.y)
      const nextH = Math.min(maxH, Math.round((editRegion.height + extraMm) * 10) / 10)
      if (nextH <= editRegion.height + 0.4) return
      if (editing.kind === 'question' && editQ) {
        onRegion(editQ.id, { ...editRegion, height: nextH }, editing.index)
      } else if (editing.kind === 'note' && editNote) {
        onNoteRegion?.({ ...editNote, height: nextH }, editNote.id)
      }
    })
    return () => cancelAnimationFrame(raf)
  }, [activeHtml, editingKey, editorBox?.h, expandedEditor, readOnly])
  const editInitialHtmlRef = useRef<{ key: string; html: string }>({ key: '', html: '' })
  if (editingKey && editInitialHtmlRef.current.key !== editingKey) {
    editInitialHtmlRef.current = { key: editingKey, html: activeHtml }
  } else if (!editingKey && editInitialHtmlRef.current.key) {
    editInitialHtmlRef.current = { key: '', html: '' }
  }
  const hasRichEditChanges = !!editingKey && activeHtml !== editInitialHtmlRef.current.html
  const requestDiscardOrCloseRichEdit = (closeAction: () => void) => {
    if (!hasRichEditChanges) {
      closeAction()
      return
    }
    const inst = modal.confirm({
      title: '内容已修改，确定退出编辑？',
      content: '你可以保留当前修改退出，或放弃本次文本改动并还原。',
      okText: '保留修改并退出',
      cancelText: '继续编辑',
      footer: (_originNode, { OkBtn, CancelBtn }) => (
        <Space>
          <Button
            danger
            onClick={() => {
              if (editing) onTextChange?.(editing, editInitialHtmlRef.current.html)
              inst.destroy()
              closeAction()
            }}
          >
            放弃修改并退出
          </Button>
          <CancelBtn />
          <OkBtn />
        </Space>
      ),
      onOk: () => closeAction(),
    })
  }
  const editorMetaHandler =
    editing && onApplyMeta && editing.kind === 'question'
      ? (meta: QuestionMetaPatch) => onApplyMeta(editing, meta)
      : undefined
  const otherQuestionNumbers = useMemo(
    () =>
      editing?.kind === 'question'
        ? value.questions.filter(q => q.id !== editing.id).flatMap(questionAllNumbers).map(questionNumberStr)
        : [],
    [value.questions, editing],
  )
  const conflictPopoverContent = conflictSummary.conflicts.length > 0 ? (
    <div className="paper-conflict-popover">
      {!readOnly && onAutoFix && (
        <div className="paper-conflict-popover-head">
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>共 {conflictSummary.conflicts.length} 项待调整（可保存草稿）</Typography.Text>
          <Button size="small" type="primary" onClick={() => { setConflictsOpen(false); onAutoFix() }}>
            一键自动处理
          </Button>
        </div>
      )}
      <div className="paper-conflict-list">
        {conflictSummary.conflicts.map(conflict => (
          <button
            type="button"
            key={conflict.id}
            className="paper-conflict-item"
            onClick={() => { setConflictsOpen(false); focusConflict(conflict) }}
          >
            <Tag color={conflict.severity === 'error' ? 'red' : 'orange'} style={{ marginInlineEnd: 6 }}>
              {conflict.page ? `${conflict.page === 1 ? '正' : '背'}` : '卡'}
            </Tag>
            <span>{conflict.message}</span>
          </button>
        ))}
      </div>
    </div>
  ) : null

  return (
    <div className="paper-canvas-shell">
      <div className="paper-toolbar-row">
        <Space size={6} wrap>
          <Button size="small" icon={<ZoomOutOutlined />} disabled={scale <= 10} onClick={() => setZoom(Math.max(10, scale - 10))}>
            缩小
          </Button>
          <Button
            size="small"
            type={zoom === null && fitMode === 'width' ? 'primary' : 'default'}
            onClick={() => {
              setZoom(null)
              setFitMode('width')
            }}
          >
            适合宽度
          </Button>
          <Button
            size="small"
            type={zoom === null && fitMode === 'page' ? 'primary' : 'default'}
            onClick={() => {
              setZoom(null)
              setFitMode('page')
            }}
          >
            整页
          </Button>
          <Tooltip title="相对当前画布宽度占比，点击恢复满宽 100%（支持 Ctrl+滚轮缩放）">
            <Button size="small" onClick={() => setZoom(100)}>
              宽 {scale}%
            </Button>
          </Tooltip>
          <Button size="small" icon={<ZoomInOutlined />} disabled={scale >= 300} onClick={() => setZoom(Math.min(300, scale + 10))}>
            放大
          </Button>
          {multiIds.length > 1 && (
            <>
              <Tag color="blue" style={{ marginInlineEnd: 0 }}>
                已框选 {multiIds.length} 题（拖动可整体移动）
              </Tag>
              <Button size="small" type="text" onClick={() => setMultiIds([])}>
                取消多选
              </Button>
            </>
          )}
          {conflictSummary.conflicts.length > 0 && (
            <Space size={4}>
              <Popover
                trigger="click"
                open={conflictsOpen}
                onOpenChange={setConflictsOpen}
                placement="bottomLeft"
                title="待调整项（点击定位到画布）"
                content={conflictPopoverContent}
              >
                <Button size="small" danger type="dashed" icon={<WarningOutlined />}>
                  {conflictSummary.conflicts.length} 项待调整
                </Button>
              </Popover>
              {!readOnly && onAutoFix && (
                <Button size="small" type="primary" onClick={onAutoFix}>
                  一键自动处理
                </Button>
              )}
            </Space>
          )}
        </Space>
        {error ? (
          <Space size={6} wrap>
            <Typography.Text type="danger" style={{ fontSize: 12 }}>预览生成失败：{error}</Typography.Text>
            <Button size="small" onClick={() => setRetry(v => v + 1)}>重试</Button>
            {!readOnly && onAutoFix && (
              <Button size="small" type="primary" onClick={onAutoFix}>一键自动处理</Button>
            )}
          </Space>
        ) : (
          <Space size={10} wrap>
            {!value.external_sheet && (
              <Space size={4}>
                <Switch size="small" checked={showOsd} onChange={setShowOsd} aria-label="开启 OSD 定位层" />
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>OSD 定位层</Typography.Text>
              </Space>
            )}
            {!supportsRealtimeCanvas && previewWarnings.length > 0 && (
              <Tooltip title={previewWarnings.join('；')}>
                <Tag color="warning" style={{ marginInlineEnd: 0 }}>部分内容已降级预览</Tag>
              </Tooltip>
            )}
            {!supportsRealtimeCanvas && (retrying || pending) && (
              <Typography.Text type="secondary" role="status" style={{ fontSize: 12 }}>
                {retrying ? '预览重试中…' : '更新预览中…'}
              </Typography.Text>
            )}
          </Space>
        )}
      </div>

      {editorBox && (
        <div className="paper-edit-bar is-compact">
          <div className="paper-edit-compact-row">
            {!expandedEditor && <div className="paper-edit-tools-slot" ref={setToolsHost} />}
            <Space size={6} className="paper-edit-compact-actions">
              {editNote && onNoteUpdate && (
                <Tooltip title={isOverlayNote(editNote) ? '叠加态：置于最顶层可覆盖' : '独立占位：排版避让此文字框'}>
                  <Space size={4}>
                    <Switch
                      size="small"
                      aria-label="版面文字叠加态"
                      checked={isOverlayNote(editNote)}
                      onChange={overlay => onNoteUpdate(editNote.id, { overlay })}
                    />
                    <span className="paper-edit-meta">叠加</span>
                  </Space>
                </Tooltip>
              )}
              <Button size="small" type="text" icon={expandedEditor ? <CompressOutlined /> : <ExpandOutlined />} onClick={() => setExpandedEditor(v => !v)}>
                {expandedEditor ? '回纸面' : '放大'}
              </Button>
            </Space>
          </div>
        </div>
      )}

      {forbiddenMode && (
        <Space wrap>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>拖动添加横向占满本栏的禁答区；拖动移动位置，拖动底边调整高度。</Typography.Text>
          <Button
            size="small"
            danger
            disabled={readOnly || selectedForbidden === null}
            onClick={() => {
              onForbidden?.((value.forbidden_regions || []).filter((_, i) => i !== selectedForbidden))
              setSelectedForbidden(null)
            }}
          >
            删除选中禁答区
          </Button>
        </Space>
      )}

      <div ref={scroll} className={`paper-scroll${!supportsRealtimeCanvas && pending ? ' is-syncing' : ''}`}>
        <div
          ref={stageRef}
          className="paper-stage"
          style={{
            position: 'relative',
            width: `${scale}%`,
            minWidth: 0,
            marginInline: 'auto',
          }}
        >
          {supportsRealtimeCanvas && (
            <canvas
              ref={canvasRef}
              aria-hidden="true"
              style={{
                width: '100%',
                height: 'auto',
                display: 'block',
                background: '#ffffff',
                borderRadius: 2,
                boxShadow: '0 2px 12px rgba(15, 23, 42, 0.08)',
              }}
            />
          )}
          <svg
            ref={svg}
            tabIndex={0}
            onDoubleClick={editAt}
            onKeyDown={handleCanvasKeyDown}
            style={supportsRealtimeCanvas ? { position: 'absolute', inset: 0, width: '100%', height: '100%', minWidth: 0 } : { width: '100%', minWidth: 0, marginInline: 'auto', display: 'block' }}
            className={`paper-svg ${draw || forbiddenMode || noteMode ? 'drawing' : ''}`}
            viewBox={`0 0 ${width} ${height}`}
            aria-label={answerMode ? '点击选项或使用数字键设置标准答案' : '题卡打印预览与答题区域编辑'}
          onPointerDown={e => {
            if (editorBox) {
              onEdit?.(null)
              return
            }
            if (answerMode) {
              e.currentTarget.focus()
              return
            }
            if (readOnly) return
            if (!noteMode && !forbiddenMode && !draw) {
              start.current = { ...point(e), qid: '', marquee: true, shift: e.shiftKey }
              setDraft(null)
              setGroupOffset(null)
              setSnapGuides([])
              setDragCollision('')
              setDragOrigin(null)
              e.currentTarget.setPointerCapture(e.pointerId)
              return
            }
            if (!noteMode && !forbiddenMode && (!draw || !selected)) return
            start.current = { ...point(e), qid: selected || '', forbidden: forbiddenMode, note: noteMode }
            setDraft(null)
            setSnapGuides([])
            setDragCollision('')
            setDragOrigin(null)
            e.currentTarget.setPointerCapture(e.pointerId)
          }}
          onPointerMove={e => {
            const s = start.current
            if (!s) return
            const p = point(e)
            const alt = e.altKey
            if (moveRaf.current !== null) cancelAnimationFrame(moveRaf.current)
            moveRaf.current = requestAnimationFrame(() => {
              moveRaf.current = null
              if (!start.current) return
              if (s.marquee) {
                setDraft({ page, x: Math.min(s.x, p.x), y: Math.min(s.y, p.y), width: Math.abs(p.x - s.x), height: Math.abs(p.y - s.y) })
                setSnapGuides([])
                setDragCollision('')
                return
              }
              if (s.group) {
                setGroupOffset(clampGroupDelta(s.group, p.x - s.x, p.y - s.y))
                setSnapGuides([])
                setDragCollision('')
                return
              }
              const { rect, guides, collisionLabel } = computeMoveSnap(p, s, alt)
              setDraft(rect)
              setSnapGuides(guides)
              setDragCollision(collisionLabel)
            })
          }}
          onPointerUp={finish}
          onPointerCancel={() => {
            if (moveRaf.current !== null) {
              cancelAnimationFrame(moveRaf.current)
              moveRaf.current = null
            }
            start.current = null
            setDraft(null)
            setGroupOffset(null)
            setSnapGuides([])
            setDragCollision('')
            setDragOrigin(null)
          }}
        >
          <rect width={width} height={height} fill={supportsRealtimeCanvas ? 'transparent' : 'white'} />
          {!supportsRealtimeCanvas && visible && (
            <image href={visible.url} x={0} y={0} width={width} height={height} preserveAspectRatio="none" pointerEvents="none" />
          )}
          {showOsd && !value.external_sheet && (() => {
            const fids = v4FiducialsMm(width, height)
            const bits = encodePageBits(value, page)
            const cols = value.paper === 'A3' ? (value.sheet_columns || 2) : 1
            const colBoxes = Array.from({ length: cols }, (_, col) => columnBounds(value, page, 12, col))
            return (
              <g pointerEvents="none">
                {colBoxes.map(col => (
                  <rect
                    key={`osd-col-${col.panel}`}
                    x={col.left}
                    y={col.top}
                    width={col.width}
                    height={SHEET_BODY_BOTTOM - col.top}
                    fill="none"
                    stroke="#1677ff88"
                    strokeWidth={0.25}
                    strokeDasharray="1.5 1"
                  />
                ))}
                {(value.layout_version || 2) >= 4 && fids.map(f => (
                  <g key={`osd-fid-${f.id}`}>
                    <rect x={f.x - 3.3} y={f.y - 3.3} width={6.6} height={6.6} fill="none" stroke="#52c41a" strokeWidth={0.35} />
                    <text
                      x={f.x}
                      y={f.y < 20 ? f.y + 5.8 : f.y - 3.8}
                      textAnchor="middle"
                      fontSize={2.3}
                      fontWeight={700}
                      fill="#389e0d"
                    >
                      {f.id}
                    </text>
                  </g>
                ))}
                {value.questions.flatMap(q =>
                  q.type === 'subjective'
                    ? []
                    : q.regions.flatMap((r, ri) =>
                        r.page !== page
                          ? []
                          : choiceCenters(q, r).map(item => (
                              <circle key={`osd-c-${q.id}-${ri}-${item.letter}`} cx={item.x} cy={item.y} r={0.45} fill="#1677ff" />
                            )),
                      ),
                )}
                <rect x={14} y={10.5} width={96} height={3.6} rx={0.6} fill="rgba(22, 119, 255, 0.9)" />
                <text x={15.6} y={12.9} fontSize={2.1} fontWeight={600} fill="#ffffff" fontFamily="monospace">
                  {`OSD · ${value.paper} 第${page}/${value.sides || 1}面 · ${bits.join('')}`}
                </text>
              </g>
            )
          })()}

          {bgMode && !readOnly && !forbiddenMode && !noteMode && !editorBox && value.background_assets?.[String(page)] && (() => {
            const box = value.background_boxes?.[String(page)] || { x: 0, y: 0, width, height }
            return (
              <g>
                <rect
                  x={box.x}
                  y={box.y}
                  width={box.width}
                  height={box.height}
                  fill="#0866ff0d"
                  stroke="#0866ff"
                  strokeWidth={0.5}
                  strokeDasharray="3 1.5"
                  style={{ cursor: 'move' }}
                  onPointerDown={e => {
                    e.stopPropagation()
                    start.current = { ...point(e), qid: '', bgImage: { box } }
                    svg.current!.setPointerCapture(e.pointerId)
                  }}
                >
                  <title>拖动移动底图位置</title>
                </rect>
                <rect
                  aria-label="缩放当前面底图"
                  x={box.x + box.width - 3}
                  y={box.y + box.height - 3}
                  width={6}
                  height={6}
                  rx={0.8}
                  fill="#0866ff"
                  style={{ cursor: 'nwse-resize' }}
                  onPointerDown={e => {
                    e.stopPropagation()
                    start.current = { ...point(e), qid: '', bgImage: { box }, resize: true }
                    svg.current!.setPointerCapture(e.pointerId)
                  }}
                >
                  <title>拖动右下角自由缩放底图</title>
                </rect>
              </g>
            )
          })()}

          {/* Objective Group boxes (drag-only, full column width, auto height) */}
          {(value.objective_groups || []).map(grp => {
            if (grp.page !== page) return null
            const members = value.questions.filter(q => q.type !== 'subjective' && q.choice_group === grp.id)
            const range = formatQuestionRanges(members.map(q => q.number))
            const isSelected = selectedGroup === grp.id
            const issues = conflictSummary.targetMessages.get(`objective_group:${grp.id}`)
            const hasConflict = !!issues?.length
            return (
              <g key={`obj-grp-${grp.id}`} pointerEvents={forbiddenMode || noteMode || answerMode || (draw && !readOnly) ? 'none' : undefined}>
                <rect
                  data-objective-group-id={grp.id}
                  x={grp.x}
                  y={grp.y}
                  width={grp.width}
                  height={grp.height}
                  fill={hasConflict ? '#ff4d4f16' : isSelected ? '#0866ff12' : 'transparent'}
                  stroke={hasConflict ? '#ff4d4f' : isSelected ? '#0866ff' : 'transparent'}
                  strokeWidth={hasConflict || isSelected ? 0.55 : 0.35}
                  strokeDasharray={hasConflict ? '2.5 1.2' : undefined}
                  style={!readOnly && !draw && !answerMode && !editorBox ? { cursor: 'move' } : undefined}
                  className={!readOnly && !draw && !answerMode && !editorBox ? 'paper-draggable-box' : undefined}
                  onPointerDown={e => {
                    e.stopPropagation()
                    svg.current?.focus()
                    onSelectGroup?.(grp.id, page)
                    if (!editorBox && !readOnly && !draw && !answerMode) {
                      setDragOrigin({ page, x: grp.x, y: grp.y, width: grp.width, height: grp.height })
                      start.current = { ...point(e), qid: '', objGroup: grp }
                      svg.current!.setPointerCapture(e.pointerId)
                    }
                  }}
                >
                  <title>
                    {`选择题组 ${range || '（空）'}`}
                    {issues?.length ? `\n冲突：${issues.join('；')}` : ' · 拖动移动题组位置'}
                  </title>
                </rect>
              </g>
            )
          })}

          {value.questions.flatMap(q =>
            q.regions.map((r, index) => {
              if (r.page !== page) return null
              const inManagedGroup = q.type !== 'subjective' && !!q.choice_group && managedGroupIds.has(q.choice_group)
              const qIssues = conflictSummary.targetMessages.get(`question:${q.id}:${index}`) || conflictSummary.targetMessages.get(`question:${q.id}`)
              const hasConflict = !!qIssues?.length
              return (
                <g key={`${q.id}-${index}`} pointerEvents={forbiddenMode || noteMode || (draw && !readOnly) ? 'none' : undefined}>
                  {!inManagedGroup && (
                    <rect
                      data-question-id={q.id}
                      x={r.x}
                      y={r.y}
                      width={r.width}
                      height={r.height}
                      fill={hasConflict ? '#ff4d4f16' : multiIds.includes(q.id) ? '#0866ff1c' : selected === q.id ? '#0866ff12' : 'transparent'}
                      stroke={hasConflict ? '#ff4d4f' : multiIds.includes(q.id) || selected === q.id ? '#0866ff' : 'transparent'}
                      strokeWidth={hasConflict || multiIds.includes(q.id) ? 0.55 : 0.4}
                      strokeDasharray={hasConflict ? '2.5 1.2' : undefined}
                      style={!readOnly && !draw && !answerMode && !editorBox ? { cursor: 'move' } : undefined}
                      className={!readOnly && !draw && !answerMode && !editorBox ? 'paper-draggable-box' : undefined}
                      onPointerDown={e => {
                        e.stopPropagation()
                        svg.current?.focus()
                        if (!editorBox && !readOnly && !draw && !answerMode) {
                          if (e.shiftKey) {
                            setMultiIds(prev => {
                              const base = prev.length ? prev : selected ? [selected] : []
                              return base.includes(q.id) ? base.filter(id => id !== q.id) : [...base, q.id]
                            })
                            onSelect(q.id)
                            return
                          }
                          if (multiIds.length > 1 && multiIds.includes(q.id)) {
                            const items: GroupItem[] = value.questions
                              .filter(item => multiIds.includes(item.id))
                              .flatMap(item =>
                                item.regions.map((reg, idx) => (reg.page === page ? { qid: item.id, index: idx, region: reg } : null)).filter((x): x is GroupItem => !!x),
                              )
                            start.current = { ...point(e), qid: q.id, group: items }
                            setGroupOffset({ dx: 0, dy: 0 })
                            svg.current!.setPointerCapture(e.pointerId)
                            return
                          }
                          setMultiIds([])
                          onSelect(q.id)
                          setDragOrigin(r)
                          start.current = { ...point(e), qid: q.id, index, region: r }
                          svg.current!.setPointerCapture(e.pointerId)
                          return
                        }
                        onSelect(q.id)
                      }}
                    >
                      <title>
                        第{q.number}题 · 区域{index + 1}
                        {qIssues?.length ? `\n冲突：${qIssues.join('；')}` : ''}
                      </title>
                    </rect>
                  )}

                  {selected === q.id && q.type === 'subjective' && !readOnly && !draw && !answerMode && !editorBox && (
                    <rect
                      aria-label={`调整第${q.number}题区域高度`}
                      x={r.x + r.width / 2 - 8}
                      y={r.y + r.height - 1.5}
                      width={16}
                      height={3}
                      rx={1}
                      fill="#0866ff"
                      style={{ cursor: 'ns-resize' }}
                      onPointerDown={event => {
                        event.stopPropagation()
                        start.current = { ...point(event), qid: q.id, index, region: r, resize: true }
                        svg.current!.setPointerCapture(event.pointerId)
                      }}
                    >
                      <title>上下拖动调整题区高度</title>
                    </rect>
                  )}

                  {selected === q.id && q.type === 'subjective' && !readOnly && !draw && !answerMode && !editorBox && (() => {
                    const rcfg = resolveRegionConfig(q, r, index)
                    if (!rcfg.image_asset_id || rcfg.is_auto_cont) return null
                    const box = rcfg.image_box || defaultQuestionImageBox(r, rcfg.image_height)
                    return (
                      <>
                        <rect
                          aria-label={`移动第${q.number}题区域${index + 1}插图`}
                          x={r.x + box.x}
                          y={r.y + box.y}
                          width={box.width}
                          height={box.height}
                          fill="#722ed112"
                          stroke="#722ed1"
                          strokeWidth={0.45}
                          strokeDasharray="2 1"
                          style={{ cursor: 'move' }}
                          onPointerDown={event => {
                            event.stopPropagation()
                            start.current = { ...point(event), qid: q.id, index, qImage: { region: r, box } }
                            svg.current!.setPointerCapture(event.pointerId)
                          }}
                        >
                          <title>拖动移动插图位置</title>
                        </rect>
                        <rect
                          aria-label={`缩放第${q.number}题区域${index + 1}插图`}
                          x={r.x + box.x + box.width - 2.5}
                          y={r.y + box.y + box.height - 2.5}
                          width={5}
                          height={5}
                          rx={0.6}
                          fill="#722ed1"
                          style={{ cursor: 'nwse-resize' }}
                          onPointerDown={event => {
                            event.stopPropagation()
                            start.current = { ...point(event), qid: q.id, index, qImage: { region: r, box }, resize: true }
                            svg.current!.setPointerCapture(event.pointerId)
                          }}
                        >
                          <title>拖动右下角自由缩放插图</title>
                        </rect>
                      </>
                    )
                  })()}

                  {answerMode &&
                    q.type !== 'subjective' &&
                    choiceCenters(q, r).map(({ letter, x, y }) => (
                      <rect
                        key={letter}
                        role="button"
                        aria-label={`第${q.number}题选项${letter}`}
                        aria-pressed={q.answer.includes(letter)}
                        x={x - (q.choice_style === 'bracket' ? 4 : 2)}
                        y={y - 1.5}
                        width={q.choice_style === 'bracket' ? 8 : compactChoice.width}
                        height={3}
                        rx={0.4}
                        fill={q.answer.includes(letter) ? '#0866ff35' : 'transparent'}
                        stroke={q.answer.includes(letter) ? '#0866ff' : 'transparent'}
                        strokeWidth={0.3}
                        style={{ cursor: readOnly ? 'default' : 'pointer' }}
                        onPointerDown={e => {
                          e.stopPropagation()
                          svg.current?.focus()
                        }}
                        onClick={() => {
                          if (!readOnly) onAnswer?.(q.id, letter)
                        }}
                      >
                        <title>
                          第{q.number}题 · {letter}
                        </title>
                      </rect>
                    ))}
                </g>
              )
            }),
          )}

          {noteMode && (
            <>
              <defs>
                <pattern id="note-grid" width={2} height={2} patternUnits="userSpaceOnUse">
                  <circle cx={0.2} cy={0.2} r={0.17} fill="#8594aa" />
                </pattern>
              </defs>
              <rect width={width} height={height} fill="url(#note-grid)" pointerEvents="none" />
            </>
          )}

          {forbiddenMode &&
            (value.forbidden_regions || []).map((r, index) =>
              r.page !== page ? null : (
                <g key={`forbidden-${index}`}>
                  <rect
                    x={r.x}
                    y={r.y}
                    width={r.width}
                    height={r.height}
                    fill="#0866ff10"
                    stroke={selectedForbidden === index ? '#0866ff' : '#888'}
                    strokeWidth={0.4}
                    style={{ cursor: readOnly ? 'default' : 'move' }}
                    onPointerDown={e => {
                      e.stopPropagation()
                      setSelectedForbidden(index)
                      if (readOnly) return
                      start.current = { ...point(e), qid: '', forbidden: true, index, region: r }
                      svg.current!.setPointerCapture(e.pointerId)
                    }}
                  >
                    <title>禁答区 {index + 1}</title>
                  </rect>
                  {selectedForbidden === index && !readOnly && (
                    <rect
                      x={r.x + r.width / 2 - 6}
                      y={r.y + r.height - 1.5}
                      width={12}
                      height={3}
                      rx={1}
                      fill="#0866ff"
                      style={{ cursor: 'ns-resize' }}
                      onPointerDown={e => {
                        e.stopPropagation()
                        start.current = { ...point(e), qid: '', forbidden: true, index, region: r, resize: true }
                        svg.current!.setPointerCapture(e.pointerId)
                      }}
                    >
                      <title>上下拖动调整禁答区高度</title>
                    </rect>
                  )}
                </g>
              ),
            )}

          {/* Print Notes: draggable anytime in move mode as well as noteMode; overlay notes sit on top */}
          {[...(value.print_notes || [])]
            .filter(note => note.page === page)
            .sort((a, b) => Number(isOverlayNote(a)) - Number(isOverlayNote(b)))
            .map(note => {
              const nIssues = conflictSummary.targetMessages.get(`print_note:${note.id}`)
              const isSelected = selectedNote === note.id
              const isOverlay = isOverlayNote(note)
              const canDragNote = !readOnly && !draw && !forbiddenMode && !answerMode && !editorBox
              return (
                <g key={`note-box-${note.id}`} pointerEvents={canDragNote ? undefined : 'none'}>
                  <rect
                    x={note.x}
                    y={note.y}
                    width={note.width}
                    height={note.height}
                    fill={nIssues?.length ? '#ff4d4f16' : isOverlay && (noteMode || isSelected) ? '#722ed110' : 'transparent'}
                    stroke={nIssues?.length ? '#ff4d4f' : isSelected ? '#0866ff' : noteMode ? (isOverlay ? '#722ed1' : '#789') : 'transparent'}
                    strokeWidth={nIssues?.length || isSelected ? 0.55 : 0.4}
                    strokeDasharray={nIssues?.length ? '2.5 1.2' : isOverlay ? '2.2 1' : '1 1'}
                    style={canDragNote ? { cursor: 'move' } : undefined}
                    onPointerDown={canDragNote ? e => dragNote(e, note) : undefined}
                  >
                    <title>
                      {nIssues?.length
                        ? nIssues.join('；')
                        : isOverlay
                          ? '版面文字（默认叠加态，可直接拖动到任意位置覆盖，双击编辑）'
                          : '版面文字（独立占位，拖动移动，双击编辑）'}
                    </title>
                  </rect>
                  {isOverlay && (noteMode || isSelected) && note.height >= 4 && (
                    <text
                      x={note.x + note.width - 1.5}
                      y={note.y + 3.2}
                      textAnchor="end"
                      fontSize={2.4}
                      fontWeight={600}
                      fill="#722ed1"
                      pointerEvents="none"
                    >
                      叠加最顶层
                    </text>
                  )}
                </g>
              )
            })}

          {/* Live visual conflict overlays (intersections / out-of-bounds strips) */}
          {pageConflicts
            .filter(c => !!c.rect)
            .map(c => {
              const r = c.rect!
              const isOobOrOverlap = c.kind === 'overlap' || c.kind === 'out_of_bounds'
              return (
                <g key={`conf-${c.id}`} pointerEvents="none">
                  <rect
                    x={r.x}
                    y={r.y}
                    width={Math.max(1, r.width)}
                    height={Math.max(1.5, r.height)}
                    fill={isOobOrOverlap ? '#ff4d4f38' : '#faad1424'}
                    stroke={isOobOrOverlap ? '#cf1322' : '#d48806'}
                    strokeWidth={0.55}
                    strokeDasharray="2 1"
                  >
                    <title>{c.message}</title>
                  </rect>
                  {r.width >= 18 && r.height >= 4 && (
                    <text x={r.x + 1.5} y={Math.min(height - 2, r.y + 3.4)} fontSize={2.6} fontWeight={600} fill="#cf1322">
                      ! {c.kind === 'overlap' ? '区域重叠' : c.kind === 'out_of_bounds' ? '超出可用区' : '内容溢出'}
                    </text>
                  )}
                </g>
              )
            })}

          {groupOffset &&
            start.current?.group &&
            start.current.group.map(item => (
              <rect
                key={`ghost-${item.qid}-${item.index}`}
                x={item.region.x + groupOffset.dx}
                y={item.region.y + groupOffset.dy}
                width={item.region.width}
                height={item.region.height}
                stroke="#0866ff"
                fill="#0866ff24"
                strokeDasharray="2 1"
                strokeWidth={0.6}
                pointerEvents="none"
              />
            ))}
          {dragOrigin && draft && (
            <rect
              x={dragOrigin.x}
              y={dragOrigin.y}
              width={dragOrigin.width}
              height={dragOrigin.height}
              fill="rgba(255,255,255,0.72)"
              stroke="#94a3b8"
              strokeWidth={0.4}
              strokeDasharray="1.5 1.5"
              pointerEvents="none"
            />
          )}
          {!draft && optimisticCover && optimisticCover.origin.page === page && (
            <g pointerEvents="none">
              <rect
                x={optimisticCover.origin.x}
                y={optimisticCover.origin.y}
                width={optimisticCover.origin.width}
                height={optimisticCover.origin.height}
                fill="rgba(255,255,255,0.78)"
                stroke="#cbd5e1"
                strokeWidth={0.35}
                strokeDasharray="1.5 1.5"
              />
              <rect
                x={optimisticCover.target.x}
                y={optimisticCover.target.y}
                width={optimisticCover.target.width}
                height={optimisticCover.target.height}
                fill="#0866ff16"
                stroke="#0866ff"
                strokeWidth={0.55}
              />
              {optimisticCover.target.width >= 18 && optimisticCover.target.height >= 4 && (
                <text x={optimisticCover.target.x + 1.5} y={optimisticCover.target.y + 3.6} fontSize={2.6} fontWeight={600} fill="#0866ff">
                  {optimisticCover.label} · 预览刷新中…
                </text>
              )}
            </g>
          )}
          {snapGuides.map((g, idx) => (
            <g key={`snap-${idx}`} pointerEvents="none">
              <line
                x1={g.x}
                y1={g.y}
                x2={g.x + g.width}
                y2={g.y}
                stroke="#0866ff"
                strokeWidth={0.45}
                strokeDasharray="2 1"
              />
              <text x={g.x + g.width - 1} y={Math.max(4, g.y - 0.8)} textAnchor="end" fontSize={2.3} fontWeight={600} fill="#0866ff">
                {g.label}
              </text>
            </g>
          ))}
          {draft && (
            <g pointerEvents="none">
              <rect
                x={draft.x}
                y={draft.y}
                width={draft.width}
                height={draft.height}
                stroke={dragCollision ? '#cf1322' : '#0866ff'}
                fill={dragCollision ? '#ff4d4f28' : '#0866ff20'}
                strokeDasharray="2 1"
                strokeWidth={0.65}
              />
              {draft.width >= 16 && draft.height >= 4 && !start.current?.marquee && (
                <text x={draft.x + 1.5} y={Math.max(4, draft.y + 3.4)} fontSize={2.6} fontWeight={600} fill={dragCollision ? '#cf1322' : '#0866ff'}>
                  {dragCollision ? `${dragCollision} · ` : ''}Y:{Math.round(draft.y * 10) / 10}mm · 高:{Math.round(draft.height * 10) / 10}mm
                </text>
              )}
            </g>
          )}
          </svg>

          {/* Crisp native HTML overlay for static rich text (true pt invariants via 96-DPI box + stage scale) */}
          {supportsRealtimeCanvas && (() => {
            const subFontPt = templateFontSizePt(value, 'subjective')
            const subLeadingPt = value.leading ?? Math.max(subFontPt, 18)
            const subStyle = {
              fontFamily: templateFontStack(value, 'subjective'),
              fontSize: subFontPt + 'pt',
              lineHeight: subLeadingPt + 'pt',
            }
            const noteFontPt = templateFontSizePt(value, 'note')
            const noteLeadingPt = value.leading ?? Math.max(noteFontPt, 13)
            const noteHalfLeadingPx = Math.max(0, (noteLeadingPt - noteFontPt) * 0.5) * (96 / 72)
            const noteStyle = {
              fontFamily: templateFontStack(value, 'note'),
              fontSize: noteFontPt + 'pt',
              lineHeight: noteLeadingPt + 'pt',
            }
            return (
              <div ref={domLayerRef} className="paper-dom-layer" aria-hidden="true">
                {value.questions.flatMap(q =>
                  q.type !== 'subjective'
                    ? []
                    : q.regions.map((r, idx) => {
                        if (r.page !== page) return null
                        if (!expandedEditor && editing?.kind === 'question' && editing.id === q.id && editing.index === idx) return null
                        const pmt = promptForRegion(q, idx)
                        const safeHtml = trimNoteHtml(sanitizeRichHtml(pmt?.content_html || ''))
                        if (!safeHtml) return null
                        const box = computeSubjectiveTextBox(value, q, r, idx, subFontPt, subLeadingPt)
                        return (
                          <div
                            key={`static-q-${q.id}-${idx}`}
                            className="paper-text-editor is-static"
                            style={{
                              position: 'absolute',
                              left: `${(box.x / width) * 100}%`,
                              top: `${(box.y / height) * 100}%`,
                              width: `${(box.w / width) * 100}%`,
                              height: `${(box.h / height) * 100}%`,
                            }}
                          >
                            <div
                              className="paper-text-phys"
                              style={{
                                width: box.w * CSS_PX_PER_MM,
                                height: box.h * CSS_PX_PER_MM,
                                transform: `scale(${stageScale})`,
                              }}
                            >
                              <div className="rich-editor" style={subStyle} dangerouslySetInnerHTML={{ __html: safeHtml }} />
                            </div>
                          </div>
                        )
                      }),
                )}
                {(value.print_notes || []).map(note => {
                  if (note.page !== page) return null
                  if (!expandedEditor && editing?.kind === 'note' && editing.id === note.id) return null
                  const safeNoteHtml = trimNoteHtml(sanitizeRichHtml(note.html || ''))
                  if (!safeNoteHtml) return null
                  const isOverlay = isOverlayNote(note)
                  return (
                    <div
                      key={`static-n-${note.id}`}
                      className="paper-text-editor is-static"
                      style={{
                        position: 'absolute',
                        left: `${(note.x / width) * 100}%`,
                        top: `${(note.y / height) * 100}%`,
                        width: `${(note.width / width) * 100}%`,
                        height: `${(note.height / height) * 100}%`,
                        background: isOverlay ? '#ffffff' : 'transparent',
                      }}
                    >
                      <div
                        className="paper-text-phys"
                        style={{
                          width: note.width * CSS_PX_PER_MM,
                          height: note.height * CSS_PX_PER_MM + noteHalfLeadingPx,
                          marginTop: -noteHalfLeadingPx * stageScale,
                          transform: `scale(${stageScale})`,
                        }}
                      >
                        <div className="rich-editor" style={noteStyle} dangerouslySetInnerHTML={{ __html: safeNoteHtml }} />
                      </div>
                    </div>
                  )
                })}
              </div>
            )
          })()}

          {/* Crisp native HTML inline editor (true pt invariants + auto-expands region height on multiline input) */}
          {editorBox && editing && !expandedEditor && (
            <div
              ref={inlineHostRef}
              key={editing.kind + editing.id + editing.index}
              className="paper-text-editor is-active-inline"
              style={{
                position: 'absolute',
                left: `${(editorBox.x / width) * 100}%`,
                top: `${(editorBox.y / height) * 100}%`,
                width: `${(editorBox.w / width) * 100}%`,
                height: `${(editorBox.h / height) * 100}%`,
                background: editNote && isOverlayNote(editNote) ? '#ffffff' : 'transparent',
                zIndex: 4,
              }}
              onPointerDown={e => e.stopPropagation()}
              onDoubleClick={e => e.stopPropagation()}
              onKeyDown={e => {
                e.stopPropagation()
              }}
            >
              <div
                className="paper-text-phys"
                style={{
                  width: editorBox.w * CSS_PX_PER_MM,
                  height: editorBox.h * CSS_PX_PER_MM + editorBox.halfLeadingMm * CSS_PX_PER_MM,
                  marginTop: -(editorBox.halfLeadingMm * CSS_PX_PER_MM) * stageScale,
                  transform: `scale(${stageScale})`,
                }}
              >
                <RichEditor
                  question={editQ}
                  existingNumbers={otherQuestionNumbers}
                  textStyle={editorTextStyle}
                  availableWidthMm={editorBox.w}
                  availableHeightMm={editorBox.h}
                  autoFocus
                  toolbarHost={toolsHost}
                  value={activeHtml}
                  onChange={html => onTextChange?.(editing, html)}
                  onApplyMeta={editorMetaHandler}
                  onRequestClose={() => onEdit?.(null)}
                />
              </div>
            </div>
          )}
        </div>
      </div>

      {editorBox && editing && expandedEditor && (
        <Modal
          open
          title={editNote ? '放大编辑版面文字' : `放大编辑 · ${promptLabel}题干`}
          width={Math.min(960, Math.max(680, Math.round((editorBox.w * 96) / 25.4 + 120)))}
          onCancel={() => requestDiscardOrCloseRichEdit(() => setExpandedEditor(false))}
          footer={
            <Space>
              <Button onClick={() => setExpandedEditor(false)}>回到画布继续</Button>
              <Button
                type="primary"
                onClick={() => {
                  setExpandedEditor(false)
                  onEdit?.(null)
                }}
              >
                完成编辑
              </Button>
            </Space>
          }
          destroyOnClose
        >
          <div className="paper-expanded-wrap">
            <div className="paper-expanded-toolbar" ref={setExpandedToolsHost} />
            <div className="paper-expanded-stage">
              <div className="paper-expanded-sheet" style={{ width: Math.round((editorBox.w * 96) / 25.4 + 28), maxWidth: '100%' }}>
                <div className="paper-expanded-ruler">
                  <span>打印宽度参考：{Math.round(editorBox.w * 10) / 10} mm（1:1 真实字号与换行比例）</span>
                  <span>
                    可用高度：{Math.round(editorBox.h * 10) / 10} mm{value.auto_subjective_layout && editing.kind === 'question' ? '（已开启自动顺排）' : ''}
                  </span>
                </div>
                <RichEditor
                  key={`expanded-${editing.kind}-${editing.id}-${editing.index}`}
                  question={editQ}
                  existingNumbers={otherQuestionNumbers}
                  textStyle={editorTextStyle}
                  availableWidthMm={editorBox.w}
                  availableHeightMm={editorBox.h}
                  autoFocus
                  toolbarHost={expandedToolsHost}
                  value={activeHtml}
                  onChange={html => onTextChange?.(editing, html)}
                  onApplyMeta={editorMetaHandler}
                  onRequestClose={() => requestDiscardOrCloseRichEdit(() => setExpandedEditor(false))}
                />
              </div>
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}
