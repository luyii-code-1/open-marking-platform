import { estimatePrefixWidthPt } from './richTextSmart'

export type SubBlankStyle = 'half_paren' | 'full_paren' | 'circle' | 'right_paren' | 'dot' | 'none'

export type FillBlankItem = {
  id: string
  prefixText: string
  lengthMm: number
  fillEnd?: boolean
  suffixText: string
  breakBefore?: boolean
  customLabel?: string
}

export type FillBlankConfig = {
  mainPrefix: string
  subStyle: SubBlankStyle
  startNumber: number
  perLine: number // 0 = all in one line, 1..6 = fixed items per row
  lineHeightPt: number
  afterPt: number
  fontSizePt?: number
  hangIndent: boolean
  items: FillBlankItem[]
}

const CIRCLE_CHARS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩', '⑪', '⑫', '⑬', '⑭', '⑮', '⑯', '⑰', '⑱', '⑲', '⑳']

export function formatSubLabel(index: number, style: SubBlankStyle, startNumber = 1): string {
  const n = startNumber + index
  switch (style) {
    case 'half_paren':
      return `(${n})`
    case 'full_paren':
      return `（${n}）`
    case 'circle':
      return n >= 1 && n <= CIRCLE_CHARS.length ? CIRCLE_CHARS[n - 1] : `(${n})`
    case 'right_paren':
      return `${n})`
    case 'dot':
      return `${n}.`
    case 'none':
      return ''
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function answerLineHtml(item: FillBlankItem): string {
  if (item.fillEnd) {
    return '<span data-answer-line="end" contenteditable="false" aria-label="答题线铺到行末">&nbsp;</span>'
  }
  const len = Math.max(4, Math.min(360, Math.round((Number(item.lengthMm) || 26) * 10) / 10))
  return `<span data-answer-line="${len}" style="width: ${len}mm" contenteditable="false" aria-label="${len}毫米答题线">&nbsp;</span>`
}

export function buildFillBlankHtml(config: FillBlankConfig, baseFontSizePt = 9): string {
  const items = config.items
  if (!items.length) return ''

  const lines: { index: number; item: FillBlankItem }[][] = []
  let current: { index: number; item: FillBlankItem }[] = []

  items.forEach((item, index) => {
    const forceBreak = index > 0 && (item.breakBefore || (config.perLine > 0 && current.length >= config.perLine))
    if (forceBreak && current.length) {
      lines.push(current)
      current = []
    }
    current.push({ index, item })
  })
  if (current.length) lines.push(current)

  const fontSize = config.fontSizePt && config.fontSizePt >= 6 && config.fontSizePt <= 36 ? config.fontSizePt : baseFontSizePt
  const leading = Math.max(fontSize, Math.min(72, Math.round(config.lineHeightPt || 24)))
  const afterPt = Math.max(0, Math.min(36, Math.round((config.afterPt ?? 4) * 10) / 10))
  const mainPrefix = config.mainPrefix.trim()
  const hangPt = mainPrefix && config.hangIndent ? estimatePrefixWidthPt(mainPrefix, fontSize) : 0

  return lines
    .map((row, rowIdx) => {
      const styles: string[] = [
        `line-height: ${leading}pt`,
        `margin-bottom: ${rowIdx === lines.length - 1 ? 0 : afterPt}pt`,
      ]
      if (config.fontSizePt) styles.push(`font-size: ${fontSize}pt`)
      if (hangPt > 0) {
        styles.push(`margin-left: ${hangPt}pt`)
        if (rowIdx === 0) styles.push(`text-indent: -${hangPt}pt`)
      }
      const chunks = row.map(({ index, item }, chunkIdx) => {
        const sub = item.customLabel !== undefined && item.customLabel !== ''
          ? item.customLabel
          : formatSubLabel(index, config.subStyle, config.startNumber)
        const parts: string[] = []
        if (rowIdx === 0 && chunkIdx === 0 && mainPrefix) {
          parts.push(escapeHtml(mainPrefix))
        }
        if (sub) parts.push(escapeHtml(sub))
        if (item.prefixText) parts.push(escapeHtml(item.prefixText))
        parts.push(answerLineHtml(item))
        if (item.suffixText) parts.push(escapeHtml(item.suffixText))
        return parts.join('')
      })
      const body = chunks.join('  ')
      return `<p data-line-leading="${leading}" style="${styles.join('; ')}">${body}</p>`
    })
    .join('')
}
