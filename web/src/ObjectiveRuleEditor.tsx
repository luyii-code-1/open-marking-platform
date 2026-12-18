import { useEffect, useMemo, useState } from 'react'
import { ArrowRightOutlined } from '@ant-design/icons'
import { Alert, InputNumber, Modal, Select, Space, Switch, Tag, Typography } from 'antd'
import { Button } from './Button'
import {
  PROPORTIONAL_ROUNDING_OPTIONS,
  buildDefaultTierScores,
  buildScoringCaseGroups,
  defaultRuleForMode,
  formatRuleSummary,
  formatScoreValue,
  getRuleWarnings,
  normalizeObjectiveRule,
  scoreObjectiveLocal,
  type ObjectiveRule,
  type ObjectiveRuleMode,
  type ProportionalRounding,
} from './objectiveScoring'

const { Text } = Typography

const ANSWER_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G'] as const

const SINGLE_MODE_CARDS: {
  mode: ObjectiveRuleMode
  title: string
  badge?: string
  desc: string
}[] = [
  {
    mode: 'exact',
    title: '标准单选（唯一答案）',
    desc: '与唯一标准答案一致得满分，多涂或错选 0 分',
  },
  {
    mode: 'any_of',
    title: '异常模式（多答案任一给分）',
    badge: '异常多答',
    desc: '允许设置多个可接受答案，单选其中任意一个即得满分；多涂或错选 0 分',
  },
]

const MODE_CARDS: {
  mode: ObjectiveRuleMode
  title: string
  badge?: string
  desc: string
}[] = [
  {
    mode: 'proportional',
    title: '按比例给分',
    badge: '新高考多选',
    desc: '全对满分，漏选按选对占比给分，错选 0 分',
  },
  {
    mode: 'tiered',
    title: '按选对数分档',
    desc: '自定义选对 1 个、2 个…各得几分，错选 0 分',
  },
  {
    mode: 'partial',
    title: '漏选固定分',
    desc: '少选统一给固定分，错选 0 分',
  },
  {
    mode: 'exact',
    title: '全对得分',
    desc: '完全一致得满分，少选或错选均 0 分',
  },
  {
    mode: 'per_option',
    title: '逐项加减分',
    desc: '按选对与选错选项数计分（支持扣分）',
  },
]

type ObjectiveRuleEditorProps = {
  value?: Record<string, unknown> | null
  points: number
  optionsCount?: number
  answer?: string[]
  questionType?: 'single' | 'multiple'
  readOnly?: boolean
  compact?: boolean
  onChange: (rule: ObjectiveRule) => void
}

export function ObjectiveRuleEditor({
  value,
  points,
  optionsCount = 4,
  answer = [],
  questionType = 'multiple',
  readOnly = false,
  compact = false,
  onChange,
}: ObjectiveRuleEditorProps) {
  const safePoints = Number.isFinite(points) && points > 0 ? points : 6
  const safeOptions = Math.max(3, Math.min(7, Math.round(optionsCount || 4)))
  const letters = ANSWER_LETTERS.slice(0, safeOptions)
  const cleanAnswer = useMemo(
    () => answer.filter(a => letters.includes(a as (typeof ANSWER_LETTERS)[number])),
    [answer, safeOptions],
  )
  const rule = useMemo(() => normalizeObjectiveRule(value), [value])
  const [singleExpanded, setSingleExpanded] = useState(false)
  const [simAssumedCount, setSimAssumedCount] = useState<number>(() => Math.min(3, safeOptions))
  const [simSelected, setSimSelected] = useState<string[]>([])

  const effectiveSimAnswer = useMemo(() => {
    if (cleanAnswer.length > 0) return cleanAnswer
    const count = Math.max(2, Math.min(safeOptions, simAssumedCount))
    return letters.slice(0, count)
  }, [cleanAnswer, simAssumedCount, safeOptions])

  useEffect(() => {
    setSimSelected(prev => {
      const next = prev.filter(ch => letters.includes(ch as (typeof ANSWER_LETTERS)[number]))
      if (next.length > 0) return next
      return effectiveSimAnswer.slice(0, 1)
    })
  }, [safeOptions, cleanAnswer.join('')])

  const tierAnswerTotal = useMemo(() => {
    if (cleanAnswer.length >= 2) return cleanAnswer.length
    const existingKeys = Object.keys(rule.scores || {}).map(Number).filter(n => n >= 1 && n < safeOptions)
    const maxKey = existingKeys.length ? Math.max(...existingKeys) : 0
    return Math.min(safeOptions, Math.max(3, maxKey + 1))
  }, [cleanAnswer.length, rule.scores, safeOptions])

  const tierCounts = useMemo(
    () => Array.from({ length: Math.max(1, tierAnswerTotal - 1) }, (_, idx) => idx + 1),
    [tierAnswerTotal],
  )

  const caseGroups = useMemo(
    () => buildScoringCaseGroups(safePoints, safeOptions, cleanAnswer, rule),
    [safePoints, safeOptions, cleanAnswer, rule],
  )
  const warnings = useMemo(
    () => getRuleWarnings(safePoints, cleanAnswer, rule),
    [safePoints, cleanAnswer, rule],
  )

  if (questionType === 'single' && rule.mode === 'exact' && !singleExpanded) {
    return (
      <div className="obj-rule-single-bar">
        <div className="obj-rule-single-info">
          <Text strong style={{ fontSize: 13 }}>标准单选（唯一答案）</Text>
          <Text type="secondary" style={{ fontSize: 12 }}>默认与标准答案一致得满分 {formatScoreValue(safePoints)} 分</Text>
        </div>
        {!readOnly && (
          <Space size={10} wrap>
            <Space size={6}>
              <Switch
                size="small"
                checked={false}
                onChange={checked => {
                  if (checked) onChange({ mode: 'any_of' })
                }}
                aria-label="开启单选题异常模式"
              />
              <Text style={{ fontSize: 12 }}>异常多答模式</Text>
            </Space>
            <Button size="small" type="link" style={{ paddingInline: 0 }} onClick={() => setSingleExpanded(true)}>
              展开规则
            </Button>
          </Space>
        )}
      </div>
    )
  }

  function handleSelectMode(nextMode: ObjectiveRuleMode) {
    if (readOnly || nextMode === rule.mode) return
    onChange(defaultRuleForMode(nextMode, safePoints, cleanAnswer.length || undefined))
  }

  function updateTierScore(count: number, scoreValue: number | null) {
    if (readOnly) return
    const nextScores: Record<string, number> = { ...(rule.scores || {}) }
    if (scoreValue === null || !Number.isFinite(scoreValue)) {
      delete nextScores[String(count)]
    } else {
      nextScores[String(count)] = Math.max(0, Math.round(scoreValue * 100) / 100)
    }
    onChange({ mode: 'tiered', scores: nextScores })
  }

  function fillTierProportionally() {
    if (readOnly) return
    onChange({
      mode: 'tiered',
      scores: buildDefaultTierScores(safePoints, tierAnswerTotal),
    })
  }

  const simScore = scoreObjectiveLocal(simSelected, effectiveSimAnswer, safePoints, rule)

  const visibleCards = questionType === 'single' ? SINGLE_MODE_CARDS : MODE_CARDS

  return (
    <div className={`obj-rule-editor${compact ? ' is-compact' : ''}`}>
      <div className="obj-rule-cards" role="radiogroup" aria-label={questionType === 'single' ? '单选题给分方式' : '多选题给分方式'}>
        {visibleCards.map(card => {
          const active = rule.mode === card.mode
          return (
            <button
              key={card.mode}
              type="button"
              role="radio"
              aria-checked={active}
              disabled={readOnly}
              className={`obj-rule-card${active ? ' is-active' : ''}`}
              onClick={() => handleSelectMode(card.mode)}
            >
              <div className="obj-rule-card-head">
                <span className="obj-rule-card-title">{card.title}</span>
                {card.badge && (
                  <Tag color={active ? (card.mode === 'any_of' ? 'orange' : 'blue') : 'default'} style={{ marginInlineEnd: 0, fontSize: 11, lineHeight: '16px', paddingInline: 5 }}>
                    {card.badge}
                  </Tag>
                )}
              </div>
              <span className="obj-rule-card-desc">{card.desc}</span>
            </button>
          )
        })}
      </div>

      {rule.mode === 'any_of' && (
        <div className="obj-rule-config-box">
          <Text style={{ fontSize: 12.5, fontWeight: 500 }}>单选题异常多答案规则</Text>
          <Text type="secondary" style={{ fontSize: 12 }}>
            开启后本题可设置多个可接受答案（如 A、C 或全部选项）。考生单选其中任意 1 项即得满分 {formatScoreValue(safePoints)} 分；同时填涂多项、错涂或未填涂得 0 分。
          </Text>
        </div>
      )}

      {rule.mode === 'proportional' && (
        <div className="obj-rule-config-box">
          <div className="obj-rule-config-row">
            <Text style={{ fontSize: 12.5, fontWeight: 500 }}>小数取整方式</Text>
            <Select<ProportionalRounding>
              size="small"
              disabled={readOnly}
              value={rule.rounding || 'exact'}
              options={PROPORTIONAL_ROUNDING_OPTIONS.map(opt => ({ value: opt.value, label: opt.label }))}
              onChange={rounding => onChange({ mode: 'proportional', rounding })}
              style={{ width: '100%' }}
            />
          </div>
          <Text type="secondary" style={{ fontSize: 12 }}>
            公式：漏选无错选时按「满分 × 选对数 ÷ 标准答案数」自动计算；有错选或未填涂得 0 分。
          </Text>
        </div>
      )}

      {rule.mode === 'tiered' && (
        <div className="obj-rule-config-box">
          <div className="obj-rule-tier-head">
            <Text style={{ fontSize: 12.5, fontWeight: 500 }}>
              分档得分（无错选时生效{cleanAnswer.length >= 2 ? ` · 本题 ${cleanAnswer.length} 个答案` : ''}）
            </Text>
            {!readOnly && (
              <Button size="small" type="link" style={{ paddingInline: 0, height: 'auto' }} onClick={fillTierProportionally}>
                按比例一键填充
              </Button>
            )}
          </div>
          <div className="obj-rule-tier-list">
            {tierCounts.map(count => {
              const val = rule.scores?.[String(count)] ?? 0
              const pct = Math.min(100, Math.max(0, (val / safePoints) * 100))
              return (
                <div key={count} className="obj-rule-tier-row">
                  <span className="obj-rule-tier-label">选对 {count} 项</span>
                  <InputNumber
                    size="small"
                    aria-label={`选对${count}项得分`}
                    min={0}
                    max={safePoints}
                    precision={2}
                    disabled={readOnly}
                    value={val}
                    addonAfter="分"
                    style={{ width: 112 }}
                    onChange={next => updateTierScore(count, next)}
                  />
                  <div className="obj-rule-bar-track" aria-hidden="true">
                    <div className="obj-rule-bar-fill is-partial" style={{ width: `${pct}%` }} />
                  </div>
                </div>
              )
            })}
            <div className="obj-rule-tier-row is-fixed">
              <span className="obj-rule-tier-label">全部选对</span>
              <span className="obj-rule-tier-fixed-val">{formatScoreValue(safePoints)} 分</span>
              <div className="obj-rule-bar-track" aria-hidden="true">
                <div className="obj-rule-bar-fill is-full" style={{ width: '100%' }} />
              </div>
            </div>
            <div className="obj-rule-tier-row is-fixed">
              <span className="obj-rule-tier-label">含错选项</span>
              <span className="obj-rule-tier-fixed-val is-zero">0 分</span>
              <div className="obj-rule-bar-track" aria-hidden="true" />
            </div>
          </div>
        </div>
      )}

      {rule.mode === 'partial' && (
        <div className="obj-rule-config-box">
          <div className="obj-rule-partial-row">
            <Text style={{ fontSize: 12.5, fontWeight: 500 }}>漏选固定得分</Text>
            <InputNumber
              size="small"
              aria-label="漏选所得分"
              min={0}
              max={safePoints}
              precision={2}
              disabled={readOnly}
              value={rule.partial_points ?? 0}
              addonAfter="分"
              style={{ width: 120 }}
              onChange={val => onChange({ mode: 'partial', partial_points: val ?? 0 })}
            />
            {!readOnly && (
              <Space size={4}>
                <Button size="small" onClick={() => onChange({ mode: 'partial', partial_points: Math.round((safePoints / 2) * 100) / 100 })}>
                  一半
                </Button>
                <Button size="small" onClick={() => onChange({ mode: 'partial', partial_points: Math.round((safePoints / 3) * 100) / 100 })}>
                  1/3
                </Button>
              </Space>
            )}
          </div>
          <Text type="secondary" style={{ fontSize: 12 }}>
            无论漏选 1 个还是多个，只要无错选均给此固定分；若需按选对数量给不同分，请选「按比例给分」或「按选对数分档」。
          </Text>
        </div>
      )}

      {rule.mode === 'per_option' && (
        <div className="obj-rule-config-box">
          <div className="obj-rule-per-grid">
            <label>
              <span>每个正确选项得分</span>
              <InputNumber
                size="small"
                min={0.01}
                precision={2}
                disabled={readOnly}
                value={rule.correct_points ?? 1}
                onChange={val => onChange({ ...rule, mode: 'per_option', correct_points: val ?? 1 })}
              />
            </label>
            <label>
              <span>错选处理</span>
              <Select
                size="small"
                disabled={readOnly}
                value={rule.wrong_action || 'deduct'}
                options={[
                  { label: '按错选数量扣分', value: 'deduct' },
                  { label: '出现错选整题归零', value: 'zero' },
                ]}
                onChange={wrong_action => onChange({ ...rule, mode: 'per_option', wrong_action })}
              />
            </label>
            {rule.wrong_action !== 'zero' && (
              <label>
                <span>每个错选扣分</span>
                <InputNumber
                  size="small"
                  min={0}
                  precision={2}
                  disabled={readOnly}
                  value={rule.wrong_penalty ?? 1}
                  onChange={val => onChange({ ...rule, mode: 'per_option', wrong_penalty: val ?? 0 })}
                />
              </label>
            )}
          </div>
        </div>
      )}

      {warnings.map((msg, idx) => (
        <Alert key={idx} type="warning" showIcon message={msg} style={{ paddingBlock: 6 }} />
      ))}

      <div className="obj-rule-preview">
        <div className="obj-rule-preview-head">
          <Text strong style={{ fontSize: 12.5 }}>情景得分一览</Text>
          <Text type="secondary" style={{ fontSize: 11.5 }}>{formatRuleSummary(rule, safePoints)}</Text>
        </div>
        <div className="obj-rule-matrix">
          {caseGroups.map(group => (
            <div key={group.key} className="obj-rule-matrix-group">
              <div className="obj-rule-matrix-title">{group.title}</div>
              <div className="obj-rule-matrix-rows">
                {group.scenarios.map(item => (
                  <div key={item.key} className="obj-rule-matrix-row">
                    <span className="obj-rule-scenario-name">{item.label}</span>
                    <div className="obj-rule-bar-track" aria-hidden="true">
                      <div
                        className={`obj-rule-bar-fill is-${item.tone}`}
                        style={{ width: `${Math.round(item.ratio * 100)}%` }}
                      />
                    </div>
                    <span className={`obj-rule-score-badge is-${item.tone}`}>
                      {formatScoreValue(item.score)} 分
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>

        {!compact && (
          <div className="obj-rule-sim">
            <div className="obj-rule-sim-head">
              <Text strong style={{ fontSize: 12 }}>点击模拟学生作答</Text>
              {cleanAnswer.length === 0 && (
                <Space size={4}>
                  <Text type="secondary" style={{ fontSize: 11.5 }}>假设答案：</Text>
                  {[2, 3, 4].filter(n => n <= safeOptions).map(n => (
                    <Button
                      key={n}
                      size="small"
                      type={effectiveSimAnswer.length === n ? 'primary' : 'default'}
                      style={{ height: 22, paddingInline: 6, fontSize: 11.5 }}
                      onClick={() => setSimAssumedCount(n)}
                    >
                      {letters.slice(0, n).join('')}
                    </Button>
                  ))}
                </Space>
              )}
            </div>
            <div className="obj-rule-sim-body">
              <Space size={4} wrap>
                {letters.map(ch => {
                  const chosen = simSelected.includes(ch)
                  const isRight = effectiveSimAnswer.includes(ch)
                  return (
                    <Button
                      key={ch}
                      size="small"
                      type={chosen ? 'primary' : 'default'}
                      danger={chosen && !isRight}
                      onClick={() =>
                        setSimSelected(prev =>
                          prev.includes(ch) ? prev.filter(item => item !== ch) : [...prev, ch].sort(),
                        )
                      }
                    >
                      {ch}
                    </Button>
                  )
                })}
              </Space>
              <span className="obj-rule-sim-result">
                标准答案 <b>{rule.mode === 'any_of' && effectiveSimAnswer.length > 1 ? `${effectiveSimAnswer.join('/')}（任一）` : effectiveSimAnswer.join('')}</b> · 学生选{' '}
                <b>{simSelected.length ? simSelected.join('') : '空白'}</b> <ArrowRightOutlined />{' '}
                <Tag
                  color={simScore >= safePoints ? 'green' : simScore > 0 ? 'blue' : 'default'}
                  style={{ marginInlineEnd: 0, fontWeight: 600 }}
                >
                  {formatScoreValue(simScore)} / {formatScoreValue(safePoints)} 分
                </Tag>
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

export function ObjectiveRuleModal({
  open,
  title,
  initialRule,
  points,
  optionsCount = 4,
  answer = [],
  questionType = 'multiple',
  confirmLoading = false,
  onCancel,
  onConfirm,
}: {
  open: boolean
  title: string
  initialRule?: Record<string, unknown> | null
  points: number
  optionsCount?: number
  answer?: string[]
  questionType?: 'single' | 'multiple'
  confirmLoading?: boolean
  onCancel: () => void
  onConfirm: (rule: ObjectiveRule) => void | Promise<void>
}) {
  const [draft, setDraft] = useState<ObjectiveRule>(() => normalizeObjectiveRule(initialRule))

  useEffect(() => {
    if (open) {
      setDraft(normalizeObjectiveRule(initialRule))
    }
  }, [open, initialRule])

  return (
    <Modal
      title={title}
      open={open}
      width={660}
      confirmLoading={confirmLoading}
      okText="应用规则"
      onCancel={() => !confirmLoading && window.confirm('确定取消计分规则设置？本次修改将不会保存。') && onCancel()}
      onOk={() => void onConfirm(draft)}
    >
      <ObjectiveRuleEditor
        value={draft}
        points={points}
        optionsCount={optionsCount}
        answer={answer}
        questionType={questionType}
        onChange={setDraft}
      />
    </Modal>
  )
}
