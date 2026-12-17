import { useEffect, useState } from 'react'
import { App, Checkbox, Collapse, Drawer, Form, Input, InputNumber, Modal, Popconfirm, Select, Space, Tag, Typography, Upload } from 'antd'
import { Button } from './Button'
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons'
import { request, type Question, type Row, type SubjectiveGroupItem, type Template } from './api'
import { ReviewFrameEditor } from './ReviewFrameEditor'
import { ObjectiveRuleEditor } from './ObjectiveRuleEditor'
import { TagPicker } from './TagPicker'
import { questionLabel } from './mergeQuestions'
import { answerLetters } from './objectiveLayout'
import { compareQuestionNumbers, isMajorQuestionNumber, parseFlexibleQuestionNumber, questionAllNumbers, questionNumberStr, questionSortKey } from './questionNumbers'
import { ScoringPointsEditor, summarizeScoringPoints } from './ScoringPointsEditor'
import { updateRegionConfig } from './sheetEditing'
import { createFreshSubjectiveRegion, initialSubjectiveRegion, resolveRegionConfig } from './sheetRegions'

export function QuestionSettings({ template, question: q, open, readOnly, onClose, onChange, onDelete, onDraw, onSplit, onText }: { template: Template; question?: Question; open: boolean; readOnly: boolean; onClose: () => void; onChange: (patch: Partial<Question>) => void; onDelete: () => void; onDraw: () => void; onSplit:()=>void;onText:()=>void }) {
  const [ruleOpen, setRuleOpen] = useState(false), [ruleText, setRuleText] = useState(''), { message } = App.useApp()
  const [frameOpen,setFrameOpen] = useState(false)
  const [numberDraft, setNumberDraft] = useState('')
  useEffect(() => {
    setNumberDraft(q ? String(q.number) : '')
  }, [q?.id, q?.number])
  if (!q) return null
  const commitQuestionNumber = (raw: string) => {
    const parsed = parseFlexibleQuestionNumber(raw)
    if (parsed === null) {
      message.warning('题号支持正整数或小数形式（如 1.1、26(1)）')
      setNumberDraft(String(q.number))
      return
    }
    if (questionNumberStr(parsed) !== questionNumberStr(q.number)) {
      const conflict = template.questions.some(other => other.id !== q.id && questionAllNumbers(other).some(n => questionNumberStr(n) === questionNumberStr(parsed)))
      if (conflict) {
        message.warning(`第 ${parsed} 题已存在，请换一个题号`)
        setNumberDraft(String(q.number))
        return
      }
      onChange({ number: parsed })
    }
    setNumberDraft(String(parsed))
  }
  const updateGroupItems = (items: SubjectiveGroupItem[]) => {
    if (items.length < 2) return
    const sorted = [...items].sort((a, b) => compareQuestionNumbers(a.number, b.number))
    const totalPoints = Math.round(sorted.reduce((sum, item) => sum + Math.round(Number(item.points || 0) * 100), 0)) / 100
    onChange({
      group_mode: 'single_box',
      group_items: sorted,
      number: sorted[0].number,
      points: totalPoints,
    })
  }
  if (template.statistics_mode) return (
    <Drawer title={'第 '+q.number+' 题设置'} width={420} open={open} onClose={onClose} extra={<Button onClick={onClose}>完成</Button>}>
      <Form layout="vertical" disabled={readOnly}>
        <Form.Item label="题号"><InputNumber min={1} precision={0} value={q.number} onChange={number => number && onChange({ number })} /></Form.Item>
        <Form.Item label="题目说明"><Input maxLength={64} value={q.title || ''} onChange={e => onChange({ title: e.target.value })} /></Form.Item>
        <Form.Item label="题型"><Select value={q.type} options={[{ label: '单选题', value: 'single' }, { label: '多选题', value: 'multiple' }]}
          onChange={type => onChange({ type })} /></Form.Item>
        <Form.Item label="选项数"><InputNumber min={2} max={26} precision={0} value={q.options} onChange={options => options && onChange({ options })} /></Form.Item>
      </Form>
      <Popconfirm title={'删除第 '+q.number+' 题及其答题区域？'} onConfirm={onDelete}>
        <Button disabled={readOnly} danger icon={<DeleteOutlined />}>删除本题</Button>
      </Popconfirm>
    </Drawer>
  )
  const rule = q.rule || { mode: 'exact' }
  return <Drawer title={q.print_label ? q.print_label + "设置" : `第 ${questionLabel(q)} 题设置`} width={560} open={open} onClose={onClose} extra={<Button onClick={onClose}>完成</Button>}>
    <Form layout="vertical" disabled={readOnly}>
      {q.parts ? (
        <Form.Item label="合并阅卷"><Space>第 {questionLabel(q)} 题，共 {q.points} 分<Button disabled={readOnly} onClick={onSplit}>拆分题目</Button></Space></Form.Item>
      ) : q.group_items?.length ? (
        <Form.Item label={`单框主观题组（共 ${q.group_items.length} 空 · 合计 ${q.points} 分）`}>
          <Space direction="vertical" size={8} style={{ width: '100%' }}>
            <Space wrap style={{ justifyContent: 'space-between', width: '100%' }}>
              <Tag color="blue">单框联立：可整框拖动，在阅卷池灵活拆合给分</Tag>
              <Button size="small" disabled={readOnly} onClick={onSplit}>拆分为独立小题</Button>
            </Space>
            {q.group_items.map((item, idx) => (
              <Space key={`${item.number}-${idx}`} size={6} style={{ width: '100%' }}>
                <Input
                  size="small"
                  style={{ width: 96 }}
                  defaultValue={String(item.number)}
                  key={`${q.id}-gi-${idx}-${item.number}`}
                  aria-label={`第${idx + 1}个小题号`}
                  onBlur={e => {
                    const parsed = parseFlexibleQuestionNumber(e.target.value)
                    if (parsed === null || !isMajorQuestionNumber(parsed)) {
                      if (parsed !== null) message.warning('主观题组仅用于大题间合组（请使用正整数题号）')
                      e.target.value = String(item.number)
                      return
                    }
                    if (questionNumberStr(parsed) === questionNumberStr(item.number)) return
                    const conflict = template.questions.some(other =>
                      other.id === q.id
                        ? q.group_items!.some((g, i) => i !== idx && questionNumberStr(g.number) === questionNumberStr(parsed))
                        : questionAllNumbers(other).some(n => questionNumberStr(n) === questionNumberStr(parsed)),
                    )
                    if (conflict) {
                      message.warning(`题号 ${parsed} 重复`)
                      e.target.value = String(item.number)
                      return
                    }
                    updateGroupItems(q.group_items!.map((g, i) => (i === idx ? { ...g, number: parsed } : g)))
                  }}
                  onPressEnter={e => (e.target as HTMLInputElement).blur()}
                />
                <InputNumber
                  size="small"
                  min={0.01}
                  precision={2}
                  style={{ width: 88 }}
                  value={item.points}
                  addonAfter="分"
                  onChange={pts => {
                    if (pts !== null && pts > 0) {
                      updateGroupItems(q.group_items!.map((g, i) => (i === idx ? { ...g, points: pts } : g)))
                    }
                  }}
                />
                {q.group_items!.length > 2 && (
                  <Button
                    size="small"
                    type="text"
                    danger
                    icon={<DeleteOutlined />}
                    disabled={readOnly}
                    onClick={() => updateGroupItems(q.group_items!.filter((_, i) => i !== idx))}
                  />
                )}
              </Space>
            ))}
            <Button
              size="small"
              icon={<PlusOutlined />}
              disabled={readOnly}
              onClick={() => {
                const used = new Set(template.questions.flatMap(questionAllNumbers).map(questionNumberStr))
                const last = q.group_items![q.group_items!.length - 1]
                let nextNum: string | number
                if (typeof last.number === 'string' && last.number.includes('.')) {
                  const segs = last.number.split('.')
                  const prefix = segs.slice(0, -1).join('.')
                  let tail = Number(segs[segs.length - 1]) + 1
                  while (used.has(`${prefix}.${tail}`)) tail++
                  nextNum = `${prefix}.${tail}`
                } else {
                  let n = questionSortKey(last.number)[0] + 1
                  while (used.has(String(n))) n++
                  nextNum = n
                }
                updateGroupItems([...q.group_items!, { number: nextNum, points: last.points || 1 }])
              }}
            >
              添加成员小题
            </Button>
          </Space>
        </Form.Item>
      ) : <><div className="editor-form-grid"><Form.Item label="题号" extra="支持 1、1.1 或 26(1)"><Input value={numberDraft} onChange={e => setNumberDraft(e.target.value)} onBlur={() => commitQuestionNumber(numberDraft)} onPressEnter={() => commitQuestionNumber(numberDraft)} /></Form.Item><Form.Item label="分值" extra={q.scoring_points?.length ? '由得分点合计' : undefined}><InputNumber disabled={!!q.scoring_points?.length} min={0.01} precision={2} value={q.points} onChange={points => points !== null && onChange({ points })} /></Form.Item></div>
      {!q.print_parts&&<Form.Item label="题型"><TagPicker compact disabled={readOnly} value={q.type} options={[{ label: '单选题', value: 'single' }, { label: '多选题', value: 'multiple' }, { label: '主观题', value: 'subjective' }]} onChange={type => type && onChange({ type, answer: [], ...(type === 'subjective' ? { show_number: q.show_number ?? false, style: q.style || 'line', line_fill: true, line_spacing: 8.5, choice_group: undefined, shared_choice_frame: undefined, choice_style: undefined } : { scoring_points: undefined, ...(type === 'multiple' && String(q.rule?.mode || 'exact') === 'any_of' ? { rule: { mode: 'exact' } } : type === 'single' && !['exact', 'any_of'].includes(String(q.rule?.mode || 'exact')) ? { rule: { mode: 'exact' } } : {}) }) })} /></Form.Item>}
      </>}
      {q.type === 'subjective' && !q.parts && !q.print_parts && !q.group_items?.length && (
        <Form.Item label="大题内得分点（分步给分）">
          <ScoringPointsEditor
            value={q.scoring_points}
            questionPoints={q.points}
            questionNumber={q.print_label || questionLabel(q)}
            defaultStep={q.step ?? 0.5}
            disabled={readOnly}
            onChange={next => {
              if (!next?.length) {
                onChange({ scoring_points: undefined })
                return
              }
              const summary = summarizeScoringPoints(next, q.step ?? 0.5)
              onChange({
                scoring_points: next,
                points: summary.totalPoints,
                step: summary.step,
                ...(q.review_mode === 'double' && q.threshold > summary.totalPoints ? { threshold: summary.totalPoints } : {}),
              })
            }}
          />
        </Form.Item>
      )}
      {q.type === 'subjective' && !q.parts && !q.print_parts && (
        <>
          <Form.Item extra="默认关闭，避免与正文或说明中的自定义题号（如 26(1)）重复。">
            <Checkbox checked={q.show_number !== false} onChange={e => onChange({ show_number: e.target.checked })}>
              在题卡框角显示系统题号
            </Checkbox>
          </Form.Item>
          <Form.Item label="说明文字" extra="可选，直接渲染在题框顶部（如：本小题满分12分）。">
            <Input allowClear maxLength={500} placeholder="可选，渲染在题框顶部" value={q.note || ''} onChange={e => onChange({ note: e.target.value })} />
          </Form.Item>
        </>
      )}
      {q.type !== 'subjective' ? <>
        <Form.Item label="选项数"><TagPicker compact disabled={readOnly} value={q.options} options={[3, 4, 5, 6, 7].map(n => ({ label: `${n} 项`, value: n }))} onChange={options => options && onChange({ options, answer: q.answer.filter(a => answerLetters.indexOf(a) < options) })} /></Form.Item>
        <Form.Item label="给分方式">
          <ObjectiveRuleEditor
            value={rule}
            points={q.points}
            optionsCount={q.options}
            answer={q.answer}
            questionType={q.type === 'multiple' ? 'multiple' : 'single'}
            readOnly={readOnly}
            onChange={nextRule => onChange({
              rule: nextRule,
              ...(q.type === 'single' && nextRule.mode !== 'any_of' && q.answer.length > 1 ? { answer: q.answer.slice(0, 1) } : {}),
            })}
          />
        </Form.Item>
        <Button type="link" className="table-name-link" onClick={() => { setRuleText(JSON.stringify(rule, null, 2)); setRuleOpen(true) }}>高级给分规则</Button>
      </> : <>
        <Form.Item label="阅卷画面"><TagPicker compact disabled={readOnly} value={q.review_layout ?? 'stack'} options={[{label:'上下拼接',value:'stack'},{label:'保留原卷排版',value:'paper'}]}
          onChange={review_layout => review_layout && onChange({review_layout})}/></Form.Item>
        {q.review_layout==='paper' && <Form.Item extra={q.regions.length?'同一面的答题区按纸面位置一起显示。':'先在打印预览中框选本题答题区。'}>
          <Button disabled={readOnly||!q.regions.length} onClick={()=>setFrameOpen(true)}>调整显示范围</Button>
        </Form.Item>}
        <Form.Item label="评阅方式"><TagPicker compact disabled={readOnly} value={q.review_mode} options={[{ label: '单评', value: 'single' }, { label: '双评盲评', value: 'double' }]} onChange={review_mode => review_mode && onChange({ review_mode,...review_mode==='double'?{threshold_inclusive:false,threshold:q.threshold>0?Math.min(q.threshold,q.points):Math.min(2,q.points)}:{} })} /></Form.Item>
        {q.review_mode === 'double' && <Form.Item label={q.threshold_inclusive===false?'最大分差（不含）':'允许分差（含边界）'} extra={q.threshold_inclusive===false?`分差小于 ${q.threshold} 分时取平均；达到或超过此值进入仲裁。`:'当前题卡沿用含边界规则；修改分差后采用不含边界的最大分差。'}><InputNumber aria-label="最大分差" min={0.01} max={q.points} precision={2} value={q.threshold} onChange={threshold => threshold!==null&&onChange({ threshold,threshold_inclusive:false })} /></Form.Item>}
        {!q.parts&&!q.print_parts&&<><Form.Item label="答题区样式"><Select value={q.style || 'line'} options={[{ label: '横线', value: 'line' }, { label: '作文格', value: 'grid' }, { label: '富文本', value: 'rich' }, { label: '底图或空白', value: 'none' }]} onChange={style => onChange({ style, ...(style === 'line' ? { line_fill: q.line_fill ?? true, line_spacing: q.line_spacing ?? 8.5 } : {}) })} /></Form.Item>
        {q.style === 'grid' ? <Form.Item label="格子大小（毫米）"><InputNumber min={4} max={20} value={q.cell_size || 8} onChange={cell_size => onChange({ cell_size: cell_size || 8 })} /></Form.Item> : (!q.style || q.style === 'line') && (
          q.line_fill ? (
            <Form.Item label="横线行距（毫米）" extra="默认底层铺满横线；上方题干、插图或文字覆盖会自动留空，剩余空间继续铺满。">
              <Space wrap size={8}>
                <InputNumber min={5} max={20} step={0.5} value={q.line_spacing ?? 8.5} onChange={v => v !== null && onChange({ line_spacing: v })} />
                <Checkbox checked={!!q.line_fill} onChange={e => onChange({ line_fill: e.target.checked })}>
                  铺满底层横线
                </Checkbox>
              </Space>
            </Form.Item>
          ) : (
            <Form.Item label="横线行数" extra={<Button type="link" size="small" style={{ padding: 0 }} onClick={() => onChange({ line_fill: true, line_spacing: q.line_spacing ?? 8.5 })}>切换为底层铺满横线模式</Button>}>
              <InputNumber min={1} max={100} value={q.lines || (q.regions.some(r => typeof r.lines === 'number') ? q.regions.reduce((sum, r) => sum + (r.lines || 0), 0) : 5)} onChange={lines => {
                const total = Math.max(1, Math.min(100, Math.round(lines || 5)))
                if (q.regions.length > 1 && q.regions.some(r => typeof r.lines === 'number')) {
                  const weights = q.regions.map(r => (typeof r.lines === 'number' && r.lines > 0 ? r.lines : Math.max(1, r.height)))
                  const weightSum = weights.reduce((a, b) => a + b, 0) || q.regions.length
                  let remaining = total
                  const nextRegions = q.regions.map((r, idx) => {
                    if (idx === q.regions.length - 1) return { ...r, lines: Math.max(1, remaining) }
                    const share = Math.max(1, Math.min(remaining - (q.regions.length - 1 - idx), Math.round(total * weights[idx] / weightSum)))
                    remaining -= share
                    return { ...r, lines: share }
                  })
                  onChange({ lines: total, regions: nextRegions })
                } else if (q.regions.some(r => typeof r.lines === 'number')) {
                  onChange({ lines: total, regions: q.regions.map(({ lines: _drop, ...r }) => r) })
                } else {
                  onChange({ lines: total })
                }
              }} />
            </Form.Item>
          )
        )}
        <Collapse items={[{ key: 'content', label: '预置题干、答题线与图片', children: <Space direction="vertical" size={12} style={{ width: '100%' }}><Button disabled={readOnly||!q.regions.length} onClick={onText}>在题卡上编辑题干</Button><Space wrap><Upload disabled={readOnly} accept="image/*" showUploadList={false} beforeUpload={async file => { const data = new FormData(); data.append('file', file); try { const asset = await request<Row>('/assets', { method: 'POST', body: data }); onChange({ image_asset_id: asset.id, image_box: undefined }); message.success('插图已导入，可在画布移动模式下自由拖动和缩放') } catch (e) { message.error((e as Error).message) } return false }}><Button>{q.image_asset_id ? '更换作答区图片' : '插入作答区图片'}</Button></Upload>{q.image_asset_id && !readOnly && <Button danger onClick={() => onChange({ image_asset_id: undefined, image_box: undefined })}>删除插图</Button>}</Space>{q.image_asset_id && <Typography.Text type="secondary">切换到画布「移动」模式并选中本题，可直接拖动插图位置或拖动右下角缩放。</Typography.Text>}</Space> }]} />
        </>}
      </>}
    </Form>
    {open && frameOpen && q.type==='subjective' && q.review_layout==='paper' && !!q.regions.length && <ReviewFrameEditor key={q.id} template={template} question={q}
      onClose={()=>setFrameOpen(false)} onSave={review_frames=>{onChange({review_frames});setFrameOpen(false)}}/>}
    {q.print_parts&&<Form.Item><Button disabled={readOnly||!q.regions.length} onClick={onText}>在题卡上编辑小题文字</Button></Form.Item>}
    {q.type === 'subjective' ? (
      <>
        <div className="question-region-section">
          <Typography.Title level={5}>答题区域</Typography.Title>
          <Typography.Paragraph type="secondary">每个答题区域独立配置格式与题干；点击「新建独立答题区」默认采用横线铺满且不会复制前一区域格式。</Typography.Paragraph>
          <Space wrap>
            <Button
              disabled={readOnly||!!q.parts||!!q.print_parts}
              type="primary"
              ghost
              icon={<PlusOutlined />}
              onClick={() => {
                const starter = initialSubjectiveRegion(template, q.regions[q.regions.length - 1]?.page || 1)
                const fallback = { page: 1, x: 12, y: 100, width: template.paper === 'A3' ? 194 : 186, height: 28, min_height: 28, anchor_page: 1, anchor_x: 12, anchor_y: 100 }
                onChange({ regions: [...q.regions, createFreshSubjectiveRegion(starter || fallback)] })
              }}
            >
              新建独立答题区
            </Button>
            <Button disabled={readOnly||!!q.parts||!!q.print_parts} onClick={onDraw}>{q.regions.length ? '继续在画布框选' : '在预览中框选'}</Button>
          </Space>
        </div>
        {!!q.regions.length && <Collapse defaultActiveKey={['regions']} items={[{ key: 'regions', label: `各区域独立配置与坐标 · ${q.regions.length} 个区域`, children: q.regions.map((region, index) => {
          const rcfg = resolveRegionConfig(q, region, index)
          return (
            <div className="region-editor" key={index}>
              <Space wrap style={{ justifyContent: 'space-between', width: '100%' }}>
                <Space size={6}>
                  <Typography.Text strong>{region.page === 1 ? '正面' : '背面'} · 区域 {index + 1}</Typography.Text>
                  {rcfg.is_auto_cont && <Tag color="geekblue">自动续接段</Tag>}
                </Space>
                <Button disabled={readOnly||!!q.parts||!!q.print_parts||rcfg.is_auto_cont} type="text" danger icon={<DeleteOutlined />} aria-label={`删除区域${index + 1}`} onClick={() => onChange({ regions: q.regions.filter((_, i) => i !== index) })} />
              </Space>
              {!rcfg.is_auto_cont && !q.parts && !q.print_parts && (
                <Space direction="vertical" size={6} style={{ width: '100%', marginTop: 6, marginBottom: 6 }}>
                  <Space wrap size={8}>
                    <Select
                      size="small"
                      disabled={readOnly}
                      style={{ width: 126 }}
                      value={rcfg.style || 'line'}
                      options={[
                        { label: '横线铺满/按行', value: 'line' },
                        { label: '富文本填空', value: 'rich' },
                        { label: '作文方格', value: 'grid' },
                        { label: '底图或空白', value: 'none' },
                      ]}
                      onChange={style => {
                        const updated = updateRegionConfig(q, index, {
                          style,
                          line_fill: style === 'line',
                          ...(style === 'line' ? { line_spacing: rcfg.line_spacing ?? 8.5, lines: rcfg.lines ?? 5 } : {}),
                          ...(style === 'grid' ? { cell_size: rcfg.cell_size ?? 8 } : {}),
                        })
                        onChange({ regions: updated.regions, ...(index === 0 ? { style: updated.style, line_fill: updated.line_fill, line_spacing: updated.line_spacing, lines: updated.lines, cell_size: updated.cell_size } : {}) })
                      }}
                    />
                    <Checkbox
                      disabled={readOnly}
                      checked={rcfg.show_number}
                      onChange={e => {
                        const updated = updateRegionConfig(q, index, { show_number: e.target.checked })
                        onChange({ regions: updated.regions, ...(index === 0 ? { show_number: updated.show_number } : {}) })
                      }}
                    >
                      显示系统题号
                    </Checkbox>
                  </Space>
                  <Input
                    size="small"
                    disabled={readOnly}
                    allowClear
                    maxLength={500}
                    placeholder="本区顶部说明（可选）"
                    value={rcfg.note}
                    onChange={e => {
                      const updated = updateRegionConfig(q, index, { note: e.target.value })
                      onChange({ regions: updated.regions, ...(index === 0 ? { note: updated.note } : {}) })
                    }}
                  />
                </Space>
              )}
              <div className="region-grid">{(['x', 'y', 'width', 'height'] as const).map(key => <label key={key}>{({ x: 'X', y: 'Y', width: '宽', height: '高' })[key]}<InputNumber disabled={readOnly||(key==='x'||key==='width')} min={0} step={0.5} value={region[key]} onChange={value => onChange({ regions: q.regions.map((r, i) => i === index ? { ...r, [key]: value ?? 0, min_height:key==='height'?value??0:r.min_height??r.height, anchor_page:r.page, anchor_x:r.x, anchor_y:key==='y'?value??0:r.y } : r) })} /></label>)}</div>
            </div>
          )
        }) }]} />}
      </>
    ) : (
      <div className="question-region-section">
        <Typography.Title level={5}>所在选择题组</Typography.Title>
        <Typography.Paragraph type="secondary">客观题已按题组自动排序并横向占满本栏，可在画布中整体拖动题组框调整位置。</Typography.Paragraph>
      </div>
    )}
    <Popconfirm title={`删除第 ${q.number} 题及其答题区域？`} onConfirm={onDelete}><Button className="question-delete" disabled={readOnly} danger icon={<DeleteOutlined />}>删除本题</Button></Popconfirm>
    <Modal title="高级给分规则" open={ruleOpen} onCancel={() => setRuleOpen(false)} onOk={async () => { try { const rule = JSON.parse(ruleText); if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw new Error('规则须为JSON对象');const checked=await request<{valid:boolean;issues:string[]}>('/templates/check',{method:'POST',body:JSON.stringify({name:'规则校验',paper:'A4',sides:1,questions:[{...q,rule,regions:q.regions.length?q.regions:[{page:1,x:12,y:100,width:60,height:10}]}]})});if(!checked.valid)throw new Error(checked.issues.join('；'));onChange({ rule, ...(q.type === 'single' && String(rule.mode || 'exact') !== 'any_of' && q.answer.length > 1 ? { answer: q.answer.slice(0, 1) } : {}) });setRuleOpen(false) } catch (e) { message.error((e as Error).message) } }}><Typography.Paragraph>mode 支持 exact、any_of（单选异常多答任一给分）、proportional（取整 rounding）、tiered（分档 scores）、partial（漏选 partial_points）与 per_option（correct_points、wrong_penalty、wrong_action）。</Typography.Paragraph><Input.TextArea rows={12} value={ruleText} onChange={event => setRuleText(event.target.value)} className="code-input" /></Modal>
  </Drawer>
}
