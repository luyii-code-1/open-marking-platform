import { useState } from 'react'
import { Alert, Col, Modal, Radio, Row, Space, Typography } from 'antd'
import { Button } from './Button'
import type { DraftConflict, DraftConflictChoice, DraftConflictResolution } from './draftSaver'

const fields: Readonly<Record<string, string>> = {
  name: '题卡名称', subtitle: '副标题', paper: '纸张', sides: '面数', font_size: '字号', leading: '行距',
  subject_name: '学科', grade_name: '年级', tags: '自定义标签', target_project_id: '关联考试', description: '制卡说明', html: '文字内容',
  sheet_columns: '分栏', notice_template: '考生须知', column_frame: '分栏线', uniform_subjective: '主观题宽度统一',
  auto_subjective_layout: '主观题自动排版', candidate_length: '考号位数', candidate_enabled: '考号设置',
  questions: '题目', number: '题号', print_label: '打印题号', title: '标题', note: '说明文字', type: '题型', points: '分值',
  options: '选项数', answer: '答案', step: '给分步长', rule: '评分规则', review_mode: '阅卷方式',
  review_layout: '阅卷布局', review_frames: '阅卷区', threshold: '双评阈值', threshold_inclusive: '达到阈值时仲裁',
  regions: '作答区', style: '作答样式', lines: '横线数', cell_size: '格子大小', content_html: '作答说明',
  parts: '小题', print_parts: '打印分块', image_asset_id: '题图', image_height: '题图高度', image_box: '题图位置',
  external_options: '填涂区', choice_group: '选择题分组', choice_style: '填涂样式', shared_choice_frame: '共用填涂框',
  objective_groups: '选择题组', order: '组内排布方式', columns: '列数', locked_regions: '锁定旧版坐标',
  background_assets: '底图', background_boxes: '底图范围', print_notes: '版面文字', forbidden_regions: '禁答区',
  external_sheet: '兼容版式', pages: '纸面', anchors: '定位点', candidate: '考号区', absent: '缺考区',
  x: '横坐标', y: '纵坐标', width: '宽度', height: '高度', page: '纸面',
}
const questionTypes: Readonly<Record<string, string>> = { single: '单选题', multiple: '多选题', subjective: '主观题' }

function conflictLabel({ kind, path, questionNumber }: DraftConflict) {
  if (kind === 'number') return `第 ${questionNumber} 题 · 新增题号重复`
  if (kind === 'order') return path[0] === 'print_notes' ? '版面文字顺序' : '题目顺序'
  if (path[0] === 'print_notes') return [fields.print_notes, ...path.slice(2).map(key => fields[key] ?? key)].join(' · ')
  const inQuestion = path[0] === 'questions' && path.length > 1
  const location = inQuestion ? [questionNumber ? `第 ${questionNumber} 题` : '题目'] : []
  return [...location, ...path.slice(inQuestion ? 2 : 0).map(key => fields[key] ?? key)].join(' · ')
}

function contentPreview(html: string) {
  const parts: string[] = []
  let offset = 0
  for (const tag of html.matchAll(/<[^<>]*>/g)) {
    parts.push(html.slice(offset, tag.index))
    if (/^(?:<\/(?:p|div|li|tr)>|<br\s*\/?>)$/i.test(tag[0])) parts.push('\n')
    offset = tag.index + tag[0].length
  }
  parts.push(html.slice(offset))
  return parts.join('').trim()
}

function valueText(value: unknown, field: string): string {
  if (value === undefined) return '无此项'
  if (value === null || value === '') return '空'
  if (typeof value === 'boolean') return value ? '开启' : '关闭'
  if (field === 'sides' && (value === 1 || value === 2)) return value === 1 ? '单面' : '双面'
  if (field === 'type' && typeof value === 'string') {
    return questionTypes[value] ?? value
  }
  if (typeof value === 'string') {
    if (field === 'content_html' || field === 'html') return contentPreview(value) || '空'
    return value
  }
  if (typeof value === 'number') return String(value)
  if (Array.isArray(value)) {
    if (!value.length) return '空'
    if (field === 'questions') return value.map(item => valueText(item, 'question')).join('\n')
    if (value.every(item => typeof item === 'string' || typeof item === 'number')) return value.join('、')
    if (['regions', 'review_frames', 'external_options'].includes(field)) {
      return value.map(item => {
        if (!item || typeof item !== 'object' || !['x', 'y', 'width', 'height'].every(key => typeof item[key] === 'number')) {
          return JSON.stringify(item)
        }
        const side = item.page === 2 ? '背面 · ' : item.page === 1 ? '正面 · ' : ''
        return `${side}坐标 ${item.x}, ${item.y} · ${item.width} × ${item.height} 毫米`
      }).join('\n')
    }
  }
  if (value && typeof value === 'object' && 'number' in value && typeof value.number === 'number') {
    const merged = 'parts' in value && Array.isArray(value.parts) ? value.parts : []
    const parts = [merged.length ? `合并题 ${merged.map(part => part.number).join('、')}` : `第 ${value.number} 题`]
    if ('type' in value) parts.push(valueText(value.type, 'type'))
    if ('points' in value) parts.push(`${valueText(value.points, 'points')} 分`)
    if ('title' in value && typeof value.title === 'string' && value.title) parts.push(value.title)
    if ('answer' in value && Array.isArray(value.answer) && value.answer.length) parts.push(`答案 ${value.answer.join('、')}`)
    if ('content_html' in value && typeof value.content_html === 'string' && value.content_html) parts.push(contentPreview(value.content_html))
    return parts.join(' · ')
  }
  if (value && typeof value === 'object' && 'html' in value && typeof value.html === 'string') {
    return contentPreview(value.html) || '空文字框'
  }
  return JSON.stringify(value, null, 2)
}

type Decision = { value: DraftConflictChoice; snapshot: string }
type Props = {
  conflicts: DraftConflict[]
  disabled?: boolean
  onResolve: (choices: DraftConflictResolution) => void
}

export function DraftConflictReview({ conflicts, disabled, onResolve }: Props) {
  const [open, setOpen] = useState(false)
  const [decisions, setDecisions] = useState<Partial<Record<string, Decision>>>({})
  const items = conflicts.map(item => ({ ...item, snapshot: JSON.stringify({ local: item.local, server: item.server }) }))
  const decision = ({ key, snapshot }: typeof items[number]) => decisions[key]?.snapshot === snapshot ? decisions[key]?.value : undefined
  const resolved = items.every(item => !!decision(item))
  const chooseAll = (choice: DraftConflictChoice) => setDecisions(Object.fromEntries(items.map(item => [item.key, {
    value: choice, snapshot: item.snapshot,
  }])))

  function apply() {
    if (disabled || !resolved) return
    onResolve(Object.fromEntries(items.map(item => [item.key, decision(item)!])))
    setOpen(false)
    setDecisions({})
  }

  return <>
    <Alert type="warning" showIcon message={items.length ? `有 ${items.length} 处草稿修改待核对` : '草稿有可合并的更新'}
      action={<Button disabled={disabled} onClick={() => items.length ? setOpen(true) : apply()}>{items.length ? '查看差异' : '合并最新草稿'}</Button>} />
    <Modal title="核对草稿修改" open={open} width={760} okText="应用选择" cancelText="稍后核对" onCancel={() => setOpen(false)}
      onOk={apply} okButtonProps={{ disabled: disabled || !resolved }}>
      <Typography.Paragraph>
        选择每处冲突要保留的内容。其余修改会合并。
        {items.some(item => item.kind === 'number') && '双方新增了相同题号，请选择保留哪一侧的题目。合并题会整组保留。'}
      </Typography.Paragraph>
      {items.length > 1 && <Space wrap size={0} style={{ marginBottom: 8 }}>
        <Button type="link" disabled={disabled} onClick={() => chooseAll('local')}>全部保留本地</Button>
        <Button type="link" disabled={disabled} onClick={() => chooseAll('server')}>全部采用服务器</Button>
      </Space>}
      <div style={{ maxHeight: '54vh', overflowY: 'auto' }}>
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          {items.map(item => {
            const label = conflictLabel(item)
            const field = item.kind === 'number' ? 'questions' : item.path.at(-1) || ''
            const localText = valueText(item.local, field), serverText = valueText(item.server, field)
            const useFullValue = localText === serverText
            return <div key={item.key} style={{ padding: '10px 12px', border: '1px solid var(--line, #e7edf5)', borderRadius: 8 }}>
              <Typography.Text strong>{label}</Typography.Text>
              <Radio.Group aria-label={label} disabled={disabled} value={decision(item)} style={{ display: 'block', marginTop: 6 }}
                onChange={event => setDecisions(previous => ({ ...previous, [item.key]: { value: event.target.value, snapshot: item.snapshot } }))}>
                <Row gutter={[16, 8]}>
                  {(['local', 'server'] as const).map(side => <Col xs={24} sm={12} key={side}>
                    <Radio value={side}>{side === 'local' ? '本地修改' : '服务器修改'}</Radio>
                    <Typography.Paragraph style={{ margin: '4px 0 0 24px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
                      ellipsis={{ rows: 4, expandable: 'collapsible', symbol: expanded => expanded ? '收起' : '展开' }}>
                      {useFullValue ? JSON.stringify(item[side], null, 2) : side === 'local' ? localText : serverText}
                    </Typography.Paragraph>
                  </Col>)}
                </Row>
              </Radio.Group>
            </div>
          })}
        </Space>
      </div>
    </Modal>
  </>
}
