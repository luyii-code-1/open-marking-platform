import { useEffect, useMemo, useState } from 'react'
import { BorderOutlined, CheckOutlined, EditOutlined, MenuOutlined, TableOutlined } from '@ant-design/icons'
import { Checkbox, Divider, Form, Input, InputNumber, Modal, Radio, Space, Switch, Tag, Typography } from 'antd'
import { newQuestion, type Question, type ScoringPoint, type Template } from './api'
import { nextQuestionNumber, parseFlexibleQuestionNumber, questionAllNumbers, questionNumberStr } from './questionNumbers'
import { ScoringPointsEditor, summarizeScoringPoints } from './ScoringPointsEditor'
import { initialSubjectiveRegion } from './sheetRegions'

const { Text } = Typography

type SubjectiveStyle = 'line' | 'rich' | 'grid' | 'none'

const STYLE_CARDS: { value: SubjectiveStyle; title: string; desc: string; icon: React.ReactNode }[] = [
  {
    value: 'line',
    title: '横线铺满',
    desc: '横线作默认底内容铺满题框，上方题干/插图覆盖自动留空',
    icon: <MenuOutlined />,
  },
  {
    value: 'rich',
    title: '富文本 / 填空',
    desc: '适合化学式、填空短横线或图文混排作答区',
    icon: <EditOutlined />,
  },
  {
    value: 'grid',
    title: '作文方格',
    desc: '按格子尺寸绘制标准方格作文区',
    icon: <TableOutlined />,
  },
  {
    value: 'none',
    title: '底图或空白',
    desc: '仅保留题框边框，适合解答题留白或配合底图',
    icon: <BorderOutlined />,
  },
]

export function AddSubjectiveModal({
  open,
  template,
  page,
  onCancel,
  onConfirm,
}: {
  open: boolean
  template: Template
  page: number
  onCancel: () => void
  onConfirm: (question: Question) => void
}) {
  const defaultNum = useMemo(
    () => nextQuestionNumber(template.questions.flatMap(questionAllNumbers)),
    [template.questions],
  )
  const [numberText, setNumberText] = useState('')
  const [points, setPoints] = useState<number>(10)
  const [style, setStyle] = useState<SubjectiveStyle>('line')
  const [lineSpacing, setLineSpacing] = useState<number>(8.5)
  const [lines, setLines] = useState<number>(5)
  const [cellSize, setCellSize] = useState<number>(8)
  const [reviewMode, setReviewMode] = useState<'single' | 'double'>('single')
  const [showNumber, setShowNumber] = useState<boolean>(false)
  const [note, setNote] = useState<string>('')
  const [enableScoringPoints, setEnableScoringPoints] = useState<boolean>(false)
  const [scoringPoints, setScoringPoints] = useState<ScoringPoint[] | undefined>(undefined)

  useEffect(() => {
    if (!open) return
    setNumberText(String(defaultNum))
    setPoints(10)
    setStyle('line')
    setLineSpacing(8.5)
    setLines(5)
    setCellSize(8)
    setReviewMode('single')
    setShowNumber(false)
    setNote('')
    setEnableScoringPoints(false)
    setScoringPoints(undefined)
  }, [open, defaultNum])

  const parsedNum = useMemo(() => parseFlexibleQuestionNumber(numberText), [numberText])
  const numberError = useMemo(() => {
    if (parsedNum === null) return '请输入有效题号（如 17 或 26.1）'
    const conflict = template.questions.some(other =>
      questionAllNumbers(other).some(n => questionNumberStr(n) === questionNumberStr(parsedNum)),
    )
    if (conflict) return `第 ${parsedNum} 题已存在，请更换题号`
    return ''
  }, [parsedNum, template.questions])

  const spSummary = useMemo(
    () => (enableScoringPoints && scoringPoints?.length ? summarizeScoringPoints(scoringPoints) : null),
    [enableScoringPoints, scoringPoints],
  )
  const effectivePoints = spSummary ? spSummary.totalPoints : points

  const handleOk = () => {
    if (numberError || parsedNum === null) return
    const starter = initialSubjectiveRegion(template, page)
    const base = newQuestion(parsedNum)
    const nextQ: Question = {
      ...base,
      points: effectivePoints,
      step: spSummary ? spSummary.step : base.step,
      review_mode: reviewMode,
      threshold: reviewMode === 'double' ? Math.min(2, effectivePoints) : base.threshold,
      threshold_inclusive: false,
      show_number: showNumber,
      ...(note.trim() ? { note: note.trim() } : {}),
      style,
      ...(style === 'line'
        ? { line_fill: true, line_spacing: lineSpacing, lines }
        : { line_fill: false }),
      ...(style === 'grid' ? { cell_size: cellSize } : {}),
      ...(enableScoringPoints && scoringPoints?.length ? { scoring_points: scoringPoints } : {}),
      regions: starter ? [starter] : [],
    }
    onConfirm(nextQ)
  }

  return (
    <Modal
      title={template.sides === 2 ? `添加主观题（当前：${page === 2 ? '背面' : '正面'}）` : '添加主观题'}
      open={open}
      width={680}
      okText="添加题目"
      cancelText="取消"
      okButtonProps={{ disabled: !!numberError || (enableScoringPoints && (!scoringPoints || !scoringPoints.length)) }}
      onCancel={onCancel}
      onOk={handleOk}
    >
      <Form layout="vertical">
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 12 }}>
          <Form.Item
            label="题号"
            validateStatus={numberError ? 'error' : undefined}
            help={numberError || '支持正整数或 26.1'}
            style={{ marginBottom: 12 }}
          >
            <Input
              value={numberText}
              onChange={e => setNumberText(e.target.value)}
              placeholder="如 17"
              onPressEnter={handleOk}
            />
          </Form.Item>
          <Form.Item label="题目总分（分）" style={{ marginBottom: 12 }}>
            <InputNumber
              style={{ width: '100%' }}
              min={0.01}
              precision={2}
              disabled={!!spSummary}
              value={effectivePoints}
              onChange={v => v !== null && v > 0 && setPoints(v)}
            />
          </Form.Item>
          <Form.Item label="评阅方式" style={{ marginBottom: 12 }}>
            <Radio.Group
              value={reviewMode}
              onChange={e => setReviewMode(e.target.value)}
              optionType="button"
              buttonStyle="solid"
              style={{ width: '100%', display: 'flex' }}
            >
              <Radio.Button value="single" style={{ flex: 1, textAlign: 'center' }}>单评</Radio.Button>
              <Radio.Button value="double" style={{ flex: 1, textAlign: 'center' }}>双评</Radio.Button>
            </Radio.Group>
          </Form.Item>
        </div>

        <Form.Item label="选择作答区类型" style={{ marginBottom: 12 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10 }}>
            {STYLE_CARDS.map(card => {
              const selected = style === card.value
              return (
                <button
                  key={card.value}
                  type="button"
                  onClick={() => setStyle(card.value)}
                  style={{
                    textAlign: 'left',
                    padding: '10px 12px',
                    borderRadius: 8,
                    border: `1.5px solid ${selected ? '#1677ff' : '#d9d9d9'}`,
                    background: selected ? '#f0f7ff' : '#fff',
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'flex-start',
                    justifyContent: 'space-between',
                    gap: 8,
                    transition: 'border-color 0.15s, background 0.15s',
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600, fontSize: 13.5, display: 'flex', alignItems: 'center', gap: 6, color: selected ? '#1677ff' : '#0f172a' }}>
                      {card.icon}
                      <span>{card.title}</span>
                    </div>
                    <div style={{ fontSize: 12, color: '#64748b', marginTop: 4, lineHeight: 1.4 }}>{card.desc}</div>
                  </div>
                  {selected && <CheckOutlined style={{ color: '#1677ff', fontSize: 13, marginTop: 2, flexShrink: 0 }} />}
                </button>
              )
            })}
          </div>
        </Form.Item>

        {style === 'line' && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: 10 }}>
            <Form.Item label="横线行距（毫米）" extra="横线按此行距自动铺满框内可用空间" style={{ marginBottom: 6 }}>
              <InputNumber min={5} max={20} step={0.5} style={{ width: '100%' }} value={lineSpacing} onChange={v => v !== null && setLineSpacing(v)} />
            </Form.Item>
            <Form.Item label="初始框高参考行数" extra="拖动题框高度后将自动按行距铺满" style={{ marginBottom: 6 }}>
              <InputNumber min={1} max={100} precision={0} style={{ width: '100%' }} value={lines} onChange={v => v !== null && setLines(v)} />
            </Form.Item>
          </div>
        )}

        {style === 'grid' && (
          <Form.Item label="作文格大小（毫米）" style={{ marginBottom: 10 }}>
            <InputNumber min={4} max={20} step={0.5} value={cellSize} onChange={v => v !== null && setCellSize(v)} />
          </Form.Item>
        )}

        <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', marginBottom: 8 }}>
          <Checkbox checked={showNumber} onChange={e => setShowNumber(e.target.checked)}>
            在题卡框角显示系统题号
          </Checkbox>
          <Input
            style={{ flex: 1, minWidth: 220 }}
            allowClear
            maxLength={500}
            placeholder="题框顶部说明文字（选填，如：本题满分 12 分）"
            value={note}
            onChange={e => setNote(e.target.value)}
          />
        </div>

        <Divider style={{ margin: '10px 0' }} />

        <Space direction="vertical" size={8} style={{ width: '100%' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <Space size={8}>
              <Switch
                size="small"
                checked={enableScoringPoints}
                onChange={checked => {
                  setEnableScoringPoints(checked)
                  if (checked && !scoringPoints?.length) {
                    setScoringPoints([
                      { id: `sp-${Date.now().toString(36)}-1`, label: '(1)', max_points: Math.round((points / 2) * 100) / 100, step: 0.5 },
                      { id: `sp-${Date.now().toString(36)}-2`, label: '(2)', max_points: Math.round((points - Math.round((points / 2) * 100) / 100) * 100) / 100, step: 0.5 },
                    ])
                  }
                }}
              />
              <Text strong style={{ fontSize: 13 }}>配置大题内「得分点」（分步给分）</Text>
            </Space>
            {enableScoringPoints && scoringPoints?.length && <Tag color="cyan">共 {scoringPoints.length} 个得分点</Tag>}
          </div>
          {enableScoringPoints && (
            <ScoringPointsEditor
              value={scoringPoints}
              questionPoints={points}
              onChange={next => {
                setScoringPoints(next)
                if (!next?.length) setEnableScoringPoints(false)
              }}
            />
          )}
        </Space>
      </Form>
    </Modal>
  )
}
