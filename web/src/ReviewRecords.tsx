import { useEffect, useMemo, useState } from 'react'
import { ArrowLeftOutlined, ArrowRightOutlined, HistoryOutlined, LinkOutlined } from '@ant-design/icons'
import { Alert, App, Card, Descriptions, Drawer, Input, InputNumber, Modal, Radio, Select, Space, Tag, Typography } from 'antd'
import { Button } from './Button'
import { Table } from './DataTable'
import { ErrorNotice } from './EntityTable'
import { LazySheetTrigger } from './LazySheetModal'
import { ListActionButton, ListActionGroup, ListMoreMenu } from './ListActions'
import { ApiError, announceChanges, send, useResource } from './api'
import {
  EMPTY_REVIEW_RECORD_FILTERS,
  MAX_REVIEW_RECORDS_BATCH,
  ReviewRound,
  ReviewRecordPreviewItem,
  auditTaskPath,
  buildReviewRecordsQuery,
  clampReviewRecordsLimit,
  formatRecordResult,
  formatRecordScore,
  formatRecordTimestamp,
  historyActionMeta,
  recordStatusMeta,
  roundLabel,
  validateRecordTargetScore,
  type PoolRouteState,
  type ReviewRecordApplyResponse,
  type ReviewRecordHistoryItem,
  type ReviewRecordItem,
  type ReviewRecordOperationAction,
  type ReviewRecordOperationItemInput,
  type ReviewRecordPreviewResponse,
  type ReviewRecordsFilters,
  type ReviewRecordsResponse,
  type ReviewResetAction,
} from './reviewRecordsModel'

const EMPTY_RESPONSE: ReviewRecordsResponse = {
  items: [],
  total: 0,
  frozen: false,
  questions: [],
  reviewers: [],
}

type OperationDraft = {
  action: 'regrade' | 'change' | 'restore' | 'force' | 'reset'
  rows: ReviewRecordItem[]
  excludedCount: number
  historyItem?: ReviewRecordHistoryItem
  taskIdFallback?: string
  clearSelectionOnSuccess: boolean
}

function opTitle(action: OperationDraft['action'], count: number): string {
  if (action === 'regrade') return count > 1 ? `批量回评（${count} 条）` : '回评此任务'
  if (action === 'change') return count > 1 ? `批量改分（${count} 条）` : '修改评分'
  if (action === 'force') return '核定采用分'
  if (action === 'reset') return '批量重置阅卷'
  return '恢复指定历史分'
}

export function ReviewRecords({
  templateId,
  frozen,
  systemAdmin,
  routeState,
  onRouteChange,
  onOpenResults,
  onApplied,
}: {
  templateId: string
  frozen: boolean
  systemAdmin: boolean
  routeState: PoolRouteState
  onRouteChange: (next: Partial<PoolRouteState> & { view: 'allocation' | 'records' }) => void
  onOpenResults?: () => void
  onApplied?: () => Promise<void> | void
}) {
  const { message } = App.useApp()
  const [searchInput, setSearchInput] = useState(routeState.filters.q)
  const [selectedKeys, setSelectedKeys] = useState<string[]>([])
  const [selectedMap, setSelectedMap] = useState<Record<string, ReviewRecordItem>>({})
  const [cachedTasks, setCachedTasks] = useState<Record<string, ReviewRecordItem>>({})

  const [operation, setOperation] = useState<OperationDraft | null>(null)
  const [resetScope, setResetScope] = useState<ReviewResetAction>()
  const [reason, setReason] = useState('')
  const [targetScores, setTargetScores] = useState<Record<string, number | null>>({})
  const [preview, setPreview] = useState<ReviewRecordPreviewResponse | null>(null)
  const [previewPayload, setPreviewPayload] = useState<{
    action: ReviewRecordOperationAction
    reason: string
    items: ReviewRecordOperationItemInput[]
  } | null>(null)
  const [opError, setOpError] = useState('')
  const [opConflict, setOpConflict] = useState(false)
  const [previewing, setPreviewing] = useState(false)
  const [applying, setApplying] = useState(false)

  useEffect(() => {
    setSearchInput(routeState.filters.q)
  }, [routeState.filters.q])

  useEffect(() => {
    setSelectedKeys([])
    setSelectedMap({})
    setOperation(null)
    setPreview(null)
    setPreviewPayload(null)
    setOpError('')
    setOpConflict(false)
  }, [templateId])

  const query = buildReviewRecordsQuery(routeState.filters, routeState.page, routeState.limit)
  const recordsPath = systemAdmin
    ? `/templates/${encodeURIComponent(templateId)}/review-records?${query}`
    : null
  const records = useResource<ReviewRecordsResponse>(recordsPath, EMPTY_RESPONSE)

  useEffect(() => {
    if (!records.data.items.length) return
    setCachedTasks(prev => {
      const next = { ...prev }
      for (const item of records.data.items) next[item.id] = item
      return next
    })
    setSelectedMap(prev => {
      let changed = false
      const next = { ...prev }
      for (const item of records.data.items) {
        if (next[item.id]) {
          next[item.id] = item
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [records.data.items])

  const historyTaskId = systemAdmin ? routeState.taskId : ''
  const historyPath =
    systemAdmin && historyTaskId
      ? `/templates/${encodeURIComponent(templateId)}/review-records/${encodeURIComponent(historyTaskId)}/history`
      : null
  const history = useResource<{ items: ReviewRecordHistoryItem[] }>(historyPath, { items: [] })
  const activeHistoryTask = historyTaskId
    ? records.data.items.find(item => item.id === historyTaskId) || selectedMap[historyTaskId] || cachedTasks[historyTaskId] || null
    : null

  const isFrozen = Boolean(frozen || records.data.frozen)
  const selectedRows = useMemo(
    () => selectedKeys.map(key => selectedMap[key] || cachedTasks[key]).filter(Boolean) as ReviewRecordItem[],
    [selectedKeys, selectedMap, cachedTasks],
  )
  const regradeEligible = useMemo(() => selectedRows.filter(row => row.can_regrade), [selectedRows])
  const editEligible = useMemo(() => selectedRows.filter(row => row.can_edit), [selectedRows])
  const batchOverLimit = selectedKeys.length > MAX_REVIEW_RECORDS_BATCH
  const opBusy = previewing || applying
  const resetting = operation?.action === 'reset'
  const forcing = operation?.action === 'force'
  const operationAction = operation?.action === 'reset' ? resetScope : operation?.action
  const forceTarget = forcing ? operation?.rows[0] : undefined
  const canResetRounds = operation?.rows.every(row => row.can_edit && !row.manual_final)
  const canResetSelection = selectedRows.length === selectedKeys.length && selectedRows.length > 0
    && selectedRows.every(row => row.can_manage_answer)

  function updateFilters(patch: Partial<ReviewRecordsFilters>) {
    onRouteChange({
      view: 'records',
      filters: { ...routeState.filters, ...patch },
      page: 1,
      limit: routeState.limit,
      taskId: routeState.taskId,
    })
  }

  function resetFilters() {
    setSearchInput('')
    onRouteChange({
      view: 'records',
      filters: EMPTY_REVIEW_RECORD_FILTERS,
      page: 1,
      limit: routeState.limit,
      taskId: routeState.taskId,
    })
  }

  function openHistory(row: ReviewRecordItem) {
    setCachedTasks(prev => ({ ...prev, [row.id]: row }))
    onRouteChange({
      view: 'records',
      filters: routeState.filters,
      page: routeState.page,
      limit: routeState.limit,
      taskId: row.id,
    })
  }

  function closeHistory() {
    onRouteChange({
      view: 'records',
      filters: routeState.filters,
      page: routeState.page,
      limit: routeState.limit,
      taskId: '',
    })
  }

  function openOperation(draft: OperationDraft) {
    if (['force', 'change', 'restore'].includes(draft.action) && draft.rows.some(row => row.scoring_mode === 'split')) {
      message.warning('分项给分池请通过分项评阅提交完整得分')
      return
    }
    setOperation(draft)
    setResetScope(undefined)
    setReason('')
    setPreview(null)
    setPreviewPayload(null)
    setOpError('')
    setOpConflict(false)
    if (draft.action === 'change' || draft.action === 'force') {
      const scores: Record<string, number | null> = {}
      for (const row of draft.rows) scores[row.id] = null
      setTargetScores(scores)
    } else {
      setTargetScores({})
    }
  }

  function cancelOperation() {
    if (!opBusy && window.confirm('确定取消本次评分操作？未提交的修改将被清除。')) closeOperation()
  }

  function closeOperation() {
    if (opBusy) return
    setOperation(null)
    setPreview(null)
    setPreviewPayload(null)
    setOpError('')
    setOpConflict(false)
  }

  function buildOperationItems(draft: OperationDraft, action: ReviewRecordOperationAction): { items: ReviewRecordOperationItemInput[]; error: string } {
    if (action === 'regrade' || action === 'reset_round' || action === 'reset_answer') {
      if (action === 'reset_round' && !canResetRounds) return { items: [], error: '请选有效评分，或改用整题重置' }
      return { items: draft.rows.map(row => ({ task_id: row.id })), error: '' }
    }
    if (draft.action === 'restore') {
      const taskId = draft.rows[0]?.id || draft.taskIdFallback || ''
      const historyId = draft.historyItem?.id || ''
      if (!taskId || !historyId) return { items: [], error: '缺少待恢复的历史版本信息' }
      return { items: [{ task_id: taskId, history_id: historyId }], error: '' }
    }
    const items: ReviewRecordOperationItemInput[] = []
    for (const row of draft.rows) {
      const score = targetScores[row.id]
      const err = validateRecordTargetScore(score, row.points, row.step)
      if (err) {
        return {
          items: [],
          error: `考号 ${row.candidate_number || row.id}（第 ${row.question_label} 题）：${err}`,
        }
      }
      items.push({ task_id: row.id, score: score as number, ...(action === 'force' ? { answer_slice_id: row.answer_slice_id ?? null } : {}) })
    }
    return { items, error: '' }
  }

  async function runPreview() {
    if (!operation || !operationAction || opBusy) return
    if (isFrozen) {
      setOpError('当前题卡成绩已发布，请先在「成绩」中发起复核后再执行变更。')
      return
    }
    const trimmedReason = reason.trim()
    if (operation.rows.length > MAX_REVIEW_RECORDS_BATCH) {
      setOpError(`单次最多处理 ${MAX_REVIEW_RECORDS_BATCH} 条记录`)
      return
    }
    const built = buildOperationItems(operation, operationAction)
    if (built.error) {
      setOpError(built.error)
      return
    }
    setPreviewing(true)
    setOpError('')
    setOpConflict(false)
    try {
      const payload = {
        action: operationAction,
        reason: trimmedReason,
        items: built.items,
      }
      const res = await send<ReviewRecordPreviewResponse>(
        `/templates/${encodeURIComponent(templateId)}/review-records/preview`,
        payload,
      )
      setPreview(res)
      setPreviewPayload(payload)
    } catch (err) {
      const conflict = err instanceof ApiError && err.status === 409
      setOpConflict(conflict)
      setOpError(err instanceof Error ? err.message : '预览变更失败')
    } finally {
      setPreviewing(false)
    }
  }

  async function applyOperation() {
    if (!operation || !preview || !previewPayload || opBusy) return
    setApplying(true)
    setOpError('')
    setOpConflict(false)
    try {
      const res = await send<ReviewRecordApplyResponse>(
        `/templates/${encodeURIComponent(templateId)}/review-records/apply`,
        {
          ...previewPayload,
          operation_id: preview.operation_id,
          preview_token: preview.preview_token,
        },
      )
      if (forcing) message.success('采用分已核定')
      else if (resetting) message.success(`已重置 ${res.affected} 份作答的评分`)
      else {
        const label = operation.action === 'regrade' ? '回评下发' : operation.action === 'change' ? '批量改分' : '历史分恢复'
        message.success(`${label}已完成，共影响 ${res.affected} 条记录`)
      }
      const shouldClearSelection = operation.clearSelectionOnSuccess
      setOperation(null)
      setPreview(null)
      setPreviewPayload(null)
      setOpError('')
      if (shouldClearSelection) {
        setSelectedKeys([])
        setSelectedMap({})
      }
      announceChanges(['templates', 'review-allocation-progress', 'tasks', 'groups', 'results', 'analysis'])
      await Promise.all([
        records.reload(),
        historyTaskId ? history.reload() : Promise.resolve(),
        Promise.resolve(onApplied?.()),
      ])
    } catch (err) {
      const conflict = err instanceof ApiError && err.status === 409
      setOpConflict(conflict)
      setOpError(err instanceof Error ? err.message : '执行变更失败')
    } finally {
      setApplying(false)
    }
  }

  async function handleConflictRefresh() {
    if (opBusy) return
    if (forcing || resetting) closeOperation()
    setPreview(null)
    setPreviewPayload(null)
    setOpError('')
    setOpConflict(false)
    await Promise.all([
      records.reload(),
      historyTaskId ? history.reload() : Promise.resolve(),
      Promise.resolve(onApplied?.()),
    ])
  }

  const hasFilters = Boolean(
    routeState.filters.question_id ||
      routeState.filters.reviewer_id ||
      routeState.filters.round ||
      routeState.filters.q.trim(),
  )

  if (!systemAdmin) return null

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card
        size="small"
        title={
          <Space wrap size={8}>
            <Button
              size="small"
              icon={<ArrowLeftOutlined />}
              onClick={() => onRouteChange({ view: 'allocation' })}
            >
              返回阅卷池
            </Button>
            <span>阅卷记录</span>
          </Space>
        }
        extra={
          <ListActionGroup>
            <Button size="small" loading={records.loading} onClick={() => void records.reload()}>
              刷新记录
            </Button>
          </ListActionGroup>
        }
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <ErrorNotice error={records.error} retry={records.reload} />

          {isFrozen && (
            <Alert
              type="info"
              showIcon
              message="当前题卡成绩已发布，阅卷记录仅支持查询与查看历次版本。"
              description="如需发起回评、修改分数或恢复历史分，请先在「成绩」中发起成绩复核后再操作。"
              action={
                onOpenResults && (
                  <ListActionButton onClick={onOpenResults}>前往成绩复核</ListActionButton>
                )
              }
            />
          )}

          <Space wrap size={[8, 8]} style={{ width: '100%' }}>
            <Select
              allowClear
              aria-label="按主观题筛选"
              placeholder="全部主观题"
              style={{ minWidth: 160 }}
              value={routeState.filters.question_id || undefined}
              options={records.data.questions.map(q => ({ value: q.id, label: q.label }))}
              onChange={value => updateFilters({ question_id: value || '' })}
            />
            <Select
              allowClear
              showSearch
              optionFilterProp="label"
              aria-label="按评阅教师筛选"
              placeholder="全部评阅教师"
              style={{ minWidth: 180 }}
              value={routeState.filters.reviewer_id || undefined}
              options={records.data.reviewers.map(r => ({ value: r.id, label: r.label }))}
              onChange={value => updateFilters({ reviewer_id: value || '' })}
            />
            <Select
              allowClear
              aria-label="按评阅轮次筛选"
              placeholder="全部轮次"
              style={{ minWidth: 130 }}
              value={routeState.filters.round || undefined}
              options={[
                { value: '1', label: '初评（一评）' },
                { value: '2', label: '二评' },
                { value: '3', label: '仲裁' },
              ]}
              onChange={value => updateFilters({ round: value || '' })}
            />
            <Input.Search
              aria-label="搜索考号或任务编号"
              placeholder="考号或任务编号"
              allowClear
              style={{ width: 230 }}
              value={searchInput}
              onChange={event => {
                const next = event.target.value
                setSearchInput(next)
                if (!next && routeState.filters.q) updateFilters({ q: '' })
              }}
              onSearch={value => updateFilters({ q: value.trim() })}
            />
            {hasFilters && <Button onClick={resetFilters}>清除筛选</Button>}
          </Space>

          <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
            <Space wrap size={8}>
              <Typography.Text type="secondary">
                已选 {selectedKeys.length} 条
                {selectedKeys.length > 0 && `（可回评 ${regradeEligible.length} 条，可改分 ${editEligible.length} 条）`}
              </Typography.Text>
              {selectedKeys.length > 0 && (
                <Button
                  size="small"
                  type="link"
                  onClick={() => {
                    setSelectedKeys([])
                    setSelectedMap({})
                  }}
                >
                  清空选择
                </Button>
              )}
              {batchOverLimit && (
                <Tag color="red">{`单次批量操作最多 ${MAX_REVIEW_RECORDS_BATCH} 条`}</Tag>
              )}
            </Space>
            <Space wrap size={8}>
              <Button
                disabled={isFrozen || batchOverLimit || !canResetSelection}
                onClick={() => openOperation({ action: 'reset', rows: selectedRows, excludedCount: 0, clearSelectionOnSuccess: true })}
              >
                批量重置
              </Button>
              <Button
                disabled={isFrozen || batchOverLimit || !regradeEligible.length}
                onClick={() =>
                  openOperation({
                    action: 'regrade',
                    rows: regradeEligible,
                    excludedCount: selectedRows.length - regradeEligible.length,
                    clearSelectionOnSuccess: true,
                  })
                }
              >
                批量回评{regradeEligible.length ? `（${regradeEligible.length}）` : ''}
              </Button>
              <Button
                type="primary"
                disabled={isFrozen || batchOverLimit || !editEligible.length}
                onClick={() =>
                  openOperation({
                    action: 'change',
                    rows: editEligible,
                    excludedCount: selectedRows.length - editEligible.length,
                    clearSelectionOnSuccess: true,
                  })
                }
              >
                批量修改{editEligible.length ? `（${editEligible.length}）` : ''}
              </Button>
            </Space>
          </Space>

          <Table<ReviewRecordItem>
            rowKey="id"
            query=""
            loading={records.loading}
            dataSource={records.data.items}
            totalRows={records.data.total}
            exportable={{ filename: '阅卷记录' }}
            rowSelection={{
              preserveSelectedRowKeys: true,
              selectedRowKeys: selectedKeys,
              onChange: (keys, rows) => {
                const stringKeys = keys.map(String)
                setSelectedKeys(stringKeys)
                setSelectedMap(prev => {
                  const next: Record<string, ReviewRecordItem> = {}
                  const currentById = new Map(records.data.items.map(item => [item.id, item]))
                  const rowById = new Map(rows.map(item => [item.id, item]))
                  for (const key of stringKeys) {
                    const resolved = currentById.get(key) || rowById.get(key) || prev[key] || cachedTasks[key]
                    if (resolved) next[key] = resolved
                  }
                  return next
                })
              },
            }}
            pagination={{
              current: routeState.page,
              pageSize: routeState.limit,
              total: records.data.total,
              showSizeChanger: true,
              pageSizeOptions: [20, 50, 100],
              onChange: (nextPage, nextSize) => {
                const clamped = clampReviewRecordsLimit(nextSize)
                const pageChanged = clamped !== routeState.limit ? 1 : nextPage
                onRouteChange({
                  view: 'records',
                  filters: routeState.filters,
                  page: pageChanged,
                  limit: clamped,
                  taskId: routeState.taskId,
                })
              },
            }}
            columns={[
              {
                title: '考号',
                dataIndex: 'candidate_number',
                render: (value: string) => value || '—',
              },
              {
                title: '题目',
                dataIndex: 'question_label',
                render: (value: string, row) => (
                  <Space size={4}>
                    <span>{value ? `第 ${value} 题` : row.question_id}</span>
                    <Typography.Text type="secondary">（满分 {row.points}）</Typography.Text>
                  </Space>
                ),
              },
              {
                title: '轮次',
                dataIndex: 'round',
                render: (value: ReviewRecordItem['round']) => {
                  const meta = roundLabel(value)
                  return <Tag color={meta.color}>{meta.label}</Tag>
                },
              },
              {
                title: '评阅人',
                dataIndex: 'reviewer_name',
                render: (value: string, row) => value || row.reviewer_id || '—',
              },
              {
                title: '评阅给分',
                dataIndex: 'score',
                render: (value: number | null) => formatRecordScore(value),
              },
              {
                title: '采用分',
                dataIndex: 'final_score',
                render: (value: number | null, row) => (
                  <Space size={4}>
                    <span>{formatRecordResult(value, row.pending_round)}</span>
                    {row.manual_final && <Tag color="blue">已核定</Tag>}
                  </Space>
                ),
              },
              {
                title: '评阅状态',
                dataIndex: 'status',
                render: (value: string, row) => {
                  const meta = recordStatusMeta(value)
                  return (
                    <Space size={4}>
                      <Tag color={meta.color}>{meta.label}</Tag>
                      {row.queued && <Tag color="gold">待重阅</Tag>}
                      {row.score_revision > 0 && <Tag>v{row.score_revision}</Tag>}
                    </Space>
                  )
                },
              },
              {
                title: '任务编号',
                dataIndex: 'id',
                ellipsis: true,
                render: (value: string) => (
                  <Typography.Text code copyable={{ text: value }} title={value}>
                    {value.length > 12 ? `${value.slice(0, 8)}…` : value}
                  </Typography.Text>
                ),
              },
              {
                title: '操作',
                className: 'row-actions',
                render: (_: unknown, row) => (
                  <ListActionGroup>
                    <ListActionButton icon={<HistoryOutlined />} onClick={() => openHistory(row)}>
                      评分历史
                    </ListActionButton>
                    <ListMoreMenu
                      items={[
                        {
                          key: 'regrade',
                          label: '发回重阅',
                          disabled: isFrozen || !row.can_regrade,
                          onClick: () =>
                            openOperation({
                              action: 'regrade',
                              rows: [row],
                              excludedCount: 0,
                              clearSelectionOnSuccess: false,
                            }),
                        },
                        {
                          key: 'change',
                          label: '修改得分',
                          disabled: isFrozen || !row.can_edit,
                          onClick: () =>
                            openOperation({
                              action: 'change',
                              rows: [row],
                              excludedCount: 0,
                              clearSelectionOnSuccess: false,
                            }),
                        },
                        {
                          key: 'force',
                          label: '核定采用分',
                          disabled: isFrozen || !row.can_manage_answer,
                          onClick: () => openOperation({ action: 'force', rows: [row], excludedCount: 0, clearSelectionOnSuccess: false }),
                        },
                        { type: 'divider' },
                        {
                          key: 'audit',
                          label: (
                            <a href={auditTaskPath(row.id)} target="_blank" rel="noopener noreferrer">
                              查看操作日志
                            </a>
                          ),
                        },
                      ]}
                    />
                  </ListActionGroup>
                ),
              },
            ]}
          />
        </Space>
      </Card>

      <Drawer
        title={
          activeHistoryTask
            ? `评分历次版本 · 考号 ${activeHistoryTask.candidate_number || '—'} · 第 ${activeHistoryTask.question_label} 题`
            : '评分历次版本'
        }
        width={880}
        open={!!historyTaskId}
        onClose={closeHistory}
        extra={
          historyTaskId && (
            <Space size={8}>
              <Button size="small" loading={history.loading} onClick={() => void history.reload()}>
                刷新历史
              </Button>
              <a
                href={auditTaskPath(historyTaskId)}
                target="_blank"
                rel="noopener noreferrer"
                style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
              >
                <LinkOutlined />
                <span>操作日志</span>
              </a>
            </Space>
          )
        }
      >
        <Space direction="vertical" size={16} style={{ width: '100%' }}>
          <ErrorNotice error={history.error} retry={history.reload} />

          {historyTaskId && (
            <Descriptions
              size="small"
              bordered
              column={2}
              items={[
                {
                  key: 'task',
                  label: '任务编号',
                  children: (
                    <Typography.Text code copyable>
                      {historyTaskId}
                    </Typography.Text>
                  ),
                },
                {
                  key: 'candidate',
                  label: '考号',
                  children: activeHistoryTask?.candidate_number || '—',
                },
                {
                  key: 'question',
                  label: '题目 / 满分',
                  children: activeHistoryTask
                    ? `第 ${activeHistoryTask.question_label} 题（满分 ${activeHistoryTask.points}，步长 ${activeHistoryTask.step}）`
                    : '—',
                },
                {
                  key: 'round',
                  label: '评阅人 / 轮次',
                  children: activeHistoryTask ? (
                    <Space size={6}>
                      <span>{activeHistoryTask.reviewer_name || activeHistoryTask.reviewer_id || '—'}</span>
                      <Tag color={roundLabel(activeHistoryTask.round).color}>
                        {roundLabel(activeHistoryTask.round).label}
                      </Tag>
                    </Space>
                  ) : (
                    '—'
                  ),
                },
                {
                  key: 'score',
                  label: '当前得分',
                  children: formatRecordScore(activeHistoryTask?.score),
                },
                {
                  key: 'final',
                  label: '当前采用分',
                  children: formatRecordResult(activeHistoryTask?.final_score, activeHistoryTask?.pending_round),
                },
              ]}
            />
          )}

          {isFrozen && (
            <Alert
              type="info"
              showIcon
              message="当前题卡成绩已发布，不可直接回溯恢复历史分；如需修改，请先在「成绩」中发起复核。"
            />
          )}

          {activeHistoryTask && !isFrozen && (
            <Space wrap>
              <Button
                disabled={!activeHistoryTask.can_regrade}
                onClick={() =>
                  openOperation({
                    action: 'regrade',
                    rows: [activeHistoryTask],
                    excludedCount: 0,
                    clearSelectionOnSuccess: false,
                  })
                }
              >
                发回重阅
              </Button>
              <Button
                type="primary"
                disabled={!activeHistoryTask.can_edit}
                onClick={() =>
                  openOperation({
                    action: 'change',
                    rows: [activeHistoryTask],
                    excludedCount: 0,
                    clearSelectionOnSuccess: false,
                  })
                }
              >
                修改当前得分
              </Button>
              <Button
                disabled={!activeHistoryTask.can_manage_answer}
                onClick={() => openOperation({ action: 'force', rows: [activeHistoryTask], excludedCount: 0, clearSelectionOnSuccess: false })}
              >
                核定采用分
              </Button>
            </Space>
          )}

          <Table<ReviewRecordHistoryItem>
            rowKey="id"
            query=""
            exportable={false}
            columnChooser={false}
            loading={history.loading}
            dataSource={history.data.items}
            pagination={false}
            locale={{ emptyText: '暂无评分变更历史' }}
            columns={[
              {
                title: '操作类型',
                dataIndex: 'action',
                render: (value: ReviewRecordHistoryItem['action']) => {
                  const meta = historyActionMeta(value)
                  return <Tag color={meta.color}>{meta.label}</Tag>
                },
              },
              {
                title: '得分变更',
                render: (_: unknown, row) => (
                  <span>
                    {formatRecordScore(row.previous_score)}{' '}
                    <ArrowRightOutlined aria-label="改为" style={{ fontSize: 11, marginInline: 2 }} />{' '}
                    <strong>{formatRecordScore(row.score)}</strong>
                  </span>
                ),
              },
              {
                title: '采用分',
                dataIndex: 'final_score',
                render: (value: number | null) => formatRecordScore(value, '未结分'),
              },
              {
                title: '操作者',
                dataIndex: 'actor_name',
                render: (value: string, row) => value || row.actor_id || '系统',
              },
              {
                title: '原因',
                dataIndex: 'reason',
                render: (value: string) => value || '—',
              },
              {
                title: '时间',
                dataIndex: 'created',
                render: (value: string | number) => formatRecordTimestamp(value),
              },
              {
                title: '操作',
                className: 'row-actions',
                render: (_: unknown, row) =>
                  row.can_restore ? (
                    <ListActionButton
                      disabled={isFrozen || opBusy}
                      onClick={() =>
                        openOperation({
                          action: 'restore',
                          rows: activeHistoryTask ? [activeHistoryTask] : [],
                          excludedCount: 0,
                          historyItem: row,
                          taskIdFallback: historyTaskId,
                          clearSelectionOnSuccess: false,
                        })
                      }
                    >
                      恢复此分
                    </ListActionButton>
                  ) : (
                    '—'
                  ),
              },
            ]}
          />
        </Space>
      </Drawer>

      <Modal
        width={operation?.action === 'change' || forcing || preview ? 860 : 560}
        title={
          operation
            ? `${opTitle(operation.action, operation.rows.length)}${preview ? ' · 变更预览确认' : ''}`
            : ''
        }
        open={!!operation}
        maskClosable={!opBusy}
        closable={!opBusy}
        keyboard={!opBusy}
        onCancel={cancelOperation}
        footer={
          !operation ? null : preview ? (
            <Space>
              <Button
                disabled={opBusy}
                onClick={() => {
                  setPreview(null)
                  setPreviewPayload(null)
                  setOpError('')
                  setOpConflict(false)
                }}
              >
                上一步修改
              </Button>
              <Button disabled={opBusy} onClick={cancelOperation}>
                取消
              </Button>
              <Button type="primary" danger={resetting} loading={applying} disabled={opBusy || opConflict} onClick={() => void applyOperation()}>
                {resetting ? '确认重置' : forcing ? '确认核定' : '确认提交'}
              </Button>
            </Space>
          ) : (
            <Space>
              <Button disabled={opBusy} onClick={cancelOperation}>
                取消
              </Button>
              <Button
                type="primary"
                loading={previewing}
                disabled={opBusy || !operationAction || operation.rows.length > MAX_REVIEW_RECORDS_BATCH}
                onClick={() => void runPreview()}
              >
                预览变更
              </Button>
            </Space>
          )
        }
      >
        {operation && (
          <Space direction="vertical" size={14} style={{ width: '100%' }}>
            {operation.excludedCount > 0 && (
              <Alert
                type="warning"
                showIcon
                message={`已自动排除 ${operation.excludedCount} 条当前不支持此操作的选中记录，本次将处理 ${operation.rows.length} 条。`}
              />
            )}

            {opError && (
              <Alert
                type="error"
                showIcon
                message={opError}
                action={
                  opConflict && (
                    <Button size="small" disabled={opBusy} onClick={() => void handleConflictRefresh()}>
                      刷新记录并重来
                    </Button>
                  )
                }
              />
            )}

            {!preview ? (
              <>
                {operation.action === 'regrade' && (
                  <Alert
                    type="info"
                    showIcon
                    message={`将 ${operation.rows.length} 条记录发回原评阅人重阅，教师重新提交前继续沿用当前得分。`}
                  />
                )}

                {resetting && (
                  <Space direction="vertical" size={8}>
                    <Typography.Text strong>重置范围</Typography.Text>
                    <Radio.Group
                      aria-label="重置范围"
                      value={resetScope}
                      disabled={opBusy}
                      onChange={event => { setResetScope(event.target.value); setOpError('') }}
                    >
                      <Space direction="vertical">
                        <Radio value="reset_round" disabled={!canResetRounds}>重置所选评次</Radio>
                        <Radio value="reset_answer">重置所选作答的整题</Radio>
                      </Space>
                    </Radio.Group>
                    <Typography.Text type="secondary">
                      {resetScope === 'reset_answer' ? '作废本题各轮评分及核定采用分，重新阅卷。'
                        : resetScope === 'reset_round' ? '重开所选评次，重新计算采用分和仲裁需求。'
                          : !canResetRounds ? '含作废记录或核定分的选中项适用整题重置。' : ''}
                    </Typography.Text>
                  </Space>
                )}

                {forceTarget && (
                  <Space direction="vertical" size={10} style={{ width: '100%' }}>
                    <Typography.Text strong>{forceTarget.candidate_number} · 第 {forceTarget.question_label} 题</Typography.Text>
                    {forceTarget.answer_image_url && (
                      <LazySheetTrigger
                        title={`${forceTarget.candidate_number} · 第 ${forceTarget.question_label} 题作答原图`}
                        buttonLabel="点击全屏查看作答原图"
                        pages={[{ key: forceTarget.id, label: '作答原图', src: forceTarget.answer_image_url }]}
                      />
                    )}
                    <Space wrap>
                      <label htmlFor="review-final-score">采用分</label>
                      <InputNumber id="review-final-score" aria-label="采用分" autoFocus
                        min={0} max={forceTarget.points} step={forceTarget.step}
                        value={targetScores[forceTarget.id] ?? null} disabled={opBusy}
                        onChange={value => setTargetScores({ [forceTarget.id]: value })} />
                      <Typography.Text type="secondary">满分 {forceTarget.points}</Typography.Text>
                    </Space>
                    <Typography.Text type="secondary">核定后结束本题待评和重阅。</Typography.Text>
                  </Space>
                )}

                {operation.action === 'restore' && operation.historyItem && (
                  <Descriptions
                    size="small"
                    bordered
                    column={2}
                    items={[
                      {
                        key: 'target',
                        label: '目标任务',
                        children: operation.rows[0]
                          ? `${operation.rows[0].candidate_number} · 第 ${operation.rows[0].question_label} 题`
                          : operation.taskIdFallback || '—',
                      },
                      {
                        key: 'reviewer',
                        label: '评阅人',
                        children: operation.rows[0]?.reviewer_name || '—',
                      },
                      {
                        key: 'current',
                        label: '当前得分',
                        children: formatRecordScore(operation.rows[0]?.score),
                      },
                      {
                        key: 'restore',
                        label: '将恢复为历史分',
                        children: <strong>{formatRecordScore(operation.historyItem.score)}</strong>,
                      },
                      {
                        key: 'actor',
                        label: '历史记录操作者',
                        children: operation.historyItem.actor_name || operation.historyItem.actor_id || '系统',
                      },
                      {
                        key: 'created',
                        label: '历史记录时间',
                        children: formatRecordTimestamp(operation.historyItem.created),
                      },
                    ]}
                  />
                )}

                {operation.action === 'change' && (
                  <Table<ReviewRecordItem>
                    rowKey="id"
                    query=""
                    exportable={false}
                    columnChooser={false}
                    pagination={false}
                    dataSource={operation.rows}
                    scroll={{ y: 300, x: 'max-content' }}
                    columns={[
                      { title: '考号', dataIndex: 'candidate_number', render: (v: string) => v || '—' },
                      {
                        title: '题目',
                        dataIndex: 'question_label',
                        render: (v: string, row) => `第 ${v || row.question_id} 题`,
                      },
                      {
                        title: '评阅人',
                        dataIndex: 'reviewer_name',
                        render: (v: string, row) => v || row.reviewer_id || '—',
                      },
                      {
                        title: '当前分',
                        dataIndex: 'score',
                        render: (v: number | null) => formatRecordScore(v),
                      },
                      {
                        title: '满分 / 步长',
                        render: (_: unknown, row) => `${row.points} / ${row.step || 0.5}`,
                      },
                      {
                        title: '目标分（必填）',
                        render: (_: unknown, row) => {
                          const value = targetScores[row.id]
                          const fieldErr =
                            value === null || value === undefined
                              ? ''
                              : validateRecordTargetScore(value, row.points, row.step)
                          return (
                            <Space direction="vertical" size={2}>
                              <InputNumber
                                aria-label={`目标分-${row.candidate_number}-${row.question_label}`}
                                min={0}
                                max={row.points}
                                step={row.step || 0.5}
                                style={{ width: 120 }}
                                placeholder={`0 ~ ${row.points}`}
                                status={fieldErr ? 'error' : undefined}
                                disabled={opBusy}
                                value={value}
                                onChange={next =>
                                  setTargetScores(prev => ({
                                    ...prev,
                                    [row.id]: typeof next === 'number' ? next : null,
                                  }))
                                }
                              />
                              {fieldErr && (
                                <Typography.Text type="danger" style={{ fontSize: 12 }}>
                                  {fieldErr}
                                </Typography.Text>
                              )}
                            </Space>
                          )
                        },
                      },
                    ]}
                  />
                )}

                <div>
                  <Typography.Text strong style={{ display: 'block', marginBottom: 6 }}>
                    变更说明（选填）
                  </Typography.Text>
                  <Input.TextArea
                    aria-label="变更原因"
                    rows={3}
                    maxLength={500}
                    disabled={opBusy}
                    value={reason}
                    onChange={event => setReason(event.target.value)}
                    placeholder="变更说明"
                  />
                </div>
              </>
            ) : (
              <>
                <Alert
                  type="warning"
                  showIcon
                  message={resetting ? `${resetScope === 'reset_round' ? '重置所选评次' : '整题重置'} · ${preview.items.length} 份作答`
                    : forcing ? '确认作答与采用分' : `核对 ${preview.items.length} 条变更`}
                  description={previewPayload?.reason || reason.trim()}
                />
                <Table<ReviewRecordPreviewItem>
                  rowKey="task_id"
                  query=""
                  exportable={false}
                  columnChooser={false}
                  pagination={false}
                  dataSource={preview.items}
                  scroll={{ y: 320, x: 'max-content' }}
                  columns={[
                    {
                      title: '考号',
                      render: (_: unknown, item) =>
                        operation.rows.find(r => r.id === item.task_id)?.candidate_number ||
                        cachedTasks[item.task_id]?.candidate_number ||
                        '—',
                    },
                    {
                      title: '题目',
                      render: (_: unknown, item) => {
                        const row = operation.rows.find(r => r.id === item.task_id) || cachedTasks[item.task_id]
                        return row ? `第 ${row.question_label} 题` : '—'
                      },
                    },
                    ...(!resetting && !forcing ? [{
                      title: '评阅人',
                      render: (_: unknown, item: ReviewRecordPreviewItem) => {
                        const row = operation.rows.find(r => r.id === item.task_id) || cachedTasks[item.task_id]
                        return row?.reviewer_name || '—'
                      },
                    },
                    {
                      title: '得分变化',
                      render: (_: unknown, item: ReviewRecordPreviewItem) => (
                        <span>
                          {formatRecordScore(item.score_before)}{' '}
                          <ArrowRightOutlined aria-label="改为" style={{ fontSize: 11, marginInline: 2 }} />{' '}
                          <strong>{formatRecordScore(item.score_after)}</strong>
                        </span>
                      ),
                    }] : []),
                    ...(resetting ? [{ title: '作废评分', dataIndex: 'invalidated_scores' }] : []),
                    {
                      title: '采用分变化',
                      render: (_: unknown, item) => (
                        <span>
                          {formatRecordScore(item.final_before, '未结分')}{' '}
                          <ArrowRightOutlined aria-label="改为" style={{ fontSize: 11, marginInline: 2 }} />{' '}
                          <strong>{formatRecordScore(item.final_after, '未结分')}</strong>
                        </span>
                      ),
                    },
                  ]}
                />
              </>
            )}
          </Space>
        )}
      </Modal>
    </Space>
  )
}
