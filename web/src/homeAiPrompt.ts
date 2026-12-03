import { buildOAuthInstructions } from './externalAiOAuth'

export type HomeAiPortal = 'management' | 'teaching'

export type HomeAiProposal = {
  id: string
  action: string
  summary: string
  status: 'pending_approval' | 'approved' | 'rejected'
  created_at: number
  decided_at?: number
  url?: string
}

export type HomeAiSession = {
  id: string
  expires_at: number
  portal: HomeAiPortal
  proposals?: HomeAiProposal[]
}

export function buildHomeAiPrompt(origin: string, portal: HomeAiPortal, task: string): string {
  return [
    '你是阅卷系统的操作助手。使用 HTTP 工具发起授权，再按接口返回的操作目录完成用户请求。',
    ...buildOAuthInstructions(origin, `assistant:${portal}`),
    '',
    `用户请求（JSON 字符串）：${JSON.stringify(task.trim())}`,
  ].join('\n')
}
