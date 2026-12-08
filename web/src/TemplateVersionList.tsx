import { Empty, Input, Segmented, Space, Table, Tag, Typography, type TableColumnsType } from 'antd'
import { SearchOutlined } from '@ant-design/icons'
import type { Template } from './api'
import { Button } from './Button'
import { ListActionButton } from './ListActions'
import { rowNavigation } from './rowNavigation'
import { templateVersionRows, versionStatusMeta, versionTitle, type VersionListStatus } from './templateWorkflow'

export type TemplateVersionView = { keyword: string; status: VersionListStatus; page: number }

type Props = {
  versions: Template[]
  officialId?: string
  onSelect: (version: Template) => void
  disabled?: boolean
  readOnly?: boolean
  view: TemplateVersionView
  onViewChange: (view: TemplateVersionView) => void
}

const PAGE_SIZE = 15

export function TemplateVersionList({ versions, officialId, onSelect, disabled, readOnly, view, onViewChange }: Props) {
  const {keyword, status, page} = view
  const { rows, recentDraftId } = templateVersionRows(versions, officialId, status, keyword)
  const filtered = !!keyword.trim() || status !== 'all'
  const showStatus = status !== 'all' || new Set(versions.map(version => versionStatusMeta(version).kind)).size > 1
  const action = (template: Template) => {
    if (readOnly || versionStatusMeta(template, officialId).readOnly) return '查看'
    return recentDraftId === template.id ? '继续编辑' : '编辑'
  }

  const columns: TableColumnsType<Template> = [
    {
      title: '版式名称',
      key: 'name',
      render: (_value, template) => <Space direction="vertical" size={0}>
        <Typography.Text strong>{versionTitle(template)}</Typography.Text>
        {!!template.subtitle?.trim() && <Typography.Text type="secondary">{template.subtitle.trim()}</Typography.Text>}
      </Space>,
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
      className: 'row-actions',
      width: 108,
      align: 'right',
      render: (_value, template) => {
        const label = action(template)
        return <ListActionButton type={label === '继续编辑' ? 'primary' : 'default'} disabled={disabled}
          aria-label={label + versionTitle(template)}
          onClick={() => onSelect(template)}>{label}</ListActionButton>
      },
    },
  ]
  return <Space direction="vertical" size={12} style={{ width: '100%' }}>
    {(versions.length > 1 || filtered) && <div className="entity-toolbar">
      <Input className="entity-search" aria-label="搜索版式名称或副标题" placeholder="搜索版式" prefix={<SearchOutlined />} allowClear
        value={keyword} onChange={event => onViewChange({...view, keyword: event.target.value, page: 1})} />
      {showStatus && <Segmented<VersionListStatus> aria-label="筛选版式状态" value={status}
        onChange={status => onViewChange({...view, status, page: 1})} options={[
          { value: 'all', label: '全部' }, { value: 'draft', label: '草稿' },
          { value: 'published', label: '已发布' }, { value: 'superseded', label: '历史版本' },
        ]} />}
    </div>}
    <Table<Template>
      rowKey="id"
      size="middle"
      dataSource={rows}
      columns={columns}
      onRow={template => disabled ? {} : rowNavigation(() => onSelect(template), versionTitle(template))}
      locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={filtered ? '没有匹配的版式' : '暂无版式'}>
        {filtered && <Button onClick={() => onViewChange({ keyword: '', status: 'all', page: 1 })}>清除筛选</Button>}
      </Empty> }}
      pagination={{ current: Math.min(page, Math.max(1, Math.ceil(rows.length / PAGE_SIZE))),
        pageSize: PAGE_SIZE, onChange: page => onViewChange({...view, page}), showSizeChanger: false, hideOnSinglePage: true }}
      scroll={{ x: 650 }}
    />
  </Space>
}
