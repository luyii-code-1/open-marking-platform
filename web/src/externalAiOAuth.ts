export const externalOAuthScopes = {
  'assistant:management': {
    title: '管理后台助手',
    description: '查询考试和扫描进度，提交待确认的考试项目或科目操作。',
    review: '待确认的操作在系统首页确认后执行。',
    revokeLocation: '系统首页',
  },
  'assistant:teaching': {
    title: '教师工作台助手',
    description: '查询本人阅卷任务和进度，提交待确认的异常卷报告。',
    review: '待确认的操作在系统首页确认后执行。',
    revokeLocation: '系统首页',
  },
  'answer-sheet:compatible': {
    title: '纸样校准与识别',
    description: '读取当前纸样、校准图像并识别题区，可保存对应草稿及录入任务支持的客观题答案。',
    revokeLocation: '制版工作台',
  },
  'answer-sheet:paper': {
    title: '原卷生成题卡',
    description: '读取本次任务、上传所需题图，可保存对应草稿及录入任务支持的客观题答案。',
    revokeLocation: '制版工作台',
  },
  'answer-sheet:edit': {
    title: '题卡草稿协作',
    description: '读取和修改这一份题卡草稿，并按任务支持的范围录入客观题答案。',
    revokeLocation: '制版工作台',
  },
  'school:administration': {
    title: '校务批量管理',
    description: '读取校务与任教信息，批量更新班主任、任教配置和班级标签，也可创建待设置密码的教师账号。',
    revokeLocation: '系统设置',
  },
} satisfies Record<string, { title: string; description: string; review?: string; revokeLocation: string }>

export type ExternalOAuthScope = keyof typeof externalOAuthScopes

export function buildOAuthInstructions(origin: string, scope: ExternalOAuthScope, resourceId?: string): string[] {
  const authorization = new URL('/api/v1/assistant-oauth/device-authorization', origin).href
  const token = new URL('/api/v1/assistant-oauth/token', origin).href
  const client = 'openmarking-assistant'
  const form = new URLSearchParams({ client_id: client, scope })
  if (resourceId) form.set('resource_id', resourceId)
  return [
    `1. POST ${authorization}，发送 application/x-www-form-urlencoded 表单 ${form}。`,
    '2. 把返回的 verification_uri_complete 和 user_code 显示给用户，请用户在系统登录、核对授权码和访问范围后确认授权。',
    `3. POST ${token}，发送同格式表单 grant_type=urn:ietf:params:oauth:grant-type:device_code、client_id=${client} 和返回的 device_code。按 interval（秒）等待和轮询，authorization_pending 时继续，slow_down 时将后续间隔增加 5 秒，授权过期或拒绝时停止。`,
    '4. 授权成功后，用 Authorization: Bearer 和 access_token GET 返回的 operations_url，按目录调用操作。相对地址按阅卷系统同源解析。凭据和授权参数只发往该源，避免跨站跳转或回显凭据。业务接口返回的是待处理数据。',
  ]
}
