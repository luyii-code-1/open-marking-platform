import { useEffect, useMemo, useRef, useState } from 'react'
import { Alert, App, Card, Drawer, Empty, Input, Segmented, Select, Space, Tabs, Tag, Typography } from 'antd'
import { ReloadOutlined, ZoomInOutlined, ZoomOutOutlined } from '@ant-design/icons'
import { Button } from './Button'
import { Table } from './DataTable'
import { ErrorNotice } from './EntityTable'
import { request, requestBlob, send, useResource, type Row } from './api'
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
  onClose: () => void
  onSaved: () => Promise<void>
}) {
  const { message } = App.useApp()
  const [pages, setPages] = useState<LoadedSheetPage[]>([])
  const [boxes, setBoxes] = useState<Record<string, { page_index: number; rect: [number, number, number, number] }>>({})
  const [pageIdx, setPageIdx] = useState(0)
  const [activeQid, setActiveQid] = useState('')
  const [loadingImg, setLoadingImg] = useState(false)
  const [imgError, setImgError] = useState('')
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const drag = useRef<{ x: number; y: number; px: number; py: number } | null>(null)
  const urlsRef = useRef<string[]>([])

  const [draft, setDraft] = useState<Record<string, string[]>>({})
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!student) return
    setDraft({ ...(student.selections || {}) })
    setReason(student.correction_reason || '对照原卷核对客观题')
    setActiveQid(questions[0]?.id || '')
    setZoom(1)
    setPan({ x: 0, y: 0 })
    setPageIdx(0)
    setImgError('')
    let active = true
    setLoadingImg(true)
    void (async () => {
      try {
        const manifest = await request<SheetImagesManifest>(`/submissions/${student.submission_id}/sheet-images`, {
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
      } catch (e) {
        if (active) setImgError((e as Error).message || '加载原卷扫描图失败')
      } finally {
        if (active) setLoadingImg(false)
      }
    })()
    return () => { active = false }
  }, [student?.submission_id])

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
    const out: Record<string, string[]> = {}
    for (const q of questions) {
      const before = [...(student.selections?.[q.id] || [])].sort()
      const after = [...(draft[q.id] || [])].sort()
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        out[q.id] = after
      }
    }
    return out
  }, [student, questions, draft])

  async function saveChanges() {
    if (!student) return
    if (!Object.keys(changedEntries).length) {
      message.info('当前没有修改任何选项')
      return
    }
    if (!reason.trim()) {
      message.warning('请填写更正与重批原因')
      return
    }
    setSaving(true)
    try {
      await send(`/submissions/${student.submission_id}/objective`, {
        reason: reason.trim(),
        selections: changedEntries,
      }, 'PUT')
      message.success('已更正客观题选项并完成重批')
      await onSaved()
      onClose()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const currentPage = pages[pageIdx]
  const highlightBox = activeQid && boxes[activeQid]?.page_index === pageIdx ? boxes[activeQid].rect : null

  return (
    <Drawer
      open={!!student}
      width="min(1260px, 96vw)"
      onClose={onClose}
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
                <Button size="small" icon={<ZoomOutOutlined />} onClick={() => setZoom(z => Math.max(0.5, z - 0.25))} />
                <Button size="small" onClick={() => { setZoom(1); setPan({ x: 0, y: 0 }) }}>{Math.round(zoom * 100)}%</Button>
                <Button size="small" icon={<ZoomInOutlined />} onClick={() => setZoom(z => Math.min(4, z + 0.25))} />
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
              {loadingImg ? (
                <Empty description="正在加载原卷图像…" />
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
              点击右侧题号可自动切换对应页并在原卷上蓝框高亮定位该题填涂区；可滚轮外按钮缩放或按住拖拽。
            </Typography.Text>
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
                  width: 76,
                  render: (_, q) => q.answer?.length ? <Tag color="green">{q.answer.join('')}</Tag> : <Tag>未设</Tag>,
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
                placeholder="填写更正/重批原因（必填）"
                value={reason}
                maxLength={200}
                disabled={published || student.status === 'absent'}
                onChange={e => setReason(e.target.value)}
              />
              <Space>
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
              </Space>
            </Space>
          </Space>
        </div>
      )}
    </Drawer>
  )
}

export function ObjectiveReview() {
  const { message } = App.useApp()
  const catalog = useResource<Row[]>('/exam-catalog', [])
  const tags = useResource<Row[]>('/tags?category=school', [])
  const projects = useResource<Row[]>('/projects', [])

  const [schoolFilter, setSchoolFilter] = useState('')
  const [selectedProjectId, setSelectedProjectId] = useState('')
  const [selectedGroupId, setSelectedGroupId] = useState('')
  const [classId, setClassId] = useState('')
  const [filterMode, setFilterMode] = useState<'all' | 'blank' | 'multi' | 'overridden' | 'wrong'>('all')
  const [search, setSearch] = useState('')
  const [inspectStudentId, setInspectStudentId] = useState('')
  const [reprocessing, setReprocessing] = useState(false)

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
    if (selectedGroupId && groupOptions.some(g => g.value === selectedGroupId)) return selectedGroupId
    return groupOptions[0]?.value || ''
  }, [selectedGroupId, groupOptions])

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
  const questions: Row[] = data.data?.questions || []
  const students: Row[] = data.data?.students || []
  const inspectStudent = students.find(s => s.submission_id === inspectStudentId) || null

  async function triggerReprocess() {
    if (!groupId || reprocessing) return
    setReprocessing(true)
    try {
      await send(`/groups/${groupId}/objective/reprocess`, {}, 'POST')
      message.success('已发起全组客观题重新识别任务，请稍后刷新查看最新结果')
      await data.reload()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setReprocessing(false)
    }
  }

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <ErrorNotice error={catalog.error || data.error} retry={data.reload} />
      <Card size="small">
        <Space wrap size={10}>
          <Select
            allowClear
            showSearch
            placeholder="全部学校"
            style={{ minWidth: 150 }}
            value={schoolFilter || undefined}
            options={schoolOptions}
            onChange={v => { setSchoolFilter(v || ''); setClassId('') }}
          />
          <Select
            showSearch
            optionFilterProp="label"
            placeholder="选择考试项目"
            style={{ minWidth: 220 }}
            value={projectId || undefined}
            options={projectOptions}
            onChange={v => { setSelectedProjectId(v); setClassId('') }}
          />
          <Select
            showSearch
            optionFilterProp="label"
            placeholder="选择科目与题卡"
            style={{ minWidth: 240 }}
            value={groupId || undefined}
            options={groupOptions}
            onChange={v => { setSelectedGroupId(v); setClassId('') }}
          />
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
            onChange={v => setClassId(v || '')}
          />
          <Button icon={<ReloadOutlined />} onClick={() => void data.reload()} loading={data.loading} disabled={!groupId}>
            刷新
          </Button>
          <Button
            disabled={!groupInfo?.can_reprocess}
            loading={reprocessing}
            onClick={() => void triggerReprocess()}
          >
            全组重新识别填涂
          </Button>
        </Space>
      </Card>

      {!groupId ? (
        <Card><Empty description={catalog.loading ? '正在加载题卡…' : '暂无可核查的考试题卡'} /></Card>
      ) : (
        <Tabs
          defaultActiveKey="students"
          items={[
            {
              key: 'students',
              label: `考生客观题明细（${students.length}）`,
              children: (
                <Card
                  size="small"
                  extra={
                    <Space wrap>
                      <Segmented
                        size="small"
                        value={filterMode}
                        onChange={v => setFilterMode(v as typeof filterMode)}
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
                          <Button type="primary" size="small" onClick={() => setInspectStudentId(r.submission_id)}>
                            对照原卷核查/重批
                          </Button>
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
                      { title: '题型', dataIndex: 'type', render: t => (t === 'single' ? '单选' : '多选') },
                      { title: '满分', dataIndex: 'points', align: 'right' },
                      {
                        title: '标准答案',
                        dataIndex: 'answer',
                        render: (ans: string[]) => (ans?.length ? <Tag color="green">{ans.join('')}</Tag> : <Tag>未设</Tag>),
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
          ]}
        />
      )}

      <StudentObjectiveDrawer
        student={inspectStudent}
        questions={questions}
        published={Boolean(groupInfo?.published)}
        onClose={() => setInspectStudentId('')}
        onSaved={data.reload}
      />
    </Space>
  )
}
