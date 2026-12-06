import { Alert, Card, Space, Tag, Typography } from 'antd'
import {
  ArrowRightOutlined,
  EditOutlined,
  FileTextOutlined,
  FolderOpenOutlined,
  ScanOutlined,
  SendOutlined,
  TeamOutlined,
} from '@ant-design/icons'
import type { Template } from './api'
import { Button } from './Button'
import type { TemplateLibraryActions } from './TemplateLibrary'
import { TemplateVersionList, type TemplateVersionView } from './TemplateVersionList'
import { templateVersionRows, versionTitle } from './templateWorkflow'

const { Title, Paragraph, Text } = Typography

type Props = {
  groupName?: string
  statistics?: boolean
  frozen?: boolean
  disabled?: boolean
  canStartPaper: boolean
  canStartCompatible: boolean
  calibrationPending: boolean
  versions: Template[]
  officialId?: string
  view: TemplateVersionView
  onViewChange: (view: TemplateVersionView) => void
  onSelect: (version: Template) => void
  onCreateNative: () => void
  onCreatePaper: () => void
  onCreateCompatible: () => void
  library: TemplateLibraryActions
}

export function TemplateCreateHub({
  groupName,
  statistics = false,
  frozen = false,
  disabled = false,
  canStartPaper,
  canStartCompatible,
  calibrationPending,
  versions,
  officialId,
  view,
  onViewChange,
  onSelect,
  onCreateNative,
  onCreatePaper,
  onCreateCompatible,
  library,
}: Props) {
  const { recentDraftId } = templateVersionRows(versions, officialId, 'all', '')
  const recentDraft = recentDraftId ? versions.find(v => v.id === recentDraftId) : undefined
  const reuseDisabled = disabled || frozen || library.disabled || library.groupLocked
  const primaryCards = [
    {
      key: 'paper',
      icon: <FileTextOutlined />,
      badge: '推荐',
      badgeColor: 'blue',
      title: statistics ? '用原卷 AI 生成统计题卡' : '用原卷 AI 生成题卡',
      description: statistics
        ? '将问卷或原卷文件连同提示词发给外部 AI，自动提取选择题并生成可打印、可扫描的统计题卡草稿。'
        : '将原卷 PDF、Word 或图片连同提示词发给外部 AI，按整道大题提取结构与作答区、横向排满选择题，并可顺带录入客观题标准答案。',
      actionLabel: '开始原卷制卡',
      primary: true,
      disabled: disabled || frozen || !canStartPaper || calibrationPending,
      onClick: onCreatePaper,
    },
    {
      key: 'native',
      icon: <EditOutlined />,
      badge: '精细编辑',
      badgeColor: 'default',
      title: '手动系统制卡',
      description: statistics
        ? '从空白标准统计卡开始，自由设置 A4/A3 纸型、准考证号开关与批量选择题，自动排版并实时预览打印稿。'
        : '从空白标准答题卡开始，自由配置 A4/A3 纸型、单双面分栏、批量排布选择题、添加主观大题与版面文字，适合精细定制。',
      actionLabel: '新建空白题卡',
      primary: false,
      disabled: disabled || frozen,
      onClick: onCreateNative,
    },
    {
      key: 'compatible',
      icon: <ScanOutlined />,
      badge: '第三方题卡',
      badgeColor: 'default',
      title: '已有题卡兼容制版',
      description: '导入已印制好的外部答题卡（空白原稿或已填样张），通过 AI 或手动完成纸角校正、考号与题区标定，逐面试扫通过后即可正式扫描。',
      actionLabel: '导入已有题卡',
      primary: false,
      disabled: disabled || frozen || !canStartCompatible,
      onClick: onCreateCompatible,
    },
  ]

  const reuseCards = [
    {
      key: 'lib-use',
      icon: <FolderOpenOutlined />,
      title: '从题卡库创建',
      description: '复用学校题卡库中已沉淀的标准版式快照，生成独立草稿后再按本次考试调整。',
      actionLabel: '选择库内题卡',
      disabled: reuseDisabled,
      onClick: library.openUse,
    },
    ...(library.canTeacher ? [{
      key: 'lib-teacher',
      icon: <TeamOutlined />,
      title: '导入教师题卡或链接',
      description: '直接导入教师已制作并分享的题卡模板或分享链接，保留题目与版式结构。',
      actionLabel: '导入教师题卡',
      disabled: reuseDisabled,
      onClick: library.openTeacher,
    }] : []),
    ...(library.canAssign ? [{
      key: 'lib-assign',
      icon: <SendOutlined />,
      title: '创建任务题卡',
      description: '为教师下发协作制卡任务，由教师在工作台完成设计后回传使用。',
      actionLabel: '下发制卡任务',
      disabled: reuseDisabled,
      onClick: library.openAssign,
    }] : []),
  ]

  return (
    <div className="template-hub">
      <div className="template-hub-header">
        <div>
          <Title level={4} style={{ margin: 0 }}>
            {groupName ? `${groupName} · 制版工作台` : '制版工作台'}
          </Title>
          <Text type="secondary">
            选择一种方式开始制作新题卡，或在下方继续编辑已有草稿与查看已发布版式。
          </Text>
        </div>
        {!frozen && recentDraft && (
          <Button
            type="primary"
            icon={<ArrowRightOutlined />}
            iconPosition="end"
            disabled={disabled}
            onClick={() => onSelect(recentDraft)}
          >
            继续编辑：{versionTitle(recentDraft)}
          </Button>
        )}
      </div>

      {frozen && (
        <Alert type="info" showIcon message="本题卡成绩已发布，当前为只读状态，可查看下方现有版式。" />
      )}

      {!frozen && (
        <section className="template-hub-section" aria-label="新建版式">
          <div className="template-hub-section-head">
            <Text strong>新建版式</Text>
            <Text type="secondary">按原卷、空白底版或第三方样张创建新草稿</Text>
          </div>
          <div className="template-create-grid">
            {primaryCards.map(item => (
              <Card key={item.key} className={`template-create-card${item.primary ? ' is-featured' : ''}`} size="small">
                <div className="template-create-card-body">
                  <div className="template-create-card-top">
                    <span className="template-create-card-icon">{item.icon}</span>
                    <Tag color={item.badgeColor} style={{ marginInlineEnd: 0 }}>{item.badge}</Tag>
                  </div>
                  <Title level={5} className="template-create-card-title">{item.title}</Title>
                  <Paragraph type="secondary" className="template-create-card-desc">
                    {item.description}
                  </Paragraph>
                  <div className="template-create-card-footer">
                    <Button
                      type={item.primary ? 'primary' : 'default'}
                      disabled={item.disabled}
                      onClick={item.onClick}
                    >
                      {item.actionLabel}
                    </Button>
                  </div>
                </div>
              </Card>
            ))}
          </div>

          {reuseCards.length > 0 && (
            <div className="template-reuse-grid">
              {reuseCards.map(item => (
                <div key={item.key} className="template-reuse-card">
                  <div className="template-reuse-card-main">
                    <span className="template-reuse-card-icon">{item.icon}</span>
                    <div className="template-reuse-card-text">
                      <Text strong>{item.title}</Text>
                      <Text type="secondary" className="template-reuse-card-desc">{item.description}</Text>
                    </div>
                  </div>
                  <Button size="small" disabled={item.disabled} onClick={item.onClick}>
                    {item.actionLabel}
                  </Button>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      <Card
        size="small"
        title={<Space size={8}><span>已有版式</span><Tag style={{ marginInlineEnd: 0 }}>{versions.length}</Tag></Space>}
      >
        <TemplateVersionList
          versions={versions}
          officialId={officialId}
          disabled={disabled}
          readOnly={frozen}
          view={view}
          onViewChange={onViewChange}
          onSelect={onSelect}
        />
      </Card>
    </div>
  )
}
