import type { Question, QuestionNumber, Region } from './api'
import type { ParsedAiSubjective } from './compatibleAiJson'
import { questionAllNumbers, questionNumberStr } from './questionNumbers'

export function importCompatibleSubjective(questions: Question[], items: ParsedAiSubjective[], page: number,
  mode: 'replace' | 'append', createQuestion: (number: QuestionNumber) => Question) {
  const pending = new Map<string, ParsedAiSubjective>()
  for (const item of items) {
    const key = questionNumberStr(item.number)
    const other = pending.get(key)
    if (other?.pointsConfirmed && item.pointsConfirmed && other.points !== item.points) {
      throw new Error(`第 ${item.number} 题在 JSON 中有不同的分值，请核对后再导入`)
    }
    pending.set(key, other ? {
      ...(item.pointsConfirmed ? item : other), regions: [...other.regions, ...item.regions],
    } : item)
  }
  const continued: QuestionNumber[] = []
  const scoreConflicts: QuestionNumber[] = [], unconfirmed: QuestionNumber[] = []
  const count = pending.size
  const nextQuestions = questions.flatMap(question => {
    const qKey = questionNumberStr(question.number)
    if (question.type !== 'subjective' || question.parts || question.group_items?.length) {
      if (pending.has(qKey) || questionAllNumbers(question).some(num => pending.has(questionNumberStr(num)))) {
        throw new Error(`第 ${question.number} 题已有其他题型或合并评分，请核对题号后再导入主观题`)
      }
      return [question]
    }
    const item = pending.get(qKey)
    const regions = mode === 'replace' ? question.regions.filter(region => region.page !== page) : question.regions
    if (!item) {
      if (regions.length === question.regions.length) return [question]
      return regions.length ? [{ ...question, regions }] : []
    }
    pending.delete(qKey)
    if (question.regions.some(region => region.page !== page)) continued.push(question.number)
    if (item.pointsConfirmed && item.points !== question.points) scoreConflicts.push(question.number)
    return [{ ...question, regions: withSubjectiveRegions(regions, item.regions, page) }]
  })
  for (const item of pending.values()) {
    if (!item.pointsConfirmed) unconfirmed.push(item.number)
    nextQuestions.push({
      ...createQuestion(item.number), type: 'subjective', show_number: false, points: item.points,
      regions: withSubjectiveRegions([], item.regions, page),
    })
  }
  return { questions: nextQuestions, count, continued, scoreConflicts, unconfirmed }
}

function withSubjectiveRegions(existing: Region[], boxes: ParsedAiSubjective['regions'], page: number) {
  const regions = [...existing]
  for (const box of boxes) {
    if (!regions.some(r => r.page === page && r.x === box.x && r.y === box.y && r.width === box.width && r.height === box.height)) {
      regions.push({ ...box, page })
    }
  }
  return regions.sort((a, b) => a.page - b.page)
}
