import type { PaperFontFamily, Template, TemplateTypography } from './api'
import { cssFontStack, paperFont } from './richTextFormat'

export const DEFAULT_SUBJECTIVE_INSET_X = 3.5

export type ResolvedTypography = Required<TemplateTypography> & {
  leading: number
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n))
}

function normalizeFont(value: unknown, fallback: PaperFontFamily): PaperFontFamily {
  const mapped = paperFont(String(value || ''))
  if (mapped === 'Times New Roman' || mapped === 'OMP Serif' || mapped === 'OMP Sans') return mapped
  return fallback
}

function normalizeNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return clamp(value, min, max)
  return fallback
}

export function resolveTypography(template: Pick<Template, 'font_size' | 'leading' | 'typography'>): ResolvedTypography {
  const raw = template.typography || {}
  const baseSize = normalizeNumber(raw.subjective_size, typeof template.font_size === 'number' && Number.isFinite(template.font_size) ? template.font_size : 8, 6, 36)
  const leading = normalizeNumber(template.leading, Math.max(baseSize, 18), baseSize, 72)
  const objNumFont = normalizeFont(raw.objective_number_font, 'Times New Roman')
  const objNumSize = normalizeNumber(raw.objective_number_size, 8, 6, 14)
  return {
    title_font: normalizeFont(raw.title_font, 'OMP Sans'),
    title_size: normalizeNumber(raw.title_size, 16, 10, 28),
    subtitle_font: normalizeFont(raw.subtitle_font, 'OMP Sans'),
    subtitle_size: normalizeNumber(raw.subtitle_size, 10, 7, 20),
    note_font: normalizeFont(raw.note_font, 'Times New Roman'),
    note_size: normalizeNumber(raw.note_size, raw.subjective_size === undefined && template.font_size === undefined ? 13 : baseSize, 6, 36),
    objective_number_font: objNumFont,
    objective_number_size: objNumSize,
    subjective_number_font: normalizeFont(raw.subjective_number_font, objNumFont),
    subjective_number_size: normalizeNumber(raw.subjective_number_size, objNumSize, 6, 14),
    subjective_font: normalizeFont(raw.subjective_font, 'Times New Roman'),
    subjective_size: baseSize,
    subjective_padding_x: normalizeNumber(raw.subjective_padding_x, DEFAULT_SUBJECTIVE_INSET_X, 1.5, 12),
    leading,
  }
}

export function defaultRecommendedTypography(noteSize = 13, subjectiveSize = 8): TemplateTypography {
  return {
    title_font: 'OMP Sans',
    title_size: 16,
    subtitle_font: 'OMP Sans',
    subtitle_size: 10,
    note_font: 'Times New Roman',
    note_size: noteSize,
    objective_number_font: 'Times New Roman',
    objective_number_size: 8,
    subjective_number_font: 'Times New Roman',
    subjective_number_size: 8,
    subjective_font: 'Times New Roman',
    subjective_size: subjectiveSize,
    subjective_padding_x: DEFAULT_SUBJECTIVE_INSET_X,
  }
}

export function typographyPatch(
  template: Pick<Template, 'font_size' | 'leading' | 'typography'>,
  patch: Partial<TemplateTypography> & { leading?: number },
): Partial<Template> {
  const current = resolveTypography(template)
  const { leading: nextLeadingRaw, ...typoPatch } = patch
  const merged: TemplateTypography = {
    ...(template.typography || {}),
    ...typoPatch,
  }
  const nextSubjSize = typeof merged.subjective_size === 'number' ? clamp(merged.subjective_size, 6, 36) : current.subjective_size
  const nextLeading =
    typeof nextLeadingRaw === 'number' && Number.isFinite(nextLeadingRaw)
      ? clamp(nextLeadingRaw, nextSubjSize, 72)
      : Math.max(nextSubjSize, current.leading)
  return {
    typography: merged,
    ...(typoPatch.subjective_size !== undefined ? { font_size: nextSubjSize } : {}),
    ...(nextLeadingRaw !== undefined || typoPatch.subjective_size !== undefined ? { leading: nextLeading } : {}),
  }
}

export function subjectiveRichTopPadMm(contentHtml: string | undefined, fontSize = 9, leading = 13): number {
  const html = String(contentHtml || '').trim()
  if (!html) return 0
  let firstLeading = leading
  const mAttr = /data-line-leading=["'](\d+(?:\.\d+)?)["']/i.exec(html)
  if (mAttr) {
    firstLeading = Math.max(fontSize, Number(mAttr[1]))
  } else {
    const mCss = /line-height\s*:\s*(\d+(?:\.\d+)?)\s*(pt|px)?/i.exec(html)
    if (mCss) {
      const val = Number(mCss[1]) * ((mCss[2] || '').toLowerCase() === 'px' ? 0.75 : 1)
      firstLeading = Math.max(fontSize, val)
    }
  }
  const hasBlank = html.includes('data-answer-line') || /_{2,}/.test(html)
  const padPt = Math.max(0, (firstLeading - fontSize) * 0.65)
  const padMm = (padPt * 25.4) / 72
  if (hasBlank) return Math.round(Math.max(2.8, Math.min(7.5, padMm)) * 1000) / 1000
  return Math.round(Math.max(0, Math.min(5.5, padMm)) * 1000) / 1000
}

export function fontStackForKind(template: Pick<Template, 'font_size' | 'leading' | 'typography'>, kind: 'note' | 'subjective'): string {
  const typo = resolveTypography(template)
  return cssFontStack(kind === 'note' ? typo.note_font : typo.subjective_font)
}
