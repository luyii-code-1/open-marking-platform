import { Button } from './Button'
import { useEffect, useState } from 'react'
import { Alert, App, Card, Descriptions, Form, Input, InputNumber, Modal, Select, Space, Spin, Switch, Tabs, Tag, Typography } from 'antd'
import { Table } from './DataTable'
import { TagPicker } from './TagPicker'
import { describeStatus, download, send, useResource, type Row } from './api'
import { AssetImage } from './components'
import { ErrorNotice } from './EntityTable'
import { ExceptionCorrectionModal, type ExceptionCorrectionTarget } from './Corrections'
import { ObjectiveReview, ObjectiveSubmissionQuickDrawer } from './ObjectiveReview'
import { useReviewWorkspace } from './ReviewWorkspace'
import { cardScopeLabel, examPath, unassignedGrade } from './examNavigation'
import { HierarchyPicker } from './HierarchyPicker'
import { EMPTY_REVIEW_RECORD_FILTERS, buildPoolRouteHash } from './reviewRecordsModel'

const kinds: Record<string, string> = {
  automatic: '自动检查',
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

export function Exceptions({
  groupId,
  initialTab = 'anomalies',
  initialGroupId,
  initialSubmissionId,
  onTabChange,
}: {
  groupId?: string
  initialTab?: 'anomalies' | 'objective'
  initialGroupId?: string
  initialSubmissionId?: string
  onTabChange?: (tab: 'anomalies' | 'objective') => void
}) {
  const [tab, setTab] = useState<'anomalies' | 'objective'>(initialTab)
  useEffect(() => {
    setTab(initialTab)
  }, [initialTab])

  const { user } = useReviewWorkspace()
  const isSystemAdmin = user.role === 'admin'
  const [selectedGroup, setGroup] = useState(groupId || '')
  const group = groupId || selectedGroup
  const [schoolTag, setSchoolTag] = useState('')
  const [status, setStatus] = useState<string | undefined>('open')
  const [selected, setSelected] = useState<string[]>([])
  const [detailId, setDetailId] = useState('')
  const [resolution, setResolution] = useState('')
  const [bulk, setBulk] = useState(false)
  const [busy, setBusy] = useState(false)
  const [savingRules, setSavingRules] = useState(false)
  const [correctionTarget, setCorrectionTarget] = useState<ExceptionCorrectionTarget | null>(null)
  const [objectiveTarget, setObjectiveTarget] = useState<{ groupId: string; submissionId: string } | null>(null)
  const [resumeOpen, setResumeOpen] = useState(false)
  const [resumeReason, setResumeReason] = useState('')
  const [resuming, setResuming] = useState(false)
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
  })
  const list = useResource<Row[]>(`/exceptions?${queryParams}`, [])
  const configuration = useResource<Record<string, any>>(group ? `/groups/${group}/anomaly-rules` : null, {}, { live: false })
  const details = useResource<any>(detailId ? `/exceptions/${detailId}` : null, null)
  const { message } = App.useApp()

  useEffect(() => {
    form.resetFields()
    if (group) form.setFieldsValue(configuration.data)
  }, [configuration.data, group, form])

  async function refreshExceptionContext() {
    await Promise.all([list.reload(), detailId ? details.reload() : Promise.resolve()])
  }

  async function resolve(ids: string[]) {
    if (!resolution.trim()) {
      message.warning('请填写核查结论')
      return
    }
    setBusy(true)
    try {
      await send('/exceptions/resolve', { ids, resolution })
      setDetailId('')
      setBulk(false)
      setSelected([])
      await list.reload()
      message.success('核查结论已保存')
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function submitBatchResume(batchId: string) {
    if (!resumeReason.trim() || resuming) return
    setResuming(true)
    try {
      await send(`/scan-batches/${batchId}/resume`, { reason: resumeReason.trim() })
      setResumeOpen(false)
      message.success('已恢复该批次扫描')
      await refreshExceptionContext()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setResuming(false)
    }
  }

  const item = details.data?.exception
  const scope = details.data?.context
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

  const hasObjectiveWork = Boolean(!statistics && effectiveGroupId && effectiveSubmissionId)
  const isPairedBatch = scope?.batch_status === 'paired'
  const hasPageWork = Boolean(effectiveGroupId && effectivePageId && !isPairedBatch)
  const hasSubmissionWork = Boolean(effectiveGroupId && effectiveSubmissionId)
  const hasBatchWork = Boolean(effectiveBatchId)
  const canResumeBatch = Boolean(
    hasBatchWork && !isFrozen && !isPurged && scope?.batch_status === 'frozen',
  )
  const missingTargets = Boolean(
    details.data && !effectivePageId && !effectiveSubmissionId && !effectiveBatchId && !effectiveTaskId,
  )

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
            { title: '类型', dataIndex: 'kind', render: value => kinds[value] || value },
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
                <Button
                  onClick={() => {
                    setDetailId(row.id)
                    setResolution(row.resolution || '')
                  }}
                >
                  查看与处理
                </Button>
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
        confirmLoading={busy}
        okButtonProps={{ disabled: !resolution.trim() || details.loading || !!details.error }}
        onOk={() => void resolve([detailId])}
        okText="确认无误并记录结论"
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
                ...(!statistics ? { 考场备注: scope.room } : {}),
                准考证号: scope.candidate_number,
                姓名: scope.student_name,
                类型: kinds[item.kind] || item.kind,
                说明: item.reason,
                原核查结论: item.resolution,
              }).map(([label, value]) => ({ label, children: String(value || '—') }))}
            />

            <div className="exception-actions-panel">
              <div className="exception-actions-head">
                <Space wrap size={6}>
                  <Typography.Text strong>关联业务处理</Typography.Text>
                  <Tag color={isFrozen ? 'blue' : undefined}>{isFrozen ? '题卡已发布锁定' : '题卡未锁定'}</Tag>
                  {isPurged && <Tag color="orange">原卷文件已清理</Tag>}
                  {scope?.batch_status && <Tag>批次：{describeStatus(scope.batch_status)}</Tag>}
                  {scope?.task_status && <Tag>阅卷任务：{describeStatus(scope.task_status)}</Tag>}
                </Space>
                <Button size="small" loading={details.loading} onClick={() => void refreshExceptionContext()}>
                  刷新状态
                </Button>
              </div>

              {isFrozen && (
                <Alert
                  type="info"
                  showIcon
                  message="当前题卡成绩已发布锁定，扫描纠正、客观题改选重批与主观题回评已禁用。"
                  description="如需修改原卷或重新评分，请先在「成绩」中发起成绩复核后再操作。"
                  action={
                    resultsPath && (
                      <Button size="small" href={resultsPath} onClick={() => setDetailId('')}>
                        前往成绩复核
                      </Button>
                    )
                  }
                />
              )}

              {isPurged && (
                <Alert
                  type="warning"
                  showIcon
                  message="该考试的扫描原卷文件已清理，无法纠正原图、补扫换页或重新识别。"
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

              {item?.kind === 'exception' && !isSystemAdmin && (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  若需对教师报告的主观题评分记录发起回评、改分或恢复历史分，请联系系统管理员在「阅卷记录」中处理。
                </Typography.Text>
              )}

              <Space wrap size={8}>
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
                    核查并重批客观题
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
                    答卷补扫 / 换页
                  </Button>
                )}

                {canResumeBatch && (
                  <Button
                    disabled={busy}
                    onClick={() => {
                      setResumeReason(item?.reason || '核查后恢复批次扫描')
                      setResumeOpen(true)
                    }}
                  >
                    恢复该批次扫描
                  </Button>
                )}

                {hasBatchWork && batchScansPath && (
                  <Button href={batchScansPath} onClick={() => setDetailId('')}>
                    {hasPageWork || hasSubmissionWork ? '打开批次纠正台' : '定位到该批次处理'}
                  </Button>
                )}

                {reviewRecordsPath && (
                  <Button type="primary" href={reviewRecordsPath} onClick={() => setDetailId('')}>
                    前往该任务阅卷记录
                  </Button>
                )}

                {correctionPath && (hasPageWork || hasSubmissionWork) && (
                  <a href={correctionPath} target="_blank" rel="noopener noreferrer">
                    在新标签页核对扫描关联
                  </a>
                )}
              </Space>

              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                可直接通过上方按钮修改原卷、客观题选项或跳转阅卷记录；核实无误或处理完成后，在下方记录结论。
              </Typography.Text>
            </div>

            {item.evidence && (
              <Alert
                type="info"
                message="触发依据"
                description={<pre style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{JSON.stringify(item.evidence, null, 2)}</pre>}
              />
            )}
            {details.data.answer_image_url && <AssetImage src={details.data.answer_image_url} />}
            <Tabs
              items={details.data.pages.map((page: Row) => ({
                key: page.id,
                label: `${page.side === 'front' ? '正面' : '背面'} · 序号 ${page.sequence}`,
                children: (
                  <>
                    <Typography.Paragraph>
                      识读选项：
                      {Object.entries(page.selections)
                        .map(([number, answer]) => `第${number}题 ${(answer as string[]).join('、') || '空白'}`)
                        .join('；') || '无客观题记录'}
                    </Typography.Paragraph>
                    <AssetImage src={page.image_url} />
                  </>
                ),
              }))}
            />
          </Space>
        )}
        <div style={{ marginTop: 12 }}>
          <Input.TextArea
            rows={3}
            value={resolution}
            onChange={e => setResolution(e.target.value)}
            placeholder="填写核查结论与处理结果（确认无误或完成上方更正后记录）"
          />
        </div>
      </Modal>

      <Modal
        title={`批量记录核查结论（${selected.length} 条事项）`}
        open={bulk}
        onCancel={() => setBulk(false)}
        confirmLoading={busy}
        okButtonProps={{ disabled: !resolution.trim() }}
        onOk={() => void resolve(selected)}
      >
        <Typography.Paragraph>
          仅批量记录核查结论并结束待核查标记，不会批量修改识读数据或成绩。如需改分或重批，请打开单条记录处理。
        </Typography.Paragraph>
        <Input.TextArea rows={4} value={resolution} onChange={e => setResolution(e.target.value)} placeholder="填写共同的核查结论" />
      </Modal>

      <Modal
        title="恢复该批次扫描"
        open={resumeOpen}
        onCancel={() => !resuming && setResumeOpen(false)}
        confirmLoading={resuming}
        okButtonProps={{ disabled: !resumeReason.trim() || !effectiveBatchId }}
        onOk={() => void submitBatchResume(effectiveBatchId)}
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <Typography.Text type="secondary">
            恢复批次状态后可继续补扫或确认配对入库，本次操作会同步记录原因。
          </Typography.Text>
          <Input.TextArea
            rows={3}
            value={resumeReason}
            disabled={resuming}
            onChange={e => setResumeReason(e.target.value)}
            placeholder="填写恢复扫描批次原因"
          />
        </Space>
      </Modal>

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
