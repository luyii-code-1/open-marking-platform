import type { Question, QuestionNumber } from './api'
import { compareQuestionNumbers, parseFlexibleQuestionNumber, questionNumberStr } from './questionNumbers'
import { estimatePrefixWidthPt } from './richTextSmart'

export type SubBlankStyle = 'half_paren' | 'full_paren' | 'circle' | 'right_paren' | 'dot' | 'none'
export type BlankTreeMode = 'continuous' | 'hierarchical' | 'dotted'
export type BlankContStyle = 'dot' | 'half_paren' | 'full_paren' | 'right_paren' | 'none'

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

export type BlankCardKind = 'question' | 'text' | 'line' | 'gap'

export type BlankCard = {
  id: string
  kind?: BlankCardKind
  text?: string
  prefixText: string
  lengthMm: number
  fillEnd?: boolean
  suffixText: string
  customLabel?: string
  gapAfterMm?: number
}

export type BlankRow = {
  id: string
  lineHeightPt?: number
  cards: BlankCard[]
}

export type BlankGroup = {
  id: string
  titlePrefix: string
  rows: BlankRow[]
}

export type BlankTreeConfig = {
  mode: BlankTreeMode
  startNumber: number
  contStyle: BlankContStyle
  subStyle: SubBlankStyle
  defaultLengthMm: number
  lineHeightPt: number
  afterPt: number
  itemGapMm?: number
  fontSizePt?: number
  hangIndent: boolean
  groups: BlankGroup[]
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

export function formatContLabel(n: QuestionNumber, style: BlankContStyle): string {
  const text = String(n)
  switch (style) {
    case 'dot':
      return text.includes('.') ? `${text}\u00A0` : `${text}.\u00A0`
    case 'half_paren':
      return `(${text})`
    case 'full_paren':
      return `（${text}）`
    case 'right_paren':
      return `${text})`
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
    .replace(/\u00a0/g, '&nbsp;')
}

function answerLineHtml(item: { lengthMm: number; fillEnd?: boolean }): string {
  if (item.fillEnd) {
    return '<span data-answer-line="end" contenteditable="false" aria-label="答题线铺到行末">&nbsp;</span>'
  }
  const len = Math.max(4, Math.min(360, Math.round((Number(item.lengthMm) || 26) * 10) / 10))
  return `<span data-answer-line="${len}" style="width: ${len}mm" contenteditable="false" aria-label="${len}毫米答题线">&nbsp;</span>`
}

export function inlineGapHtml(gapMm: number): string {
  const len = Math.max(0, Math.min(200, Math.round((Number(gapMm) || 0) * 10) / 10))
  if (len <= 0) return ''
  return `<span data-inline-gap="${len}" style="width: ${len}mm" contenteditable="false" aria-label="${len}毫米元素间距">&nbsp;</span>`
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
  const hangPt = mainPrefix && config.hangIndent ? estimatePrefixWidthPt(mainPrefix, fontSize, 0) : 0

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

export const makeBlankCard = (lengthMm = 26, customLabel?: string): BlankCard => ({
  id: crypto.randomUUID(),
  kind: 'question',
  prefixText: '',
  lengthMm,
  suffixText: '',
  ...(customLabel !== undefined ? { customLabel } : {}),
})

export const makeTextCard = (text = '文字内容'): BlankCard => ({
  id: crypto.randomUUID(),
  kind: 'text',
  text,
  prefixText: '',
  lengthMm: 0,
  suffixText: '',
})

export const makePureLineCard = (lengthMm = 26): BlankCard => ({
  id: crypto.randomUUID(),
  kind: 'line',
  prefixText: '',
  lengthMm,
  suffixText: '',
})

export const makeGapCard = (lengthMm = 8): BlankCard => ({
  id: crypto.randomUUID(),
  kind: 'gap',
  prefixText: '',
  lengthMm,
  suffixText: '',
})

export function autoPackBlankRows(
  config: BlankTreeConfig,
  availableWidthMm = 180,
  baseFontSizePt = 9,
): BlankTreeConfig {
  const ptToMm = 25.4 / 72
  const fontSize = config.fontSizePt && config.fontSizePt >= 6 && config.fontSizePt <= 36 ? config.fontSizePt : baseFontSizePt
  const labels = computeTreeLabels(config)

  const packedGroups: BlankGroup[] = config.groups.map(group => {
    const cards = group.rows.flatMap(r => r.cards)
    if (!cards.length) return group
    const prefix = config.mode === 'hierarchical' ? group.titlePrefix.trim() : ''
    const hangMm = prefix && config.hangIndent ? estimatePrefixWidthPt(prefix, fontSize, 0) * ptToMm : 0
    const usableMm = Math.max(40, availableWidthMm - 7 - hangMm)
    const rows: BlankRow[] = []
    let currentCards: BlankCard[] = []
    let usedMm = 0

    cards.forEach((card, idx) => {
      const kind = card.kind || 'question'
      const label = labels.get(card.id) || ''
      const firstPrefix = idx === 0 && prefix ? prefix : ''
      let cardWidthMm = 0
      if (kind === 'gap') {
        cardWidthMm = Math.max(1, Math.min(200, Number(card.lengthMm) || 8))
      } else if (kind === 'text') {
        cardWidthMm = estimatePrefixWidthPt(`${firstPrefix}${card.text || ''}`, fontSize) * ptToMm
      } else {
        const textWidthMm = estimatePrefixWidthPt(`${firstPrefix}${label}${card.prefixText || ''}${card.suffixText || ''}`, fontSize) * ptToMm
        const lineMm = card.fillEnd ? Math.max(24, card.lengthMm || config.defaultLengthMm || 26) : Math.max(4, card.lengthMm || 26)
        cardWidthMm = textWidthMm + lineMm
      }
      const prevCard = currentCards[currentCards.length - 1]
      const prevIsGap = (prevCard?.kind || 'question') === 'gap'
      const rawGap = prevCard && !prevIsGap && kind !== 'gap' ? (prevCard.gapAfterMm ?? config.itemGapMm ?? 0) : 0
      const gapMm = currentCards.length ? Math.max(0, Math.min(200, Number(rawGap) || 0)) : 0

      if (currentCards.length > 0 && usedMm + gapMm + cardWidthMm > usableMm) {
        rows.push({ id: crypto.randomUUID(), cards: currentCards })
        currentCards = [card]
        usedMm = cardWidthMm
      } else {
        currentCards.push(card)
        usedMm += gapMm + cardWidthMm
      }

      if (kind !== 'text' && kind !== 'gap' && card.fillEnd) {
        rows.push({ id: crypto.randomUUID(), cards: currentCards })
        currentCards = []
        usedMm = 0
      }
    })
    if (currentCards.length) rows.push({ id: crypto.randomUUID(), cards: currentCards })
    return { ...group, rows }
  })

  return { ...config, groups: packedGroups }
}

export function buildContinuousGroupHtml(
  numbers: QuestionNumber[],
  availableWidthMm = 180,
  baseFontSizePt = 9,
  lengthMm = 24,
): string {
  if (!numbers.length) return ''
  const ordered = [...numbers].sort(compareQuestionNumbers)
  const first = ordered[0]
  const startNumber = typeof first === 'number' && Number.isInteger(first) ? first : 1
  const isSeq = ordered.every((n, i) => typeof n === 'number' && n === startNumber + i)
  const cards = ordered.map(n => makeBlankCard(lengthMm, isSeq ? undefined : `${n}.\u00A0`))
  const tree: BlankTreeConfig = {
    mode: 'continuous',
    startNumber,
    contStyle: 'dot',
    subStyle: 'half_paren',
    defaultLengthMm: lengthMm,
    lineHeightPt: 30,
    afterPt: 4,
    fontSizePt: baseFontSizePt,
    hangIndent: true,
    groups: [{ id: crypto.randomUUID(), titlePrefix: `${startNumber}.`, rows: [{ id: crypto.randomUUID(), cards }] }],
  }
  return buildTreeFillBlankHtml(autoPackBlankRows(tree, availableWidthMm, baseFontSizePt), baseFontSizePt)
}

export type DetectedBlankNumbers = {
  numbers: QuestionNumber[]
  majorNumbers: QuestionNumber[]
}

export function extractBlankTreeQuestionNumbers(config: BlankTreeConfig): DetectedBlankNumbers {
  const numMap = new Map<string, QuestionNumber>()
  const majorMap = new Map<string, QuestionNumber>()
  const pushNum = (target: Map<string, QuestionNumber>, n: QuestionNumber | null) => {
    if (n !== null) target.set(questionNumberStr(n), n)
  }

  let contSeq = config.startNumber
  config.groups.forEach((group, gIdx) => {
    const rawPrefix = group.titlePrefix.replace(/[.。．、]+$/, '').trim()
    const parsedMajor = parseFlexibleQuestionNumber(rawPrefix) ?? (config.mode !== 'continuous' ? config.startNumber + gIdx : null)
    const majorPrefix = parsedMajor !== null ? questionNumberStr(parsedMajor) : String(config.startNumber + gIdx)
    if (config.mode !== 'continuous' && parsedMajor !== null) {
      pushNum(majorMap, parsedMajor)
    }

    let subIdx = 0
    for (const row of group.rows) {
      for (const card of row.cards) {
        const kind = card.kind || 'question'
        if (kind === 'text' || kind === 'gap') continue
        if (kind === 'line') {
          const customRaw = (card.customLabel || '').replace(/[.。．、:：\s\u00a0]+$/g, '').trim()
          const customParsed = customRaw ? parseFlexibleQuestionNumber(customRaw) : null
          if (customParsed !== null) pushNum(numMap, customParsed)
          continue
        }
        const customRaw = (card.customLabel || '').replace(/[.。．、:：\s\u00a0]+$/g, '').trim()
        const customParsed = customRaw ? parseFlexibleQuestionNumber(customRaw) : null
        if (customParsed !== null) {
          pushNum(numMap, customParsed)
        } else if (config.mode === 'continuous') {
          pushNum(numMap, contSeq)
        } else {
          pushNum(numMap, `${majorPrefix}.${subIdx + 1}`)
        }
        contSeq += 1
        subIdx += 1
      }
    }
  })

  const numbers = [...numMap.values()].sort(compareQuestionNumbers)
  const majorNumbers = [...majorMap.values()].sort(compareQuestionNumbers)
  return { numbers, majorNumbers }
}

export function createInitialBlankTree(
  question?: Pick<Question, 'number' | 'group_items'> | null,
  availableWidthMm = 180,
  baseFontSizePt = 9,
): BlankTreeConfig {
  const defaultLengthMm = 26
  const base = {
    contStyle: 'dot' as BlankContStyle,
    subStyle: 'half_paren' as SubBlankStyle,
    defaultLengthMm,
    lineHeightPt: 30,
    afterPt: 4,
    itemGapMm: 0,
    hangIndent: true,
  }

  if (question?.group_items?.length) {
    const items = question.group_items
    const hasDotted = items.some(it => typeof it.number === 'string' && it.number.includes('.'))
    if (hasDotted) {
      const byMajor = new Map<string, typeof items>()
      for (const it of items) {
        const prefix = String(it.number).split('.')[0] || '1'
        const list = byMajor.get(prefix) || []
        list.push(it)
        byMajor.set(prefix, list)
      }
      const groups: BlankGroup[] = [...byMajor.entries()].map(([prefix, list]) => {
        const rows: BlankRow[] = []
        for (let i = 0; i < list.length; i += 3) {
          rows.push({
            id: crypto.randomUUID(),
            cards: list.slice(i, i + 3).map(it => makeBlankCard(defaultLengthMm)),
          })
        }
        return { id: crypto.randomUUID(), titlePrefix: prefix, rows }
      })
      return autoPackBlankRows(
        {
          ...base,
          mode: 'dotted',
          startNumber: Number(String(items[0].number).split('.')[0]) || 1,
          groups,
        },
        availableWidthMm,
        baseFontSizePt,
      )
    }
    const startNumber = typeof items[0].number === 'number' ? items[0].number : 1
    const isSeq = items.every((it, idx) => it.number === startNumber + idx)
    const rows: BlankRow[] = []
    for (let i = 0; i < items.length; i += 3) {
      rows.push({
        id: crypto.randomUUID(),
        cards: items.slice(i, i + 3).map(it => makeBlankCard(defaultLengthMm, isSeq ? undefined : `${it.number}.\u00A0`)),
      })
    }
    return autoPackBlankRows(
      {
        ...base,
        mode: 'continuous',
        startNumber,
        groups: [{ id: crypto.randomUUID(), titlePrefix: `${startNumber}.`, rows }],
      },
      availableWidthMm,
      baseFontSizePt,
    )
  }

  if (question && typeof question.number === 'string' && question.number.includes('.')) {
    const major = Number(question.number.split('.')[0]) || 1
    return {
      ...base,
      mode: 'dotted',
      startNumber: major,
      groups: [
        {
          id: crypto.randomUUID(),
          titlePrefix: String(major),
          rows: [
            { id: crypto.randomUUID(), cards: [makeBlankCard(26), makeBlankCard(26)] },
            { id: crypto.randomUUID(), cards: [makeBlankCard(26)] },
          ],
        },
      ],
    }
  }

  const startNum = typeof question?.number === 'number' && question.number >= 1 ? question.number : 1
  return {
    ...base,
    mode: 'hierarchical',
    startNumber: startNum,
    groups: [
      {
        id: crypto.randomUUID(),
        titlePrefix: `${startNum}.`,
        rows: [
          { id: crypto.randomUUID(), cards: [makeBlankCard(26), makeBlankCard(26)] },
        ],
      },
    ],
  }
}

export function computeTreeLabels(config: BlankTreeConfig): Map<string, string> {
  const map = new Map<string, string>()
  let contSeq = config.startNumber
  config.groups.forEach((group, gIdx) => {
    const majorPrefix = group.titlePrefix.replace(/[.。．、]+$/, '').trim() || String(config.startNumber + gIdx)
    let subIdx = 0
    for (const row of group.rows) {
      for (const card of row.cards) {
        const kind = card.kind || 'question'
        if (kind === 'text' || kind === 'gap') {
          map.set(card.id, '')
          continue
        }
        if (kind === 'line') {
          map.set(card.id, card.customLabel?.trim() || '')
          continue
        }
        if (card.customLabel !== undefined && card.customLabel.trim() !== '') {
          map.set(card.id, card.customLabel.trim())
        } else if (config.mode === 'continuous') {
          map.set(card.id, formatContLabel(contSeq, config.contStyle))
        } else if (config.mode === 'dotted') {
          map.set(card.id, formatContLabel(`${majorPrefix}.${subIdx + 1}`, config.contStyle))
        } else {
          map.set(card.id, formatSubLabel(subIdx, config.subStyle, 1))
        }
        contSeq += 1
        subIdx += 1
      }
    }
  })
  return map
}

export function buildTreeFillBlankHtml(config: BlankTreeConfig, baseFontSizePt = 9): string {
  const flatRows: { group: BlankGroup; row: BlankRow; rowIdxInGroup: number }[] = []
  for (const group of config.groups) {
    group.rows.forEach((row, rowIdxInGroup) => {
      if (row.cards.length) flatRows.push({ group, row, rowIdxInGroup })
    })
  }
  if (!flatRows.length) return ''

  const labels = computeTreeLabels(config)
  const fontSize = config.fontSizePt && config.fontSizePt >= 6 && config.fontSizePt <= 36 ? config.fontSizePt : baseFontSizePt
  const afterPt = Math.max(0, Math.min(36, Math.round((config.afterPt ?? 4) * 10) / 10))

  return flatRows
    .map(({ group, row, rowIdxInGroup }, flatIdx) => {
      const leading = Math.max(fontSize, Math.min(72, Math.round(row.lineHeightPt ?? config.lineHeightPt ?? 30)))
      const prefix = config.mode === 'hierarchical' ? group.titlePrefix.trim() : ''
      const hangPt = prefix && config.hangIndent ? estimatePrefixWidthPt(prefix, fontSize, 0) : 0

      const styles: string[] = [
        `line-height: ${leading}pt`,
        `margin-bottom: ${flatIdx === flatRows.length - 1 ? 0 : afterPt}pt`,
      ]
      if (config.fontSizePt) styles.push(`font-size: ${fontSize}pt`)
      if (hangPt > 0) {
        styles.push(`margin-left: ${hangPt}pt`)
        if (rowIdxInGroup === 0) styles.push(`text-indent: -${hangPt}pt`)
      }

      const chunks = row.cards.map((card, cardIdx) => {
        const kind = card.kind || 'question'
        const parts: string[] = []
        if (config.mode === 'hierarchical' && rowIdxInGroup === 0 && cardIdx === 0 && prefix) {
          parts.push(escapeHtml(prefix))
        }
        if (kind === 'gap') {
          parts.push(inlineGapHtml(card.lengthMm || 8))
          return parts.join('')
        }
        if (kind === 'text') {
          if (card.text) parts.push(escapeHtml(card.text))
          return parts.join('')
        }
        const sub = labels.get(card.id) || ''
        if (sub) parts.push(escapeHtml(sub))
        if (card.prefixText) parts.push(escapeHtml(card.prefixText))
        parts.push(answerLineHtml(card))
        if (card.suffixText) parts.push(escapeHtml(card.suffixText))
        return parts.join('')
      })
      const bodyParts: string[] = []
      chunks.forEach((chunk, idx) => {
        bodyParts.push(chunk)
        if (idx < chunks.length - 1) {
          const curKind = row.cards[idx]?.kind || 'question'
          const nextKind = row.cards[idx + 1]?.kind || 'question'
          if (curKind !== 'gap' && nextKind !== 'gap') {
            const gapMm = row.cards[idx]?.gapAfterMm ?? config.itemGapMm ?? 0
            if (gapMm > 0) bodyParts.push(inlineGapHtml(gapMm))
          }
        }
      })
      return `<p data-line-leading="${leading}" style="${styles.join('; ')}">${bodyParts.join('')}</p>`
    })
    .join('')
}
