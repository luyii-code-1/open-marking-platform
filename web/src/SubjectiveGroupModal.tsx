import { useMemo, useState } from 'react'
import { Alert, App, Form, Input, InputNumber, Modal, Radio, Space, Tag, Typography } from 'antd'
import { PlusOutlined } from '@ant-design/icons'
import { Button } from './Button'
import { newQuestion, type Question, type SubjectiveGroupItem, type Template } from './api'
import { mergeToSubjectiveGroup } from './mergeQuestions'
import { majorQuestionGroup, nextQuestionNumber, parseQuestionNumbers, questionAllNumbers, questionNumberStr, questionSortKey } from './questionNumbers'
import { initialSubjectiveRegion, syncSubjectiveQuestionHeights } from './sheetRegions'

const { Text } = Typography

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
  const [numbersText, setNumbersText] = useState('')
  const [perPoints, setPerPoints] = useState<number>(1.5)
  const [style, setStyle] = useState<'rich' | 'line'>('rich')
  const { message } = App.useApp()

  const nextNum = useMemo(
    () => nextQuestionNumber(template.questions.flatMap(questionAllNumbers)),
    [template.questions],
  )

  const autoGroups = useMemo(() => {
    const byMajor = new Map<number, { major: number; label: string; items: Question[] }>()
    for (const q of template.questions) {
      if (q.type !== 'subjective' || q.parts || q.print_parts || q.group_items?.length) continue
      const grp = majorQuestionGroup(q)
      if (!grp.isSub || grp.major === null) continue
      const entry = byMajor.get(grp.major) || { major: grp.major, label: grp.label, items: [] }
      entry.items.push(q)
      byMajor.set(grp.major, entry)
    }
    return [...byMajor.values()].filter(g => g.items.length >= 2).sort((a, b) => a.major - b.major)
  }, [template.questions])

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

  function openCreate() {
    setNumbersText(`${nextNum}-${nextNum + 4}`)
    setPerPoints(1.5)
    setStyle('rich')
    setOpen(true)
  }

  function handleCreate() {
    if (parsedPreview.error || parsedPreview.numbers.length < 2) return
    const items: SubjectiveGroupItem[] = parsedPreview.numbers.map(num => ({
      number: num,
      points: Math.round(perPoints * 100) / 100,
    }))
    const totalPoints = Math.round(items.reduce((s, it) => s + Math.round(it.points * 100), 0)) / 100
    const starter = initialSubjectiveRegion(template, page)
    const contentHtml =
      style === 'rich'
        ? `<p data-line-leading="26" style="line-height: 26pt; margin-bottom: 0pt">${items
            .map(it => `${it.number}. <span data-answer-line="24" style="width: 24mm" contenteditable="false" aria-label="24毫米答题线">&nbsp;</span>`)
            .join('  ')}</p>`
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
        onCancel={() => setOpen(false)}
        onOk={handleCreate}
        okText="创建题组"
        okButtonProps={{ disabled: !!parsedPreview.error || parsedPreview.numbers.length < 2 }}
      >
        <Form layout="vertical">
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 12 }}
            message="适合英语填空（如 56–65）或连续小问：整块在同一框内编辑、整框拖动，阅卷时可在分配池自由拆合给分。"
          />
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
      </Modal>
    </>
  )
}
