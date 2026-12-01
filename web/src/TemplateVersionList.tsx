import { Table, Tag, Typography, type TableColumnsType } from 'antd'
import type { Template } from './api'
import { Button } from './Button'
import { versionStatusMeta } from './templateWorkflow'

type Props = {
  versions: Template[]
  officialId?: string
  onSelect: (version: Template) => void
  disabled?: boolean
}

export function TemplateVersionList({ versions, officialId, onSelect, disabled }: Props) {
  const title = (template: Template) => template.name?.trim() || '未命名题卡'
  const columns: TableColumnsType<Template> = [
    {
      title: '版式名称',
      key: 'name',
      render: (_value, template) => <Typography.Text strong>{title(template)}</Typography.Text>,
    },
    {
      title: '状态',
      key: 'status',
      width: 128,
      render: (_value, template) => {
        const status = versionStatusMeta(template, officialId)
        return <Tag color={status.color}>{status.label}</Tag>
      },
    },
    {
      title: '制版方式',
      key: 'method',
      width: 118,
      render: (_value, template) => template.external_sheet ? '兼容版式' : '系统制卡',
    },
    {
      title: '纸张',
      key: 'paper',
      width: 116,
      render: (_value, template) => <span>{template.paper} · {template.sides === 2 ? '双面' : '单面'}</span>,
    },
    {
      title: '题数',
      key: 'questions',
      width: 72,
      align: 'right',
      render: (_value, template) => template.questions.length,
    },
    {
      title: '操作',
      key: 'actions',
      width: 76,
      align: 'right',
      render: (_value, template) => {
        const label = versionStatusMeta(template, officialId).readOnly ? '查看' : '编辑'
        return <Button type="link" size="small" disabled={disabled} aria-label={label + title(template)}
          onClick={() => onSelect(template)}>{label}</Button>
      },
    },
  ]
  const official = versions.find(template => template.id === officialId && template.status === 'published')
  const ordered = official ? [official, ...versions.filter(template => template !== official)] : versions
  return <Table<Template>
    rowKey="id"
    size="middle"
    dataSource={ordered}
    columns={columns}
    locale={{ emptyText: '暂无版式' }}
    pagination={{ defaultPageSize: 15, showSizeChanger: false, hideOnSinglePage: true }}
    scroll={{ x: 630 }}
  />
}
