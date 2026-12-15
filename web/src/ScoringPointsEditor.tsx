import { ArrowDownOutlined, ArrowUpOutlined, DeleteOutlined, MergeCellsOutlined, PlusOutlined } from '@ant-design/icons'
import { Button as AntButton, Input, InputNumber, Select, Space, Tag, Typography } from 'antd'
import type { ScoringPoint } from './api'

const { Text } = Typography

const STEP_OPTIONS = [
  { label: '0.5分', value: 0.5 },
  { label: '1分', value: 1 },
  { label: '0.1分', value: 0.1 },
  { label: '0.25分', value: 0.25 },
  { label: '2分', value: 2 },
]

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

function splitEqually(total: number, labels: string[], step = 0.5): ScoringPoint[] {
  const n = Math.max(1, labels.length)
  const totalCents = Math.max(n * 50, Math.round(total * 100))
  const stepCents = Math.max(1, Math.round(step * 100))
  const baseUnits = Math.floor(totalCents / stepCents / n)
  let rem = Math.round(totalCents / stepCents) - baseUnits * n
  return labels.map((label, idx) => {
    const extra = rem > 0 ? 1 : 0
    if (rem > 0) rem -= 1
    const maxPts = Math.max(0.5, round2(((baseUnits + extra) * stepCents) / 100))
    return {
      id: `sp-${Date.now().toString(36)}-${idx + 1}-${Math.random().toString(36).slice(2, 6)}`,
      label,
      max_points: maxPts,
      step,
    }
  })
}

export function ScoringPointsEditor({
  value,
  questionPoints,
  defaultStep = 0.5,
  disabled = false,
  onChange,
}: {
  value: ScoringPoint[] | undefined
  questionPoints: number
  defaultStep?: number
  disabled?: boolean
  onChange: (next: ScoringPoint[] | undefined) => void
}) {
  const items = value || []
  const sum = round2(items.reduce((s, it) => s + (Number(it.max_points) || 0), 0))

  const updateItem = (idx: number, patch: Partial<ScoringPoint>) => {
    onChange(items.map((it, i) => (i === idx ? { ...it, ...patch } : it)))
  }

  const addOne = () => {
    const nextIdx = items.length + 1
    const remaining = round2(Math.max(1, questionPoints - sum))
    const newItem: ScoringPoint = {
      id: `sp-${Date.now().toString(36)}-${nextIdx}-${Math.random().toString(36).slice(2, 6)}`,
      label: `(${nextIdx})`,
      max_points: items.length ? 2 : remaining,
      step: defaultStep,
    }
    onChange([...items, newItem])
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

  const move = (idx: number, dir: -1 | 1) => {
    const target = idx + dir
    if (target < 0 || target >= items.length) return
    const next = [...items]
    const [picked] = next.splice(idx, 1)
    next.splice(target, 0, picked)
    onChange(next)
  }

  return (
    <Space direction="vertical" size={8} style={{ width: '100%' }}>
      <Space wrap size={6}>
        <AntButton size="small" disabled={disabled} icon={<PlusOutlined />} onClick={addOne}>
          添加得分点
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
          <AntButton size="small" type="text" danger disabled={disabled} onClick={() => onChange(undefined)}>
            清除得分点
          </AntButton>
        )}
      </Space>

      {!items.length ? (
        <Text type="secondary" style={{ fontSize: 12 }}>
          未设置得分点时整题统一给分；设置后阅卷端将显示每个分点给分框（支持如 (1)、(2)、(3)(4) 组合给分）。
        </Text>
      ) : (
        <>
          <div style={{ display: 'grid', gap: 6 }}>
            {items.map((sp, idx) => (
              <div
                key={sp.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  flexWrap: 'wrap',
                  padding: '6px 8px',
                  borderRadius: 6,
                  border: '1px solid #e2e8f0',
                  background: '#f8fafc',
                }}
              >
                <Input
                  size="small"
                  style={{ width: 92 }}
                  disabled={disabled}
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
                  step={0.5}
                  disabled={disabled}
                  style={{ width: 92 }}
                  value={sp.max_points}
                  addonAfter="分"
                  aria-label={`得分点${sp.label}满分`}
                  onChange={v => v !== null && v > 0 && updateItem(idx, { max_points: round2(v) })}
                />
                <Select
                  size="small"
                  disabled={disabled}
                  style={{ width: 78 }}
                  value={sp.step ?? defaultStep}
                  options={STEP_OPTIONS}
                  aria-label={`得分点${sp.label}步长`}
                  onChange={step => updateItem(idx, { step })}
                />
                <Space size={2}>
                  <AntButton
                    size="small"
                    type="text"
                    icon={<ArrowUpOutlined />}
                    disabled={disabled || idx === 0}
                    title="上移"
                    onClick={() => move(idx, -1)}
                  />
                  <AntButton
                    size="small"
                    type="text"
                    icon={<ArrowDownOutlined />}
                    disabled={disabled || idx === items.length - 1}
                    title="下移"
                    onClick={() => move(idx, 1)}
                  />
                  {idx < items.length - 1 && (
                    <AntButton
                      size="small"
                      type="text"
                      icon={<MergeCellsOutlined />}
                      disabled={disabled}
                      title="与下一得分点合并（如合成 (3)(4)）"
                      onClick={() => mergeWithNext(idx)}
                    />
                  )}
                  <AntButton
                    size="small"
                    type="text"
                    danger
                    icon={<DeleteOutlined />}
                    disabled={disabled}
                    title="删除得分点"
                    onClick={() => {
                      const next = items.filter((_, i) => i !== idx)
                      onChange(next.length ? next : undefined)
                    }}
                  />
                </Space>
              </div>
            ))}
          </div>
          <Space wrap size={8}>
            <Tag color="blue" style={{ marginInlineEnd: 0 }}>
              共 {items.length} 个得分点 · 合计满分：{sum} 分
            </Tag>
            <Text type="secondary" style={{ fontSize: 12 }}>
              点击合并图标可将相邻小题号合为一个得分点（如 (3)(4)）
            </Text>
          </Space>
        </>
      )}
    </Space>
  )
}
