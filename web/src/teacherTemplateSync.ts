import type { Template } from './api'
import { mergeDraft, same, type DraftConflict, type DraftConflictResolution } from './draftSaver'
import { syncObjectiveGroups } from './objectiveLayout'
import { uniformSubjectiveWidths } from './sheetRegions'
import type { TeacherTemplateRow } from './teacherTemplate'

type Document = Template & { subject_name: string; grade_name: string; tags: string[]; target_project_id: string; description: string }

function documentFor(row: TeacherTemplateRow): Document {
  const def = row.definition
  const source = { ...def, id: row.id, group_id: '', revision: 0 }
  const sheet = def.external_sheet
    ? { ...source, uniform_subjective: false, auto_subjective_layout: false }
    : !row.can_edit
      ? syncObjectiveGroups(structuredClone(source), false)
      : uniformSubjectiveWidths(syncObjectiveGroups({
          ...source,
          layout_version: 4, uniform_subjective: true, auto_subjective_layout: def.auto_subjective_layout ?? false,
          column_frame: def.column_frame ?? true, notice_layout: 2, notice_template: def.notice_template || 'standard-v1',
          print_style: 'standard-v2', forbidden_regions: def.forbidden_regions || [],
        }, true))
  return {
    ...sheet,
    subject_name: row.subject_name || '',
    grade_name: row.grade_name || '',
    tags: Array.isArray(row.tags) ? [...row.tags] : [],
    target_project_id: row.target_project_id || '',
    description: row.description || '',
  }
}

export function teacherChanges({ subject_name, grade_name, tags, target_project_id, description, ...definition }: Document) {
  return { subject_name, grade_name, tags, target_project_id: target_project_id || null, description, definition }
}

// The saved base stays fixed until all conflicts with an incoming revision are resolved.
export class TeacherDraft {
  private base: Document
  value: Document
  conflicts: DraftConflict[] = []
  dirty = false

  constructor(public row: TeacherTemplateRow) {
    this.base = this.value = documentFor(row)
  }

  edit(update: Partial<Document>) {
    if (!this.row.can_edit || this.conflicts.length) return
    const next = { ...this.value, ...update }
    this.value = next.external_sheet ? next : { ...next, ...uniformSubjectiveWidths(syncObjectiveGroups(next)) }
    this.dirty = !same(this.base, this.value)
  }

  // Acknowledge the exact snapshot sent. Further typing during the request remains local.
  acknowledge(sent: Document, saved: TeacherTemplateRow) {
    if (saved.id !== this.row.id || saved.version < this.row.version) return
    this.base = sent
    this.accept(saved)
  }

  receive(next: TeacherTemplateRow) {
    if (next.id !== this.row.id || next.version <= this.row.version) return
    this.accept(next)
  }

  resolve(choices: DraftConflictResolution) {
    this.accept(this.row, choices)
  }

  discard() {
    this.base = this.value = documentFor(this.row)
    this.dirty = false
    this.conflicts = []
  }

  private accept(next: TeacherTemplateRow, choices?: DraftConflictResolution) {
    const remote = documentFor(next)
    const merged = mergeDraft(this.base, this.value, remote, choices)
    this.row = next
    this.conflicts = merged.unresolved ? merged.conflicts : []
    if (merged.unresolved) return
    this.base = remote
    this.value = merged.value
    this.dirty = !same(this.value, remote)
  }
}
