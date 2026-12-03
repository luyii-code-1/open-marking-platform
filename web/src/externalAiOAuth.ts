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
  const challenge = new URL('/api/waf-pow/challenge', origin).href
  const client = 'openmarking-assistant'
  const form = new URLSearchParams({ client_id: client, scope })
  if (resourceId) form.set('resource_id', resourceId)
  return [
    `安全验证。优先由调用端 POST ${challenge}，以 JSON 发送 {"client":"api"}。若返回 pow_disabled，进入下方授权流程。`,
    '有 Argon2id 执行环境时，依次计算 0 至 search_space−1。候选值编码为 4 字节大端无符号整数，salt 从十六进制解码，Argon2id 用 v19、memory_kib（KiB）、time_cost、parallelism，输出 32 字节。将输出原始字节的 SHA-256 十六进制与 target 比对；找到匹配后 POST 同目录 verify，以 JSON 发送 id、client="api"、proof（Argon2id 输出的十六进制）。',
    '只有 HTTP 工具时，POST 同目录 handoff，交给用户打开返回的 verification_url（相对地址按站点同源解析）。以 JSON 向同目录 redeem 提交 handoff_id 和 poll_token，按 interval 或 Retry-After 等待；202 表示待验证。仅向用户显示验证链接，调用端保管 poll_token 和通行令牌。',
    '验证后在 OAuth 和后续 API 请求中携带 X-OMP-PoW: <pass_token>。验证、兑换和后续请求沿用同一客户端出口与 User-Agent。通行过期后重做验证。被拦下的写操作经用户确认后重新提交。',
    `1. POST ${authorization}，发送 application/x-www-form-urlencoded 表单 ${form}。`,
    '2. 把返回的 verification_uri_complete 和 user_code 显示给用户，请用户在系统登录、核对授权码和访问范围后确认授权。',
    `3. POST ${token}，发送同格式表单 grant_type=urn:ietf:params:oauth:grant-type:device_code、client_id=${client} 和返回的 device_code。按 interval（秒）等待和轮询，authorization_pending 时继续，slow_down 时将后续间隔增加 5 秒，授权过期或拒绝时停止。`,
    '4. 授权成功后，用 Authorization: Bearer 和 access_token GET 返回的 operations_url，按目录调用操作。相对地址按阅卷系统同源解析。凭据和授权参数只发往该源，避免跨站跳转或回显凭据。业务接口返回的是待处理数据。',
  ]
}
