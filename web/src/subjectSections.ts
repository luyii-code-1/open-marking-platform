import type { Question, SubjectSection, SubjectSectionKey, Template } from './api'
import { questionLabel } from './mergeQuestions'
import {
  compareQuestionNumbers,
  formatQuestionRanges,
  isValidQuestionNumber,
  normalizeQuestionNumber,
  parseFlexibleQuestionNumber,
  questionAllNumbers,
  questionNumberStr,
  type QuestionNumber,
} from './questionNumbers'

export const TECHNOLOGY_SUBJECTS = new Set(['技术', '信息技术', '通用技术'])

export const TECH_SECTIONS: readonly { key: SubjectSectionKey; label: string }[] = [
  { key: 'it', label: '信息技术' },
  { key: 'gt', label: '通用技术' },
]

export const TECH_SECTION_LABELS: Record<SubjectSectionKey, string> = {
  it: '信息技术',
  gt: '通用技术',
}

export function isTechnologySubject(name?: string | null): boolean {
  return Boolean(name && (TECHNOLOGY_SUBJECTS.has(name.trim()) || name.trim().includes('技术')))
}

export function normalizeSubjectSections(raw?: SubjectSection[] | null): SubjectSection[] | undefined {
  if (!Array.isArray(raw) || !raw.length) return undefined
  const byKey = new Map<SubjectSectionKey, Map<string, QuestionNumber>>()
  for (const entry of raw) {
    if (!entry || (entry.key !== 'it' && entry.key !== 'gt')) continue
    const bucket = byKey.get(entry.key) ?? new Map<string, QuestionNumber>()
    for (const num of Array.isArray(entry.question_numbers) ? entry.question_numbers : []) {
      const norm = normalizeQuestionNumber(num)
      if (norm !== null) bucket.set(questionNumberStr(norm), norm)
    }
    byKey.set(entry.key, bucket)
  }
  const out: SubjectSection[] = []
  for (const { key, label } of TECH_SECTIONS) {
    const bucket = byKey.get(key)
    if (!bucket || !bucket.size) continue
    out.push({
      key,
      label,
      question_numbers: [...bucket.values()].sort(compareQuestionNumbers),
    })
  }
  return out.length ? out : undefined
}

export function formatSectionNumbers(numbers: QuestionNumber[]): string {
  return formatQuestionRanges(numbers, '-')
}

export function parseSectionRangeInput(
  raw: string,
  templateQuestions: Question[],
): { numbers: QuestionNumber[]; invalidTokens: string[]; missingNumbers: string[] } {
  const existingMap = new Map<string, QuestionNumber>()
  for (const q of templateQuestions) {
    for (const num of questionAllNumbers(q)) {
      const norm = normalizeQuestionNumber(num)
      if (norm !== null) existingMap.set(questionNumberStr(norm), norm)
    }
  }
  const orderedExisting = [...existingMap.values()].sort(compareQuestionNumbers)

  const normalized = String(raw || '')
    .normalize('NFKC')
    .replace(/\s*([\(（])/g, '$1')
    .replace(/[，、；;]+/g, ',')
    .replace(/[–—~～]+/g, '-')
  const tokens = normalized
    .split(/[\s,]+/)
    .map(tok => tok.trim())
    .filter(Boolean)

  const picked = new Map<string, QuestionNumber>()
  const invalidTokens: string[] = []
  const missingNumbers: string[] = []

  for (const tok of tokens) {
    if (tok.includes('-')) {
      const bounds = tok.split('-')
      if (bounds.length !== 2) {
        invalidTokens.push(tok)
        continue
      }
      const start = parseFlexibleQuestionNumber(bounds[0])
      const end = parseFlexibleQuestionNumber(bounds[1])
      if (start === null || end === null || compareQuestionNumbers(start, end) > 0) {
        invalidTokens.push(tok)
        continue
      }
      const inRange = orderedExisting.filter(
        num => compareQuestionNumbers(num, start) >= 0 && compareQuestionNumbers(num, end) <= 0,
      )
      if (!inRange.length) {
        missingNumbers.push(tok)
        continue
      }
      for (const num of inRange) {
        picked.set(questionNumberStr(num), num)
      }
    } else {
      const num = parseFlexibleQuestionNumber(tok)
      if (num === null) {
        invalidTokens.push(tok)
        continue
      }
      const key = questionNumberStr(num)
      const matched = existingMap.get(key)
      if (!matched) {
        missingNumbers.push(key)
        continue
      }
      picked.set(key, matched)
    }
  }

  // Expand atomic grouped questions so a group isn't half-selected via range input.
  for (const q of templateQuestions) {
    const nums = questionAllNumbers(q)
    if (nums.length <= 1) continue
    const keys = nums.map(n => questionNumberStr(normalizeQuestionNumber(n) ?? n))
    if (keys.some(k => picked.has(k))) {
      for (const k of keys) {
        const matched = existingMap.get(k)
        if (matched) picked.set(k, matched)
      }
    }
  }

  return {
    numbers: [...picked.values()].sort(compareQuestionNumbers),
    invalidTokens,
    missingNumbers,
  }
}

export type SectionAnalysisItem = {
  key: SubjectSectionKey
  label: string
  numbers: QuestionNumber[]
  numberKeys: Set<string>
  questions: Question[]
  questionCount: number
  points: number
}

export type SubjectSectionsAnalysis = {
  configured: boolean
  valid: boolean
  sections: Record<SubjectSectionKey, SectionAnalysisItem>
  unassignedQuestions: Question[]
  overlapNumbers: QuestionNumber[]
  unknownNumbers: Record<SubjectSectionKey, QuestionNumber[]>
  splitGroupLabels: string[]
  issues: string[]
}

export function analyzeSubjectSections(template: Pick<Template, 'questions' | 'subject_sections'>): SubjectSectionsAnalysis {
  const questions = [...(template.questions || [])].sort((a, b) => compareQuestionNumbers(a.number, b.number))
  const raw = template.subject_sections
  const normalized = normalizeSubjectSections(raw)
  const configured = Boolean(normalized && normalized.length > 0)

  const existingKeys = new Map<string, QuestionNumber>()
  for (const q of questions) {
    for (const num of questionAllNumbers(q)) {
      const norm = normalizeQuestionNumber(num)
      if (norm !== null) existingKeys.set(questionNumberStr(norm), norm)
    }
  }

  const byKey = new Map<SubjectSectionKey, QuestionNumber[]>()
  for (const entry of normalized || []) {
    byKey.set(entry.key, entry.question_numbers)
  }

  const sections = {} as Record<SubjectSectionKey, SectionAnalysisItem>
  const unknownNumbers: Record<SubjectSectionKey, QuestionNumber[]> = { it: [], gt: [] }

  for (const { key, label } of TECH_SECTIONS) {
    const numbers = byKey.get(key) || []
    const numberKeys = new Set(numbers.map(n => questionNumberStr(n)))
    const matched = questions.filter(q =>
      questionAllNumbers(q).some(n => numberKeys.has(questionNumberStr(normalizeQuestionNumber(n) ?? n))),
    )
    const pointsCents = matched.reduce((sum, q) => sum + Math.round(Number(q.points || 0) * 100), 0)
    unknownNumbers[key] = numbers.filter(n => !existingKeys.has(questionNumberStr(n)))
    sections[key] = {
      key,
      label,
      numbers,
      numberKeys,
      questions: matched,
      questionCount: matched.length,
      points: Math.round(pointsCents) / 100,
    }
  }

  const overlapNumbers = sections.it.numbers.filter(n => sections.gt.numberKeys.has(questionNumberStr(n)))
  const assignedAll = new Set([...sections.it.numberKeys, ...sections.gt.numberKeys])
  const unassignedQuestions = questions.filter(q =>
    questionAllNumbers(q).some(n => !assignedAll.has(questionNumberStr(normalizeQuestionNumber(n) ?? n))),
  )

  const splitGroupLabels: string[] = []
  const splitErrors: string[] = []
  for (const q of questions) {
    const nums = questionAllNumbers(q)
    if (nums.length <= 1) continue
    const keys = nums.map(n => questionNumberStr(normalizeQuestionNumber(n) ?? n))
    const inIt = keys.filter(k => sections.it.numberKeys.has(k))
    const inGt = keys.filter(k => sections.gt.numberKeys.has(k))
    if (inIt.length && inGt.length) {
      const lbl = questionLabel(q)
      splitGroupLabels.push(lbl)
      splitErrors.push(`第 ${lbl} 题组不能拆分到不同分科`)
    } else if ((inIt.length || inGt.length) && inIt.length + inGt.length !== keys.length) {
      const lbl = questionLabel(q)
      splitGroupLabels.push(lbl)
      splitErrors.push(`第 ${lbl} 题组需整组归入同一分科`)
    }
  }

  const issues: string[] = []
  if (configured) {
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (!entry || (entry.key !== 'it' && entry.key !== 'gt')) continue
        for (const item of Array.isArray(entry.question_numbers) ? entry.question_numbers : []) {
          if (!isValidQuestionNumber(item)) {
            issues.push(`「${TECH_SECTION_LABELS[entry.key]}」含无效题号：${String(item)}`)
          }
        }
      }
    }
    if (overlapNumbers.length) {
      issues.push(`信息技术和通用技术题号不能重复：${formatQuestionRanges(overlapNumbers)}`)
    }
    for (const { key, label } of TECH_SECTIONS) {
      if (unknownNumbers[key].length) {
        issues.push(`「${label}」包含题卡中不存在的题号：${formatQuestionRanges(unknownNumbers[key])}`)
      }
    }
    issues.push(...splitErrors)
    if (!sections.it.numbers.length || !sections.gt.numbers.length) {
      const missingSec = sections.it.numbers.length ? '通用技术' : '信息技术'
      issues.push(`已启用技术分科设定，请至少为「${missingSec}」分配 1 道题`)
    }
    if (unassignedQuestions.length) {
      const unassignedNums = unassignedQuestions.flatMap(questionAllNumbers)
      const preview = formatQuestionRanges(unassignedNums.slice(0, 12))
      issues.push(`特殊设定尚未覆盖全部题目，未归类题号：${preview}${unassignedNums.length > 12 ? ' 等' : ''}`)
    }
  }

  return {
    configured,
    valid: !configured || issues.length === 0,
    sections,
    unassignedQuestions,
    overlapNumbers,
    unknownNumbers,
    splitGroupLabels,
    issues,
  }
}

export function questionSection(
  template: Pick<Template, 'subject_sections'> | undefined,
  q: Pick<Question, 'number' | 'parts' | 'group_items'>,
): { key: SubjectSectionKey; label: string } | null {
  const normalized = normalizeSubjectSections(template?.subject_sections)
  if (!normalized) return null
  const numMap = new Map<string, { key: SubjectSectionKey; label: string }>()
  for (const sec of normalized) {
    for (const n of sec.question_numbers) {
      numMap.set(questionNumberStr(n), { key: sec.key, label: sec.label })
    }
  }
  const matched = new Map<SubjectSectionKey, { key: SubjectSectionKey; label: string }>()
  for (const n of questionAllNumbers(q)) {
    const info = numMap.get(questionNumberStr(normalizeQuestionNumber(n) ?? n))
    if (info) matched.set(info.key, info)
  }
  if (matched.size !== 1) return null
  return [...matched.values()][0]
}
