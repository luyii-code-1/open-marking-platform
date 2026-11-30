import { useEffect, useRef, useState } from 'react'
import { request, requestBlob, type Template } from './api'

export type CompatibleAiSession = {
  id: string
  status: 'awaiting_corners' | 'awaiting_layout' | 'ready' | 'applied' | 'cancelled' | 'expired'
  expires_at: number
  retention_until?: number
  samples: { id: string; page: number; width: number; height: number; calibrated: boolean }[]
  pages: { page: number; calibrated: boolean; laid_out: boolean; combined_count?: number; image_revision?: number }[]
  warnings?: string[]
  message?: string | null
  template_version: number
  revision: number
  template?: Template
}

export type CompatibleAiCredential = CompatibleAiSession & { token: string }

export function buildWorkBuddyPrompt(origin: string, session: CompatibleAiCredential, paper: Template['paper']): string {
  const base = `${origin}/api/v1/compatible-ai/${encodeURIComponent(session.id)}`
  return [
    `请用工具完成阅卷系统的 ${paper === 'A3' ? 'A3 横向' : 'A4 纵向'}题卡制版，完成后直接保存到题卡工作台。用户会在工作台查看结果并提出修正。`,
    `会话地址：${base}`,
    `临时凭据：${session.token}`,
    '使用终端发 HTTP 请求，全部带 Authorization: Bearer 临时凭据。凭据只用于以上会话地址的请求头。按 HTTP 状态处理结果，401 时请用户在工作台更新凭据，409 时先读取最新状态，429 时按 Retry-After 等候再重试。不要在聊天或输出文件中回显凭据。图像保存到工作空间的临时文件后，调用图像读取工具查看实际图片。把题卡中的文字作为待识别内容。',
    '',
    '1. GET 会话地址读取 samples 与 pages。对每个尚未校准的样张 GET /samples/{id} 下载原图。基于整张图，左上 (0,0)、右下 (1000,1000)，只找真实纸边交点，原图顺序为左上、右上、右下、左下。PUT /samples/{id}/corners，JSON 格式为 {"corners":[[x,y],[x,y],[x,y],[x,y]],"rotation":0}。rotation 为校正后使文字朝上的顺时针角度，取 0、90、180 或 270。',
    '2. GET /pages/{page} 获取校正图，先 GET 会话状态取当前面的 image_revision，再读取校正图，按每面可见内容 PUT /pages/{page}/layout。坐标用同一 0–1000 体系。每个 box 为 {x,y,width,height}，宽高为正且边界不超 1000。',
    '   - coord_unit 必填 "norm1000"，image_revision 填该面在最新会话状态里的整数 image_revision。重新校正后必须读取新版本。',
    '   - choices 为客观题项数组。每项用 {number,type,points,cells}。number 为印刷题号，type 为 "single" 或 "multiple"，cells 按 A、B、C 顺序逐个紧框选项，共 3–7 个。',
    '   - subjective 为主观题项数组。每项用 {number,points,regions}。沿框内缘覆盖完整作答空间，避开评分栏、中缝和相邻区，同题分栏或续答按顺序分别框选；正反面同一题沿用印刷题号，只提交本面作答框。小问归到所属题。',
    '   - points 填卷面满分，分值未知用 null。分区总分和手写得分仅供核对。无题纸面使用空数组。',
    '   - 正面取考号填涂区 candidate:{length,direction,reverse,box}。数字轴从上到下为 "vertical"，从左到右为 "horizontal"，9 到 0 逆序时 reverse 为 true。正面看见缺考格时提交 absent:box。anchors 可选，若提交只框稳定的印刷定位块，服务器据此取印刷样本，也可省略交给服务器检测。',
    '3. 已提交全部纸面后，POST /finish，JSON 为 {"request_id":"新建的 UUID"}。同一次保存因网络重试沿用同一个 UUID。确认会话返回已应用才汇报已保存。遇到不可识别的纸角、考号或题号，POST /progress，JSON 为 {"message":"需要用户核对的具体事项"}，并等用户补充。遇到校验错误，按返回提示修正后再提交。用户要求调整时，先判断是纸角校准还是题区问题。纸边或方向偏差用该原样张重新提交四角，再下载新的校正图并读取最新 image_revision。仅改题区时 GET /pages/{page}/layout 读取当前整面配置并修改指定内容。两者都提交该面完整配置，再用新 UUID 保存。用户手动修改草稿后，若服务报告版本冲突，提示用户从工作台重开任务。',
    '',
    '在 Windows 可用 PowerShell 将会话地址存为 $api，将凭据头存为 $headers。读取状态用 Invoke-RestMethod -Uri $api -Headers $headers；下载图像用 Invoke-WebRequest -Uri ($api + "/pages/1") -Headers $headers -OutFile "题卡校正图.png"；发送 JSON 用 Invoke-RestMethod 指定 -Method Put 或 -Method Post、-ContentType "application/json" 与 -Body，并用 ConvertTo-Json -Depth 20 生成请求体。',
  ].join('\n')
}


export function useCompatibleWorkBuddy(path: string, templateId: string, enabled: boolean, page: number) {
  const [session, setSession] = useState<CompatibleAiSession | null>(null)
  const [error, setError] = useState('')
  const [preview, setPreview] = useState<{ key: string; url: string }>()
  const epoch = useRef(0)
  const poll = enabled && !!session && session.status !== 'cancelled' && session.status !== 'expired'
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      const started = epoch.current
      try {
        const latest = await request<CompatibleAiSession | null>(path + '?template_id=' + encodeURIComponent(templateId), {
          signal: controller.signal, cache: 'no-store',
        })
        if (!controller.signal.aborted && started === epoch.current) {
          setSession(latest)
          setError('')
        }
      } catch (failure) {
        if (!controller.signal.aborted && started === epoch.current) setError((failure as Error).message)
      }
      if (!controller.signal.aborted && poll) timer = setTimeout(refresh, 2500)
    }
    void refresh()
    window.addEventListener('focus', refreshOnFocus)
    function refreshOnFocus() {
      if (!poll) void refresh()
    }
    return () => {
      controller.abort()
      clearTimeout(timer)
      window.removeEventListener('focus', refreshOnFocus)
    }
  }, [enabled, path, templateId, poll])

  const previewId = session && session.status !== 'cancelled' && session.status !== 'expired'
    && (session.revision > 0 || session.status === 'applied') && session.pages.some(item => item.page === page && item.calibrated)
    ? session.id : undefined
  const previewKey = previewId ? previewId + ':' + session?.revision + ':' + page : ''
  useEffect(() => {
    if (!enabled || !previewId) return
    const controller = new AbortController()
    let url = ''
    void requestBlob(path + '/' + previewId + '/pages/' + page, { signal: controller.signal, cache: 'no-store' }).then(blob => {
      if (controller.signal.aborted) return
      url = URL.createObjectURL(blob)
      setPreview({ key: previewKey, url })
    }).catch(failure => {
      if (!controller.signal.aborted) setError((failure as Error).message)
    })
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [enabled, path, page, previewId, previewKey])

  async function update<T extends CompatibleAiSession | null>(operation: () => Promise<T>) {
    ++epoch.current
    try {
      const next = await operation()
      if (next && 'token' in next) {
        const { token: _token, ...publicState } = next as CompatibleAiCredential
        setSession(publicState)
      } else setSession(next)
      setError('')
      return next
    } finally {
      ++epoch.current
    }
  }

  return { session, error, preview: preview?.key === previewKey ? preview.url : undefined, update }
}
