import { useEffect, useMemo, useRef, useState } from 'react'
import {
  BorderOutlined,
  CheckOutlined,
  DeleteOutlined,
  EditOutlined,
  MenuOutlined,
  PlusOutlined,
  TableOutlined,
} from '@ant-design/icons'
import { App, Checkbox, Form, Input, InputNumber, Modal, Radio, Space, Switch, Tag, Typography } from 'antd'
import { Button } from './Button'
import { newQuestion, type Question, type Region, type ScoringPoint, type Template } from './api'
import { nextQuestionNumber, parseFlexibleQuestionNumber, questionAllNumbers, questionNumberStr } from './questionNumbers'
import { ScoringPointsEditor, summarizeScoringPoints, validateScoringPoints } from './ScoringPointsEditor'
import { initialSubjectiveRegion } from './sheetRegions'

const { Text } = Typography

type SubjectiveStyle = 'line' | 'rich' | 'grid' | 'none'

type DraftRegionConfig = {
  key: string
  page: number
  style: SubjectiveStyle
  lineFill: boolean
  lineSpacing: number
  lines: number
  cellSize: number
  showNumber: boolean
  note: string
}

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

function makeFreshDraftRegion(page: number): DraftRegionConfig {
  return {
    key: crypto.randomUUID(),
    page,
    style: 'line',
    lineFill: true,
    lineSpacing: 8.5,
    lines: 5,
    cellSize: 8,
    showNumber: false,
    note: '',
  }
}

function serializeDraftState(state: {
  numberText: string
  points: number
  reviewMode: 'single' | 'double'
  enableScoringPoints: boolean
  scoringPoints?: ScoringPoint[]
  regions: DraftRegionConfig[]
}): string {
  return JSON.stringify({
    ...state,
    regions: state.regions.map(({ key: _k, ...rest }) => rest),
  })
}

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
  const { modal } = App.useApp()
  const defaultNum = useMemo(
    () => nextQuestionNumber(template.questions.flatMap(questionAllNumbers)),
    [template.questions],
  )
  const [numberText, setNumberText] = useState('')
  const [points, setPoints] = useState<number>(10)
  const [reviewMode, setReviewMode] = useState<'single' | 'double'>('single')
  const [enableScoringPoints, setEnableScoringPoints] = useState<boolean>(false)
  const [scoringPoints, setScoringPoints] = useState<ScoringPoint[] | undefined>(undefined)
  const [draftRegions, setDraftRegions] = useState<DraftRegionConfig[]>(() => [makeFreshDraftRegion(page)])
  const initialSnapRef = useRef<string>('')

  useEffect(() => {
    if (!open) return
    const initNum = String(defaultNum)
    const initRegions = [makeFreshDraftRegion(page)]
    setNumberText(initNum)
    setPoints(10)
    setReviewMode('single')
    setEnableScoringPoints(false)
    setScoringPoints(undefined)
    setDraftRegions(initRegions)
    initialSnapRef.current = serializeDraftState({
      numberText: initNum,
      points: 10,
      reviewMode: 'single',
      enableScoringPoints: false,
      scoringPoints: undefined,
      regions: initRegions,
    })
  }, [open, defaultNum, page])

  const isDirty = useMemo(() => {
    if (!open) return false
    const current = serializeDraftState({
      numberText,
      points,
      reviewMode,
      enableScoringPoints,
      scoringPoints,
      regions: draftRegions,
    })
    return current !== initialSnapRef.current
  }, [open, numberText, points, reviewMode, enableScoringPoints, scoringPoints, draftRegions])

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
  const spErrors = useMemo(
    () => (enableScoringPoints ? validateScoringPoints(scoringPoints) : []),
    [enableScoringPoints, scoringPoints],
  )
  const effectivePoints = spSummary ? spSummary.totalPoints : points

  const updateDraftRegion = (idx: number, patch: Partial<DraftRegionConfig>) => {
    setDraftRegions(prev => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)))
  }

  const requestClose = () => {
    if (!isDirty) {
      onCancel()
      return
    }
    modal.confirm({
      title: '放弃添加主观题？',
      content: '当前配置内容尚未添加保存，确定放弃并退出吗？',
      okText: '放弃并退出',
      okButtonProps: { danger: true },
      cancelText: '继续编辑',
      onOk: onCancel,
    })
  }

  const handleOk = () => {
    if (numberError || parsedNum === null) return
    if (enableScoringPoints && (!scoringPoints?.length || spErrors.length > 0)) return
    const base = newQuestion(parsedNum)
    const builtRegions: Region[] = []
    let virtualTemplate: Template = template

    for (const dr of draftRegions) {
      const starter = initialSubjectiveRegion(virtualTemplate, dr.page)
      const fallback: Region = {
        page: dr.page,
        x: 12,
        y: 100,
        width: template.paper === 'A3' ? 194 : 186,
        height: 28,
        min_height: 28,
        anchor_page: dr.page,
        anchor_x: 12,
        anchor_y: 100,
      }
      const pos = starter || fallback
      const reg: Region = {
        page: pos.page,
        x: pos.x,
        y: pos.y,
        width: pos.width,
        height: pos.height,
        min_height: pos.min_height,
        anchor_page: pos.anchor_page,
        anchor_x: pos.anchor_x,
        anchor_y: pos.anchor_y,
        style: dr.style,
        line_fill: dr.style === 'line' ? dr.lineFill : false,
        ...(dr.style === 'line' ? { line_spacing: dr.lineSpacing, lines: dr.lines } : {}),
        ...(dr.style === 'grid' ? { cell_size: dr.cellSize } : {}),
        show_number: dr.showNumber,
        note: dr.note.trim(),
        content_html: '',
      }
      builtRegions.push(reg)
      virtualTemplate = {
        ...virtualTemplate,
        questions: [...virtualTemplate.questions, { ...base, regions: builtRegions }],
      }
    }

    const firstDraft = draftRegions[0]
    const nextQ: Question = {
      ...base,
      points: effectivePoints,
      step: spSummary ? spSummary.step : base.step,
      review_mode: reviewMode,
      threshold: reviewMode === 'double' ? Math.min(2, effectivePoints) : base.threshold,
      threshold_inclusive: false,
      show_number: firstDraft?.showNumber ?? false,
      ...(firstDraft?.note.trim() ? { note: firstDraft.note.trim() } : {}),
      style: firstDraft?.style ?? 'line',
      ...(firstDraft?.style === 'line'
        ? { line_fill: firstDraft.lineFill, line_spacing: firstDraft.lineSpacing, lines: firstDraft.lines }
        : { line_fill: false }),
      ...(firstDraft?.style === 'grid' ? { cell_size: firstDraft.cellSize } : {}),
      ...(enableScoringPoints && scoringPoints?.length ? { scoring_points: scoringPoints } : {}),
      regions: builtRegions,
    }
    onConfirm(nextQ)
  }

  return (
    <Modal
      title={template.sides === 2 ? `添加主观题（当前页：${page === 2 ? '背面' : '正面'}）` : '添加主观题'}
      open={open}
      width="min(980px, 94vw)"
      style={{ top: 24 }}
      okText="添加题目"
      cancelText="取消"
      okButtonProps={{
        disabled:
          !!numberError ||
          !draftRegions.length ||
          (enableScoringPoints && (!scoringPoints?.length || spErrors.length > 0)),
      }}
      onCancel={requestClose}
      onOk={handleOk}
    >
      <div className="add-subj-layout">
        <div className="add-subj-panel">
          <div className="add-subj-panel-title">
            <span>题目基础信息与独立答题区（共 {draftRegions.length} 个区域）</span>
            <Button
              size="small"
              type="primary"
              ghost
              icon={<PlusOutlined />}
              onClick={() => setDraftRegions(prev => [...prev, makeFreshDraftRegion(page)])}
            >
              新增独立答题区
            </Button>
          </div>

          <Form layout="vertical">
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
              <Form.Item
                label="题号"
                validateStatus={numberError ? 'error' : undefined}
                help={numberError || '支持正整数或 26.1'}
                style={{ marginBottom: 10 }}
              >
                <Input
                  value={numberText}
                  onChange={e => setNumberText(e.target.value)}
                  placeholder="如 17"
                  onPressEnter={handleOk}
                />
              </Form.Item>
              <Form.Item label="题目总分（分）" style={{ marginBottom: 10 }}>
                <InputNumber
                  style={{ width: '100%' }}
                  min={0.01}
                  precision={2}
                  disabled={!!spSummary}
                  value={effectivePoints}
                  onChange={v => v !== null && v > 0 && setPoints(v)}
                />
              </Form.Item>
              <Form.Item label="评阅方式" style={{ marginBottom: 10 }}>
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
          </Form>

          <div className="subj-region-list" style={{ maxHeight: '52vh', overflowY: 'auto', paddingRight: 2 }}>
            {draftRegions.map((dr, idx) => (
              <div key={dr.key} className="subj-region-card">
                <div className="subj-region-head">
                  <Space size={6} wrap>
                    <Tag color="blue" style={{ marginInlineEnd: 0 }}>答题区域 {idx + 1}</Tag>
                    {idx > 0 && <Tag style={{ marginInlineEnd: 0 }}>全新独立配置</Tag>}
                    {template.sides === 2 && (
                      <Radio.Group
                        size="small"
                        value={dr.page}
                        onChange={e => updateDraftRegion(idx, { page: e.target.value })}
                        options={[
                          { label: '正面', value: 1 },
                          { label: '背面', value: 2 },
                        ]}
                      />
                    )}
                  </Space>
                  {draftRegions.length > 1 && (
                    <Button
                      size="small"
                      type="text"
                      danger
                      icon={<DeleteOutlined />}
                      onClick={() => setDraftRegions(prev => prev.filter((_, i) => i !== idx))}
                    >
                      移除此区
                    </Button>
                  )}
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 }}>
                  {STYLE_CARDS.map(card => {
                    const selected = dr.style === card.value
                    return (
                      <button
                        key={card.value}
                        type="button"
                        onClick={() => updateDraftRegion(idx, { style: card.value, ...(card.value === 'line' ? { lineFill: true } : {}) })}
                        style={{
                          textAlign: 'left',
                          padding: '8px 10px',
                          borderRadius: 7,
                          border: `1.5px solid ${selected ? '#1677ff' : '#d9d9d9'}`,
                          background: selected ? '#f0f7ff' : '#fff',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'flex-start',
                          justifyContent: 'space-between',
                          gap: 6,
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 600, fontSize: 13, display: 'flex', alignItems: 'center', gap: 5, color: selected ? '#1677ff' : '#0f172a' }}>
                            {card.icon}
                            <span>{card.title}</span>
                          </div>
                          <div style={{ fontSize: 11.5, color: '#64748b', marginTop: 2, lineHeight: 1.35 }}>{card.desc}</div>
                        </div>
                        {selected && <CheckOutlined style={{ color: '#1677ff', fontSize: 12, marginTop: 2, flexShrink: 0 }} />}
                      </button>
                    )
                  })}
                </div>

                {dr.style === 'line' && (
                  <div className="subj-region-params">
                    <Checkbox checked={dr.lineFill} onChange={e => updateDraftRegion(idx, { lineFill: e.target.checked })}>
                      铺满底层横线
                    </Checkbox>
                    {dr.lineFill && (
                      <span className="subj-inline-field">
                        <span className="subj-inline-label">行距</span>
                        <InputNumber
                          size="small"
                          min={5}
                          max={20}
                          step={0.5}
                          style={{ width: 64 }}
                          value={dr.lineSpacing}
                          onChange={v => v !== null && updateDraftRegion(idx, { lineSpacing: v })}
                        />
                        <span className="subj-inline-unit">mm</span>
                      </span>
                    )}
                    <span className="subj-inline-field">
                      <span className="subj-inline-label">{dr.lineFill ? '参考' : '行数'}</span>
                      <InputNumber
                        size="small"
                        min={1}
                        max={100}
                        precision={0}
                        style={{ width: 60 }}
                        value={dr.lines}
                        onChange={v => v !== null && updateDraftRegion(idx, { lines: Math.max(1, Math.round(v)) })}
                      />
                      <span className="subj-inline-unit">行</span>
                    </span>
                  </div>
                )}

                {dr.style === 'grid' && (
                  <div className="subj-region-params">
                    <span className="subj-inline-field">
                      <span className="subj-inline-label">方格</span>
                      <InputNumber
                        size="small"
                        min={4}
                        max={20}
                        step={0.5}
                        style={{ width: 64 }}
                        value={dr.cellSize}
                        onChange={v => v !== null && updateDraftRegion(idx, { cellSize: v })}
                      />
                      <span className="subj-inline-unit">mm</span>
                    </span>
                  </div>
                )}

                <div className="subj-region-params">
                  <Checkbox checked={dr.showNumber} onChange={e => updateDraftRegion(idx, { showNumber: e.target.checked })}>
                    显示系统题号
                  </Checkbox>
                  <Input
                    size="small"
                    style={{ flex: 1, minWidth: 180 }}
                    allowClear
                    maxLength={500}
                    placeholder="本区顶部说明文字（选填，如：满分 12 分）"
                    value={dr.note}
                    onChange={e => updateDraftRegion(idx, { note: e.target.value })}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="add-subj-panel">
          <div className="add-subj-panel-title">
            <Space size={8}>
              <Switch
                size="small"
                checked={enableScoringPoints}
                onChange={checked => {
                  setEnableScoringPoints(checked)
                  if (checked && !scoringPoints?.length) {
                    const p1 = Math.round((points / 2) * 100) / 100
                    const p2 = Math.round((points - p1) * 100) / 100
                    setScoringPoints([
                      { id: `sp-${Date.now().toString(36)}-1`, label: '(1)', max_points: Math.max(0.5, p1), step: 0.5 },
                      { id: `sp-${Date.now().toString(36)}-2`, label: '(2)', max_points: Math.max(0.5, p2), step: 0.5 },
                    ])
                  }
                }}
              />
              <span>大题内「得分点」（分步给分）</span>
            </Space>
            {enableScoringPoints && scoringPoints?.length ? (
              <Tag color="cyan" style={{ marginInlineEnd: 0 }}>共 {scoringPoints.length} 个分点</Tag>
            ) : (
              <Tag style={{ marginInlineEnd: 0 }}>未启用</Tag>
            )}
          </div>

          {enableScoringPoints ? (
            <ScoringPointsEditor
              value={scoringPoints}
              questionPoints={points}
              questionNumber={parsedNum ?? undefined}
              onChange={next => {
                setScoringPoints(next)
                if (!next?.length) setEnableScoringPoints(false)
              }}
            />
          ) : (
            <Space direction="vertical" size={8} style={{ padding: '12px 4px' }}>
              <Text type="secondary" style={{ fontSize: 12.5, lineHeight: 1.6 }}>
                开启后，可针对大题内部小问（如 <Tag>(1)</Tag><Tag>(2)</Tag><Tag>(3)(4)</Tag>）灵活拆分或合并得分点，并按小分点独立设分。
              </Text>
              <Text type="secondary" style={{ fontSize: 12, lineHeight: 1.6 }}>
                • 阅卷页将自动展示每个得分点的给分框，需填满所有空才可提交下一题；
                <br />• 任一空输入 <code>-1</code> 将直接触发整道大题的异常卷挂起确认。
              </Text>
            </Space>
          )}
        </div>
      </div>
    </Modal>
  )
}
