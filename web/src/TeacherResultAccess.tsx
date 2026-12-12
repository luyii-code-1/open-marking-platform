import { Alert, Modal, Space, Spin, Tag, Tooltip, Typography } from 'antd'
import { useResource, type Row } from './api'
import { Button } from './Button'
import { Table } from './DataTable'
import { ErrorNotice } from './ErrorNotice'

type Grant = {
  source: string
  summary: string
  class_ids: string[]
  subjects: string[]
  all_subjects: boolean
}
type Access = { role: 'admin' | 'manager' | 'teacher'; name: string; school_tags: string[]; rules: Grant[] }
type Props = {
  teacher: Row
  classes: Row[]
  grades: Row[]
  schools: Set<string>
  subjects: string[]
  close: () => void
}

const roleNames = { admin: '系统管理员', manager: '管理教师', teacher: '阅卷教师' }
const options = (values: Iterable<string>) => [...new Set(values)].map(value => ({ value, label: value }))
const technologySubjects = ['技术', '信息技术', '通用技术']

export function TeacherResultAccess({ teacher, close, ...catalog }: Props) {
  const { data, loading, error, reload } = useResource<Access | null>(
    `/teaching/teachers/${encodeURIComponent(teacher.id)}/result-access`, null,
  )
  return (
    <Modal open title={`成绩查看权限 · ${data?.name || teacher.name}（${teacher.username}）`}
      width={840} className="record-picker-modal" onCancel={close} footer={null}>
      {error ? <ErrorNotice error={error} retry={reload} /> : !data ? <Spin /> : (
        <AccessTable {...catalog} access={data} loading={loading} reload={reload} />
      )}
    </Modal>
  )
}

function AccessTable({ classes, grades, schools, subjects, access, loading, reload }:
  Omit<Props, 'teacher' | 'close'> & { access: Access; loading: boolean; reload: () => void }) {
  const role = roleNames[access.role]
  const byClass = new Map(classes.map(cls => [cls.id, cls]))
  const byGrade = new Map(grades.map(g => [g.id, g.name]))
  const rules: Grant[] = access.role === 'teacher' ? access.rules : [
    { source: role, summary: '', class_ids: classes.map(cls => cls.id), subjects: [], all_subjects: true },
  ]
  const subjectNames = [...new Set([...subjects, ...rules.flatMap(rule => rule.subjects)])]
  const unmatched = rules.filter(rule => !rule.class_ids.length || (!rule.all_subjects && !rule.subjects.length))
  const rows = rules.flatMap((rule, index) => {
    if (!rule.all_subjects && !rule.subjects.length) return []
    return rule.class_ids.map(id => {
      const cls = byClass.get(id)
      const bound = cls?.class_type === 'teaching' ? cls.subject : ''
      const visible = bound
        ? technologySubjects.includes(bound) ? technologySubjects : [bound]
        : rule.all_subjects ? subjectNames : rule.subjects
      return {
        key: index + '/' + id, id, grade: byGrade.get(cls?.grade_id) || cls?.grade || '—',
        name: cls?.name || '班级信息已变更', schools: ((cls?.tags || []) as string[]).filter(tag => schools.has(tag)),
        source: rule.source, summary: rule.summary, subjects: visible,
        scope: rule.all_subjects && !bound ? '全部学科' : visible.join('、'),
      }
    })
  }).sort((a, b) => a.grade.localeCompare(b.grade, 'zh-CN') || a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))
  const total = new Set(rows.map(r => r.id)).size
  return <>
    <Space wrap size={8} style={{ marginBottom: 8 }}>
      <Tag color="blue">{role}</Tag>
      <Typography.Text strong>{access.role === 'teacher' ? `可查看 ${total} 个班级` :
        access.role === 'manager' ? '全校成绩只读' : '全校成绩管理'}</Typography.Text>
      {!!access.school_tags.length && <Typography.Text>所属学校　{access.school_tags.join('、')}</Typography.Text>}
      <Typography.Text type="secondary">已发布和未发布成绩使用相同范围</Typography.Text>
    </Space>
    {!!unmatched.length && <Alert type="warning" showIcon style={{ marginBottom: 10 }}
      message="以下规则尚未匹配到班级或学科"
      description={unmatched.map((rule, i) => <div key={i}>{rule.source}　{rule.summary}</div>)} />}
    <Table<(typeof rows)[number]>
      dataSource={rows} columnChooser={false} exportable={false} loading={loading} scroll={{ x: 660 }}
      toolbar={<Button size="small" onClick={reload} loading={loading}>刷新权限</Button>}
      locale={{ emptyText: '暂无可查看的班级成绩' }}
      filterFields={[
        ...(schools.size ? [{ key: 'school', label: '学校', options: options(schools), values: (r: (typeof rows)[number]) => r.schools }] : []),
        { key: 'grade', label: '年级', options: options(rows.map(r => r.grade)), values: r => [r.grade] },
        { key: 'subject', label: '学科', options: options(rows.flatMap(r => r.subjects)), values: r => r.subjects },
        { key: 'source', label: '授权来源', options: options(rows.map(r => r.source)), values: r => [r.source] },
      ]}
      columns={[
        { title: '年级', dataIndex: 'grade', width: 96 },
        { title: '班级', dataIndex: 'name', render: (name, row) => <>{name}
          {!!row.schools.length && <div><Typography.Text type="secondary">{row.schools.join('、')}</Typography.Text></div>}
        </> },
        { title: '可见学科', dataIndex: 'scope' },
        { title: '授权来源', dataIndex: 'source', render: (source, row) => (
          <Tooltip title={row.summary}><Tag>{source}</Tag></Tooltip>
        ) },
      ]}
    />
  </>
}
