import { useState } from 'react'
import { Card, Form, Select, Space } from 'antd'
import { Button } from './Button'
import { examOption } from './ExamName'
import type { Row } from './api'
import type { LessonScope } from './examNavigation'

const gradeKey = (cls: Row) => cls.grade_id ? `id:${cls.grade_id}` : `legacy:${cls.grade || ''}`

export function LessonScopeWizard({ projects, initial, onStart, onBack }: {
  projects: Row[]
  initial: LessonScope
  onStart: (scope: LessonScope) => void
  onBack?: () => void
}) {
  const [scope, setScope] = useState(initial)
  const project = projects.find(p => p.id === scope.project)
  const published: Row[] = (project?.cards || []).filter((c: Row) => c.published)
  const classes: Row[] = (project?.classes || []).filter((c: Row) => published.some(card => card.class_ids?.includes(c.id)))
  const grades = new Map(classes.map(c => [gradeKey(c), c.grade || '未设置年级']))
  const currentClass = classes.find(c => c.id === scope.cls)
  const grade = (scope.grade && grades.has(scope.grade) ? scope.grade : undefined) || (currentClass ? gradeKey(currentClass) : undefined)
  const gradeClasses = classes.filter(c => gradeKey(c) === grade)
  const cls = gradeClasses.find(c => c.id === scope.cls)
  const cards = cls ? published.filter(card => card.class_ids?.includes(cls.id)) : []
  const card = cards.find(c => c.id === scope.card)

  return <Card title="选择讲评范围" size="small" style={{ width: '100%', maxWidth: 560 }}>
    <Form layout="vertical">
      <Form.Item label="考试">
        <Select aria-label="讲评考试" placeholder="选择考试" showSearch optionFilterProp="searchText"
          value={project?.id} options={projects.map(examOption)} onChange={id => setScope({ project: id })} />
      </Form.Item>
      <Form.Item label="年级">
        <Select aria-label="讲评年级" placeholder="选择年级" disabled={!project} value={grade}
          options={[...grades].map(([value, label]) => ({ value, label }))}
          onChange={value => setScope({ project: project?.id, grade: value })} />
      </Form.Item>
      <Form.Item label="班级">
        <Select aria-label="讲评班级" placeholder="选择班级" disabled={!grade} value={cls?.id}
          options={gradeClasses.map(c => ({ value: c.id, label: c.class_type === 'teaching' ? `${c.name} · 走班` : c.name }))}
          onChange={id => setScope({ project: project?.id, grade, cls: id })} />
      </Form.Item>
      <Form.Item label="科目与题卡">
        <Select aria-label="讲评题卡" placeholder="选择科目与题卡" disabled={!cls} value={card?.id}
          options={cards.map(c => ({ value: c.id, label: `${c.subject} · ${c.name}` }))}
          onChange={id => setScope({ project: project?.id, grade, cls: cls?.id, card: id })} />
      </Form.Item>
      <Space>
        <Button type="primary" disabled={!card} onClick={() => {
          if (project && cls && card) onStart({ project: project.id, grade, cls: cls.id, card: card.id })
        }}>开始讲评</Button>
        {onBack && <Button onClick={onBack}>返回班级成绩</Button>}
      </Space>
    </Form>
  </Card>
}
