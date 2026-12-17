import { bjtDateTime } from './beijingTime'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Alert, App, Card, Checkbox, Drawer, Empty, Input, Modal, Popconfirm, Progress, Segmented, Select, Space, Spin, Tabs, Tag, Typography } from 'antd'
import { ArrowRightOutlined, ExpandOutlined, EyeOutlined, ReloadOutlined, ZoomInOutlined, ZoomOutOutlined } from '@ant-design/icons'
import { Button } from './Button'
import { FullscreenSheetModal } from './LazySheetModal'
import { Table } from './DataTable'
import { ErrorNotice } from './EntityTable'
import { objectiveReviewPath } from './examNavigation'
import { request, requestBlob, send, useResource, type Row } from './api'
import { formatObjectiveAnswer, isObjectiveCorrect, isSingleAnomalyRule } from './objectiveScoring'
import { validatePage } from './reviewImages'

type SheetPageItem = {
  key: string
  sha256?: string
  direct_url?: string
  proxy_url: string
  width: number
  height: number
  side: string
  page_num: number
}

type SheetImagesManifest = {
  pages: SheetPageItem[]
  objective_boxes: Record<string, { page_index: number; rect: [number, number, number, number] }>
}

type LoadedSheetPage = SheetPageItem & { url: string }

const lettersAll = 'ABCDEFG'

function reprocessIssues(failed: Row[]) {
  const conflicts = failed.filter(page => page.conflict)
  const reasons = [...new Set(conflicts.map(page => page.reason))].join('。')
  return [
    conflicts.length && `跳过 ${conflicts.length} 页（${reasons}）`,
    failed.length > conflicts.length && `识别失败 ${failed.length - conflicts.length} 页`,
  ].filter(Boolean).join(' · ')
}

async function loadSheetImage(source: SheetPageItem): Promise<LoadedSheetPage> {
  if (source.direct_url) {
    try {
      const resp = await fetch(source.direct_url, {
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(12000),
      })
      if (resp.ok) {
        const verified = await validatePage(await resp.blob(), source)
        return { ...source, width: verified.width, height: verified.height, url: URL.createObjectURL(verified.blob) }
      }
    } catch {
      // Fallback to authenticated proxy endpoint
    }
  }
  const verified = await validatePage(await requestBlob(source.proxy_url, { timeoutMs: 30000 }), source)
  return { ...source, width: verified.width, height: verified.height, url: URL.createObjectURL(verified.blob) }
}

function StudentObjectiveDrawer({
  student,
  questions,
  published,
  onClose,
  onSaved,
}: {
  student: Row | null
  questions: Row[]
  published: boolean
  onClose: (expectedSubmissionId?: string) => void
  onSaved: () => Promise<void>
}) {
  const { message } = App.useApp()
  const [pages, setPages] = useState<LoadedSheetPage[]>([])
  const [boxes, setBoxes] = useState<Record<string, { page_index: number; rect: [number, number, number, number] }>>({})
  const [loadedSubmissionId, setLoadedSubmissionId] = useState('')
  const [pageIdx, setPageIdx] = useState(0)
  const [activeQid, setActiveQid] = useState('')
  const [loadingImg, setLoadingImg] = useState(false)
  const [imgRequested, setImgRequested] = useState(false)
  const [fullscreenOpen, setFullscreenOpen] = useState(false)
  const [imgError, setImgError] = useState('')
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const drag = useRef<{ x: number; y: number; px: number; py: number } | null>(null)
  const urlsRef = useRef<string[]>([])

  const [draft, setDraft] = useState<Record<string, string[]>>({})
  const [editedQids, setEditedQids] = useState<string[]>([])
  const editedQidsRef = useRef<Set<string>>(new Set())
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  const [reprocessingSubmissionId, setReprocessingSubmissionId] = useState<string | null>(null)
  const [clearOverrideOnReprocess, setClearOverrideOnReprocess] = useState(false)
  const activeSubmissionIdRef = useRef<string | null>(student?.submission_id ?? null)
  activeSubmissionIdRef.current = student?.submission_id ?? null
  const singleReprocessing = Boolean(student && reprocessingSubmissionId === student.submission_id)

  useEffect(() => {
    urlsRef.current.forEach(url => URL.revokeObjectURL(url))
    urlsRef.current = []
    setPages([])
    setBoxes({})
    setLoadedSubmissionId('')
    setImgRequested(false)
    setFullscreenOpen(false)
    setLoadingImg(false)
    if (!student) return
    setDraft({ ...(student.selections || {}) })
    setEditedQids([])
    editedQidsRef.current = new Set()
    setReason(student.correction_reason || '对照原卷核对客观题')
    setActiveQid(questions[0]?.id || '')
    setZoom(1)
    setPan({ x: 0, y: 0 })
    setPageIdx(0)
    setImgError('')
  }, [student?.submission_id])

  useEffect(() => {
    if (!student || !imgRequested) return
    const targetSubmissionId = student.submission_id
    if (loadedSubmissionId === targetSubmissionId && pages.length > 0) return
    let active = true
    setLoadingImg(true)
    setImgError('')
    void (async () => {
      try {
        const manifest = await request<SheetImagesManifest>(`/submissions/${targetSubmissionId}/sheet-images`, {
          timeoutMs: 15000,
          cache: 'no-store',
        })
        const loaded: LoadedSheetPage[] = []
        for (const p of manifest.pages) {
          if (!active) return
          loaded.push(await loadSheetImage(p))
        }
        if (!active) {
          loaded.forEach(p => URL.revokeObjectURL(p.url))
          return
        }
        urlsRef.current.forEach(url => URL.revokeObjectURL(url))
        urlsRef.current = loaded.map(p => p.url)
        setPages(loaded)
        setBoxes(manifest.objective_boxes || {})
        setLoadedSubmissionId(targetSubmissionId)
      } catch (e) {
        if (active) {
          setPages([])
          setBoxes({})
          setLoadedSubmissionId('')
          setImgError((e as Error).message || '加载原卷扫描图失败')
        }
      } finally {
        if (active) setLoadingImg(false)
      }
    })()
    return () => { active = false }
  }, [student?.submission_id, imgRequested])

  useEffect(() => {
    return () => {
      urlsRef.current.forEach(url => URL.revokeObjectURL(url))
      urlsRef.current = []
    }
  }, [])

  function selectQuestion(qid: string) {
    setActiveQid(qid)
    const box = boxes[qid]
    if (box && box.page_index !== pageIdx) {
      setPageIdx(box.page_index)
      setPan({ x: 0, y: 0 })
    }
  }

  function toggleOption(q: Row, letter: string) {
    if (published || student?.status === 'absent') return
    editedQidsRef.current.add(q.id)
    setEditedQids(prev => (prev.includes(q.id) ? prev : [...prev, q.id]))
    setDraft(prev => {
      const current = prev[q.id] || []
      if (q.type === 'single') {
        return { ...prev, [q.id]: current.includes(letter) ? [] : [letter] }
      }
      const next = current.includes(letter) ? current.filter(x => x !== letter) : [...current, letter].sort()
      return { ...prev, [q.id]: next }
    })
  }

  const changedEntries = useMemo(() => {
    if (!student) return {}
    const edited = new Set(editedQids)
    const out: Record<string, string[]> = {}
    for (const q of questions) {
      if (!edited.has(q.id)) continue
      const before = [...(student.selections?.[q.id] || [])].sort()
      const after = [...(draft[q.id] || [])].sort()
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        out[q.id] = after
      }
    }
    return out
  }, [student, questions, draft, editedQids])

  async function saveChanges() {
    if (!student) return
    const targetSubId = student.submission_id
    if (!Object.keys(changedEntries).length) {
      message.info('当前没有修改任何选项')
      return
    }
    setSaving(true)
    try {
      await send(`/submissions/${targetSubId}/objective`, {
        reason: reason.trim(),
        selections: changedEntries,
      }, 'PUT')
      message.success('已更正客观题选项并完成重批')
      await onSaved()
      if (activeSubmissionIdRef.current === targetSubId) onClose(targetSubId)
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  async function reprocessSingle(clearOverrides: boolean) {
    if (!student || singleReprocessing) return
    const targetSubId = student.submission_id
    setReprocessingSubmissionId(targetSubId)
    try {
      const res = await send<{ updated_pages: number; failed_pages: Row[]; cleared_overrides: number; selections: Record<string, string[]> }>(
        `/submissions/${targetSubId}/objective/reprocess`,
        { clear_overrides: clearOverrides },
        'POST',
      )
      if (activeSubmissionIdRef.current === targetSubId) {
        setDraft(prev => {
          const next = { ...(res.selections || {}) }
          for (const qid of editedQidsRef.current) {
            if (qid in prev) next[qid] = prev[qid]
          }
          return next
        })
      }
      if (res.failed_pages?.length) {
        message.warning(`已重识别 ${res.updated_pages} 页 · ${reprocessIssues(res.failed_pages)}`)
      } else {
        message.success(
          res.cleared_overrides
            ? `已重新识别 ${res.updated_pages} 页并清除 ${res.cleared_overrides} 项人工修正`
            : `已重新识别 ${res.updated_pages} 页客观题填涂`,
        )
      }
      await onSaved()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setReprocessingSubmissionId(prev => (prev === targetSubId ? null : prev))
    }
  }

  const hasMatchedImages = Boolean(student && loadedSubmissionId === student.submission_id)
  const currentPage = hasMatchedImages ? pages[pageIdx] : undefined
  const highlightBox = hasMatchedImages && activeQid && boxes[activeQid]?.page_index === pageIdx ? boxes[activeQid].rect : null

  return (
    <Drawer
      open={!!student}
      width="min(1260px, 96vw)"
      onClose={() => onClose()}
      title={
        student ? (
          <Space wrap>
            <span>对照原卷核查与重批：{student.name}</span>
            <Tag>{student.candidate_number}</Tag>
            <Tag>{student.class_name}</Tag>
            <Tag color="blue">客观题 {student.objective_score} / {student.full_objective_score}</Tag>
            {published && <Tag color="red">已发布锁定</Tag>}
          </Space>
        ) : '核查客观题'
      }
    >
      {student && (
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(360px, 1.15fr) minmax(360px, 1fr)', gap: 16, alignItems: 'start' }}>
          <Space direction="vertical" size={8} style={{ width: '100%' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              {pages.length > 1 ? (
                <Segmented
                  value={pageIdx}
                  onChange={v => { setPageIdx(Number(v)); setPan({ x: 0, y: 0 }) }}
                  options={pages.map((p, idx) => ({
                    value: idx,
                    label: p.side === 'back' ? `第 ${idx + 1} 面（背面）` : `第 ${idx + 1} 面（正面）`,
                  }))}
                />
              ) : (
                <Typography.Text strong>原卷扫描图像</Typography.Text>
              )}
              <Space size={4}>
                {currentPage && (
                  <Button size="small" icon={<ExpandOutlined />} onClick={() => setFullscreenOpen(true)}>全屏</Button>
                )}
                <Button size="small" icon={<ZoomOutOutlined />} disabled={!currentPage} onClick={() => setZoom(z => Math.max(0.5, z - 0.25))} />
                <Button size="small" disabled={!currentPage} onClick={() => { setZoom(1); setPan({ x: 0, y: 0 }) }}>{Math.round(zoom * 100)}%</Button>
                <Button size="small" icon={<ZoomInOutlined />} disabled={!currentPage} onClick={() => setZoom(z => Math.min(4, z + 0.25))} />
              </Space>
            </div>
            {imgError && <Alert type="error" showIcon message={imgError} />}
            <div
              style={{
                position: 'relative',
                width: '100%',
                height: 'min(74vh, 760px)',
                overflow: 'hidden',
                border: '1px solid var(--border-subtle, #e2e8f0)',
                borderRadius: 8,
                background: '#f8fafc',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: drag.current ? 'grabbing' : 'grab',
                userSelect: 'none',
                touchAction: 'none',
              }}
              onPointerDown={e => {
                drag.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y }
                e.currentTarget.setPointerCapture(e.pointerId)
              }}
              onPointerMove={e => {
                const d = drag.current
                if (d) setPan({ x: d.px + e.clientX - d.x, y: d.py + e.clientY - d.y })
              }}
              onPointerUp={() => { drag.current = null }}
              onPointerCancel={() => { drag.current = null }}
            >
              {!imgRequested ? (
                <Space direction="vertical" align="center" size={12} style={{ padding: 24, textAlign: 'center' }}>
                  <Typography.Text strong>原卷默认不自动加载</Typography.Text>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>点击下方按钮后按需加载原卷扫描图，支持定位高亮与全屏缩放。</Typography.Text>
                  <Button type="primary" icon={<EyeOutlined />} onClick={() => setImgRequested(true)}>点击加载原卷</Button>
                </Space>
              ) : loadingImg ? (
                <Spin tip="正在加载原卷图像…" />
              ) : currentPage ? (
                <svg
                  viewBox={`0 0 ${currentPage.width} ${currentPage.height}`}
                  style={{
                    width: '100%',
                    height: '100%',
                    transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                    transformOrigin: 'center center',
                  }}
                >
                  <image href={currentPage.url} width={currentPage.width} height={currentPage.height} />
                  {highlightBox && (
                    <rect
                      x={Math.max(0, highlightBox[0] - 8)}
                      y={Math.max(0, highlightBox[1] - 6)}
                      width={highlightBox[2] + 16}
                      height={highlightBox[3] + 12}
                      fill="rgba(22, 119, 255, 0.14)"
                      stroke="#1677ff"
                      strokeWidth={6}
                      rx={8}
                    />
                  )}
                </svg>
              ) : (
                !imgError && <Empty description="暂无原卷扫描页" />
              )}
            </div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              点击右侧题号可自动切换对应页并在原卷上蓝框高亮定位该题填涂区；点击「全屏」可弹窗全屏缩放查看。
            </Typography.Text>
            <FullscreenSheetModal
              open={fullscreenOpen}
              title={`原卷全屏查看 · ${student.name}（${student.candidate_number}）`}
              initialIndex={pageIdx}
              pages={pages.map((p, idx) => ({
                key: p.key || String(idx),
                label: p.side === 'back' ? `第 ${idx + 1} 面（背面）` : `第 ${idx + 1} 面（正面）`,
                src: p.url,
              }))}
              onClose={() => setFullscreenOpen(false)}
            />
          </Space>

          <Space direction="vertical" size={10} style={{ width: '100%' }}>
            {published && (
              <Alert
                type="warning"
                showIcon
                message="该题卡已发布锁定，如需重批请先在考试项目「成绩」中发起复核解锁。"
              />
            )}
            {student.status === 'absent' && (
              <Alert type="warning" showIcon message="该考生当前为缺考状态，不可修改选项。" />
            )}
            <Table<Row>
              size="small"
              rowKey="id"
              dataSource={questions}
              pagination={{ pageSize: 20 }}
              scroll={{ y: 460 }}
              onRow={row => ({
                onClick: () => selectQuestion(row.id),
                style: {
                  cursor: 'pointer',
                  background: activeQid === row.id ? 'rgba(22, 119, 255, 0.06)' : undefined,
                },
              })}
              columns={[
                {
                  title: '题号',
                  width: 66,
                  render: (_, q) => (
                    <Space size={4}>
                      <strong>{q.number}</strong>
                      <Typography.Text type="secondary" style={{ fontSize: 11 }}>{q.type === 'single' ? '单' : '多'}</Typography.Text>
                    </Space>
                  ),
                },
                {
                  title: '标准答案',
                  width: 84,
                  render: (_, q) => q.answer?.length ? <Tag color={isSingleAnomalyRule(q.rule) ? 'orange' : 'green'}>{formatObjectiveAnswer(q.answer, q.rule)}</Tag> : <Tag>未设</Tag>,
                },
                {
                  title: '原读',
                  width: 64,
                  render: (_, q) => {
                    const orig = student.original_selections?.[q.id] || []
                    return <Typography.Text type="secondary">{orig.length ? orig.join('') : '空'}</Typography.Text>
                  },
                },
                {
                  title: '当前选项（点击切换重批）',
                  render: (_, q) => {
                    const chosen = draft[q.id] || []
                    const changed = q.id in changedEntries
                    const letters = lettersAll.slice(0, q.options || 4).split('')
                    return (
                      <Space wrap size={4}>
                        {letters.map(ch => (
                          <Button
                            key={ch}
                            size="small"
                            type={chosen.includes(ch) ? 'primary' : 'default'}
                            disabled={published || student.status === 'absent'}
                            onClick={e => {
                              e.stopPropagation()
                              selectQuestion(q.id)
                              toggleOption(q, ch)
                            }}
                          >
                            {ch}
                          </Button>
                        ))}
                        {changed && <Tag color="orange">已改</Tag>}
                      </Space>
                    )
                  },
                },
                {
                  title: '得分',
                  width: 64,
                  align: 'right',
                  render: (_, q) => {
                    const s = student.scores?.[q.id]
                    return s === null || s === undefined ? '—' : s
                  },
                },
              ]}
            />
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              <Input
                placeholder="更正说明（选填）"
                value={reason}
                maxLength={200}
                disabled={published || student.status === 'absent'}
                onChange={e => setReason(e.target.value)}
              />
              <Space wrap>
                <Button
                  type="primary"
                  loading={saving}
                  disabled={published || student.status === 'absent' || !Object.keys(changedEntries).length}
                  onClick={() => void saveChanges()}
                >
                  保存修改并重批（{Object.keys(changedEntries).length} 题）
                </Button>
                <Button
                  disabled={!Object.keys(changedEntries).length}
                  onClick={() => setDraft({ ...(student.selections || {}) })}
                >
                  重置未保存更改
                </Button>
                <Popconfirm
                  title="重新识别该答卷客观题？"
                  description={
                    <Space direction="vertical" size={6}>
                      <span>从原卷扫描图重新读取该考生的客观题填涂并重算分数。</span>
                      {student.has_override && (
                        <Checkbox checked={clearOverrideOnReprocess} onChange={e => setClearOverrideOnReprocess(e.target.checked)}>
                          同时清除人工修正，恢复自动识别
                        </Checkbox>
                      )}
                    </Space>
                  }
                  disabled={published || !student.can_reprocess || singleReprocessing}
                  onConfirm={() => void reprocessSingle(clearOverrideOnReprocess)}
                >
                  <Button loading={singleReprocessing} disabled={published || !student.can_reprocess}>
                    单个重新识别重批
                  </Button>
                </Popconfirm>
              </Space>
            </Space>
          </Space>
        </div>
      )}
    </Drawer>
  )
}

export function ObjectiveSubmissionQuickDrawer({
  groupId,
  submissionId,
  open,
  onClose,
  onSaved,
}: {
  groupId?: string
  submissionId?: string
  open: boolean
  onClose: () => void
  onSaved: () => Promise<unknown>
}) {
  const reviewPath =
    open && groupId && submissionId
      ? `/groups/${groupId}/objective-review?submission_id=${encodeURIComponent(submissionId)}`
      : null
  const data = useResource<Row | null>(reviewPath, null)
  const questions: Row[] = data.data?.questions || []
  const students: Row[] = data.data?.students || []
  const student = submissionId ? students.find(s => s.submission_id === submissionId) || null : null

  if (!open) return null
  if (student) {
    return (
      <StudentObjectiveDrawer
        key={student.submission_id}
        student={student}
        questions={questions}
        published={Boolean(data.data?.group?.published)}
        onClose={() => onClose()}
        onSaved={async () => {
          await data.reload()
          await onSaved()
        }}
      />
    )
  }

  return (
    <Drawer open={open} width="min(880px, 94vw)" onClose={onClose} title="核查与重批客观题">
      <ErrorNotice error={data.error} retry={data.reload} />
      {data.loading || !data.loaded ? (
        <div className="workspace-loading">
          <Spin />
        </div>
      ) : (
        <Alert
          type="warning"
          showIcon
          message="未找到该份答卷的客观题批阅记录"
          description="该题卡可能尚未包含客观题，或对应答卷记录已被移除。"
          action={
            groupId && (
              <Button size="small" href={objectiveReviewPath(groupId, submissionId)} onClick={onClose}>
                打开客观题核查总表
              </Button>
            )
          }
        />
      )}
    </Drawer>
  )
}

export function ObjectiveReview({
  fixedGroupId,
  initialGroupId,
  initialSubmissionId,
}: {
  fixedGroupId?: string
  initialGroupId?: string
  initialSubmissionId?: string
} = {}) {
  const { message } = App.useApp()
  const catalog = useResource<Row[]>(fixedGroupId ? null : '/exam-catalog', [])
  const tags = useResource<Row[]>('/tags?category=school', [])
  const projects = useResource<Row[]>(fixedGroupId ? null : '/projects', [])

  const [schoolFilter, setSchoolFilter] = useState('')
  const [selectedProjectId, setSelectedProjectId] = useState('')
  const [selectedGroupId, setSelectedGroupId] = useState(fixedGroupId || initialGroupId || '')
  const [classId, setClassId] = useState('')
  const [filterMode, setFilterMode] = useState<'all' | 'blank' | 'multi' | 'overridden' | 'wrong'>('all')
  const [search, setSearch] = useState('')
  const [inspectStudentId, setInspectStudentId] = useState('')
  const [selectedRowKeys, setSelectedRowKeys] = useState<string[]>([])
  const [reprocessing, setReprocessing] = useState(false)
  const [reprocessingSingleId, setReprocessingSingleId] = useState('')
  const [clearOverridesChoice, setClearOverridesChoice] = useState(false)
  const [batchModalMode, setBatchModalMode] = useState<'reprocess' | 'clear_overrides' | null>(null)
  const [batchReason, setBatchReason] = useState('恢复客观题自动识别结果')
  const [batchBusy, setBatchBusy] = useState(false)
  const autoOpenedSubmission = useRef('')

  useEffect(() => {
    if (fixedGroupId) {
      setSelectedGroupId(fixedGroupId)
      setSelectedRowKeys([])
      return
    }
    if (initialGroupId && catalog.data.length) {
      const card = catalog.data.find(c => c.id === initialGroupId)
      if (card) {
        setSelectedProjectId(card.project_id)
        setSelectedGroupId(card.id)
        setSelectedRowKeys([])
      }
    }
  }, [fixedGroupId, initialGroupId, catalog.data])

  const projectMap = useMemo(() => new Map(projects.data.map(p => [p.id, p])), [projects.data])

  const schoolOptions = useMemo(() => {
    const set = new Set<string>()
    tags.data.filter(t => t.category === 'school').forEach(t => { if (t.name) set.add(t.name) })
    projects.data.forEach(p => (p.school_tags || []).forEach((s: string) => set.add(s)))
    return [...set].sort().map(s => ({ value: s, label: s }))
  }, [tags.data, projects.data])

  const examCards = useMemo(() => {
    return catalog.data.filter(card => {
      if (card.project_category === 'statistics') return false
      if (!schoolFilter) return true
      const proj = projectMap.get(card.project_id)
      const pSchools: string[] = proj?.school_tags || []
      return !pSchools.length || pSchools.includes(schoolFilter)
    })
  }, [catalog.data, schoolFilter, projectMap])

  const projectOptions = useMemo(() => {
    const seen = new Map<string, string>()
    examCards.forEach(c => {
      if (!seen.has(c.project_id)) seen.set(c.project_id, c.project_name)
    })
    return [...seen.entries()].map(([value, label]) => ({ value, label }))
  }, [examCards])

  const projectId = useMemo(() => {
    if (selectedProjectId && projectOptions.some(p => p.value === selectedProjectId)) return selectedProjectId
    return projectOptions[0]?.value || ''
  }, [selectedProjectId, projectOptions])

  const groupOptions = useMemo(
    () =>
      examCards
        .filter(c => c.project_id === projectId && c.template_id)
        .map(c => ({ value: c.id, label: `${c.subject_name} · ${c.grade_name} · ${c.name}` })),
    [examCards, projectId],
  )

  const groupId = useMemo(() => {
    if (fixedGroupId) return fixedGroupId
    if (selectedGroupId && groupOptions.some(g => g.value === selectedGroupId)) return selectedGroupId
    return groupOptions[0]?.value || ''
  }, [fixedGroupId, selectedGroupId, groupOptions])

  const reviewQuery = useMemo(() => {
    if (!groupId) return null
    const params = new URLSearchParams({ filter_mode: filterMode })
    if (schoolFilter) params.set('school_tag', schoolFilter)
    if (classId) params.set('class_id', classId)
    if (search.trim()) params.set('q', search.trim())
    return `/groups/${groupId}/objective-review?${params}`
  }, [groupId, schoolFilter, classId, search, filterMode])

  const data = useResource<Row | null>(reviewQuery, null)
  const groupInfo = data.data?.group
  const progressInfo = data.data?.progress
  const reprocessJobs: Row[] = data.data?.reprocess_jobs || []
  const questions: Row[] = data.data?.questions || []
  const students: Row[] = data.data?.students || []
  const inspectStudent = students.find(s => s.submission_id === inspectStudentId) || null
  const activeJob = reprocessJobs.find(j => j.status === 'pending' || j.status === 'running')

  useEffect(() => {
    if (!initialSubmissionId) {
      autoOpenedSubmission.current = ''
      return
    }
    const targetKey = `${groupId}:${initialSubmissionId}`
    if (autoOpenedSubmission.current === targetKey) return
    if (students.some(s => s.submission_id === initialSubmissionId)) {
      autoOpenedSubmission.current = targetKey
      setInspectStudentId(initialSubmissionId)
    }
  }, [groupId, initialSubmissionId, students])

  useEffect(() => {
    if (!activeJob) return
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void data.reload()
    }, 3000)
    return () => clearInterval(timer)
  }, [activeJob?.id, data.reload])

  async function triggerReprocess(submissionIds?: string[], clearOverrides = false) {
    if (!groupId || reprocessing) return
    setReprocessing(true)
    try {
      await send(
        `/groups/${groupId}/objective/reprocess`,
        {
          ...(submissionIds?.length ? { submission_ids: submissionIds } : {}),
          ...(clearOverrides ? { clear_overrides: true } : {}),
        },
        'POST',
      )
      message.success(
        submissionIds?.length
          ? `已发起 ${submissionIds.length} 份答卷的批量重新识别任务`
          : '已发起全组客观题重新识别任务',
      )
      setSelectedRowKeys([])
      setBatchModalMode(null)
      await data.reload()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setReprocessing(false)
    }
  }

  async function triggerSingleReprocess(submissionId: string) {
    if (reprocessingSingleId) return
    setReprocessingSingleId(submissionId)
    try {
      const res = await send<{ updated_pages: number; failed_pages: Row[]; cleared_overrides: number }>(
        `/submissions/${submissionId}/objective/reprocess`,
        { clear_overrides: false },
        'POST',
      )
      if (res.failed_pages?.length) {
        message.warning(`已重识别 ${res.updated_pages} 页 · ${reprocessIssues(res.failed_pages)}`)
      } else {
        message.success(`已完成单卷重新识别（${res.updated_pages} 页）`)
      }
      await data.reload()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setReprocessingSingleId('')
    }
  }

  async function submitBatchClearOverrides() {
    if (!groupId || !selectedRowKeys.length) return
    setBatchBusy(true)
    try {
      const res = await send<{ updated_submissions: number; skipped_absent: number }>(
        `/groups/${groupId}/objective/batch-override`,
        {
          submission_ids: selectedRowKeys,
          mode: 'clear_overrides',
          reason: batchReason.trim(),
        },
        'POST',
      )
      message.success(
        res.skipped_absent
          ? `已恢复 ${res.updated_submissions} 份答卷自动识别（跳过 ${res.skipped_absent} 份缺考）`
          : `已恢复 ${res.updated_submissions} 份答卷的客观题自动识别结果`,
      )
      setSelectedRowKeys([])
      setBatchModalMode(null)
      await data.reload()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBatchBusy(false)
    }
  }

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <ErrorNotice error={catalog.error || data.error} retry={data.reload} />
      <Card size="small">
        <Space wrap size={10}>
          {(!fixedGroupId || schoolOptions.length > 0) && (
            <Select
              allowClear
              showSearch
              placeholder="全部学校"
              style={{ minWidth: 150 }}
              value={schoolFilter || undefined}
              options={schoolOptions}
              onChange={v => { setSchoolFilter(v || ''); setClassId(''); setSelectedRowKeys([]) }}
            />
          )}
          {!fixedGroupId && (
            <>
              <Select
                showSearch
                optionFilterProp="label"
                placeholder="选择考试项目"
                style={{ minWidth: 220 }}
                value={projectId || undefined}
                options={projectOptions}
                onChange={v => { setSelectedProjectId(v); setClassId(''); setSelectedRowKeys([]) }}
              />
              <Select
                showSearch
                optionFilterProp="label"
                placeholder="选择科目与题卡"
                style={{ minWidth: 240 }}
                value={groupId || undefined}
                options={groupOptions}
                onChange={v => { setSelectedGroupId(v); setClassId(''); setSelectedRowKeys([]) }}
              />
            </>
          )}
          <Select
            allowClear
            showSearch
            optionFilterProp="label"
            placeholder="全部班级"
            style={{ minWidth: 160 }}
            value={classId || undefined}
            options={(data.data?.filter_options?.classes || []).map((c: Row) => ({
              value: c.id,
              label: c.grade ? `${c.grade} · ${c.name}` : c.name,
            }))}
            onChange={v => { setClassId(v || ''); setSelectedRowKeys([]) }}
          />
          <Button icon={<ReloadOutlined />} onClick={() => void data.reload()} loading={data.loading} disabled={!groupId}>
            刷新
          </Button>
          <Popconfirm
            title="全组客观题重新识别重批？"
            description="多线程从扫描原图重新读取所有识别页的客观题填涂，默认保留已人工更正的选项。"
            disabled={!groupInfo?.can_reprocess || reprocessing}
            onConfirm={() => void triggerReprocess(undefined, false)}
          >
            <Button disabled={!groupInfo?.can_reprocess} loading={reprocessing}>
              全组重新识别重批
            </Button>
          </Popconfirm>
        </Space>
      </Card>

      {progressInfo && (
        <Card size="small">
          <Space wrap size={16}>
            <span>客观题批阅进度：<strong>{progressInfo.completed_items} / {progressInfo.total_items}</strong> 题次</span>
            <Tag color="blue">实考 {progressInfo.scanned_submissions} 份</Tag>
            {progressInfo.absent_submissions > 0 && <Tag color="orange">缺考 {progressInfo.absent_submissions} 份</Tag>}
            {progressInfo.overridden_submissions > 0 && <Tag color="blue">人工修正 {progressInfo.overridden_submissions} 份</Tag>}
            {progressInfo.blank_submissions > 0 && <Tag>含空白 {progressInfo.blank_submissions} 份</Tag>}
            {progressInfo.multi_submissions > 0 && <Tag color="red">单选多涂 {progressInfo.multi_submissions} 份</Tag>}
          </Space>
        </Card>
      )}

      {activeJob && (
        <Alert
          type="info"
          showIcon
          message={`客观题重批任务执行中：${activeJob.phase || '多线程识别处理中'}`}
          description={
            activeJob.progress_total ? (
              <Progress
                percent={Math.round((activeJob.progress_current / activeJob.progress_total) * 100)}
                format={() => `${activeJob.progress_current} / ${activeJob.progress_total} 页`}
                size="small"
              />
            ) : '正在排队或准备任务…'
          }
        />
      )}

      {!groupId ? (
        <Card><Empty description={catalog.loading ? '正在加载题卡…' : '暂无可核查的考试题卡'} /></Card>
      ) : (
        <Tabs
          defaultActiveKey="students"
          items={[
            {
              key: 'students',
              label: `考生详细批阅记录（${students.length}）`,
              children: (
                <Card
                  size="small"
                  title={
                    selectedRowKeys.length > 0 ? (
                      <Space wrap>
                        <Typography.Text>已选 {selectedRowKeys.length} 份答卷</Typography.Text>
                        <Button
                          size="small"
                          type="primary"
                          disabled={!groupInfo?.can_reprocess}
                          onClick={() => { setClearOverridesChoice(false); setBatchModalMode('reprocess') }}
                        >
                          批量重新识别重批
                        </Button>
                        <Button
                          size="small"
                          disabled={Boolean(groupInfo?.published)}
                          onClick={() => { setBatchReason('恢复客观题自动识别结果'); setBatchModalMode('clear_overrides') }}
                        >
                          批量清除人工修正
                        </Button>
                        <Button size="small" onClick={() => setSelectedRowKeys([])}>取消选择</Button>
                      </Space>
                    ) : undefined
                  }
                  extra={
                    <Space wrap>
                      <Segmented
                        size="small"
                        value={filterMode}
                        onChange={v => { setFilterMode(v as typeof filterMode); setSelectedRowKeys([]) }}
                        options={[
                          { value: 'all', label: '全部' },
                          { value: 'blank', label: '含空白' },
                          { value: 'multi', label: '单选多涂' },
                          { value: 'wrong', label: '有错题' },
                          { value: 'overridden', label: '已人工修正' },
                        ]}
                      />
                      <Input.Search
                        allowClear
                        placeholder="姓名或准考证号"
                        style={{ width: 200 }}
                        value={search}
                        onChange={e => setSearch(e.target.value)}
                      />
                    </Space>
                  }
                >
                  <Table<Row>
                    size="small"
                    rowKey="submission_id"
                    loading={data.loading}
                    dataSource={students}
                    rowSelection={{
                      selectedRowKeys,
                      onChange: keys => setSelectedRowKeys(keys.map(String)),
                    }}
                    expandable={{
                      expandedRowRender: (r: Row) => (
                        <Space direction="vertical" size={8} style={{ width: '100%' }}>
                          {r.correction_reason && (
                            <Typography.Text type="secondary">人工修正说明：{r.correction_reason}</Typography.Text>
                          )}
                          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))', gap: 8 }}>
                            {questions.map(q => {
                              const raw: string[] = r.original_selections?.[q.id] || []
                              const eff: string[] = r.selections?.[q.id] || []
                              const ans: string[] = q.answer || []
                              const sc = r.scores?.[q.id]
                              const isOverride = q.id in (r.overrides || {})
                              const isCorrect = isObjectiveCorrect(eff, ans, q.rule)
                              return (
                                <div
                                  key={q.id}
                                  style={{
                                    padding: '6px 8px',
                                    borderRadius: 6,
                                    border: '1px solid var(--border-subtle, #e5e7eb)',
                                    background: isOverride ? 'rgba(22, 119, 255, 0.05)' : undefined,
                                    fontSize: 12,
                                  }}
                                >
                                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                    <strong>第 {q.number} 题</strong>
                                    <Tag
                                      style={{ marginInlineEnd: 0 }}
                                      color={!ans.length ? 'default' : isCorrect ? 'green' : 'red'}
                                    >
                                      {sc == null ? '未设答案' : `${sc} 分`}
                                    </Tag>
                                  </div>
                                  <div>
                                    识读：{raw.length ? raw.join('') : '空白'}
                                    {isOverride && (
                                      <span style={{ color: '#1677ff', fontWeight: 600 }}>
                                        {' '}
                                        <ArrowRightOutlined aria-hidden="true" style={{ fontSize: 10, marginInline: 2 }} /> 现{' '}
                                        {eff.length ? eff.join('') : '空白'}
                                      </span>
                                    )}
                                  </div>
                                  {ans.length > 0 && (
                                    <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                                      标准答案：{formatObjectiveAnswer(ans, q.rule)}{isSingleAnomalyRule(q.rule) && ans.length > 1 ? '（任一）' : ''}
                                    </Typography.Text>
                                  )}
                                </div>
                              )
                            })}
                          </div>
                        </Space>
                      ),
                    }}
                    pagination={{ defaultPageSize: 50 }}
                    scroll={{ x: 'max-content' }}
                    columns={[
                      { title: '姓名', dataIndex: 'name', fixed: 'left' },
                      { title: '准考证号', dataIndex: 'candidate_number' },
                      { title: '班级', render: (_, r) => (r.grade ? `${r.grade} · ${r.class_name}` : r.class_name) },
                      {
                        title: '学校',
                        dataIndex: 'school_tags',
                        render: (list: string[]) => (list?.length ? list.map(s => <Tag key={s}>{s}</Tag>) : '—'),
                      },
                      {
                        title: '客观题得分',
                        align: 'right',
                        render: (_, r) => <strong>{r.objective_score} / {r.full_objective_score}</strong>,
                      },
                      {
                        title: '标识',
                        render: (_, r) => (
                          <Space size={4} wrap>
                            {r.status === 'absent' && <Tag color="orange">缺考</Tag>}
                            {r.has_blank && <Tag color="default">空白</Tag>}
                            {r.has_multi && <Tag color="red">多涂</Tag>}
                            {r.has_override && <Tag color="blue">已修正</Tag>}
                            {!r.has_blank && !r.has_multi && r.status !== 'absent' && <Tag color="green">正常</Tag>}
                          </Space>
                        ),
                      },
                      {
                        title: '错题数',
                        dataIndex: 'wrong_count',
                        align: 'right',
                      },
                      {
                        title: '操作',
                        render: (_, r) => (
                          <Space size={6}>
                            <Button type="primary" size="small" onClick={() => setInspectStudentId(r.submission_id)}>
                              对照原卷修改
                            </Button>
                            <Popconfirm
                              title={`重新识别「${r.name}」的客观题？`}
                              description="仅重读该考生的扫描图，保留已人工更正的题目。"
                              disabled={!r.can_reprocess || Boolean(reprocessingSingleId)}
                              onConfirm={() => void triggerSingleReprocess(r.submission_id)}
                            >
                              <Button
                                size="small"
                                disabled={!r.can_reprocess}
                                loading={reprocessingSingleId === r.submission_id}
                              >
                                单个重批
                              </Button>
                            </Popconfirm>
                          </Space>
                        ),
                      },
                    ]}
                  />
                </Card>
              ),
            },
            {
              key: 'questions',
              label: `各题批阅统计（${questions.length} 题）`,
              children: (
                <Card size="small">
                  <Table<Row>
                    size="small"
                    rowKey="id"
                    loading={data.loading}
                    dataSource={questions}
                    pagination={false}
                    scroll={{ x: 'max-content' }}
                    columns={[
                      { title: '题号', dataIndex: 'number' },
                      { title: '题型', dataIndex: 'type', render: (t, q) => (t === 'single' ? (isSingleAnomalyRule(q.rule) ? '单选（异常多答）' : '单选') : '多选') },
                      { title: '满分', dataIndex: 'points', align: 'right' },
                      {
                        title: '标准答案',
                        dataIndex: 'answer',
                        render: (ans: string[], q) => (ans?.length ? <Tag color={isSingleAnomalyRule(q.rule) ? 'orange' : 'green'}>{formatObjectiveAnswer(ans, q.rule)}</Tag> : <Tag>未设</Tag>),
                      },
                      { title: '有效人数', dataIndex: 'analyzed', align: 'right' },
                      { title: '正确率', dataIndex: 'correct_rate', align: 'right', render: v => (v == null ? '—' : `${v}%`) },
                      { title: '平均分', dataIndex: 'average', align: 'right', render: v => (v == null ? '—' : v) },
                      { title: '空白', dataIndex: 'blank_count', align: 'right' },
                      { title: '多涂', dataIndex: 'multi_count', align: 'right' },
                      { title: '人工更正', dataIndex: 'override_count', align: 'right' },
                      {
                        title: '选项分布',
                        render: (_, q) => (
                          <Space size={6} wrap>
                            {Object.entries(q.option_counts || {}).map(([ch, cnt]) => (
                              <Tag key={ch} color={q.answer?.includes(ch) ? 'green' : undefined}>
                                {ch}: {String(cnt)}
                              </Tag>
                            ))}
                          </Space>
                        ),
                      },
                    ]}
                  />
                </Card>
              ),
            },
            {
              key: 'jobs',
              label: `重批任务记录（${reprocessJobs.length}）`,
              children: (
                <Card size="small">
                  <Table<Row>
                    size="small"
                    rowKey="id"
                    dataSource={reprocessJobs}
                    pagination={false}
                    columns={[
                      {
                        title: '发起时间',
                        dataIndex: 'created_at',
                        render: (v: number) => (v ? bjtDateTime(v * 1000, {}, 'milliseconds') : '—'),
                      },
                      {
                        title: '重批范围',
                        render: (_, j) => {
                          const p = j.payload_summary || {}
                          return p.scope === 'selected' ? `批量指定（${p.submission_count} 份）` : '全组答卷'
                        },
                      },
                      {
                        title: '处理人工修正',
                        render: (_, j) => (j.payload_summary?.clear_overrides ? <Tag color="orange">清除并重识别</Tag> : <Tag>保留人工修正</Tag>),
                      },
                      {
                        title: '状态',
                        dataIndex: 'status',
                        render: (s: string) => {
                          const labels: Record<string, string> = { pending: '排队中', running: '处理中', completed: '已完成', failed: '失败' }
                          const colors: Record<string, string> = { pending: 'default', running: 'processing', completed: 'green', failed: 'red' }
                          return <Tag color={colors[s] || 'default'}>{labels[s] || s}</Tag>
                        },
                      },
                      {
                        title: '进度 / 结果',
                        render: (_, j) => {
                          if (j.status === 'failed') return <Typography.Text type="danger">{j.error_detail || '执行失败'}</Typography.Text>
                          if (j.result) {
                            const issues = reprocessIssues(j.result.failed_pages || [])
                            return `更新 ${j.result.updated_pages}/${j.result.total_pages} 页 · 影响 ${j.result.affected_submissions ?? '—'} 份${issues ? ` · ${issues}` : ''}`
                          }
                          return j.progress_total ? `${j.progress_current}/${j.progress_total} 页（${j.phase || ''}）` : (j.phase || '—')
                        },
                      },
                    ]}
                  />
                </Card>
              ),
            },
          ]}
        />
      )}

      <Modal
        title={`批量重新识别重批（${selectedRowKeys.length} 份答卷）`}
        open={batchModalMode === 'reprocess'}
        confirmLoading={reprocessing}
        okText="开始批量重批"
        onCancel={() => setBatchModalMode(null)}
        onOk={() => void triggerReprocess(selectedRowKeys, clearOverridesChoice)}
      >
        <Space direction="vertical" size={12}>
          <Typography.Paragraph style={{ marginBottom: 0 }}>
            将对所选 {selectedRowKeys.length} 份答卷在服务端多线程重新读取客观题填涂并刷新得分与异常标记。
          </Typography.Paragraph>
          <Checkbox checked={clearOverridesChoice} onChange={e => setClearOverridesChoice(e.target.checked)}>
            同时清除所选答卷已保存的人工修正选项，全部恢复为自动识别结果
          </Checkbox>
        </Space>
      </Modal>

      <Modal
        title={`批量清除人工修正（${selectedRowKeys.length} 份答卷）`}
        open={batchModalMode === 'clear_overrides'}
        confirmLoading={batchBusy}
        okText="确认清除并重算分数"
        onCancel={() => setBatchModalMode(null)}
        onOk={() => void submitBatchClearOverrides()}
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Typography.Paragraph style={{ marginBottom: 0 }}>
            清除所选答卷的人工更正记录，恢复为扫描自动识别选项并重新计算客观题得分。
          </Typography.Paragraph>
          <Input
            placeholder="操作说明（选填）"
            maxLength={200}
            value={batchReason}
            onChange={e => setBatchReason(e.target.value)}
          />
        </Space>
      </Modal>

      <StudentObjectiveDrawer
        key={inspectStudent?.submission_id || 'closed'}
        student={inspectStudent}
        questions={questions}
        published={Boolean(groupInfo?.published)}
        onClose={expectedId => {
          if (typeof expectedId === 'string') {
            setInspectStudentId(prev => (prev === expectedId ? '' : prev))
          } else {
            setInspectStudentId('')
          }
        }}
        onSaved={data.reload}
      />
    </Space>
  )
}
