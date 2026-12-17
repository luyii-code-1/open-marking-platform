export type ObjectiveRuleMode = 'exact' | 'any_of' | 'proportional' | 'tiered' | 'partial' | 'per_option'

export type ProportionalRounding = 'exact' | 'floor_half' | 'floor_int' | 'round_half' | 'round_int'

export type ObjectiveRule = {
  mode: ObjectiveRuleMode
  rounding?: ProportionalRounding
  scores?: Record<string, number>
  partial_points?: number
  correct_points?: number
  wrong_penalty?: number
  wrong_action?: 'deduct' | 'zero'
}

export type ScoringScenario = {
  key: string
  label: string
  selected: string[]
  score: number
  ratio: number
  tone: 'full' | 'partial' | 'zero'
}

export type ScoringCaseGroup = {
  key: string
  title: string
  answer: string[]
  assumed: boolean
  scenarios: ScoringScenario[]
}

export const PROPORTIONAL_ROUNDING_OPTIONS: { value: ProportionalRounding; label: string; shortLabel: string }[] = [
  { value: 'exact', label: '精确按比例（默认，如6分3答案得2/4分）', shortLabel: '精确按比例' },
  { value: 'floor_half', label: '向下取整至 0.5 分', shortLabel: '向下取整至0.5分' },
  { value: 'floor_int', label: '向下取整至 1 分', shortLabel: '向下取整至1分' },
  { value: 'round_half', label: '四舍五入至 0.5 分', shortLabel: '四舍五入至0.5分' },
  { value: 'round_int', label: '四舍五入至 1 分', shortLabel: '四舍五入至1分' },
]

const VALID_MODES = new Set<ObjectiveRuleMode>(['exact', 'any_of', 'proportional', 'tiered', 'partial', 'per_option'])
const VALID_ROUNDINGS = new Set<ProportionalRounding>(['exact', 'floor_half', 'floor_int', 'round_half', 'round_int'])
const ANSWER_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G'] as const

function toCents(value: unknown): number {
  if (typeof value === 'boolean' || value == null) return 0
  const raw = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : String(value).trim()
  if (!raw) return 0
  const match = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(raw)
  if (!match) {
    const num = Number(raw)
    if (!Number.isFinite(num)) return 0
    return toCents(num.toFixed(10))
  }
  const sign = match[1] === '-' ? -1 : 1
  const intPart = match[2] || '0'
  const fracPart = match[3] ?? match[4] ?? ''
  const exp = match[5] ? Number(match[5]) : 0
  if (!Number.isInteger(exp) || Math.abs(exp) > 12) return 0
  let digits = `${intPart}${fracPart}`.replace(/^0+(?=\d)/, '')
  let decimalPos = intPart.length + exp + 2 // shift by +2 for cents
  if (decimalPos < 0) {
    digits = '0'.repeat(-decimalPos) + digits
    decimalPos = 0
  }
  while (digits.length < decimalPos + 1) digits += '0'
  const wholeStr = digits.slice(0, decimalPos) || '0'
  const nextDigit = Number(digits[decimalPos] || '0')
  let cents = Number(wholeStr)
  if (nextDigit >= 5) cents += 1
  return sign * cents
}

export function formatScoreValue(value: number): string {
  const rounded = Math.round(value * 100) / 100
  if (Number.isInteger(rounded)) return String(rounded)
  return String(Number(rounded.toFixed(2)))
}

export function isSingleAnomalyRule(raw?: Record<string, unknown> | null): boolean {
  return normalizeObjectiveRule(raw).mode === 'any_of'
}

export function isObjectiveCorrect(
  selected: string[],
  answer: string[],
  rawRule?: Record<string, unknown> | null,
): boolean {
  if (!answer.length) return false
  const rule = normalizeObjectiveRule(rawRule)
  const selectedSet = new Set(selected)
  const answerSet = new Set(answer)
  if (rule.mode === 'any_of') {
    return selectedSet.size === 1 && [...selectedSet].every(item => answerSet.has(item))
  }
  return selectedSet.size === answerSet.size && [...selectedSet].every(item => answerSet.has(item))
}

export function formatObjectiveAnswer(
  answer?: string[] | null,
  rawRule?: Record<string, unknown> | null,
): string {
  const list = answer || []
  if (!list.length) return ''
  if (isSingleAnomalyRule(rawRule) && list.length > 1) return list.join('/')
  return list.join('')
}

export function normalizeObjectiveRule(raw?: Record<string, unknown> | null): ObjectiveRule {
  if (!raw || typeof raw !== 'object') return { mode: 'exact' }
  const rawMode = String(raw.mode || 'exact') as ObjectiveRuleMode
  const mode: ObjectiveRuleMode = VALID_MODES.has(rawMode) ? rawMode : 'exact'
  if (mode === 'exact') return { mode: 'exact' }
  if (mode === 'any_of') return { mode: 'any_of' }
  if (mode === 'proportional') {
    const rawRounding = String(raw.rounding || 'exact') as ProportionalRounding
    return {
      mode: 'proportional',
      rounding: VALID_ROUNDINGS.has(rawRounding) ? rawRounding : 'exact',
    }
  }
  if (mode === 'tiered') {
    const scores: Record<string, number> = {}
    const source = raw.scores && typeof raw.scores === 'object' && !Array.isArray(raw.scores)
      ? (raw.scores as Record<string, unknown>)
      : {}
    for (const [key, val] of Object.entries(source)) {
      if (/^[1-6]$/.test(key) && typeof val !== 'boolean') {
        const num = Number(val)
        if (Number.isFinite(num) && num >= 0) {
          scores[key] = Math.round(num * 100) / 100
        }
      }
    }
    return { mode: 'tiered', scores }
  }
  if (mode === 'partial') {
    const num = Number(raw.partial_points ?? 0)
    return {
      mode: 'partial',
      partial_points: Number.isFinite(num) && num >= 0 ? Math.round(num * 100) / 100 : 0,
    }
  }
  const correct = Number(raw.correct_points ?? 1)
  const wrong = Number(raw.wrong_penalty ?? 1)
  const wrongAction = raw.wrong_action === 'zero' ? 'zero' : 'deduct'
  return {
    mode: 'per_option',
    correct_points: Number.isFinite(correct) && correct > 0 ? Math.round(correct * 100) / 100 : 1,
    wrong_penalty: Number.isFinite(wrong) && wrong >= 0 ? Math.round(wrong * 100) / 100 : 1,
    wrong_action: wrongAction,
  }
}

export function buildDefaultTierScores(points: number, answerCount: number): Record<string, number> {
  const maxCents = Math.max(0, toCents(points))
  const total = Math.max(2, Math.min(7, Math.round(answerCount || 3)))
  const scores: Record<string, number> = {}
  for (let k = 1; k < total; k += 1) {
    const cents = Math.floor((maxCents * k * 2 + total) / (2 * total))
    scores[String(k)] = cents / 100
  }
  return scores
}

export function defaultRuleForMode(mode: ObjectiveRuleMode, points: number, answerCount?: number): ObjectiveRule {
  const safePoints = Number.isFinite(points) && points > 0 ? points : 6
  if (mode === 'exact') return { mode: 'exact' }
  if (mode === 'any_of') return { mode: 'any_of' }
  if (mode === 'proportional') return { mode: 'proportional', rounding: 'exact' }
  if (mode === 'tiered') {
    const count = answerCount && answerCount >= 2 ? answerCount : 3
    return { mode: 'tiered', scores: buildDefaultTierScores(safePoints, count) }
  }
  if (mode === 'partial') {
    return { mode: 'partial', partial_points: Math.round((safePoints / 2) * 100) / 100 }
  }
  const divisor = answerCount && answerCount > 0 ? answerCount : 0
  const correctPoints = divisor > 0
    ? Math.max(0.01, Math.round((safePoints / divisor) * 100) / 100)
    : Math.min(safePoints, 2)
  return {
    mode: 'per_option',
    correct_points: correctPoints,
    wrong_penalty: 0,
    wrong_action: 'zero',
  }
}

export function scoreObjectiveCents(
  selected: string[],
  answer: string[],
  points: number,
  rawRule?: Record<string, unknown> | null,
): number {
  const rule = normalizeObjectiveRule(rawRule)
  const maximum = Math.max(0, toCents(points))
  const selectedSet = new Set(selected)
  const answerSet = new Set(answer)

  let exactMatch = selectedSet.size === answerSet.size
  if (exactMatch) {
    for (const item of selectedSet) {
      if (!answerSet.has(item)) {
        exactMatch = false
        break
      }
    }
  }

  let correctCount = 0
  let wrongCount = 0
  for (const item of selectedSet) {
    if (answerSet.has(item)) correctCount += 1
    else wrongCount += 1
  }

  if (rule.mode === 'exact') {
    return answerSet.size > 0 && exactMatch ? maximum : 0
  }
  if (rule.mode === 'any_of') {
    return answerSet.size > 0 && selectedSet.size === 1 && correctCount === 1 ? maximum : 0
  }
  if (rule.mode === 'partial') {
    if (!answerSet.size || !selectedSet.size || wrongCount > 0) return 0
    if (exactMatch) return maximum
    return Math.min(maximum, Math.max(0, toCents(rule.partial_points ?? 0)))
  }
  if (rule.mode === 'proportional') {
    if (!answerSet.size || !selectedSet.size || wrongCount > 0) return 0
    if (exactMatch) return maximum
    const num = maximum * correctCount
    const den = answerSet.size
    const rounding = rule.rounding || 'exact'
    let result = 0
    if (rounding === 'exact') {
      result = Math.floor((num * 2 + den) / (2 * den))
    } else if (rounding === 'floor_half') {
      result = Math.floor(num / (den * 50)) * 50
    } else if (rounding === 'floor_int') {
      result = Math.floor(num / (den * 100)) * 100
    } else if (rounding === 'round_half') {
      result = Math.floor((num * 2 + den * 50) / (2 * den * 50)) * 50
    } else {
      result = Math.floor((num * 2 + den * 100) / (2 * den * 100)) * 100
    }
    return Math.max(0, Math.min(maximum, result))
  }
  if (rule.mode === 'tiered') {
    if (!answerSet.size || !selectedSet.size || wrongCount > 0) return 0
    if (exactMatch) return maximum
    const rawTier = rule.scores?.[String(correctCount)]
    if (rawTier === undefined || rawTier === null) return 0
    return Math.max(0, Math.min(maximum, toCents(rawTier)))
  }
  if (rule.wrong_action === 'zero' && wrongCount > 0) return 0
  const gained = correctCount * toCents(rule.correct_points ?? 1) - wrongCount * toCents(rule.wrong_penalty ?? 1)
  return Math.max(0, Math.min(maximum, gained))
}

export function scoreObjectiveLocal(
  selected: string[],
  answer: string[],
  points: number,
  rawRule?: Record<string, unknown> | null,
): number {
  return scoreObjectiveCents(selected, answer, points, rawRule) / 100
}

export function formatRuleSummary(rawRule?: Record<string, unknown> | null, points?: number): string {
  const rule = normalizeObjectiveRule(rawRule)
  if (rule.mode === 'any_of') {
    const fullNote = typeof points === 'number' && points > 0 ? `得 ${formatScoreValue(points)} 分` : '得满分'
    return `异常模式：单选任意一个标准答案${fullNote}，多涂、错涂或留空零分`
  }
  if (rule.mode === 'proportional') {
    const roundingMeta = PROPORTIONAL_ROUNDING_OPTIONS.find(item => item.value === (rule.rounding || 'exact'))
    const suffix = rule.rounding && rule.rounding !== 'exact' && roundingMeta ? `（${roundingMeta.shortLabel}）` : ''
    return `按正确选项比例给分${suffix}，错选零分`
  }
  if (rule.mode === 'tiered') {
    const entries = Object.entries(rule.scores || {}).sort((a, b) => Number(a[0]) - Number(b[0]))
    if (!entries.length) return '按选对数分档给分（未设部分分），错选零分'
    const parts = entries.map(([count, score]) => `对${count}项得${formatScoreValue(score)}分`)
    const fullNote = typeof points === 'number' && points > 0 ? `，全对${formatScoreValue(points)}分` : ''
    return `分档给分：${parts.join('、')}${fullNote}，错选零分`
  }
  if (rule.mode === 'partial') {
    return `漏选得 ${formatScoreValue(rule.partial_points ?? 0)} 分，错选零分`
  }
  if (rule.mode === 'per_option') {
    const wrong =
      rule.wrong_action === 'zero'
        ? '错选整题零分'
        : `每个错选扣 ${formatScoreValue(rule.wrong_penalty ?? 1)} 分`
    return `每选对得 ${formatScoreValue(rule.correct_points ?? 1)} 分，${wrong}`
  }
  return '全对得分'
}

export function formatRuleShortTag(rawRule?: Record<string, unknown> | null): { label: string; color: string } {
  const rule = normalizeObjectiveRule(rawRule)
  if (rule.mode === 'any_of') return { label: '异常多答', color: 'orange' }
  if (rule.mode === 'proportional') return { label: '按比例', color: 'blue' }
  if (rule.mode === 'tiered') return { label: '分档', color: 'purple' }
  if (rule.mode === 'partial') return { label: `漏选${formatScoreValue(rule.partial_points ?? 0)}`, color: 'cyan' }
  if (rule.mode === 'per_option') return { label: `每项${formatScoreValue(rule.correct_points ?? 1)}`, color: 'geekblue' }
  return { label: '全对', color: 'default' }
}

function buildGroupForAnswer(
  key: string,
  title: string,
  answer: string[],
  optionsCount: number,
  points: number,
  rule: ObjectiveRule,
  assumed: boolean,
): ScoringCaseGroup {
  const safeMax = Math.max(0.01, points)
  const letters = ANSWER_LETTERS.slice(0, Math.max(3, Math.min(7, optionsCount)))
  const wrongLetter = letters.find(ch => !answer.includes(ch))
  const scenarios: ScoringScenario[] = []

  if (rule.mode === 'any_of') {
    for (const ch of answer) {
      const score = scoreObjectiveLocal([ch], answer, points, rule)
      scenarios.push({
        key: `${key}-any-${ch}`,
        label: `选 ${ch}（命中任一答案）`,
        selected: [ch],
        score,
        ratio: Math.min(1, Math.max(0, score / safeMax)),
        tone: score >= points ? 'full' : score > 0 ? 'partial' : 'zero',
      })
    }
    if (answer.length > 1) {
      const multiSample = answer.slice(0, 2)
      const multiScore = scoreObjectiveLocal(multiSample, answer, points, rule)
      scenarios.push({
        key: `${key}-multi`,
        label: `多涂（${multiSample.join('')}）`,
        selected: multiSample,
        score: multiScore,
        ratio: Math.min(1, Math.max(0, multiScore / safeMax)),
        tone: multiScore > 0 ? 'partial' : 'zero',
      })
    }
    if (wrongLetter) {
      const wrongScore = scoreObjectiveLocal([wrongLetter], answer, points, rule)
      scenarios.push({
        key: `${key}-wrong`,
        label: `错选（${wrongLetter}）`,
        selected: [wrongLetter],
        score: wrongScore,
        ratio: Math.min(1, Math.max(0, wrongScore / safeMax)),
        tone: wrongScore > 0 ? 'partial' : 'zero',
      })
    }
    scenarios.push({
      key: `${key}-empty`,
      label: '未填涂',
      selected: [],
      score: 0,
      ratio: 0,
      tone: 'zero',
    })
    return { key, title, answer, assumed, scenarios }
  }

  for (let k = 1; k < answer.length; k += 1) {
    const selected = answer.slice(0, k)
    const score = scoreObjectiveLocal(selected, answer, points, rule)
    scenarios.push({
      key: `${key}-partial-${k}`,
      label: `选对 ${k} 项（${selected.join('')}）`,
      selected,
      score,
      ratio: Math.min(1, Math.max(0, score / safeMax)),
      tone: score >= points ? 'full' : score > 0 ? 'partial' : 'zero',
    })
  }

  const fullScore = scoreObjectiveLocal(answer, answer, points, rule)
  scenarios.push({
    key: `${key}-full`,
    label: `全对（${answer.join('')}）`,
    selected: answer,
    score: fullScore,
    ratio: Math.min(1, Math.max(0, fullScore / safeMax)),
    tone: fullScore >= points ? 'full' : fullScore > 0 ? 'partial' : 'zero',
  })

  if (wrongLetter) {
    const wrongSample = answer.length > 1 ? [answer[0], wrongLetter] : [wrongLetter]
    const wrongScore = scoreObjectiveLocal(wrongSample, answer, points, rule)
    scenarios.push({
      key: `${key}-wrong`,
      label: `含错选（${wrongSample.join('')}）`,
      selected: wrongSample,
      score: wrongScore,
      ratio: Math.min(1, Math.max(0, wrongScore / safeMax)),
      tone: wrongScore > 0 ? 'partial' : 'zero',
    })
  }

  scenarios.push({
    key: `${key}-empty`,
    label: '未填涂',
    selected: [],
    score: 0,
    ratio: 0,
    tone: 'zero',
  })

  return { key, title, answer, assumed, scenarios }
}

export function buildScoringCaseGroups(
  points: number,
  optionsCount: number,
  answer: string[],
  rawRule?: Record<string, unknown> | null,
): ScoringCaseGroup[] {
  const rule = normalizeObjectiveRule(rawRule)
  const letters = ANSWER_LETTERS.slice(0, Math.max(3, Math.min(7, optionsCount)))
  const cleanAnswer = answer.filter(a => letters.includes(a as (typeof ANSWER_LETTERS)[number]))
  if (cleanAnswer.length > 0) {
    const label = rule.mode === 'any_of' && cleanAnswer.length > 1
      ? `按当前异常答案 ${cleanAnswer.join('/')}（任选其一给分）`
      : `按当前答案 ${cleanAnswer.join('')}（${cleanAnswer.length} 项）`
    return [
      buildGroupForAnswer(
        'actual',
        label,
        cleanAnswer,
        optionsCount,
        points,
        rule,
        false,
      ),
    ]
  }
  if (rule.mode === 'any_of') {
    const assumedAnswer = letters.slice(0, Math.min(2, letters.length))
    return [
      buildGroupForAnswer(
        'assumed-any-2',
        `示例：若设置 ${assumedAnswer.join('/')} 任一给分`,
        assumedAnswer,
        optionsCount,
        points,
        rule,
        true,
      ),
    ]
  }
  const counts = [2, 3, 4].filter(n => n <= letters.length)
  return counts.map(n => {
    const assumedAnswer = letters.slice(0, n)
    return buildGroupForAnswer(
      `assumed-${n}`,
      `若为 ${n} 个答案（如 ${assumedAnswer.join('')}）`,
      assumedAnswer,
      optionsCount,
      points,
      rule,
      true,
    )
  })
}

export function getRuleWarnings(
  points: number,
  answer: string[],
  rawRule?: Record<string, unknown> | null,
): string[] {
  const rule = normalizeObjectiveRule(rawRule)
  const warnings: string[] = []
  if (!Number.isFinite(points) || points <= 0) return warnings

  if (rule.mode === 'per_option') {
    const correctPoints = rule.correct_points ?? 1
    if (answer.length > 0) {
      const fullByOption = Math.round(answer.length * correctPoints * 100) / 100
      if (fullByOption < points) {
        warnings.push(`当前按每项 ${formatScoreValue(correctPoints)} 分计算，选全 ${answer.length} 个答案仅得 ${formatScoreValue(fullByOption)} 分，低于题目满分 ${formatScoreValue(points)} 分。`)
      }
    } else {
      warnings.push(`若试题存在不同答案数量（如 2 答案与 3 答案），固定每项 ${formatScoreValue(correctPoints)} 分可能导致部分题全对却不满 ${formatScoreValue(points)} 分；建议改用「按比例给分」。`)
    }
  }

  if (rule.mode === 'tiered') {
    const entries = Object.entries(rule.scores || {}).sort((a, b) => Number(a[0]) - Number(b[0]))
    let prev = -1
    let nonIncreasing = false
    let exceeds = false
    for (const [, val] of entries) {
      if (val > points) exceeds = true
      if (val < prev) nonIncreasing = true
      prev = val
    }
    if (exceeds) {
      warnings.push(`存在高于满分 ${formatScoreValue(points)} 分的档位，实际判分时将以满分 ${formatScoreValue(points)} 分为上限。`)
    }
    if (nonIncreasing) {
      warnings.push('选对更多选项的分档分值低于较少选项，请确认是否符合预期。')
    }
  }

  return warnings
}
