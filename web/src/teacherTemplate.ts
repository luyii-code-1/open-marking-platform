import type { Row, Template } from './api'

export type TeacherTemplateRow = Row & {
  id: string
  owner_id: string
  owner_name: string
  owner_username?: string
  name: string
  subject_name?: string
  description?: string
  status: 'draft' | 'submitted' | 'approved' | 'rejected' | 'reviewing' | 'superseded'
  share_token: string
  internal_link: string
  review_note?: string
  submitted_at?: number | null
  created_at: number
  updated_at: number
  adopted_template_id?: string | null
  adopted_group_id?: string | null
  question_count?: number
  total_points?: number
  version: number
  collaborator_ids?: string[]
  author_names: string[]
  confirmed_ids: string[]
  has_confirmed: boolean
  is_author: boolean
  can_edit: boolean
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
  reviewing: { label: '已审核-待采用', color: 'gold' },
  superseded: { label: '已更新', color: 'default' },
  approved: { label: '已采用', color: 'green' },
  rejected: { label: '回退/待修改', color: 'error' },
}

export const teacherTemplateReviewPrompt = {
  title: '暂时锁定题卡，防止审核后再修改',
  content: '开始审核后，教师如需继续修改，可创建副本。',
  okText: '锁定并查看',
  cancelText: '取消',
}
