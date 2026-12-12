import { Alert, Form, Radio, Select } from 'antd'
import { Button } from './Button'
import { useResource, type User } from './api'

export function TeacherCollaborators({ assigned = false }: { assigned?: boolean }) {
  const form = Form.useFormInstance()
  const collaborative = Form.useWatch('collaborative', form)
  const teacherId = Form.useWatch('teacher_id', form)
  const selected: string[] = Form.useWatch('collaborator_ids', form) ?? []
  const teachers = useResource<Pick<User, 'id' | 'name' | 'username'>[]>(
    assigned || collaborative ? '/teacher-templates/teachers' : null, [], { live: false },
  )
  const options = teachers.data.map(user => ({ value: user.id, label: `${user.name}（${user.username}）` }))
  const search = {
    showSearch: true, optionFilterProp: 'label', loading: teachers.loading,
    placeholder: '搜索教师姓名或账号', notFoundContent: teachers.loading ? '正在加载教师名单…' : '暂无匹配的教师',
  }

  return <>
    <Form.Item name="collaborative" label="制卡方式" initialValue={false}>
      <Radio.Group optionType="button" options={[{ label: '普通题卡', value: false }, { label: '协作题卡', value: true }]} />
    </Form.Item>
    {teachers.error && <Alert type="error" showIcon message={teachers.error} style={{ marginBottom: 12 }}
      action={<Button size="small" onClick={() => void teachers.reload()}>重新加载</Button>} />}
    {assigned && <Form.Item name="teacher_id" label={collaborative ? '首位制卡教师' : '分配给教师'}
      rules={[{ required: true, message: '请选择接收教师' }]}>
      <Select {...search} options={options.filter(option => !selected.includes(option.value))} />
    </Form.Item>}
    {collaborative && <Form.Item name="collaborator_ids" label="协作教师" preserve={false}
      rules={[{ type: 'array', required: true, min: 1, message: '请至少选择一位协作教师' }]}
      extra="所有人可在制卡中心共同编辑。全员确认完成后，任一人可推送给管理员。">
      <Select {...search} mode="multiple" allowClear options={options.filter(option => option.value !== teacherId)} />
    </Form.Item>}
  </>
}
