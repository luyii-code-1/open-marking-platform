import { useEffect, useState } from 'react'
import { DeleteOutlined, EditOutlined, EyeOutlined, IdcardOutlined, ReloadOutlined } from '@ant-design/icons'
import { Alert, App, Card, Form, Input, Modal, Popconfirm, Select, Space, Tag, Typography } from 'antd'
import { Button } from './Button'
import { ListActionButton, ListActionGroup } from './ListActions'
import { Table } from './DataTable'
import { MultipleRecordSelect } from './RecordSelect'
import { announceChanges, request, send, useResource, type Row } from './api'
import { ErrorNotice } from './EntityTable'
import { FullscreenSheetModal, type LazySheetPage } from './LazySheetModal'
import { ExceptionCorrectionModal, type ExceptionCorrectionTarget } from './WorkbenchCorrection'
import { paperWorkbenchPath } from './examNavigation'

type Filters = { grades: string[]; classes: string[]; subjects: string[]; groups: string[] }
type LookupResult = {
  items: Row[]
  total: number
  page: number
  options: Record<keyof Filters, Row[]>
  scope?: { project_id: string; group_id: string | null; scans_purged: boolean }
}

const emptyFilters: Filters = { grades: [], classes: [], subjects: [], groups: [] }
const emptyResult: LookupResult = { items: [], total: 0, page: 1, options: { grades: [], classes: [], subjects: [], groups: [] } }
const sortFields = ['name', 'candidate_number', 'grade', 'class_name', 'subject', 'card', 'image_status'] as const
type SortField = typeof sortFields[number]

function buildSheetPages(sheet: Row | null): LazySheetPage[] {
  if (!sheet || !Array.isArray(sheet.pages)) return []
  return sheet.pages.map((p: Row, idx: number) => ({
    key: p.id || String(idx),
    label: p.side === 'back' ? '背面' : p.side === 'front' ? '正面' : `第 ${idx + 1} 页`,
    src: p.image_url,
  }))
}

export function SheetLookup({
  projectId,
  groupId,
  frozen = false,
  initialQuery = '',
  onOpenRescan,
}: {
  projectId: string
  groupId?: string
  frozen?: boolean
  initialQuery?: string
  onOpenRescan?: () => void
}) {
  const { message } = App.useApp()
  const [term, setTerm] = useState(initialQuery)
  const [input, setInput] = useState(initialQuery)
  const [page, setPage] = useState(1)
  const [sheet, setSheet] = useState<Row | null>(null)
  const [filters, setFilters] = useState<Filters>(emptyFilters)
  const [sort, setSort] = useState<{ field: SortField; order: 'ascend' | 'descend' | null }>({ field: 'candidate_number', order: null })
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [deleting, setDeleting] = useState(false)
  const [correctionTarget, setCorrectionTarget] = useState<ExceptionCorrectionTarget | null>(null)
  const [candidateTarget, setCandidateTarget] = useState<Row | null>(null)
  const [candidateInput, setCandidateInput] = useState('')
  const [candidateReason, setCandidateReason] = useState('')
  const [savingCandidate, setSavingCandidate] = useState(false)
  const [candidateSearch, setCandidateSearch] = useState('')
  const [candidateChoices, setCandidateChoices] = useState<Row[]>([])
  const [candidateChoice, setCandidateChoice] = useState<Row | null>(null)
  const [candidateCheck, setCandidateCheck] = useState<Row | null>(null)
  const [candidateLoading, setCandidateLoading] = useState(false)
  const [candidateChecking, setCandidateChecking] = useState(false)
  const [candidateError, setCandidateError] = useState('')

  useEffect(() => {
    if (!candidateTarget || !candidateSearch.trim()) {
      setCandidateChoices([])
      setCandidateLoading(false)
      return
    }
    let cancelled = false
    setCandidateChoices([])
    setCandidateLoading(true)
    setCandidateError('')
    const timer = window.setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q: candidateSearch.trim(), limit: '30' })
        const value = await request<{ items: Row[] }>(`/paper-workbench/groups/${candidateTarget.group_id}/students?${params}`)
        if (!cancelled) setCandidateChoices(value.items)
      } catch (e) {
        if (!cancelled) setCandidateError((e as Error).message)
      } finally {
        if (!cancelled) setCandidateLoading(false)
      }
    }, 250)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [candidateTarget, candidateSearch])

  useEffect(() => {
    setCandidateCheck(null)
    if (!candidateTarget || !candidateChoice) {
      setCandidateChecking(false)
      return
    }
    let cancelled = false
    setCandidateChecking(true)
    setCandidateError('')
    const params = new URLSearchParams({ candidate_number: candidateInput, exclude_submission_id: candidateTarget.id })
    void request<Row>(`/paper-workbench/groups/${candidateTarget.group_id}/check-candidate?${params}`)
      .then(value => { if (!cancelled) setCandidateCheck(value) })
      .catch(e => { if (!cancelled) setCandidateError((e as Error).message) })
      .finally(() => { if (!cancelled) setCandidateChecking(false) })
    return () => { cancelled = true }
  }, [candidateTarget, candidateChoice, candidateInput])

  useEffect(() => {
    setTerm(initialQuery)
    setInput(initialQuery)
    setPage(1)
    setFilters(emptyFilters)
    setSheet(null)
    setSelectedIds([])
    setSort({ field: 'candidate_number', order: null })
  }, [projectId, groupId, initialQuery])

  const params = new URLSearchParams({
    q: term,
    page: String(page),
    sort_by: sort.field,
    sort_order: sort.order === 'descend' ? 'desc' : 'asc',
  })
  if (groupId) params.set('group_id', groupId)
  for (const [key, name] of [
    ['grades', 'grade_ids'],
    ['classes', 'class_ids'],
    ['subjects', 'subject_ids'],
    ['groups', 'group_ids'],
  ] as const) {
    for (const id of filters[key]) params.append(name, id)
  }

  const result = useResource<LookupResult>(`/projects/${projectId}/scanned-sheets?${params}`, emptyResult)
  const data = result.data.scope?.project_id === projectId && (result.data.scope?.group_id || '') === (groupId || '')
    ? result.data
    : emptyResult

  function filter(key: keyof Filters, ids: string[]) {
    setFilters(current => ({ ...current, [key]: ids, ...(key === 'groups' && ids.length ? { subjects: [] } : {}) }))
    setPage(1)
    setSheet(null)
    setSelectedIds([])
  }

  async function deleteSheets(targetGroupId: string, submissionIds: string[]) {
    if (!targetGroupId || !submissionIds.length || deleting) return
    setDeleting(true)
    try {
      const res = await send<{ deleted_count: number }>(`/groups/${targetGroupId}/submissions/batch-delete`, {
        submission_ids: submissionIds,
        reason: '管理端在答题卡查询中删除答卷以便重扫',
      })
      setSelectedIds(prev => prev.filter(id => !submissionIds.includes(id)))
      if (sheet && submissionIds.includes(sheet.id)) setSheet(null)
      announceChanges(['submissions', 'scan-batches', 'pages', 'exceptions', 'results', 'review-progress'])
      await result.reload()
      message.success(`已删除 ${res.deleted_count} 份答题卡，可直接重新扫描`)
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setDeleting(false)
    }
  }

  async function saveCandidateNumber() {
    if (!candidateTarget || savingCandidate || candidateChecking || !candidateChoice
      || candidateCheck?.status !== 'available' || candidateCheck.student?.id !== candidateChoice.id) return
    const nextCandidate = candidateInput.trim()
    if (!/^\d+$/.test(nextCandidate)) {
      message.warning('请输入纯数字准考证号')
      return
    }
    setSavingCandidate(true)
    try {
      const updated = await send<Row>(
        `/submissions/${candidateTarget.id}/candidate-number`,
        {
          candidate_number: nextCandidate,
          target_student_id: candidateChoice.id,
          expected_candidate_number: candidateTarget.candidate_number || '',
          ...(candidateTarget.student_id ? { expected_student_id: candidateTarget.student_id } : {}),
          reason: candidateReason.trim() || '在答题卡查询中修改准考证号并重绑考生',
        },
        'PUT',
      )
      setCandidateTarget(null)
      setCandidateInput('')
      setCandidateReason('')
      announceChanges(['submissions', 'pages', 'rosters', 'groups', 'analysis', 'dashboard', 'exceptions', 'results', 'tasks', 'review-progress'])
      await result.reload()
      const displayName = updated?.student_name || updated?.student_snapshot?.name || nextCandidate
      const released = updated?.released_student
      message.success(`题卡已归入「${displayName}（${nextCandidate}）」${released?.status === 'unscanned' ? `，${released.name}已恢复未扫描` : ''}`)
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setSavingCandidate(false)
    }
  }

  const grades = data.options.grades.map(row => ({ value: row.id, label: row.name }))
  const fixed = groupId ? data.options.groups.find(row => row.id === groupId) : undefined
  const purged = Boolean(data.scope?.scans_purged)

  return (
    <Card
      title="答题卡查询与管理"
      extra={
        <Space wrap size={8}>
          <Button
            size="small"
            type="primary"
            ghost
            href={paperWorkbenchPath({
              projectId,
              groupId,
              view: 'admitted',
              returnHash: window.location.hash,
            })}
          >
            易名纠错工作台
          </Button>
          {onOpenRescan && (
            <Button size="small" onClick={onOpenRescan}>处理待核对题卡</Button>
          )}
          {groupId && !frozen && selectedIds.length > 0 && (
            <Popconfirm
              title={`确认删除所选 ${selectedIds.length} 份答题卡？`}
              description="仅允许删除尚未产生主观题评分的答题卡，删除后可直接重新扫描。"
              okText="确认删除"
              okButtonProps={{ danger: true }}
              onConfirm={() => void deleteSheets(groupId, selectedIds)}
            >
              <Button size="small" danger icon={<DeleteOutlined />} loading={deleting}>
                批量删除（{selectedIds.length}）
              </Button>
            </Popconfirm>
          )}
          <Button size="small" icon={<ReloadOutlined />} loading={result.loading} onClick={result.reload}>刷新</Button>
        </Space>
      }
    >
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <Space wrap align="start">
          <MultipleRecordSelect title="年级" value={filters.grades} onChange={ids => filter('grades', ids)} records={data.options.grades} />
          <MultipleRecordSelect
            title="班级"
            value={filters.classes}
            onChange={ids => filter('classes', ids)}
            records={data.options.classes}
            label={row => [row.grade, row.name].filter(Boolean).join(' · ')}
            columns={[{ title: '年级', dataIndex: 'grade' }, { title: '班级', dataIndex: 'name' }]}
            fields={[{ key: 'grade', label: '年级', options: grades, values: row => [row.grade_id] }]}
          />
          {!groupId && (
            <>
              {!filters.groups.length && (
                <MultipleRecordSelect title="科目" value={filters.subjects} onChange={ids => filter('subjects', ids)} records={data.options.subjects} />
              )}
              <MultipleRecordSelect
                title="题卡"
                value={filters.groups}
                onChange={ids => filter('groups', ids)}
                records={data.options.groups.filter(row => !filters.subjects.length || filters.subjects.includes(row.subject_id))}
                label={row => [row.subject, row.grade, row.name].filter(Boolean).join(' · ')}
                columns={[{ title: '科目', dataIndex: 'subject' }, { title: '年级', dataIndex: 'grade' }, { title: '题卡', dataIndex: 'name' }]}
                fields={[
                  { key: 'grade', label: '年级', options: grades, values: row => [row.grade_id] },
                  { key: 'subject', label: '科目', options: data.options.subjects.map(row => ({ value: row.id, label: row.name })), values: row => [row.subject_id] },
                ]}
              />
            </>
          )}
          {Object.values(filters).some(ids => ids.length > 0) && (
            <Button onClick={() => { setFilters(emptyFilters); setPage(1); setSheet(null); setSelectedIds([]) }}>重置范围</Button>
          )}
        </Space>

        {fixed && <Space wrap><Tag>{fixed.subject}</Tag><Tag>{fixed.grade}</Tag><Tag>{fixed.name}</Tag></Space>}

        <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
          <Input.Search
            className="list-search"
            value={input}
            onChange={event => setInput(event.target.value)}
            placeholder="输入姓名或准考证号查询"
            aria-label="搜索已入库答卷"
            maxLength={100}
            allowClear
            enterButton="查询"
            onSearch={value => {
              setPage(1)
              setTerm(value.trim())
              setSheet(null)
              setSelectedIds([])
            }}
          />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            原卷默认不自动加载，点击「查看原卷」后弹窗全屏缩放查看。
          </Typography.Text>
        </Space>

        <ErrorNotice error={result.error} retry={result.reload} />
        {purged && <Alert type="info" showIcon message="该考试的扫描文件已清理，名单、成绩和统计继续保留。" />}

        <Table<Row>
          serverSort
          rowKey="id"
          query=""
          loading={result.loading}
          dataSource={data.items}
          totalRows={data.total}
          rowSelection={groupId && !frozen ? { selectedRowKeys: selectedIds, onChange: keys => setSelectedIds(keys.map(String)) } : undefined}
          onChange={(_, __, sorting, extra) => {
            if (extra.action !== 'sort') return
            const selected = Array.isArray(sorting) ? sorting[0] : sorting
            const field = String(selected.field || selected.columnKey || 'candidate_number')
            if (!sortFields.includes(field as SortField)) return
            setSort({ field: selected.order ? (field as SortField) : 'candidate_number', order: selected.order || null })
            setPage(1)
            setSheet(null)
          }}
          pagination={{
            current: page,
            pageSize: 20,
            total: data.total,
            showSizeChanger: false,
            onChange: next => {
              setPage(next)
              setSheet(null)
            },
          }}
          locale={{ emptyText: term || Object.values(filters).some(ids => ids.length) ? '未找到匹配的已入库答卷' : '暂无已入库答卷' }}
          columns={[
            { title: '姓名', dataIndex: 'name' },
            { title: '准考证号', dataIndex: 'candidate_number' },
            { title: '年级', dataIndex: 'grade' },
            { title: '班级', dataIndex: 'class_name' },
            ...(!groupId ? [{ title: '科目', dataIndex: 'subject' }, { title: '题卡', dataIndex: 'card' }] : []),
            {
              title: '扫描图像',
              dataIndex: 'image_status',
              render: (value: string) => <Tag color={value === 'available' ? 'green' : undefined}>{value === 'purged' ? '已清理' : value === 'available' ? '可查看' : '暂无图像'}</Tag>,
            },
            {
              title: '操作',
              className: 'row-actions',
              render: (_: unknown, row: Row) => (
                <ListActionGroup>
                  <ListActionButton
                    icon={<EyeOutlined />}
                    disabled={purged || row.image_status !== 'available' || !row.pages?.length}
                    onClick={() => setSheet(row)}
                  >
                    查看原卷
                  </ListActionButton>
                  {!frozen && (
                    <ListActionButton
                      icon={<IdcardOutlined />}
                      href={paperWorkbenchPath({
                        projectId,
                        groupId: row.group_id,
                        submissionId: row.id,
                        view: 'admitted',
                        returnHash: window.location.hash,
                      })}
                    >
                      工作台改绑
                    </ListActionButton>
                  )}
                  {!frozen && (
                    <ListActionButton
                      onClick={() => {
                        setCandidateTarget(row)
                        setCandidateInput('')
                        setCandidateSearch('')
                        setCandidateChoice(null)
                        setCandidateCheck(null)
                        setCandidateError('')
                        setCandidateReason('')
                      }}
                    >
                      快捷改号
                    </ListActionButton>
                  )}
                  {!frozen && !purged && (
                    <ListActionButton
                      icon={<EditOutlined />}
                      onClick={() =>
                        setCorrectionTarget({
                          mode: 'submission',
                          groupId: row.group_id,
                          submissionId: row.id,
                          initialReason: '在答题卡查询中修改识读或换页',
                        })
                      }
                    >
                      修改识读
                    </ListActionButton>
                  )}
                  {!frozen && (
                    <Popconfirm
                      title={`确认删除「${row.name || row.candidate_number}」的答题卡？`}
                      description="仅允许删除尚未产生主观题评分的答卷，删除后可重新扫描。"
                      okText="确认删除"
                      okButtonProps={{ danger: true }}
                      onConfirm={() => void deleteSheets(row.group_id, [row.id])}
                    >
                      <ListActionButton danger icon={<DeleteOutlined />} disabled={deleting}>
                        删除
                      </ListActionButton>
                    </Popconfirm>
                  )}
                </ListActionGroup>
              ),
            },
          ].map(column => ('dataIndex' in column ? { ...column, sortOrder: column.dataIndex === sort.field ? sort.order : null } : column))}
        />
      </Space>

      <FullscreenSheetModal
        open={!!sheet}
        title={sheet ? `${sheet.name || '学生'} · ${sheet.candidate_number} · ${sheet.subject}` : '查看原卷'}
        pages={buildSheetPages(sheet)}
        onClose={() => setSheet(null)}
      />

      <Modal
        title="快捷改号 · 更正题卡归属"
        open={!!candidateTarget}
        confirmLoading={savingCandidate}
        maskClosable={!savingCandidate}
        closable={!savingCandidate}
        keyboard={!savingCandidate}
        okText="确认题卡归属"
        okButtonProps={{ disabled: !candidateChoice || candidateChecking || candidateCheck?.status !== 'available'
          || candidateCheck.student?.id !== candidateChoice.id || candidateChoice.id === candidateTarget?.student_id }}
        onCancel={() => {
          if (!savingCandidate) setCandidateTarget(null)
        }}
        onOk={() => void saveCandidateNumber()}
      >
        {candidateTarget && (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Alert
              type="info"
              showIcon
              message={`当前绑定：${candidateTarget.name || '未匹配姓名'}（${candidateTarget.candidate_number || '无考号'}）`}
              description={[
                [candidateTarget.grade, candidateTarget.class_name, candidateTarget.subject, candidateTarget.card].filter(Boolean).join(' · '),
                '选择实际作答考生后，整份题卡连同识读、评分转归该考生。原考生释放这份题卡的扫描占位，保留应考名单；本科目没有其他答卷时恢复未扫描。',
              ].filter(Boolean).join(' — ')}
              action={
                !purged && candidateTarget.image_status === 'available' && candidateTarget.pages?.length ? (
                  <Button size="small" icon={<EyeOutlined />} onClick={() => setSheet(candidateTarget)}>
                    查看原卷
                  </Button>
                ) : undefined
              }
            />
            <Form layout="vertical">
              <Form.Item label="实际作答考生" required>
                <Select
                  showSearch
                  allowClear
                  filterOption={false}
                  value={candidateChoice?.id}
                  disabled={savingCandidate}
                  loading={candidateLoading}
                  placeholder="输入姓名或准考证号，选择实际作答考生"
                  notFoundContent={candidateLoading ? '正在查询考生…' : candidateSearch ? '未找到匹配考生' : '请输入姓名或准考证号'}
                  options={[...new Map([...(candidateChoice ? [candidateChoice] : []), ...candidateChoices].map(row => [row.id, row])).values()].map(row => ({
                    value: row.id,
                    label: `${row.name}（${row.candidate_number}） · ${row.class_name || '未分班'} · ${row.occupancy === 'none' ? '未扫描' : '已有答卷'}`,
                  }))}
                  autoFocus
                  onSearch={value => {
                    setCandidateSearch(value)
                    if (value) {
                      setCandidateChoice(null)
                      setCandidateInput('')
                      setCandidateCheck(null)
                    }
                  }}
                  onChange={id => {
                    const choice = candidateChoices.find(row => row.id === id) || (candidateChoice?.id === id ? candidateChoice : null)
                    setCandidateChoice(choice)
                    setCandidateInput(choice?.candidate_number || '')
                    setCandidateCheck(null)
                    setCandidateError('')
                  }}
                />
              </Form.Item>
              {candidateError && <Alert type="error" showIcon message={candidateError} style={{ marginBottom: 16 }} />}
              {candidateChoice && <Alert
                style={{ marginBottom: 16 }}
                showIcon
                type={candidateChecking ? 'info' : candidateCheck?.status === 'available' ? 'success' : 'warning'}
                message={candidateChecking ? '正在核对本科目扫描状态…' : candidateCheck?.status === 'available'
                  ? `题卡将归入：${candidateChoice.name}（${candidateInput}）`
                  : candidateCheck?.message || '请重新选择考生'}
                description={candidateCheck?.status === 'available'
                  ? `${candidateTarget.name}（${candidateTarget.candidate_number}）将释放这份题卡的扫描占位。`
                  : undefined}
              />}
              <Form.Item label="更正说明（选填）" style={{ marginBottom: 0 }}>
                <Input.TextArea
                  rows={2}
                  value={candidateReason}
                  disabled={savingCandidate}
                  placeholder="例如：原涂卡错位，核对原卷后更正为正确考生"
                  maxLength={200}
                  onChange={e => setCandidateReason(e.target.value)}
                />
              </Form.Item>
            </Form>
          </Space>
        )}
      </Modal>

      <ExceptionCorrectionModal
        target={correctionTarget}
        onClose={() => setCorrectionTarget(null)}
        onSaved={async () => {
          await result.reload()
        }}
      />
    </Card>
  )
}
