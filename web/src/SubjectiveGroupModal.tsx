import { useMemo, useState } from 'react'
import { Alert, App, Checkbox, Empty, Form, Input, InputNumber, Modal, Radio, Segmented, Space, Tag, Typography } from 'antd'
import { PlusOutlined } from '@ant-design/icons'
import { Button } from './Button'
import { newQuestion, type Question, type SubjectiveGroupItem, type Template } from './api'
import { buildContinuousGroupHtml } from './fillBlankFormat'
import { mergeToSubjectiveGroup } from './mergeQuestions'
import { compareQuestionNumbers, majorQuestionGroup, nextQuestionNumber, parseQuestionNumbers, questionAllNumbers, questionNumberStr, questionSortKey } from './questionNumbers'
import { initialSubjectiveRegion, syncSubjectiveQuestionHeights } from './sheetRegions'

const { Text } = Typography

type CreateMode = 'range' | 'existing'
type ExistingContentMode = 'keep' | 'fill_blank' | 'line'

function plainPreview(html?: string): string {
  if (!html) return ''
  const text = html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim()
  return text.slice(0, 36)
}

export function SubjectiveGroupBar({
  template,
  page,
  disabled,
  onApplyQuestions,
  onSelectQuestion,
}: {
  template: Template
  page: number
  disabled?: boolean
  onApplyQuestions: (questions: Question[], createdId?: string, targetPage?: number) => void
  onSelectQuestion: (id: string, page?: number) => void
}) {
  const [open, setOpen] = useState(false)
  const [createMode, setCreateMode] = useState<CreateMode>('range')
  const [numbersText, setNumbersText] = useState('')
  const [perPoints, setPerPoints] = useState<number>(1.5)
  const [style, setStyle] = useState<'rich' | 'line'>('rich')
  const [selectedExistingIds, setSelectedExistingIds] = useState<string[]>([])
  const [existingContentMode, setExistingContentMode] = useState<ExistingContentMode>('keep')
  const { message } = App.useApp()

  const nextNum = useMemo(
    () => nextQuestionNumber(template.questions.flatMap(questionAllNumbers)),
    [template.questions],
  )

  const eligibleExisting = useMemo(
    () =>
      template.questions
        .filter(q => q.type === 'subjective' && !q.parts && !q.print_parts && !q.group_items?.length)
        .sort((a, b) => compareQuestionNumbers(a.number, b.number)),
    [template.questions],
  )

  const autoGroups = useMemo(() => {
    const byMajor = new Map<number, { major: number; label: string; items: Question[] }>()
    for (const q of eligibleExisting) {
      const grp = majorQuestionGroup(q)
      if (!grp.isSub || grp.major === null) continue
      const entry = byMajor.get(grp.major) || { major: grp.major, label: grp.label, items: [] }
      entry.items.push(q)
      byMajor.set(grp.major, entry)
    }
    return [...byMajor.values()].filter(g => g.items.length >= 2).sort((a, b) => a.major - b.major)
  }, [eligibleExisting])

  const parsedPreview = useMemo(() => {
    if (!numbersText.trim()) return { numbers: [] as (number | string)[], error: '' }
    try {
      const numbers = parseQuestionNumbers(numbersText)
      if (numbers.length < 2) return { numbers, error: '主观题组至少包含 2 个小题' }
      const existing = new Set(template.questions.flatMap(questionAllNumbers).map(questionNumberStr))
      const dup = numbers.filter(n => existing.has(questionNumberStr(n)))
      if (dup.length) return { numbers, error: `题号重复：${dup.join('、')}` }
      return { numbers, error: '' }
    } catch (err) {
      return { numbers: [], error: (err as Error).message }
    }
  }, [numbersText, template.questions])

  const selectedExistingQuestions = useMemo(() => {
    const idSet = new Set(selectedExistingIds)
    return eligibleExisting.filter(q => idSet.has(q.id))
  }, [eligibleExisting, selectedExistingIds])

  const existingTotalPoints = useMemo(
    () => Math.round(selectedExistingQuestions.reduce((sum, q) => sum + Math.round((Number(q.points) || 0) * 100), 0)) / 100,
    [selectedExistingQuestions],
  )

  function openCreate() {
    setCreateMode(eligibleExisting.length >= 2 ? 'existing' : 'range')
    setNumbersText(`${nextNum}-${nextNum + 4}`)
    setPerPoints(1.5)
    setStyle('rich')
    setSelectedExistingIds([])
    setExistingContentMode('keep')
    setOpen(true)
  }

  function handleCreate() {
    if (createMode === 'existing') {
      if (selectedExistingQuestions.length < 2) return
      try {
        let merged = mergeToSubjectiveGroup(template.questions, selectedExistingQuestions.map(q => q.id))
        const targetWidth = merged.regions[0]?.width ?? (template.paper === 'A3' ? 124 : 186)
        if (existingContentMode === 'fill_blank' || (existingContentMode === 'keep' && !(merged.content_html || '').trim() && merged.style !== 'line')) {
          merged = {
            ...merged,
            style: 'rich',
            content_html: buildContinuousGroupHtml(
              selectedExistingQuestions.map(q => q.number),
              targetWidth,
              template.font_size ?? 9,
              24,
            ),
          }
        } else if (existingContentMode === 'line') {
          merged = {
            ...merged,
            style: 'line',
            lines: Math.max(3, Math.min(20, selectedExistingQuestions.length)),
            content_html: undefined,
          }
        }
        if (!merged.regions.length) {
          const starter = initialSubjectiveRegion(template, page)
          if (starter) merged = { ...merged, regions: [starter] }
        }
        const ids = new Set(selectedExistingQuestions.map(q => q.id))
        const filtered = template.questions.filter(q => !ids.has(q.id))
        const insertAt = template.questions.findIndex(q => ids.has(q.id))
        filtered.splice(Math.max(0, insertAt), 0, merged)
        const synced = syncSubjectiveQuestionHeights({ ...template, questions: filtered }, new Set([merged.id]))
        onApplyQuestions(synced.questions, merged.id, merged.regions[0]?.page ?? page)
        onSelectQuestion(merged.id, merged.regions[0]?.page ?? page)
        setOpen(false)
        message.success(`已从已有题目创建主观题组（共 ${selectedExistingQuestions.length} 题，${existingTotalPoints} 分）`)
      } catch (err) {
        message.warning((err as Error).message)
      }
      return
    }

    if (parsedPreview.error || parsedPreview.numbers.length < 2) return
    const items: SubjectiveGroupItem[] = parsedPreview.numbers.map(num => ({
      number: num,
      points: Math.round(perPoints * 100) / 100,
    }))
    const totalPoints = Math.round(items.reduce((s, it) => s + Math.round(it.points * 100), 0)) / 100
    const starter = initialSubjectiveRegion(template, page)
    const contentHtml =
      style === 'rich'
        ? buildContinuousGroupHtml(
            parsedPreview.numbers,
            starter?.width ?? (template.paper === 'A3' ? 124 : 186),
            template.font_size ?? 9,
            24,
          )
        : undefined
    const q: Question = {
      ...newQuestion(items[0].number),
      group_mode: 'single_box',
      group_items: items,
      show_number: false,
      points: totalPoints,
      style,
      ...(style === 'line' ? { lines: Math.max(3, Math.min(20, items.length)) } : {}),
      ...(contentHtml ? { content_html: contentHtml } : {}),
      regions: starter ? [starter] : [],
    }
    const nextQuestions = [...template.questions, q]
    const synced = syncSubjectiveQuestionHeights({ ...template, questions: nextQuestions }, new Set([q.id]))
    onApplyQuestions(synced.questions, q.id, starter?.page ?? page)
    onSelectQuestion(q.id, starter?.page ?? page)
    setOpen(false)
    message.success(`已创建主观题组 ${items[0].number}–${items[items.length - 1].number}，双击框内可用填空生成器微调排版`)
  }

  function mergeAutoGroup(items: Question[]) {
    try {
      const merged = mergeToSubjectiveGroup(template.questions, items.map(i => i.id))
      const ids = new Set(items.map(i => i.id))
      const filtered = template.questions.filter(q => !ids.has(q.id))
      const insertAt = template.questions.findIndex(q => ids.has(q.id))
      filtered.splice(Math.max(0, insertAt), 0, merged)
      const synced = syncSubjectiveQuestionHeights({ ...template, questions: filtered }, new Set([merged.id]))
      onApplyQuestions(synced.questions, merged.id, merged.regions[0]?.page)
      onSelectQuestion(merged.id, merged.regions[0]?.page)
      message.success(`已将 ${items.map(i => i.number).join('、')} 合并为单框主观题组`)
    } catch (err) {
      message.warning((err as Error).message)
    }
  }

  const okDisabled =
    createMode === 'range'
      ? !!parsedPreview.error || parsedPreview.numbers.length < 2
      : selectedExistingQuestions.length < 2

  return (
    <>
      <Button size="small" icon={<PlusOutlined />} disabled={disabled} onClick={openCreate}>
        新建主观题组
      </Button>
      {!disabled && autoGroups.length > 0 && (
        <div className="question-batch-bar" style={{ width: '100%' }}>
          <Space wrap size={6}>
            <Text style={{ fontSize: 12 }}>按大题号识别到可扩展题组：</Text>
            {autoGroups.map(g => (
              <Button key={g.major} size="small" type="link" style={{ paddingInline: 4 }} onClick={() => mergeAutoGroup(g.items)}>
                合并 {g.label}（{g.items.sort((a, b) => questionSortKey(a.number)[0] - questionSortKey(b.number)[0] || (questionSortKey(a.number)[1] ?? 0) - (questionSortKey(b.number)[1] ?? 0)).map(i => i.number).join('、')}）
              </Button>
            ))}
          </Space>
        </div>
      )}
      <Modal
        title="新建单框主观题组"
        open={open}
        width={620}
        onCancel={() => setOpen(false)}
        onOk={handleCreate}
        okText="创建题组"
        okButtonProps={{ disabled: okDisabled }}
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Segmented<CreateMode>
            block
            value={createMode}
            onChange={setCreateMode}
            options={[
              { value: 'range', label: '新建题号范围' },
              { value: 'existing', label: `从已有主观题选择（可选 ${eligibleExisting.length} 题）` },
            ]}
          />

          <Alert
            type="info"
            showIcon
            message="适合英语填空（如 56–65）或连续小问：整块在同一框内编辑、整框拖动，阅卷时可在分配池自由拆合给分。"
          />

          {createMode === 'range' ? (
            <Form layout="vertical">
              <Form.Item
                label="题号范围或列表"
                validateStatus={parsedPreview.error ? 'error' : undefined}
                help={parsedPreview.error || `支持 56-65、26.1-26.4、1.1,1.2；已识别 ${parsedPreview.numbers.length} 空`}
              >
                <Input
                  value={numbersText}
                  onChange={e => setNumbersText(e.target.value)}
                  placeholder="如 56-65 或 26.1-26.3"
                />
              </Form.Item>
              <Space wrap size={16}>
                <Form.Item label="每空分值">
                  <InputNumber min={0.01} precision={2} value={perPoints} onChange={v => v && setPerPoints(v)} />
                </Form.Item>
                <Form.Item label="作答样式">
                  <Radio.Group value={style} onChange={e => setStyle(e.target.value)} options={[
                    { label: '预置填空横线（富文本）', value: 'rich' },
                    { label: '纯答题横线', value: 'line' },
                  ]} />
                </Form.Item>
              </Space>
              {parsedPreview.numbers.length >= 2 && (
                <Tag color="blue">
                  合计满分：{Math.round(parsedPreview.numbers.length * perPoints * 100) / 100} 分 · 创建后默认隐藏外框系统题号
                </Tag>
              )}
            </Form>
          ) : (
            <Space direction="vertical" size={10} style={{ width: '100%' }}>
              {eligibleExisting.length < 2 ? (
                <Empty description="当前至少需要 2 道未成组的独立主观题，请先添加题目或改用「新建题号范围」" />
              ) : (
                <>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      勾选至少 2 道题合并为一个单框题组（保留各题原题号与原分值）：
                    </Text>
                    <Space size={6}>
                      <Button size="small" onClick={() => setSelectedExistingIds(eligibleExisting.map(q => q.id))}>全选</Button>
                      <Button size="small" onClick={() => setSelectedExistingIds([])}>清空</Button>
                    </Space>
                  </div>
                  <div style={{ maxHeight: 240, overflow: 'auto', border: '1px solid #e2e8f0', borderRadius: 6, padding: '6px 10px', display: 'grid', gap: 6 }}>
                    {eligibleExisting.map(q => {
                      const checked = selectedExistingIds.includes(q.id)
                      const preview = plainPreview(q.content_html)
                      return (
                        <label
                          key={q.id}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            padding: '5px 8px',
                            borderRadius: 5,
                            background: checked ? '#eff6ff' : '#f8fafc',
                            border: `1px solid ${checked ? '#93c5fd' : '#e2e8f0'}`,
                            cursor: 'pointer',
                          }}
                        >
                          <Space size={8}>
                            <Checkbox
                              checked={checked}
                              onChange={e => {
                                setSelectedExistingIds(prev =>
                                  e.target.checked ? [...prev, q.id] : prev.filter(id => id !== q.id),
                                )
                              }}
                            />
                            <strong>第 {q.print_label || q.number} 题</strong>
                            <Tag style={{ marginInlineEnd: 0 }}>{q.points} 分</Tag>
                            <Tag style={{ marginInlineEnd: 0 }}>
                              {q.regions.length ? [...new Set(q.regions.map(r => (r.page === 1 ? '正' : '背')))].join('/') : '待框选'}
                            </Tag>
                          </Space>
                          <Text type="secondary" style={{ fontSize: 12, maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {preview || (q.style === 'line' ? `横线 ${q.lines ?? 5} 行` : '空白题区')}
                          </Text>
                        </label>
                      )
                    })}
                  </div>
                  <div>
                    <Text style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>框内排版方式</Text>
                    <Radio.Group
                      size="small"
                      value={existingContentMode}
                      onChange={e => setExistingContentMode(e.target.value)}
                      options={[
                        { value: 'keep', label: '合并原有题干内容（全空时自动配填空横线）' },
                        { value: 'fill_blank', label: '按题号生成填空横线' },
                        { value: 'line', label: '纯答题横线' },
                      ]}
                    />
                  </div>
                  {selectedExistingQuestions.length >= 2 && (
                    <Tag color="blue">
                      已选 {selectedExistingQuestions.length} 题 · 合计满分：{existingTotalPoints} 分 · 创建后保留所有小题号并支持分配池拆合给分
                    </Tag>
                  )}
                </>
              )}
            </Space>
          )}
        </Space>
      </Modal>
    </>
  )
}
