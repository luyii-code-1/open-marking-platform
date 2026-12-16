import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import {
  ColumnWidthOutlined,
  DeleteOutlined,
  FontSizeOutlined,
  HolderOutlined,
  InfoCircleOutlined,
  LineOutlined,
  MinusOutlined,
  PlusOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'
import { App, Checkbox, Dropdown, Input, InputNumber, Modal, Popover, Segmented, Select, Space, Switch, Tag, Tooltip, Typography } from 'antd'
import { Button } from './Button'
import type { Question } from './api'
import {
  autoPackBlankRows,
  buildFillBlankHtml,
  buildTreeFillBlankHtml,
  computeTreeLabels,
  createInitialBlankTree,
  extractBlankTreeQuestionNumbers,
  formatSubLabel,
  makeBlankCard,
  makeGapCard,
  makePureLineCard,
  makeTextCard,
  type BlankCard,
  type BlankCardKind,
  type BlankContStyle,
  type BlankGroup,
  type BlankRow,
  type BlankTreeConfig,
  type BlankTreeMode,
  type DetectedBlankNumbers,
  type FillBlankConfig,
  type FillBlankItem,
  type SubBlankStyle,
} from './fillBlankFormat'

export { buildFillBlankHtml, buildTreeFillBlankHtml, formatSubLabel }
export type { BlankCard, BlankGroup, BlankRow, BlankTreeConfig, DetectedBlankNumbers, FillBlankConfig, FillBlankItem, SubBlankStyle }

const { Text } = Typography

const LEADING_PRESETS = [
  { label: '紧凑 24pt', value: 24 },
  { label: '标准 30pt', value: 30 },
  { label: '宽松 36pt', value: 36 },
  { label: '大行距 44pt', value: 44 },
]

const GAP_PRESETS = [
  { label: '4mm', value: 4 },
  { label: '8mm', value: 8 },
  { label: '14mm', value: 14 },
  { label: '20mm', value: 20 },
  { label: '30mm', value: 30 },
]

export function FillBlankGeneratorModal({
  open,
  baseFontSize = 9,
  availableWidthMm = 180,
  question,
  onCancel,
  onApply,
}: {
  open: boolean
  baseFontSize?: number
  availableWidthMm?: number
  question?: Pick<Question, 'id' | 'number' | 'group_items'> | null
  onCancel: () => void
  onApply: (html: string, mode: 'insert' | 'replace', detected?: DetectedBlankNumbers) => void
}) {
  const { modal } = App.useApp()
  const [config, setConfig] = useState<BlankTreeConfig>(() => createInitialBlankTree(question, availableWidthMm, baseFontSize))
  const [selectedCardId, setSelectedCardId] = useState<string>('')
  const [dragCard, setDragCard] = useState<{ groupId: string; rowId: string; cardId: string } | null>(null)
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const initialSnapshotRef = useRef<string>('')

  useEffect(() => {
    if (open) {
      const next = createInitialBlankTree(question, availableWidthMm, baseFontSize)
      setConfig(next)
      setSelectedCardId(next.groups[0]?.rows[0]?.cards[0]?.id || '')
      initialSnapshotRef.current = JSON.stringify(next)
    }
  }, [open, question?.id, availableWidthMm, baseFontSize])

  const isDirty = useMemo(() => open && JSON.stringify(config) !== initialSnapshotRef.current, [open, config])

  const requestClose = () => {
    if (!isDirty) {
      onCancel()
      return
    }
    modal.confirm({
      title: '放弃当前填空排版修改？',
      content: '卡片排版或间距已修改，尚未应用到题卡。确定放弃并退出吗？',
      okText: '放弃并退出',
      okButtonProps: { danger: true },
      cancelText: '继续编辑',
      onOk: onCancel,
    })
  }

  const labels = useMemo(() => computeTreeLabels(config), [config])
  const html = useMemo(() => buildTreeFillBlankHtml(config, baseFontSize), [config, baseFontSize])

  const allCards = useMemo(
    () => config.groups.flatMap(g => g.rows.flatMap(r => r.cards.map(c => ({ group: g, row: r, card: c })))),
    [config.groups],
  )
  const selectedEntry = useMemo(
    () => allCards.find(x => x.card.id === selectedCardId) || allCards[0],
    [allCards, selectedCardId],
  )

  const approxHeightMm = useMemo(() => {
    const flatRows = config.groups.flatMap(g => g.rows.filter(r => r.cards.length))
    if (!flatRows.length) return 0
    const linesMm = flatRows.reduce((s, r) => s + (((r.lineHeightPt ?? config.lineHeightPt) * 25.4) / 72), 0)
    const gapMm = ((config.afterPt ?? 4) * 25.4) / 72 * Math.max(0, flatRows.length - 1)
    return Math.round((linesMm + gapMm) * 10) / 10
  }, [config])

  function updateCard(cardId: string, patch: Partial<BlankCard>) {
    setConfig(prev => ({
      ...prev,
      groups: prev.groups.map(g => ({
        ...g,
        rows: g.rows.map(r => ({
          ...r,
          cards: r.cards.map(c => (c.id === cardId ? { ...c, ...patch } : c)),
        })),
      })),
    }))
  }

  function removeCard(cardId: string) {
    setConfig(prev => {
      const groups = prev.groups.map(g => {
        const rows = g.rows
          .map(r => ({ ...r, cards: r.cards.filter(c => c.id !== cardId) }))
          .filter((r, idx, arr) => r.cards.length > 0 || (arr.length === 1 && idx === 0))
        return { ...g, rows }
      })
      return { ...prev, groups }
    })
  }

  function createCardByKind(kind: BlankCardKind): BlankCard {
    if (kind === 'text') return makeTextCard('文字说明')
    if (kind === 'line') return makePureLineCard(config.defaultLengthMm)
    if (kind === 'gap') return makeGapCard(8)
    return makeBlankCard(config.defaultLengthMm)
  }

  function insertGapAfterSelected(widthMm = 8) {
    const created = makeGapCard(widthMm)
    const target = selectedEntry
    setConfig(prev => {
      if (!prev.groups.length) return prev
      const targetGroupId = target?.group.id || prev.groups[0].id
      const targetRowId = target?.row.id || prev.groups[0].rows[0]?.id
      const targetCardId = target?.card.id
      return {
        ...prev,
        groups: prev.groups.map(g => {
          if (g.id !== targetGroupId) return g
          return {
            ...g,
            rows: g.rows.map(r => {
              if (r.id !== targetRowId) return r
              const cards = [...r.cards]
              const idx = targetCardId ? cards.findIndex(c => c.id === targetCardId) : -1
              if (idx >= 0) cards.splice(idx + 1, 0, created)
              else cards.push(created)
              return { ...r, cards }
            }),
          }
        }),
      }
    })
    setSelectedCardId(created.id)
  }

  function addCardToRow(groupId: string, rowId: string, kind: BlankCardKind = 'question') {
    const created = createCardByKind(kind)
    setConfig(prev => ({
      ...prev,
      groups: prev.groups.map(g =>
        g.id === groupId
          ? { ...g, rows: g.rows.map(r => (r.id === rowId ? { ...r, cards: [...r.cards, created] } : r)) }
          : g,
      ),
    }))
    setSelectedCardId(created.id)
  }

  function insertRowAfter(groupId: string, rowId: string, kind: BlankCardKind = 'question') {
    const created = createCardByKind(kind)
    setConfig(prev => ({
      ...prev,
      groups: prev.groups.map(g => {
        if (g.id !== groupId) return g
        const idx = g.rows.findIndex(r => r.id === rowId)
        const rows = [...g.rows]
        rows.splice(idx >= 0 ? idx + 1 : rows.length, 0, { id: crypto.randomUUID(), cards: [created] })
        return { ...g, rows }
      }),
    }))
    setSelectedCardId(created.id)
  }

  function removeRow(groupId: string, rowId: string) {
    setConfig(prev => ({
      ...prev,
      groups: prev.groups.map(g => {
        if (g.id !== groupId || g.rows.length <= 1) return g
        return { ...g, rows: g.rows.filter(r => r.id !== rowId) }
      }),
    }))
  }

  function addRowToGroup(groupId: string, kind: BlankCardKind = 'question') {
    const created = createCardByKind(kind)
    setConfig(prev => ({
      ...prev,
      groups: prev.groups.map(g =>
        g.id === groupId
          ? { ...g, rows: [...g.rows, { id: crypto.randomUUID(), cards: [created] }] }
          : g,
      ),
    }))
    setSelectedCardId(created.id)
  }

  function addBatchCards(count: number) {
    setConfig(prev => {
      const groups = [...prev.groups]
      if (!groups.length) {
        groups.push({ id: crypto.randomUUID(), titlePrefix: `${prev.startNumber}.`, rows: [] })
      }
      const lastG = { ...groups[groups.length - 1], rows: [...groups[groups.length - 1].rows] }
      const newCards = Array.from({ length: count }, () => makeBlankCard(prev.defaultLengthMm))
      for (let i = 0; i < newCards.length; i += 3) {
        lastG.rows.push({ id: crypto.randomUUID(), cards: newCards.slice(i, i + 3) })
      }
      groups[groups.length - 1] = lastG
      return { ...prev, groups }
    })
  }

  function addGroup() {
    const questionCount = allCards.filter(x => (x.card.kind || 'question') === 'question').length
    const nextNum = config.mode === 'continuous'
      ? config.startNumber + questionCount
      : (Number(config.groups[config.groups.length - 1]?.titlePrefix.replace(/[^\d]/g, '')) || config.startNumber) + 1
    const prefix = config.mode === 'dotted' ? String(nextNum) : `${nextNum}.`
    const created = makeBlankCard(config.defaultLengthMm)
    setConfig(prev => ({
      ...prev,
      groups: [...prev.groups, { id: crypto.randomUUID(), titlePrefix: prefix, rows: [{ id: crypto.randomUUID(), cards: [created] }] }],
    }))
    setSelectedCardId(created.id)
  }

  function reflowRowsByPerLine(perLine: number) {
    if (perLine <= 0) return
    setConfig(prev => ({
      ...prev,
      groups: prev.groups.map(g => {
        const cards = g.rows.flatMap(r => r.cards)
        const rows: BlankRow[] = []
        for (let i = 0; i < cards.length; i += perLine) {
          rows.push({ id: crypto.randomUUID(), cards: cards.slice(i, i + perLine) })
        }
        return { ...g, rows: rows.length ? rows : g.rows }
      }),
    }))
  }

  function moveCard(targetGroupId: string, targetRowId: string | 'NEW_ROW', beforeCardId?: string) {
    if (!dragCard) return
    if (dragCard.cardId === beforeCardId) return
    setConfig(prev => {
      let picked: BlankCard | undefined
      const stripped = prev.groups.map(g => ({
        ...g,
        rows: g.rows.map(r => {
          const found = r.cards.find(c => c.id === dragCard.cardId)
          if (found) picked = found
          return { ...r, cards: r.cards.filter(c => c.id !== dragCard.cardId) }
        }).filter((r, idx, arr) => r.cards.length > 0 || (arr.length === 1 && idx === 0 && g.id !== targetGroupId)),
      }))
      if (!picked) return prev
      const nextGroups = stripped.map(g => {
        if (g.id !== targetGroupId) return g
        if (targetRowId === 'NEW_ROW') {
          return { ...g, rows: [...g.rows.filter(r => r.cards.length > 0), { id: crypto.randomUUID(), cards: [picked!] }] }
        }
        const rows = g.rows.map(r => {
          if (r.id !== targetRowId) return r
          const cards = [...r.cards]
          if (beforeCardId) {
            const idx = cards.findIndex(c => c.id === beforeCardId)
            cards.splice(idx >= 0 ? idx : cards.length, 0, picked!)
          } else {
            cards.push(picked!)
          }
          return { ...r, cards }
        }).filter(r => r.cards.length > 0)
        return { ...g, rows }
      })
      return { ...prev, groups: nextGroups }
    })
    setDragCard(null)
    setDropTarget(null)
  }

  function startResizeCardWidth(e: React.PointerEvent, card: BlankCard) {
    e.stopPropagation()
    e.preventDefault()
    const isGap = card.kind === 'gap'
    const startX = e.clientX
    const startLen = isGap ? (card.lengthMm || 8) : (card.fillEnd ? 36 : (card.lengthMm || 26))
    const minLen = isGap ? 2 : 8
    const onMove = (ev: PointerEvent) => {
      const dxMm = (ev.clientX - startX) / 2.2
      const nextLen = Math.max(minLen, Math.min(160, Math.round((startLen + dxMm) * 2) / 2))
      updateCard(card.id, isGap ? { lengthMm: nextLen } : { lengthMm: nextLen, fillEnd: false })
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const questionCardsCount = allCards.filter(x => (x.card.kind || 'question') === 'question').length
  const nextGroupNumber = config.mode === 'continuous'
    ? config.startNumber + questionCardsCount
    : (Number(config.groups[config.groups.length - 1]?.titlePrefix.replace(/[^\d]/g, '')) || config.startNumber) + 1
  const lineHeightMm = Math.round(((config.lineHeightPt * 25.4) / 72) * 10) / 10

  return (
    <Modal
      title={
        <Space size={8}>
          <span>卡片式填空制版器</span>
          <Popover
            trigger="click"
            title="横线长度与空白占位调节指南"
            content={
              <div style={{ maxWidth: 320, fontSize: 12.5, lineHeight: 1.65 }}>
                <div>1. <strong>横线长度</strong>：拖动每张卡片右侧竖线手柄可直观拉长/缩短，或点击选中后在底部输入精确毫米数（或勾选「铺满行末」）。</div>
                <div>2. <strong>空白占位卡片</strong>：点击「+ 空白占位」可在任意位置插入空白占位卡片，支持像题卡一样自由拖动排序，并拖动右侧手柄或点击选中调整占位宽度（mm）。</div>
                <div>3. <strong>单行行距</strong>：每行右侧可独立调节本行手写留白高度（pt）。</div>
              </div>
            }
          >
            <Button size="small" type="text" icon={<InfoCircleOutlined style={{ color: '#1677ff' }} />}>
              操作说明
            </Button>
          </Popover>
        </Space>
      }
      open={open}
      onCancel={requestClose}
      width="min(1200px, 94vw)"
      style={{ top: 20 }}
      destroyOnClose={false}
      footer={
        <Space wrap>
          <Button onClick={requestClose}>取消</Button>
          <Button disabled={!html} onClick={() => html && onApply(html, 'replace', extractBlankTreeQuestionNumbers(config))}>替换当前题干</Button>
          <Button type="primary" disabled={!html} onClick={() => html && onApply(html, 'insert', extractBlankTreeQuestionNumbers(config))}>插入到光标处</Button>
        </Space>
      }
    >
      <div className="fill-gen-wrap">
        <div className="fill-gen-top">
          <Segmented<BlankTreeMode>
            size="small"
            value={config.mode}
            onChange={mode => setConfig(prev => ({ ...prev, mode }))}
            options={[
              { value: 'continuous', label: '连续题号（如 56. 57. 58.）' },
              { value: 'hierarchical', label: '大题带小题（如 1.(1)(2)）' },
              { value: 'dotted', label: '小数题号（如 1.1 1.2）' },
            ]}
          />
          <Space size={6} wrap>
            <Button
              size="small"
              type="primary"
              ghost
              icon={<ThunderboltOutlined />}
              onClick={() => setConfig(prev => autoPackBlankRows(prev, availableWidthMm, baseFontSize))}
            >
              自动排版
            </Button>
            <Button size="small" icon={<ColumnWidthOutlined />} onClick={() => insertGapAfterSelected(8)}>+ 空白占位</Button>
            <Button size="small" onClick={() => addBatchCards(5)}>+5 空</Button>
            <Button size="small" onClick={() => addBatchCards(10)}>+10 空</Button>
            <Select
              size="small"
              placeholder="快捷换行"
              style={{ width: 96 }}
              value={undefined}
              onChange={n => n && reflowRowsByPerLine(n)}
              options={[
                { value: 1, label: '每行 1 空' },
                { value: 2, label: '每行 2 空' },
                { value: 3, label: '每行 3 空' },
                { value: 4, label: '每行 4 空' },
                { value: 5, label: '每行 5 空' },
              ]}
            />
          </Space>
        </div>

        <div className="fill-gen-settings">
          <label className="fill-gen-field">
            <span>{config.mode === 'continuous' ? '起始题号' : config.mode === 'dotted' ? '起始大题号' : '第 1 题号'}</span>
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
            <span>标号样式</span>
            {config.mode === 'hierarchical' ? (
              <Select<SubBlankStyle>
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
            ) : (
              <Select<BlankContStyle>
                size="small"
                value={config.contStyle}
                onChange={contStyle => setConfig(prev => ({ ...prev, contStyle }))}
                options={[
                  { value: 'dot', label: config.mode === 'dotted' ? '1.1 1.2' : '56. 57. 58.' },
                  { value: 'half_paren', label: config.mode === 'dotted' ? '(1.1)' : '(56) (57)' },
                  { value: 'full_paren', label: config.mode === 'dotted' ? '（1.1）' : '（56）（57）' },
                  { value: 'right_paren', label: config.mode === 'dotted' ? '1.1)' : '56) 57)' },
                  { value: 'none', label: '无标号' },
                ]}
              />
            )}
          </label>
          <label className="fill-gen-field">
            <Space size={4}>
              <span>默认线长（mm）</span>
              <Tooltip title="新建横线与「自动排版」默认采用此长度；也可拖动卡片右侧手柄或点击选中单设横线长度">
                <InfoCircleOutlined style={{ color: '#1677ff', cursor: 'help' }} />
              </Tooltip>
            </Space>
            <InputNumber
              size="small"
              min={8}
              max={160}
              value={config.defaultLengthMm}
              onChange={v => v !== null && setConfig(prev => ({ ...prev, defaultLengthMm: v }))}
            />
          </label>
          <div className="fill-gen-field" style={{ justifyContent: 'center' }}>
            <Space size={8}>
              <Switch
                size="small"
                checked={config.hangIndent}
                onChange={hangIndent => setConfig(prev => ({ ...prev, hangIndent }))}
              />
              <Text style={{ fontSize: 12 }}>换行自动悬挂缩进</Text>
            </Space>
          </div>
        </div>

        <div className="fill-gen-spacing-card">
          <div className="fill-gen-spacing-row">
            <Space wrap size={14}>
              <span className="fill-gen-spacing-item">
                <Tooltip title="决定每行横线上方的手写留白高度（建议 28–36 pt）">
                  <strong>行距</strong>
                </Tooltip>
                <InputNumber
                  size="small"
                  min={12}
                  max={72}
                  style={{ width: 88 }}
                  addonAfter="pt"
                  aria-label="全局行距"
                  value={config.lineHeightPt}
                  onChange={v => v !== null && setConfig(prev => ({ ...prev, lineHeightPt: v }))}
                />
                <Tag color="blue" style={{ marginInlineEnd: 0 }}>约 {lineHeightMm} mm/行</Tag>
              </span>

              <span className="fill-gen-spacing-item">
                <Tooltip title="每行结束后的额外段落留白">
                  <strong>段距</strong>
                </Tooltip>
                <InputNumber
                  size="small"
                  min={0}
                  max={36}
                  style={{ width: 84 }}
                  addonAfter="pt"
                  aria-label="全局段距"
                  value={config.afterPt}
                  onChange={v => v !== null && setConfig(prev => ({ ...prev, afterPt: v }))}
                />
              </span>
            </Space>

            <Space wrap size={4}>
              {LEADING_PRESETS.map(p => (
                <Button
                  key={p.value}
                  size="small"
                  type={config.lineHeightPt === p.value ? 'primary' : 'default'}
                  onClick={() => setConfig(prev => ({ ...prev, lineHeightPt: p.value }))}
                >
                  {p.label}
                </Button>
              ))}
            </Space>
          </div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            提示：如需调整同行元素之间的间距，点击行内「+ 空白占位」添加可拖动、可拉宽的空白占位卡片。
          </Typography.Text>
        </div>

        <div className="fill-tree-paper" aria-label="树状填空卡片编辑区">
          {config.groups.map((group, gIdx) => (
            <div key={group.id} className="fill-tree-group">
              <div className="fill-tree-group-head">
                <Space size={6}>
                  {config.mode !== 'continuous' && (
                    <Input
                      size="small"
                      style={{ width: 76 }}
                      value={group.titlePrefix}
                      placeholder="大题号"
                      onChange={e => setConfig(prev => ({
                        ...prev,
                        groups: prev.groups.map(g => g.id === group.id ? { ...g, titlePrefix: e.target.value } : g),
                      }))}
                    />
                  )}
                  <Tag style={{ marginInlineEnd: 0 }}>
                    {config.mode === 'continuous'
                      ? `第 ${gIdx + 1} 组（共 ${group.rows.reduce((s, r) => s + r.cards.filter(c => (c.kind || 'question') === 'question').length, 0)} 题）`
                      : `${group.titlePrefix || gIdx + 1} · ${group.rows.length} 行`}
                  </Tag>
                </Space>
                <Space size={4}>
                  <Button size="small" onClick={() => addRowToGroup(group.id)}>+ 末尾加行</Button>
                  {config.groups.length > 1 && (
                    <Button
                      size="small"
                      type="text"
                      danger
                      icon={<DeleteOutlined />}
                      onClick={() => setConfig(prev => ({ ...prev, groups: prev.groups.filter(g => g.id !== group.id) }))}
                    />
                  )}
                </Space>
              </div>

              {group.rows.map((row, rIdx) => {
                const isOver = dropTarget === row.id
                return (
                  <div
                    key={row.id}
                    className={`fill-tree-row${isOver ? ' is-drop-over' : ''}`}
                    onDragOver={e => {
                      e.preventDefault()
                      if (dropTarget !== row.id) setDropTarget(row.id)
                    }}
                    onDragLeave={() => setDropTarget(null)}
                    onDrop={e => {
                      e.preventDefault()
                      moveCard(group.id, row.id)
                    }}
                  >
                    <div className="fill-tree-row-flow">
                      {config.mode === 'hierarchical' && (
                        rIdx === 0
                          ? <span className="fill-tree-prefix">{group.titlePrefix}</span>
                          : config.hangIndent && <span className="fill-tree-row-indent" title="自动悬挂缩进" />
                      )}
                      {row.cards.map((card) => {
                        const kind = card.kind || 'question'
                        const cardLabel = labels.get(card.id) || ''
                        const isSel = selectedEntry?.card.id === card.id
                        const barPx = Math.max(kind === 'gap' ? 14 : 24, Math.min(220, Math.round((card.lengthMm || (kind === 'gap' ? 8 : 26)) * 2.1)))
                        return (
                          <Fragment key={card.id}>
                            <div
                              draggable
                              className={`fill-blank-card is-kind-${kind}${isSel ? ' is-selected' : ''}`}
                              onClick={() => setSelectedCardId(card.id)}
                              onDragStart={e => {
                                e.stopPropagation()
                                setDragCard({ groupId: group.id, rowId: row.id, cardId: card.id })
                              }}
                              onDragEnd={() => {
                                setDragCard(null)
                                setDropTarget(null)
                              }}
                              onDragOver={e => e.preventDefault()}
                              onDrop={e => {
                                e.preventDefault()
                                e.stopPropagation()
                                moveCard(group.id, row.id, card.id)
                              }}
                            >
                              <HolderOutlined style={{ fontSize: 11, color: '#94a3b8' }} />
                              {kind === 'gap' ? (
                                <>
                                  <ColumnWidthOutlined style={{ fontSize: 11, color: '#0891b2' }} />
                                  <span className="fill-blank-card-label" style={{ color: '#0e7490' }}>空白 {card.lengthMm || 8}mm</span>
                                  <span className="fill-blank-card-gap-bar" style={{ width: barPx }} />
                                  <Tooltip title={`左右拖动调节空白占位宽度（当前 ${card.lengthMm || 8} mm）`}>
                                    <span
                                      className="fill-blank-card-handle"
                                      onPointerDown={e => startResizeCardWidth(e, card)}
                                    />
                                  </Tooltip>
                                </>
                              ) : kind === 'text' ? (
                                <>
                                  <Tag color="geekblue" style={{ marginInlineEnd: 0, fontSize: 10.5, paddingInline: 4, lineHeight: '16px' }}>文字</Tag>
                                  <span className="fill-blank-card-label">{card.text || '（空文字）'}</span>
                                </>
                              ) : (
                                <>
                                  {kind === 'line' && (
                                    <Tag color="default" style={{ marginInlineEnd: 0, fontSize: 10.5, paddingInline: 4, lineHeight: '16px' }}>纯横线</Tag>
                                  )}
                                  <span className="fill-blank-card-label">
                                    {cardLabel}{card.prefixText}
                                  </span>
                                  <Tooltip title={card.fillEnd ? '当前铺满行末；点击选中可在下方取消或设固定毫米长度' : `横线长 ${card.lengthMm} mm；左右拖动右侧手柄或点击选中修改长度`}>
                                    <span
                                      className={`fill-blank-card-line${card.fillEnd ? ' is-end' : ''}`}
                                      style={card.fillEnd ? undefined : { width: barPx }}
                                    />
                                  </Tooltip>
                                  {card.suffixText && <span className="fill-blank-card-label">{card.suffixText}</span>}
                                  <Tooltip title={`左右拖动调整横线长度（当前 ${card.fillEnd ? '铺满行末' : `${card.lengthMm} mm`}）`}>
                                    <span
                                      className="fill-blank-card-handle"
                                      onPointerDown={e => startResizeCardWidth(e, card)}
                                    />
                                  </Tooltip>
                                </>
                              )}
                            </div>
                          </Fragment>
                        )
                      })}
                      <Tooltip title="在此行添加题目、纯文字、纯横线或空白占位">
                        <Dropdown
                          trigger={['click']}
                          menu={{
                            items: [
                              { key: 'question', icon: <LineOutlined />, label: '题目（题号 + 横线）' },
                              { key: 'text', icon: <FontSizeOutlined />, label: '纯文字' },
                              { key: 'line', icon: <MinusOutlined />, label: '纯横线（不占题号）' },
                              { key: 'gap', icon: <ColumnWidthOutlined />, label: '空白占位卡片（可拖动调节间距）' },
                            ],
                            onClick: ({ key }) => addCardToRow(group.id, row.id, key as BlankCardKind),
                          }}
                        >
                          <button
                            type="button"
                            className="fill-tree-add-card"
                            aria-label="在此行添加题目、文字、纯横线或空白占位"
                          >
                            <PlusOutlined />
                          </button>
                        </Dropdown>
                      </Tooltip>
                      <Tooltip title="快捷在行末添加一张可拖动、可调节宽度的空白占位卡片">
                        <button
                          type="button"
                          className="fill-tree-add-card"
                          style={{ borderColor: '#06b6d4', color: '#0e7490', background: '#ecfeff' }}
                          onClick={() => addCardToRow(group.id, row.id, 'gap')}
                        >
                          <ColumnWidthOutlined />
                          <span>空白</span>
                        </button>
                      </Tooltip>
                    </div>
                    <div className="fill-gen-row-ctrl">
                      <Tooltip title="单独调整这一行的行高（pt），默认跟随全局行距">
                        <span className="fill-gen-row-leading">
                          <span>行高</span>
                          <InputNumber
                            size="small"
                            min={12}
                            max={72}
                            style={{ width: 78 }}
                            addonAfter="pt"
                            aria-label="本行行高"
                            value={row.lineHeightPt ?? config.lineHeightPt}
                            onChange={v => {
                              if (v === null) return
                              setConfig(prev => ({
                                ...prev,
                                groups: prev.groups.map(g =>
                                  g.id === group.id
                                    ? { ...g, rows: g.rows.map(r => (r.id === row.id ? { ...r, lineHeightPt: v } : r)) }
                                    : g,
                                ),
                              }))
                            }}
                          />
                        </span>
                      </Tooltip>
                      <Tooltip title="在此行正下方插入新行">
                        <Button size="small" onClick={() => insertRowAfter(group.id, row.id)}>
                          + 插行
                        </Button>
                      </Tooltip>
                      {group.rows.length > 1 && (
                        <Tooltip title="删除本行">
                          <Button size="small" type="text" danger icon={<DeleteOutlined />} onClick={() => removeRow(group.id, row.id)} />
                        </Tooltip>
                      )}
                    </div>
                  </div>
                )
              })}

              {dragCard && (
                <div
                  className={`fill-tree-drop-newline${dropTarget === `new-${group.id}` ? ' is-active' : ''}`}
                  onDragOver={e => {
                    e.preventDefault()
                    setDropTarget(`new-${group.id}`)
                  }}
                  onDragLeave={() => setDropTarget(null)}
                  onDrop={e => {
                    e.preventDefault()
                    moveCard(group.id, 'NEW_ROW')
                  }}
                >
                  拖至此处在当前组另起一行
                </div>
              )}
            </div>
          ))}

          <div>
            <Button size="small" type="dashed" icon={<PlusOutlined />} onClick={addGroup}>
              {config.mode === 'continuous' ? `新增分组（从 ${nextGroupNumber} 起）` : `添加第 ${nextGroupNumber} 题`}
            </Button>
          </div>
        </div>

        {selectedEntry && (() => {
          const kind = selectedEntry.card.kind || 'question'
          return (
            <div className="fill-card-inspector">
              <Tag color={kind === 'gap' ? 'cyan' : kind === 'text' ? 'geekblue' : kind === 'line' ? 'default' : 'blue'} style={{ marginInlineEnd: 0 }}>
                {kind === 'gap' ? '当前选中：空白占位' : kind === 'text' ? '当前选中：纯文字' : kind === 'line' ? '当前选中：纯横线' : `当前选中：${labels.get(selectedEntry.card.id) || '无标号'}`}
              </Tag>
              <Select<BlankCardKind>
                size="small"
                style={{ width: 140 }}
                value={kind}
                onChange={nextKind => updateCard(selectedEntry.card.id, {
                  kind: nextKind,
                  ...(nextKind === 'text'
                    ? { text: selectedEntry.card.text || '文字说明' }
                    : nextKind === 'gap'
                      ? { lengthMm: selectedEntry.card.lengthMm || 8, fillEnd: false }
                      : { lengthMm: selectedEntry.card.lengthMm || config.defaultLengthMm }),
                })}
                options={[
                  { value: 'question', label: '题目（题号+横线）' },
                  { value: 'text', label: '纯文字' },
                  { value: 'line', label: '纯横线' },
                  { value: 'gap', label: '空白占位' },
                ]}
              />
              {kind === 'gap' ? (
                <>
                  <Tooltip title="设置空白占位卡片宽度（毫米），也可拖动卡片右侧手柄调整">
                    <InputNumber
                      size="small"
                      min={2}
                      max={160}
                      step={1}
                      style={{ width: 100 }}
                      addonAfter="mm"
                      value={selectedEntry.card.lengthMm || 8}
                      onChange={v => v !== null && updateCard(selectedEntry.card.id, { lengthMm: v })}
                    />
                  </Tooltip>
                  <Space size={4} wrap>
                    {GAP_PRESETS.map(p => (
                      <Button
                        key={p.value}
                        size="small"
                        type={(selectedEntry.card.lengthMm || 8) === p.value ? 'primary' : 'default'}
                        onClick={() => updateCard(selectedEntry.card.id, { lengthMm: p.value })}
                      >
                        {p.label}
                      </Button>
                    ))}
                  </Space>
                </>
              ) : kind === 'text' ? (
                <Input
                  size="small"
                  style={{ width: 260 }}
                  placeholder="输入插入到该位置的文字"
                  value={selectedEntry.card.text ?? ''}
                  onChange={e => updateCard(selectedEntry.card.id, { text: e.target.value })}
                />
              ) : (
                <>
                  <Input
                    size="small"
                    style={{ width: 90 }}
                    placeholder={kind === 'line' ? '可选标号' : '自定义标号'}
                    value={selectedEntry.card.customLabel ?? ''}
                    onChange={e => updateCard(selectedEntry.card.id, { customLabel: e.target.value })}
                  />
                  <Input
                    size="small"
                    style={{ width: 92 }}
                    placeholder="空前文字"
                    value={selectedEntry.card.prefixText}
                    onChange={e => updateCard(selectedEntry.card.id, { prefixText: e.target.value })}
                  />
                  <Tooltip title="设置当前选中项的横线长度（毫米）">
                    <InputNumber
                      size="small"
                      min={6}
                      max={160}
                      disabled={!!selectedEntry.card.fillEnd}
                      style={{ width: 90 }}
                      addonAfter="mm"
                      value={selectedEntry.card.lengthMm}
                      onChange={v => v !== null && updateCard(selectedEntry.card.id, { lengthMm: v })}
                    />
                  </Tooltip>
                  <Checkbox
                    checked={!!selectedEntry.card.fillEnd}
                    onChange={e => updateCard(selectedEntry.card.id, { fillEnd: e.target.checked })}
                  >
                    铺满行末
                  </Checkbox>
                  <Input
                    size="small"
                    style={{ width: 92 }}
                    placeholder="空后文字"
                    value={selectedEntry.card.suffixText}
                    onChange={e => updateCard(selectedEntry.card.id, { suffixText: e.target.value })}
                  />
                </>
              )}
              {allCards.length > 1 && (
                <Button
                  size="small"
                  danger
                  icon={<DeleteOutlined />}
                  onClick={() => removeCard(selectedEntry.card.id)}
                >
                  删除此项
                </Button>
              )}
            </div>
          )
        })()}

        <div className="fill-gen-preview-wrap">
          <div className="fill-gen-preview-head">
            <Text strong style={{ fontSize: 12 }}>纸面实时排版预览（约 {approxHeightMm} mm）</Text>
            <Text type="secondary" style={{ fontSize: 11.5 }}>宽 {Math.round(availableWidthMm)} mm</Text>
          </div>
          <div
            className="fill-gen-preview-sheet rich-editor"
            style={{ width: Math.min(1040, Math.round((availableWidthMm * 96) / 25.4)), maxWidth: '100%', fontSize: `${baseFontSize}pt` }}
            dangerouslySetInnerHTML={{ __html: html || '<p style="color:#94a3b8">请添加填空卡片</p>' }}
          />
        </div>
      </div>
    </Modal>
  )
}
