import type { Row } from './api'

export type LessonProject = Row & { classes: Row[]; cards: Row[] }

// The class catalog already limits each card to its authorized classes.
export function lessonProjects(projects: Row[]): LessonProject[] {
  return projects.flatMap(project => {
    const classIds = new Set((project.classes || []).map((cls: Row) => cls.id))
    const cards: Row[] = (project.cards || []).filter((card: Row) =>
      Array.isArray(card.class_ids) && card.class_ids.some((id: string) => classIds.has(id)))
    if (!cards.length) return []
    const included = new Set(cards.flatMap(card => card.class_ids))
    const classes: Row[] = project.classes.filter((cls: Row) => included.has(cls.id))
    return [{ ...project, classes, cards }]
  })
}

export function lessonCardLabel(card: Row) {
  return [card.subject, card.name === 'Default' ? '' : card.name].filter(Boolean).join(' · ') +
    (card.published ? '' : '（未发布）')
}
