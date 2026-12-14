import { useMemo, useState } from 'react'
import { ArrowDownOutlined, ArrowUpOutlined, DeleteOutlined, PlusOutlined } from '@ant-design/icons'
import { Divider, Input, InputNumber, Modal, Radio, Select, Space, Switch, Tag, Typography } from 'antd'
import { Button } from './Button'
import { buildFillBlankHtml, formatSubLabel } from './fillBlankFormat'
import type { FillBlankConfig, FillBlankItem, SubBlankStyle } from './fillBlankFormat'

export { buildFillBlankHtml, formatSubLabel }
export type { FillBlankConfig, FillBlankItem, SubBlankStyle }

const { Text } = Typography

const makeItem = (lengthMm = 26, breakBefore = false): FillBlankItem => ({
  id: crypto.randomUUID(),
  prefixText: '',
  lengthMm,
  suffixText: '',
  breakBefore,
})

export function FillBlankGeneratorModal({
  open,
  baseFontSize = 9,
  availableWidthMm = 180,
  onCancel,
  onApply,
}: {
  open: boolean
  baseFontSize?: number
  availableWidthMm?: number
  onCancel: () => void
  onApply: (html: string, mode: 'insert' | 'replace') => void
}) {
  const [defaultLengthMm, setDefaultLengthMm] = useState(26)
  const [config, setConfig] = useState<FillBlankConfig>(() => ({
    mainPrefix: '1.',
    subStyle: 'half_paren',
    startNumber: 1,
    perLine: 2,
    lineHeightPt: 26,
    afterPt: 4,
    hangIndent: true,
    items: [makeItem(26), makeItem(26), makeItem(26)],
  }))

  const html = useMemo(() => buildFillBlankHtml(config, baseFontSize), [config, baseFontSize])

  const rowCountEstimate = useMemo(() => {
    if (!config.items.length) return 0
    let rows = 1
    let inRow = 0
    config.items.forEach((item, idx) => {
      if (idx > 0 && (item.breakBefore || (config.perLine > 0 && inRow >= config.perLine))) {
        rows++
        inRow = 0
      }
      inRow++
    })
    return rows
  }, [config.items, config.perLine])

  const approxHeightMm = useMemo(() => {
    if (!rowCountEstimate) return 0
    const lineMm = (config.lineHeightPt * 25.4) / 72
    const gapMm = ((config.afterPt ?? 4) * 25.4) / 72
    return Math.round((rowCountEstimate * lineMm + Math.max(0, rowCountEstimate - 1) * gapMm) * 10) / 10
  }, [rowCountEstimate, config.lineHeightPt, config.afterPt])

  const addItems = (count: number) => {
    setConfig(prev => ({
      ...prev,
      items: [
        ...prev.items,
        ...Array.from({ length: count }, () => makeItem(defaultLengthMm)),
      ],
    }))
  }

  const updateItem = (id: string, patch: Partial<FillBlankItem>) => {
    setConfig(prev => ({
      ...prev,
      items: prev.items.map(item => (item.id === id ? { ...item, ...patch } : item)),
    }))
  }

  const moveItem = (index: number, delta: -1 | 1) => {
    setConfig(prev => {
      const target = index + delta
      if (target < 0 || target >= prev.items.length) return prev
      const next = [...prev.items]
      const [item] = next.splice(index, 1)
      next.splice(target, 0, item)
      return { ...prev, items: next }
    })
  }

  return (
    <Modal
      title="填空格式生成器"
      open={open}
      onCancel={onCancel}
      width={780}
      destroyOnClose={false}
      footer={
        <Space wrap>
          <Button onClick={onCancel}>取消</Button>
          <Button
            disabled={!html}
            onClick={() => {
              if (html) onApply(html, 'replace')
            }}
          >
            替换当前题干
          </Button>
          <Button
            type="primary"
            disabled={!html}
            onClick={() => {
              if (html) onApply(html, 'insert')
            }}
          >
            插入到光标处
          </Button>
        </Space>
      }
    >
      <div className="fill-gen-wrap">
        <div className="fill-gen-settings">
          <label className="fill-gen-field">
            <span>题号前缀</span>
            <Input
              size="small"
              value={config.mainPrefix}
              maxLength={24}
              placeholder="如 1. 或留空"
              onChange={e => setConfig(prev => ({ ...prev, mainPrefix: e.target.value }))}
            />
          </label>
          <label className="fill-gen-field">
            <span>小题标号</span>
            <Select
              size="small"
              value={config.subStyle}
              onChange={subStyle => setConfig(prev => ({ ...prev, subStyle }))}
              options={[
                { value: 'half_paren', label: '(1) (2) (3)' },
                { value: 'full_paren', label: '（1）（2）（3）' },
                { value: 'circle', label: '① ② ③' },
                { value: 'right_paren', label: '1) 2) 3)' },
                { value: 'dot', label: '1. 2. 3.' },
                { value: 'none', label: '无标号' },
              ]}
            />
          </label>
          <label className="fill-gen-field">
            <span>起始序号</span>
            <InputNumber
              size="small"
              min={1}
              max={999}
              precision={0}
              value={config.startNumber}
              onChange={v => v !== null && setConfig(prev => ({ ...prev, startNumber: v }))}
            />
          </label>
          <label className="fill-gen-field">
            <span>自动换行</span>
            <Select
              size="small"
              value={config.perLine}
              onChange={perLine => setConfig(prev => ({ ...prev, perLine }))}
              options={[
                { value: 0, label: '全在同一行' },
                { value: 1, label: '每行 1 空' },
                { value: 2, label: '每行 2 空' },
                { value: 3, label: '每行 3 空' },
                { value: 4, label: '每行 4 空' },
                { value: 5, label: '每行 5 空' },
              ]}
            />
          </label>
          <label className="fill-gen-field">
            <span>答题高度（行距 pt）</span>
            <Space.Compact size="small" style={{ width: '100%' }}>
              <InputNumber
                min={12}
                max={72}
                precision={0}
                value={config.lineHeightPt}
                onChange={v => v !== null && setConfig(prev => ({ ...prev, lineHeightPt: v }))}
                style={{ width: 68 }}
              />
              <Select
                value={[18, 26, 34, 44].includes(config.lineHeightPt) ? config.lineHeightPt : undefined}
                placeholder="预设"
                onChange={v => v && setConfig(prev => ({ ...prev, lineHeightPt: v }))}
                options={[
                  { value: 18, label: '紧凑 18pt' },
                  { value: 26, label: '标准 26pt' },
                  { value: 34, label: '宽松 34pt' },
                  { value: 44, label: '大留空 44pt' },
                ]}
              />
            </Space.Compact>
          </label>
          <label className="fill-gen-field">
            <span>行间段距（pt）</span>
            <InputNumber
              size="small"
              min={0}
              max={36}
              precision={1}
              value={config.afterPt}
              onChange={v => v !== null && setConfig(prev => ({ ...prev, afterPt: v }))}
            />
          </label>
          <label className="fill-gen-field">
            <span>默认横线（mm）</span>
            <Space.Compact size="small" style={{ width: '100%' }}>
              <InputNumber
                min={4}
                max={360}
                value={defaultLengthMm}
                onChange={v => v !== null && setDefaultLengthMm(v)}
                style={{ width: 68 }}
              />
              <Button
                onClick={() =>
                  setConfig(prev => ({
                    ...prev,
                    items: prev.items.map(it => ({ ...it, lengthMm: defaultLengthMm, fillEnd: false })),
                  }))
                }
              >
                全套用
              </Button>
            </Space.Compact>
          </label>
          <label className="fill-gen-field">
            <span>大题号悬挂缩进</span>
            <div style={{ paddingTop: 2 }}>
              <Switch
                size="small"
                checked={config.hangIndent}
                onChange={hangIndent => setConfig(prev => ({ ...prev, hangIndent }))}
              />
            </div>
          </label>
        </div>

        <Divider style={{ margin: '8px 0' }} />

        <div className="fill-gen-items-head">
          <Space wrap size={6}>
            <Text strong style={{ fontSize: 13 }}>小题与横线明细（共 {config.items.length} 空）</Text>
            <Button size="small" type="primary" icon={<PlusOutlined />} onClick={() => addItems(1)}>加 1 小题</Button>
            <Button size="small" onClick={() => addItems(3)}>+3 小题</Button>
            <Button size="small" onClick={() => addItems(5)}>+5 小题</Button>
          </Space>
          <Button size="small" type="text" danger onClick={() => setConfig(prev => ({ ...prev, items: [makeItem(defaultLengthMm)] }))}>
            重置为 1 空
          </Button>
        </div>

        <div className="fill-gen-list">
          {config.items.map((item, idx) => {
            const label = formatSubLabel(idx, config.subStyle, config.startNumber) || `#${idx + 1}`
            return (
              <div key={item.id} className="fill-gen-row">
                <Tag color="blue" style={{ marginInlineEnd: 0, textAlign: 'center', minWidth: 40 }}>{label}</Tag>
                <Input
                  size="small"
                  placeholder="前缀(选填)"
                  value={item.prefixText}
                  maxLength={40}
                  onChange={e => updateItem(item.id, { prefixText: e.target.value })}
                />
                <Space.Compact size="small">
                  <InputNumber
                    min={4}
                    max={360}
                    disabled={!!item.fillEnd}
                    value={item.lengthMm}
                    addonAfter="mm"
                    onChange={v => v !== null && updateItem(item.id, { lengthMm: v })}
                    style={{ width: 92 }}
                  />
                  <Button
                    type={item.fillEnd ? 'primary' : 'default'}
                    onClick={() => updateItem(item.id, { fillEnd: !item.fillEnd })}
                  >
                    铺满
                  </Button>
                </Space.Compact>
                <Input
                  size="small"
                  placeholder="单位/后缀(选填)"
                  value={item.suffixText}
                  maxLength={40}
                  onChange={e => updateItem(item.id, { suffixText: e.target.value })}
                />
                {idx > 0 ? (
                  <label className="fill-gen-break-toggle" title="在此空前面强制另起一行">
                    <Switch size="small" checked={!!item.breakBefore} onChange={breakBefore => updateItem(item.id, { breakBefore })} />
                    <span>前换行</span>
                  </label>
                ) : (
                  <span style={{ fontSize: 11.5, color: '#8c98a9', textAlign: 'center' }}>首空</span>
                )}
                <Space size={2}>
                  <Button size="small" type="text" icon={<ArrowUpOutlined />} disabled={idx === 0} onClick={() => moveItem(idx, -1)} />
                  <Button size="small" type="text" icon={<ArrowDownOutlined />} disabled={idx === config.items.length - 1} onClick={() => moveItem(idx, 1)} />
                  <Button
                    size="small"
                    type="text"
                    danger
                    icon={<DeleteOutlined />}
                    disabled={config.items.length <= 1}
                    onClick={() => setConfig(prev => ({ ...prev, items: prev.items.filter(it => it.id !== item.id) }))}
                  />
                </Space>
              </div>
            )
          })}
        </div>

        <div className="fill-gen-preview-wrap">
          <div className="fill-gen-preview-head">
            <Text strong style={{ fontSize: 12.5 }}>实时排版预览（参考栏宽 {Math.round(availableWidthMm)} mm）</Text>
            <Text type="secondary" style={{ fontSize: 12 }}>
              预计 {rowCountEstimate} 行 · 约占高 {approxHeightMm} mm
            </Text>
          </div>
          <div
            className="fill-gen-preview-sheet rich-editor"
            style={{
              width: Math.min(680, Math.round((availableWidthMm * 96) / 25.4)),
              fontFamily: '"OMP Sans", "Microsoft YaHei", sans-serif',
              fontSize: `${baseFontSize}pt`,
            }}
            dangerouslySetInnerHTML={{ __html: html }}
          />
        </div>
      </div>
    </Modal>
  )
}
