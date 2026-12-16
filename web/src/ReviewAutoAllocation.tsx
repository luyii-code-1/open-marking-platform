import { useState } from 'react'
import { App, InputNumber, Modal, Radio, Select, Space, Typography, type TableColumnsType } from 'antd'
import { ApiError, send, type Question, type Row } from './api'
import { Button } from './Button'
import { Table } from './DataTable'
import { questionLabel } from './mergeQuestions'
import { RecordPicker, type FilterField } from './RecordPicker'
import { assignedQuestionCounts, createAssignmentPlan, type PlannedAssignment } from './reviewAssignmentPlan'

type Props = {
  templateId: string
  questions: Question[]
  assignments: PlannedAssignment[]
  teachers: Row[]
  fields: FilterField<Row>[]
  teacherColumns: TableColumnsType<Row>
  teacherLabel: (teacher: Row) => string
  loading: boolean
  frozen: boolean
  defaultAllocationMode?: 'equal' | 'free'
  onClose: () => void
  onApplied: () => Promise<unknown>
}

export function ReviewAutoAllocation({ templateId, questions, assignments, teachers, fields, teacherColumns, teacherLabel, loading, frozen, defaultAllocationMode = 'equal', onClose, onApplied }: Props) {
  const { message } = App.useApp()
  const [questionIds, setQuestionIds] = useState(() => questions.map(q => q.id))
  const [teacherIds, setTeacherIds] = useState<string[]>([])
  const [allocationMode, setAllocationMode] = useState<'equal' | 'free'>(defaultAllocationMode)
  const [selectingTeachers, setSelectingTeachers] = useState(false)
  const [teacherFilter, setTeacherFilter] = useState<'pending' | 'assigned' | 'all'>('pending')
  const [single, setSingle] = useState<number | null>(1)
  const [double, setDouble] = useState<number | null>(2)
  const [arbitration, setArbitration] = useState<number | null>(1)
  const [plan, setPlan] = useState<PlannedAssignment[] | null>(null)
  const [saving, setSaving] = useState(false)
  const counts = assignedQuestionCounts(assignments)
  const selected = questions.filter(q => questionIds.includes(q.id))
  const hasSingle = selected.some(q => q.review_mode !== 'double')
  const hasDouble = selected.some(q => q.review_mode === 'double')
  const teachersById = new Map(teachers.map(teacher => [teacher.id, teacher]))
  const selectedTeachers = teacherIds.filter(id => teachersById.has(id))
  const displayTeachers = (ids: string[]) => ids.map(id => teachersById.get(id)?.name ?? id).join('、') || '—'

  function preview() {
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
      const result = await send<{ count: number }>('/assignments/auto', { template_id: templateId, allocation_mode: allocationMode, assignments: plan })
      await onApplied()
      onClose()
      message.success(`已为 ${result.count} 道主观题分配阅卷教师`)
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

  return <>
    <Modal open title={plan ? '随机分配预览' : '自动分配'} width={780} onCancel={() => !saving && onClose()}
      onOk={plan ? apply : preview} okText={plan ? '确认分配' : '生成预览'} confirmLoading={saving}
      okButtonProps={{ disabled: frozen || loading || (!plan && (!selected.length || !selectedTeachers.length)) }}
      footer={(_, { CancelBtn, OkBtn }) => <><CancelBtn />{plan && <Button disabled={saving} onClick={() => setPlan(null)}>返回修改</Button>}<OkBtn /></>}>
      {plan ? <Table<PlannedAssignment> rowKey="question_id" dataSource={plan} query="" columnChooser={false} exportable={false}
        pagination={false} scroll={{ y: 360 }} columns={[
          { title: '题目', render: (_, row) => { const q = questions.find(q => q.id === row.question_id); return q ? questionLabel(q) : '已变更' } },
          { title: '阅卷教师', render: (_, row) => displayTeachers(row.user_ids) },
          { title: '仲裁教师', render: (_, row) => displayTeachers(row.arbitrator_ids) },
        ]} /> : <Space direction="vertical" size={16} style={{ width: '100%' }}>
        <Space wrap>
          <Button onClick={() => setSelectingTeachers(true)}>选择待分配教师</Button>
          <Typography.Text>已选 {selectedTeachers.length} 人</Typography.Text>
        </Space>
        <Typography.Text strong>待分配主观题（已选 {selected.length} 道）</Typography.Text>
        <Table<Question> rowKey="id" dataSource={questions} query="" columnChooser={false} exportable={false}
          pagination={false} scroll={{ y: 260 }} locale={{ emptyText: '当前题卡已完成分配' }}
          rowSelection={{ selectedRowKeys: selected.map(q => q.id), onChange: keys => setQuestionIds(keys.map(String)) }} columns={[
            { title: '题目', render: (_, q) => questionLabel(q) },
            { title: '评阅方式', render: (_, q) => q.review_mode === 'double' ? '双评' : '单评' },
          ]} />
        <Space wrap size={16}>
          <Space>
            <span>任务量模式</span>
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
          {hasSingle && <Space><label htmlFor="auto-single-count">单评每题人数</label><InputNumber id="auto-single-count" min={1} precision={0} value={single} onChange={setSingle} /></Space>}
          {hasDouble && <>
            <Space><label htmlFor="auto-double-count">双评每题阅卷人数</label><InputNumber id="auto-double-count" min={2} precision={0} value={double} onChange={setDouble} /></Space>
            <Space><label htmlFor="auto-arbitration-count">双评每题仲裁人数</label><InputNumber id="auto-arbitration-count" min={1} precision={0} value={arbitration} onChange={setArbitration} /></Space>
          </>}
        </Space>
      </Space>}
    </Modal>
    <RecordPicker<Row> open={selectingTeachers} onClose={() => setSelectingTeachers(false)} title="待分配教师池"
      records={teachers} value={selectedTeachers} onChange={setTeacherIds} label={teacherLabel} loading={loading} fields={fields}
      recordFilter={teacher => teacherFilter === 'all' || counts.has(teacher.id) === (teacherFilter === 'assigned')}
      extra={<Select aria-label="分配状态" value={teacherFilter} onChange={setTeacherFilter} options={[
        { value: 'pending', label: '未分配' }, { value: 'assigned', label: '已分配' }, { value: 'all', label: '全部' },
      ]} />}
      columns={[...teacherColumns, { title: '本卡已分配题数', render: (_, teacher) => counts.get(teacher.id) ?? 0 }]} />
  </>
}
