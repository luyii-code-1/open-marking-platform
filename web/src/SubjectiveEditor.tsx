import { useMemo, useState } from 'react'
import {
  BorderOutlined,
  DeleteOutlined,
  DownOutlined,
  EditOutlined,
  MenuOutlined,
  PictureOutlined,
  PlusOutlined,
  RightOutlined,
  SettingOutlined,
  TableOutlined,
} from '@ant-design/icons'
import { App, Checkbox, Empty, Input, InputNumber, Popconfirm, Radio, Space, Switch, Tag, Tooltip, Typography, Upload } from 'antd'
import { Button } from './Button'
import { request, type Question, type Region, type Row, type Template } from './api'
import { questionLabel } from './mergeQuestions'
import { compareQuestionNumbers, isMajorQuestionNumber, questionNumberStr } from './questionNumbers'
import { ScoringPointsEditor, summarizeScoringPoints } from './ScoringPointsEditor'
import { updateRegionConfig } from './sheetEditing'
import {
  columnBounds,
  createFreshSubjectiveRegion,
  initialSubjectiveRegion,
  resolveRegionConfig,
  syncSubjectiveQuestionHeights,
} from './sheetRegions'
import { SubjectiveGroupBar } from './SubjectiveGroupModal'

const { Text } = Typography

const REGION_STYLES: { value: 'line' | 'rich' | 'grid' | 'none'; label: string; icon: React.ReactNode }[] = [
  { value: 'line', label: '横线铺满', icon: <MenuOutlined /> },
  { value: 'rich', label: '富文本填空', icon: <EditOutlined /> },
  { value: 'grid', label: '作文方格', icon: <TableOutlined /> },
  { value: 'none', label: '底图/空白', icon: <BorderOutlined /> },
]

export function SubjectiveEditor({
  template,
  page,
  readOnly,
  saving,
  layoutBusy,
  selectedId,
  mergeIds,
  onChangeMergeIds,
  onChangeTemplate,
  onSelectQuestion,
  onOpenSettings,
  onEditRegionText,
  onOpenAddModal,
  onCombineGroup,
  onArrangeLayout,
  onDrawRegion,
}: {
  template: Template
  page: number
  readOnly: boolean
  saving: boolean
  layoutBusy: boolean
  selectedId: string
  mergeIds: string[]
  onChangeMergeIds: (ids: string[]) => void
  onChangeTemplate: (patch: Partial<Template>) => void
  onSelectQuestion: (id: string, targetPage?: number) => void
  onOpenSettings: (id: string) => void
  onEditRegionText: (questionId: string, regionIndex: number) => void
  onOpenAddModal: () => void
  onCombineGroup: () => void
  onArrangeLayout: () => void
  onDrawRegion: (questionId: string) => void
}) {
  const { message } = App.useApp()
  const [batchPoints, setBatchPoints] = useState<number | null>(10)
  const [searchText, setSearchText] = useState('')
  const [expandedSpIds, setExpandedSpIds] = useState<Record<string, boolean>>({})

  const subjective = useMemo(
    () => template.questions.filter(q => q.type === 'subjective').sort((a, b) => compareQuestionNumbers(a.number, b.number)),
    [template.questions],
  )

  const filtered = useMemo(() => {
    const q = searchText.trim().toLowerCase()
    if (!q) return subjective
    return subjective.filter(item => {
      const label = (item.print_label || questionLabel(item)).toLowerCase()
      const note = (item.note || '').toLowerCase()
      return label.includes(q) || questionNumberStr(item.number).includes(q) || note.includes(q)
    })
  }, [subjective, searchText])

  const validSubIds = mergeIds.filter(id => subjective.some(q => q.id === id))
  const scoreableIds = validSubIds.filter(id => {
    const item = subjective.find(q => q.id === id)
    return item && !item.parts && !item.group_items?.length && !item.scoring_points?.length
  })
  const mergeableIds = scoreableIds.filter(id => {
    const item = subjective.find(q => q.id === id)
    return item && !item.print_parts && isMajorQuestionNumber(item.number)
  })

  const applyQuestionUpdate = (qid: string, nextQuestion: Question, syncHeight = false) => {
    const updated = template.questions.map(q => (q.id === qid ? nextQuestion : q))
    if (syncHeight) {
      const synced = syncSubjectiveQuestionHeights({ ...template, questions: updated }, new Set([qid]))
      onChangeTemplate({ questions: synced.questions })
    } else {
      onChangeTemplate({ questions: updated })
    }
  }

  const patchRegion = (q: Question, rIdx: number, patch: Partial<Region>, syncHeight = true) => {
    const nextQ = updateRegionConfig(q, rIdx, patch)
    applyQuestionUpdate(q.id, nextQ, syncHeight)
  }

  const addFreshRegion = (q: Question) => {
    const occupiedTemplate: Template = {
      ...template,
      questions: template.questions,
    }
    const starter = initialSubjectiveRegion(occupiedTemplate, page)
    const fallback: Region = {
      page,
      x: 12,
      y: 100,
      width: template.paper === 'A3' ? 194 : 186,
      height: 28,
      min_height: 28,
      anchor_page: page,
      anchor_x: 12,
      anchor_y: 100,
    }
    const fresh = createFreshSubjectiveRegion(starter || fallback)
    const nextQ: Question = { ...q, regions: [...q.regions, fresh] }
    applyQuestionUpdate(q.id, nextQ, true)
    onSelectQuestion(q.id, fresh.page)
    message.success(`已为第 ${questionLabel(q)} 题新增独立答题区（默认横线铺满，可单独配置）`)
  }

  return (
    <div className="editor-section">
      <div className="subj-toolbar">
        <div className="subj-toolbar-row">
          <Space wrap size={6}>
            <Button size="small" type="primary" icon={<PlusOutlined />} disabled={readOnly} onClick={onOpenAddModal}>
              {template.sides === 2 ? `添加主观题（${page === 2 ? '背面' : '正面'}）` : '添加主观题'}
            </Button>
            <SubjectiveGroupBar
              template={template}
              page={page}
              disabled={readOnly}
              onApplyQuestions={questions => onChangeTemplate({ questions })}
              onSelectQuestion={(id, targetPage) => onSelectQuestion(id, targetPage)}
            />
          </Space>
          <Space wrap size={6}>
            <Button size="small" disabled={readOnly || layoutBusy} loading={layoutBusy} onClick={onArrangeLayout}>
              按内容排版
            </Button>
          </Space>
        </div>

        <div className="subj-toolbar-row">
          <Space wrap size={10}>
            <Space size={4}>
              <Switch
                size="small"
                aria-label="题区随内容自动调整"
                disabled={readOnly}
                checked={!!template.auto_subjective_layout}
                onChange={auto_subjective_layout => onChangeTemplate({ auto_subjective_layout })}
              />
              <Text style={{ fontSize: 12 }}>自动排版</Text>
            </Space>
            <Space size={4}>
              <Switch
                size="small"
                aria-label="自动截断跨页"
                disabled={readOnly}
                checked={template.auto_split_across_pages !== false}
                onChange={auto_split_across_pages => onChangeTemplate({ auto_split_across_pages })}
              />
              <Text style={{ fontSize: 12 }}>自动截断跨页</Text>
            </Space>
            <Button
              size="small"
              type={template.auto_forbidden_regions ? 'primary' : 'default'}
              disabled={readOnly}
              onClick={() => onChangeTemplate({ auto_forbidden_regions: !template.auto_forbidden_regions })}
            >
              {template.auto_forbidden_regions ? '自动禁答区：开' : '自动添加禁答区'}
            </Button>
          </Space>
        </div>

        {subjective.length > 4 && (
          <Input
            size="small"
            allowClear
            placeholder="快速定位题号或说明文字…"
            value={searchText}
            onChange={e => setSearchText(e.target.value)}
          />
        )}
      </div>

      {!readOnly && validSubIds.length > 0 && (
        <div className="question-batch-bar">
          <Space wrap size={6}>
            <Text style={{ fontSize: 12 }}>已选 {validSubIds.length} 题</Text>
            <InputNumber
              size="small"
              min={0.01}
              precision={2}
              value={batchPoints}
              onChange={setBatchPoints}
              style={{ width: 64 }}
              aria-label="主观题批量分值"
            />
            <Button
              size="small"
              onClick={() => {
                if (batchPoints == null || batchPoints <= 0) return
                const ids = new Set(scoreableIds)
                onChangeTemplate({ questions: template.questions.map(q => (ids.has(q.id) ? { ...q, points: batchPoints } : q)) })
                message.success('已批量更新分值')
              }}
            >
              设分
            </Button>
            <Button size="small" disabled={saving || mergeableIds.length < 2} onClick={onCombineGroup}>
              合并为题组
            </Button>
            <Popconfirm
              title={`删除选中的 ${validSubIds.length} 道主观题？`}
              onConfirm={() => {
                const ids = new Set(validSubIds)
                onChangeTemplate({ questions: template.questions.filter(q => !ids.has(q.id)) })
                onChangeMergeIds([])
              }}
            >
              <Button size="small" danger>删除</Button>
            </Popconfirm>
            <Button size="small" type="text" onClick={() => onChangeMergeIds([])}>取消</Button>
          </Space>
        </div>
      )}

      {!filtered.length ? (
        <Empty
          description={subjective.length ? '没有匹配的主观题' : '点击「添加主观题」创建卡片式主观题与独立答题区'}
        />
      ) : (
        <div className="subj-card-list">
          {filtered.map(q => {
            const isActive = q.id === selectedId
            const checked = validSubIds.includes(q.id)
            const spOpen = expandedSpIds[q.id] ?? (!!q.scoring_points?.length && isActive)
            const label = q.print_label || questionLabel(q)
            const isMergedOrPrinted = !!q.parts || !!q.print_parts
            const isGroup = !!q.group_items?.length
            const pagesText = q.regions.length
              ? [...new Set(q.regions.map(r => (r.page === 1 ? '正' : '背')))].join('/')
              : '待框选'

            return (
              <div key={q.id} className={`subj-card${isActive ? ' is-active' : ''}`}>
                <div
                  className="subj-card-head"
                  onClick={() => onSelectQuestion(q.id, q.regions[0]?.page)}
                >
                  <div className="subj-card-head-left">
                    {!readOnly && (
                      <Checkbox
                        checked={checked}
                        aria-label={`勾选第${label}题`}
                        onClick={e => e.stopPropagation()}
                        onChange={e => {
                          onChangeMergeIds(
                            e.target.checked
                              ? [...validSubIds, q.id]
                              : validSubIds.filter(id => id !== q.id),
                          )
                        }}
                      />
                    )}
                    {isActive ? <DownOutlined style={{ fontSize: 11, color: '#1677ff' }} /> : <RightOutlined style={{ fontSize: 11, color: '#94a3b8' }} />}
                    <Text strong style={{ fontSize: 13.5 }}>第 {label} 题</Text>
                    {isGroup && <Tag color="blue" style={{ marginInlineEnd: 0, fontSize: 11 }}>题组</Tag>}
                    {!!q.scoring_points?.length && <Tag color="cyan" style={{ marginInlineEnd: 0, fontSize: 11 }}>{q.scoring_points.length} 得分点</Tag>}
                    <Tag color={q.regions.length ? 'default' : 'orange'} style={{ marginInlineEnd: 0, fontSize: 11 }}>
                      {q.regions.length ? `${q.regions.length}区 · ${pagesText}` : '待框选'}
                    </Tag>
                    <Tag color={q.review_mode === 'double' ? 'purple' : 'default'} style={{ marginInlineEnd: 0, fontSize: 11 }}>
                      {q.review_mode === 'double' ? '双评' : '单评'}
                    </Tag>
                  </div>

                  <div className="subj-card-head-right" onClick={e => e.stopPropagation()}>
                    <Tooltip title={q.scoring_points?.length ? '总分由得分点汇总' : isGroup ? '总分由题组各题汇总' : '本题总分'}>
                      <span className="subj-inline-field is-compact">
                        <InputNumber
                          size="small"
                          aria-label={`第${label}题分值`}
                          disabled={readOnly || isMergedOrPrinted || isGroup || !!q.scoring_points?.length}
                          min={0.01}
                          precision={2}
                          style={{ width: 64 }}
                          value={q.points}
                          onChange={pts => {
                            if (pts !== null && pts > 0) {
                              applyQuestionUpdate(q.id, { ...q, points: pts }, false)
                            }
                          }}
                        />
                        <span className="subj-inline-unit">分</span>
                      </span>
                    </Tooltip>
                    <Tooltip title="打开完整题目设置抽屉">
                      <Button
                        size="small"
                        icon={<SettingOutlined />}
                        onClick={() => onOpenSettings(q.id)}
                      />
                    </Tooltip>
                    {!readOnly && (
                      <Popconfirm
                        title={`删除第 ${label} 题及其全部答题区？`}
                        onConfirm={() => onChangeTemplate({ questions: template.questions.filter(item => item.id !== q.id) })}
                      >
                        <Button size="small" type="text" danger icon={<DeleteOutlined />} aria-label={`删除第${label}题`} />
                      </Popconfirm>
                    )}
                  </div>
                </div>

                {isActive && (
                  <div className="subj-card-body">
                    <div className="subj-toolbar-row">
                      <Text strong style={{ fontSize: 12.5 }}>
                        答题区域（{q.regions.length} 个 · 每个区域独立设置）
                      </Text>
                      <Space size={6}>
                        {!isMergedOrPrinted && (
                          <>
                            <Button
                              size="small"
                              type="primary"
                              ghost
                              icon={<PlusOutlined />}
                              disabled={readOnly}
                              onClick={() => addFreshRegion(q)}
                            >
                              新建答题区
                            </Button>
                            <Button
                              size="small"
                              disabled={readOnly}
                              onClick={() => onDrawRegion(q.id)}
                            >
                              画布框选
                            </Button>
                          </>
                        )}
                      </Space>
                    </div>

                    {!q.regions.length ? (
                      <Empty
                        image={Empty.PRESENTED_IMAGE_SIMPLE}
                        description="暂无答题区，点击右上角「新建答题区」或「画布框选」添加"
                      />
                    ) : (
                      <div className="subj-region-list">
                        {q.regions.map((reg, rIdx) => {
                          const rcfg = resolveRegionConfig(q, reg, rIdx)
                          if (rcfg.is_auto_cont) {
                            return (
                              <div key={rIdx} className="subj-region-card is-auto-split">
                                <div className="subj-region-head">
                                  <Space size={6}>
                                    <Tag color="geekblue" style={{ marginInlineEnd: 0 }}>区域 {rIdx + 1} · 自动续接段</Tag>
                                    <Text type="secondary" style={{ fontSize: 12 }}>
                                      {reg.page === 2 ? '背面' : '正面'} · 高 {Math.round(reg.height * 10) / 10} mm
                                    </Text>
                                  </Space>
                                  <Text type="secondary" style={{ fontSize: 11.5 }}>
                                    跟随首段格式与联动拖动，不重复显示题号/题干
                                  </Text>
                                </div>
                              </div>
                            )
                          }

                          const activeStyle = (rcfg.style || 'line') as 'line' | 'rich' | 'grid' | 'none'
                          const bounds = columnBounds(template, reg.page, reg.x)
                          const maxH = Math.max(20, Math.round((bounds.bottom - reg.y) * 10) / 10)

                          return (
                            <div key={rIdx} className="subj-region-card">
                              <div className="subj-region-head">
                                <div className="subj-region-head-left">
                                  <Tag color="blue" style={{ marginInlineEnd: 0 }}>区域 {rIdx + 1}</Tag>
                                  {template.sides === 2 && !isMergedOrPrinted && (
                                    <Radio.Group
                                      size="small"
                                      disabled={readOnly}
                                      value={reg.page}
                                      onChange={e => {
                                        const nextPage = e.target.value as number
                                        const nextBounds = columnBounds(template, nextPage, reg.x)
                                        const clampedY = Math.max(nextBounds.top, Math.min(nextBounds.bottom - reg.height, reg.y))
                                        patchRegion(q, rIdx, {
                                          page: nextPage,
                                          x: nextBounds.left,
                                          width: nextBounds.width,
                                          y: clampedY,
                                          anchor_page: nextPage,
                                          anchor_x: nextBounds.left,
                                          anchor_y: clampedY,
                                        }, false)
                                        onSelectQuestion(q.id, nextPage)
                                      }}
                                      options={[
                                        { label: '正面', value: 1 },
                                        { label: '背面', value: 2 },
                                      ]}
                                    />
                                  )}
                                </div>

                                <div className="subj-region-head-right">
                                  <span className="subj-inline-field">
                                    <span className="subj-inline-label">高</span>
                                    <InputNumber
                                      size="small"
                                      disabled={readOnly}
                                      min={8}
                                      max={maxH}
                                      step={1}
                                      style={{ width: 64 }}
                                      aria-label={`区域${rIdx + 1}高度`}
                                      value={Math.round(reg.height * 10) / 10}
                                      onChange={v => {
                                        if (v !== null && v >= 8) {
                                          patchRegion(q, rIdx, { height: v, min_height: v }, false)
                                        }
                                      }}
                                    />
                                    <span className="subj-inline-unit">mm</span>
                                  </span>
                                  {!readOnly && !isMergedOrPrinted && (
                                    <Popconfirm
                                      title={`删除区域 ${rIdx + 1}？`}
                                      onConfirm={() => {
                                        const nextRegions = q.regions.filter((_, idx) => idx !== rIdx)
                                        applyQuestionUpdate(q.id, { ...q, regions: nextRegions }, false)
                                      }}
                                    >
                                      <Button size="small" type="text" danger icon={<DeleteOutlined />} aria-label={`删除区域${rIdx + 1}`} />
                                    </Popconfirm>
                                  )}
                                </div>
                              </div>

                              {!isMergedOrPrinted && (
                                <>
                                  <div className="subj-region-style-pills">
                                    {REGION_STYLES.map(st => (
                                      <button
                                        key={st.value}
                                        type="button"
                                        disabled={readOnly}
                                        className={`subj-style-pill${activeStyle === st.value ? ' is-active' : ''}`}
                                        onClick={() => {
                                          if (st.value === 'line') {
                                            patchRegion(q, rIdx, {
                                              style: 'line',
                                              line_fill: reg.line_fill ?? true,
                                              line_spacing: reg.line_spacing ?? 8.5,
                                              lines: reg.lines ?? 5,
                                            })
                                          } else if (st.value === 'grid') {
                                            patchRegion(q, rIdx, {
                                              style: 'grid',
                                              line_fill: false,
                                              cell_size: reg.cell_size ?? 8,
                                            })
                                          } else {
                                            patchRegion(q, rIdx, {
                                              style: st.value,
                                              line_fill: false,
                                            })
                                          }
                                        }}
                                      >
                                        {st.icon}
                                        <span>{st.label}</span>
                                      </button>
                                    ))}
                                  </div>

                                  {activeStyle === 'line' && (
                                    <div className="subj-region-params">
                                      <Checkbox
                                        disabled={readOnly}
                                        checked={rcfg.line_fill}
                                        onChange={e => patchRegion(q, rIdx, { style: 'line', line_fill: e.target.checked })}
                                      >
                                        铺满底层横线
                                      </Checkbox>
                                      {rcfg.line_fill ? (
                                        <span className="subj-inline-field">
                                          <span className="subj-inline-label">行距</span>
                                          <InputNumber
                                            size="small"
                                            disabled={readOnly}
                                            min={5}
                                            max={20}
                                            step={0.5}
                                            style={{ width: 64 }}
                                            aria-label={`区域${rIdx + 1}行距`}
                                            value={rcfg.line_spacing}
                                            onChange={v => v !== null && patchRegion(q, rIdx, { line_spacing: v })}
                                          />
                                          <span className="subj-inline-unit">mm</span>
                                        </span>
                                      ) : (
                                        <span className="subj-inline-field">
                                          <span className="subj-inline-label">行数</span>
                                          <InputNumber
                                            size="small"
                                            disabled={readOnly}
                                            min={1}
                                            max={100}
                                            precision={0}
                                            style={{ width: 60 }}
                                            aria-label={`区域${rIdx + 1}行数`}
                                            value={rcfg.lines}
                                            onChange={v => v !== null && patchRegion(q, rIdx, { lines: Math.max(1, Math.round(v)) })}
                                          />
                                          <span className="subj-inline-unit">行</span>
                                        </span>
                                      )}
                                    </div>
                                  )}

                                  {activeStyle === 'grid' && (
                                    <div className="subj-region-params">
                                      <span className="subj-inline-field">
                                        <span className="subj-inline-label">方格</span>
                                        <InputNumber
                                          size="small"
                                          disabled={readOnly}
                                          min={4}
                                          max={20}
                                          step={0.5}
                                          style={{ width: 64 }}
                                          aria-label={`区域${rIdx + 1}方格大小`}
                                          value={rcfg.cell_size}
                                          onChange={v => v !== null && patchRegion(q, rIdx, { cell_size: v })}
                                        />
                                        <span className="subj-inline-unit">mm</span>
                                      </span>
                                    </div>
                                  )}

                                  <div className="subj-region-params">
                                    <Checkbox
                                      disabled={readOnly}
                                      checked={rcfg.show_number}
                                      onChange={e => patchRegion(q, rIdx, { show_number: e.target.checked })}
                                    >
                                      显示系统题号
                                    </Checkbox>
                                    <Input
                                      size="small"
                                      allowClear
                                      disabled={readOnly}
                                      maxLength={500}
                                      style={{ flex: 1, minWidth: 180 }}
                                      placeholder="本区顶部说明（可选，如：满分12分）"
                                      value={rcfg.note}
                                      onChange={e => patchRegion(q, rIdx, { note: e.target.value })}
                                    />
                                  </div>

                                  <div className="subj-region-actions">
                                    <Button
                                      size="small"
                                      icon={<EditOutlined />}
                                      disabled={readOnly}
                                      onClick={() => onEditRegionText(q.id, rIdx)}
                                    >
                                      {rcfg.content_html.trim() ? '编辑本区题干/填空' : '添加本区题干/填空'}
                                    </Button>
                                    <Upload
                                      disabled={readOnly}
                                      accept="image/*"
                                      showUploadList={false}
                                      beforeUpload={async file => {
                                        const data = new FormData()
                                        data.append('file', file)
                                        try {
                                          const asset = await request<Row>('/assets', { method: 'POST', body: data })
                                          patchRegion(q, rIdx, { image_asset_id: asset.id, image_box: undefined })
                                          message.success(`区域 ${rIdx + 1} 插图已导入，可在画布移动模式拖动缩放`)
                                        } catch (err) {
                                          message.error((err as Error).message)
                                        }
                                        return false
                                      }}
                                    >
                                      <Button size="small" icon={<PictureOutlined />} disabled={readOnly}>
                                        {rcfg.image_asset_id ? '更换本区插图' : '插入本区插图'}
                                      </Button>
                                    </Upload>
                                    {rcfg.image_asset_id && !readOnly && (
                                      <Button
                                        size="small"
                                        danger
                                        onClick={() => patchRegion(q, rIdx, { image_asset_id: undefined, image_box: undefined })}
                                      >
                                        删图
                                      </Button>
                                    )}
                                  </div>
                                </>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )}

                    {!isMergedOrPrinted && !isGroup && (
                      <div className="subj-sp-panel">
                        <div className="subj-toolbar-row">
                          <Space size={6}>
                            <Switch
                              size="small"
                              disabled={readOnly}
                              checked={!!q.scoring_points?.length}
                              onChange={checked => {
                                if (checked) {
                                  const pts = q.points || 10
                                  const initialSp = [
                                    { id: `sp-${Date.now().toString(36)}-1`, label: '(1)', max_points: Math.max(0.5, pts), step: q.step ?? 0.5 },
                                  ]
                                  const summary = summarizeScoringPoints(initialSp, q.step ?? 0.5)
                                  applyQuestionUpdate(q.id, { ...q, scoring_points: initialSp, points: summary.totalPoints, step: summary.step }, false)
                                  setExpandedSpIds(prev => ({ ...prev, [q.id]: true }))
                                } else {
                                  applyQuestionUpdate(q.id, { ...q, scoring_points: undefined }, false)
                                }
                              }}
                            />
                            <Text strong style={{ fontSize: 12.5 }}>
                              大题内「得分点」（分步给分）
                            </Text>
                            {!!q.scoring_points?.length && (
                              <Tag color="cyan" style={{ marginInlineEnd: 0 }}>
                                {q.scoring_points.length} 个分点 · 合计 {q.points} 分
                              </Tag>
                            )}
                          </Space>
                          {!!q.scoring_points?.length && (
                            <Button
                              size="small"
                              type="link"
                              onClick={() => setExpandedSpIds(prev => ({ ...prev, [q.id]: !spOpen }))}
                            >
                              {spOpen ? '收起' : '展开配置'}
                            </Button>
                          )}
                        </div>
                        {!!q.scoring_points?.length && spOpen && (
                          <ScoringPointsEditor
                            value={q.scoring_points}
                            questionPoints={q.points}
                            questionNumber={label}
                            defaultStep={q.step ?? 0.5}
                            disabled={readOnly}
                            onChange={next => {
                              if (!next?.length) {
                                applyQuestionUpdate(q.id, { ...q, scoring_points: undefined }, false)
                                return
                              }
                              const summary = summarizeScoringPoints(next, q.step ?? 0.5)
                              applyQuestionUpdate(q.id, {
                                ...q,
                                scoring_points: next,
                                points: summary.totalPoints,
                                step: summary.step,
                                ...(q.review_mode === 'double' && q.threshold > summary.totalPoints ? { threshold: summary.totalPoints } : {}),
                              }, false)
                            }}
                          />
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
