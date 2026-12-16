import { useEffect, useRef, useState } from 'react'
import {
  ArrowLeftOutlined, ArrowRightOutlined, AuditOutlined, CheckCircleOutlined, DeleteOutlined,
  CopyOutlined, ExpandOutlined, FileOutlined, FileSearchOutlined, IdcardOutlined, InfoCircleOutlined,
  PictureOutlined, ReloadOutlined, SaveOutlined, ScanOutlined, ScissorOutlined, ZoomInOutlined, ZoomOutOutlined,
} from '@ant-design/icons'
import { Alert, App, Card, Drawer, Empty, Form, Input, Modal, Radio, Segmented, Select, Space, Spin, Tag, Tooltip, Typography } from 'antd'
import { Button } from './Button'
import { describeCandidateMatch, type SnapshotIndex } from './ScanDesk'
import { scannerCall } from './scanner-bridge'
import { isPaperCompleteForUpload, paperFaces, type DeskFace, type DeskPaper, type ScanQuestion } from './scannerWorkflow'
import { ScannerRecognition } from './ScannerRecognition'

type Group = {
  id: string
  template: {
    candidate_length?: number
    questions?: ScanQuestion[]
  }
}
type Answer = {
  id: string
  batch_id: string
  editable: boolean
  candidate?: string
  absent?: boolean | null
  sides: { id: string }[]
}
type ReviewProps = {
  reviewApi: boolean
  scopeKey: string
  paper: DeskPaper
  group: Group
  rosterByNumber: SnapshotIndex
  anonymous: boolean
  attendance: boolean
  online: boolean
  legacy: boolean
  locked: boolean
  excludeFaceOnly: boolean
  onExclude: (paper: DeskPaper, face: DeskFace) => Promise<void>
  onOverwrite?: (paper: DeskPaper) => void
  action: (method: string, args: Record<string, unknown>) => Promise<unknown>
}
type DrawerProps = ReviewProps & {
  papers: DeskPaper[]
  onSelect: (id: string) => void
  onClose: () => void
}

function PageImage({ face, view, zoom, online }: { face: DeskFace; view: 'original' | 'corrected'; zoom: number; online: boolean }) {
  const [image, setImage] = useState<{ url: string; corrected: boolean }>()
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    setImage(undefined); setError('')
    const cloud = face.local_file_available === false
    if (!cloud || online && face.synced && face.review_editable !== undefined) {
      scannerCall<{ url: string; corrected: boolean }>('originalPage', { batch_id: face.batch_id, page_id: face.id, view, cloud })
        .then(result => { if (active) setImage(result) })
        .catch(reason => { if (active) setError(reason.message) })
    }
    return () => { active = false }
  }, [face.batch_id, face.id, face.local_file_available, face.synced, face.review_editable, online, view])
  if (face.local_file_available === false && !(online && face.synced && face.review_editable !== undefined)) return <Empty description="本机未保留此面图像" />
  if (error) return <Alert type="warning" showIcon message={error} />
  if (!image) return <Spin aria-label="正在读取答卷图像" />
  return <>
    {view === 'corrected' && !image.corrected && <Tag icon={<PictureOutlined />}>当前显示扫描原图</Tag>}
    <img src={image.url} alt={image.corrected ? '自动校正图' : '扫描原图'} style={{ width: zoom + '%' }} />
  </>
}

function CutPreview({ face, group, onClose }: { face: DeskFace; group: Group; onClose: () => void }) {
  const options = (group.template.questions || [])
    .filter(q => q.regions.some(r => r.page === (face.side === 'front' ? 1 : 2)))
    .map(q => ({ value: q.id, label: '第 ' + q.number + ' 题' }))
  const [question, setQuestion] = useState(options[0]?.value || '')
  const [result, setResult] = useState<{ question: string; url?: string; error?: string }>()
  useEffect(() => {
    let active = true
    scannerCall('preview', { batch_id: face.batch_id, page_id: face.id, question_id: question })
      .then(data => { if (active) setResult({ question, url: data.url }) })
      .catch(reason => { if (active) setResult({ question, error: reason.message }) })
    return () => { active = false }
  }, [face.batch_id, face.id, question])
  return <Modal title={<Space><ScissorOutlined />切题预览</Space>} open onCancel={onClose} footer={null} width="min(880px, 92vw)">
    <Select aria-label="查看整页或切题" value={question} options={[{ value: '', label: '整页原图' }, ...options]}
      onChange={setQuestion} style={{ width: '100%', marginBottom: 12 }} />
    {result?.question !== question ? <Spin /> : result.error ? <Alert type="warning" showIcon message={result.error} />
      : <img style={{ width: '100%', height: 'auto' }} src={result.url} alt={question ? '本地切题预览' : '扫描原图预览'} />}
  </Modal>
}

function PaperReview({ paper, group, scopeKey, rosterByNumber, anonymous, attendance, online, reviewApi, legacy, locked, action, onExclude, onOverwrite, excludeFaceOnly, nextBlocked }: ReviewProps & {
  nextBlocked: () => void
}) {
  const { message, modal } = App.useApp()
  const [side, setSide] = useState(paper.front ? 'front' : 'back')
  const [view, setView] = useState<'original' | 'corrected'>('corrected')
  const [zoom, setZoom] = useState(100)
  const [preview, setPreview] = useState(false)
  const [answer, setAnswer] = useState<Answer>()
  const [reviewError, setReviewError] = useState('')
  const [candidate, setCandidate] = useState('')
  const [absent, setAbsent] = useState<boolean | null>(null)
  const mounted = useRef(false)
  const faces = paperFaces(paper)
  const face = faces.find(item => item.side === side) || faces[0]
  const front = paper.front
  const editable = paper.stage_group !== 'uploaded' && !anonymous && !!front && (!reviewApi || front.review_editable === undefined) && (front.editable ?? (legacy && !front.synced && front.status !== 'excluded'))
  const batchId = front?.batch_id
  const frontId = front?.id
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    let active = true
    setAnswer(undefined)
    setReviewError('')
    if (editable && frontId && batchId) {
      scannerCall<Answer[]>('pageReview', { batch_id: batchId }).then(rows => {
        if (!active) return
        const record = rows.find(row => row.sides.some(item => item.id === frontId))
        setAnswer(record)
        setCandidate(record?.candidate || '')
        setAbsent(record?.absent ?? null)
      }).catch(reason => { if (active) setReviewError(reason.message) })
    }
    return () => { active = false }
  }, [editable, batchId, frontId])

  const entry = rosterByNumber.get(candidate)
  const matchingFace = candidate === front?.candidate ? front : undefined
  const identity = describeCandidateMatch(candidate, group.template.candidate_length,
    entry?.name || matchingFace?.student_name, entry ? entry.in_roster !== false : matchingFace?.in_roster ?? matchingFace?.roster_matched,
    entry === null || !!matchingFace?.ambiguous_number)
  const canSave = editable && answer?.editable && !locked &&
    identity.kind !== 'invalid' && (!attendance || absent !== null)

  async function save(advance: boolean) {
    if (!answer || !canSave) return
    const rows = await action('correctAnswer', {
      batch_id: answer.batch_id, page_id: answer.id, candidate_number: candidate, absent: attendance ? absent : false,
    })
    if (!Array.isArray(rows) || !mounted.current) return
    const updated = (rows as Answer[]).find(row => row.id === answer.id)
    setAnswer(updated)
    if (updated) {
      setCandidate(updated.candidate || '')
      setAbsent(updated.absent ?? null)
    }
    message.success('本张核对结果已保存')
    if (advance) nextBlocked()
  }

  const confirmFaceAction = (method: string, title: string, okText: string, content?: string) => {
    if (!face) return
    modal.confirm({
      title, content, okText, okButtonProps: { danger: method === 'exclude' },
      onOk: () => method === 'exclude' ? onExclude(paper, face) : action(method, { batch_id: face.batch_id, page_id: face.id }),
    })
  }

  const sheetComplete = isPaperCompleteForUpload(paper)
  const canRetry = paper.stage_group !== 'uploaded' && !!face && !face.admitted && face.local_file_available !== false && !face.synced && face.status !== 'excluded'
  const canSend = canRetry && paper.stage_group === 'blocked' && !paper.conflict && sheetComplete
  const sendBlockedByIncomplete = !sheetComplete && paper.stage_group !== 'uploaded' && paper.stage_group !== 'excluded'
  const canDelete = !!face && paper.stage_group !== 'excluded' && !paper.duplicate_scored && paper.can_delete !== false
  const deleteTitle = paper.stage_group === 'uploaded' ? '删除已入库记录并重扫' : '删除该扫描记录'
  return <div className="scan-review-layout">
    <div className="scan-review-images">
      <div className="scan-review-tools">
        <Space wrap size={6}>
          {face && <Segmented size="small" aria-label="答卷面" value={face.side} onChange={value => setSide(String(value))}
            options={faces.map(item => ({ value: item.side, label: item.side === 'front' ? '正面' : '背面',
              icon: item.side === 'front' ? <FileOutlined /> : <CopyOutlined /> }))} />}
          <Segmented size="small" aria-label="图像版本" value={view} disabled={!face || (face.local_file_available === false && !(online && reviewApi && face.synced && face.review_editable !== undefined))}
            onChange={value => setView(value as 'original' | 'corrected')}
            options={[{ value: 'original', label: '原图', icon: <PictureOutlined /> }, { value: 'corrected', label: '校正图', icon: <ScanOutlined /> }]} />
          {face?.local_cut_available && <Button size="small" icon={<ScissorOutlined />} onClick={() => setPreview(true)}>查看切题</Button>}
        </Space>
        <Space.Compact size="small">
          <Button aria-label="缩小" title="缩小" icon={<ZoomOutOutlined />} disabled={zoom <= 50} onClick={() => setZoom(z => z - 25)} />
          <Tooltip title="重置为 100%"><Button aria-label="重置为 100%" icon={<ExpandOutlined />} onClick={() => setZoom(100)}>{zoom}%</Button></Tooltip>
          <Button aria-label="放大" title="放大" icon={<ZoomInOutlined />} disabled={zoom >= 250} onClick={() => setZoom(z => z + 25)} />
        </Space.Compact>
      </div>
      <div className="scan-review-canvas" tabIndex={0} aria-label="答卷图像">
        {face ? <PageImage key={face.id + view + face.local_file_available} face={face} view={view} zoom={zoom} online={online && reviewApi} /> : <Empty description="暂无图像" />}
      </div>
    </div>
    <div className="scan-review-aside">
      <div><Tag color={paper.stage_color} icon={paper.stage_group === 'uploaded' ? <CheckCircleOutlined /> : <InfoCircleOutlined />}>
        {paper.stage_label}
      </Tag></div>
      {paper.issue_detail && <Alert type={paper.stage_group === 'blocked' ? 'warning' : 'info'} showIcon message={paper.issue_detail} />}
      {face && <ScannerRecognition key={face.id} face={face} questions={group.template.questions || []} anonymous={anonymous} attendance={attendance}
        groupId={group.id} scopeKey={scopeKey} online={online} locked={locked || !reviewApi} action={action} />}
      {reviewError && <Alert type="warning" showIcon message="无法读取身份核对记录" description={reviewError} />}
      {editable && answer?.editable && <Card size="small" title={<Space><IdcardOutlined />身份核对</Space>}>
        <Form layout="vertical" disabled={locked} onFinish={() => void save(true)}>
          <Form.Item label="准考证号" htmlFor="review-candidate" extra={
            <Space size={[4, 2]} wrap>
              <Tag color={identity.kind === 'roster' ? 'success' : identity.kind === 'invalid' || identity.kind === 'ambiguous' ? 'warning' : 'processing'}
                icon={identity.kind === 'roster' ? <CheckCircleOutlined /> : <InfoCircleOutlined />}>
                {identity.label}
              </Tag>
              {identity.detail && <Typography.Text type="secondary">{identity.detail}</Typography.Text>}
            </Space>
          }>
            <Input id="review-candidate" inputMode="numeric" value={candidate} onChange={e => setCandidate(e.target.value.trim())} />
          </Form.Item>
          {attendance && <Form.Item label="缺考标记">
            <Radio.Group aria-label="核对缺考标记" value={absent} onChange={e => setAbsent(e.target.value)}
              options={[{ value: false, label: '未标缺考' }, { value: true, label: '缺考' }]} />
          </Form.Item>}
          <Space wrap>
            <Button type="primary" htmlType="submit" disabled={!canSave} icon={<ArrowRightOutlined />}>保存并下一张异常</Button>
            <Button disabled={!canSave} icon={<SaveOutlined />} onClick={() => void save(false)}>仅保存</Button>
          </Space>
        </Form>
      </Card>}
      {(canRetry || canSend || canDelete || (paper.can_overwrite && onOverwrite)) && <Card size="small" title={<Space><FileSearchOutlined />单张操作</Space>}>
        <Space direction="vertical">
          {paper.can_overwrite && onOverwrite && <Button type={paper.duplicate_default_action === 'overwrite' ? 'primary' : 'default'} disabled={locked} icon={<ReloadOutlined />}
            onClick={() => onOverwrite(paper)}>{paper.duplicate_default_action === 'skip' ? '改为覆盖原答卷' : '执行覆盖原答卷'}</Button>}
          {canRetry && <Button disabled={locked} icon={<ReloadOutlined />}
            onClick={() => confirmFaceAction('retryPage', '重新识别当前面？', '重新识别')}>重新识别当前面</Button>}
          {sendBlockedByIncomplete && <Alert type="warning" showIcon message="该题卡页面不完整（缺正面或背面），不允许上传云端，请删除后重扫整张题卡。" />}
          {canSend && <Button disabled={locked || !online} icon={<AuditOutlined />}
            onClick={() => confirmFaceAction('sendForReview', '上传整张异常题卡原图到云端待审查？', '上传云端待审查', '将上传该张题卡全部扫描面原图，管理员在云端核查处理后再入库。')}>上传云端待审查</Button>}
          {canDelete && <Button danger disabled={locked || (paper.stage_group === 'uploaded' && !online)} icon={<DeleteOutlined />}
            onClick={() => confirmFaceAction('exclude', `删除第 ${paper.number} 张扫描记录？`,
              '确认删除', paper.stage_group === 'uploaded'
                ? '将删除这条未批阅的已入库答卷及本地扫描记录，删除后可直接重新扫描。'
                : '将删除这条扫描记录与对应本地图像，删除后可直接重新扫描这张答卷。')}>{deleteTitle}</Button>}
        </Space>
      </Card>}
    </div>
    {preview && face && <CutPreview face={face} group={group} onClose={() => setPreview(false)} />}
  </div>
}

export function ScanPaperDrawer(props: DrawerProps) {
  const { paper, papers, onSelect, onClose } = props
  const { message } = App.useApp()
  const index = papers.findIndex(item => item.id === paper.id)
  const remaining = papers.filter(item => item.stage_group === 'blocked').length
  const latest = useRef({ papers, index })
  latest.current = { papers, index }
  function nextBlocked() {
    const current = latest.current
    const next = [...current.papers.slice(current.index + 1), ...current.papers.slice(0, current.index)]
      .find(item => item.stage_group === 'blocked')
    if (next) onSelect(next.id)
    else message.info('当前列表没有其他需核对答卷')
  }
  useEffect(() => {
    const navigate = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      const target = event.target
      if (!(target instanceof HTMLElement) || !target.closest('.scan-review-drawer') || target.isContentEditable ||
        target.closest('input,textarea,select,[role="combobox"],[role="radiogroup"],[role="radio"],.ant-segmented')) return
      const next = papers[index + (event.key === 'ArrowLeft' ? -1 : 1)]
      if (next) {
        event.preventDefault()
        onSelect(next.id)
      }
    }
    window.addEventListener('keydown', navigate)
    return () => window.removeEventListener('keydown', navigate)
  }, [index, papers, onSelect])

  return <Drawer open onClose={onClose} width="min(1120px, 96vw)" rootClassName="scan-review-drawer"
    title={<Space><FileSearchOutlined />第 {paper.number} 张 · {props.anonymous ? '统计答卷' : paper.front?.candidate || '考号待识读'}</Space>}
    footer={<div className="scan-review-footer">
      <Button icon={<ArrowLeftOutlined />} disabled={index <= 0} onClick={() => onSelect(papers[index - 1].id)}>上一张</Button>
      <Typography.Text type="secondary">第 {index + 1} 张（共 {papers.length} 张） · 剩余 {remaining} 张需核对</Typography.Text>
      <Button icon={<ArrowRightOutlined />} iconPosition="end" disabled={index >= papers.length - 1}
        onClick={() => onSelect(papers[index + 1].id)}>下一张</Button>
    </div>}>
    <PaperReview key={paper.id} {...props} nextBlocked={nextBlocked} />
  </Drawer>
}
