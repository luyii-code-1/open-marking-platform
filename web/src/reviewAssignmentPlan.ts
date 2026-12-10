import type { Question } from './api'

export type PlannedAssignment = {
  question_id: string
  user_ids: string[]
  arbitrator_ids: string[]
}

export function assignedQuestionCounts(assignments: PlannedAssignment[]) {
  const questionsByTeacher = new Map<string, Set<string>>()
  for (const assignment of assignments) {
    for (const id of [...assignment.user_ids, ...assignment.arbitrator_ids]) {
      const questions = questionsByTeacher.get(id) ?? new Set<string>()
      questions.add(assignment.question_id)
      questionsByTeacher.set(id, questions)
    }
  }
  return new Map([...questionsByTeacher].map(([id, questions]) => [id, questions.size]))
}

function shuffle<T>(items: readonly T[]) {
  const result = [...items]
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    const item = result[i]
    result[i] = result[j]
    result[j] = item
  }
  return result
}

export function createAssignmentPlan(
  questions: readonly Question[], teacherIds: string[], assigned: ReadonlyMap<string, number>,
  counts: { single: number; double: number; arbitration: number },
): PlannedAssignment[] {
  const load = new Map(teacherIds.map(id => [id, assigned.get(id) ?? 0]))
  return shuffle(questions).map(question => {
    const double = question.review_mode === 'double'
    const ordinary = double ? counts.double : counts.single
    const total = ordinary + (double ? counts.arbitration : 0)
    const chosen = shuffle(teacherIds).sort((a, b) => load.get(a)! - load.get(b)!).slice(0, total)
    for (const id of chosen) load.set(id, load.get(id)! + 1)
    return { question_id: question.id, user_ids: chosen.slice(0, ordinary), arbitrator_ids: chosen.slice(ordinary) }
  })
}
