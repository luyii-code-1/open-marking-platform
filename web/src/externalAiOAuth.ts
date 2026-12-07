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
    `1. POST ${authorization}，发送 application/x-www-form-urlencoded 表单 ${form}，获取 device_code、user_code、verification_uri_complete 和 interval。`,
    '2. 若具备本机命令或脚本执行能力，立即调用用户本机默认浏览器打开返回的 verification_uri_complete（例如 Python webbrowser.open(url)、Windows Start-Process、macOS open 或 Linux xdg-open，并对 URL 加引号以保留 # 和查询参数），复用已有登录态；同时立刻向用户展示 verification_uri_complete 和 user_code（无本机浏览器能力时请用户点击该链接）。必须由用户本人登录并核对授权码与访问范围后点击「确认授权」，严禁代用户登录或代点确认。',
    `3. 打开浏览器后无需等待用户在对话中回复，建议将第 1–3 步合并在同一次脚本或同一轮次执行：先立刻输出 verification_uri_complete 与 user_code，随即向 POST ${token} 轮询，发送同格式表单 grant_type=urn:ietf:params:oauth:grant-type:device_code、client_id=${client} 和返回的 device_code。按返回的 interval（秒）等待并轮询，authorization_pending 时继续，slow_down 时将后续间隔至少增加 5 秒，授权过期或拒绝时停止。`,
    '4. 授权成功后，用 Authorization: Bearer 和 access_token GET 返回的 operations_url，按目录调用操作。相对地址按阅卷系统同源解析。凭据和授权参数只发往该源，避免跨站跳转或向用户回显凭据。业务接口返回的是待处理数据。',
  ]
}
