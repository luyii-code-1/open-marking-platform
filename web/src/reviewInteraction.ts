export type SplitItem = {
  id: string
  label: string
  max_points: number
  step?: number
  question_ids?: string[]
  item_numbers?: (number | string)[]
  scoring_point_id?: string
}

export function isExceptionScoreInput(raw: string): boolean {
  return raw.trim() === '-1'
}

export function focusScoreInput(container: Pick<HTMLElement, 'querySelector'> | null) {
  const input=container?.querySelector<HTMLInputElement>('input')
  if(!input||input.disabled)return
  input.focus({preventScroll:true})
  input.select()
}

export function scorePresets(
  points: number,
  step: number,
  range?: { min?: number; max?: number },
) {
  const intervalCents = Math.max(1, Math.round(Math.max(0.01, step) * 100))
  const totalCents = Math.max(0, Math.round(points * 100))
  const rawMinCents = range?.min != null && Number.isFinite(range.min) ? Math.round(range.min * 100) : 0
  const rawMaxCents = range?.max != null && Number.isFinite(range.max) ? Math.round(range.max * 100) : totalCents
  const minCents = Math.max(0, Math.min(totalCents, rawMinCents))
  const maxCents = Math.max(minCents, Math.min(totalCents, rawMaxCents))

  // Align first point >= minCents to intervalCents grid from 0 when possible so values stay valid multiples of question step
  const firstAligned = minCents % intervalCents === 0
    ? minCents
    : minCents + (intervalCents - (minCents % intervalCents))

  const values: number[] = []
  const MAX_SAFE_POINTS = 2000
  for (let c = firstAligned; c <= maxCents && values.length < MAX_SAFE_POINTS; c += intervalCents) {
    values.push(Number((c / 100).toFixed(2)))
  }
  const endScore = Number((maxCents / 100).toFixed(2))
  if (values.length === 0 && minCents <= maxCents) {
    values.push(endScore)
  } else if (values.at(-1) !== endScore && maxCents === totalCents) {
    values.push(points)
  }
  return values
}

export function scoreInputError(raw:string,points:number,step=.5):string {
  const text=raw.trim()
  if(!text)return '请先输入分数'
  if(!/^-?(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(text))return '请输入数字，最多保留两位小数'
  const score=Number(text)
  if(!Number.isFinite(score)||score<0||score>points)return `本题满分 ${points} 分，请输入 0～${points} 分`
  if(!(step>0)||Math.round(score*100)%Math.round(step*100)!==0)return `本题按 ${step} 分递增，请调整分数`
  return ''
}

export function validateSplitScores(
  items: SplitItem[],
  drafts: Record<string, string>,
): {
  valid: boolean
  total: number | null
  itemErrors: Record<string, string>
  summaryError: string
  numeric: Record<string, number> | null
  exceptionTriggered: boolean
  exceptionItemId?: string
} {
  const itemErrors: Record<string, string> = {}
  const numeric: Record<string, number> = {}
  let totalCents = 0
  let missingAny = false
  let exceptionItemId: string | undefined
  for (const item of items) {
    const raw = (drafts[item.id] ?? '').trim()
    if (!raw) {
      missingAny = true
      continue
    }
    if (isExceptionScoreInput(raw)) {
      if (!exceptionItemId) exceptionItemId = item.id
      continue
    }
    const err = scoreInputError(raw, item.max_points, item.step ?? 0.5)
    if (err) {
      itemErrors[item.id] = err
    } else {
      const val = Number(raw)
      numeric[item.id] = val
      totalCents += Math.round(val * 100)
    }
  }
  if (exceptionItemId) {
    return {
      valid: false,
      total: null,
      itemErrors,
      summaryError: '已输入 -1，按 Enter 或提交将弹出异常报告挂起整道题',
      numeric: null,
      exceptionTriggered: true,
      exceptionItemId,
    }
  }
  const hasErr = Object.keys(itemErrors).length > 0
  if (missingAny || hasErr) {
    return {
      valid: false,
      total: Object.keys(numeric).length ? Math.round(totalCents) / 100 : null,
      itemErrors,
      summaryError: hasErr ? Object.values(itemErrors)[0] : '请填写所有得分点分数',
      numeric: null,
      exceptionTriggered: false,
    }
  }
  return {
    valid: true,
    total: Math.round(totalCents) / 100,
    itemErrors: {},
    summaryError: '',
    numeric,
    exceptionTriggered: false,
  }
}

// History is displayed newest first; previous moves toward earlier reviews.
export function previousReview<T extends {id:string}>(rows:T[],currentId?:string) {
  const index=rows.findIndex(row=>row.id===currentId)
  return rows[index<0?0:index+1]
}
