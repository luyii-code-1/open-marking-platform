import { hexColor, lineHeightPoints, paperFont, pointLength, stripZeroWidth } from './richTextFormat'

export type SmartNode =
  | { kind: 'text'; text: string }
  | { kind: 'element'; tag: string; attrs: Record<string, string>; style: Record<string, string>; children: SmartNode[] }

export type SmartOptions = {
  fontSize?: number
  leading?: number
  availableWidthMm?: number
  splitSubQuestions?: boolean
  recognizeBlanks?: boolean
  recognizeTables?: boolean
  recognizeFormulas?: boolean
  autoIndent?: boolean
}

export type SmartAnalysis = {
  blanks: number
  inlineSubQuestions: number
  tabOrPipeTables: number
  formulas: number
  manualSpaceIndents: number
  indentableBlocks: number
  suggestedLines: number | null
  suggestedPoints: number | null
}

const VOID_TAGS = new Set(['br', 'hr', 'img', 'meta', 'input', 'link'])
const BLOCK_TAGS = new Set(['p', 'div', 'li', 'td', 'th', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'table', 'tbody', 'thead', 'tr'])
const EDITABLE_BLOCK_TAGS = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

function decodeEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, '\u00a0')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code)
      return Number.isFinite(n) && n > 0 ? String.fromCodePoint(n) : ''
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const n = Number.parseInt(hex, 16)
      return Number.isFinite(n) && n > 0 ? String.fromCodePoint(n) : ''
    })
    .replace(/&amp;/gi, '&')
}

function escapeText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\u00a0/g, '&nbsp;')
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function parseStyle(raw: string): Record<string, string> {
  const style: Record<string, string> = {}
  for (const part of raw.split(';')) {
    const idx = part.indexOf(':')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim().toLowerCase()
    const val = part.slice(idx + 1).trim()
    if (key && val) style[key] = val
  }
  return style
}

function serializeStyle(style: Record<string, string>): string {
  return Object.entries(style)
    .filter(([, val]) => val !== '')
    .map(([key, val]) => `${key}: ${val}`)
    .join('; ')
}

function stripHtmlComments(input: string): string {
  let result = input
  while (true) {
    const start = result.indexOf('<!--')
    if (start === -1) break
    const end = result.indexOf('-->', start + 4)
    if (end === -1) {
      result = result.slice(0, start)
      break
    }
    result = result.slice(0, start) + result.slice(end + 3)
  }
  return result
}

export function parseHtmlNodes(html: string): SmartNode[] {
  const cleaned = stripHtmlComments(stripZeroWidth(html || ''))
  const root: { tag: string; children: SmartNode[] } = { tag: 'root', children: [] }
  const stack: { tag: string; attrs: Record<string, string>; style: Record<string, string>; children: SmartNode[] }[] = [
    { tag: 'root', attrs: {}, style: {}, children: root.children },
  ]
  const tokenRe = /<\/?([a-zA-Z][a-zA-Z0-9:-]*)(\s[^<>]*?)?\s*\/?>|([^<]+)/g
  let match: RegExpExecArray | null
  while ((match = tokenRe.exec(cleaned)) !== null) {
    if (match[3] !== undefined) {
      const text = decodeEntities(match[3])
      if (text) stack[stack.length - 1].children.push({ kind: 'text', text })
      continue
    }
    const rawToken = match[0]
    const tag = match[1].toLowerCase()
    const isClose = rawToken.startsWith('</')
    if (isClose) {
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tag === tag) {
          stack.length = i
          break
        }
      }
      continue
    }
    const attrs: Record<string, string> = {}
    const attrRaw = match[2] || ''
    const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
    let attrMatch: RegExpExecArray | null
    while ((attrMatch = attrRe.exec(attrRaw)) !== null) {
      const name = attrMatch[1].toLowerCase()
      const val = decodeEntities(attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '')
      attrs[name] = val
    }
    const style = attrs.style ? parseStyle(attrs.style) : {}
    delete attrs.style
    const node: SmartNode = { kind: 'element', tag, attrs, style, children: [] }
    stack[stack.length - 1].children.push(node)
    const selfClosing = rawToken.endsWith('/>') || VOID_TAGS.has(tag)
    if (!selfClosing) {
      stack.push(node)
    }
  }
  return root.children
}

export function serializeNodes(nodes: SmartNode[]): string {
  return nodes
    .map(node => {
      if (node.kind === 'text') return escapeText(node.text)
      const attrs = { ...node.attrs }
      const styleText = serializeStyle(node.style)
      if (styleText) attrs.style = styleText
      const attrString = Object.entries(attrs)
        .map(([k, v]) => (v === '' && k === 'contenteditable' ? '' : ` ${k}="${escapeAttr(v)}"`))
        .join('')
      if (VOID_TAGS.has(node.tag)) return `<${node.tag}${attrString}>`
      return `<${node.tag}${attrString}>${serializeNodes(node.children)}</${node.tag}>`
    })
    .join('')
}

function nodePlainText(node: SmartNode): string {
  if (node.kind === 'text') return node.text
  if (node.tag === 'br') return '\n'
  return node.children.map(nodePlainText).join('')
}

function nodesPlainText(nodes: SmartNode[]): string {
  return nodes.map(nodePlainText).join('')
}

function makeParagraph(children: SmartNode[], style: Record<string, string> = {}, attrs: Record<string, string> = {}): SmartNode {
  return {
    kind: 'element',
    tag: 'p',
    attrs: { ...attrs },
    style: { ...style },
    children: children.length ? children : [{ kind: 'element', tag: 'br', attrs: {}, style: {}, children: [] }],
  }
}

function makeAnswerLine(mm: number | 'end'): SmartNode {
  if (mm === 'end') {
    return {
      kind: 'element',
      tag: 'span',
      attrs: { 'data-answer-line': 'end', contenteditable: 'false', 'aria-label': '答题线铺到行末' },
      style: {},
      children: [{ kind: 'text', text: '\u00a0' }],
    }
  }
  const len = Math.max(1, Math.min(400, Math.round(mm * 10) / 10))
  return {
    kind: 'element',
    tag: 'span',
    attrs: { 'data-answer-line': String(len), contenteditable: 'false', 'aria-label': `${len}毫米答题线` },
    style: { width: `${len}mm` },
    children: [{ kind: 'text', text: '\u00a0' }],
  }
}

function isProtectedInline(node: SmartNode): boolean {
  return (
    node.kind === 'element' &&
    ('data-answer-line' in node.attrs || 'data-enclosed-text' in node.attrs)
  )
}

function hasOnlyWhitespaceAndBr(nodes: SmartNode[]): boolean {
  for (const node of nodes) {
    if (node.kind === 'text') {
      if (node.text.replace(/[\s\u00a0\u3000]/g, '') !== '') return false
    } else if (node.tag !== 'br') {
      if (isProtectedInline(node)) return false
      if (!hasOnlyWhitespaceAndBr(node.children)) return false
    }
  }
  return true
}

function normalizeToTopBlocks(nodes: SmartNode[]): SmartNode[] {
  const result: SmartNode[] = []
  let inlineRun: SmartNode[] = []

  const flushRun = () => {
    if (!inlineRun.length) return
    if (!hasOnlyWhitespaceAndBr(inlineRun)) {
      result.push(makeParagraph(inlineRun))
    }
    inlineRun = []
  }

  for (const node of nodes) {
    if (node.kind === 'text') {
      if (node.text.includes('\n')) {
        const parts = node.text.split(/\r?\n/)
        parts.forEach((part, idx) => {
          if (part) inlineRun.push({ kind: 'text', text: part })
          if (idx < parts.length - 1) flushRun()
        })
      } else {
        inlineRun.push(node)
      }
      continue
    }
    if (node.tag === 'br') {
      flushRun()
      continue
    }
    if (BLOCK_TAGS.has(node.tag)) {
      flushRun()
      if (EDITABLE_BLOCK_TAGS.has(node.tag)) {
        const hasChildBlocks = node.children.some(c => c.kind === 'element' && BLOCK_TAGS.has(c.tag))
        if (hasChildBlocks) {
          // Unwrap invalid nested <p><p>...</p></p> or container <div> blocks while preserving safe inheritable styles.
          const inner = normalizeToTopBlocks(node.children)
          for (const child of inner) {
            if (child.kind === 'element' && EDITABLE_BLOCK_TAGS.has(child.tag)) {
              child.style = { ...node.style, ...child.style }
            }
            result.push(child)
          }
        } else {
          result.push({ ...node, tag: node.tag === 'div' ? 'p' : node.tag })
        }
      } else {
        result.push(node)
      }
      continue
    }
    inlineRun.push(node)
  }
  flushRun()
  return result
}

const PREFIX_PATTERNS = [
  /^(（\d{1,3}）|\(\d{1,3}\)|【\d{1,3}】|\[\d{1,3}\])(\s*)/,
  /^(\d{1,3}[.、．\)）])(\s*)/,
  /^([①-⑳])(\s*)/,
  /^([A-G][.、．\)）])(\s*)/,
  /^([一二三四五六七八九十]{1,3}[、.．])(\s*)/,
  /^(第[一二三四五六七八九十\d]+[问步条])(\s*)/,
  /^(解[：:]|答[：:]|证明[：:])(\s*)/,
]

export function detectParagraphPrefix(plainText: string, startsWithEnclosed = false): { prefix: string; hangPt: number } | null {
  const trimmed = plainText.replace(/^[\s\u00a0\u3000\t]+/, '')
  if (!trimmed) return null
  if (startsWithEnclosed) {
    const firstToken = trimmed.split(/\s/)[0].slice(0, 8)
    const hang = estimatePrefixWidthPt(firstToken, 13)
    return { prefix: firstToken, hangPt: hang }
  }
  for (const pattern of PREFIX_PATTERNS) {
    const match = pattern.exec(trimmed)
    if (match) {
      const prefix = match[1]
      return { prefix, hangPt: 0 }
    }
  }
  return null
}

export function estimatePrefixWidthPt(prefix: string, fontSize: number, gapEm = 0.25): number {
  let width = 0
  for (const ch of prefix) {
    const code = ch.codePointAt(0) ?? 0
    if (code <= 0x7f) {
      if (/[.,;:!|'`]/.test(ch)) width += 0.26 * fontSize
      else if (/[\sIil()[\]]/.test(ch)) width += 0.34 * fontSize
      else if (/[0-9]/.test(ch)) width += 0.55 * fontSize
      else width += 0.56 * fontSize
    } else if (code >= 0x2460 && code <= 0x2473) {
      width += 1.02 * fontSize
    } else {
      width += 1.0 * fontSize
    }
  }
  // Add small gap between marker and first character of body text when requested.
  const raw = width + (gapEm > 0 ? gapEm * fontSize : 0)
  return Math.max(4, Math.min(72, Math.round(raw * 2) / 2))
}

export function parseContinuationPrefix(plainText: string): {
  matched: string
  nextPrefix: string
  isEmptyItem: boolean
} | null {
  const trimmedLeft = plainText.replace(/^[\s\u00a0\u3000\t]+/, '')
  let match: RegExpExecArray | null

  if ((match = /^(（)(\d{1,3})(）)(\s*)/.exec(trimmedLeft))) {
    const nextNum = Number(match[2]) + 1
    if (nextNum <= 999) {
      return {
        matched: match[0],
        nextPrefix: `${match[1]}${nextNum}${match[3]}${match[4] || ''}`,
        isEmptyItem: trimmedLeft.slice(match[0].length).trim() === '',
      }
    }
  }
  if ((match = /^(\()(\d{1,3})(\))(\s*)/.exec(trimmedLeft))) {
    const nextNum = Number(match[2]) + 1
    if (nextNum <= 999) {
      return {
        matched: match[0],
        nextPrefix: `${match[1]}${nextNum}${match[3]}${match[4] || ' '}`,
        isEmptyItem: trimmedLeft.slice(match[0].length).trim() === '',
      }
    }
  }
  if ((match = /^(\d{1,3})([.、．\)）])(\s*)/.exec(trimmedLeft))) {
    const nextNum = Number(match[1]) + 1
    if (nextNum <= 999) {
      const gap = match[3] || (match[2] === '.' ? ' ' : '')
      return {
        matched: match[0],
        nextPrefix: `${nextNum}${match[2]}${gap}`,
        isEmptyItem: trimmedLeft.slice(match[0].length).trim() === '',
      }
    }
  }
  if ((match = /^([①-⑲])(\s*)/.exec(trimmedLeft))) {
    const nextChar = String.fromCodePoint(match[1].codePointAt(0)! + 1)
    return {
      matched: match[0],
      nextPrefix: `${nextChar}${match[2] || ' '}`,
      isEmptyItem: trimmedLeft.slice(match[0].length).trim() === '',
    }
  }
  if ((match = /^([A-F])([.、．\)）])(\s*)/.exec(trimmedLeft))) {
    const nextLetter = String.fromCharCode(match[1].charCodeAt(0) + 1)
    return {
      matched: match[0],
      nextPrefix: `${nextLetter}${match[2]}${match[3] || ' '}`,
      isEmptyItem: trimmedLeft.slice(match[0].length).trim() === '',
    }
  }
  return null
}

function stripLeadingManualSpaces(nodes: SmartNode[]): number {
  let removed = 0
  for (const node of nodes) {
    if (node.kind === 'text') {
      const next = node.text.replace(/^[\u0020\u00a0\u3000\t]+/, '')
      if (next !== node.text) {
        removed++
        node.text = next
      }
      if (node.text.length > 0) break
    } else if (isProtectedInline(node)) {
      break
    } else if (node.tag === 'br') {
      break
    } else {
      removed += stripLeadingManualSpaces(node.children)
      if (nodePlainText(node).replace(/^[\u0020\u00a0\u3000\t]+/, '').length > 0) break
    }
  }
  return removed
}

function trimTrailingSpaces(nodes: SmartNode[]) {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i]
    if (node.kind === 'text') {
      node.text = node.text.replace(/[\u0020\u00a0\u3000\t]+$/, '')
      if (node.text.length > 0) break
    } else if (isProtectedInline(node)) {
      break
    } else {
      trimTrailingSpaces(node.children)
      if (nodePlainText(node).trim().length > 0) break
    }
  }
}

function firstSignificantInline(nodes: SmartNode[]): SmartNode | null {
  for (const node of nodes) {
    if (node.kind === 'text') {
      if (node.text.replace(/[\s\u00a0\u3000\t]/g, '') !== '') return node
    } else if (node.tag !== 'br') {
      if (isProtectedInline(node)) return node
      const nested = firstSignificantInline(node.children)
      if (nested) return nested
    }
  }
  return null
}

function blockFontSize(block: SmartNode, fallback: number): number {
  if (block.kind === 'element' && block.style['font-size']) {
    const parsed = Number.parseFloat(pointLength(block.style['font-size'], 6, 36))
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

function applyAutoIndentToNodes(nodes: SmartNode[], options: SmartOptions): SmartNode[] {
  const defaultSize = options.fontSize ?? 13
  const maxWidthPt = ((options.availableWidthMm ?? 180) - 6) * (72 / 25.4)

  return nodes.map(node => {
    if (node.kind !== 'element' || !EDITABLE_BLOCK_TAGS.has(node.tag)) return node
    const cloned: SmartNode = { ...node, style: { ...node.style }, children: structuredClone(node.children) }
    if (hasOnlyWhitespaceAndBr(cloned.children)) return cloned

    stripLeadingManualSpaces(cloned.children)
    const align = (cloned.style['text-align'] || 'left').toLowerCase()
    if (align === 'center' || align === 'right') {
      delete cloned.style['text-indent']
      delete cloned.style['margin-left']
      return cloned
    }

    const size = blockFontSize(cloned, defaultSize)
    const firstNode = firstSignificantInline(cloned.children)
    const startsEnclosed = !!(firstNode && firstNode.kind === 'element' && 'data-enclosed-text' in firstNode.attrs)
    const plain = nodesPlainText(cloned.children)
    const detected = detectParagraphPrefix(plain, startsEnclosed)

    if (detected) {
      const hangPt = Math.min(
        Math.max(12, maxWidthPt - 40),
        estimatePrefixWidthPt(detected.prefix, size),
      )
      cloned.style['margin-left'] = `${hangPt}pt`
      cloned.style['text-indent'] = `-${hangPt}pt`
    } else {
      const firstPt = Math.min(Math.max(12, maxWidthPt - 40), Math.round(size * 2 * 10) / 10)
      cloned.style['margin-left'] = '0pt'
      cloned.style['text-indent'] = `${firstPt}pt`
    }
    return cloned
  })
}

const CHEM_TOKEN_RE = /\b(H2SO4|HNO3|H3PO4|H2CO3|Na2CO3|NaHCO3|CaCO3|CuSO4|Fe2O3|Fe3O4|Al2O3|KMnO4|KClO3|MnO2|C2H5OH|C2H4|C2H2|Ca\(OH\)2|Mg\(OH\)2|Cu\(OH\)2|Fe\(OH\)3|Ba\(NO3\)2|H2O|CO2|SO2|NO2|NO3|SO4|CO3|NH3|NH4|CH4|O2|N2|H2|Cl2|Br2|I2|O3)\b/g
const UNIT_POWER_RE = /(?<=[\d\s\u4e00-\u9fa5）)])(km|dm|cm|mm|m)([23])(?![\dA-Za-z])/g
const EXPLICIT_SUP_RE = /([A-Za-z0-9\)\]])\^([+-]?\d+[+-]?|[a-zA-Z])/g
const EXPLICIT_SUB_RE = /([A-Za-z0-9\)])_(\d+|[a-zA-Z])/g

function transformTextInNodes(
  nodes: SmartNode[],
  fn: (text: string, ctx: { underlined: boolean; inSupSub: boolean }) => SmartNode[],
  ctx = { underlined: false, inSupSub: false },
): SmartNode[] {
  const out: SmartNode[] = []
  for (const node of nodes) {
    if (node.kind === 'text') {
      out.push(...fn(node.text, ctx))
      continue
    }
    if (isProtectedInline(node)) {
      out.push(node)
      continue
    }
    const underlined = ctx.underlined || node.tag === 'u' || /underline/i.test(node.style['text-decoration'] || '')
    const inSupSub = ctx.inSupSub || node.tag === 'sup' || node.tag === 'sub'
    out.push({
      ...node,
      children: transformTextInNodes(node.children, fn, { underlined, inSupSub }),
    })
  }
  return out
}

function replaceTextWithMatches(text: string, regex: RegExp, build: (m: RegExpExecArray) => SmartNode[]): SmartNode[] {
  const re = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : regex.flags + 'g')
  const result: SmartNode[] = []
  let lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIndex) result.push({ kind: 'text', text: text.slice(lastIndex, match.index) })
    result.push(...build(match))
    lastIndex = match.index + match[0].length
  }
  if (lastIndex < text.length) result.push({ kind: 'text', text: text.slice(lastIndex) })
  return result.length ? result : [{ kind: 'text', text }]
}

function recognizeBlanksInNodes(nodes: SmartNode[], maxLineMm = 120): SmartNode[] {
  return nodes.map(node => {
    if (node.kind !== 'element') return node
    if (node.tag === 'table') return node
    let nextChildren = transformTextInNodes(node.children, (text, ctx) => {
      if (ctx.inSupSub) return [{ kind: 'text', text }]
      if (ctx.underlined && /[ \t\u00a0]{2,}/.test(text)) {
        return replaceTextWithMatches(text, /(_(?:[ \t\u00a0]*_)+|[ \t\u00a0]{2,})/g, m => {
          const mm = Math.max(8, Math.min(maxLineMm, m[0].length * (m[0].includes('_') ? 1.42 : 0.71)))
          return [makeAnswerLine(mm)]
        })
      }
      // 1. Underscores (e.g., ____ or _ _ _)
      let parts = replaceTextWithMatches(text, /(_(?:[ \t\u00a0]*_)+)/g, m => {
        const mm = Math.max(10, Math.min(maxLineMm, m[0].length * 1.42))
        return [makeAnswerLine(mm)]
      })
      // 2. Spaced brackets like （    ） or (    )
      const expanded: SmartNode[] = []
      for (const part of parts) {
        if (part.kind !== 'text') {
          expanded.push(part)
          continue
        }
        expanded.push(
          ...replaceTextWithMatches(part.text, /([（(\[【])([\u0020\u00a0\u3000\t]{2,})([）)\]】])/g, m => {
            const spaces = m[2].replace(/\u3000/g, '  ').length
            const mm = Math.max(8, Math.min(80, spaces * 0.9))
            return [{ kind: 'text', text: m[1] }, makeAnswerLine(mm), { kind: 'text', text: m[3] }]
          }),
        )
      }
      return expanded
    })

    // 3. Trailing colon + 3+ spaces at end of block -> fill to end line
    if (EDITABLE_BLOCK_TAGS.has(node.tag) && nextChildren.length) {
      const last = nextChildren[nextChildren.length - 1]
      if (last.kind === 'text') {
        const trailingMatch = /^(.*[：:])[\u0020\u00a0\u3000\t]{3,}$/.exec(last.text)
        if (trailingMatch) {
          nextChildren = [...nextChildren.slice(0, -1), { kind: 'text', text: trailingMatch[1] }, makeAnswerLine('end')]
        }
      }
    }

    // 4. Unwrap redundant <u> that only contains answer-line spans
    nextChildren = unwrapUnderlineAroundAnswerLines(nextChildren)
    return { ...node, children: nextChildren }
  })
}

function unwrapUnderlineAroundAnswerLines(nodes: SmartNode[]): SmartNode[] {
  const out: SmartNode[] = []
  for (const node of nodes) {
    if (node.kind === 'element' && !isProtectedInline(node)) {
      const children = unwrapUnderlineAroundAnswerLines(node.children)
      const isUnderlineOnly =
        node.tag === 'u' &&
        children.length > 0 &&
        children.every(c => (c.kind === 'element' && 'data-answer-line' in c.attrs) || (c.kind === 'text' && !c.text.trim()))
      if (isUnderlineOnly) {
        out.push(...children.filter(c => c.kind === 'element'))
        continue
      }
      out.push({ ...node, children })
    } else {
      out.push(node)
    }
  }
  return out
}

function recognizeFormulasInNodes(nodes: SmartNode[]): SmartNode[] {
  return transformTextInNodes(nodes, (text, ctx) => {
    if (ctx.inSupSub) return [{ kind: 'text', text }]
    let parts: SmartNode[] = replaceTextWithMatches(text, EXPLICIT_SUP_RE, m => [
      { kind: 'text', text: m[1] },
      { kind: 'element', tag: 'sup', attrs: {}, style: {}, children: [{ kind: 'text', text: m[2] }] },
    ])
    const subPass: SmartNode[] = []
    for (const p of parts) {
      if (p.kind !== 'text') { subPass.push(p); continue }
      subPass.push(...replaceTextWithMatches(p.text, EXPLICIT_SUB_RE, m => [
        { kind: 'text', text: m[1] },
        { kind: 'element', tag: 'sub', attrs: {}, style: {}, children: [{ kind: 'text', text: m[2] }] },
      ]))
    }
    const unitPass: SmartNode[] = []
    for (const p of subPass) {
      if (p.kind !== 'text') { unitPass.push(p); continue }
      unitPass.push(...replaceTextWithMatches(p.text, UNIT_POWER_RE, m => [
        { kind: 'text', text: m[1] },
        { kind: 'element', tag: 'sup', attrs: {}, style: {}, children: [{ kind: 'text', text: m[2] }] },
      ]))
    }
    const chemPass: SmartNode[] = []
    for (const p of unitPass) {
      if (p.kind !== 'text') { chemPass.push(p); continue }
      chemPass.push(...replaceTextWithMatches(p.text, CHEM_TOKEN_RE, m => {
        const token = m[0]
        const out: SmartNode[] = []
        let buf = ''
        for (const ch of token) {
          if (/\d/.test(ch)) {
            if (buf) { out.push({ kind: 'text', text: buf }); buf = '' }
            out.push({ kind: 'element', tag: 'sub', attrs: {}, style: {}, children: [{ kind: 'text', text: ch }] })
          } else {
            buf += ch
          }
        }
        if (buf) out.push({ kind: 'text', text: buf })
        return out
      }))
    }
    return chemPass
  })
}

function isPipeDividerLine(text: string): boolean {
  const trimmed = text.trim()
  return /^\|?[\s:|-]+\|[\s:|-]+\|?$/.test(trimmed) && trimmed.includes('-')
}

function splitPipeCells(text: string): string[] | null {
  const trimmed = text.trim()
  if (!trimmed.includes('|')) return null
  const stripped = trimmed.replace(/^\|/, '').replace(/\|$/, '')
  const cells = stripped.split('|').map(c => c.trim())
  return cells.length >= 2 ? cells : null
}

function recognizeTablesInNodes(nodes: SmartNode[]): SmartNode[] {
  const result: SmartNode[] = []
  let i = 0
  while (i < nodes.length) {
    const node = nodes[i]
    if (node.kind !== 'element' || !EDITABLE_BLOCK_TAGS.has(node.tag)) {
      result.push(node)
      i++
      continue
    }
    const text = nodesPlainText(node.children)

    // Case A: Tab-separated rows (2+ consecutive blocks with same column count >= 2)
    if (text.includes('\t')) {
      const run: string[][] = []
      let j = i
      while (j < nodes.length) {
        const item = nodes[j]
        if (item.kind !== 'element' || !EDITABLE_BLOCK_TAGS.has(item.tag)) break
        const rowText = nodesPlainText(item.children)
        if (!rowText.includes('\t')) break
        const cols = rowText.split('\t').map(c => c.trim())
        if (cols.length < 2 || cols.length > 12) break
        if (run.length && cols.length !== run[0].length) break
        run.push(cols)
        j++
      }
      if (run.length >= 2) {
        result.push(buildTableNode(run, false))
        i = j
        continue
      }
    }

    // Case B: Markdown pipe rows
    const firstCells = splitPipeCells(text)
    if (firstCells && firstCells.length <= 12) {
      const run: { cells: string[]; divider: boolean }[] = []
      let j = i
      while (j < nodes.length) {
        const item = nodes[j]
        if (item.kind !== 'element' || !EDITABLE_BLOCK_TAGS.has(item.tag)) break
        const rowText = nodesPlainText(item.children)
        const cells = splitPipeCells(rowText)
        if (!cells || cells.length !== firstCells.length) break
        run.push({ cells, divider: isPipeDividerLine(rowText) })
        j++
      }
      const dataRows = run.filter(r => !r.divider)
      if (dataRows.length >= 2) {
        const hasHeader = run.length >= 2 && run[1].divider
        result.push(buildTableNode(dataRows.map(r => r.cells), hasHeader))
        i = j
        continue
      }
    }

    result.push(node)
    i++
  }
  return result
}

function buildTableNode(rows: string[][], firstRowIsHeader: boolean): SmartNode {
  const trs: SmartNode[] = rows.map((cells, rowIdx) => ({
    kind: 'element',
    tag: 'tr',
    attrs: {},
    style: {},
    children: cells.map(cellText => ({
      kind: 'element',
      tag: firstRowIsHeader && rowIdx === 0 ? 'th' : 'td',
      attrs: {},
      style: {},
      children: cellText ? [{ kind: 'text', text: cellText }] : [{ kind: 'element', tag: 'br', attrs: {}, style: {}, children: [] }],
    })),
  }))
  return {
    kind: 'element',
    tag: 'table',
    attrs: {},
    style: {},
    children: [{ kind: 'element', tag: 'tbody', attrs: {}, style: {}, children: trs }],
  }
}

const INLINE_SUBQUESTION_SPLIT_RE = /([。；？！：，.!?;:,\u0020\u00a0\u3000]|^[^A-Za-z0-9])(\s*)((?:（\d{1,2}）|\(\d{1,2}\)|[①-⑳]))(?=\s*[^\s）\)\d])/g

function findInlineSplitOffsets(text: string): number[] {
  const offsets: number[] = []
  const re = new RegExp(INLINE_SUBQUESTION_SPLIT_RE.source, 'g')
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    const markerStart = match.index + match[1].length + match[2].length
    if (markerStart <= 0) continue
    // Avoid splitting math function calls like f(1) or sin(2).
    const prevChar = text[markerStart - 1]
    if (/[A-Za-z0-9]/.test(prevChar) && match[3].startsWith('(')) continue
    offsets.push(markerStart)
  }
  return offsets
}

function splitBlockAtText(block: SmartNode): SmartNode[] {
  if (block.kind !== 'element' || !EDITABLE_BLOCK_TAGS.has(block.tag)) return [block]
  const fullText = nodesPlainText(block.children)
  if (!fullText.trim()) return [block]
  // Check if there is at least one mid-paragraph marker
  let hasMidMarker = false
  let prefixSkipped = false
  const paragraphs: SmartNode[][] = [[]]

  function walk(nodes: SmartNode[], wrappers: { tag: string; attrs: Record<string, string>; style: Record<string, string> }[]) {
    for (const node of nodes) {
      if (node.kind === 'text') {
        const text = node.text
        const splits = findInlineSplitOffsets(text)
        let cursor = 0
        for (const offset of splits) {
          const before = text.slice(cursor, offset)
          const totalSoFar = nodesPlainText(paragraphs[paragraphs.length - 1]) + before
          if (totalSoFar.trim().length > 0) {
            if (before) pushWrapped(paragraphs[paragraphs.length - 1], { kind: 'text', text: before }, wrappers)
            paragraphs.push([])
            hasMidMarker = true
            cursor = offset
          }
          prefixSkipped = true
        }
        const rest = text.slice(cursor)
        if (rest) pushWrapped(paragraphs[paragraphs.length - 1], { kind: 'text', text: rest }, wrappers)
      } else if (isProtectedInline(node) || node.tag === 'br') {
        pushWrapped(paragraphs[paragraphs.length - 1], node, wrappers)
      } else {
        walk(node.children, [...wrappers, { tag: node.tag, attrs: node.attrs, style: node.style }])
      }
    }
  }

  function pushWrapped(target: SmartNode[], leaf: SmartNode, wrappers: { tag: string; attrs: Record<string, string>; style: Record<string, string> }[]) {
    let wrapped: SmartNode = leaf
    for (let i = wrappers.length - 1; i >= 0; i--) {
      const w = wrappers[i]
      wrapped = { kind: 'element', tag: w.tag, attrs: { ...w.attrs }, style: { ...w.style }, children: [wrapped] }
    }
    target.push(wrapped)
  }

  walk(block.children, [])
  void prefixSkipped
  if (!hasMidMarker || paragraphs.length < 2) return [block]
  return paragraphs
    .map(children => {
      stripLeadingManualSpaces(children)
      return makeParagraph(children, block.style, block.attrs)
    })
    .filter(p => !hasOnlyWhitespaceAndBr((p as Extract<SmartNode, { kind: 'element' }>).children))
}

function splitInlineSubQuestionsInNodes(nodes: SmartNode[]): SmartNode[] {
  const out: SmartNode[] = []
  for (const node of nodes) {
    if (node.kind === 'element' && EDITABLE_BLOCK_TAGS.has(node.tag)) {
      out.push(...splitBlockAtText(node))
    } else {
      out.push(node)
    }
  }
  return out
}

export function analyzeRichContent(html: string, options: { fontSize?: number } = {}): SmartAnalysis {
  const nodes = normalizeToTopBlocks(parseHtmlNodes(html))
  const fullPlain = nodesPlainText(nodes)

  let blanks = 0
  let inlineSubQuestions = 0
  let manualSpaceIndents = 0
  let indentableBlocks = 0
  let formulas = 0

  for (const node of nodes) {
    if (node.kind !== 'element' || !EDITABLE_BLOCK_TAGS.has(node.tag)) continue
    const text = nodesPlainText(node.children)
    if (!text.trim()) continue
    if (/^[\u0020\u00a0\u3000\t]{2,}/.test(text)) manualSpaceIndents++
    const splitResult = splitBlockAtText(node)
    if (splitResult.length > 1) inlineSubQuestions += splitResult.length - 1
    const size = blockFontSize(node, options.fontSize ?? 13)
    const firstNode = firstSignificantInline(node.children)
    const startsEnclosed = !!(firstNode && firstNode.kind === 'element' && 'data-enclosed-text' in firstNode.attrs)
    const detected = detectParagraphPrefix(text, startsEnclosed)
    const align = (node.style['text-align'] || 'left').toLowerCase()
    if (align !== 'center' && align !== 'right') {
      if (detected && !node.style['margin-left'] && !node.style['text-indent']) indentableBlocks++
      else if (!detected && !node.style['text-indent']) indentableBlocks++
      else if (detected && size > 0 && (parseFloat(node.style['margin-left'] || '0') === 0 || parseFloat(node.style['text-indent'] || '0') >= 0)) indentableBlocks++
    }
  }

  // Count blanks / formulas only in non-protected text
  transformTextInNodes(nodes, (text, ctx) => {
    if (ctx.inSupSub) return [{ kind: 'text', text }]
    if (ctx.underlined) {
      blanks += (text.match(/(_(?:[ \t\u00a0]*_)+|[ \t\u00a0]{2,})/g) || []).length
    } else {
      blanks += (text.match(/(_(?:[ \t\u00a0]*_)+)/g) || []).length
      blanks += (text.match(/[（(\[【][\u0020\u00a0\u3000\t]{2,}[）)\]】]/g) || []).length
      if (/[：:][\u0020\u00a0\u3000\t]{3,}$/.test(text)) blanks++
    }
    formulas += (text.match(EXPLICIT_SUP_RE) || []).length
    formulas += (text.match(EXPLICIT_SUB_RE) || []).length
    formulas += (text.match(UNIT_POWER_RE) || []).length
    formulas += (text.match(CHEM_TOKEN_RE) || []).length
    return [{ kind: 'text', text }]
  })

  // Count tables
  const afterTables = recognizeTablesInNodes(nodes)
  const beforeTableCount = nodes.filter(n => n.kind === 'element' && n.tag === 'table').length
  const afterTableCount = afterTables.filter(n => n.kind === 'element' && n.tag === 'table').length
  const tabOrPipeTables = Math.max(0, afterTableCount - beforeTableCount)

  const lineHint = /(?:作答区|答题区|横线|留空?|空)\s*[（(【\[]?\s*(\d{1,2})\s*行\s*[）)】\]]?|[（(【\[]\s*留\s*(\d{1,2})\s*行\s*[）)】\]]/.exec(fullPlain)
  const parsedLines = lineHint ? Number(lineHint[1] || lineHint[2]) : null
  const suggestedLines = parsedLines && parsedLines >= 1 && parsedLines <= 100 ? parsedLines : null

  const pointsHint = /[（(【\[]\s*(?:本题)?共?\s*(\d+(?:\.\d+)?)\s*分(?:\s*[，,、；;）)】\]])/.exec(fullPlain)
  const parsedPoints = pointsHint ? Number(pointsHint[1]) : null
  const suggestedPoints = parsedPoints && parsedPoints > 0 && parsedPoints <= 300 ? parsedPoints : null

  return {
    blanks,
    inlineSubQuestions,
    tabOrPipeTables,
    formulas,
    manualSpaceIndents,
    indentableBlocks,
    suggestedLines,
    suggestedPoints,
  }
}

function sanitizeStylesInNodes(nodes: SmartNode[], defaultFontSize: number): SmartNode[] {
  return nodes.map(node => {
    if (node.kind !== 'element') return node
    const nextStyle: Record<string, string> = {}
    if (node.style['font-family']) {
      const f = paperFont(node.style['font-family'])
      if (f) nextStyle['font-family'] = f
    }
    const size = node.style['font-size'] ? pointLength(node.style['font-size'], 6, 36) : ''
    if (size) nextStyle['font-size'] = size
    const effectiveSize = size ? parseFloat(size) : defaultFontSize
    if (node.style.color) {
      const c = hexColor(node.style.color)
      if (c) nextStyle.color = c
    }
    if (node.style['background-color']) {
      const bg = hexColor(node.style['background-color'])
      if (bg) nextStyle['background-color'] = bg
    }
    if (node.style['font-weight'] && /^(bold|[6-9]00)$/i.test(node.style['font-weight'])) nextStyle['font-weight'] = 'bold'
    if (node.style['font-style'] === 'italic') nextStyle['font-style'] = 'italic'
    if (node.style['text-decoration']) {
      const dec = node.style['text-decoration']
      const kept = [/underline/i.test(dec) ? 'underline' : '', /line-through/i.test(dec) ? 'line-through' : ''].filter(Boolean).join(' ')
      if (kept) nextStyle['text-decoration'] = kept
    }
    if (node.style['vertical-align'] === 'super' || node.style['vertical-align'] === 'sub') {
      nextStyle['vertical-align'] = node.style['vertical-align']
    }
    if (BLOCK_TAGS.has(node.tag)) {
      if (['left', 'center', 'right', 'justify'].includes((node.style['text-align'] || '').toLowerCase())) {
        nextStyle['text-align'] = node.style['text-align'].toLowerCase()
      }
      for (const prop of ['margin-left', 'margin-right'] as const) {
        const len = node.style[prop] ? pointLength(node.style[prop], 0, 144) : ''
        if (len) nextStyle[prop] = len
      }
      if (node.style['text-indent']) {
        const len = pointLength(node.style['text-indent'], -72, 144)
        if (len) nextStyle['text-indent'] = len
      }
      for (const prop of ['margin-top', 'margin-bottom'] as const) {
        const len = node.style[prop] ? pointLength(node.style[prop], 0, 72) : ''
        if (len) nextStyle[prop] = len
      }
      const leading = node.attrs['data-line-leading']
        ? lineHeightPoints(node.attrs['data-line-leading'], effectiveSize, 6, 72)
        : node.style['line-height']
          ? lineHeightPoints(node.style['line-height'], effectiveSize, 6, 72)
          : ''
      if (leading) {
        node.attrs['data-line-leading'] = String(parseFloat(leading))
        nextStyle['line-height'] = leading
      }
    }
    return { ...node, style: nextStyle, children: sanitizeStylesInNodes(node.children, effectiveSize) }
  })
}

export function applyAutoIndent(html: string, options: SmartOptions = {}): string {
  const nodes = sanitizeStylesInNodes(normalizeToTopBlocks(parseHtmlNodes(html)), options.fontSize ?? 13)
  return serializeNodes(applyAutoIndentToNodes(nodes, options))
}

export function applySmartRecognition(html: string, options: SmartOptions = {}): string {
  const maxLineMm = Math.max(20, (options.availableWidthMm ?? 180) - 10)
  let nodes = sanitizeStylesInNodes(normalizeToTopBlocks(parseHtmlNodes(html)), options.fontSize ?? 13)
  if (options.recognizeTables !== false) nodes = recognizeTablesInNodes(nodes)
  if (options.splitSubQuestions !== false) nodes = splitInlineSubQuestionsInNodes(nodes)
  if (options.recognizeBlanks !== false) nodes = recognizeBlanksInNodes(nodes, maxLineMm)
  if (options.recognizeFormulas !== false) nodes = recognizeFormulasInNodes(nodes)
  if (options.autoIndent) nodes = applyAutoIndentToNodes(nodes, options)
  return serializeNodes(nodes)
}

function isAnswerLineNode(node: SmartNode): boolean {
  return node.kind === 'element' && 'data-answer-line' in node.attrs
}

function answerLineWidthMm(node: SmartNode): number {
  if (node.kind !== 'element') return 0
  const raw = node.attrs['data-answer-line'] || ''
  if (raw === 'end') return 26
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 26
}

function glueTrailingSpaceBeforeBlank(nodes: SmartNode[]) {
  for (let i = 0; i < nodes.length - 1; i++) {
    const curr = nodes[i]
    const next = nodes[i + 1]
    if (curr.kind === 'text' && isAnswerLineNode(next)) {
      curr.text = curr.text.replace(/[ ]+$/g, '\u00a0')
    }
  }
}

function reflowOverflowingBlankParagraphs(nodes: SmartNode[], options: SmartOptions): SmartNode[] {
  const ptToMm = 25.4 / 72
  const defaultSize = options.fontSize ?? 13
  const availWidthMm = options.availableWidthMm ?? 180
  const output: SmartNode[] = []

  for (const node of nodes) {
    if (node.kind !== 'element' || !EDITABLE_BLOCK_TAGS.has(node.tag)) {
      output.push(node)
      continue
    }
    const lineCount = node.children.filter(isAnswerLineNode).length
    if (lineCount < 2) {
      output.push(node)
      continue
    }

    const clonedChildren = structuredClone(node.children)
    glueTrailingSpaceBeforeBlank(clonedChildren)

    const fontSize = blockFontSize(node, defaultSize)
    const marginLeftPt = Number.parseFloat(node.style['margin-left'] || '0') || 0
    const usableMm = Math.max(40, availWidthMm - 6 - marginLeftPt * ptToMm)

    // Split paragraph children into atomic chunks where each chunk ends right after an answer-line span
    const chunks: SmartNode[][] = []
    let buf: SmartNode[] = []
    for (const child of clonedChildren) {
      if (child.kind === 'text' && buf.length > 0 && isAnswerLineNode(buf[buf.length - 1])) {
        // Carry over trailing suffix before whitespace separator, push next label into next chunk
        const sepMatch = /^([^\s\u00a0]*)([\u0020\u3000]+)([\s\S]*)$/.exec(child.text)
        if (sepMatch) {
          if (sepMatch[1]) buf.push({ kind: 'text', text: sepMatch[1] })
          chunks.push(buf)
          buf = sepMatch[3] ? [{ kind: 'text', text: sepMatch[3] }] : []
          continue
        }
      }
      buf.push(child)
      if (isAnswerLineNode(child)) {
        // Look ahead handled by next iteration; keep in buf until next text split or another line
      }
    }
    if (buf.length) {
      if (chunks.length && !buf.some(isAnswerLineNode)) {
        chunks[chunks.length - 1].push(...buf)
      } else {
        chunks.push(buf)
      }
    }

    if (chunks.length < 2) {
      output.push({ ...node, children: clonedChildren })
      continue
    }

    const chunkWidthsMm = chunks.map(chunk => {
      const text = chunk.map(c => (c.kind === 'element' && isAnswerLineNode(c) ? '' : nodePlainText(c))).join('')
      const linesMm = chunk.reduce((s, c) => s + answerLineWidthMm(c), 0)
      return estimatePrefixWidthPt(text, fontSize) * ptToMm + linesMm
    })

    const totalWidthMm = chunkWidthsMm.reduce((s, w) => s + w, 0) + (chunks.length - 1) * 3.5
    if (totalWidthMm <= usableMm) {
      output.push({ ...node, children: clonedChildren })
      continue
    }

    // Greedy pack into lines fitting usableMm
    const packedRows: SmartNode[][] = []
    let rowChunks: SmartNode[][] = []
    let rowWidthMm = 0
    chunks.forEach((chunk, idx) => {
      const w = chunkWidthsMm[idx]
      const gapMm = rowChunks.length ? 3.5 : 0
      if (rowChunks.length > 0 && rowWidthMm + gapMm + w > usableMm) {
        packedRows.push(rowChunks.flatMap((ch, ci) => (ci > 0 ? [{ kind: 'text' as const, text: '  ' }, ...ch] : ch)))
        rowChunks = [chunk]
        rowWidthMm = w
      } else {
        rowChunks.push(chunk)
        rowWidthMm += gapMm + w
      }
    })
    if (rowChunks.length) {
      packedRows.push(rowChunks.flatMap((ch, ci) => (ci > 0 ? [{ kind: 'text' as const, text: '  ' }, ...ch] : ch)))
    }

    packedRows.forEach((rowChildren, rIdx) => {
      const rowStyle = { ...node.style }
      if (rIdx > 0 && rowStyle['text-indent']) delete rowStyle['text-indent']
      if (rIdx < packedRows.length - 1) rowStyle['margin-bottom'] = '4pt'
      output.push({
        kind: 'element',
        tag: node.tag,
        attrs: { ...node.attrs },
        style: rowStyle,
        children: rowChildren,
      })
    })
  }

  return output
}

export function applyAutoFormat(html: string, options: SmartOptions = {}): string {
  const maxLineMm = Math.max(20, (options.availableWidthMm ?? 180) - 10)
  let nodes = sanitizeStylesInNodes(normalizeToTopBlocks(parseHtmlNodes(html)), options.fontSize ?? 13)

  // Collapse consecutive empty paragraphs first (preserve trailing spaces until blank recognition finishes)
  const compact: SmartNode[] = []
  for (const node of nodes) {
    if (node.kind === 'element' && EDITABLE_BLOCK_TAGS.has(node.tag)) {
      if (hasOnlyWhitespaceAndBr(node.children)) continue
    }
    compact.push(node)
  }
  nodes = compact

  if (options.recognizeTables !== false) nodes = recognizeTablesInNodes(nodes)
  if (options.splitSubQuestions !== false) nodes = splitInlineSubQuestionsInNodes(nodes)
  if (options.recognizeBlanks !== false) nodes = recognizeBlanksInNodes(nodes, maxLineMm)
  for (const node of nodes) {
    if (node.kind === 'element' && EDITABLE_BLOCK_TAGS.has(node.tag)) trimTrailingSpaces(node.children)
  }
  if (options.recognizeFormulas !== false) nodes = recognizeFormulasInNodes(nodes)
  if (options.autoIndent !== false) nodes = applyAutoIndentToNodes(nodes, options)
  nodes = reflowOverflowingBlankParagraphs(nodes, options)

  // Normalize paragraph spacing cleanly (3pt between paragraphs, 0pt on final paragraph)
  nodes = nodes.map((node, index) => {
    if (node.kind !== 'element' || !EDITABLE_BLOCK_TAGS.has(node.tag)) return node
    const style = { ...node.style }
    style['margin-top'] = '0pt'
    style['margin-bottom'] = index === nodes.length - 1 ? '0pt' : '3pt'
    // Ensure margin-left + text-indent >= 0 for backend validation
    const left = parseFloat(style['margin-left'] || '0') || 0
    const first = parseFloat(style['text-indent'] || '0') || 0
    if (left + first < 0) style['margin-left'] = `${Math.min(144, -first)}pt`
    return { ...node, style }
  })

  return serializeNodes(nodes)
}
