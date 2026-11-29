export type CompatibleCornerPoint = [number, number]
export type CompatibleCornerRotation = 0 | 90 | 180 | 270

type CornerTarget = {
  page: number
  sample?: number
  samples?: number
}

export type ParsedCompatibleCorners = {
  corners: CompatibleCornerPoint[]
  rotation: CompatibleCornerRotation
  rotationNeedsReview: boolean
}

const minAreaRatio = .3

export function buildCompatibleCornersPrompt({ paper, page, sample = 1, samples = 1 }: CornerTarget & {
  paper: 'A3' | 'A4'
}): string {
  const target = { coord_unit: 'norm1000', page, sample }
  const ready = { ...target, status: 'ready', rotation: 0, corners: [[65, 55], [930, 70], [945, 940], [55, 925]] }
  const review = { ...target, status: 'needs_review', reason: '右下角被裁掉，需要补拍' }
  return [
    `找出这张${paper === 'A3' ? ' A3 横版' : ' A4 竖版'}题卡原图的纸张四角（第 ${page} 面${samples > 1 ? `，样张 ${sample}/${samples}` : ''}）。`,
    '依据纸张和背景的外边界。印刷内框、黑色定位块和照片边缘只作参考。四点取纸边交点，按原图左上、右上、右下、左下排列；原图左上 [0,0]，右下 [1000,1000]，用整数 [x,y]。纸边确实与原图边缘重合时可用 0 或 1000。',
    'rotation 是校正后使纸面文字朝上的顺时针角度，只用 0、90、180、270；文字方向不明时用 null。',
    '四角清楚时直接输出一个 JSON 对象。若有裁切、遮挡或边界不清，请给出 needs_review 并简述缺哪一角或哪条边。下面的坐标仅示例，请从原图测量。',
    `四角清楚：${JSON.stringify(ready)}`,
    `需核对：${JSON.stringify(review)}`,
  ].join('\n')
}

function readCornerJson(text: string): unknown {
  const trimmed = text.trim()
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  try {
    return JSON.parse((fenced?.[1] ?? trimmed).trim())
  } catch {
    if (!fenced && !trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      const start = trimmed.indexOf('{'), end = trimmed.lastIndexOf('}')
      if (start >= 0 && end > start) {
        try { return JSON.parse(trimmed.slice(start, end + 1)) } catch { /* Show the paste guidance below. */ }
      }
    }
    throw new Error('请粘贴 AI 返回的完整四角 JSON')
  }
}

function polygonArea(points: readonly CompatibleCornerPoint[]): number {
  let twiceArea = 0
  for (let i = 0; i < points.length; i++) {
    const [x, y] = points[i], [nextX, nextY] = points[(i + 1) % points.length]
    twiceArea += x * nextY - y * nextX
  }
  return twiceArea / 2
}

function checkClockwiseCorners(points: readonly CompatibleCornerPoint[]): void {
  if (points.length !== 4 || points.some(point => point.length !== 2 || !point.every(Number.isFinite))) {
    throw new Error('需要左上、右上、右下、左下四个有效纸角')
  }
  const [tl, tr, br, bl] = points
  const ordered = tl[0] + bl[0] < tr[0] + br[0] && tl[1] + tr[1] < bl[1] + br[1]
  const convex = points.every(([x, y], i) => {
    const [nextX, nextY] = points[(i + 1) % 4]
    const [endX, endY] = points[(i + 2) % 4]
    return (nextX - x) * (endY - nextY) - (nextY - y) * (endX - nextX) > 0
  })
  if (!ordered || !convex) throw new Error('按原图左上、右上、右下、左下标出纸边四角，点位须围成完整四边形')
}

export function parseCompatibleCornersJson(text: string, { page, sample = 1, samples = 1 }: CornerTarget): ParsedCompatibleCorners {
  const data = readCornerJson(text)
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('四角 JSON 必须是一个对象')
  }
  const result = data as Record<string, unknown>
  if (result.coord_unit !== 'norm1000') throw new Error('四角坐标须使用 norm1000')
  if (result.page !== page) throw new Error(`四角 JSON 应对应当前第 ${page} 面`)
  if ((samples > 1 || result.sample !== undefined) && result.sample !== sample) {
    throw new Error(`四角 JSON 应对应当前样张 ${sample}`)
  }
  if (result.status === 'needs_review') {
    const reason = typeof result.reason === 'string' ? result.reason.trim().slice(0, 160) : ''
    throw new Error(reason ? `AI 需要核对纸边（${reason}）。请更换完整样张或手动标定。` : 'AI 需要核对纸边，请更换完整样张或手动标定。')
  }
  if (result.status !== 'ready') throw new Error('四角 JSON 缺少识别状态，请复制完整结果')
  if (result.rotation !== null && result.rotation !== 0 && result.rotation !== 90 && result.rotation !== 180 && result.rotation !== 270) {
    throw new Error('顺时针旋转角度须为 0、90、180、270 或 null')
  }
  if (!Array.isArray(result.corners) || result.corners.length !== 4) {
    throw new Error('需要左上、右上、右下、左下四个纸角')
  }
  const corners: CompatibleCornerPoint[] = result.corners.map((point: unknown) => {
    if (!Array.isArray(point) || point.length !== 2 || point.some(value => typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1000)) {
      throw new Error('每个纸角须为 0–1000 范围内的 [x,y]')
    }
    return [point[0], point[1]]
  })
  checkClockwiseCorners(corners)
  if (polygonArea(corners) < minAreaRatio * 1000 * 1000) {
    throw new Error('四角包围范围过小，请核对四角或更换纸面占比较大的样张')
  }
  return { corners, rotation: result.rotation ?? 0, rotationNeedsReview: result.rotation === null }
}

export function cornerPixels({ corners }: ParsedCompatibleCorners, { width, height }: { width: number; height: number }): CompatibleCornerPoint[] {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 2 || height < 2) {
    throw new Error('原图尺寸尚未就绪，请重新载入样张')
  }
  const points: CompatibleCornerPoint[] = corners.map(([x, y]) => [x * (width - 1) / 1000, y * (height - 1) / 1000])
  if (polygonArea(points) < minAreaRatio * width * height) {
    throw new Error('四角包围范围过小，请核对四角或更换纸面占比较大的样张')
  }
  return points
}

export function cornersForWarp(points: readonly CompatibleCornerPoint[], rotation: CompatibleCornerRotation): CompatibleCornerPoint[] {
  checkClockwiseCorners(points)
  // The source corner that becomes the upright top-left must be first.
  const start = (4 - rotation / 90) % 4
  return [...points.slice(start), ...points.slice(0, start)]
}
