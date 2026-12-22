import type { ObjectiveGroup, PrintNote, Question, Region, Template } from './api'
import { choiceCenters, compactChoice } from './objectiveLayout'
import {
  SHEET_BODY_BOTTOM,
  allColumnBounds,
  resolveRegionConfig,
  sheetBodyTop,
  subjectiveHeaderHeightMm,
  subjectiveInsetXMm,
  templateFontSizePt,
  templateFontStack,
} from './sheetRegions'
import { questionNumberStr } from './questionNumbers'

const RED_ACCENT = '#c83c34'
const RED_SOFT = '#d96b64'
const INK = '#181818'
const MUTED = '#525252'
const RULE_LINE = '#8c8c8c'

export type CanvasRenderOptions = {
  showOsd?: boolean
  answerMode?: boolean
  assetImages?: Map<string, HTMLImageElement>
  pixelScale?: number
}

function isV4(template: Template): boolean {
  return (template.layout_version || 2) >= 4
}

function crc4(bits: number[]): number[] {
  let reg = 0
  for (const b of bits) {
    reg = ((reg << 1) | (b & 1)) & 0x1f
    if (reg & 0x10) reg ^= 0x13
  }
  for (let i = 0; i < 4; i++) {
    reg = (reg << 1) & 0x1f
    if (reg & 0x10) reg ^= 0x13
  }
  return [3, 2, 1, 0].map(shift => (reg >> shift) & 1)
}

function hashFingerprintByte(id: string, revision: number): number {
  const input = `${id.trim()}:${revision}`
  let h = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0) & 0xff
}

function encodePageBits(template: Template, page: number): number[] {
  const pBit = template.paper === 'A3' ? 1 : 0
  const dBit = (template.sides || 1) >= 2 ? 1 : 0
  const pg = Math.max(0, Math.min(3, (page || 1) - 1))
  const cols = template.paper === 'A3' ? Math.max(2, Math.min(3, template.sheet_columns || 2)) : 1
  const fp = hashFingerprintByte(template.id || 'preview', template.revision || 0)
  const payload = [
    0, 1,
    pBit,
    dBit,
    (pg >> 1) & 1, pg & 1,
    (cols >> 1) & 1, cols & 1,
    ...Array.from({ length: 8 }, (_, i) => (fp >> (7 - i)) & 1),
  ]
  return [...payload, ...crc4(payload)]
}

function v4FiducialsMm(width: number, height: number): Array<{ id: string; x: number; y: number }> {
  const yTop = 7.0
  const yBot = height - 5.5
  if (width >= 350) {
    return [
      { id: 'M1', x: 7.0, y: yTop }, { id: 'M2', x: width / 2, y: yTop }, { id: 'M3', x: width - 7.0, y: yTop },
      { id: 'M4', x: 7.0, y: 102.0 }, { id: 'M5', x: width - 7.0, y: 102.0 },
      { id: 'M6', x: 7.0, y: 196.0 }, { id: 'M7', x: width - 7.0, y: 196.0 },
      { id: 'M8', x: 7.0, y: yBot }, { id: 'M9', x: 145.0, y: yBot }, { id: 'M10', x: width / 2, y: yBot },
      { id: 'M11', x: 275.0, y: yBot }, { id: 'M12', x: width - 7.0, y: yBot },
    ]
  }
  return [
    { id: 'M1', x: 7.0, y: yTop }, { id: 'M2', x: width - 7.0, y: yTop },
    { id: 'M3', x: 7.0, y: 102.0 }, { id: 'M4', x: width - 7.0, y: 102.0 },
    { id: 'M5', x: 7.0, y: 196.0 }, { id: 'M6', x: width - 7.0, y: 196.0 },
    { id: 'M7', x: 7.0, y: yBot }, { id: 'M8', x: width / 2, y: yBot }, { id: 'M9', x: width - 7.0, y: yBot },
  ]
}

function v4TopTrackMm(width: number): Array<{ x: number; y: number; role: string }> {
  const y = 7.0
  const pitch = 6.2
  const slots: number[] = []
  for (let x = 17.5; x <= width - 17.5 + 1e-6; x += pitch) {
    if (width >= 350 && Math.abs(x - width / 2) < 7.0) continue
    slots.push(x)
  }
  return slots.map((sx, i) => {
    if (i >= 1 && i <= 20) return { x: sx, y, role: `code_${i - 1}` }
    if (i === slots.length - 2) return { x: sx, y, role: 'orient_gap' }
    return { x: sx, y, role: 'sync' }
  })
}

function v4BottomCodeMm(height: number): Array<{ x: number; y: number; bitIndex: number | null }> {
  const y = height - 5.5
  const x0 = 16.5
  const pitch = 3.55
  const out: Array<{ x: number; y: number; bitIndex: number | null }> = [{ x: x0, y, bitIndex: null }]
  for (let i = 0; i < 20; i++) out.push({ x: x0 + (i + 1) * pitch, y, bitIndex: i })
  out.push({ x: x0 + 21 * pitch, y, bitIndex: null })
  return out
}

function roundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2))
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.lineTo(x + w - radius, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius)
  ctx.lineTo(x + w, y + h - radius)
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h)
  ctx.lineTo(x + radius, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius)
  ctx.lineTo(x, y + radius)
  ctx.quadraticCurveTo(x, y, x + radius, y)
  ctx.closePath()
}

function stripHtmlLines(html?: string): string[] {
  if (!html) return []
  const withBreaks = html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<span[^>]*data-answer-line[^>]*>.*?<\/span>/gi, '____________')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
  return withBreaks
    .split('\n')
    .map(l => l.replace(/\s+$/g, ''))
    .filter((l, idx, arr) => l.length > 0 || (idx > 0 && idx < arr.length - 1))
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  if (!text) return ['']
  const lines: string[] = []
  let current = ''
  for (const ch of text) {
    const next = current + ch
    if (ctx.measureText(next).width > maxWidth && current.length > 0) {
      lines.push(current)
      current = ch
    } else {
      current = next
    }
  }
  if (current) lines.push(current)
  return lines
}

function drawV4Marks(ctx: CanvasRenderingContext2D, template: Template, page: number, width: number, height: number, showOsd: boolean) {
  const bits = encodePageBits(template, page)
  const fids = v4FiducialsMm(width, height)

  // Primary fiducials (5.0 x 5.0 mm solid black squares)
  ctx.fillStyle = INK
  for (const f of fids) {
    ctx.fillRect(f.x - 2.5, f.y - 2.5, 5.0, 5.0)
  }

  // Top alliance-style timing track + 20-bit optical code
  const track = v4TopTrackMm(width)
  for (const slot of track) {
    if (slot.role === 'orient_gap') {
      if (showOsd) {
        ctx.save()
        ctx.strokeStyle = '#fa8c16'
        ctx.lineWidth = 0.25
        ctx.setLineDash([0.7, 0.5])
        ctx.strokeRect(slot.x - 1.75, slot.y - 1.15, 3.5, 2.3)
        ctx.restore()
      }
      continue
    }
    if (slot.role === 'sync') {
      ctx.fillStyle = INK
      ctx.fillRect(slot.x - 1.75, slot.y - 1.15, 3.5, 2.3)
    } else if (slot.role.startsWith('code_')) {
      const idx = Number(slot.role.slice(5))
      const bit = bits[idx] ?? 0
      if (bit === 1) {
        ctx.fillStyle = INK
        ctx.fillRect(slot.x - 1.75, slot.y - 1.15, 3.5, 2.3)
      } else if (showOsd) {
        ctx.save()
        ctx.strokeStyle = '#1677ff'
        ctx.lineWidth = 0.2
        ctx.strokeRect(slot.x - 1.75, slot.y - 1.15, 3.5, 2.3)
        ctx.restore()
      }
    }
  }

  // Bottom redundant 20-bit optical code bar
  const bottom = v4BottomCodeMm(height)
  for (const slot of bottom) {
    const bit = slot.bitIndex === null ? 1 : (bits[slot.bitIndex] ?? 0)
    if (bit === 1) {
      ctx.fillStyle = INK
      ctx.fillRect(slot.x - 1.05, slot.y - 0.9, 2.1, 1.8)
    } else if (showOsd) {
      ctx.save()
      ctx.strokeStyle = '#1677ff'
      ctx.lineWidth = 0.18
      ctx.strokeRect(slot.x - 1.05, slot.y - 0.9, 2.1, 1.8)
      ctx.restore()
    }
  }

  // OSD annotations for fiducials
  if (showOsd) {
    ctx.save()
    ctx.strokeStyle = '#52c41a'
    ctx.fillStyle = '#389e0d'
    ctx.lineWidth = 0.35
    ctx.font = 'bold 2.3px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'bottom'
    for (const f of fids) {
      ctx.strokeRect(f.x - 3.3, f.y - 3.3, 6.6, 6.6)
      ctx.fillText(f.id, f.x, f.y < 20 ? f.y + 6.0 : f.y - 3.6)
    }
    ctx.restore()
  }
}

function drawLegacyMarks(ctx: CanvasRenderingContext2D, width: number, height: number) {
  ctx.fillStyle = INK
  const corners = [
    [6, 6], [width - 11, 6], [6, height - 11], [width - 11, height - 11],
  ]
  for (const [x, y] of corners) ctx.fillRect(x, y, 5, 5)
}

function drawHeaderPanel(ctx: CanvasRenderingContext2D, template: Template, page: number) {
  const columns = template.paper === 'A3' ? (template.sheet_columns || 2) : 1
  const bounds = allColumnBounds(template, page)
  const panel0 = bounds[0]
  if (!panel0 || page !== 1) return

  const px = panel0.left
  const pw = panel0.width
  const standardV2 = template.print_style === 'standard-v2'
  const accent = standardV2 ? RED_ACCENT : INK

  // Title & subtitle
  const titlePt = template.typography?.title_size ?? 13
  const titleMm = titlePt * 25.4 / 72
  ctx.save()
  ctx.fillStyle = accent
  ctx.font = `700 ${titleMm}px "OMP Sans", "Microsoft YaHei", sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'top'
  ctx.fillText(template.name || '答题卡', px + pw / 2, 14.5, pw - 4)

  if (template.subtitle) {
    ctx.fillStyle = standardV2 ? RED_SOFT : MUTED
    ctx.font = `500 ${Math.max(2.6, titleMm * 0.68)}px "OMP Sans", "Microsoft YaHei", sans-serif`
    ctx.fillText(template.subtitle, px + pw / 2, 14.5 + titleMm + 1.4, pw - 4)
  }

  // Student info row (V4 includes 学校 / 班级 / 姓名 / 考号)
  const infoY = template.subtitle ? 25.2 : 22.8
  ctx.fillStyle = INK
  ctx.strokeStyle = RULE_LINE
  ctx.lineWidth = 0.25
  ctx.font = '400 2.9px "OMP Sans", "Microsoft YaHei", sans-serif'
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  const labels = isV4(template)
    ? ['学校：', '班级：', '姓名：', '考号：']
    : ['班级：', '姓名：', '考号：']
  const slotW = pw / labels.length
  labels.forEach((lbl, idx) => {
    const sx = px + idx * slotW
    ctx.fillText(lbl, sx, infoY)
    const lblW = ctx.measureText(lbl).width + 0.8
    ctx.beginPath()
    ctx.moveTo(sx + lblW, infoY + 1.4)
    ctx.lineTo(sx + slotW - 2.2, infoY + 1.4)
    ctx.stroke()
  })

  // Skip candidate grid & notice when statistics mode disables candidate
  if (template.statistics_layout === 1 && template.candidate_enabled === false) {
    ctx.restore()
    return
  }

  const candLen = Math.max(1, Math.min(11, template.candidate_length || 9))
  const noticeEnabled = template.notice_template === 'standard-v1'
  const boxTop = 30.0
  const boxHeight = 65.5

  // Notice & barcode box on left, candidate number grid on right (matching notice_layout=2 / standard-v2)
  const candCellW = Math.min(5.2, Math.max(3.8, (pw * 0.44) / Math.max(candLen, 6)))
  const candW = Math.max(34, Math.min(pw * 0.48, candLen * candCellW + 6))
  const gap = 3.0
  const noticeW = noticeEnabled ? Math.max(40, pw - candW - gap) : 0
  const candX = noticeEnabled ? px + noticeW + gap : px + (pw - candW) / 2

  if (noticeEnabled && noticeW > 0) {
    // Barcode placeholder + standard notice frame
    ctx.strokeStyle = accent
    ctx.lineWidth = 0.35
    roundedRect(ctx, px, boxTop, noticeW, boxHeight, 1.5)
    ctx.stroke()

    // Barcode zone at top of notice
    const barcodeH = 19.5
    ctx.save()
    ctx.setLineDash([1.2, 1.0])
    ctx.strokeStyle = standardV2 ? RED_SOFT : '#888'
    roundedRect(ctx, px + 3, boxTop + 2.5, noticeW - 6, barcodeH, 1.2)
    ctx.stroke()
    ctx.restore()
    ctx.fillStyle = MUTED
    ctx.font = '400 2.8px "OMP Sans", "Microsoft YaHei", sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('贴条形码区', px + noticeW / 2, boxTop + 2.5 + barcodeH / 2)

    // Divider
    const noticeTop = boxTop + barcodeH + 4.5
    ctx.strokeStyle = accent
    ctx.lineWidth = 0.25
    ctx.beginPath()
    ctx.moveTo(px, noticeTop)
    ctx.lineTo(px + noticeW, noticeTop)
    ctx.stroke()

    // Absent mark & notice text
    const absentW = Math.min(20, noticeW * 0.24)
    ctx.beginPath()
    ctx.moveTo(px + absentW, noticeTop)
    ctx.lineTo(px + absentW, boxTop + boxHeight)
    ctx.stroke()

    ctx.fillStyle = accent
    ctx.font = '600 2.5px "OMP Sans", "Microsoft YaHei", sans-serif'
    ctx.textAlign = 'center'
    ctx.fillText('考生禁填', px + absentW / 2, noticeTop + 4.5)
    ctx.fillStyle = MUTED
    ctx.font = '400 2.1px "OMP Sans", "Microsoft YaHei", sans-serif'
    ctx.fillText('缺考标记', px + absentW / 2, noticeTop + 13)
    ctx.strokeStyle = accent
    ctx.strokeRect(px + absentW / 2 - 2.2, noticeTop + 16, 4.4, 2.4)

    ctx.textAlign = 'left'
    ctx.fillStyle = accent
    ctx.font = '600 2.5px "OMP Sans", "Microsoft YaHei", sans-serif'
    ctx.fillText('注意事项', px + absentW + 2.5, noticeTop + 4.5)
    ctx.fillStyle = MUTED
    ctx.font = '400 2.05px "OMP Sans", "Microsoft YaHei", sans-serif'
    const tips = [
      '1. 答题前请将姓名、考号填写清楚。',
      '2. 选择题必须用2B铅笔规范填涂。',
      '3. 非选择题使用黑色签字笔在框内作答。',
      '4. 保持卡面清洁，不要折叠、不要弄破。',
    ]
    tips.forEach((tip, i) => {
      ctx.fillText(tip, px + absentW + 2.5, noticeTop + 9.2 + i * 4.4, noticeW - absentW - 4.5)
    })

    // Fill sample row at bottom
    const sampleY = boxTop + boxHeight - 9.5
    ctx.strokeStyle = accent
    ctx.beginPath()
    ctx.moveTo(px + absentW, sampleY)
    ctx.lineTo(px + noticeW, sampleY)
    ctx.stroke()
    ctx.fillStyle = accent
    ctx.font = '600 2.2px "OMP Sans", "Microsoft YaHei", sans-serif'
    ctx.fillText('正确填涂', px + absentW + 2.5, sampleY + 4.6)
    ctx.fillStyle = INK
    ctx.fillRect(px + absentW + 14, sampleY + 3.4, 3.8, 2.2)
  }

  // Candidate number grid
  ctx.strokeStyle = accent
  ctx.lineWidth = 0.35
  roundedRect(ctx, candX, boxTop, candW, boxHeight, 1.5)
  ctx.stroke()

  ctx.fillStyle = accent
  ctx.font = '600 2.7px "OMP Sans", "Microsoft YaHei", sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText('准 考 证 号', candX + candW / 2, boxTop + 3.4)

  const writeTop = boxTop + 6.5
  const writeH = 6.5
  ctx.strokeStyle = accent
  ctx.lineWidth = 0.25
  ctx.beginPath()
  ctx.moveTo(candX, writeTop)
  ctx.lineTo(candX + candW, writeTop)
  ctx.moveTo(candX, writeTop + writeH)
  ctx.lineTo(candX + candW, writeTop + writeH)
  ctx.stroke()

  const colW = candW / candLen
  for (let c = 1; c < candLen; c++) {
    ctx.beginPath()
    ctx.moveTo(candX + c * colW, writeTop)
    ctx.lineTo(candX + c * colW, writeTop + writeH)
    ctx.stroke()
  }

  // 0..9 digits matrix
  const gridTop = writeTop + writeH + 1.4
  const rowH = (boxTop + boxHeight - gridTop - 1.5) / 10
  ctx.font = '400 2.15px "OMP Sans", sans-serif'
  for (let c = 0; c < candLen; c++) {
    const cx = candX + (c + 0.5) * colW
    for (let d = 0; d < 10; d++) {
      const cy = gridTop + (d + 0.5) * rowH
      ctx.strokeStyle = standardV2 ? RED_SOFT : '#666'
      ctx.lineWidth = 0.2
      ctx.strokeRect(cx - 1.55, cy - 1.05, 3.1, 2.1)
      ctx.fillStyle = accent
      ctx.fillText(String(d), cx, cy + 0.1)
    }
  }
  ctx.restore()

  // Suppress unused variable warning for columns
  void columns
}

function drawColumnFrames(ctx: CanvasRenderingContext2D, template: Template, page: number) {
  if (!template.column_frame) return
  const standardV2 = template.print_style === 'standard-v2'
  const accent = standardV2 ? RED_ACCENT : '#222'
  const bounds = allColumnBounds(template, page)
  const frameBottom = isV4(template) ? 287.0 : 289.0

  ctx.save()
  ctx.strokeStyle = accent
  ctx.lineWidth = 0.35
  for (const col of bounds) {
    const top = Math.max(14.0, col.top - 1.5)
    roundedRect(ctx, col.left - 1.2, top, col.width + 2.4, frameBottom - top, 2.2)
    ctx.stroke()
  }

  // Footer page hint
  const width = template.paper === 'A3' ? 420 : 210
  ctx.fillStyle = MUTED
  ctx.font = '400 2.3px "OMP Sans", "Microsoft YaHei", sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(`第 ${page} 页（共 ${template.sides || 1} 页） · 请在各题目的答题区域内作答`, width / 2, isV4(template) ? 285.2 : 287.5)
  ctx.restore()
}

function drawObjectiveGroups(
  ctx: CanvasRenderingContext2D,
  template: Template,
  page: number,
  options: CanvasRenderOptions,
) {
  const standardV2 = template.print_style === 'standard-v2'
  const accent = standardV2 ? RED_ACCENT : INK
  const groups = (template.objective_groups || []).filter(g => g.page === page)
  const managedIds = new Set(groups.map(g => g.id))

  ctx.save()
  for (const grp of groups) {
    ctx.strokeStyle = accent
    ctx.lineWidth = 0.35
    roundedRect(ctx, grp.x, grp.y, grp.width, grp.height, 1.2)
    ctx.stroke()
    if (grp.note) {
      ctx.fillStyle = INK
      ctx.font = '600 2.7px "OMP Sans", "Microsoft YaHei", sans-serif'
      ctx.textAlign = 'left'
      ctx.textBaseline = 'top'
      ctx.fillText(grp.note, grp.x + 2.5, grp.y + 1.6, grp.width - 5)
    }
  }

  // Draw objective bubbles
  for (const q of template.questions) {
    if (q.type === 'subjective') continue
    for (const r of q.regions) {
      if (r.page !== page) continue
      const inGroup = !!q.choice_group && managedIds.has(q.choice_group)
      if (!inGroup) {
        ctx.strokeStyle = accent
        ctx.lineWidth = 0.25
        ctx.strokeRect(r.x, r.y, r.width, r.height)
      }
      const centers = choiceCenters(q, r)
      const first = centers[0]
      if (first && q.show_number !== false) {
        ctx.fillStyle = INK
        ctx.font = '600 2.6px "OMP Sans", sans-serif'
        ctx.textAlign = 'right'
        ctx.textBaseline = 'middle'
        ctx.fillText(questionNumberStr(q.number), r.x + Math.max(4.8, first.x - r.x - 3.2), first.y)
      }
      const boxW = q.choice_style === 'bracket' ? 4.6 : compactChoice.width
      const boxH = 2.4
      for (const item of centers) {
        const isAns = !!options.answerMode && q.answer.includes(item.letter)
        ctx.fillStyle = isAns ? '#1677ff38' : '#ffffff'
        ctx.fillRect(item.x - boxW / 2, item.y - boxH / 2, boxW, boxH)
        ctx.strokeStyle = isAns ? '#1677ff' : (standardV2 ? RED_SOFT : '#444')
        ctx.lineWidth = isAns ? 0.35 : 0.22
        ctx.strokeRect(item.x - boxW / 2, item.y - boxH / 2, boxW, boxH)
        ctx.fillStyle = isAns ? '#0958d9' : accent
        ctx.font = '500 2.15px "OMP Sans", sans-serif'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(item.letter, item.x, item.y + 0.08)

        if (options.showOsd) {
          ctx.fillStyle = '#1677ff'
          ctx.beginPath()
          ctx.arc(item.x, item.y, 0.45, 0, Math.PI * 2)
          ctx.fill()
        }
      }
    }
  }
  ctx.restore()
}

function drawSubjectiveQuestions(
  ctx: CanvasRenderingContext2D,
  template: Template,
  page: number,
  options: CanvasRenderOptions,
) {
  const standardV2 = template.print_style === 'standard-v2'
  const accent = standardV2 ? RED_ACCENT : INK
  const insetX = subjectiveInsetXMm(template)
  const fontSizePt = templateFontSizePt(template, 'subjective')
  const fontMm = fontSizePt * 25.4 / 72
  const fontStack = templateFontStack(template, 'subjective')

  ctx.save()
  for (const q of template.questions) {
    if (q.type !== 'subjective') continue
    q.regions.forEach((rawRegion, idx) => {
      if (rawRegion.page !== page) return
      const r = rawRegion
      const cfg = resolveRegionConfig(q, rawRegion, idx)

      // Outer box
      ctx.strokeStyle = accent
      ctx.lineWidth = 0.32
      roundedRect(ctx, r.x, r.y, r.width, r.height, 1.0)
      ctx.stroke()

      // Header number & note
      const showNumber = cfg.show_number !== false
      const numText = q.print_label || (cfg.is_auto_cont ? `第${questionNumberStr(q.number)}题（续）` : `${questionNumberStr(q.number)}.`)
      const headerMetrics = subjectiveHeaderHeightMm(showNumber, numText, cfg.note, r.width)
      const headerY = r.y + 2.2
      if (showNumber || cfg.note) {
        ctx.fillStyle = INK
        ctx.font = `600 ${Math.max(2.7, fontMm * 0.95)}px ${fontStack}`
        ctx.textAlign = 'left'
        ctx.textBaseline = 'top'
        const headerLine = [showNumber ? numText : '', cfg.note || ''].filter(Boolean).join(' ')
        ctx.fillText(headerLine, r.x + insetX, headerY, Math.max(10, r.width - insetX * 2))
      }

      const contentTop = r.y + headerMetrics.headerTopMm + headerMetrics.extraHeightMm + 1.2
      const contentBottom = r.y + r.height - 2.0

      // Rich content text preview
      const textLines = stripHtmlLines(cfg.content_html)
      let cursorY = contentTop
      if (textLines.length > 0) {
        ctx.fillStyle = INK
        ctx.font = `400 ${fontMm}px ${fontStack}`
        ctx.textAlign = 'left'
        ctx.textBaseline = 'top'
        const lineStep = Math.max(fontMm * 1.45, (template.leading || 18) * 25.4 / 72 * 0.62)
        const maxTextW = Math.max(10, r.width - insetX * 2)
        for (const para of textLines) {
          const wrapped = wrapText(ctx, para, maxTextW)
          for (const line of wrapped) {
            if (cursorY + fontMm > contentBottom) break
            ctx.fillText(line, r.x + insetX, cursorY)
            cursorY += lineStep
          }
        }
        cursorY += 1.0
      }

      // Lines or essay grid
      const style = cfg.style || 'lines'
      if (style === 'lines') {
        const spacing = Math.max(4.5, Number(cfg.line_spacing) || 8.0)
        const maxLines = cfg.line_fill ? 999 : Math.max(0, Number(cfg.lines ?? 0))
        ctx.strokeStyle = '#9ca3af'
        ctx.lineWidth = 0.2
        let drawn = 0
        for (let ly = cursorY + spacing * 0.7; ly <= contentBottom && drawn < maxLines; ly += spacing) {
          ctx.beginPath()
          ctx.moveTo(r.x + insetX, ly)
          ctx.lineTo(r.x + r.width - insetX, ly)
          ctx.stroke()
          drawn++
        }
      } else if (style === 'grid') {
        const cell = Math.max(5.5, Math.min(12, Number(cfg.cell_size) || 8.0))
        const rowGap = 1.6
        const availW = Math.max(cell, r.width - insetX * 2)
        const cols = Math.max(1, Math.floor(availW / cell))
        const gridW = cols * cell
        const startX = r.x + (r.width - gridW) / 2
        ctx.strokeStyle = standardV2 ? RED_SOFT : '#888'
        ctx.lineWidth = 0.18
        for (let gy = cursorY; gy + cell <= contentBottom; gy += cell + rowGap) {
          ctx.strokeRect(startX, gy, gridW, cell)
          for (let c = 1; c < cols; c++) {
            ctx.beginPath()
            ctx.moveTo(startX + c * cell, gy)
            ctx.lineTo(startX + c * cell, gy + cell)
            ctx.stroke()
          }
        }
      }

      // Embedded question image if loaded
      if (cfg.image_asset_id && !cfg.is_auto_cont) {
        const img = options.assetImages?.get(cfg.image_asset_id)
        const box = cfg.image_box || {
          x: 3,
          y: Math.max(9, r.height - 3 - Math.min(Math.max(8, r.height - 12), cfg.image_height ?? 25)),
          width: Math.max(8, r.width - 6),
          height: Math.min(Math.max(8, r.height - 12), cfg.image_height ?? 25),
        }
        if (img && img.complete && img.naturalWidth > 0) {
          ctx.drawImage(img, r.x + box.x, r.y + box.y, box.width, box.height)
        } else {
          ctx.save()
          ctx.strokeStyle = '#722ed1'
          ctx.fillStyle = '#f9f0ff'
          ctx.lineWidth = 0.25
          ctx.setLineDash([1.2, 0.8])
          ctx.fillRect(r.x + box.x, r.y + box.y, box.width, box.height)
          ctx.strokeRect(r.x + box.x, r.y + box.y, box.width, box.height)
          ctx.fillStyle = '#722ed1'
          ctx.font = '400 2.4px sans-serif'
          ctx.textAlign = 'center'
          ctx.textBaseline = 'middle'
          ctx.fillText('题图区域', r.x + box.x + box.width / 2, r.y + box.y + box.height / 2)
          ctx.restore()
        }
      }
    })
  }
  ctx.restore()
}

function drawPrintNotes(ctx: CanvasRenderingContext2D, template: Template, page: number) {
  const fontSizePt = templateFontSizePt(template, 'note')
  const fontMm = fontSizePt * 25.4 / 72
  const fontStack = templateFontStack(template, 'note')
  ctx.save()
  for (const rawNote of template.print_notes || []) {
    if (rawNote.page !== page) continue
    const n: PrintNote = rawNote
    const lines = stripHtmlLines(n.html)
    ctx.fillStyle = INK
    ctx.font = `600 ${fontMm}px ${fontStack}`
    ctx.textAlign = 'left'
    ctx.textBaseline = 'top'
    let y = n.y + 0.8
    for (const para of lines) {
      const wrapped = wrapText(ctx, para, Math.max(8, n.width - 1))
      for (const line of wrapped) {
        if (y > n.y + n.height) break
        ctx.fillText(line, n.x + 0.5, y)
        y += fontMm * 1.35
      }
    }
  }
  ctx.restore()
}

function drawForbiddenRegions(ctx: CanvasRenderingContext2D, template: Template, page: number) {
  const regions = (template.forbidden_regions || []).filter(r => r.page === page)
  if (!regions.length) return
  ctx.save()
  for (const raw of regions) {
    const r: Region = raw
    ctx.fillStyle = '#f5f5f5'
    ctx.fillRect(r.x, r.y, r.width, r.height)
    ctx.strokeStyle = '#9ca3af'
    ctx.lineWidth = 0.28
    ctx.strokeRect(r.x, r.y, r.width, r.height)
    // Diagonal cross lines
    ctx.strokeStyle = '#d1d5db'
    ctx.lineWidth = 0.2
    ctx.beginPath()
    ctx.moveTo(r.x, r.y)
    ctx.lineTo(r.x + r.width, r.y + r.height)
    ctx.moveTo(r.x + r.width, r.y)
    ctx.lineTo(r.x, r.y + r.height)
    ctx.stroke()
    ctx.fillStyle = '#6b7280'
    ctx.font = '600 3.2px "OMP Sans", "Microsoft YaHei", sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('请勿在此区域作答', r.x + r.width / 2, r.y + r.height / 2, Math.max(10, r.width - 4))
  }
  ctx.restore()
}

function drawOsdGuides(ctx: CanvasRenderingContext2D, template: Template, page: number) {
  const bounds = allColumnBounds(template, page)
  ctx.save()
  ctx.strokeStyle = '#1677ff88'
  ctx.lineWidth = 0.25
  ctx.setLineDash([1.5, 1.0])
  for (const col of bounds) {
    ctx.strokeRect(col.left, col.top, col.width, SHEET_BODY_BOTTOM - col.top)
  }
  ctx.setLineDash([])
  // OSD badge at top-left safe area
  const bits = encodePageBits(template, page)
  const label = `OSD 实时识读层 · ${isV4(template) ? 'V4' : 'V3'} · ${template.paper} P${page}/${template.sides || 1} · 20b:${bits.join('')}`
  ctx.fillStyle = 'rgba(22, 119, 255, 0.9)'
  ctx.fillRect(14, 10.6, Math.min(130, label.length * 1.45 + 6), 3.6)
  ctx.fillStyle = '#ffffff'
  ctx.font = '600 2.1px monospace'
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.fillText(label, 15.5, 12.4)
  ctx.restore()
}

export function renderSheetToCanvas(
  canvas: HTMLCanvasElement,
  template: Template,
  page: number,
  options: CanvasRenderOptions = {},
): void {
  const widthMm = template.paper === 'A3' ? 420 : 210
  const heightMm = 297
  const dpr = typeof window !== 'undefined' ? Math.min(2.5, Math.max(1.5, window.devicePixelRatio || 1.5)) : 2
  const pxPerMm = (options.pixelScale ?? 3.6) * (dpr / 1.5)
  const targetW = Math.round(widthMm * pxPerMm)
  const targetH = Math.round(heightMm * pxPerMm)
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW
    canvas.height = targetH
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) return

  ctx.save()
  ctx.setTransform(pxPerMm, 0, 0, pxPerMm, 0, 0)
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, widthMm, heightMm)

  // Optional background asset
  const bgAssetId = template.background_assets?.[String(page)]
  if (bgAssetId) {
    const bgImg = options.assetImages?.get(bgAssetId)
    const box = template.background_boxes?.[String(page)] || { x: 0, y: 0, width: widthMm, height: heightMm }
    if (bgImg && bgImg.complete && bgImg.naturalWidth > 0) {
      ctx.drawImage(bgImg, box.x, box.y, box.width, box.height)
    }
  }

  // OMR marks & optical code
  if (isV4(template)) {
    drawV4Marks(ctx, template, page, widthMm, heightMm, !!options.showOsd)
  } else {
    drawLegacyMarks(ctx, widthMm, heightMm)
  }

  // Column frames & header
  drawColumnFrames(ctx, template, page)
  drawHeaderPanel(ctx, template, page)

  // Forbidden regions, objective groups, subjective questions, notes
  drawForbiddenRegions(ctx, template, page)
  drawObjectiveGroups(ctx, template, page, options)
  drawSubjectiveQuestions(ctx, template, page, options)
  drawPrintNotes(ctx, template, page)

  if (options.showOsd) {
    drawOsdGuides(ctx, template, page)
  }

  // Suppress unused import warning
  void sheetBodyTop
  ctx.restore()
}

export function collectTemplateAssetIds(template: Template, page: number): string[] {
  const ids = new Set<string>()
  const bg = template.background_assets?.[String(page)]
  if (bg) ids.add(bg)
  for (const q of template.questions) {
    for (const r of q.regions) {
      if (r.page !== page) continue
      const assetId = r.image_asset_id || q.image_asset_id
      if (assetId) ids.add(assetId)
    }
  }
  return [...ids]
}
