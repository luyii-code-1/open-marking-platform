import { useState } from 'react'
import { Collapse, Form, Segmented, Space, Typography } from 'antd'
import { CopyOutlined, PlusOutlined } from '@ant-design/icons'
import type { Row } from './api'
import { Button } from './Button'
import { MultipleRecordSelect } from './RecordSelect'
import { gradeColor } from './SchoolTags'
import { MultiTagPicker, type TagOption } from './TagPicker'

type Rule = {
  school_mode: 'teacher' | 'all' | 'selected'
  school_tags: string[]
  grade_mode: 'teacher' | 'all' | 'selected'
  grade_ids: string[]
  class_mode: 'all' | 'tags' | 'selected' | 'taught'
  class_tags: string[]
  class_ids: string[]
  subject_mode: 'all' | 'teacher' | 'selected'
  subjects: string[]
}

const maxRules = 30

function readRule(rule?: Partial<Rule>): Rule {
  return {
    school_mode: rule?.school_mode ?? 'teacher',
    school_tags: rule?.school_tags ?? [],
    grade_mode: rule?.grade_mode ?? 'teacher',
    grade_ids: rule?.grade_ids ?? [],
    class_mode: rule?.class_mode ?? 'all',
    class_tags: rule?.class_tags ?? [],
    class_ids: rule?.class_ids ?? [],
    subject_mode: rule?.subject_mode ?? (rule ? 'all' : 'teacher'),
    subjects: rule?.subjects ?? [],
  }
}

export function permissionDraft(raw?: Partial<Rule> & { enabled?: boolean; rules?: Rule[] }) {
  if (!raw?.enabled) return { enabled: false, rules: [readRule()] }
  return { enabled: true, rules: (raw.rules ?? [raw]).map(readRule) }
}

function missingSelection(rule: Rule) {
  if (rule.school_mode === 'selected' && !rule.school_tags.length) return '学校'
  if (rule.grade_mode === 'selected' && !rule.grade_ids.length) return '年级'
  if (rule.class_mode === 'tags' && !rule.class_tags.length) return '班级标签'
  if (rule.class_mode === 'selected' && !rule.class_ids.length) return '班级'
  if (rule.subject_mode === 'selected' && !rule.subjects.length) return '学科'
}

export function permissionError(rules: Rule[]) {
  if (!rules.length) return '请添加至少一条授权范围'
  const index = rules.findIndex(rule => missingSelection(rule))
  if (index >= 0) return `请为范围 ${index + 1} 选择${missingSelection(rules[index])}`
}

function list(values: string[]) {
  return values.length > 3 ? `${values.slice(0, 2).join('、')}等 ${values.length} 项` : values.join('、')
}

type EditorProps = {
  rules: Rule[]
  onChange: (rules: Rule[]) => void
  schools: TagOption[]
  grades: Row[]
  classes: Row[]
  classTags: TagOption[]
  subjects: TagOption[]
  gradeName: (id: string) => string
  classLabel: (id: string) => string
}

export function TagPermissionEditor({ rules, onChange, schools, grades, classes, classTags, subjects, gradeName, classLabel }: EditorProps) {
  const [active, setActive] = useState('0')
  const gradeOptions = grades.map(g => ({ value: g.id, label: g.name, color: gradeColor(g.name) }))
  function insert(index: number, rule = readRule()) {
    onChange([...rules.slice(0, index), rule, ...rules.slice(index)])
    setActive(String(index))
  }
  function remove(index: number) {
    onChange(rules.filter((_, i) => i !== index))
    setActive(String(Math.min(index, rules.length - 2)))
  }
  function summary(rule: Rule) {
    return [
      rule.school_mode === 'all' ? '全部学校' : rule.school_mode === 'teacher' ? '所属学校' : list(rule.school_tags),
      rule.grade_mode === 'all' ? '全部年级' : rule.grade_mode === 'teacher' ? '任教年级' : list(rule.grade_ids.map(id => gradeName(id) || '年级已移除')),
      rule.class_mode === 'all' ? '全部班级' : rule.class_mode === 'taught' ? '任教班级'
        : rule.class_mode === 'tags' ? list(rule.class_tags) : list(rule.class_ids.map(id => classLabel(id) || '班级已移除')),
      rule.subject_mode === 'all' ? '全部学科' : rule.subject_mode === 'teacher' ? '任教学科' : list(rule.subjects),
    ].filter(Boolean).join(' · ')
  }
  return (
    <Space direction="vertical" size={8} style={{ width: '100%' }}>
      <Typography.Text type="secondary">
        同一条范围需同时满足学校、年级、班级和学科条件。符合任一条即可查看实时和已发布成绩。
      </Typography.Text>
      <Collapse accordion size="small" destroyOnHidden activeKey={active} onChange={keys => setActive(keys[0] ?? '')}
        items={rules.map((rule, index) => {
          const change = (patch: Partial<Rule>) => onChange(rules.map((value, i) => i === index ? { ...rule, ...patch } : value))
          const missing = missingSelection(rule)
          return {
            key: String(index),
            label: <Space wrap size={8}>
              <Typography.Text strong>范围 {index + 1}</Typography.Text>
              <span>{summary(rule)}</span>
              {missing && <Typography.Text type="danger">请选择{missing}</Typography.Text>}
            </Space>,
            children: (
              <Space key={rules.length} direction="vertical" size={10} style={{ width: '100%' }}>
                <Form.Item label="学校" style={{ marginBottom: 0 }}>
                  <Segmented<Rule['school_mode']> size="small" value={rule.school_mode} onChange={school_mode => change({ school_mode })}
                    options={[
                      { value: 'teacher', label: '跟随教师所属学校' },
                      { value: 'all', label: '全部学校' },
                      { value: 'selected', label: '指定学校', disabled: !schools.length },
                    ]} />
                  {rule.school_mode === 'selected' && <MultiTagPicker compact value={rule.school_tags}
                    onChange={school_tags => change({ school_tags })} options={schools} />}
                  {rule.school_mode === 'teacher' && schools.length > 0 &&
                    <div><Typography.Text type="secondary">教师关联所属学校后，本条范围生效。</Typography.Text></div>}
                </Form.Item>
                <Form.Item label="年级" style={{ marginBottom: 0 }}>
                  <Segmented<Rule['grade_mode']> size="small" value={rule.grade_mode} onChange={grade_mode => change({ grade_mode })}
                    options={[
                      { value: 'teacher', label: '跟随任教年级' },
                      { value: 'all', label: '全部年级' },
                      { value: 'selected', label: '指定年级' },
                    ]} />
                  {rule.grade_mode === 'selected' && <MultiTagPicker compact value={rule.grade_ids}
                    onChange={grade_ids => change({ grade_ids })} options={gradeOptions} />}
                </Form.Item>
                <Form.Item label="班级" style={{ marginBottom: 0 }}>
                  <Segmented<Rule['class_mode']> size="small" value={rule.class_mode} onChange={class_mode => change({ class_mode })}
                    options={[
                      { value: 'all', label: '全部班级' },
                      { value: 'tags', label: '按班级标签' },
                      { value: 'selected', label: '指定班级' },
                      { value: 'taught', label: '仅任教班级' },
                    ]} />
                  {rule.class_mode === 'tags' && <MultiTagPicker compact allowCustom maxLength={30} value={rule.class_tags}
                    onChange={class_tags => change({ class_tags })} options={classTags} customPlaceholder="输入班级标签后按回车" />}
                  {rule.class_mode === 'selected' && (
                    <div>
                      <MultipleRecordSelect title="授权班级" kind="classes" records={classes} value={rule.class_ids}
                        onChange={class_ids => change({ class_ids })} label={c => classLabel(c.id)}
                        fields={[
                          { key: 'grade', label: '年级', options: gradeOptions, values: c => [c.grade_id] },
                          { key: 'tag', label: '班级标签', options: classTags, values: c => c.tags ?? [] },
                        ]}
                        columns={[
                          { title: '年级', render: (_, c) => gradeName(c.grade_id) },
                          { title: '班级', dataIndex: 'name' },
                          { title: '班级属性', render: (_, c) => c.class_type === 'teaching' ? `走班 · ${c.subject}` : '行政班' },
                          { title: '标签', render: (_, c) => c.tags?.join('、') || '—' },
                        ]}
                      />
                    </div>
                  )}
                </Form.Item>
                <Form.Item label="学科" style={{ marginBottom: 0 }}>
                  <Segmented<Rule['subject_mode']> size="small" value={rule.subject_mode} onChange={subject_mode => change({ subject_mode })}
                    options={[
                      { value: 'teacher', label: '跟随任教学科' },
                      { value: 'all', label: '全部学科' },
                      { value: 'selected', label: '指定学科' },
                    ]} />
                  {rule.subject_mode === 'selected' && <MultiTagPicker compact allowCustom maxLength={40} value={rule.subjects}
                    onChange={subjects => change({ subjects })} options={subjects} customPlaceholder="输入自定义学科后按回车" />}
                </Form.Item>
                <Space>
                  <Button size="small" icon={<CopyOutlined />} disabled={rules.length >= maxRules} onClick={() => insert(index + 1, { ...rule })}>复制本条</Button>
                  {rules.length > 1 && <Button size="small" type="text" danger onClick={() => remove(index)}>移除本条</Button>}
                </Space>
              </Space>
            ),
          }
        })}
      />
      <Button size="small" icon={<PlusOutlined />} disabled={rules.length >= maxRules} onClick={() => insert(rules.length)}>
        添加范围（{rules.length}/{maxRules}）
      </Button>
    </Space>
  )
}
