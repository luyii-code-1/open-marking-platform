import type { PrintNote, Question, Region, Template } from './api'

export const SHEET_BODY_BOTTOM = 282
export const HEADER_LINE_STEP = 3.4
export const DEFAULT_SUBJECTIVE_INSET_X = 3.5

export function subjectiveInsetXMm(template: Pick<Template, 'typography'>): number {
  const raw = template.typography?.subjective_padding_x
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(1.5, Math.min(12, raw))
  return DEFAULT_SUBJECTIVE_INSET_X
}

export function templateFontStack(template: Pick<Template, 'typography'>, kind: 'note' | 'subjective' = 'subjective'): string {
  const raw = kind === 'note' ? template.typography?.note_font : template.typography?.subjective_font
  const name = String(raw || 'Times New Roman').toLowerCase()
  if (name.includes('times')) return '"Times New Roman", "OMP Serif", serif'
  if (name.includes('serif') || name.includes('宋') || name.includes('仿宋')) return '"OMP Serif", serif'
  return '"OMP Sans", "Microsoft YaHei", sans-serif'
}

export function templateFontSizePt(template: Pick<Template, 'font_size' | 'typography'>, kind: 'note' | 'subjective' = 'subjective'): number {
  const raw = kind === 'note' ? template.typography?.note_size : template.typography?.subjective_size
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(6, Math.min(36, raw))
  const fallback = template.font_size ?? 9
  return Math.max(6, Math.min(36, fallback))
}

export function subjectiveRichTopPadMm(contentHtml: string | undefined, fontSizePt = 9, leadingPt = 13): number {
  const html = String(contentHtml || '').trim()
  if (!html) return 0
  let firstLeading = leadingPt
  const mAttr = /data-line-leading=["'](\d+(?:\.\d+)?)["']/i.exec(html)
  if (mAttr) {
    firstLeading = Math.max(fontSizePt, Number(mAttr[1]))
  } else {
    const mCss = /line-height\s*:\s*(\d+(?:\.\d+)?)\s*(pt|px)?/i.exec(html)
    if (mCss) {
      const val = Number(mCss[1]) * ((mCss[2] || '').toLowerCase() === 'px' ? 0.75 : 1)
      firstLeading = Math.max(fontSizePt, val)
    }
  }
  const hasBlank = html.includes('data-answer-line') || /_{2,}/.test(html)
  const padPt = Math.max(0, (firstLeading - fontSizePt) * 0.65)
  const padMm = padPt * 25.4 / 72
  if (hasBlank) return Math.round(Math.max(2.8, Math.min(7.5, padMm)) * 1000) / 1000
  return Math.round(Math.max(0, Math.min(5.5, padMm)) * 1000) / 1000
}

export function sheetBodyTop(template: Template, page: number, panel: number) {
  if ((template.layout_version || 2) >= 3 && (page !== 1 || panel !== 0)) return 35
  return template.statistics_layout === 1 && template.candidate_enabled === false ? 44 : 100
}

export function columnBounds(template: Template, page: number, x: number, forcedPanel?: number) {
  const width = template.paper === 'A3' ? 420 : 210
  const columns = template.paper === 'A3' ? (template.sheet_columns || 2) : 1
  const size = (width - 24 - (columns - 1) * 8) / columns
  const index = forcedPanel !== undefined
    ? Math.max(0, Math.min(columns - 1, forcedPanel))
    : Math.max(0, Math.min(columns - 1, Math.floor((x - 12 + 4) / (size + 8))))
  const edge = 12 + index * (size + 8)
  const left = Math.ceil((edge - 1e-8) * 1000) / 1000
  const colWidth = Math.floor((size + 1e-8) * 10) / 10
  return {
    panel: index,
    left,
    right: Math.round((left + colWidth) * 1000) / 1000,
    width: Math.round(colWidth * 1000) / 1000,
    top: sheetBodyTop(template, page, index),
    bottom: SHEET_BODY_BOTTOM,
  }
}

export function allColumnBounds(template: Template, page: number) {
  const columns = template.paper === 'A3' ? (template.sheet_columns || 2) : 1
  return Array.from({ length: columns }, (_, col) => columnBounds(template, page, 12, col))
}

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n))
const round3 = (n: number) => Math.round(n * 1000) / 1000
type Point = { x: number; y: number }

let measureCanvasCtx: CanvasRenderingContext2D | null | undefined
function measureTextWidthMm(text: string, fontSizePt: number): number {
  if (!text) return 0
  if (typeof document !== 'undefined') {
    if (measureCanvasCtx === undefined) {
      try {
        measureCanvasCtx = document.createElement('canvas').getContext('2d')
      } catch {
        measureCanvasCtx = null
      }
    }
    if (measureCanvasCtx) {
      measureCanvasCtx.font = `${fontSizePt}pt "OMP Sans", "Microsoft YaHei", sans-serif`
      return measureCanvasCtx.measureText(text).width * 25.4 / 96
    }
  }
  let ptWidth = 0
  for (const ch of text) {
    ptWidth += ch.charCodeAt(0) <= 0xff ? fontSizePt * 0.54 : fontSizePt * 1.0
  }
  return ptWidth * 25.4 / 72
}

function greedyWrapLines(text: string, maxWidthMm: number, fontSizePt: number): string[] {
  const clean = text.trim()
  if (!clean) return []
  const lines: string[] = []
  let line = ''
  for (const ch of clean) {
    const next = line + ch
    if (line && measureTextWidthMm(next, fontSizePt) > maxWidthMm + 0.05) {
      lines.push(line.trimEnd())
      line = ch === ' ' ? '' : ch
    } else {
      line = next
    }
  }
  if (line.trim()) lines.push(line.trim())
  return lines
}

export function measureNoteHeaderMetrics(numberLabel: string, noteText: string | undefined, availableWidthMm: number) {
  const cleanNote = String(noteText || '').replace(/\s+/g, ' ').trim()
  if (!cleanNote) {
    return { firstLine: '', extraLines: [] as string[], groupHeaderHeightMm: 0, subjectiveExtraHeightMm: 0 }
  }
  const usable = Math.max(16, availableWidthMm - 2.5)
  const numWidthMm = numberLabel ? measureTextWidthMm(numberLabel, 9) : 0
  const gapMm = numberLabel ? 2.0 : 0
  const firstAvailMm = usable - numWidthMm - gapMm
  let firstLine = ''
  let rest = cleanNote
  if (firstAvailMm >= 14) {
    const wrappedFirst = greedyWrapLines(cleanNote, firstAvailMm, 8.5)
    firstLine = wrappedFirst[0] || ''
    rest = cleanNote.slice(firstLine.length).trimStart()
  }
  const extraLines = rest ? greedyWrapLines(rest, Math.max(12, usable), 8.5) : []
  const groupHeaderHeightMm = round3(0.8 + 3.6 + extraLines.length * HEADER_LINE_STEP + 0.6)
  const subjectiveExtraHeightMm = round3(extraLines.length * HEADER_LINE_STEP)
  return { firstLine, extraLines, groupHeaderHeightMm, subjectiveExtraHeightMm }
}

const EMPTY_BLOCK_RE = /(?:<(?:p|div)\b[^>]*>(?:\s|&nbsp;|\u00a0|<br\s*\/?>)*<\/(?:p|div)>|<br\s*\/?>)+/gi

export function isOverlayNote(note?: Pick<PrintNote, 'overlay'> | null): boolean {
  return note?.overlay !== false
}

export function trimNoteHtml(html: string): string {
  const clean = String(html || '').trim()
  if (!clean) return ''
  return clean
    .replace(new RegExp(`^(?:${EMPTY_BLOCK_RE.source}\\s*)+`, 'i'), '')
    .replace(new RegExp(`(?:\\s*${EMPTY_BLOCK_RE.source})+$`, 'i'), '')
    .trim()
}

let measureHost: HTMLDivElement | null = null
export function measureHtmlHeightMm(html: string, widthMm: number, fontSizePt = 9, leadingPt = 13, trimEmpty = false, fontFamilyCss = '"Times New Roman", "OMP Serif", serif'): number {
  const clean = trimEmpty ? trimNoteHtml(html) : String(html || '').trim()
  if (!clean) return 0
  const safeW = Math.max(12, widthMm)
  if (typeof document !== 'undefined' && document.body) {
    if (!measureHost || !document.body.contains(measureHost)) {
      measureHost = document.createElement('div')
      measureHost.setAttribute('aria-hidden', 'true')
      Object.assign(measureHost.style, {
        position: 'fixed',
        left: '-99999px',
        top: '-99999px',
        visibility: 'hidden',
        pointerEvents: 'none',
        boxSizing: 'border-box',
        minHeight: '0',
        height: 'auto',
        border: '0',
        padding: '0',
        margin: '0',
        overflow: 'visible',
        overflowWrap: 'anywhere',
        wordBreak: 'break-word',
        whiteSpace: 'normal',
      })
      document.body.appendChild(measureHost)
    }
    const widthPx = safeW * 96 / 25.4
    measureHost.className = 'rich-editor paper-html-measure'
    measureHost.style.width = `${widthPx}px`
    measureHost.style.fontFamily = fontFamilyCss
    measureHost.style.fontSize = `${fontSizePt}pt`
    measureHost.style.lineHeight = `${leadingPt}pt`
    measureHost.innerHTML = clean
    const rectHeight = measureHost.getBoundingClientRect().height
    const heightPx = Math.max(rectHeight, measureHost.scrollHeight)
    if (heightPx > 0) {
      return round3(heightPx * 25.4 / 96 + (trimEmpty ? 0.2 : 0.4))
    }
  }
  const blockCount = Math.max(1, (clean.match(/<\/(?:p|div|li|tr|h[1-6])>|<br\s*\/?>/gi) || []).length)
  const plainText = clean.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  if (!plainText) return 0
  const textWidthMm = measureTextWidthMm(plainText, fontSizePt)
  const wrappedLines = Math.max(blockCount, Math.ceil(textWidthMm / safeW))
  const lineMm = Math.max(leadingPt, fontSizePt * 1.2) * 25.4 / 72
  return round3(wrappedLines * lineMm + (trimEmpty ? 0.2 : 0.4))
}

export function subjectiveHeaderHeightMm(
  showNumber: boolean,
  numberLabel: string,
  noteText: string | undefined,
  availableWidthMm: number,
) {
  const cleanNote = String(noteText || '').replace(/\s+/g, ' ').trim()
  if (!showNumber && !cleanNote) {
    return { headerTopMm: 2.0, extraHeightMm: 0 }
  }
  const effectiveLabel = showNumber ? numberLabel : ''
  const { subjectiveExtraHeightMm } = measureNoteHeaderMetrics(effectiveLabel, cleanNote, availableWidthMm)
  return { headerTopMm: 6.0, extraHeightMm: subjectiveExtraHeightMm }
}

export function subjectiveRequiredHeightMm(template: Template, question: Pick<Question, 'number' | 'print_label' | 'note' | 'show_number' | 'content_html' | 'image_asset_id' | 'image_height' | 'style' | 'lines' | 'cell_size'>, widthMm: number, overrideLines?: number): number {
  const fontSize = templateFontSizePt(template, 'subjective')
  const leading = template.leading ?? Math.max(fontSize, 18)
  const insetX = subjectiveInsetXMm(template)
  const fontCss = templateFontStack(template, 'subjective')
  const showNumber = question.show_number !== false
  const label = String(question.print_label || question.number || '')
  const { headerTopMm, extraHeightMm } = subjectiveHeaderHeightMm(showNumber, label, question.note, widthMm)
  const trimmedHtml = trimNoteHtml(question.content_html || '')
  const textHeight = trimmedHtml ? measureHtmlHeightMm(trimmedHtml, Math.max(6, widthMm - 2 * insetX), fontSize, leading, true, fontCss) : 0
  const topPad = trimmedHtml ? subjectiveRichTopPadMm(trimmedHtml, fontSize, leading) : 0
  const imageHeight = question.image_asset_id ? Math.max(0, question.image_height ?? 25) : 0
  const style = question.style || 'line'
  let answerHeight = 0
  if (style === 'line') {
    const lines = Math.max(1, Math.min(100, Math.round(overrideLines ?? question.lines ?? 5)))
    answerHeight = lines * 8.5
  } else if (style === 'grid') {
    answerHeight = Math.max(4, Math.min(20, question.cell_size ?? 8))
  }
  return Math.ceil((headerTopMm + 2.5 + extraHeightMm + topPad + textHeight + imageHeight + answerHeight) * 1000) / 1000
}

export function uniformSubjectiveWidths(template: Template): Template {
  const noteSize = templateFontSizePt(template, 'note')
  const noteFontCss = templateFontStack(template, 'note')
  const questions = (template.questions || []).map(q => q.type !== 'subjective' ? q : {
    ...q,
    regions: (q.regions || []).map(r => {
      const { left, width } = columnBounds(template, r.page, r.x)
      return { ...r, x: left, width }
    }),
  })
  const print_notes = template.print_notes?.map(n => {
    const { left, width, top } = columnBounds(template, n.page, n.x)
    const measured = Math.max(5.5, measureHtmlHeightMm(n.html, width, noteSize, template.leading ?? 13, true, noteFontCss))
    const overlay = isOverlayNote(n)
    const y = overlay
      ? clamp(n.y, 0, Math.max(0, 297 - measured))
      : Math.max(top, n.y)
    return {
      ...n,
      overlay,
      x: left,
      width,
      y: round3(y),
      height: round3(measured),
    }
  })
  const forbidden_regions = template.forbidden_regions?.map(r => {
    const { left, width, top, bottom } = columnBounds(template, r.page, r.x)
    return {
      ...r,
      x: left,
      width,
      y: round3(Math.max(top, Math.min(Math.max(top, bottom - r.height), r.y))),
    }
  })
  return {
    ...template,
    questions,
    ...(print_notes ? { print_notes } : {}),
    ...(forbidden_regions ? { forbidden_regions } : {}),
  }
}

export function syncSubjectiveQuestionHeights(template: Template, targetIds?: Set<string>): Template {
  const questions = template.questions.map(q => {
    if (q.type !== 'subjective' || (targetIds && !targetIds.has(q.id))) return q
    if (q.parts || q.print_parts) return q
    if (!q.regions.length) return q
    const nextRegions = q.regions.map(r => {
      const { left, width } = columnBounds(template, r.page, r.x)
      const req = subjectiveRequiredHeightMm(template, q, width, r.lines)
      const nextHeight = round3(Math.max(12, req))
      return {
        ...r,
        x: left,
        width,
        height: nextHeight,
        min_height: nextHeight,
      }
    })
    return { ...q, regions: nextRegions }
  })
  return { ...template, questions }
}

export function subjectiveRegion(template: Template, page: number, start: Point, end: Point, existing?: Region, resize = false): Region {
  const { left, width, top, bottom } = columnBounds(template, page, existing ? (resize ? existing.x : existing.x + end.x - start.x) : start.x)
  const a = clamp(start.y, top, bottom), b = clamp(end.y, top, bottom)
  const y = existing ? (resize ? existing.y : clamp(existing.y + end.y - start.y, top, Math.max(top, bottom - existing.height))) : Math.min(a, b)
  const height = existing ? (resize ? clamp(end.y - existing.y, 8, bottom - existing.y) : existing.height) : Math.max(12, Math.abs(b - a))
  return {
    ...existing,
    page,
    x: left,
    y: round3(y),
    width,
    height: round3(height),
    min_height: round3(height),
    anchor_page: page,
    anchor_x: left,
    anchor_y: round3(y),
  }
}

export function noteRegion(template: Template, page: number, start: Point, end: Point, existing?: PrintNote | Region, _resize = false): Region {
  const { left, width, top, bottom } = columnBounds(template, page, existing ? existing.x + end.x - start.x : start.x)
  const height = existing ? Math.max(5.5, existing.height) : 5.5
  const rawY = existing ? existing.y + end.y - start.y : Math.min(start.y, end.y)
  const overlay = existing ? (!('overlay' in existing) || isOverlayNote(existing)) : true
  const minY = overlay ? 0 : top
  const maxY = Math.max(minY, (overlay ? 297 : bottom) - height)
  const y = clamp(Math.round(rawY * 2) / 2, minY, maxY)
  return {
    page,
    x: left,
    y: round3(y),
    width,
    height: round3(height),
  }
}

export function intersects(a: Region, b: Region) {
  return (
    a.page === b.page &&
    a.x < b.x + b.width - 0.002 &&
    b.x < a.x + a.width - 0.002 &&
    a.y < b.y + b.height - 0.002 &&
    b.y < a.y + a.height - 0.002
  )
}

export function intersectionRect(a: Region, b: Region): Region | null {
  if (!intersects(a, b)) return null
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  if (right - x <= 0.002 || bottom - y <= 0.002) return null
  return { page: a.page, x: round3(x), y: round3(y), width: round3(right - x), height: round3(bottom - y) }
}

export function forbiddenRegion(template: Template, page: number, start: { x: number; y: number }, end: { x: number; y: number }, existing?: Region, resize = false): Region {
  const anchor = existing ? (resize ? existing.x : existing.x + end.x - start.x) : start.x
  const { left, width, top, bottom } = columnBounds(template, page, anchor)
  let region: Region
  if (existing && !resize) {
    region = { ...existing, page, x: left, width, y: clamp(existing.y + end.y - start.y, top, Math.max(top, bottom - existing.height)) }
  } else if (existing) {
    region = { ...existing, page, x: left, width, height: clamp(end.y - existing.y, 8, bottom - existing.y) }
  } else {
    const y1 = clamp(start.y, top, bottom), y2 = clamp(end.y, top, bottom)
    region = { page, x: left, y: Math.min(y1, y2), width, height: Math.max(8, Math.abs(y1 - y2)) }
  }
  return {
    ...region,
    x: left,
    width,
    y: Math.round(region.y * 10) / 10,
    height: Math.round(region.height * 10) / 10,
  }
}

export function forbiddenConflict(template: Template, region: Region, index?: number) {
  if (region.width < 10 || region.height < 8) return '禁答区至少宽10毫米、高8毫米'
  const occupied = [
    ...template.questions.flatMap(q => q.regions),
    ...(template.objective_groups || []),
    ...(template.print_notes || []).filter(n => !isOverlayNote(n)),
    ...(template.forbidden_regions || []).filter((_, i) => i !== index),
  ]
  return occupied.some(r => intersects(r, region)) ? '禁答区与已有区域重叠，请调整位置或大小' : ''
}

function occupiedOnPage(template: Template, page: number): Region[] {
  return [
    ...template.questions.flatMap(q => q.regions),
    ...(template.objective_groups || []),
    ...(template.print_notes || []).filter(n => !isOverlayNote(n)),
    ...(template.forbidden_regions || []),
  ].filter(r => r.page === page)
}

export function findOpenBandInColumns(template: Template, currentPage: number, defaultHeight: number): { page: number; x: number; y: number; width: number; top: number; bottom: number; fits: boolean } {
  const targetPage = Math.max(1, Math.min(template.sides || 1, currentPage || 1))
  const columns = allColumnBounds(template, targetPage)
  const occupied = occupiedOnPage(template, targetPage)
  let fallback: { page: number; x: number; y: number; width: number; top: number; bottom: number; fits: boolean } | null = null
  for (const col of columns) {
    const colOccupied = occupied.filter(r => r.x < col.right && r.x + r.width > col.left).sort((a, b) => a.y - b.y)
    let y = col.top
    for (const obs of colOccupied) {
      if (obs.y < y + defaultHeight && obs.y + obs.height > y) y = obs.y + obs.height + 1.0
    }
    const candidate = { page: targetPage, x: col.left, y: round3(y), width: col.width, top: col.top, bottom: col.bottom, fits: y + defaultHeight <= col.bottom + 0.001 }
    if (!fallback) fallback = { ...candidate, y: round3(Math.min(Math.max(col.top, y), Math.max(col.top, col.bottom - defaultHeight))) }
    if (candidate.fits) return candidate
  }
  return fallback || { page: targetPage, x: 12, y: sheetBodyTop(template, targetPage, 0), width: template.paper === 'A3' ? 194 : 186, top: sheetBodyTop(template, targetPage, 0), bottom: SHEET_BODY_BOTTOM, fits: false }
}

export function initialSubjectiveRegion(template: Template, currentPage: number): Region | null {
  const slot = findOpenBandInColumns(template, currentPage, 22)
  if (!slot.fits && !template.auto_subjective_layout) return {
    page: slot.page, x: slot.x, y: slot.y, width: slot.width, height: 22, min_height: 22,
    anchor_page: slot.page, anchor_x: slot.x, anchor_y: slot.y,
  }
  return {
    page: slot.page, x: slot.x, y: slot.y, width: slot.width, height: 22, min_height: 22,
    anchor_page: slot.page, anchor_x: slot.x, anchor_y: slot.y,
  }
}

export function initialNoteRegion(template: Template, currentPage: number, id = crypto.randomUUID()): PrintNote {
  const slot = findOpenBandInColumns(template, currentPage, 5.5)
  return {
    id,
    page: slot.page,
    x: slot.x,
    y: slot.y,
    width: slot.width,
    height: 5.5,
    html: '',
    overlay: true,
  }
}
