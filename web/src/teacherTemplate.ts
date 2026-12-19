import type { Row, Template } from './api'

export type TeacherTemplateRow = Row & {
  id: string
  owner_id: string
  owner_name: string
  owner_username?: string
  name: string
  subject_name?: string
  grade_name?: string
  tags?: string[]
  project_archived?: boolean
  target_project_id?: string | null
  target_project_name?: string
  description?: string
  status: 'draft' | 'submitted' | 'approved' | 'rejected' | 'reviewing' | 'superseded'
  share_token: string
  internal_link: string
  review_note?: string
  submitted_at?: number | null
  created_at: number
  updated_at: number
  adopted?: boolean
  adopted_template_id?: string | null
  adopted_group_id?: string | null
  adopted_project_id?: string | null
  adopted_project_name?: string
  adopted_subject_id?: string | null
  adopted_grade_id?: string | null
  adopted_grade_name?: string
  exam_project_id?: string | null
  exam_project_name?: string
  copied_from_id?: string
  copied_from_name?: string
  question_count?: number
  total_points?: number
  version: number
  collaborator_ids?: string[]
  author_names: string[]
  confirmed_ids: string[]
  has_confirmed: boolean
  is_author: boolean
  can_edit: boolean
  can_edit_meta?: boolean
  can_approve?: boolean
  can_duplicate?: boolean
  can_adopt: boolean
  can_delete: boolean
  can_revise: boolean
  source_id?: string
  superseded_by?: string
  creation_mode?: 'native' | 'compatible' | 'paper'
  definition: Template
}

export const statusMeta: Record<string, { label: string; color: string }> = {
  draft: { label: '草稿', color: 'default' },
  submitted: { label: '待审核', color: 'processing' },
  reviewing: { label: '审核中', color: 'orange' },
  approved: { label: '已审核', color: 'green' },
  superseded: { label: '已更新', color: 'default' },
  rejected: { label: '已退回', color: 'error' },
}

export function isTemplateAdopted(
  row: Pick<TeacherTemplateRow, 'adopted' | 'adopted_group_id' | 'adopted_template_id'>,
): boolean {
  return !!(row.adopted ?? (row.adopted_group_id || row.adopted_template_id))
}

export function templateExamId(
  row: Pick<TeacherTemplateRow, 'exam_project_id' | 'adopted_project_id' | 'target_project_id'>,
): string {
  return String(row.exam_project_id || row.adopted_project_id || row.target_project_id || '')
}

export function templateExamName(
  row: Pick<TeacherTemplateRow, 'exam_project_name' | 'adopted_project_name' | 'target_project_name'>,
): string {
  return String(row.exam_project_name || row.adopted_project_name || row.target_project_name || '')
}

export const teacherTemplateReviewPrompt = {
  title: '暂时锁定题卡，防止审核后再修改',
  content: '开始审核后，教师如需继续修改，可创建副本。',
  okText: '锁定并查看',
  cancelText: '取消',
}
