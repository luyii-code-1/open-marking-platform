import { useMemo, useState } from 'react'
import {
  ArrowDownOutlined,
  ArrowUpOutlined,
  DeleteOutlined,
  MergeCellsOutlined,
  PlusOutlined,
  SplitCellsOutlined,
} from '@ant-design/icons'
import { Alert, Button as AntButton, Input, InputNumber, Select, Space, Tag, Tooltip, Typography } from 'antd'
import type { QuestionNumber, ScoringPoint } from './api'

const { Text } = Typography

const STEP_OPTIONS = [
  { label: '0.5分', value: 0.5 },
  { label: '1分', value: 1 },
  { label: '0.1分', value: 0.1 },
  { label: '0.25分', value: 0.25 },
  { label: '2分', value: 2 },
]

type LabelStyle = 'paren' | 'full_paren' | 'circle' | 'blank'

const CIRCLE_CHARS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩', '⑪', '⑫', '⑬', '⑭', '⑮', '⑯', '⑰', '⑱', '⑲', '⑳']

function makeLabel(index: number, style: LabelStyle): string {
  switch (style) {
    case 'full_paren':
      return `（${index + 1}）`
    case 'circle':
      return CIRCLE_CHARS[index] || `(${index + 1})`
    case 'blank':
      return `第${index + 1}空`
    case 'paren':
    default:
      return `(${index + 1})`
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function gcdCents(a: number, b: number): number {
  let x = Math.abs(Math.round(a))
  let y = Math.abs(Math.round(b))
  while (y) {
    const t = x % y
    x = y
    y = t
  }
  return x || 50
}

export function summarizeScoringPoints(pointsList: ScoringPoint[], fallbackStep = 0.5): { totalPoints: number; step: number } {
  const totalCents = pointsList.reduce((sum, sp) => sum + Math.round((Number(sp.max_points) || 0) * 100), 0)
  const steps = pointsList.map(sp => Math.round((Number(sp.step ?? fallbackStep) || 0.5) * 100)).filter(v => v > 0)
  let stepCents = steps.length ? steps.reduce((acc, v) => gcdCents(acc, v)) : Math.round(fallbackStep * 100)
  if (stepCents <= 0 || (totalCents > 0 && totalCents % stepCents !== 0)) {
    stepCents = totalCents % 50 === 0 ? 50 : totalCents % 100 === 0 ? 100 : 1
  }
  return {
    totalPoints: Math.round(totalCents) / 100,
    step: Math.round(stepCents) / 100,
  }
}

export function validateScoringPoints(items: ScoringPoint[] | undefined, fallbackStep = 0.5): string[] {
  if (!items?.length) return []
  const errors: string[] = []
  const seenLabels = new Map<string, number>()
  items.forEach((sp, idx) => {
    const label = (sp.label || '').trim()
    if (!label) {
      errors.push(`第 ${idx + 1} 个得分点名称不能为空`)
    } else {
      const prev = seenLabels.get(label)
      if (prev !== undefined) {
        errors.push(`得分点名称“${label}”与第 ${prev + 1} 项重复`)
      } else {
        seenLabels.set(label, idx)
      }
    }
    const maxCents = Math.round((Number(sp.max_points) || 0) * 100)
    const stepCents = Math.round((Number(sp.step ?? fallbackStep) || 0.5) * 100)
    if (maxCents <= 0) {
      errors.push(`得分点“${label || idx + 1}”满分必须大于 0`)
    } else if (stepCents <= 0 || maxCents % stepCents !== 0) {
      errors.push(`得分点“${label || idx + 1}”满分（${sp.max_points}）不能被步长（${sp.step ?? fallbackStep}）整除`)
    }
  })
  return errors
}

function splitEqually(total: number, labels: string[], step = 0.5): ScoringPoint[] {
  const n = Math.max(1, labels.length)
  const stepCents = Math.max(1, Math.round(step * 100))
  const totalCents = Math.max(n * stepCents, Math.round(total * 100))
  const alignedUnits = Math.max(n, Math.round(totalCents / stepCents))
  const baseUnits = Math.floor(alignedUnits / n)
  let rem = alignedUnits - baseUnits * n
  return labels.map((label, idx) => {
    const extra = rem > 0 ? 1 : 0
    if (rem > 0) rem -= 1
    const maxPts = Math.max(round2(stepCents / 100), round2(((baseUnits + extra) * stepCents) / 100))
    return {
      id: `sp-${Date.now().toString(36)}-${idx + 1}-${Math.random().toString(36).slice(2, 6)}`,
      label,
      max_points: maxPts,
      step,
    }
  })
}

function detectSplitParts(label: string): string[] | null {
  const clean = label.trim()
  if (!clean) return null
  const tokens = clean.match(/\([^()]+\)|（[^（）]+）|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]|第\d+空/g)
  if (tokens && tokens.length >= 2 && tokens.join('') === clean.replace(/\s+/g, '')) {
    return tokens
  }
  return null
}

export function ScoringPointsEditor({
  value,
  questionPoints,
  questionNumber,
  defaultStep = 0.5,
  disabled = false,
  onChange,
}: {
  value: ScoringPoint[] | undefined
  questionPoints: number
  questionNumber?: QuestionNumber
  defaultStep?: number
  disabled?: boolean
  onChange: (next: ScoringPoint[] | undefined) => void
}) {
  const [genCount, setGenCount] = useState<number>(3)
  const [genStyle, setGenStyle] = useState<LabelStyle>('paren')
  const items = value || []
  const sum = round2(items.reduce((s, it) => s + (Number(it.max_points) || 0), 0))
  const issues = useMemo(() => validateScoringPoints(items, defaultStep), [items, defaultStep])

  const labelCounts = useMemo(() => {
    const map = new Map<string, number>()
    for (const sp of items) {
      const k = (sp.label || '').trim()
      if (k) map.set(k, (map.get(k) || 0) + 1)
    }
    return map
  }, [items])

  const updateItem = (idx: number, patch: Partial<ScoringPoint>) => {
    onChange(items.map((it, i) => (i === idx ? { ...it, ...patch } : it)))
  }

  const addOneAt = (insertIdx?: number) => {
    const nextIdx = items.length + 1
    const remaining = round2(Math.max(1, questionPoints - sum))
    const newItem: ScoringPoint = {
      id: `sp-${Date.now().toString(36)}-${nextIdx}-${Math.random().toString(36).slice(2, 6)}`,
      label: `(${nextIdx})`,
      max_points: items.length ? 2 : remaining,
      step: defaultStep,
    }
    if (insertIdx === undefined) {
      onChange([...items, newItem])
    } else {
      const next = [...items]
      next.splice(insertIdx + 1, 0, newItem)
      onChange(next)
    }
  }

  const mergeWithNext = (idx: number) => {
    if (idx < 0 || idx >= items.length - 1) return
    const cur = items[idx]
    const nxt = items[idx + 1]
    const merged: ScoringPoint = {
      id: cur.id,
      label: `${cur.label}${nxt.label}`,
      max_points: round2((Number(cur.max_points) || 0) + (Number(nxt.max_points) || 0)),
      step: cur.step ?? nxt.step ?? defaultStep,
    }
    const next = [...items]
    next.splice(idx, 2, merged)
    onChange(next)
  }

  const splitMergedItem = (idx: number) => {
    const cur = items[idx]
    if (!cur) return
    const parts = detectSplitParts(cur.label)
    if (!parts) return
    const stepVal = cur.step ?? defaultStep
    const children = splitEqually(Number(cur.max_points) || parts.length, parts, stepVal)
    const next = [...items]
    next.splice(idx, 1, ...children)
    onChange(next)
  }

  const distributeTotalEvenly = () => {
    if (!items.length) return
    const stepVal = items[0]?.step ?? defaultStep
    const total = questionPoints > 0 ? questionPoints : sum
    const next = splitEqually(total, items.map(it => it.label), stepVal).map((gen, idx) => ({
      ...items[idx],
      max_points: gen.max_points,
    }))
    onChange(next)
  }

  const move = (idx: number, dir: -1 | 1) => {
    const target = idx + dir
    if (target < 0 || target >= items.length) return
    const next = [...items]
    const [picked] = next.splice(idx, 1)
    next.splice(target, 0, picked)
    onChange(next)
  }

  const qPrefix = questionNumber !== undefined && questionNumber !== '' ? String(questionNumber) : ''

  return (
    <Space direction="vertical" size={8} style={{ width: '100%' }}>
      <div className="sp-toolbar">
        <Space wrap size={6}>
          <AntButton size="small" disabled={disabled} icon={<PlusOutlined />} onClick={() => addOneAt()}>
            添加分点
          </AntButton>
          <AntButton size="small" disabled={disabled} onClick={() => onChange(splitEqually(questionPoints, ['(1)', '(2)'], defaultStep))}>
            (1)(2)
          </AntButton>
          <AntButton size="small" disabled={disabled} onClick={() => onChange(splitEqually(questionPoints, ['(1)', '(2)', '(3)'], defaultStep))}>
            (1)(2)(3)
          </AntButton>
          <AntButton size="small" disabled={disabled} onClick={() => onChange(splitEqually(questionPoints, ['(1)', '(2)', '(3)', '(4)'], defaultStep))}>
            (1)(2)(3)(4)
          </AntButton>
          {items.length > 0 && (
            <AntButton size="small" disabled={disabled} onClick={distributeTotalEvenly}>
              均分总分
            </AntButton>
          )}
          {items.length > 0 && (
            <AntButton size="small" type="text" danger disabled={disabled} onClick={() => onChange(undefined)}>
              清除全部
            </AntButton>
          )}
        </Space>

        <div className="sp-quick-gen">
          <InputNumber
            size="small"
            min={2}
            max={20}
            precision={0}
            disabled={disabled}
            style={{ width: 64 }}
            value={genCount}
            aria-label="快速生成得分点数量"
            onChange={v => v !== null && setGenCount(v)}
          />
          <Select<LabelStyle>
            size="small"
            disabled={disabled}
            style={{ width: 108 }}
            value={genStyle}
            onChange={setGenStyle}
            options={[
              { value: 'paren', label: '(1)(2)…' },
              { value: 'full_paren', label: '（1）（2）…' },
              { value: 'circle', label: '① ② …' },
              { value: 'blank', label: '第1空…' },
            ]}
          />
          <AntButton
            size="small"
            type="primary"
            ghost
            disabled={disabled}
            onClick={() => {
              const labels = Array.from({ length: Math.max(2, Math.min(20, genCount)) }, (_, i) => makeLabel(i, genStyle))
              onChange(splitEqually(questionPoints, labels, defaultStep))
            }}
          >
            快速生成
          </AntButton>
        </div>
      </div>

      {!items.length ? (
        <Text type="secondary" style={{ fontSize: 12 }}>
          未设置得分点时整题统一给分；设置后阅卷端将显示每个分点给分框（支持如 (1)、(2)、(3)(4) 组合给分）。
        </Text>
      ) : (
        <>
          <div className="sp-list">
            {items.map((sp, idx) => {
              const trimmed = (sp.label || '').trim()
              const stepVal = sp.step ?? defaultStep
              const maxCents = Math.round((Number(sp.max_points) || 0) * 100)
              const stepCents = Math.round(stepVal * 100)
              const labelInvalid = !trimmed || (labelCounts.get(trimmed) || 0) > 1
              const pointsInvalid = maxCents <= 0 || stepCents <= 0 || maxCents % stepCents !== 0
              const splitParts = detectSplitParts(sp.label)

              return (
                <div
                  key={sp.id}
                  className={`sp-row${labelInvalid || pointsInvalid ? ' is-error' : ''}`}
                >
                  <span className="sp-row-idx">#{idx + 1}</span>
                  <Input
                    size="small"
                    style={{ width: 96 }}
                    disabled={disabled}
                    status={labelInvalid ? 'error' : undefined}
                    value={sp.label}
                    maxLength={32}
                    aria-label={`第${idx + 1}个得分点名称`}
                    placeholder="如 (1)"
                    onChange={e => updateItem(idx, { label: e.target.value })}
                  />
                  <InputNumber
                    size="small"
                    min={0.01}
                    precision={2}
                    step={stepVal}
                    disabled={disabled}
                    status={pointsInvalid ? 'error' : undefined}
                    style={{ width: 96 }}
                    value={sp.max_points}
                    addonAfter="分"
                    aria-label={`得分点${sp.label}满分`}
                    onChange={v => v !== null && v > 0 && updateItem(idx, { max_points: round2(v) })}
                  />
                  <Select
                    size="small"
                    disabled={disabled}
                    style={{ width: 78 }}
                    value={stepVal}
                    options={STEP_OPTIONS}
                    aria-label={`得分点${sp.label}步长`}
                    onChange={step => updateItem(idx, { step })}
                  />
                  <Space size={2} style={{ marginLeft: 'auto' }}>
                    <Tooltip title="在此项后插入分点">
                      <AntButton
                        size="small"
                        type="text"
                        icon={<PlusOutlined />}
                        disabled={disabled}
                        onClick={() => addOneAt(idx)}
                      />
                    </Tooltip>
                    <Tooltip title="上移">
                      <AntButton
                        size="small"
                        type="text"
                        icon={<ArrowUpOutlined />}
                        disabled={disabled || idx === 0}
                        onClick={() => move(idx, -1)}
                      />
                    </Tooltip>
                    <Tooltip title="下移">
                      <AntButton
                        size="small"
                        type="text"
                        icon={<ArrowDownOutlined />}
                        disabled={disabled || idx === items.length - 1}
                        onClick={() => move(idx, 1)}
                      />
                    </Tooltip>
                    {idx < items.length - 1 && (
                      <Tooltip title="与下一项合并（如合成 (3)(4)）">
                        <AntButton
                          size="small"
                          type="text"
                          icon={<MergeCellsOutlined />}
                          disabled={disabled}
                          onClick={() => mergeWithNext(idx)}
                        />
                      </Tooltip>
                    )}
                    {splitParts && (
                      <Tooltip title={`拆分为 ${splitParts.join('、')}`}>
                        <AntButton
                          size="small"
                          type="text"
                          icon={<SplitCellsOutlined />}
                          disabled={disabled}
                          onClick={() => splitMergedItem(idx)}
                        />
                      </Tooltip>
                    )}
                    <Tooltip title="删除得分点">
                      <AntButton
                        size="small"
                        type="text"
                        danger
                        icon={<DeleteOutlined />}
                        disabled={disabled}
                        onClick={() => {
                          const next = items.filter((_, i) => i !== idx)
                          onChange(next.length ? next : undefined)
                        }}
                      />
                    </Tooltip>
                  </Space>
                </div>
              )
            })}
          </div>

          {issues.length > 0 && (
            <Alert type="error" showIcon message={issues[0]} style={{ padding: '4px 10px', fontSize: 12 }} />
          )}

          <div className="sp-preview-box">
            <div className="sp-preview-head">
              <Tag color="blue" style={{ marginInlineEnd: 0 }}>
                共 {items.length} 个得分点 · 合计满分：{sum} 分
              </Tag>
              <Text type="secondary" style={{ fontSize: 11.5 }}>
                阅卷端给分栏预览（任一空填 -1 触发异常卷挂起）
              </Text>
            </div>
            <div className="sp-preview-chips">
              {items.map((sp, i) => (
                <span key={sp.id} className="sp-preview-chip">
                  <strong>{qPrefix}{sp.label || `#${i + 1}`}</strong>
                  <span>0~{sp.max_points}</span>
                </span>
              ))}
            </div>
          </div>
        </>
      )}
    </Space>
  )
}
