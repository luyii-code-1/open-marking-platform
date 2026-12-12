import type { Question, Template } from './api'
import { same } from './draftSaver'
import { mergeQuestions } from './mergeQuestions'

export type TextTarget = { kind: 'question' | 'note'; id: string; index: number }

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
    return { print_notes: sheet.print_notes.map(note => note.id === target.id ? { ...note, html } : note) }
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
  return { questions: sheet.questions.map(item => item === q ? { ...q, ...update } : item) }
}

export function planQuestionMerge(sheet: Template, ids: string[]) {
  const selected = new Set(ids)
  const targets = (value: Template) => value.questions.filter(item => selected.has(item.id))
  const original = targets(sheet)
  const question = mergeQuestions(original, ids)
  return {
    question,
    apply(current: Template) {
      if (current.id !== sheet.id || !same(original, targets(current))) return
      return current.questions.flatMap(item => item.id === question.id ? [question] : selected.has(item.id) ? [] : [item])
    },
  }
}
