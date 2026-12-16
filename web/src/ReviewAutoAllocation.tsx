import { useState } from 'react'
import { Alert, App, Checkbox, InputNumber, Modal, Radio, Segmented, Select, Space, Tag, Typography, type TableColumnsType } from 'antd'
import { ApiError, send, type Question, type Row } from './api'
import { Button } from './Button'
import { Table } from './DataTable'
import { questionLabel } from './mergeQuestions'
import { RecordPicker, type FilterField, type FilterValues } from './RecordPicker'
import { assignedQuestionCounts, createAssignmentPlan, type PlannedAssignment } from './reviewAssignmentPlan'

type Props = {
  templateId: string
  questions: Question[]
  unassignedIds?: string[]
  assignments: PlannedAssignment[]
  teachers: Row[]
  fields: FilterField<Row>[]
  defaultFilters?: FilterValues
  teacherColumns: TableColumnsType<Row>
  teacherLabel: (teacher: Row) => string
  loading: boolean
  frozen: boolean
  defaultAllocationMode?: 'equal' | 'free'
  onClose: () => void
  onApplied: () => Promise<unknown>
}

export function ReviewAutoAllocation({
  templateId,
  questions,
  unassignedIds,
  assignments,
  teachers,
  fields,
  defaultFilters,
  teacherColumns,
  teacherLabel,
  loading,
  frozen,
  defaultAllocationMode = 'equal',
  onClose,
  onApplied,
}: Props) {
  const { message } = App.useApp()
  const unassignedSet = new Set(unassignedIds || [])
  const initialSelected = unassignedIds && unassignedIds.length > 0 ? unassignedIds : questions.map(q => q.id)
  const [strategy, setStrategy] = useState<'batch_same' | 'random'>('batch_same')
  const [questionIds, setQuestionIds] = useState<string[]>(() => initialSelected)
  const [teacherIds, setTeacherIds] = useState<string[]>([])
  const [arbitratorIds, setArbitratorIds] = useState<string[]>([])
  const [sameArbitrators, setSameArbitrators] = useState(true)
  const [allocationMode, setAllocationMode] = useState<'equal' | 'free'>(defaultAllocationMode)
  const [selectingPool, setSelectingPool] = useState<'user_ids' | 'arbitrator_ids' | null>(null)
  const [teacherFilter, setTeacherFilter] = useState<'all' | 'pending' | 'assigned'>('all')
  const [single, setSingle] = useState<number | null>(1)
  const [double, setDouble] = useState<number | null>(2)
  const [arbitration, setArbitration] = useState<number | null>(1)
  const [plan, setPlan] = useState<PlannedAssignment[] | null>(null)
  const [saving, setSaving] = useState(false)

  const counts = assignedQuestionCounts(assignments)
  const assignmentByQuestion = new Map(assignments.map(a => [a.question_id, a]))
  const selected = questions.filter(q => questionIds.includes(q.id))
  const hasSingle = selected.some(q => q.review_mode !== 'double')
  const hasDouble = selected.some(q => q.review_mode === 'double')
  const teachersById = new Map(teachers.map(teacher => [teacher.id, teacher]))
  const selectedTeachers = teacherIds.filter(id => teachersById.has(id))
  const selectedArbitrators = (sameArbitrators ? selectedTeachers : arbitratorIds.filter(id => teachersById.has(id)))
  const displayTeachers = (ids: string[]) => (ids.length ? ids.map(id => teachersById.get(id)?.name ?? id).join('、') : '退回未分配')

  function preview() {
    if (!selected.length) {
      message.warning('请至少选择一道主观题')
      return
    }
    if (strategy === 'batch_same') {
      if (selectedTeachers.length > 0 && hasDouble && selectedArbitrators.length === 0) {
        message.warning('双评题目请至少选择 1 位仲裁教师，或勾选「仲裁池同步使用同一批教师」')
        return
      }
      setPlan(
        selected.map(q => ({
          question_id: q.id,
          user_ids: [...selectedTeachers],
          arbitrator_ids: q.review_mode === 'double' && selectedTeachers.length > 0 ? [...selectedArbitrators] : [],
        })),
      )
      return
    }
    if (selectedTeachers.length === 0) {
      setPlan(selected.map(q => ({ question_id: q.id, user_ids: [], arbitrator_ids: [] })))
      return
    }
    if ((hasSingle && (!single || single < 1)) || (hasDouble && (!double || double < 2 || !arbitration || arbitration < 1))) {
      message.warning('请填写每题的阅卷及仲裁教师人数')
      return
    }
    const needed = Math.max(hasSingle ? single! : 0, hasDouble ? double! + arbitration! : 0)
    if (selectedTeachers.length < needed) {
      message.warning(`当前配置至少需要 ${needed} 位教师，请补选教师或调整每题人数`)
      return
    }
    const rows = createAssignmentPlan(selected, selectedTeachers, counts, { single: single ?? 1, double: double ?? 2, arbitration: arbitration ?? 1 })
    const byQuestion = new Map(rows.map(row => [row.question_id, row]))
    setPlan(selected.map(q => byQuestion.get(q.id)!))
  }

  async function apply() {
    if (!plan || saving || frozen) return
    setSaving(true)
    try {
      const result = await send<{ count: number }>('/assignments/auto', {
        template_id: templateId,
        allocation_mode: allocationMode,
        allow_overwrite: true,
        assignments: plan,
      })
      await onApplied()
      onClose()
      const cleared = plan.every(item => item.user_ids.length === 0)
      message.success(cleared ? `已将 ${result.count} 道主观题退回未分配状态` : `已为 ${result.count} 道主观题应用阅卷分配`)
    } catch (error) {
      message.error((error as Error).message)
      if (error instanceof ApiError && [409, 422].includes(error.status)) {
        setPlan(null)
        await onApplied()
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <Modal
        open
        title={plan ? '分配结果预览' : '自动 / 批量分配阅卷教师'}
        width={820}
        onCancel={() => !saving && onClose()}
        onOk={plan ? apply : preview}
        okText={plan ? '确认保存分配' : selectedTeachers.length === 0 ? '预览退回未分配' : '生成预览'}
        confirmLoading={saving}
        okButtonProps={{ disabled: frozen || loading || (!plan && !selected.length) }}
        footer={(_, { CancelBtn, OkBtn }) => (
          <>
            <CancelBtn />
            {plan && <Button disabled={saving} onClick={() => setPlan(null)}>返回修改</Button>}
            <OkBtn />
          </>
        )}
      >
        {plan ? (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Alert
              type="info"
              showIcon
              message={`共 ${plan.length} 道题，任务模式：${allocationMode === 'free' ? '自由模式（共享任务池）' : '等量分配（按人数均分）'}`}
            />
            <Table<PlannedAssignment>
              rowKey="question_id"
              dataSource={plan}
              query=""
              columnChooser={false}
              exportable={false}
              pagination={false}
              scroll={{ y: 360 }}
              columns={[
                { title: '题目', width: 120, render: (_, row) => { const q = questions.find(q => q.id === row.question_id); return q ? `第 ${questionLabel(q)} 题` : '已变更' } },
                { title: '阅卷教师', render: (_, row) => row.user_ids.length ? displayTeachers(row.user_ids) : <Tag color="orange">退回未分配</Tag> },
                { title: '仲裁教师', render: (_, row) => row.arbitrator_ids.length ? displayTeachers(row.arbitrator_ids) : '—' },
              ]}
            />
          </Space>
        ) : (
          <Space direction="vertical" size={14} style={{ width: '100%' }}>
            <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
              <Segmented<'batch_same' | 'random'>
                value={strategy}
                onChange={setStrategy}
                options={[
                  { value: 'batch_same', label: '每题批量分配同一批教师' },
                  { value: 'random', label: '随机均摊分配' },
                ]}
              />
              <Space>
                <span>任务模式：</span>
                <Radio.Group
                  size="small"
                  value={allocationMode}
                  onChange={e => setAllocationMode(e.target.value as 'equal' | 'free')}
                  options={[
                    { label: '等量分配', value: 'equal' },
                    { label: '自由模式', value: 'free' },
                  ]}
                />
              </Space>
            </Space>

            <Space wrap align="center">
              <Button type="primary" ghost onClick={() => setSelectingPool('user_ids')}>选择阅卷教师</Button>
              <Typography.Text>
                已选 <strong>{selectedTeachers.length}</strong> 人
                {selectedTeachers.length === 0 && <Typography.Text type="secondary">（不选教师直接保存可将所选题目退回未分配）</Typography.Text>}
              </Typography.Text>
              {selectedTeachers.length > 0 && (
                <Button size="small" type="link" danger onClick={() => setTeacherIds([])}>清空教师</Button>
              )}
            </Space>

            {selectedTeachers.length > 0 && (
              <Space wrap size={4}>
                {selectedTeachers.map(id => (
                  <Tag key={id} closable onClose={() => setTeacherIds(prev => prev.filter(x => x !== id))}>
                    {teachersById.get(id)?.name ?? id}
                  </Tag>
                ))}
              </Space>
            )}

            {strategy === 'batch_same' && hasDouble && selectedTeachers.length > 0 && (
              <Space wrap align="center">
                <Checkbox checked={sameArbitrators} onChange={e => setSameArbitrators(e.target.checked)}>
                  双评题仲裁池同步使用同一批教师
                </Checkbox>
                {!sameArbitrators && (
                  <>
                    <Button size="small" onClick={() => setSelectingPool('arbitrator_ids')}>选择仲裁教师</Button>
                    <Typography.Text type="secondary">已选 {arbitratorIds.length} 人</Typography.Text>
                  </>
                )}
              </Space>
            )}

            {strategy === 'random' && selectedTeachers.length > 0 && (
              <Space wrap size={16}>
                {hasSingle && <Space><label htmlFor="auto-single-count">单评每题人数</label><InputNumber id="auto-single-count" min={1} precision={0} value={single} onChange={setSingle} /></Space>}
                {hasDouble && (
                  <>
                    <Space><label htmlFor="auto-double-count">双评每题阅卷人数</label><InputNumber id="auto-double-count" min={2} precision={0} value={double} onChange={setDouble} /></Space>
                    <Space><label htmlFor="auto-arbitration-count">双评每题仲裁人数</label><InputNumber id="auto-arbitration-count" min={1} precision={0} value={arbitration} onChange={setArbitration} /></Space>
                  </>
                )}
              </Space>
            )}

            <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
              <Typography.Text strong>选择题目（已选 {selected.length} / {questions.length} 道，支持重复覆盖调整）</Typography.Text>
              <Space size={6}>
                {unassignedSet.size > 0 && (
                  <Button size="small" onClick={() => setQuestionIds([...unassignedSet])}>仅选未分配 ({unassignedSet.size})</Button>
                )}
                <Button size="small" onClick={() => setQuestionIds(questions.map(q => q.id))}>全选全部题</Button>
              </Space>
            </Space>

            <Table<Question>
              rowKey="id"
              dataSource={questions}
              query=""
              columnChooser={false}
              exportable={false}
              pagination={false}
              scroll={{ y: 240 }}
              locale={{ emptyText: '当前题卡暂无主观题' }}
              rowSelection={{ selectedRowKeys: selected.map(q => q.id), onChange: keys => setQuestionIds(keys.map(String)) }}
              columns={[
                { title: '题目', width: 110, render: (_, q) => `第 ${questionLabel(q)} 题` },
                { title: '评阅方式', width: 90, render: (_, q) => q.review_mode === 'double' ? '双评' : '单评' },
                {
                  title: '当前分配状态',
                  render: (_, q) => {
                    const existing = assignmentByQuestion.get(q.id)
                    const count = existing?.user_ids?.length || 0
                    return count > 0
                      ? <Tag color="green">已分配 {count} 人</Tag>
                      : <Tag color="orange">未分配</Tag>
                  },
                },
              ]}
            />
          </Space>
        )}
      </Modal>

      <RecordPicker<Row>
        open={!!selectingPool}
        onClose={() => setSelectingPool(null)}
        title={selectingPool === 'arbitrator_ids' ? '选择仲裁教师池' : '选择待分配教师池'}
        records={teachers}
        value={selectingPool === 'arbitrator_ids' ? arbitratorIds : selectedTeachers}
        onChange={ids => {
          if (selectingPool === 'arbitrator_ids') setArbitratorIds(ids)
          else setTeacherIds(ids)
        }}
        label={teacherLabel}
        loading={loading}
        fields={fields}
        defaultFilters={defaultFilters}
        recordFilter={teacher => teacherFilter === 'all' || counts.has(teacher.id) === (teacherFilter === 'assigned')}
        extra={
          <Select
            aria-label="分配状态"
            value={teacherFilter}
            onChange={setTeacherFilter}
            options={[
              { value: 'all', label: '全部教师（允许重复）' },
              { value: 'pending', label: '本卡未分配' },
              { value: 'assigned', label: '本卡已分配' },
            ]}
          />
        }
        columns={[...teacherColumns, { title: '本卡已分配题数', render: (_, teacher) => counts.get(teacher.id) ?? 0 }]}
      />
    </>
  )
}
