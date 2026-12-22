import { Button } from './Button'
import { useEffect, useState } from 'react'
import { Alert, App, Card, Descriptions, Form, Input, InputNumber, Modal, Select, Space, Spin, Switch, Tabs, Tag, Typography } from 'antd'
import { Table } from './DataTable'
import { TagPicker } from './TagPicker'
import { ApiError, announceChanges, describeStatus, download, send, useResource, type Row } from './api'
import { LazySheetTrigger } from './LazySheetModal'
import { AlignmentEditor } from './AlignmentEditor'
import { WebPaperCorrectionModal } from './WebPaperCorrectionModal'
import { ErrorNotice } from './EntityTable'
import { ExceptionCorrectionModal, type ExceptionCorrectionTarget } from './WorkbenchCorrection'
import { ObjectiveReview, ObjectiveSubmissionQuickDrawer } from './ObjectiveReview'
import { useReviewWorkspace } from './ReviewWorkspace'
import { cardScopeLabel, examPath, paperWorkbenchPath, unassignedGrade } from './examNavigation'
import { HierarchyPicker } from './HierarchyPicker'
import { EMPTY_REVIEW_RECORD_FILTERS, buildPoolRouteHash } from './reviewRecordsModel'
import { reviewExceptionLabel, reviewExceptionOptions } from './reviewExceptionCategories'

const kinds: Record<string, string> = {
  automatic: '自动检查',
  identity: '考生与选科核验',
  recognition: '定位识别失败',
  wrong_paper: '混卷或正反面不符',
  scan_quality: '扫描页面质量',
  exception: '教师报告',
}
const rules: Record<string, string> = {
  blank_answers: '客观题留空数量',
  same_answer_run: '连续相同选项',
  invalid_single: '单选题多选',
}
const reviewActions = { review: '立即重批', assign: '改派教师', force: '强制给分' } as const
type ReviewAction = keyof typeof reviewActions
const taskLabels: Record<string, string> = {
  reported: '待核查', skipped: '已跳过', assigned: '待阅卷', claimed: '评阅中',
  expired: '待领取', completed: '已评分', invalidated: '已失效',
}
const qualityIssueLabels: Record<string, string> = {
  missing_binding: '缺少题卡二维码绑定',
  missing_qr: '未识别到题卡二维码',
  wrong_paper: '二维码与所选考卷或正反面不符',
  multiple_qr: '检测到多个题卡二维码（疑似重张）',
  missing_markers: '四角定位标记缺失',
  low_dpi: '扫描分辨率不足',
  blurry: '图像模糊、清晰度不足',
  blank_page: '空白页',
}

function formatEvidenceLines(evidence: unknown): string[] {
  if (!evidence || typeof evidence !== 'object') return []
  const ev = evidence as Record<string, unknown>
  const lines: string[] = []
  if (typeof ev.scanner_error === 'string' && ev.scanner_error.trim()) {
    lines.push(`扫描端上报错误：${ev.scanner_error.trim()}`)
  }
  if (typeof ev.auto_diagnosis === 'string' && ev.auto_diagnosis.trim()) {
    lines.push(`系统诊断结论：${ev.auto_diagnosis.trim()}`)
  }
  if (Array.isArray(ev.issues)) {
    const names = ev.issues.map(code => qualityIssueLabels[String(code)] || String(code))
    lines.push(names.length ? `检测问题：${names.join('、')}` : '纸张物理质检：未发现图像质量缺陷')
  }
  const metrics: string[] = []
  const opts = ev.options && typeof ev.options === 'object' ? (ev.options as Record<string, unknown>) : null
  if (typeof ev.dpi === 'number') {
    const minDpi = opts && typeof opts.minDpi === 'number' ? `（最低要求 ${opts.minDpi} DPI）` : ''
    metrics.push(`分辨率 ${Math.round(ev.dpi)} DPI${minDpi}`)
  }
  if (typeof ev.sharpness === 'number') {
    const minSharp = opts && typeof opts.minSharpness === 'number' ? `（最低要求 ${opts.minSharpness}）` : ''
    metrics.push(`清晰度 ${Math.round(ev.sharpness)}${minSharp}`)
  }
  if (typeof ev.corners === 'number') {
    metrics.push(`识别到 ${ev.corners} 个定位角标`)
  }
  if (metrics.length) lines.push(`采集指标：${metrics.join('，')}`)
  if (typeof ev.candidate_number === 'string') {
    lines.push(`当前识读准考证号：${ev.candidate_number || '空白'}`)
  }
  if (Array.isArray(ev.question_numbers) && ev.question_numbers.length) {
    const thr = typeof ev.threshold === 'number' ? `（阈值 ${ev.threshold}）` : ''
    lines.push(`涉及题号：第 ${ev.question_numbers.join('、')} 题${thr}`)
  }
  if (Array.isArray(ev.mismatches) && ev.mismatches.length) {
    const items = ev.mismatches.slice(0, 8).map((m: unknown) => {
      if (!m || typeof m !== 'object') return String(m)
      const row = m as Record<string, unknown>
      if (row.field === 'candidate_number') return `准考证号（本地 ${row.local || '空'} / 云端 ${row.cloud || '空'}）`
      if (row.field === 'absent_mark') return `缺考标记（本地 ${row.local ? '缺考' : '正常'} / 云端 ${row.cloud ? '缺考' : '正常'}）`
      if (row.field === 'selection') {
        const l = Array.isArray(row.local) && row.local.length ? row.local.join('') : '空'
        const c = Array.isArray(row.cloud) && row.cloud.length ? row.cloud.join('') : '空'
        return `第 ${row.number || row.question_id} 题（本地 ${l} / 云端 ${c}）`
      }
      return String(row.field || '')
    })
    lines.push(`双端识读差异：${items.join('；')}${ev.mismatches.length > 8 ? ` 等共 ${ev.mismatches.length} 项` : ''}`)
  }
  if (Array.isArray(ev.runs) && ev.runs.length) {
    const runsText = ev.runs.map((r: unknown) => {
      const obj = r as Record<string, unknown>
      const qs = Array.isArray(obj.question_numbers) ? obj.question_numbers.join('、') : ''
      return `连续选 ${obj.answer}（第 ${qs} 题）`
    })
    lines.push(`连续相同选项：${runsText.join('；')}`)
  }
  return lines
}

export function Exceptions({
  groupId,
  initialTab = 'anomalies',
  initialGroupId,
  initialSubmissionId,
  onGroupChange,
  onTabChange,
}: {
  groupId?: string
  initialTab?: 'anomalies' | 'objective'
  initialGroupId?: string
  initialSubmissionId?: string
  onGroupChange?: (groupId: string) => void
  onTabChange?: (tab: 'anomalies' | 'objective') => void
}) {
  const [tab, setTab] = useState<'anomalies' | 'objective'>(initialTab)
  useEffect(() => {
    setTab(initialTab)
  }, [initialTab])

  const { user } = useReviewWorkspace()
  const isSystemAdmin = user.role === 'admin'
  const [selectedGroup, setGroup] = useState(groupId || initialGroupId || '')
  useEffect(() => {
    if (!groupId && initialGroupId !== undefined) setGroup(initialGroupId)
  }, [groupId, initialGroupId])
  const group = groupId || selectedGroup
  const [schoolTag, setSchoolTag] = useState('')
  const [status, setStatus] = useState<string | undefined>('open')
  const [category, setCategory] = useState<string>()
  const [selected, setSelected] = useState<string[]>([])
  const [detailId, setDetailId] = useState('')
  const [resolution, setResolution] = useState('')
  const [reviewAction, setReviewAction] = useState<ReviewAction>()
  const [reviewVersion, setReviewVersion] = useState<string>()
  const [reviewScore, setReviewScore] = useState<number | null>(null)
  const [reviewer, setReviewer] = useState<string>()
  const [reviewReason, setReviewReason] = useState('')
  const [bulk, setBulk] = useState(false)
  const [busy, setBusy] = useState(false)
  const [savingRules, setSavingRules] = useState(false)
  const [correctionTarget, setCorrectionTarget] = useState<ExceptionCorrectionTarget | null>(null)
  const [objectiveTarget, setObjectiveTarget] = useState<{ groupId: string; submissionId: string } | null>(null)
  const [webCorrectionOpen, setWebCorrectionOpen] = useState(false)
  const [manualAlignPageId, setManualAlignPageId] = useState('')
  const [manualEditPageId, setManualEditPageId] = useState('')
  const [manualCandidate, setManualCandidate] = useState('')
  const [manualAbsent, setManualAbsent] = useState(false)
  const [manualSelections, setManualSelections] = useState<Record<string, string[]>>({})
  const [reprocessBusy, setReprocessBusy] = useState(false)
  const [form] = Form.useForm()

  const projects = useResource<Row[]>('/projects', [])
  const subjects = useResource<Row[]>('/subjects', [])
  const groups = useResource<Row[]>('/groups', [])
  const schoolTags = useResource<Row[]>('/tags?category=school', [])
  const schoolOptions = [
    ...new Set(
      [
        ...schoolTags.data.filter(t => t.category === 'school').map(t => String(t.name)),
        ...projects.data.flatMap(p => (Array.isArray(p.school_tags) ? p.school_tags.map(String) : [])),
      ].filter(Boolean),
    ),
  ]
    .sort()
    .map(s => ({ value: s, label: s }))
  const queryParams = new URLSearchParams({
    ...(group ? { group_id: group } : {}),
    ...(status ? { status } : {}),
    ...(schoolTag ? { school_tag: schoolTag } : {}),
    ...(category ? { category } : {}),
  })
  const list = useResource<Row[]>(`/exceptions?${queryParams}`, [])
  const configuration = useResource<Record<string, any>>(group ? `/groups/${group}/anomaly-rules` : null, {}, { live: false })
  const details = useResource<any>(detailId ? `/exceptions/${detailId}` : null, null)
  const reviewers = useResource<Row[]>(detailId && reviewAction === 'assign' ? `/exceptions/${detailId}/reviewers` : null, [])
  const { message } = App.useApp()

  useEffect(() => {
    form.resetFields()
    if (group) form.setFieldsValue(configuration.data)
  }, [configuration.data, group, form])

  async function refreshExceptionContext() {
    await Promise.all([list.reload(), detailId ? details.reload() : Promise.resolve()])
  }

  function selectReviewAction(action?: ReviewAction) {
    setReviewAction(action)
    setReviewVersion(action ? details.data?.context.review_version : undefined)
    setReviewScore(null)
    setManualAlignPageId('')
    setManualEditPageId('')
    setReviewer(undefined)
    setReviewReason('')
  }

  async function submitReview(action: ReviewAction) {
    if (busy || !detailId || !canSubmitReview) return
    setBusy(true)
    try {
      await send(`/exceptions/${detailId}/review`, {
        action,
        review_version: reviewVersion,
        ...(action === 'assign' ? { user_id: reviewer } : { score: reviewScore }),
        reason: reviewReason.trim(),
      })
      selectReviewAction()
      announceChanges(['exceptions', 'tasks', 'review-projects', 'review-task-progress', 'review-progress', 'review-allocation-progress', 'results'])
      await refreshExceptionContext()
      message.success(action === 'assign' ? '已改派作答' : action === 'force' ? '采用分已保存' : '重批已保存')
    } catch (e) {
      message.error((e as Error).message)
      if (e instanceof ApiError && e.status === 409) await refreshExceptionContext()
    } finally {
      setBusy(false)
    }
  }

  async function resolve(ids: string[]) {
    if (!ids.length || busy) return
    setBusy(true)
    try {
      await send('/exceptions/resolve', { ids, resolution })
      setDetailId('')
      setBulk(false)
      setSelected([])
      await list.reload()
      message.success('异常已核查')
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  function startOnlineEditPage(page: Row) {
    setManualEditPageId(page.id)
    setManualAlignPageId('')
    setManualCandidate(String(page.candidate_number || ''))
    setManualAbsent(Boolean(page.absent_mark))
    const raw = page.raw_selections && typeof page.raw_selections === 'object' ? page.raw_selections : {}
    setManualSelections(Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, Array.isArray(v) ? v.map(String) : []])))
  }

  async function applyPageRecognition(
    page: Row,
    payload: { candidate_number?: string; absent_mark?: boolean; selections?: Record<string, string[]>; reason: string },
    successText: string,
  ) {
    if (reprocessBusy || isFrozen) return
    setReprocessBusy(true)
    try {
      await send(`/pages/${page.id}`, payload, 'PUT')
      setManualEditPageId('')
      announceChanges(['pages', 'exceptions', 'scan-batches', 'submissions', 'results'])
      await refreshExceptionContext()
      message.success(successText)
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setReprocessBusy(false)
    }
  }

  const item = details.data?.exception
  const scope = details.data?.context
  const subjective = scope?.subjective_question
  const currentGroupObj = groups.data.find(g => g.id === (scope?.group_id || group))
  const currentProjectObj = projects.data.find(
    p => p.id === (scope?.project_id || subjects.data.find(s => s.id === currentGroupObj?.subject_id)?.project_id),
  )
  const statistics = Boolean(currentGroupObj?.statistics_mode || currentProjectObj?.category === 'statistics')
  const isFrozen = Boolean(scope?.group_frozen ?? currentGroupObj?.frozen)
  const isPurged = Boolean(scope?.scans_purged ?? currentProjectObj?.scans_purged)
  const effectiveGroupId = scope?.group_id || item?.group_id || ''
  const effectivePageId = scope?.page_id || ''
  const effectiveSubmissionId = scope?.submission_id || ''
  const effectiveBatchId = scope?.batch_id || ''
  const effectiveTaskId = scope?.task_id || item?.task_id || ''
  const effectiveTemplateId = scope?.template_id || currentGroupObj?.template_id || ''
  const hasCardLocation = Boolean(scope?.project_id && scope?.subject_id && effectiveGroupId)

  const resultsPath = hasCardLocation
    ? examPath({
        projectId: scope.project_id,
        subjectId: scope.subject_id,
        gradeId: scope.grade_id || unassignedGrade,
        groupId: effectiveGroupId,
        section: 'results',
      })
    : undefined

  const correctionPath = hasCardLocation
    ? examPath({
        projectId: scope.project_id,
        subjectId: scope.subject_id,
        gradeId: scope.grade_id || unassignedGrade,
        groupId: effectiveGroupId,
        section: 'scans',
        scanTab: 'correct',
        correction: {
          batchId: effectiveBatchId || undefined,
          pageId: effectivePageId || undefined,
          submissionId: effectiveSubmissionId || undefined,
        },
      })
    : undefined

  const batchScansPath = hasCardLocation
    ? examPath({
        projectId: scope.project_id,
        subjectId: scope.subject_id,
        gradeId: scope.grade_id || unassignedGrade,
        groupId: effectiveGroupId,
        section: 'scans',
        scanTab: 'correct',
        correction: effectiveBatchId ? { batchId: effectiveBatchId } : undefined,
      })
    : undefined

  const reviewRecordsPath =
    isSystemAdmin && hasCardLocation && effectiveTaskId && effectiveTemplateId
      ? buildPoolRouteHash(
          examPath({
            projectId: scope.project_id,
            subjectId: scope.subject_id,
            gradeId: scope.grade_id || unassignedGrade,
            groupId: effectiveGroupId,
            section: 'marking',
          }),
          {
            view: 'records',
            filters: { ...EMPTY_REVIEW_RECORD_FILTERS, q: effectiveTaskId },
            page: 1,
            limit: 50,
            taskId: effectiveTaskId,
          },
          true,
        )
      : undefined

  const hasObjectiveWork = Boolean(!statistics && item?.kind === 'automatic' && effectiveGroupId && effectiveSubmissionId)
  const scanIssue = item?.kind !== 'exception' || !item.category || item.category === 'scan'
  const isPairedBatch = scope?.batch_status === 'paired'
  const hasPageWork = Boolean(scanIssue && effectiveGroupId && effectivePageId && !isPairedBatch)
  const hasSubmissionWork = Boolean(scanIssue && effectiveGroupId && effectiveSubmissionId)
  const hasBatchWork = Boolean(scanIssue && effectiveBatchId)
  const canResumeBatch = Boolean(
    hasBatchWork && !isFrozen && !isPurged && scope?.batch_status === 'frozen',
  )
  const missingTargets = Boolean(
    details.data && !effectivePageId && !effectiveSubmissionId && !effectiveBatchId && !effectiveTaskId,
  )
  const canReview = Boolean(subjective && item.id === detailId && item.status === 'open' && scope.review_version && !isFrozen)
  const staleReview = Boolean(reviewAction && reviewVersion !== scope?.review_version)
  const canSubmitReview = Boolean(canReview && !staleReview && (reviewAction === 'force' || !isPurged)
    && (reviewAction === 'assign' ? reviewer && !reviewers.loading && !reviewers.error
      : reviewScore !== null))

  const anomalyView = (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card
        title="异常卷"
        extra={
          <Button onClick={list.reload} loading={list.loading}>
            刷新
          </Button>
        }
      >
        <Space wrap style={{ marginBottom: 16 }}>
          {!groupId && schoolOptions.length > 0 && (
            <Select
              allowClear
              placeholder="全部学校"
              style={{ minWidth: 140 }}
              value={schoolTag || undefined}
              options={schoolOptions}
              onChange={value => {
                setSchoolTag(value || '')
                setSelected([])
              }}
            />
          )}
          {!groupId && (
            <HierarchyPicker
              allowClear
              statisticsUnits
              placeholder="全部题卡"
              value={group}
              onChange={value => {
                setGroup(value)
                setSelected([])
                onGroupChange?.(value || '')
              }}
            />
          )}
          <TagPicker
            compact
            allowClear
            clearLabel="全部状态"
            value={status}
            options={[
              { label: '待核查', value: 'open', color: 'orange' },
              { label: '已处理', value: 'resolved', color: 'green' },
            ]}
            onChange={value => {
              setStatus(value)
              setSelected([])
            }}
          />
          <Select allowClear placeholder="全部异常类别" style={{ minWidth: 150 }} value={category}
            options={[...reviewExceptionOptions, { value: 'unclassified', label: '未分类' }]}
            onChange={value => { setCategory(value); setSelected([]) }} />
          <Button
            type="primary"
            href={paperWorkbenchPath({
              groupId: group || undefined,
              returnHash: window.location.hash || '#/exceptions',
            })}
          >
            答题卡异常与易名纠错工作台
          </Button>
          <Button onClick={() => download(`/exports/exceptions?${queryParams}`, '异常核查.csv').catch(e => message.error(e.message))}>
            导出
          </Button>
          <Button
            disabled={!selected.length}
            onClick={() => {
              setBulk(true)
              setResolution('')
            }}
          >
            批量记录结论（{selected.length}）
          </Button>
        </Space>
        <ErrorNotice error={list.error || projects.error || subjects.error || groups.error} retry={list.reload} />
        <Table
          rowKey="id"
          loading={list.loading}
          dataSource={list.data}
          rowSelection={{ selectedRowKeys: selected, onChange: keys => setSelected(keys.map(String)) }}
          columns={[
            { title: '类型', render: (_, row) => row.kind === 'exception' ? reviewExceptionLabel(row.category) : kinds[row.kind] || row.kind },
            ...(!groupId
              ? [
                  {
                    title: '题卡',
                    dataIndex: 'group_id',
                    render: (id: string) => {
                      const g = groups.data.find(item => item.id === id)
                      const s = subjects.data.find(item => item.id === g?.subject_id)
                      const label = cardScopeLabel(g, subjects.data, projects.data)
                      return g && s ? (
                        <a
                          href={examPath({
                            projectId: s.project_id,
                            subjectId: s.id,
                            gradeId: g.grade_id || unassignedGrade,
                            groupId: g.id,
                            section: 'exceptions',
                          })}
                        >
                          {label}
                        </a>
                      ) : (
                        label
                      )
                    },
                  },
                ]
              : []),
            {
              title: '学校',
              render: (_: unknown, row: Row) => {
                const g = groups.data.find(item => item.id === row.group_id)
                const s = subjects.data.find(item => item.id === g?.subject_id)
                const p = projects.data.find(item => item.id === s?.project_id)
                const schools: string[] = (Array.isArray(row.school_tags) && row.school_tags.length ? row.school_tags : p?.school_tags) || []
                return schools.length ? (
                  <Space size={4} wrap>
                    {schools.map(name => (
                      <Tag key={name} color="blue">
                        {name}
                      </Tag>
                    ))}
                  </Space>
                ) : (
                  '—'
                )
              },
            },
            { title: '准考证号', dataIndex: 'candidate_number', render: v => v || '—' },
            { title: '说明', dataIndex: 'reason', render: v => v || '—' },
            {
              title: '状态',
              dataIndex: 'status',
              render: value => <Tag color={value === 'open' ? 'orange' : 'green'}>{value === 'open' ? '待核查' : '已处理'}</Tag>,
            },
            {
              title: '操作',
              render: (_: unknown, row) => (
                <Space size={6} wrap>
                  {row.kind !== 'exception' && (
                    <Button
                      type="primary"
                      ghost
                      href={paperWorkbenchPath({
                        groupId: row.group_id || group || undefined,
                        exceptionId: row.id,
                        pageId: row.page_id || undefined,
                        submissionId: row.submission_id || undefined,
                        batchId: row.batch_id || undefined,
                        returnHash: window.location.hash || '#/exceptions',
                      })}
                    >
                      工作台纠错
                    </Button>
                  )}
                  <Button
                    onClick={() => {
                      setDetailId(row.id)
                      setResolution(row.resolution || '')
                      selectReviewAction()
                    }}
                  >
                    查看与处理
                  </Button>
                </Space>
              ),
            },
          ]}
        />
      </Card>

      {group && (
        <Card title="自动检查规则">
          <Typography.Paragraph type="secondary">
            规则用于提示人工核查，不修改识读结果或分数。保存后重新检查本题卡已有答卷；关闭规则会结束该规则仍待核查的事项。
          </Typography.Paragraph>
          <ErrorNotice error={configuration.error} retry={configuration.reload} />
          <Form
            form={form}
            layout="vertical"
            onFinish={async value => {
              setSavingRules(true)
              try {
                const result = await send<{ checked_submissions: number }>(`/groups/${group}/anomaly-rules`, value, 'PUT')
                await configuration.reload()
                await list.reload()
                message.success(`已检查 ${result.checked_submissions} 份答卷`)
              } catch (e) {
                message.error((e as Error).message)
              } finally {
                setSavingRules(false)
              }
            }}
          >
            {Object.entries(rules).map(([key, label]) => (
              <Space key={key} align="start" wrap>
                <Form.Item name={[key, 'enabled']} label={label} valuePropName="checked">
                  <Switch />
                </Form.Item>
                {key !== 'invalid_single' && (
                  <Form.Item name={[key, key === 'blank_answers' ? 'min_count' : 'min_run']} label="达到此数量时提示" rules={[{ required: true }]}>
                    <InputNumber min={key === 'blank_answers' ? 1 : 2} max={10000} />
                  </Form.Item>
                )}
              </Space>
            ))}
            <Button type="primary" htmlType="submit" loading={savingRules} disabled={configuration.loading || savingRules}>
              保存并重新检查
            </Button>
          </Form>
        </Card>
      )}

      <Modal
        width={1020}
        title="查看与核查"
        open={!!detailId}
        onCancel={() => setDetailId('')}
        maskClosable={!busy}
        closable={!busy}
        keyboard={!busy}
        cancelButtonProps={{ disabled: busy }}
        confirmLoading={busy}
        okButtonProps={{ disabled: details.loading || !!details.error || (reviewAction ? !canSubmitReview : !item), danger: reviewAction === 'force' }}
        onOk={() => void (reviewAction ? submitReview(reviewAction) : resolve([detailId]))}
        okText={reviewAction === 'assign' ? '确认改派' : reviewAction === 'review' ? '提交评分' : reviewAction === 'force' ? '保存采用分' : '记录结论'}
      >
        <ErrorNotice error={details.error} retry={details.reload} />
        {details.loading && (
          <div className="workspace-loading">
            <Spin />
          </div>
        )}
        {!details.loading && details.data && (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Descriptions
              size="small"
              column={2}
              items={Object.entries({
                考试: scope.project,
                科目: scope.subject,
                题卡: scope.group,
                题目: subjective && `第 ${subjective.label} 题`,
                ...(!statistics ? { 考场备注: scope.room } : {}),
                准考证号: scope.candidate_number,
                姓名: scope.student_name,
                类型: item.kind === 'exception' ? reviewExceptionLabel(item.category) : kinds[item.kind] || item.kind,
                说明: item.reason,
                核查结论: item.resolution,
                采用分: item.review_action?.request?.action === 'force' ? `${item.review_action.request.amount / 100} 分` : undefined,
              }).filter(([, value]) => value).map(([label, value]) => ({ label, children: String(value) }))}
            />

            <div className="exception-actions-panel">
              <div className="exception-actions-head">
                <Space wrap size={6}>
                  <Typography.Text strong>处理</Typography.Text>
                  {isFrozen && <Tag color="blue">成绩已锁定</Tag>}
                  {isPurged && <Tag color="orange">原卷文件已清理</Tag>}
                  {scope?.task_status && taskLabels[scope.task_status] &&
                    <Tag color={item.status === 'open' ? 'orange' : undefined}>{item.status === 'open' && ['reported', 'skipped'].includes(scope.task_status) ? '待核查' : taskLabels[scope.task_status]}</Tag>}
                </Space>
                <Button size="small" loading={details.loading} onClick={() => void refreshExceptionContext()}>
                  刷新
                </Button>
              </div>

              {isFrozen && (
                <Alert
                  type="info"
                  showIcon
                  message="请先发起成绩复核"
                  action={
                    resultsPath && (
                      <Button size="small" href={resultsPath} onClick={() => setDetailId('')}>
                        前往成绩复核
                      </Button>
                    )
                  }
                />
              )}

              {missingTargets && (
                <Alert
                  type="warning"
                  showIcon
                  message="未找到关联的扫描页、答卷、批次或阅卷任务（目标可能已被清理或移除）。"
                  action={
                    batchScansPath && (
                      <Button size="small" href={batchScansPath} onClick={() => setDetailId('')}>
                        查看扫描与补扫
                      </Button>
                    )
                  }
                />
              )}

              <Space wrap size={8}>
                {canReview && <>
                  <Button type="primary" disabled={isPurged || busy} onClick={() => selectReviewAction('review')}>{reviewActions.review}</Button>
                  <Button disabled={isPurged || busy} onClick={() => selectReviewAction('assign')}>{reviewActions.assign}</Button>
                  {isSystemAdmin && <Button danger disabled={busy} onClick={() => subjective?.scoring_mode === 'split' ? message.warning('分项给分池请改派后通过分项评阅提交完整得分') : selectReviewAction('force')}>{reviewActions.force}</Button>}
                </>}
                {hasPageWork && (
                  <Button
                    type={item?.kind === 'recognition' || item?.kind === 'scan_quality' || item?.kind === 'wrong_paper' ? 'primary' : 'default'}
                    disabled={isFrozen || isPurged || busy}
                    onClick={() =>
                      setCorrectionTarget({
                        mode: 'page',
                        groupId: effectiveGroupId,
                        batchId: effectiveBatchId || undefined,
                        pageId: effectivePageId,
                        initialReason: item?.reason || '',
                      })
                    }
                  >
                    纠正扫描页
                  </Button>
                )}

                {hasObjectiveWork && (
                  <Button
                    type={item?.kind === 'automatic' ? 'primary' : 'default'}
                    disabled={isPurged || busy}
                    onClick={() =>
                      setObjectiveTarget({
                        groupId: effectiveGroupId,
                        submissionId: effectiveSubmissionId,
                      })
                    }
                  >
                    重批客观题
                  </Button>
                )}

                {hasSubmissionWork && (
                  <Button
                    disabled={isFrozen || isPurged || busy}
                    onClick={() =>
                      setCorrectionTarget({
                        mode: 'submission',
                        groupId: effectiveGroupId,
                        batchId: effectiveBatchId || undefined,
                        submissionId: effectiveSubmissionId,
                        initialReason: item?.reason || '',
                      })
                    }
                  >
                    核对题卡归属
                  </Button>
                )}

                {Array.isArray(details.data.pages) && details.data.pages.length > 0 && !isPurged && (
                  <Button
                    type="primary"
                    disabled={busy}
                    href={paperWorkbenchPath({
                      projectId: scope?.project_id || undefined,
                      groupId: effectiveGroupId || undefined,
                      exceptionId: item?.id || undefined,
                      pageId: effectivePageId || undefined,
                      submissionId: effectiveSubmissionId || undefined,
                      batchId: effectiveBatchId || undefined,
                      returnHash: window.location.hash || '#/exceptions',
                    })}
                    onClick={() => setDetailId('')}
                  >
                    进入独立纠错工作台
                  </Button>
                )}

                {reviewRecordsPath && (
                  <Button type="link" href={reviewRecordsPath} onClick={() => setDetailId('')}>
                    阅卷记录
                  </Button>
                )}
              </Space>

              {subjective && item.status === 'open' && !scope.review_version && (
                <Alert type="info" showIcon message="原阅卷任务已失效，可记录核查结论。" />
              )}
              {staleReview && (
                <Alert type="warning" showIcon message="核查内容已更新，请重新核对作答并选择处理方式。"
                  action={<Button size="small" onClick={() => selectReviewAction()}>重新核对</Button>} />
              )}
              {reviewAction && !staleReview && <div className="exception-review-form">
                <Space wrap size={10}>
                  {reviewAction === 'assign' ? <Select aria-label="阅卷教师" showSearch optionFilterProp="label"
                    style={{ minWidth: 225 }} placeholder="选择阅卷教师" value={reviewer} onChange={setReviewer}
                    loading={reviewers.loading} disabled={busy || reviewers.loading}
                    options={reviewers.data.map(row => ({ value: row.id, label: `${row.name} · ${row.username}` }))} />
                    : <label>{reviewAction === 'force' ? '本题采用分' : '本评次给分'}{' '}
                      <InputNumber aria-label="分数" min={0} max={subjective.points} step={subjective.step}
                        value={reviewScore} onChange={setReviewScore} disabled={busy} autoFocus key={reviewAction} />
                      {' '} / {subjective.points}
                    </label>}
                  <Button type="link" disabled={busy} onClick={() => selectReviewAction()}>取消{reviewActions[reviewAction]}</Button>
                </Space>
                {reviewers.error && <ErrorNotice error={reviewers.error} retry={reviewers.reload} />}
                <Input.TextArea rows={2} maxLength={500} disabled={busy} value={reviewReason}
                  aria-label={reviewAction === 'force' ? '给分依据' : '处理说明'}
                  placeholder={reviewAction === 'force' ? '给分依据（选填）' : '处理说明（选填）'} onChange={e => setReviewReason(e.target.value)} />
              </div>}
            </div>

            {item.evidence && (() => {
              const lines = formatEvidenceLines(item.evidence)
              return (
                <Alert
                  type="info"
                  message="触发依据"
                  description={
                    lines.length > 0 ? (
                      <Space direction="vertical" size={4}>
                        {lines.map((line, i) => <Typography.Text key={i}>{line}</Typography.Text>)}
                      </Space>
                    ) : (
                      <Typography.Text type="secondary">系统自动记录的核查依据（无额外明细）</Typography.Text>
                    )
                  }
                />
              )
            })()}
            {details.data.answer_image_url && (
              <LazySheetTrigger
                title="异常题目作答原图"
                buttonLabel="全屏查看作答原图"
                pages={[{ key: 'answer', label: '作答原图', src: details.data.answer_image_url }]}
              />
            )}
            {Array.isArray(details.data.pages) && details.data.pages.length > 0 && (
              <LazySheetTrigger
                title={`答卷原图 · ${scope.student_name || scope.candidate_number || '未识别'}`}
                buttonLabel="全屏查看原卷"
                pages={details.data.pages.map((page: Row, index: number) => ({
                  key: page.id,
                  label: page.side === 'front' ? '正面' : page.side === 'back' ? '背面' : `第 ${index + 1} 面`,
                  src: page.image_url,
                  badge: page.dual_recognition === 'mismatch' ? '本地/云端识读不一致' : undefined,
                }))}
              />
            )}
            <Tabs
              items={details.data.pages.map((page: Row, index: number) => {
                const cloud = page.cloud_recognition && typeof page.cloud_recognition === 'object' ? page.cloud_recognition : null
                const isMismatch = page.dual_recognition === 'mismatch'
                const canOnlineReprocess = !isFrozen && !isPurged && (isMismatch || ['recognition', 'scan_quality', 'wrong_paper'].includes(item.kind))
                const sideNum = page.side === 'back' ? 2 : 1
                const pageObjectiveQuestions: Row[] = (details.data.objective_questions || []).filter(
                  (q: Row) => !Array.isArray(q.pages) || !q.pages.length || q.pages.includes(sideNum),
                )
                const localRaw: Record<string, string[]> = page.raw_selections && typeof page.raw_selections === 'object' ? page.raw_selections : {}
                const cloudRaw: Record<string, string[]> = cloud?.selections && typeof cloud.selections === 'object' ? cloud.selections : {}
                const mismatchFields: string[] = Array.isArray(page.dual_mismatch_fields) ? page.dual_mismatch_fields : []
                const qNumById = new Map<string, string>(pageObjectiveQuestions.map(q => [q.id, String(q.number)]))
                const diffRows: { key: string; field: string; local: string; cloud: string }[] = []
                if (isMismatch && cloud) {
                  if (mismatchFields.includes('candidate_number') || String(page.candidate_number || '') !== String(cloud.candidate_number || '')) {
                    diffRows.push({
                      key: 'candidate_number',
                      field: '准考证号',
                      local: String(page.candidate_number || '未识别'),
                      cloud: String(cloud.candidate_number || '未识别'),
                    })
                  }
                  if (mismatchFields.includes('absent_mark') || Boolean(page.absent_mark) !== Boolean(cloud.absent_mark)) {
                    diffRows.push({
                      key: 'absent_mark',
                      field: '缺考标记',
                      local: page.absent_mark ? '缺考' : '未标缺考',
                      cloud: cloud.absent_mark ? '缺考' : '未标缺考',
                    })
                  }
                  const allQids = new Set([...Object.keys(localRaw), ...Object.keys(cloudRaw)])
                  for (const qid of allQids) {
                    const l = [...(localRaw[qid] || [])].sort().join('、') || '空白'
                    const c = [...(cloudRaw[qid] || [])].sort().join('、') || '空白'
                    if (l !== c) {
                      diffRows.push({
                        key: qid,
                        field: qNumById.has(qid) ? `第 ${qNumById.get(qid)} 题` : `客观题 ${qid.slice(0, 6)}`,
                        local: l,
                        cloud: c,
                      })
                    }
                  }
                }
                return {
                  key: page.id,
                  label: (
                    <Space size={4}>
                      <span>{page.side === 'front' ? '正面' : page.side === 'back' ? '背面' : `第 ${index + 1} 面`}</span>
                      {isMismatch && <Tag color="orange" style={{ marginInlineEnd: 0 }}>识读不一致</Tag>}
                    </Space>
                  ),
                  children: (
                    <Space direction="vertical" size={12} style={{ width: '100%' }}>
                      {isMismatch && (
                        <Alert
                          type="warning"
                          showIcon
                          message="本地扫描端识读与云端二次识读不一致"
                          description={page.exception_reason || '请全屏核对原卷后，一键采用本地或云端识读，或在线手动修改识读与重新四角定位处理。'}
                        />
                      )}

                      {isMismatch && cloud && diffRows.length > 0 && (
                        <Table
                          size="small"
                          rowKey="key"
                          query=""
                          exportable={false}
                          columnChooser={false}
                          pagination={false}
                          dataSource={diffRows}
                          columns={[
                            { title: '差异项', dataIndex: 'field', width: 140 },
                            { title: '扫描端（本地识读）', dataIndex: 'local', render: (v: string) => <Tag color="blue">{v}</Tag> },
                            { title: '服务端（云端二次识读）', dataIndex: 'cloud', render: (v: string) => <Tag color="purple">{v}</Tag> },
                          ]}
                        />
                      )}

                      {canOnlineReprocess && (
                        <Space wrap size={8}>
                          {isMismatch && cloud && (
                            <>
                              <Button
                                size="small"
                                type="primary"
                                ghost
                                loading={reprocessBusy}
                                onClick={() =>
                                  void applyPageRecognition(
                                    page,
                                    {
                                      ...(page.side === 'front' ? { candidate_number: page.candidate_number || undefined, absent_mark: Boolean(page.absent_mark) } : {}),
                                      selections: localRaw,
                                      reason: resolution.trim() || '异常核查采用扫描端本地识读结果',
                                    },
                                    '已采用扫描端本地识读结果',
                                  )
                                }
                              >
                                采用本地识读
                              </Button>
                              <Button
                                size="small"
                                type="primary"
                                loading={reprocessBusy}
                                onClick={() =>
                                  void applyPageRecognition(
                                    page,
                                    {
                                      ...(page.side === 'front' ? { candidate_number: cloud.candidate_number || undefined, absent_mark: Boolean(cloud.absent_mark) } : {}),
                                      selections: cloudRaw,
                                      reason: resolution.trim() || '异常核查采用云端二次识读结果',
                                    },
                                    '已采用云端二次识读结果',
                                  )
                                }
                              >
                                采用云端识读
                              </Button>
                            </>
                          )}
                          <Button
                            size="small"
                            type={manualEditPageId === page.id ? 'primary' : 'default'}
                            disabled={reprocessBusy}
                            onClick={() => (manualEditPageId === page.id ? setManualEditPageId('') : startOnlineEditPage(page))}
                          >
                            {manualEditPageId === page.id ? '收起在线改识读' : '在线手动修改识读'}
                          </Button>
                          <Button
                            size="small"
                            type={manualAlignPageId === page.id ? 'primary' : 'default'}
                            disabled={reprocessBusy}
                            onClick={() => {
                              setManualEditPageId('')
                              setManualAlignPageId(prev => (prev === page.id ? '' : page.id))
                            }}
                          >
                            {manualAlignPageId === page.id ? '收起手动定位' : '在线重新手动定位识读'}
                          </Button>
                        </Space>
                      )}

                      {manualEditPageId === page.id && (
                        <Card size="small" title="在线手动修正本页识读结果">
                          <Space direction="vertical" size={10} style={{ width: '100%' }}>
                            {page.side === 'front' && !statistics && (
                              <Space wrap size={12}>
                                <Space size={6}>
                                  <span>准考证号：</span>
                                  <Input
                                    size="small"
                                    style={{ width: 170 }}
                                    value={manualCandidate}
                                    disabled={reprocessBusy}
                                    placeholder={`请输入 ${details.data.candidate_length || 8} 位考号`}
                                    onChange={e => setManualCandidate(e.target.value)}
                                  />
                                </Space>
                                <Space size={6}>
                                  <span>缺考标记：</span>
                                  <Select
                                    size="small"
                                    style={{ width: 130 }}
                                    value={manualAbsent}
                                    disabled={reprocessBusy}
                                    onChange={setManualAbsent}
                                    options={[{ label: '未标缺考', value: false }, { label: '缺考', value: true }]}
                                  />
                                </Space>
                              </Space>
                            )}
                            {pageObjectiveQuestions.length > 0 && (
                              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))', gap: 8 }}>
                                {pageObjectiveQuestions.map(q => (
                                  <Space key={q.id} size={6} style={{ justifyContent: 'space-between', padding: '4px 8px', background: '#f8fafc', borderRadius: 6 }}>
                                    <Typography.Text strong style={{ minWidth: 52 }}>第 {q.number} 题</Typography.Text>
                                    <Select
                                      size="small"
                                      mode="multiple"
                                      allowClear
                                      placeholder="空白"
                                      style={{ minWidth: 120 }}
                                      disabled={reprocessBusy}
                                      value={manualSelections[q.id] || []}
                                      options={Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ'.slice(0, q.options || 4), v => ({ label: v, value: v }))}
                                      onChange={vals => setManualSelections(prev => ({ ...prev, [q.id]: vals }))}
                                    />
                                  </Space>
                                ))}
                              </div>
                            )}
                            <Space>
                              <Button
                                type="primary"
                                size="small"
                                loading={reprocessBusy}
                                onClick={() =>
                                  void applyPageRecognition(
                                    page,
                                    {
                                      ...(page.side === 'front' ? { candidate_number: manualCandidate.trim() || undefined, absent_mark: manualAbsent } : {}),
                                      ...(pageObjectiveQuestions.length ? { selections: manualSelections } : {}),
                                      reason: resolution.trim() || '在异常核查页在线手动修正识读结果',
                                    },
                                    '已保存手动修正的识读结果',
                                  )
                                }
                              >
                                保存修正并解除差异
                              </Button>
                              <Button size="small" disabled={reprocessBusy} onClick={() => setManualEditPageId('')}>取消</Button>
                            </Space>
                          </Space>
                        </Card>
                      )}

                      {manualAlignPageId === page.id && (
                        <Card size="small" title="在线手动四点定位并重新识读">
                          <AlignmentEditor
                            key={page.id}
                            pageId={page.id}
                            initialReason={resolution || item.reason || '异常卷在线手动定位重识读'}
                            onSaved={async () => {
                              setManualAlignPageId('')
                              announceChanges(['pages', 'exceptions', 'scan-batches', 'submissions', 'results'])
                              await refreshExceptionContext()
                            }}
                          />
                        </Card>
                      )}

                      {hasObjectiveWork && (
                        <Typography.Paragraph style={{ marginBottom: 0 }}>
                          识读选项：
                          {Object.entries(page.selections)
                            .map(([number, answer]) => `第${number}题 ${(answer as string[]).join('、') || '空白'}`)
                            .join('；') || '无客观题记录'}
                        </Typography.Paragraph>
                      )}
                    </Space>
                  ),
                }
              })}
            />
          </Space>
        )}
        {!reviewAction && <div style={{ marginTop: 12 }}>
          <Input.TextArea
            rows={3}
            value={resolution}
            onChange={e => setResolution(e.target.value)}
            placeholder="核查说明（选填）"
          />
        </div>}
      </Modal>

      <Modal
        title={`批量结束核查（${selected.length} 条）`}
        open={bulk}
        onCancel={() => setBulk(false)}
        confirmLoading={busy}
        okButtonProps={{ disabled: !selected.length }}
        onOk={() => void resolve(selected)}
      >
        <Typography.Paragraph>
          仅批量记录核查结论并结束待核查标记，不会批量修改识读数据或成绩。如需改分或重批，请打开单条记录处理。
        </Typography.Paragraph>
        <Input.TextArea rows={4} value={resolution} onChange={e => setResolution(e.target.value)} placeholder="核查说明（选填）" />
      </Modal>

      <WebPaperCorrectionModal
        open={webCorrectionOpen}
        title={`答题卡纠错工作台 · ${scope?.student_name || scope?.candidate_number || '未识别准考证'}`}
        pages={Array.isArray(details.data?.pages) ? details.data.pages : []}
        objectiveQuestions={Array.isArray(details.data?.objective_questions) ? details.data.objective_questions : []}
        initialPageId={item?.page_id || undefined}
        initialReason={resolution || item?.reason || ''}
        frozen={isFrozen}
        onClose={() => setWebCorrectionOpen(false)}
        onSaved={async () => {
          await refreshExceptionContext()
        }}
      />

      <ExceptionCorrectionModal
        target={correctionTarget}
        onClose={() => setCorrectionTarget(null)}
        onSaved={refreshExceptionContext}
      />

      <ObjectiveSubmissionQuickDrawer
        groupId={objectiveTarget?.groupId}
        submissionId={objectiveTarget?.submissionId}
        open={!!objectiveTarget}
        onClose={() => setObjectiveTarget(null)}
        onSaved={refreshExceptionContext}
      />
    </Space>
  )

  if (groupId && statistics) return anomalyView

  return (
    <Tabs
      activeKey={tab}
      onChange={key => {
        const next = key === 'objective' ? 'objective' : 'anomalies'
        setTab(next)
        onTabChange?.(next)
      }}
      items={[
        { key: 'anomalies', label: '异常卷核查', children: anomalyView },
        {
          key: 'objective',
          label: '客观题核查与重批',
          children: (
            <ObjectiveReview
              fixedGroupId={groupId}
              initialGroupId={initialGroupId}
              initialSubmissionId={initialSubmissionId}
            />
          ),
        },
      ]}
    />
  )
}
