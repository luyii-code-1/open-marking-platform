import { useEffect, useRef, useState } from 'react'
import { Alert, App, Card, Collapse, Form, Input, Modal, Popconfirm, Select, Space, Spin, Tag, Typography, Upload } from 'antd'
import { Table } from './DataTable'
import { Button } from './Button'
import { describeStatus, request, send, useResource, type Row, type Template } from './api'
import { AssetImage } from './components'
import { ErrorNotice } from './EntityTable'
import { LazySheetTrigger } from './LazySheetModal'
import { RegionPicker } from './RegionPicker'
import { ObjectiveCorrection } from './ObjectiveCorrection'
import { AlignmentEditor } from './AlignmentEditor'
import { HierarchyPicker } from './HierarchyPicker'
import { readLocation, examPath, unassignedGrade } from './examNavigation'

export function PageCorrectionModal({
  open,
  page,
  frozen,
  anonymous,
  statistics,
  markTemplate,
  reason,
  onReasonChange,
  onClose,
  onSaved,
}: {
  open: boolean
  page: Row | null
  frozen: boolean
  anonymous: boolean
  statistics: boolean
  markTemplate?: Template
  reason: string
  onReasonChange: (value: string) => void
  onClose: () => void
  onSaved: () => Promise<unknown>
}) {
  const { message } = App.useApp()
  const [candidate, setCandidate] = useState('')
  const [sequence, setSequence] = useState(1)
  const [excluded, setExcluded] = useState(false)
  const [absentMark, setAbsentMark] = useState(false)
  const [markSelections, setMarkSelections] = useState<Record<string, string[]>>({})
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!page) return
    setCandidate(page.candidate_number || '')
    setSequence(page.sequence ?? 1)
    setExcluded(!!page.excluded)
    setAbsentMark(!!page.absent_mark)
    setMarkSelections({})
  }, [page?.id])

  const pendingMarks = page?.external_mark_review as { questions: string[]; absent: boolean } | undefined
  const isDualMismatch = page?.dual_recognition === 'mismatch'
  const editableQuestions =
    (statistics && page?.status === 'recognized') || isDualMismatch
      ? markTemplate?.questions.filter(q => q.type !== 'subjective' && q.regions.some(r => r.page === (page.side === 'front' ? 1 : 2))).map(q => q.id) || []
      : pendingMarks?.questions || []

  async function save() {
    if (!page || busy) return
    setBusy(true)
    try {
      await send(
        `/pages/${page.id}`,
        {
          candidate_number: excluded || anonymous ? undefined : candidate || undefined,
          sequence,
          excluded,
          reason,
          ...(page.side === 'front' && !statistics ? { absent_mark: absentMark } : {}),
          ...(Object.keys(markSelections).length && !excluded ? { selections: markSelections } : {}),
        },
        'PUT',
      )
      message.success('已保存')
      await onSaved()
      onClose()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title="核对页面"
      open={open && !!page}
      onCancel={() => !busy && onClose()}
      confirmLoading={busy}
      maskClosable={!busy}
      closable={!busy}
      keyboard={!busy}
      okButtonProps={{
        disabled:
          busy ||
          frozen ||
          (!excluded && !!pendingMarks?.questions.some(id => !(id in markSelections))),
      }}
      onOk={() => void save()}
    >
      <LazySheetTrigger
        title={page?.side === 'back' ? '背面扫描原图' : '正面扫描原图'}
        buttonLabel="点击全屏查看原卷（支持缩放）"
        pages={page?.image_url ? [{ key: page.id, label: page.side === 'back' ? '背面' : '正面', src: page.image_url }] : []}
      />
      {isDualMismatch && (
        <Alert
          type="warning"
          showIcon
          style={{ marginTop: 12, marginBottom: 8 }}
          message={page?.exception_reason || '云端二次识读与扫描端结果不一致，请核对原图'}
          description="请对照原图确认准考证号与客观题选项，保存后将解除异常状态。"
        />
      )}
      <Collapse
        items={[
          {
            key: 'alignment',
            label: '人工四点定位恢复',
            children: page && (
              <AlignmentEditor
                key={page.id}
                pageId={page.id}
                initialReason={reason}
                onSaved={async updated => {
                  setCandidate(updated.candidate_number || '')
                  setSequence(updated.sequence ?? 1)
                  setExcluded(!!updated.excluded)
                  setAbsentMark(!!updated.absent_mark)
                  setMarkSelections({})
                  onReasonChange(updated.alignment_reason || reason)
                  await onSaved()
                }}
              />
            ),
          },
        ]}
      />
      <Form layout="vertical">
        <Form.Item label="更正说明（选填）" htmlFor="scan-page-reason">
          <Input.TextArea id="scan-page-reason" rows={2} value={reason} disabled={busy} onChange={e => onReasonChange(e.target.value)} />
        </Form.Item>
        {page?.side === 'front' && !anonymous && (
          <Form.Item label="准考证号">
            <Input value={candidate} disabled={busy} onChange={e => setCandidate(e.target.value)} />
          </Form.Item>
        )}
        <Form.Item label="采集序号">
          <Input type="number" min={1} value={sequence} disabled={busy} onChange={e => setSequence(Number(e.target.value))} />
        </Form.Item>
        {page?.side === 'front' && !statistics && (
          <Form.Item label={pendingMarks?.absent ? '核对缺考填涂' : '缺考填涂识读'}>
            <Select
              value={absentMark}
              disabled={busy}
              onChange={setAbsentMark}
              options={[
                { label: '未标缺考', value: false },
                { label: '缺考（监考填涂）', value: true },
              ]}
            />
          </Form.Item>
        )}
        {editableQuestions.map(id => {
          const q = markTemplate?.questions.find(item => item.id === id)
          if (!q) return null
          return (
            <Form.Item key={id} label={`核对第 ${q.number} 题`}>
              <Space wrap>
                <Select
                  mode="multiple"
                  aria-label={`第 ${q.number} 题识读选项`}
                  placeholder="按原图选择"
                  style={{ minWidth: 180 }}
                  disabled={busy}
                  value={markSelections[id] ?? ((statistics && page?.status === 'recognized') || isDualMismatch ? page?.selections?.[id] : undefined)}
                  options={Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ'.slice(0, q.options), value => ({ label: value, value }))}
                  onChange={choices => setMarkSelections(previous => ({ ...previous, [id]: choices }))}
                />
                <Button disabled={busy} onClick={() => setMarkSelections(previous => ({ ...previous, [id]: [] }))}>
                  确认空白
                </Button>
                {markSelections[id]?.length === 0 && <Tag>空白</Tag>}
              </Space>
            </Form.Item>
          )
        })}
        <Form.Item label="页面处置">
          <Select
            value={excluded}
            disabled={busy}
            onChange={setExcluded}
            options={[
              { label: '保留用于配对', value: false },
              { label: '排除本页，保留原图证据', value: true },
            ]}
          />
        </Form.Item>
      </Form>
    </Modal>
  )
}

export function SubmissionCorrectionModal({
  open,
  submission,
  frozen,
  statistics,
  submissionTemplate,
  groupBatches,
  batch,
  onBatchChange,
  batchPages,
  studentName,
  reason,
  onReasonChange,
  onClose,
  onSaved,
}: {
  open: boolean
  submission: Row | null
  frozen: boolean
  statistics: boolean
  submissionTemplate?: Template
  groupBatches: Row[]
  batch: string
  onBatchChange: (id: string) => void
  batchPages: Row[]
  studentName: (row?: Row | null) => string
  reason: string
  onReasonChange: (value: string) => void
  onClose: () => void
  onSaved: (updated?: Row) => Promise<unknown>
}) {
  const { message } = App.useApp()
  const [question, setQuestion] = useState('')
  const [regions, setRegions] = useState('[]')
  const [asset, setAsset] = useState('')
  const [replacement, setReplacement] = useState('')
  const [replacementBack, setReplacementBack] = useState('')
  const [face, setFace] = useState('1')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!submission) return
    setQuestion('')
    setAsset('')
    setRegions('[]')
    setReplacement('')
    setReplacementBack('')
    setFace('1')
  }, [submission?.id])

  async function act(callback: () => Promise<Row | undefined>) {
    setBusy(true)
    try {
      const updated = await callback()
      message.success('已保存')
      await onSaved(updated)
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const currentBatch = groupBatches.find(b => b.id === batch)
  const batchPicker = (
    <Select
      aria-label="扫描记录"
      placeholder="选择扫描记录"
      style={{ width: 260 }}
      value={currentBatch ? batch : undefined}
      options={groupBatches.map(b => ({
        label: `${statistics ? '批次' : b.room || '未记考场'} · ${describeStatus(b.status)} · ${b.id.slice(0, 8)}`,
        value: b.id,
      }))}
      onChange={id => {
        setReplacement('')
        setReplacementBack('')
        onBatchChange(id)
      }}
    />
  )

  return (
    <Modal
      width={760}
      title={`补扫与答题区域更正${submission ? ` · ${[studentName(submission), submission.candidate_number].filter(Boolean).join('（')}${studentName(submission) ? '）' : ''}` : ''}`}
      open={open && !!submission}
      maskClosable={!busy}
      closable={!busy}
      keyboard={!busy}
      onCancel={() => !busy && onClose()}
      footer={<Button disabled={busy} onClick={onClose}>关闭</Button>}
    >
      <Space direction="vertical" style={{ width: '100%' }}>
        {frozen && <Alert type="info" showIcon message="当前题卡成绩已发布锁定，不可写入补扫或区域修改。" />}
        <Input.TextArea
          rows={2}
          value={reason}
          disabled={busy || frozen}
          onChange={e => onReasonChange(e.target.value)}
          aria-label="补扫与更正原因"
          placeholder="补扫与更正说明（选填）"
        />
        <Space wrap>
          补扫页来源 {batchPicker}
          {!currentBatch && <Typography.Text type="secondary">请先选择包含补扫页面的扫描记录</Typography.Text>}
        </Space>
        {submission?.status === 'absent' && !submission.pages.length && (
          <Card size="small" title="误记缺考：补齐整卷并恢复实考">
            <Space wrap>
              <Select
                style={{ width: 260 }}
                placeholder="补扫正面"
                disabled={frozen || busy}
                value={replacement || undefined}
                onChange={setReplacement}
                options={batchPages
                  .filter(p => p.status === 'recognized' && !p.excluded && p.side === 'front')
                  .map(p => ({ label: `正面 · 序号 ${p.sequence}${p.candidate_number ? ' · 考号 ' + p.candidate_number : ''}`, value: p.id }))}
              />
              {submissionTemplate?.sides === 2 && (
                <Select
                  style={{ width: 260 }}
                  placeholder="补扫背面"
                  disabled={frozen || busy}
                  value={replacementBack || undefined}
                  onChange={setReplacementBack}
                  options={batchPages
                    .filter(p => p.status === 'recognized' && !p.excluded && p.side === 'back')
                    .map(p => ({ label: `背面 · 序号 ${p.sequence}`, value: p.id }))}
                />
              )}
              <Button
                disabled={frozen || !replacement || (submissionTemplate?.sides === 2 && !replacementBack)}
                loading={busy}
                onClick={() =>
                  void act(async () =>
                    send<Row>(`/submissions/${submission.id}/attach-pages`, {
                      page_ids: [replacement, ...(submissionTemplate?.sides === 2 ? [replacementBack] : [])],
                      reason,
                    }),
                  )
                }
              >
                补齐整卷并恢复实考
              </Button>
            </Space>
          </Card>
        )}
        {submission && submission.status === 'ready' && (
          <ObjectiveCorrection key={submission.id} submissionId={submission.id} reason={reason} onSaved={async () => { await onSaved() }} />
        )}
        {!!submission?.pages.length && (
          <Space wrap>
            <Select
              value={face}
              disabled={frozen || busy}
              onChange={value => {
                setFace(value)
                setReplacement('')
              }}
              options={[
                { label: '替换正面', value: '1' },
                ...(submissionTemplate?.sides === 2 || submission.pages.length > 1 ? [{ label: '替换背面', value: '2' }] : []),
              ]}
            />
            <Select
              placeholder="从所选批次选择补扫页"
              style={{ width: 320 }}
              disabled={frozen || busy}
              value={replacement || undefined}
              onChange={setReplacement}
              options={batchPages
                .filter(p => p.status === 'recognized' && !p.excluded && p.side === (face === '1' ? 'front' : 'back'))
                .map(p => ({
                  label: `${p.side === 'front' ? '正面' : '背面'} · 序号 ${p.sequence}${p.candidate_number ? ' · 考号 ' + p.candidate_number : ''}`,
                  value: p.id,
                }))}
            />
            <Button
              disabled={frozen || !replacement}
              loading={busy}
              onClick={() =>
                void act(async () => {
                  const updated = await send<Row>(`/submissions/${submission.id}/replace-page`, {
                    page: Number(face),
                    page_id: replacement,
                    reason,
                  })
                  setReplacement('')
                  return updated
                })
              }
            >
              确认替换
            </Button>
          </Space>
        )}
        {!statistics && (
          <>
            <Select
              placeholder="选择需重新评阅的主观题"
              style={{ width: '100%' }}
              disabled={frozen || busy}
              value={question || undefined}
              onChange={qid => {
                setQuestion(qid)
                const q = submissionTemplate?.questions.find(item => item.id === qid)
                const targetPage = q?.regions?.[0]?.page
                if (targetPage) setFace(String(targetPage))
                const existing = submission?.region_overrides?.[qid]?.regions
                setRegions(JSON.stringify(existing || []))
              }}
              options={submissionTemplate?.questions.filter(q => q.type === 'subjective').map(q => ({ label: `第${q.number}题`, value: q.id }))}
            />
            {question && submission?.pages[Number(face) - 1] && (
              <RegionPicker
                src={`/api/v1/pages/${submission.pages[Number(face) - 1]}/image`}
                width={submissionTemplate?.paper === 'A3' ? 420 : 210}
                page={Number(face)}
                regions={JSON.parse(regions)}
                onChange={value => {
                  setRegions(JSON.stringify(value))
                  setAsset('')
                }}
              />
            )}
            <Upload
              accept="image/*"
              showUploadList={false}
              disabled={frozen || busy}
              beforeUpload={async file => {
                const data = new FormData()
                data.append('file', file)
                try {
                  const value = await request<Row>('/assets', { method: 'POST', body: data })
                  setAsset(value.id)
                  message.success('特殊卷图片已上传')
                } catch (e) {
                  message.error((e as Error).message)
                }
                return false
              }}
            >
              <Button disabled={frozen || busy}>上传彩色作答图片</Button>
            </Upload>
            <Button
              type="primary"
              disabled={frozen || !question}
              loading={busy}
              onClick={() =>
                void act(async () =>
                  send<Row>(
                    `/submissions/${submission!.id}/regions/${question}`,
                    { reason, ...(asset ? { asset_id: asset } : { regions: JSON.parse(regions) }) },
                    'PUT',
                  ),
                )
              }
            >
              保存区域 / 图片并重新派发
            </Button>
          </>
        )}
      </Space>
    </Modal>
  )
}

export type ExceptionCorrectionTarget = {
  mode: 'page' | 'submission'
  groupId: string
  batchId?: string
  pageId?: string
  submissionId?: string
  initialReason?: string
}

export function ExceptionCorrectionModal({
  target,
  onClose,
  onSaved,
}: {
  target: ExceptionCorrectionTarget | null
  onClose: () => void
  onSaved: () => Promise<unknown>
}) {
  const groupId = target?.groupId || ''
  const groups = useResource<Row[]>(target ? '/groups' : null, [])
  const templates = useResource<Template[]>(target ? '/templates' : null, [])
  const subjects = useResource<Row[]>(target ? '/subjects' : null, [])
  const batches = useResource<Row[]>(groupId ? `/scan-batches?group_id=${encodeURIComponent(groupId)}` : null, [])
  const card = groups.data.find(g => g.id === groupId)
  const subject = subjects.data.find(s => s.id === card?.subject_id)
  const frozen = !!card?.frozen
  const activeTemplate = templates.data.find(t => t.id === card?.template_id)
  const anonymous = !!card?.statistics_group || activeTemplate?.candidate_enabled === false
  const statistics = anonymous || !!card?.statistics_mode
  const groupBatches = batches.data.filter(b => b.group_id === groupId)

  const [selectedBatch, setSelectedBatch] = useState(target?.batchId || '')
  const [reason, setReason] = useState(target?.initialReason || '')

  useEffect(() => {
    if (!target) return
    setReason(target.initialReason || '')
    setSelectedBatch(target.batchId || '')
  }, [target?.mode, target?.groupId, target?.batchId, target?.pageId, target?.submissionId])

  useEffect(() => {
    if (!target || !batches.loaded) return
    if (selectedBatch && groupBatches.some(b => b.id === selectedBatch)) return
    const preferred =
      (target.batchId && groupBatches.find(b => b.id === target.batchId)) ||
      groupBatches.find(b => b.status === 'frozen') ||
      groupBatches.find(b => b.status !== 'paired') ||
      groupBatches.at(-1)
    if (preferred) setSelectedBatch(preferred.id)
  }, [target, batches.loaded, batches.data, selectedBatch])

  const effectiveBatch = target?.mode === 'page' ? (target.batchId || selectedBatch) : selectedBatch
  const pages = useResource<Row[]>(target && effectiveBatch ? `/scan-batches/${effectiveBatch}/pages` : null, [])
  const submissions = useResource<Row[]>(
    target?.mode === 'submission' && groupId ? `/submissions?group_id=${encodeURIComponent(groupId)}` : null,
    [],
  )
  const students = useResource<Row[]>(
    target?.mode === 'submission' && !anonymous ? '/students' : null,
    [],
  )

  const pageObj = target?.mode === 'page' && target.pageId ? pages.data.find(p => p.id === target.pageId) || null : null
  const submissionObj =
    target?.mode === 'submission' && target.submissionId
      ? submissions.data.find(s => s.id === target.submissionId) || null
      : null
  const markTemplate = templates.data.find(t => t.id === groupBatches.find(b => b.id === pageObj?.batch_id)?.template_id) || activeTemplate
  const submissionTemplate = templates.data.find(t => t.id === submissionObj?.template_id) || activeTemplate

  const studentName = (row?: Row | null) => {
    if (!row) return ''
    return row.student_snapshot?.name || students.data.find(s => s.id === row.student_id || s.candidate_number === row.candidate_number)?.name || ''
  }

  const loading =
    !!target &&
    (groups.loading ||
      templates.loading ||
      batches.loading ||
      (target.mode === 'page' && !!effectiveBatch && pages.loading) ||
      (target.mode === 'submission' && submissions.loading))

  const error = groups.error || templates.error || batches.error || pages.error || submissions.error || students.error

  if (target?.mode === 'page' && pageObj) {
    return (
      <PageCorrectionModal
        open
        page={pageObj}
        frozen={frozen}
        anonymous={anonymous}
        statistics={statistics}
        markTemplate={markTemplate}
        reason={reason}
        onReasonChange={setReason}
        onClose={onClose}
        onSaved={async () => {
          await Promise.all([pages.reload(), batches.reload(), onSaved()])
        }}
      />
    )
  }

  if (target?.mode === 'submission' && submissionObj) {
    return (
      <SubmissionCorrectionModal
        open
        submission={submissionObj}
        frozen={frozen}
        statistics={statistics}
        submissionTemplate={submissionTemplate}
        groupBatches={groupBatches}
        batch={selectedBatch}
        onBatchChange={setSelectedBatch}
        batchPages={pages.data.filter(p => p.batch_id === selectedBatch)}
        studentName={studentName}
        reason={reason}
        onReasonChange={setReason}
        onClose={onClose}
        onSaved={async () => {
          await Promise.all([submissions.reload(), pages.reload(), batches.reload(), onSaved()])
        }}
      />
    )
  }

  const fallbackPath =
    subject && card
      ? examPath({
          projectId: subject.project_id,
          subjectId: subject.id,
          gradeId: card.grade_id || unassignedGrade,
          groupId: card.id,
          section: 'scans',
          scanTab: 'correct',
          correction: { batchId: target?.batchId, pageId: target?.pageId, submissionId: target?.submissionId },
        })
      : undefined

  return (
    <Modal
      title={target?.mode === 'page' ? '核对页面' : '答卷补扫与更正'}
      open={!!target}
      onCancel={onClose}
      footer={<Button onClick={onClose}>关闭</Button>}
    >
      <ErrorNotice error={error} />
      {loading ? (
        <div className="workspace-loading">
          <Spin />
        </div>
      ) : (
        <Alert
          type="warning"
          showIcon
          message={target?.mode === 'page' ? '未找到对应扫描页，可能已被清理或所属批次不可用' : '未找到对应答卷记录，可能已被清理或重建'}
          action={
            fallbackPath && (
              <Button size="small" href={fallbackPath}>
                前往纠正与补扫
              </Button>
            )
          }
        />
      )}
    </Modal>
  )
}

export function Corrections({
  groupId,
  selectedGroup: externalGroup,
  onGroupChange,
  selectedBatch: externalBatch,
  onBatchChange,
  onOpenCapture,
}: {
  groupId?: string
  selectedGroup?: string
  onGroupChange?: (id: string) => void
  selectedBatch?: string
  onBatchChange?: (id: string) => void
  onOpenCapture?: (batchId: string) => void
}) {
  const groups = useResource<Row[]>('/groups', [])
  const templates = useResource<Template[]>('/templates', [])
  const students = useResource<Row[]>('/students', [])
  const [localGroup, setLocalGroup] = useState(groupId || externalGroup || '')
  const group = groupId || (externalGroup ?? localGroup)
  const [localBatch, setLocalBatch] = useState(externalBatch || '')
  const batch = externalBatch ?? localBatch
  const [page, setPage] = useState<Row | null>(null)
  const [submission, setSubmission] = useState<Row | null>(null)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const autoOpenedTarget = useRef('')

  const batches = useResource<Row[]>(group ? `/scan-batches?group_id=${encodeURIComponent(group)}` : null, [])
  const card = groups.data.find(g => g.id === group)
  const frozen = !!card?.frozen
  const activeTemplate = templates.data.find(t => t.id === card?.template_id)
  const anonymous = !!card?.statistics_group || activeTemplate?.candidate_enabled === false
  const statistics = anonymous || !!card?.statistics_mode
  const pages = useResource<Row[]>(batch ? `/scan-batches/${batch}/pages` : null, [])
  const submissions = useResource<Row[]>(group && !anonymous ? `/submissions?group_id=${group}` : null, [])
  const { message } = App.useApp()
  const subjects = useResource<Row[]>(card ? '/subjects' : null, [])
  const subject = subjects.data.find(s => s.id === card?.subject_id)
  const groupBatches = batches.data.filter(b => b.group_id === group)
  const markTemplate = templates.data.find(t => t.id === groupBatches.find(b => b.id === page?.batch_id)?.template_id)
  const currentBatch = groupBatches.find(b => b.id === batch)
  const batchPages = pages.data.filter(p => p.batch_id === batch)

  function setGroup(id: string) {
    setLocalGroup(id)
    onGroupChange?.(id)
  }
  function chooseBatch(id: string) {
    setLocalBatch(id)
    onBatchChange?.(id)
  }

  const location = readLocation(window.location.hash)
  const target = groupId && location.groupId === groupId ? location.correction : undefined
  const targetBatchId = target?.batchId
  useEffect(() => {
    if (targetBatchId && groupBatches.some(b => b.id === targetBatchId)) chooseBatch(targetBatchId)
  }, [groupId, targetBatchId, batches.loaded])

  useEffect(() => {
    if (!group || !batches.loaded) return
    if (batch && groupBatches.some(b => b.id === batch)) return
    if (targetBatchId && groupBatches.some(b => b.id === targetBatchId)) return
    const preferred = groupBatches.find(b => b.status === 'frozen') || groupBatches.find(b => b.status !== 'paired') || groupBatches.at(-1)
    if (preferred) chooseBatch(preferred.id)
  }, [group, batches.loaded, batches.data, batch])

  const targetPage = target?.pageId ? batchPages.find(p => p.id === target.pageId && currentBatch?.id === targetBatchId) : undefined
  const targetAnswer = target?.submissionId ? submissions.data.find(row => row.id === target.submissionId && row.group_id === group) : undefined

  useEffect(() => {
    if (!target) {
      autoOpenedTarget.current = ''
      return
    }
    const key = `${groupId || ''}:${target.batchId || ''}:${target.pageId || ''}:${target.submissionId || ''}`
    if (autoOpenedTarget.current === key) return
    if (target.pageId && targetPage) {
      autoOpenedTarget.current = key
      setPage(targetPage)
    } else if (!target.pageId && target.submissionId && targetAnswer) {
      autoOpenedTarget.current = key
      setSubmission(targetAnswer)
    }
  }, [groupId, target?.batchId, target?.pageId, target?.submissionId, targetPage, targetAnswer])

  const studentName = (row?: Row | null) => {
    if (!row) return ''
    return row.student_snapshot?.name || students.data.find(s => s.id === row.student_id || s.candidate_number === row.candidate_number)?.name || ''
  }

  const submissionTemplate = templates.data.find(t => t.id === submission?.template_id)
  const batchPicker = (
    <Select
      aria-label="扫描记录"
      placeholder="选择扫描记录"
      style={{ width: 260 }}
      value={currentBatch ? batch : undefined}
      options={groupBatches.map(b => ({
        label: `${statistics ? '批次' : b.room || '未记考场'} · ${describeStatus(b.status)} · ${b.id.slice(0, 8)}`,
        value: b.id,
      }))}
      onChange={chooseBatch}
    />
  )

  async function reloadAll() {
    await Promise.all([pages.reload(), submissions.reload(), batches.reload(), groups.reload()])
  }

  async function act(callback: () => Promise<unknown>) {
    setBusy(true)
    try {
      await callback()
      message.success('已保存')
      await reloadAll()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const [selectedSubIds, setSelectedSubIds] = useState<string[]>([])
  const deletableSubs = submissions.data.filter(row => !row.has_marks)

  useEffect(() => {
    const validIds = new Set(deletableSubs.map(row => row.id))
    setSelectedSubIds(prev => {
      const next = prev.filter(id => validIds.has(id))
      return next.length === prev.length ? prev : next
    })
  }, [submissions.data])

  async function batchDeleteSubmissions(ids: string[]) {
    if (!group || !ids.length || busy || frozen) return
    setBusy(true)
    try {
      const res = await send<{ deleted_count?: number }>(`/groups/${group}/submissions/batch-delete`, {
        submission_ids: ids,
        reason: reason.trim() || '管理端批量删除已入库答卷用于重扫',
      })
      message.success(`已删除 ${res?.deleted_count ?? ids.length} 份已入库答卷，可重新扫描`)
      setSelectedSubIds([])
      await reloadAll()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function pairCurrentBatch() {
    if (!batch || busy) return
    setBusy(true)
    try {
      await send(`/scan-batches/${batch}/pair`)
      message.success('配对已确认，答卷已入库')
      await reloadAll()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const error = groups.error || batches.error || templates.error || students.error || pages.error || submissions.error
  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <ErrorNotice error={error} retry={reloadAll} />
      {frozen && (
        <Alert
          type="info"
          showIcon
          message={
            statistics
              ? '收集已结束。可在统计结果页恢复收集后更正答卷。'
              : '当前题卡成绩已发布，扫描纠正与补扫已锁定。如需更正考号、客观题或补扫，请先发起成绩复核。'
          }
          action={
            subject &&
            card && (
              <Button href={examPath({ projectId: subject.project_id, subjectId: subject.id, gradeId: card.grade_id || unassignedGrade, groupId: card.id, section: 'results' })}>
                {statistics ? '查看统计结果' : '前往成绩复核'}
              </Button>
            )
          }
        />
      )}
      {target && (
        <Alert
          type="info"
          showIcon
          message="异常关联记录"
          description={
            <Space wrap>
              {targetPage && <Button onClick={() => setPage(targetPage)}>核对扫描页 · {targetPage.candidate_number || '考号未识别'}</Button>}
              {targetAnswer && <Button onClick={() => setSubmission(targetAnswer)}>核对答卷 · {targetAnswer.candidate_number || '考号未识别'}</Button>}
              {!targetPage &&
                !targetAnswer &&
                (pages.loading || submissions.loading || batches.loading ? '正在查找关联记录…' : '可在下方按扫描记录查看原卷。')}
            </Space>
          }
        />
      )}
      <Card
        title="扫描纠正与特殊卷"
        extra={
          <Space>
            {onOpenCapture && currentBatch && <Button onClick={() => onOpenCapture(currentBatch.id)}>查看批次详情</Button>}
            <Button onClick={reloadAll}>刷新</Button>
          </Space>
        }
      >
        <Space wrap>
          {!groupId && (
            <HierarchyPicker
              value={group}
              statisticsUnits
              onChange={value => {
                setGroup(value)
                chooseBatch('')
              }}
            />
          )}
          {batchPicker}
          <Input placeholder="操作说明（选填）" style={{ width: 320 }} value={reason} onChange={e => setReason(e.target.value)} />
          <Button disabled={!currentBatch || frozen || currentBatch.status === 'paired'} loading={busy} onClick={() => void act(() => send(`/scan-batches/${batch}/resume`, { reason }))}>
            恢复该批次扫描
          </Button>
          {currentBatch && currentBatch.status !== 'paired' && currentBatch.status !== 'frozen' && batchPages.length > 0 && !frozen && (
            <Popconfirm
              title="确认本批次页面数量与正反面顺序正确？"
              description={anonymous ? '确认后的每张完整题卡计为一份。' : statistics ? '将页面配对并按准考证号关联考生。' : '按本批次题卡和考场配对并关联考生入库。'}
              onConfirm={pairCurrentBatch}
            >
              <Button type="primary" loading={busy}>
                确认配对并入库
              </Button>
            </Popconfirm>
          )}
          {!groupId && frozen && subject && card && (
            <Button href={examPath({ projectId: subject.project_id, subjectId: subject.id, gradeId: card.grade_id || unassignedGrade, groupId: card.id, section: 'results' })}>
              {statistics ? '查看统计结果' : '前往成绩复核'}
            </Button>
          )}
          {card?.scan_close && !card.frozen && (
            <Button
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  await send(`/groups/${group}/reopen`, { reason, scan_only: true })
                  await groups.reload()
                })
              }
            >
              重新开放扫描
            </Button>
          )}
        </Space>
      </Card>
      {currentBatch && (
        <Card title={`采集页面 · ${statistics ? currentBatch.id.slice(0, 8) : currentBatch.room || '未记考场'}（${describeStatus(currentBatch.status)}）`}>
          <Table
            rowKey="id"
            dataSource={batchPages}
            loading={pages.loading}
            columns={[
              { title: '面', dataIndex: 'side', render: v => (v === 'back' ? '背面' : '正面') },
              { title: '序号', dataIndex: 'sequence' },
              ...(!anonymous
                ? [
                    { title: '考号', dataIndex: 'candidate_number', render: (v: string) => v || '未识别' },
                    { title: '姓名', render: (_: unknown, row: Row) => studentName(row) || '—' },
                  ]
                : []),
              {
                title: '状态',
                dataIndex: 'status',
                render: v => <Tag color={['error', 'exception', 'quarantined'].includes(v) ? 'orange' : v === 'recognized' ? 'green' : undefined}>{describeStatus(v)}</Tag>,
              },
              { title: '已排除', dataIndex: 'excluded', render: value => (value ? '是' : '否') },
              {
                title: '操作',
                render: (_: unknown, row: Row) => (
                  <Button disabled={frozen} onClick={() => setPage(row)}>
                    核对并纠正
                  </Button>
                ),
              },
            ]}
          />
        </Card>
      )}
      {group && !anonymous && (
        <Card
          title="答卷与补扫"
          extra={
            !frozen && submissions.data.length > 0 && (
              <Space wrap>
                <Popconfirm
                  title={`确认删除已选的 ${selectedSubIds.length} 份已入库答卷？`}
                  description="仅支持删除尚未发生主观题批阅的答卷。删除后可重新扫描该生题卡，操作将记入审计日志。"
                  okButtonProps={{ danger: true, loading: busy }}
                  disabled={!selectedSubIds.length || busy}
                  onConfirm={() => void batchDeleteSubmissions(selectedSubIds)}
                >
                  <Button danger disabled={!selectedSubIds.length || busy}>
                    批量删除已选{selectedSubIds.length ? ` (${selectedSubIds.length})` : ''}
                  </Button>
                </Popconfirm>
                {deletableSubs.length > 0 && (
                  <Popconfirm
                    title={`确认清空本题卡全部 ${deletableSubs.length} 份未批阅已入库答卷？`}
                    description="已发生主观题批阅的答卷不会被删除。清空后可直接重新扫描整批题卡。"
                    okButtonProps={{ danger: true, loading: busy }}
                    disabled={busy}
                    onConfirm={() => void batchDeleteSubmissions(deletableSubs.map(r => r.id))}
                  >
                    <Button danger disabled={busy}>
                      删除全部未批阅答卷 ({deletableSubs.length})
                    </Button>
                  </Popconfirm>
                )}
              </Space>
            )
          }
        >
          <Table
            rowKey="id"
            dataSource={submissions.data}
            loading={submissions.loading}
            searchText={row => studentName(row)}
            rowSelection={
              frozen
                ? undefined
                : {
                    selectedRowKeys: selectedSubIds,
                    onChange: keys => setSelectedSubIds(keys.map(String)),
                    getCheckboxProps: row => ({ disabled: !!row.has_marks || busy }),
                  }
            }
            columns={[
              { title: '考号', dataIndex: 'candidate_number' },
              { title: '姓名', render: (_: unknown, row) => studentName(row) || '—' },
              {
                title: '状态',
                dataIndex: 'status',
                render: v => <Tag color={v === 'absent' ? 'orange' : 'green'}>{statistics ? (v === 'absent' ? '待核查' : '已入库') : v === 'absent' ? '缺考' : '实考'}</Tag>,
              },
              {
                title: '主观题批阅',
                dataIndex: 'has_marks',
                render: (v, row) => (v ? <Tag color="blue">已批阅 ({row.mark_count || 1})</Tag> : <Tag>未批阅</Tag>),
              },
              {
                title: '操作',
                render: (_: unknown, row: Row) => (
                  <Space wrap>
                    <Button disabled={frozen} onClick={() => setSubmission(row)}>
                      补扫 / 特殊卷
                    </Button>
                    {!statistics && (
                      <Popconfirm
                        title={row.status === 'absent' ? '将此卷更正为实考？' : '确认将此卷标为缺考？'}
                        description={
                          <>
                            <p>出勤变化会使旧评分失效，原始记录保留。</p>
                            <label>
                              更正原因
                              <Input.TextArea rows={2} value={reason} onChange={e => setReason(e.target.value)} />
                            </label>
                          </>
                        }
                        okButtonProps={{ disabled: busy || frozen }}
                        onConfirm={() => void act(() => send(`/submissions/${row.id}/attendance`, { absent: row.status !== 'absent', reason }, 'PUT'))}
                      >
                        <Button disabled={frozen}>{row.status === 'absent' ? '更正为实考' : '更正为缺考'}</Button>
                      </Popconfirm>
                    )}
                    {!frozen && !row.has_marks && (
                      <Popconfirm
                        title={`确认删除 ${row.candidate_number || ''} 的已入库答卷用于重扫？`}
                        description="删除后可重新扫描该生题卡。"
                        okButtonProps={{ danger: true, loading: busy }}
                        onConfirm={() => void batchDeleteSubmissions([row.id])}
                      >
                        <Button danger disabled={busy}>
                          删除重扫
                        </Button>
                      </Popconfirm>
                    )}
                  </Space>
                ),
              },
            ]}
          />
        </Card>
      )}

      <PageCorrectionModal
        open={!!page}
        page={page}
        frozen={frozen}
        anonymous={anonymous}
        statistics={statistics}
        markTemplate={markTemplate}
        reason={reason}
        onReasonChange={setReason}
        onClose={() => setPage(null)}
        onSaved={reloadAll}
      />

      <SubmissionCorrectionModal
        open={!!submission}
        submission={submission}
        frozen={frozen}
        statistics={statistics}
        submissionTemplate={submissionTemplate}
        groupBatches={groupBatches}
        batch={batch}
        onBatchChange={chooseBatch}
        batchPages={batchPages}
        studentName={studentName}
        reason={reason}
        onReasonChange={setReason}
        onClose={() => setSubmission(null)}
        onSaved={async updated => {
          if (updated) setSubmission(updated)
          await reloadAll()
        }}
      />
    </Space>
  )
}
