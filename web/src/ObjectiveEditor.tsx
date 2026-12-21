import { DeleteOutlined, PlusOutlined } from '@ant-design/icons'
import { useEffect, useState } from 'react'
import { App, Empty, Form, Input, InputNumber, Modal, Popconfirm, Select, Space, Tag, Typography } from 'antd'
import { Button } from './Button'
import { Table } from './DataTable'
import { TagPicker } from './TagPicker'
import type { ObjectiveGroup, Question, QuestionNumber, Template } from './api'
import { questionNumbers } from './mergeQuestions'
import { compareQuestionNumbers, nextQuestionNumber, questionNumberStr, questionSortKey } from './questionNumbers'
import { ObjectiveRuleEditor, ObjectiveRuleModal } from './ObjectiveRuleEditor'
import { formatRuleShortTag, formatRuleSummary, type ObjectiveRule } from './objectiveScoring'
import {
  addQuestionsToGroup,
  answerLetters,
  createObjectiveGroup,
  defaultObjectiveOrder,
  deleteQuestionsAndSyncGroups,
  formatQuestionRanges,
  moveQuestionsToGroup,
  syncObjectiveGroups,
} from './objectiveLayout'
import { columnBounds } from './sheetRegions'

const { Text } = Typography

export function ObjectiveEditor({
  value,
  page,
  readOnly,
  selected,
  selectedGroup,
  onChangeTemplate,
  onEdit,
  onSelect,
  onSelectGroup,
}: {
  value: Template
  page: number
  readOnly: boolean
  selected?: string
  selectedGroup?: string
  onChangeTemplate: (patch: Partial<Template>) => void
  onEdit: (id: string) => void
  onSelect: (id: string, page?: number) => void
  onSelectGroup: (groupId: string, page?: number) => void
}) {
  const statistics = value.statistics_mode
  const groups = value.objective_groups || []
  const allObjective = value.questions.filter(q => q.type !== 'subjective').sort((a, b) => compareQuestionNumbers(a.number, b.number))
  const activeGroup =
    groups.find(g => g.id === selectedGroup) ||
    groups.find(g => g.id === value.questions.find(q => q.id === selected)?.choice_group) ||
    groups[0]
  const groupQuestions = activeGroup
    ? allObjective.filter(q => q.choice_group === activeGroup.id)
    : allObjective
  const active = groupQuestions.find(q => q.id === selected) || groupQuestions[0]

  const [newGroupOpen, setNewGroupOpen] = useState(false)
  const [addToGroupOpen, setAddToGroupOpen] = useState(false)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [batchPoints, setBatchPoints] = useState<number | null>(2)
  const [moveTargetId, setMoveTargetId] = useState<string>('')
  const [newGroupRule, setNewGroupRule] = useState<ObjectiveRule>({ mode: 'proportional', rounding: 'exact' })
  const [addGroupRule, setAddGroupRule] = useState<ObjectiveRule>({ mode: 'proportional', rounding: 'exact' })
  const [ruleModalTarget, setRuleModalTarget] = useState<{
    title: string
    questionIds: string[]
    initialRule?: Record<string, unknown>
    points: number
    optionsCount: number
    answer: string[]
    questionType: 'single' | 'multiple'
  } | null>(null)
  const [newGroupForm] = Form.useForm()
  const [addForm] = Form.useForm()
  const newGroupType = Form.useWatch('type', newGroupForm) as 'single' | 'multiple' | undefined
  const newGroupPoints = Number(Form.useWatch('points', newGroupForm) ?? 2)
  const newGroupOptions = Number(Form.useWatch('options', newGroupForm) ?? 4)
  const addType = Form.useWatch('type', addForm) as 'single' | 'multiple' | undefined
  const addPoints = Number(Form.useWatch('points', addForm) ?? 2)
  const addOptions = Number(Form.useWatch('options', addForm) ?? 4)
  const { message } = App.useApp()

  const nextNumber = nextQuestionNumber(value.questions.flatMap(questionNumbers))
  const panelCount = value.paper === 'A3' ? value.sheet_columns || 2 : 1

  useEffect(() => {
    setSelectedIds(prev => prev.filter(id => groupQuestions.some(r => r.id === id)))
  }, [value.id, activeGroup?.id, groupQuestions.length])

  function applySync(nextTemplate: Template) {
    const synced = syncObjectiveGroups(nextTemplate)
    onChangeTemplate({ objective_groups: synced.objective_groups, questions: synced.questions, layout_version: 3 })
  }

  function updateGroup(groupId: string, patch: Partial<ObjectiveGroup>) {
    const target = groups.find(g => g.id === groupId)
    if (!target) return
    const nextPage = patch.page ?? target.page
    const bounds = patch.page && patch.page !== target.page ? columnBounds(value, nextPage, target.x) : null
    const updatedGroups = groups.map(g =>
      g.id === groupId
        ? {
            ...g,
            ...patch,
            locked_regions: undefined,
            ...(bounds ? { x: bounds.left, width: bounds.width, panel: bounds.panel, y: Math.max(bounds.top, g.y) } : {}),
          }
        : g,
    )
    applySync({ ...value, objective_groups: updatedGroups })
  }

  function deleteGroup(groupId: string) {
    const remainingGroups = groups.filter(g => g.id !== groupId)
    const remainingQuestions = value.questions.filter(q => !(q.type !== 'subjective' && q.choice_group === groupId))
    const synced = syncObjectiveGroups({ ...value, objective_groups: remainingGroups, questions: remainingQuestions })
    onChangeTemplate({ objective_groups: synced.objective_groups, questions: synced.questions })
    if (remainingGroups[0]) onSelectGroup(remainingGroups[0].id, remainingGroups[0].page)
    else onSelectGroup('')
    setSelectedIds([])
    message.success('已删除选择题组')
  }

  function quickAddOne(grp: ObjectiveGroup) {
    const members = allObjective.filter(q => q.choice_group === grp.id)
    const lastNum = members.length ? members[members.length - 1].number : null
    const used = new Set(value.questions.flatMap(questionNumbers).map(questionNumberStr))
    let candidate: QuestionNumber
    if (typeof lastNum === 'string' && lastNum.includes('.')) {
      const segs = lastNum.split('.')
      const prefix = segs.slice(0, -1).join('.')
      let tail = Number(segs[segs.length - 1]) + 1
      while (used.has(`${prefix}.${tail}`)) tail++
      candidate = `${prefix}.${tail}`
    } else {
      let n = lastNum !== null ? questionSortKey(lastNum)[0] + 1 : nextNumber
      while (used.has(String(n))) n++
      candidate = n
    }
    const sample = members[members.length - 1]
    try {
      const result = addQuestionsToGroup(value, grp.id, {
        numbers: String(candidate),
        type: (sample?.type === 'multiple' ? 'multiple' : 'single'),
        options: sample?.options ?? 4,
        points: statistics ? 0 : (sample?.points ?? 2),
        rule: !statistics && sample?.type === 'multiple' && sample.rule ? sample.rule : undefined,
        page: grp.page,
        order: grp.order ?? 'column',
        columns: grp.columns ?? 0,
      })
      onChangeTemplate({ objective_groups: result.template.objective_groups, questions: result.template.questions, layout_version: 4 })
      if (result.created[0]) onSelect(result.created[0].id, result.group.page)
      onSelectGroup(result.group.id, result.group.page)
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  function applyBatchPoints() {
    if (!selectedIds.length || batchPoints == null || batchPoints <= 0) return
    const idSet = new Set(selectedIds)
    onChangeTemplate({ questions: value.questions.map(q => (idSet.has(q.id) ? { ...q, points: batchPoints } : q)) })
    message.success(`已将 ${selectedIds.length} 道选择题分值设为 ${batchPoints} 分`)
  }

  function applyBatchType(nextType: 'single' | 'multiple') {
    if (!selectedIds.length) return
    const idSet = new Set(selectedIds)
    onChangeTemplate({
      questions: value.questions.map(q =>
        idSet.has(q.id)
          ? {
              ...q,
              type: nextType,
              rule: nextType === 'multiple' && String(q.rule?.mode || 'exact') === 'any_of'
                ? { mode: 'exact' }
                : nextType === 'single' && !['exact', 'any_of'].includes(String(q.rule?.mode || 'exact'))
                  ? { mode: 'exact' }
                  : q.rule,
              answer: nextType === 'single' && String(q.rule?.mode || 'exact') !== 'any_of' ? q.answer.slice(0, 1) : q.answer,
            }
          : q,
      ),
    })
    message.success(`已将 ${selectedIds.length} 题设为${nextType === 'single' ? '单选题' : '多选题'}`)
  }

  function deleteQuestionIds(idSet: Set<string>) {
    const next = deleteQuestionsAndSyncGroups(value, idSet)
    onChangeTemplate({ objective_groups: next.objective_groups, questions: next.questions })
    setSelectedIds(prev => prev.filter(id => !idSet.has(id)))
  }

  const activeRange = formatQuestionRanges(groupQuestions.map(q => q.number))

  return (
    <div className="editor-section">
      <div className="section-actions">
        <Button
          type="primary"
          size="small"
          icon={<PlusOutlined />}
          disabled={readOnly}
          onClick={() => {
            newGroupForm.setFieldsValue({
              numbers: `${nextNumber}-${nextNumber + 9}`,
              type: 'single',
              options: 4,
              points: 2,
              note: '',
              order: defaultObjectiveOrder,
              columns: 0,
              startPage: page,
            })
            setNewGroupRule({ mode: 'proportional', rounding: 'exact' })
            setNewGroupOpen(true)
          }}
        >
          新建选择题组
        </Button>
      </div>

      {groups.length === 0 ? (
        <Empty description="点击「新建选择题组」创建横向占满的选择题组" />
      ) : (
        <div className="obj-group-list">
          {groups.map((grp, idx) => {
            const members = allObjective.filter(q => q.choice_group === grp.id)
            const range = formatQuestionRanges(members.map(q => q.number))
            const pts = Math.round(members.reduce((sum, q) => sum + Number(q.points || 0), 0) * 100) / 100
            const isSelected = grp.id === activeGroup?.id
            return (
              <div
                key={grp.id}
                role="button"
                tabIndex={0}
                className={`obj-group-card${isSelected ? ' is-active' : ''}`}
                onClick={() => onSelectGroup(grp.id, grp.page)}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    onSelectGroup(grp.id, grp.page)
                  }
                }}
              >
                <div className="obj-group-card-head">
                  <Space size={6} wrap>
                    <Text strong style={{ fontSize: 13 }}>
                      {range ? `第 ${range} 题` : `选择题组 ${idx + 1}`}
                    </Text>
                    <Tag style={{ marginInlineEnd: 0, fontSize: 11, paddingInline: 5, lineHeight: '17px' }}>
                      {grp.page === 2 ? '背面' : '正面'}
                      {panelCount > 1 ? `·第${(grp.panel ?? 0) + 1}栏` : ''}
                    </Tag>
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      {members.length} 题{!statistics && ` · ${pts} 分`}
                    </Text>
                  </Space>
                  {!readOnly && (
                    <Popconfirm
                      title={`删除此选择题组${members.length ? `及组内 ${members.length} 道选择题` : ''}？`}
                      onConfirm={e => {
                        e?.stopPropagation()
                        deleteGroup(grp.id)
                      }}
                    >
                      <Button
                        size="small"
                        type="text"
                        danger
                        icon={<DeleteOutlined />}
                        aria-label="删除选择题组"
                        onClick={e => e.stopPropagation()}
                      />
                    </Popconfirm>
                  )}
                </div>
                {grp.note && (
                  <Text type="secondary" style={{ fontSize: 11.5 }} ellipsis>
                    说明：{grp.note}
                  </Text>
                )}
              </div>
            )
          })}
        </div>
      )}

      {activeGroup && (
        <div className="obj-group-workspace">
          <div className="obj-group-controls">
            <div className="obj-group-ctrl-row">
              <Text style={{ fontSize: 12, fontWeight: 500 }}>
                {activeRange ? `第 ${activeRange} 题组` : '当前空题组'} · 说明文字
              </Text>
              <Input
                size="small"
                allowClear
                maxLength={500}
                disabled={readOnly}
                placeholder="渲染在题号后面（如：每小题2分，共20分）"
                value={activeGroup.note || ''}
                onChange={e => updateGroup(activeGroup.id, { note: e.target.value })}
              />
            </div>

            <div className="obj-group-ctrl-grid">
              <label>
                <span>框内排布</span>
                <Select<'column' | 'row'>
                  size="small"
                  disabled={readOnly}
                  value={activeGroup.order === 'row' ? 'row' : 'column'}
                  options={[
                    { label: '每5题竖排', value: 'column' },
                    { label: '从左到右逐行', value: 'row' },
                  ]}
                  onChange={order => updateGroup(activeGroup.id, { order })}
                />
              </label>
              <label>
                <span>列数</span>
                <Select
                  size="small"
                  disabled={readOnly}
                  value={activeGroup.columns ?? 0}
                  options={[
                    { label: '自动铺满', value: 0 },
                    ...Array.from({ length: 8 }, (_, i) => ({ label: `${i + 1} 列`, value: i + 1 })),
                  ]}
                  onChange={columns => updateGroup(activeGroup.id, { columns })}
                />
              </label>
              {value.sides > 1 && (
                <label>
                  <span>所在面</span>
                  <Select
                    size="small"
                    disabled={readOnly}
                    value={activeGroup.page}
                    options={[
                      { label: '正面', value: 1 },
                      { label: '背面', value: 2 },
                    ]}
                    onChange={nextPage => {
                      updateGroup(activeGroup.id, { page: nextPage })
                      onSelectGroup(activeGroup.id, nextPage)
                    }}
                  />
                </label>
              )}
            </div>
          </div>

          <Space wrap size={6} style={{ justifyContent: 'space-between', width: '100%' }}>
            <Space wrap size={6}>
              <Button size="small" type="primary" icon={<PlusOutlined />} disabled={readOnly} onClick={() => quickAddOne(activeGroup)}>
                加 1 题
              </Button>
              <Button
                size="small"
                disabled={readOnly}
                onClick={() => {
                  const maxNum = groupQuestions.length ? nextQuestionNumber(groupQuestions.map(q => q.number)) : nextNumber
                  const sample = groupQuestions[groupQuestions.length - 1]
                  addForm.setFieldsValue({
                    numbers: `${maxNum}-${maxNum + 4}`,
                    type: sample?.type === 'multiple' ? 'multiple' : 'single',
                    options: sample?.options ?? 4,
                    points: sample?.points ?? 2,
                  })
                  setAddGroupRule(
                    sample?.type === 'multiple' && sample.rule
                      ? (sample.rule as ObjectiveRule)
                      : { mode: 'proportional', rounding: 'exact' },
                  )
                  setAddToGroupOpen(true)
                }}
              >
                批量加题
              </Button>
            </Space>
            {active && (
              <Button size="small" type="link" style={{ paddingInline: 0 }} onClick={() => onEdit(active.id)}>
                第{active.number}题详细设置
              </Button>
            )}
          </Space>

          {!readOnly && selectedIds.length > 0 && (
            <div className="question-batch-bar">
              <Space wrap size={6}>
                <Text style={{ fontSize: 12 }}>已选 {selectedIds.length} 题</Text>
                {!statistics && (
                  <>
                    <InputNumber
                      size="small"
                      min={0.01}
                      precision={2}
                      value={batchPoints}
                      onChange={setBatchPoints}
                      style={{ width: 64 }}
                      aria-label="批量分值"
                    />
                    <Button size="small" onClick={applyBatchPoints}>
                      设分
                    </Button>
                  </>
                )}
                <Button size="small" onClick={() => applyBatchType('single')}>
                  单选
                </Button>
                <Button size="small" onClick={() => applyBatchType('multiple')}>
                  多选
                </Button>
                {!statistics && (
                  <Button
                    size="small"
                    onClick={() => {
                      const picked = groupQuestions.filter(q => selectedIds.includes(q.id))
                      const first = picked[0]
                      if (!first) return
                      const hasMulti = picked.some(q => q.type === 'multiple')
                      setRuleModalTarget({
                        title: `批量设置计分规则（已选 ${picked.length} 题）`,
                        questionIds: picked.map(q => q.id),
                        initialRule: first.rule || (hasMulti ? { mode: 'proportional', rounding: 'exact' } : { mode: 'exact' }),
                        points: first.points,
                        optionsCount: first.options,
                        answer: picked.length === 1 ? first.answer : [],
                        questionType: hasMulti ? 'multiple' : 'single',
                      })
                    }}
                  >
                    设规则
                  </Button>
                )}
                {groups.length > 1 && (
                  <Space size={4}>
                    <Select
                      size="small"
                      placeholder="移至其他组"
                      style={{ width: 112 }}
                      value={moveTargetId || undefined}
                      onChange={setMoveTargetId}
                      options={groups
                        .filter(g => g.id !== activeGroup.id)
                        .map((g, i) => {
                          const r = formatQuestionRanges(allObjective.filter(q => q.choice_group === g.id).map(q => q.number))
                          return { value: g.id, label: r ? `第 ${r} 题` : `题组 ${i + 1}` }
                        })}
                    />
                    <Button
                      size="small"
                      disabled={!moveTargetId}
                      onClick={() => {
                        if (!moveTargetId) return
                        const next = moveQuestionsToGroup(value, new Set(selectedIds), moveTargetId)
                        onChangeTemplate({ objective_groups: next.objective_groups, questions: next.questions })
                        setSelectedIds([])
                        setMoveTargetId('')
                        onSelectGroup(moveTargetId)
                      }}
                    >
                      移动
                    </Button>
                  </Space>
                )}
                <Popconfirm
                  title={`删除选中的 ${selectedIds.length} 道选择题？`}
                  onConfirm={() => {
                    deleteQuestionIds(new Set(selectedIds))
                    message.success(`已删除 ${selectedIds.length} 道选择题`)
                  }}
                >
                  <Button size="small" danger>
                    删除
                  </Button>
                </Popconfirm>
                <Button size="small" type="text" onClick={() => setSelectedIds([])}>
                  取消
                </Button>
              </Space>
            </div>
          )}

          <Table<Question>
            rowKey="id"
            size="small"
            columnChooser={false}
            exportable={false}
            dataSource={groupQuestions}
            pagination={groupQuestions.length > 50 ? { defaultPageSize: 50, size: 'small' } : false}
            rowSelection={
              readOnly
                ? undefined
                : {
                    columnWidth: 30,
                    selectedRowKeys: selectedIds,
                    onChange: keys => setSelectedIds(keys.map(String)),
                  }
            }
            rowClassName={q => (q.id === selected ? 'selected-question-row' : '')}
            onRow={q => ({ onClick: () => onSelect(q.id, q.regions[0]?.page) })}
            locale={{ emptyText: <Empty description="点击「加 1 题」或「批量加题」放入选择题" /> }}
            columns={[
              {
                title: '题号',
                dataIndex: 'number',
                width: 96,
                render: (num: QuestionNumber, q: Question) => {
                  const ruleBadge = !statistics && (q.type === 'multiple' || (q.rule && String(q.rule.mode || 'exact') !== 'exact'))
                    ? formatRuleShortTag(q.rule)
                    : null
                  return (
                    <Space size={4} wrap={false}>
                      <span>{num}</span>
                      <Tag
                        color={q.type === 'multiple' ? 'blue' : 'default'}
                        style={{ marginInlineEnd: 0, fontSize: 11, paddingInline: 4, lineHeight: '16px', cursor: readOnly ? 'default' : 'pointer' }}
                        title={readOnly ? undefined : '点击切换单选/多选'}
                        onClick={e => {
                          e.stopPropagation()
                          if (readOnly) return
                          const nextType = q.type === 'multiple' ? 'single' : 'multiple'
                          onChangeTemplate({
                            questions: value.questions.map(item =>
                              item.id === q.id
                                ? {
                                    ...item,
                                    type: nextType,
                                    rule: nextType === 'multiple' && String(item.rule?.mode || 'exact') === 'any_of'
                                      ? { mode: 'exact' }
                                      : nextType === 'single' && !['exact', 'any_of'].includes(String(item.rule?.mode || 'exact'))
                                        ? { mode: 'exact' }
                                        : item.rule,
                                    answer: nextType === 'single' && String(item.rule?.mode || 'exact') !== 'any_of' ? item.answer.slice(0, 1) : item.answer,
                                  }
                                : item,
                            ),
                          })
                        }}
                      >
                        {q.type === 'multiple' ? '多' : '单'}
                      </Tag>
                      {ruleBadge && (
                        <Tag
                          color={ruleBadge.color}
                          style={{ marginInlineEnd: 0, fontSize: 10.5, paddingInline: 4, lineHeight: '16px', cursor: readOnly ? 'default' : 'pointer' }}
                          title={`${formatRuleSummary(q.rule, q.points)}${readOnly ? '' : '（点击调整规则）'}`}
                          onClick={e => {
                            e.stopPropagation()
                            if (readOnly) return
                            setRuleModalTarget({
                              title: `第 ${q.number} 题计分规则`,
                              questionIds: [q.id],
                              initialRule: q.rule,
                              points: q.points,
                              optionsCount: q.options,
                              answer: q.answer,
                              questionType: q.type === 'multiple' ? 'multiple' : 'single',
                            })
                          }}
                        >
                          {ruleBadge.label}
                        </Tag>
                      )}
                    </Space>
                  )
                },
              },
              {
                title: '选项',
                width: 58,
                render: (_: unknown, q: Question) =>
                  statistics ? (
                    <span>{'A–' + String.fromCharCode(64 + q.options)}</span>
                  ) : (
                    <Select
                      size="small"
                      disabled={readOnly}
                      value={q.options}
                      style={{ width: 54 }}
                      onClick={e => e.stopPropagation()}
                      options={[3, 4, 5, 6, 7].map(n => ({ label: `${n}`, value: n }))}
                      onChange={options => {
                        const nextQuestions = value.questions.map(item =>
                          item.id === q.id
                            ? { ...item, options, answer: item.answer.filter(a => answerLetters.indexOf(a) < options) }
                            : item,
                        )
                        applySync({ ...value, questions: nextQuestions })
                      }}
                    />
                  ),
              },
              ...(!statistics
                ? [
                    {
                      title: '分值',
                      width: 66,
                      render: (_: unknown, q: Question) => (
                        <InputNumber
                          size="small"
                          aria-label={`第${q.number}题分值`}
                          min={0.01}
                          precision={2}
                          disabled={readOnly}
                          value={q.points}
                          onClick={e => e.stopPropagation()}
                          onChange={points => {
                            if (points !== null) {
                              onChangeTemplate({ questions: value.questions.map(item => (item.id === q.id ? { ...item, points } : item)) })
                            }
                          }}
                        />
                      ),
                    },
                  ]
                : []),
              {
                title: '',
                width: 68,
                render: (_: unknown, q: Question) => (
                  <Space size={0} onClick={e => e.stopPropagation()}>
                    <Button size="small" type="link" style={{ paddingInline: 2 }} onClick={() => onEdit(q.id)}>
                      设置
                    </Button>
                    {!readOnly && (
                      <Popconfirm title={`删除第 ${q.number} 题？`} onConfirm={() => deleteQuestionIds(new Set([q.id]))}>
                        <Button size="small" type="text" danger icon={<DeleteOutlined />} aria-label={`删除第${q.number}题`} />
                      </Popconfirm>
                    )}
                  </Space>
                ),
              },
            ]}
          />
        </div>
      )}

      {/* Modal 1: Create new objective group */}
      <Modal
        title="新建选择题组"
        open={newGroupOpen}
        onCancel={() => setNewGroupOpen(false)}
        onOk={() => newGroupForm.submit()}
        okText="创建并自动排版"
        width={540}
      >
        <Form
          form={newGroupForm}
          layout="vertical"
          onFinish={values => {
            try {
              const createdGrp = createObjectiveGroup(value, values.startPage ?? page, {
                order: values.order ?? 'column',
                columns: values.columns ?? 0,
                note: values.note || undefined,
              })
              const rawNums = String(values.numbers || '').trim()
              if (!rawNums) {
                onChangeTemplate({ objective_groups: createdGrp.template.objective_groups, layout_version: 4 })
                onSelectGroup(createdGrp.group.id, createdGrp.group.page)
                setNewGroupOpen(false)
                message.success('已创建空选择题组')
                return
              }
              const res = addQuestionsToGroup(createdGrp.template, createdGrp.group.id, {
                numbers: rawNums,
                type: values.type,
                options: values.options,
                points: values.points ?? 2,
                rule: !statistics && values.type === 'multiple' ? newGroupRule : undefined,
                page: values.startPage ?? page,
                order: values.order ?? 'column',
                columns: values.columns ?? 0,
              })
              onChangeTemplate({ objective_groups: res.template.objective_groups, questions: res.template.questions, layout_version: 4 })
              onSelectGroup(res.group.id, res.group.page)
              if (res.created[0]) onSelect(res.created[0].id, res.group.page)
              setNewGroupOpen(false)
              message.success(`已创建题组并添加 ${res.created.length} 道选择题`)
            } catch (e) {
              message.error((e as Error).message)
            }
          }}
        >
          <Form.Item name="numbers" label="初始题号（留空则先建空题组）" extra="支持连续和跳号，例如 1-20,23,25-30">
            <Input autoFocus />
          </Form.Item>
          <Form.Item name="note" label="说明文字（可选，渲染在题号后面）">
            <Input maxLength={500} placeholder="例如：每小题2分，共20分。在每小题给出的四个选项中..." />
          </Form.Item>
          <div className="editor-form-grid">
            <Form.Item name="type" label="题型" rules={[{ required: true }]}>
              <TagPicker compact options={[{ label: '单选题', value: 'single' }, { label: '多选题', value: 'multiple' }]} />
            </Form.Item>
            <Form.Item name="options" label="选项数" rules={[{ required: true }]}>
              {statistics ? (
                <InputNumber min={2} max={26} precision={0} />
              ) : (
                <TagPicker compact options={[3, 4, 5, 6, 7].map(n => ({ label: `${n} 项`, value: n }))} />
              )}
            </Form.Item>
          </div>
          {!statistics && (
            <Form.Item name="points" label="每题分值" rules={[{ required: true }]}>
              <InputNumber min={0.01} max={1000} precision={2} />
            </Form.Item>
          )}
          {!statistics && newGroupType === 'multiple' && (
            <Form.Item label="多选题给分规则">
              <ObjectiveRuleEditor
                compact
                value={newGroupRule}
                points={newGroupPoints}
                optionsCount={newGroupOptions}
                questionType="multiple"
                onChange={setNewGroupRule}
              />
            </Form.Item>
          )}
          <div className="editor-form-grid">
            <Form.Item name="order" label="组内排布">
              <Select options={[{ label: '每5题竖排', value: 'column' }, { label: '从左到右逐行', value: 'row' }]} />
            </Form.Item>
            <Form.Item name="columns" label="列数">
              <Select options={[{ label: '自动铺满栏宽', value: 0 }, ...Array.from({ length: 8 }, (_, i) => ({ label: `${i + 1} 列`, value: i + 1 }))]} />
            </Form.Item>
          </div>
          <Form.Item name="startPage" label="放在哪一面">
            <TagPicker compact options={Array.from({ length: value.sides }, (_, i) => ({ label: i === 0 ? '正面' : '背面', value: i + 1 }))} />
          </Form.Item>
        </Form>
      </Modal>

      {/* Modal 2: Batch add choices into active group */}
      <Modal
        title="向当前题组添加选择题"
        open={addToGroupOpen}
        onCancel={() => setAddToGroupOpen(false)}
        onOk={() => addForm.submit()}
        okText="添加并自动排版"
        width={520}
      >
        <Form
          form={addForm}
          layout="vertical"
          onFinish={values => {
            if (!activeGroup) return
            try {
              const res = addQuestionsToGroup(value, activeGroup.id, {
                numbers: values.numbers,
                type: values.type,
                options: values.options,
                points: values.points ?? 2,
                rule: !statistics && values.type === 'multiple' ? addGroupRule : undefined,
                page: activeGroup.page,
                order: activeGroup.order ?? 'column',
                columns: activeGroup.columns ?? 0,
              })
              onChangeTemplate({ objective_groups: res.template.objective_groups, questions: res.template.questions, layout_version: 4 })
              if (res.created[0]) onSelect(res.created[0].id, res.group.page)
              onSelectGroup(res.group.id, res.group.page)
              setAddToGroupOpen(false)
              message.success(`已向题组添加 ${res.created.length} 道选择题`)
            } catch (e) {
              message.error((e as Error).message)
            }
          }}
        >
          <Form.Item name="numbers" label="题号" extra="支持连续和跳号，例如 11-20,23" rules={[{ required: true }]}>
            <Input autoFocus />
          </Form.Item>
          <div className="editor-form-grid">
            <Form.Item name="type" label="题型" rules={[{ required: true }]}>
              <TagPicker compact options={[{ label: '单选题', value: 'single' }, { label: '多选题', value: 'multiple' }]} />
            </Form.Item>
            <Form.Item name="options" label="选项数" rules={[{ required: true }]}>
              {statistics ? (
                <InputNumber min={2} max={26} precision={0} />
              ) : (
                <TagPicker compact options={[3, 4, 5, 6, 7].map(n => ({ label: `${n} 项`, value: n }))} />
              )}
            </Form.Item>
          </div>
          {!statistics && (
            <Form.Item name="points" label="每题分值" rules={[{ required: true }]}>
              <InputNumber min={0.01} max={1000} precision={2} />
            </Form.Item>
          )}
          {!statistics && addType === 'multiple' && (
            <Form.Item label="多选题给分规则">
              <ObjectiveRuleEditor
                compact
                value={addGroupRule}
                points={addPoints}
                optionsCount={addOptions}
                questionType="multiple"
                onChange={setAddGroupRule}
              />
            </Form.Item>
          )}
        </Form>
      </Modal>

      <ObjectiveRuleModal
        open={!!ruleModalTarget}
        title={ruleModalTarget?.title || '设置计分规则'}
        initialRule={ruleModalTarget?.initialRule}
        points={ruleModalTarget?.points ?? 2}
        optionsCount={ruleModalTarget?.optionsCount ?? 4}
        answer={ruleModalTarget?.answer ?? []}
        questionType={ruleModalTarget?.questionType ?? 'multiple'}
        onCancel={() => setRuleModalTarget(null)}
        onConfirm={nextRule => {
          if (!ruleModalTarget) return
          const idSet = new Set(ruleModalTarget.questionIds)
          onChangeTemplate({
            questions: value.questions.map(item => {
              if (!idSet.has(item.id)) return item
              const trimmedAnswer = item.type === 'single' && nextRule.mode !== 'any_of' && item.answer.length > 1
                ? item.answer.slice(0, 1)
                : item.answer
              return { ...item, rule: nextRule, answer: trimmedAnswer }
            }),
          })
          setRuleModalTarget(null)
          message.success(`已更新 ${idSet.size} 道题的计分规则`)
        }}
      />
    </div>
  )
}
