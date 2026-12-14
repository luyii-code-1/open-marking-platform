import { useMemo } from 'react'
import { Card, Empty, Spin } from 'antd'
import { AnswerKeyPanel } from './AnswerKeyPanel'
import { Button } from './Button'
import { ErrorNotice } from './EntityTable'
import { announceChanges, useResource, type Row, type Template } from './api'

type ScoringTemplate = Template & { scoring_revision?: number }

export function AnswerSettingsPage({
  group,
  systemAdmin = false,
  onNavigate,
}: {
  group: Row
  systemAdmin?: boolean
  onNavigate: (section: string) => void
}) {
  const versionsPath = `/templates/versions?group_id=${encodeURIComponent(group.id)}`
  const templates = useResource<ScoringTemplate[]>(versionsPath, [])
  const workflow = useResource<Row>(`/groups/${encodeURIComponent(group.id)}/workflow`, {} as Row)

  const publishedTemplate = useMemo(
    () => templates.data.find(t => t.id === group.template_id && t.status === 'published'),
    [templates.data, group.template_id],
  )
  const draftTemplate = useMemo(
    () => templates.data.find(t => t.status === 'draft'),
    [templates.data],
  )
  const target = publishedTemplate || draftTemplate

  if (templates.loading && !templates.loaded) {
    return (
      <Card>
        <Spin />
      </Card>
    )
  }

  if (templates.error) {
    return (
      <ErrorNotice
        error={templates.error}
        retry={() => {
          void templates.reload()
          void workflow.reload()
        }}
      />
    )
  }

  if (!target) {
    return (
      <Card>
        <Empty description="尚未创建题卡版式，请先前往制版工作台设计题卡">
          <Button type="primary" onClick={() => onNavigate('template')}>
            前往制版工作台
          </Button>
        </Empty>
      </Card>
    )
  }

  return (
    <AnswerKeyPanel
      mode="server"
      template={target}
      frozen={!!group.frozen}
      canEdit={systemAdmin}
      scanReceived={workflow.data?.scan?.received ?? 0}
      onOpenScans={group.template_id ? () => onNavigate('scans') : undefined}
      onOpenTemplate={() => onNavigate('template')}
      onSaved={async () => {
        announceChanges(['templates', 'groups', 'analysis', 'workflow'])
        await Promise.all([templates.reload(), workflow.reload()])
      }}
    />
  )
}
