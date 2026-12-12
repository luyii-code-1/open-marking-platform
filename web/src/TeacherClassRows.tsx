import { useState } from 'react'
import { Checkbox, Dropdown, Select } from 'antd'
import { CloseOutlined, DownOutlined, LockOutlined, PlusOutlined } from '@ant-design/icons'
import { request, type Row } from './api'
import { Button } from './Button'
import { RecordPicker, type FilterField } from './RecordPicker'
import { ClassTags } from './SchoolTags'
import type { TeacherAssignment } from './teacherAssignments'
import { selectAssignments, type FormIssue, type TeacherDraft } from './teacherForm'
import './teacherClassRows.css'

type Props = {
  value: TeacherDraft
  previous: TeacherAssignment[]
  onChange: (rows: TeacherAssignment[]) => void
  classes: Row[]
  grades: Row[]
  subjects: { label: string; value: string }[]
  fields: FilterField<Row>[]
  colors: Record<string, string>
  issue?: FormIssue
  disabled: boolean
}

const classImporter = {
  templateUrl: '/selection/classes/template',
  templateName: '任教班级选择模板.xlsx',
  async upload(file: File) {
    const body = new FormData()
    body.append('file', file)
    return (await request<{ ids: string[] }>('/selection/classes/match', { method: 'POST', body })).ids
  },
}

export function TeacherClassRows({ value, previous, onChange, classes, grades, subjects, fields, colors, issue, disabled }: Props) {
  const [picking, setPicking] = useState(false)
  const rows = value.assignments
  const byId = new Map(classes.map(cls => [cls.id, cls]))
  const gradeNames = new Map(grades.map(grade => [grade.id, grade.name]))
  const school = fields.find(field => field.key === 'school')
  const schoolName = (cls: Row) => school?.values(cls).join('、')
  const gradeName = (cls: Row) => gradeNames.get(cls.grade_id) || cls.grade
  const className = (cls: Row) => [gradeName(cls), cls.name].filter(Boolean).join(' · ')
  const classLabel = (cls: Row) => [schoolName(cls), className(cls), cls.class_type === 'teaching' && cls.subject].filter(Boolean).join(' · ')
  const existing = new Set(previous.map(row => row.class_id))
  const fillOptions = value.subjects.length ? value.subjects.map(name => ({ label: name, value: name })) : subjects
  const blanks = new Set(rows.filter(row => {
    const cls = byId.get(row.class_id)
    return cls && (cls.class_type || 'administrative') === 'administrative' &&
      !existing.has(row.class_id) && !row.subjects.length && !row.homeroom
  }))

  function update(target: TeacherAssignment, patch: Partial<Pick<TeacherAssignment, 'subjects' | 'homeroom'>>) {
    onChange(rows.map(row => row === target ? { ...row, ...patch } : row))
  }

  return <section className="teacher-classes" aria-label="任教班级">
    <div className="teacher-classes-toolbar">
      <div className="teacher-classes-title">
        <strong>任教班级</strong>
        <span>{rows.length} 个班 · 班主任 {rows.filter(row => row.homeroom).length} 个班</span>
      </div>
      <div className="teacher-classes-actions">
        {blanks.size > 1 && (
          <Dropdown trigger={['click']} disabled={disabled || !fillOptions.length} menu={{
            items: [{
              type: 'group', label: `为 ${blanks.size} 个新增班级设置学科`,
              children: fillOptions.map(option => ({ key: option.value, label: option.label })),
            }],
            onClick: ({ key }) => onChange(rows.map(row => blanks.has(row) ? { ...row, subjects: [key] } : row)),
          }}>
            <Button type="text" disabled={disabled || !fillOptions.length}>填充空白 <DownOutlined /></Button>
          </Dropdown>
        )}
        <Button className="teacher-classes-choose" icon={<PlusOutlined />} disabled={disabled} onClick={() => setPicking(true)}>选择班级</Button>
      </div>
    </div>
    {rows.length === 0 ? (
      <div className="teacher-classes-empty">可一次选择多个班级，或从表格导入。</div>
    ) : (
      <div className="teacher-classes-table" role="table" aria-label="逐班任教安排">
        <div className="teacher-classes-head" role="row">
          <span role="columnheader">年级 / 班级</span>
          <span role="columnheader">任教学科</span>
          <span role="columnheader">班主任</span>
          <span role="columnheader" aria-label="移除班级" />
        </div>
        {rows.map(row => {
          const cls = byId.get(row.class_id)
          const walking = cls?.class_type === 'teaching'
          const label = cls ? classLabel(cls) : row.class_id
          const error = issue?.section === 'teaching' && issue.field === row.class_id ? issue.message : ''
          return <div key={row.class_id} role="row" className="teacher-classes-row" data-teacher-field={row.class_id}>
            <div role="rowheader" className="teacher-classes-name">
              {cls ? className(cls) : '班级已更新'}
              {cls && schoolName(cls) && <small>{schoolName(cls)}</small>}
            </div>
            <div role="cell" className="teacher-classes-subject">
              {walking ? (
                <span className="teacher-classes-fixed"><LockOutlined />{cls.subject}<small>走班</small></span>
              ) : (
                <Select size="small" mode="tags" aria-label={`${label}任教学科`} placeholder={row.homeroom ? '仅任班主任' : '选择或输入学科'}
                  value={row.subjects} options={subjects} disabled={disabled || !cls} allowClear
                  status={error ? 'error' : undefined} onChange={next => update(row, { subjects: next })} />
              )}
              {error && <div role="alert" className="teacher-classes-error">{error}</div>}
            </div>
            <div role="cell" className="teacher-classes-headteacher">
              <Checkbox aria-label={`${label}班主任`} disabled={disabled || walking || !cls}
                checked={!walking && row.homeroom} onChange={event => update(row, { homeroom: event.target.checked })}>
                班主任
              </Checkbox>
            </div>
            <div role="cell">
              <Button size="small" type="text" className="teacher-classes-remove" icon={<CloseOutlined />} disabled={disabled}
                title="移除班级" aria-label={`移除${label}`} onClick={() => onChange(rows.filter(item => item !== row))} />
            </div>
          </div>
        })}
      </div>
    )}
    <RecordPicker<Row> open={picking} onClose={() => setPicking(false)} title="选择班级"
      records={classes} fields={fields} importer={classImporter} label={classLabel}
      value={rows.map(row => row.class_id)} onChange={ids => onChange(selectAssignments(value, classes, ids))}
      columns={[
        { title: '年级', render: (_, cls) => gradeName(cls) },
        { title: '班级', dataIndex: 'name' },
        { title: '属性', render: (_, cls) => cls.class_type === 'teaching' ? `走班 · ${cls.subject}` : '行政班' },
        { title: '标签', render: (_, cls) => <ClassTags tags={cls.tags} colorMap={colors} /> },
      ]} />
  </section>
}
