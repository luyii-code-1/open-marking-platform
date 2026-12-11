import { useState } from 'react'
import { Space, Tabs } from 'antd'
import { CardWorkflow } from './CardWorkflow'
import { ErrorNotice } from './ErrorNotice'
import { ObjectiveReview } from './ObjectiveReview'
import { ReviewRecords } from './ReviewRecords'
import { ScoringChanges } from './ScoringChanges'
import { EMPTY_REVIEW_RECORD_FILTERS, type PoolRouteState } from './reviewRecordsModel'
import { useResource, type Row, type Template } from './api'

function AnswerKey({ groupId }: { groupId: string }) {
  const resource = useResource<Template | null>(`/groups/${groupId}/scoring-template`, null)
  return <>
    <ErrorNotice error={resource.error} retry={resource.reload} />
    {resource.data && <ScoringChanges template={resource.data} onSaved={async () => { await resource.reload() }} />}
  </>
}

export function CardScoreManagement({ groupId }: { groupId: string }) {
  const workflow = useResource<Row | null>(`/groups/${groupId}/workflow`, null)
  const [routeState, setRouteState] = useState<PoolRouteState>({ view: 'records', filters: EMPTY_REVIEW_RECORD_FILTERS, page: 1, limit: 50, taskId: '' })
  const templateId = workflow.data?.template_id as string | undefined
  const published = !!workflow.data?.published
  return <Space direction="vertical" size={12} style={{ width: '100%' }}>
    <CardWorkflow groupId={groupId} scoreOnly onSaved={workflow.reload} />
    {templateId && <Tabs destroyOnHidden items={[
      { key: 'records', label: '主观题评分', children: <ReviewRecords templateId={templateId}
        frozen={published} systemAdmin routeState={routeState}
        onRouteChange={next => setRouteState(current => ({ ...current, ...next }))} onApplied={async () => { await workflow.reload() }} /> },
      { key: 'objective', label: '客观题评分', children: <ObjectiveReview fixedGroupId={groupId} /> },
      { key: 'answers', label: '答案与评分规则', children: <AnswerKey groupId={groupId} /> },
    ]} />}
  </Space>
}
