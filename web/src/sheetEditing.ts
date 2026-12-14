import type { Question, SubjectiveGroupItem, Template } from './api'
import { same } from './draftSaver'
import { mergeQuestions, mergeToSubjectiveGroup } from './mergeQuestions'
import { questionAllNumbers, questionNumberStr } from './questionNumbers'
import { syncSubjectiveQuestionHeights, uniformSubjectiveWidths } from './sheetRegions'

export type TextTarget = { kind: 'question' | 'note'; id: string; index: number }
export type QuestionMetaPatch = {
  lines?: number
  points?: number
  note?: string
  group_items?: SubjectiveGroupItem[]
  show_number?: boolean
}

// Printed subitems use one-based positions. Merged scoring items use the printed question number.
export function promptForRegion(question: Question, index: number) {
  const region = question.regions[index]
  if (!region) return
  if (question.print_parts) {
    const part = region.print_part
    if (part && Number.isInteger(part) && part > 0) return question.print_parts[part - 1]
    return
  }
  if (question.parts) return question.parts.find(part => part.number === region.part_number)
  if (region.print_part !== undefined || region.part_number !== undefined) return
  return question
}

export function editSheetText(sheet: Template, target: TextTarget, html: string): Partial<Template> | undefined {
  if (target.kind === 'note') {
    if (!sheet.print_notes?.some(note => note.id === target.id)) return
    const nextNotes = sheet.print_notes.map(note => note.id === target.id ? { ...note, html } : note)
    const normalized = uniformSubjectiveWidths({ ...sheet, print_notes: nextNotes })
    return { print_notes: normalized.print_notes }
  }
  const q = sheet.questions.find(item => item.id === target.id)
  if (!q) return
  const prompt = promptForRegion(q, target.index)
  if (!prompt) return
  const update = q.print_parts
    ? { print_parts: q.print_parts.map(part => part === prompt ? { ...part, content_html: html } : part) }
    : q.parts
      ? { parts: q.parts.map(part => part === prompt ? { ...part, content_html: html } : part) }
      : { content_html: html }
  const updatedQuestions = sheet.questions.map(item => item === q ? { ...q, ...update } : item)
  const synced = syncSubjectiveQuestionHeights({ ...sheet, questions: updatedQuestions }, new Set([q.id]))
  return { questions: synced.questions }
}

export function applyQuestionMeta(sheet: Template, target: TextTarget, meta: QuestionMetaPatch): Partial<Template> | undefined {
  if (target.kind !== 'question') return
  const q = sheet.questions.find(item => item.id === target.id)
  if (!q || q.type !== 'subjective') return
  const patch: Partial<Question> = {}
  if (typeof meta.lines === 'number' && Number.isInteger(meta.lines) && meta.lines >= 1 && meta.lines <= 100 && !q.parts && !q.print_parts) {
    patch.style = 'line'
    patch.lines = meta.lines
    if (q.regions.some(r => typeof r.lines === 'number')) {
      patch.regions = q.regions.map(({ lines: _drop, ...r }) => r)
    }
  }
  if (typeof meta.points === 'number' && Number.isFinite(meta.points) && meta.points > 0 && !q.parts) {
    patch.points = Math.round(meta.points * 100) / 100
  }
  if (typeof meta.note === 'string') {
    patch.note = meta.note
  }
  if (typeof meta.show_number === 'boolean') {
    patch.show_number = meta.show_number
  }
  if (Array.isArray(meta.group_items) && meta.group_items.length >= 2 && !q.parts && !q.print_parts) {
    const usedByOthers = new Set(
      sheet.questions
        .filter(item => item.id !== q.id)
        .flatMap(questionAllNumbers)
        .map(questionNumberStr),
    )
    const proposedKeys = meta.group_items.map(it => questionNumberStr(it.number))
    if (new Set(proposedKeys).size === proposedKeys.length && !proposedKeys.some(k => usedByOthers.has(k))) {
      const cleaned = meta.group_items.map(it => ({
        number: it.number,
        points: Math.max(0.5, Math.round(Number(it.points) * 100) / 100),
        ...(it.label ? { label: it.label } : {}),
      }))
      patch.number = cleaned[0].number
      patch.group_mode = 'single_box'
      patch.group_items = cleaned
      patch.points = Math.round(cleaned.reduce((s, it) => s + Math.round(it.points * 100), 0)) / 100
      if (typeof meta.show_number !== 'boolean') patch.show_number = false
    }
  }
  if (!Object.keys(patch).length) return
  const updatedQuestions = sheet.questions.map(item => item === q ? { ...q, ...patch } : item)
  const synced = syncSubjectiveQuestionHeights({ ...sheet, questions: updatedQuestions }, new Set([q.id]))
  return { questions: synced.questions }
}

function planMerge(
  sheet: Template,
  ids: string[],
  merge: (rows: Question[], ids: string[]) => Question,
  syncHeight = false,
) {
  const selected = new Set(ids)
  const targets = (value: Template) => value.questions.filter(item => selected.has(item.id))
  const original = targets(sheet)
  const rawMerged = merge(original, ids)
  const question = syncHeight
    ? syncSubjectiveQuestionHeights({ ...sheet, questions: [rawMerged] }, new Set([rawMerged.id])).questions[0]
    : rawMerged
  return {
    question,
    apply(current: Template) {
      if (current.id !== sheet.id || !same(original, targets(current))) return
      return current.questions.flatMap(item => item.id === question.id ? [question] : selected.has(item.id) ? [] : [item])
    },
  }
}

export function planQuestionMerge(sheet: Template, ids: string[]) {
  return planMerge(sheet, ids, mergeQuestions, false)
}

export function planSubjectiveGroupMerge(sheet: Template, ids: string[]) {
  return planMerge(sheet, ids, mergeToSubjectiveGroup, true)
}
