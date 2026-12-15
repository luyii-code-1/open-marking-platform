import { useEffect, useState } from 'react'
import { Alert, App, Form, Input, Modal, Select, Space, Tag, Typography } from 'antd'
import { MultiTagPicker, TagPicker, type TagOption } from './TagPicker'
import { classTagColor } from './SchoolTags'
import { isTemplateAdopted, type TeacherTemplateRow } from './teacherTemplate'
import { ApiError, send } from './api'

const { Text } = Typography

type MetaFormValues = {
  name?: string
  subject_name?: string
  grade_name?: string
  target_project_id?: string
  tags?: string[]
  description?: string
}

export function TeacherTemplateMetaModal({
  row,
  onClose,
  onSaved,
  onConflict,
  subjectOptions,
  gradeOptions,
  examOptions,
  customTagOptions,
  tagColors,
}: {
  row: TeacherTemplateRow | null
  onClose: () => void
  onSaved: (updated: TeacherTemplateRow) => void
  onConflict?: () => void
  subjectOptions: TagOption[]
  gradeOptions: TagOption[]
  examOptions: { label: string; value: string }[]
  customTagOptions: TagOption[]
  tagColors: Record<string, string>
}) {
  const [form] = Form.useForm<MetaFormValues>()
  const [saving, setSaving] = useState(false)
  const { message } = App.useApp()

  useEffect(() => {
    if (!row) {
      form.resetFields()
      return
    }
    form.setFieldsValue({
      name: row.name || '',
      subject_name: row.subject_name || undefined,
      grade_name: row.grade_name || undefined,
      target_project_id: row.target_project_id || undefined,
      tags: Array.isArray(row.tags) ? [...row.tags] : [],
      description: row.description || '',
    })
  }, [row, form])

  async function handleSave() {
    if (!row || saving) return
    let values: MetaFormValues
    try {
      values = await form.validateFields()
    } catch {
      return
    }
    setSaving(true)
    try {
      const updated = await send<TeacherTemplateRow>(
        `/teacher-templates/${row.id}/meta`,
        {
          expected_version: row.version,
          name: (values.name || '').trim(),
          subject_name: (values.subject_name || '').trim(),
          grade_name: (values.grade_name || '').trim(),
          target_project_id: values.target_project_id || null,
          tags: Array.isArray(values.tags) ? values.tags.map(t => String(t).trim()).filter(Boolean) : [],
          description: (values.description || '').trim(),
        },
        'PUT',
      )
      onSaved(updated)
      onClose()
      message.success('题卡属性与标签已更新')
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        onConflict?.()
      }
      message.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const adopted = row ? isTemplateAdopted(row) : false

  return (
    <Modal
      title={row ? `编辑题卡属性与标签 · ${row.name}` : '编辑题卡属性与标签'}
      open={!!row}
      width={600}
      onCancel={() => !saving && onClose()}
      onOk={() => void handleSave()}
      confirmLoading={saving}
      okText="保存属性"
    >
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <Alert
          type="info"
          showIcon
          message="修改题卡标题、学科、年级、自定义标签、预关联考试与说明，不会改变当前审核与采用状态。"
        />
        <Form form={form} layout="vertical" disabled={saving}>
          <Form.Item
            name="name"
            label="题卡标题"
            rules={[{ required: true, whitespace: true, message: '请填写题卡标题' }]}
          >
            <Input maxLength={100} placeholder="请填写100字以内题卡标题" />
          </Form.Item>
          <Form.Item
            name="target_project_id"
            label="预关联考试（选填）"
            extra={
              adopted && row?.adopted_project_name ? (
                <Space size={6} style={{ marginTop: 4 }}>
                  <Text type="secondary">当前已采用绑定到：</Text>
                  <Tag color="blue" style={{ marginInlineEnd: 0 }}>{row.adopted_project_name}</Tag>
                </Space>
              ) : undefined
            }
          >
            <Select
              allowClear
              showSearch
              optionFilterProp="label"
              placeholder="选择该题卡对应的考试项目"
              options={examOptions}
            />
          </Form.Item>
          <Form.Item name="subject_name" label="学科">
            <TagPicker
              allowCustom
              allowClear
              maxLength={40}
              options={subjectOptions}
              customPlaceholder="点击学科标签快速填充，或输入自定义学科"
            />
          </Form.Item>
          <Form.Item name="grade_name" label="年级">
            <TagPicker
              allowCustom
              allowClear
              maxLength={40}
              options={gradeOptions}
              customPlaceholder="点击年级标签快速填充，或输入自定义年级"
            />
          </Form.Item>
          <Form.Item name="tags" label="自定义标签">
            <MultiTagPicker
              allowCustom
              maxLength={24}
              options={customTagOptions.map(o => ({
                ...o,
                color: o.color || classTagColor(String(o.value), tagColors),
              }))}
              customPlaceholder="输入标签（如 周测、限时训练、联考）后回车添加"
            />
          </Form.Item>
          <Form.Item name="description" label="制作说明">
            <Input.TextArea rows={3} maxLength={2000} placeholder="可备注试卷结构、适用范围或审核说明" />
          </Form.Item>
        </Form>
      </Space>
    </Modal>
  )
}
