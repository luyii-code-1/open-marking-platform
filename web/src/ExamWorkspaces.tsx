import { useEffect, useState, type ReactNode } from 'react'
import { PlusOutlined, RightOutlined } from '@ant-design/icons'
import { Alert, App, Card, Dropdown, Empty, Form, Input, Modal, Popconfirm, Progress, Select, Space, Tabs, Tag, Tooltip, Typography } from 'antd'
import { Button } from './Button'
import { TemplateCreationField } from './TemplateCreationField'
import { CardConversionFields, ConversionWorkspace, ScopeConversionPanel, readConversionDeleteReturn, writeConversionDeleteReturn } from './ConversionWorkspace'
import { Table } from './DataTable'
import { ErrorNotice } from './EntityTable'
import { HierarchyDelete } from './HierarchyDelete'
import { gradeColor } from './SchoolTags'
import { GRADE_PRESETS, MultiTagPicker, TagPicker } from './TagPicker'
import { announceChanges, send, useResource, type Row, type Template } from './api'
import { examPath, groupGradeIds, subjectGrades, unassignedGrade } from './examNavigation'
import { loadPage } from './loadPage'
import { rowNavigation } from './rowNavigation'

const SheetLookup = loadPage(() => import('./SheetLookup').then(module => ({ default: module.SheetLookup })))
const AnswerPool = loadPage(() => import('./AnswerPool').then(module => ({ default: module.AnswerPool })))
const Roster = loadPage(() => import('./Roster').then(module => ({ default: module.Roster })))
const Scans = loadPage(() => import('./Management').then(module => ({ default: module.Scans })))
const ReviewAllocation = loadPage(() => import('./ReviewAllocation').then(module => ({ default: module.ReviewAllocation })))
const Exceptions = loadPage(() => import('./Exceptions').then(module => ({ default: module.Exceptions })))
export const StatisticsResults = loadPage(() => import('./StatisticsWorkspace').then(module => ({ default: module.StatisticsResults })))
export const StatisticsOverviewPanel = loadPage(() => import('./StatisticsWorkspace').then(module => ({ default: module.StatisticsOverviewPanel })))
const Results = loadPage(() => import('./Results').then(module => ({ default: module.Results })))

export function ExamStatusTag({ row }: { row: Row }) {
  const status = row.exam_status || 'in_progress'
  const manual = row.exam_status_mode && row.exam_status_mode !== 'auto'
  const label = status === 'completed' ? '已完成' : status === 'pending_review' ? '等待审查' : '进行中'
  const color = status === 'completed' ? 'default' : status === 'pending_review' ? 'warning' : 'processing'
  return (
    <Space size={4}>
      <Tag color={color} style={{ marginInlineEnd: 0 }}>
        {label}
      </Tag>
      {manual && <Tag style={{ marginInlineEnd: 0 }}>手动</Tag>}
    </Space>
  )
}

export function ExamStatusMenu({ row, refresh }: { row: Row; refresh: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const { message } = App.useApp()
  const mode = row.exam_status_mode || 'auto'
  const autoText = row.auto_exam_status === 'pending_review' ? '等待审查' : '进行中'

  async function update(nextMode: 'auto' | 'in_progress' | 'pending_review' | 'completed') {
    if (busy || nextMode === mode) return
    setBusy(true)
    try {
      await send(`/projects/${row.id}/exam-status`, { mode: nextMode }, 'PUT')
      announceChanges(['projects', 'exam-catalog', 'review-projects'])
      await refresh()
      message.success(
        nextMode === 'auto'
          ? '已恢复自动判断考试状态'
          : nextMode === 'completed'
            ? '已手动结束并标记为已完成'
            : nextMode === 'pending_review'
              ? '已设为等待审查'
              : '已设为进行中',
      )
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dropdown
      menu={{
        selectedKeys: [mode],
        items: [
          { key: 'auto', label: `自动判断（当前自动：${autoText}）`, onClick: () => void update('auto') },
          { key: 'in_progress', label: '手动设为进行中', onClick: () => void update('in_progress') },
          { key: 'pending_review', label: '手动设为等待审查', onClick: () => void update('pending_review') },
          { key: 'completed', label: '手动结束（标记为已完成）', onClick: () => void update('completed') },
        ],
      }}
    >
      <Button type="link" loading={busy}>
        考试状态
      </Button>
    </Dropdown>
  )
}

export function Rename({ kind, row, refresh }: { kind: string; row: Row; refresh: () => Promise<void> }) {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const { message } = App.useApp()

  return (
    <>
      <Button
        type="link"
        onClick={() => {
          setName(row.name)
          setOpen(true)
        }}
      >
        编辑
      </Button>
      <Modal
        title="编辑名称"
        open={open}
        onCancel={() => !busy && setOpen(false)}
        confirmLoading={busy}
        okButtonProps={{ disabled: !name.trim() }}
        onOk={async () => {
          setBusy(true)
          try {
            await send(`/${kind}/${row.id}/name`, { name }, 'PUT')
            setOpen(false)
            await refresh()
          } catch (e) {
            message.error((e as Error).message)
          } finally {
            setBusy(false)
          }
        }}
      >
        <Input value={name} onChange={e => setName(e.target.value)} maxLength={100} />
      </Modal>
    </>
  )
}

export function StatisticsGradeField({ grades, initialValue, retained = [] }: {
  grades: Row[]; initialValue?: string[]; retained?: string[]
}) {
  return (
    <Form.Item name="grade_ids" label="适用年级" initialValue={initialValue}
      rules={[{ type: 'array', required: true, min: 1, message: '请至少选择一个年级' }]}>
      <MultiTagPicker aria-label="适用年级" options={grades.filter(g => !g.archived || retained.includes(g.id))
        .map(g => ({ label: g.name, value: g.id, color: gradeColor(g.name) }))}
        emptyText={<a href="#/people/grades">请先创建年级</a>} />
    </Form.Item>
  )
}

export function CardGrade({ group, grades, onSaved, statistics = false }: {
  group: Row; grades: Row[]; onSaved: () => Promise<void>; statistics?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [form] = Form.useForm()
  const { message } = App.useApp()

  async function save(body: object) {
    setBusy(true)
    try {
      await send(`/groups/${group.id}/grade`, body, 'PUT')
      setOpen(false)
      await onSaved()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Button
        type="link"
        disabled={group.frozen}
        onClick={() => {
          form.setFieldsValue(statistics ? { grade_ids: groupGradeIds(group) } : { grade_id: group.grade_id })
          setOpen(true)
        }}
      >
        {group.grade_id ? '调整年级' : '设置年级'}
      </Button>
      <Modal
        title={`设置年级 · ${group.name === 'Default' ? '默认题卡' : group.name}`}
        open={open}
        onCancel={() => !busy && setOpen(false)}
        onOk={() => form.submit()}
        confirmLoading={busy}
      >
        <Form form={form} layout="vertical" onFinish={save}>
          {statistics ? <StatisticsGradeField grades={grades} retained={groupGradeIds(group)} />
            : <Form.Item name="grade_id" label="全局年级" rules={[{ required: true, message: '请选择年级' }]}>
            <TagPicker
              options={grades
                .filter(g => !g.archived || g.id === group.grade_id)
                .map(g => ({ label: g.name, value: g.id, color: gradeColor(g.name) }))}
            />
          </Form.Item>}
        </Form>
      </Modal>
    </>
  )
}

export function SubjectGrades({
  subject,
  groups,
  grades,
  onEnter,
  refresh,
  statistics = false,
}: {
  subject: Row
  groups: Row[]
  grades: Row[]
  onEnter: (id: string) => void
  refresh: () => Promise<void>
  statistics?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [form] = Form.useForm()
  const { message } = App.useApp()
  const [editing, setEditing] = useState<Row | null>(null)
  const [editForm] = Form.useForm()
  const rows = subjectGrades(subject, groups, grades)
  const available = grades.filter(g => !g.archived)

  async function save(body: object) {
    setBusy(true)
    try {
      const card = (await send('/groups', { subject_id: subject.id, ...body })) as Row
      await refresh()
      setOpen(false)
      form.resetFields()
      onEnter(card.grade_id)
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function edit(body: object) {
    if (!editing) return
    setBusy(true)
    try {
      await send(`/grades/${editing.id}`, body, 'PUT')
      await refresh()
      setEditing(null)
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function remove(id: string) {
    try {
      await send(`/subjects/${subject.id}/grades/${id}`, undefined, 'DELETE')
      await refresh()
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  return (
    <Card>
      <Table
        rowKey="id"
        dataSource={rows}
        toolbar={
          <Button type="primary" icon={<PlusOutlined />} disabled={!available.length} onClick={() => setOpen(true)}>
            创建题卡
          </Button>
        }
        onRow={row => rowNavigation(() => onEnter(row.id), row.name)}
        columns={[
          {
            title: '年级',
            dataIndex: 'name',
            render: (name: string, row: Row) => (
              <Button type="link" onClick={() => onEnter(row.id)}>
                {name}
              </Button>
            ),
          },
          { title: '题卡', dataIndex: 'count', render: n => `${n} 份` },
          {
            title: '操作',
            className: 'row-actions',
            render: (_: unknown, row: Row) =>
              row.id === unassignedGrade ? (
                <Button type="link" onClick={() => onEnter(row.id)}>
                  设置题卡年级
                </Button>
              ) : (
                <Space>
                  <Button
                    type="link"
                    onClick={() => {
                      editForm.setFieldsValue({ name: row.name })
                      setEditing(row)
                    }}
                  >
                    编辑
                  </Button>
                  <Tooltip title={row.count ? '请先调整该年级下的题卡或删除题卡' : undefined}>
                    <span>
                      <Popconfirm
                        title="移除该科目的年级关联？"
                        description="全局年级、班级和学生资料保留。"
                        disabled={!!row.count}
                        onConfirm={() => remove(row.id)}
                      >
                        <Button type="link" danger disabled={!!row.count}>
                          移除
                        </Button>
                      </Popconfirm>
                    </span>
                  </Tooltip>
                </Space>
              ),
          },
        ]}
        locale={{ emptyText: '创建题卡时选择所属年级' }}
      />
      {!grades.some(g => !g.archived) && (
        <Typography.Text type="secondary">
          <a href="#/people/grades">前往「人员与班级 / 年级」创建年级</a>
        </Typography.Text>
      )}
      <Modal title="编辑年级" open={!!editing} onCancel={() => !busy && setEditing(null)} onOk={() => editForm.submit()} confirmLoading={busy}>
        <Typography.Paragraph type="secondary">
          年级属于全局资料，名称修改会同步显示在所有考试及人员管理中。
        </Typography.Paragraph>
        <Form form={editForm} layout="vertical" onFinish={edit}>
          <Form.Item name="name" label="年级名称" rules={[{ required: true, whitespace: true, message: '请填写年级名称' }]}>
            <TagPicker
              allowCustom
              maxLength={60}
              options={GRADE_PRESETS.map(g => ({ label: g, value: g, color: gradeColor(g) }))}
              customPlaceholder="点击标签快速填充或输入年级名称"
            />
          </Form.Item>
        </Form>
      </Modal>
      <Modal title="创建题卡" open={open} onCancel={() => !busy && setOpen(false)} onOk={() => form.submit()} confirmLoading={busy}>
        <Form form={form} layout="vertical" onFinish={save}>
          <Form.Item name="name" label="题卡名称" rules={[{ required: true, whitespace: true }]}>
            <Input />
          </Form.Item>
          {statistics ? <StatisticsGradeField grades={available} />
            : <Form.Item name="grade_id" label="所属年级" rules={[{ required: true, message: '请选择年级' }]}>
            <TagPicker options={available.map(g => ({ label: g.name, value: g.id, color: gradeColor(g.name) }))} />
          </Form.Item>}
          <Form.Item name="template_creation" label="制卡方式" initialValue="native">
            <TemplateCreationField />
          </Form.Item>
          {!statistics && <CardConversionFields projectId={subject.project_id} />}
        </Form>
      </Modal>
    </Card>
  )
}

export function ScopedWorkspace({
  project,
  subject,
  gradeId,
  section,
  onSection,
  onReload,
  children,
}: {
  project: Row
  subject: Row
  gradeId?: string
  section?: string
  onSection: (section?: string) => void
  onReload?: () => Promise<unknown>
  children: ReactNode
}) {
  const statistics = project.category === 'statistics'
  const canBindConversion = !statistics && gradeId !== unassignedGrade
  const activeKey = section === 'results' ? 'results' : section === 'conversions' && canBindConversion ? 'conversions' : 'cards'
  return (
    <Tabs
      activeKey={activeKey}
      onChange={key => onSection(key === 'cards' ? undefined : key)}
      items={[
        { key: 'cards', label: statistics ? '扫描单位' : gradeId ? '题卡' : '年级', children },
        ...(canBindConversion
          ? [
              {
                key: 'conversions',
                label: '赋分设置',
                children: (
                  <ScopeConversionPanel
                    projectId={project.id}
                    kind="subjects"
                    targetId={subject.id}
                    gradeId={gradeId}
                    subjectId={subject.id}
                    scopeTitle={gradeId ? '年级赋分绑定设置' : '科目默认赋分设置'}
                    onChanged={onReload}
                  />
                ),
              },
            ]
          : []),
        {
          key: 'results',
          label: statistics ? '统计结果' : '成绩',
          children: statistics ? (
            <StatisticsOverviewPanel
              project={project}
              subjectId={subject.id}
              gradeId={gradeId}
              onReload={onReload ?? (async () => {})}
            />
          ) : (
            <Results admin projectId={project.id} subjectId={subject.id} gradeId={gradeId} />
          ),
        },
      ]}
    />
  )
}

function GroupOverview({ group, projectId, onSection, statistics, anonymous }: { group: Row; projectId: string; onSection: (section: string, exceptionTab?: 'anomalies' | 'objective') => void; statistics: boolean; anonymous: boolean }) {
  const workflow = useResource<Row>(`/groups/${group.id}/workflow`, {} as Row)
  const templates = useResource<Template[]>('/templates', [])
  const roster = useResource<any>(`/groups/${group.id}/roster`, null)
  const template = templates.data.find(t => t.id === group.template_id)
  const drafts = templates.data.filter(t => t.group_id === group.id && t.status === 'draft')
  const jobs = useResource<Row[]>(`/jobs?project_id=${projectId}`, [])
  const [reprocessing, setReprocessing] = useState(false)
  const { message } = App.useApp()

  const recent = jobs.data
    .filter(j => j.kind === 'objective-reprocess' && j.payload?.group_id === group.id)
    .sort((a, b) => b.created_at - a.created_at)[0]
  const active = recent && ['pending', 'running'].includes(recent.status)
  const reprocessFailures: Row[] = recent?.result?.failed_pages || []

  useEffect(() => {
    const timer = setInterval(
      () => {
        if (document.visibilityState === 'visible') {
          void workflow.reload()
          if (active) void jobs.reload()
        }
      },
      active ? 2000 : 15000,
    )
    return () => clearInterval(timer)
  }, [active, workflow.reload, jobs.reload])

  async function reprocess() {
    setReprocessing(true)
    try {
      await send(`/groups/${group.id}/objective/reprocess`)
      await jobs.reload()
      message.success('客观题重新识别已提交，后台会继续处理')
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setReprocessing(false)
    }
  }

  const w = workflow.data
  const entries = [
    {
      key: 'template',
      label: '制版工作台',
      detail: template ? `${template.name} · 已发布` : drafts.length ? `${drafts.length} 份草稿待发布` : '创建或从题卡库选用版式',
    },
    {
      key: 'roster',
      label: '应考名单',
      detail: roster.data?.configured ? `${roster.data.students.length} 名学生 · ${roster.data.mode === 'selected' ? '指定名单' : '年级全体'}` : '设置年级或导入名单',
    },
    {
      key: 'scans',
      label: '扫描与补扫',
      detail: workflow.data.group_id
        ? `已入库实考 ${workflow.data.scanned} 人 · ${workflow.data.open_batches} 条记录待完成`
        : '查看扫描记录、页面与配对情况',
    },
    {
      key: 'marking',
      label: '阅卷分配',
      detail: workflow.data.results ? `${workflow.data.results.pending} 份答卷待结分` : '管理阅卷池与仲裁池',
    },
    {
      key: 'exceptions',
      label: '异常核查',
      detail: workflow.data.group_id ? `${workflow.data.open_exceptions} 项待核查` : '核查识别与评阅中的待处理事项',
    },
    {
      key: 'results',
      label: statistics ? '统计结果' : '成绩',
      detail: statistics ? '查看各题选项的份数与占比' : group.frozen ? '成绩已发布 · 成绩复核' : w.in_review ? '成绩复核中 · 重新发布' : '检查统计并确认发布',
    },
    {
      key: 'conversions',
      label: '赋分设置',
      detail: group.conversion_id && group.conversion_mode !== 'none' ? '已启用赋分 · 查看或调整方案' : '当前不赋分 · 可启用赋分方案',
    },
  ]
  const percent = (done: number, total: number) => (total ? Math.round((done / total) * 100) : 0)

  return (
    <>
      <ErrorNotice
        error={templates.error || roster.error || workflow.error}
        retry={() => {
          void templates.reload()
          void roster.reload()
          void workflow.reload()
        }}
      />
      {w.scan && (
        <Card
          title="题卡流程"
          extra={
            <Space>
              <Tag color={w.published ? 'green' : w.in_review ? 'blue' : undefined}>
                {statistics ? (w.published ? '收集已结束' : '收集中') : w.published ? '成绩已发布' : w.in_review ? '成绩复核中' : '成绩未发布'}
              </Tag>
              <Button loading={workflow.loading} onClick={workflow.reload}>
                刷新
              </Button>
            </Space>
          }
        >
          <div className="card-flow-grid">
            <section>
              <h4>
                扫描与入库 <span>份</span>
              </h4>
              <strong>
                {w.scan.received}{anonymous ? '' : ' / '+(w.scan.expected ?? '待设置')}
              </strong>
              {!anonymous && <Progress percent={percent(w.scan.received, w.scan.expected)} size="small" showInfo={false} />}
              <Space wrap>
                {!anonymous && <span>待扫描 {w.scan.pending}</span>}
                <span>异常 {w.scan.exceptions}</span>
                {!statistics && <span>缺考 {w.scan.absent}</span>}
              </Space>
              <Button type="link" onClick={() => onSection('scans')}>
                查看扫描记录
              </Button>
              {statistics && <Popconfirm title="重新识别当前题卡的选择题？" onConfirm={reprocess}
                disabled={!!active || reprocessing || !w.objective_reprocess_allowed}>
                <Button type="link" loading={reprocessing} disabled={!!active || !w.objective_reprocess_allowed}>
                  重新自动识别
                </Button>
              </Popconfirm>}
            </section>
            {!statistics && <section>
              <h4>
                客观题阅卷 <span>题次</span>
              </h4>
              <strong>
                {w.objective.completed} / {w.objective.total}
              </strong>
              <Progress percent={percent(w.objective.completed, w.objective.total)} size="small" showInfo={false} />
              <Space wrap>
                <span>待处理 {w.objective.pending}</span>
                <span>异常 {w.objective.exceptions}</span>
                <span>未扫描 {w.objective.unscanned}</span>
              </Space>
              <Space wrap size={4}>
                <Button type="link" onClick={() => onSection('exceptions', 'objective')}>
                  查看详细记录与重批
                </Button>
                <Popconfirm
                  title="重新识别当前题卡的客观题？"
                  description="从扫描原图重新读取填涂并计分，保留人工更正和主观题评分。"
                  onConfirm={reprocess}
                  disabled={!!active || reprocessing || !w.objective_reprocess_allowed}
                >
                  <Button type="link" loading={reprocessing} disabled={!!active || !w.objective_reprocess_allowed}>
                    重新自动识别
                  </Button>
                </Popconfirm>
              </Space>
            </section>}
            {!statistics && <section>
              <h4>
                主观题阅卷 <span>题次</span>
              </h4>
              <strong>
                {w.subjective.completed} / {w.subjective.total}
              </strong>
              <Progress percent={percent(w.subjective.completed, w.subjective.total)} size="small" showInfo={false} />
              <Space wrap>
                <span>待评 {w.subjective.pending}</span>
                <span>待仲裁 {w.subjective.arbitration}</span>
                <span>异常 {w.subjective.exceptions}</span>
                <span>未扫描 {w.subjective.unscanned}</span>
              </Space>
              <Button type="link" onClick={() => onSection('marking')}>
                查看教师进度
              </Button>
            </section>}
          </div>
          {w.scans_purged && <Alert type="info" showIcon message={statistics ? '扫描文件已清理，统计结果保留。' : '扫描文件已清理，成绩与评分记录保留。'} style={{ marginTop: 12 }} />}
          {!!w.regrades && (
            <Tag color="orange" style={{ marginTop: 12 }}>
              待重阅 {w.regrades} 项
            </Tag>
          )}
          {recent && (
            <Alert
              style={{ marginTop: 12 }}
              type={recent.status === 'failed' ? 'error' : reprocessFailures.length ? 'warning' : recent.status === 'completed' ? 'success' : 'info'}
              showIcon
              message={`客观题重新识别：${reprocessFailures.length ? `${recent.result.updated_pages} 页已更新，${reprocessFailures.length} 页需核查` : recent.status === 'running' && recent.progress_total ? `处理中（${recent.progress_current}/${recent.progress_total}）` : ({ pending: '等待处理', running: '处理中', completed: '已完成', failed: '处理失败' } as Record<string, string>)[recent.status] || recent.status}`}
              description={recent.error_detail || (reprocessFailures.length ? reprocessFailures.slice(0, 3).map(f => f.reason).join('；') : recent.phase)}
              action={
                <Button
                  onClick={() => {
                    void jobs.reload()
                    void workflow.reload()
                  }}
                >
                  刷新状态
                </Button>
              }
            />
          )}
        </Card>
      )}
      <div className="group-work-grid">
        {entries.filter(item => (!statistics || !['marking','conversions'].includes(item.key)) && (!anonymous || item.key!=='roster')).map(item => (
          <button type="button" className="workspace-entry" key={item.key} onClick={() => onSection(item.key)}>
            <span className="workspace-entry-title">
              {item.label}
              <RightOutlined />
            </span>
            <span className="workspace-entry-detail">{item.detail}</span>
          </button>
        ))}
      </div>
    </>
  )
}

export function GroupWorkspace({
  group,
  project,
  section,
  onSection,
  exceptionTab,
  scanTab,
  onScanTab,
  sections,
  renderTemplateEditor,
}: {
  group: Row
  project: Row
  section: string
  onSection: (section: string, exceptionTab?: 'anomalies' | 'objective') => void
  exceptionTab?: 'anomalies' | 'objective'
  scanTab: string
  onScanTab: (tab: string) => void
  sections: readonly (readonly [string, string])[]
  renderTemplateEditor: (groupId: string) => ReactNode
}) {
  const [dismissReturnBanner, setDismissReturnBanner] = useState(false)
  const deleteReturn = !dismissReturnBanner ? readConversionDeleteReturn() : null
  const statistics = project.category === 'statistics'
  const groups = useResource<Row[]>(statistics ? '/groups' : null, [])
  const closed = groups.data.find(item => item.id === group.id)?.frozen ?? group.frozen
  const templates = useResource<Template[]>(statistics ? '/templates' : null, [])
  const activeTemplate = templates.data.find(t => t.id === group.template_id)
  const anonymous = statistics && activeTemplate?.candidate_enabled === false
  const visibleSections = sections.filter(([key]) => key !== 'template' &&
    (!statistics || !['marking','conversions'].includes(key)) && (!anonymous || !['roster','sheets'].includes(key)))
  return (
    <>
      {deleteReturn && !statistics && section === 'results' && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message={`正在处理待删方案「${deleteReturn.schemeName}」关联题卡的复核/快照`}
          description={
            group.frozen
              ? '若需调整或解绑本题卡赋分，请先在下方发起「成绩复核」，随后前往「赋分」页签解除绑定。'
              : '本题卡当前未锁定；请点击右侧「前往题卡赋分」调整绑定，或返回方案页重新核查引用。'
          }
          action={
            <Space wrap>
              <Button size="small" onClick={() => onSection('conversions')}>
                前往题卡赋分
              </Button>
              <Button
                size="small"
                type="primary"
                onClick={() => {
                  window.location.hash = deleteReturn.returnHash
                }}
              >
                返回方案页并重新核查
              </Button>
              <Button
                size="small"
                type="text"
                onClick={() => {
                  writeConversionDeleteReturn(null)
                  setDismissReturnBanner(true)
                }}
              >
                忽略
              </Button>
            </Space>
          }
        />
      )}
      {group.frozen && !statistics && section !== 'results' && (
        <Alert
          type="info"
          showIcon
          message={project.scans_purged ? '扫描文件已清理，可在「成绩」中查询或导出。' : '成绩已发布。如需更正答卷、名单或评分，请先到「成绩」发起复核。'}
          action={
            <Button onClick={() => onSection('results')}>{project.scans_purged ? '查看成绩' : '前往成绩复核'}</Button>
          }
        />
      )}
      <Tabs
        activeKey={visibleSections.some(([key]) => key === section) ? section : 'overview'}
        onChange={key => onSection(key)}
        tabBarExtraContent={<Button onClick={() => onSection('template')}>制版工作台</Button>}
        items={visibleSections
          .map(([key, label]) => ({
            key,
            label: statistics && key === 'results' ? '统计结果' : label,
            children:
              key === 'sheets' ? (
                <SheetLookup key={group.id} projectId={project.id} groupId={group.id} />
              ) : key === 'overview' ? (
                <GroupOverview group={group} projectId={project.id} onSection={onSection} statistics={statistics} anonymous={anonymous} />
              ) : (key === 'scans' || key === 'marking') && !group.template_id ? (
                <Card>
                  <Empty description={key === 'scans' ? '发布题卡后即可开始扫描与导入' : '发布题卡后即可分配教师与阅卷'}>
                    <Button type="primary" onClick={() => onSection('template')}>
                      前往制版工作台
                    </Button>
                  </Empty>
                </Card>
              ) : key === 'template' ? (
                renderTemplateEditor(group.id)
              ) : key === 'roster' ? (
                <Roster groupId={group.id} statistics={statistics} />
              ) : key === 'scans' ? (
                <Scans groupId={group.id} tab={scanTab} onTab={onScanTab} />
              ) : key === 'marking' ? (
                <Tabs
                  defaultActiveKey="teachers"
                  items={[
                    { key: 'answers', label: '答卷池', children: <AnswerPool groupId={group.id} projectId={project.id} /> },
                    { key: 'teachers', label: '阅卷池', children: <ReviewAllocation templateId={group.template_id} frozen={!!group.frozen} /> },
                  ]}
                />
              ) : key === 'exceptions' ? (
                <Exceptions groupId={group.id} initialTab={exceptionTab || 'anomalies'} onTabChange={tab => onSection('exceptions', tab)} />
              ) : key === 'conversions' ? (
                <ConversionWorkspace
                  projectId={project.id}
                  groupId={group.id}
                  subjectId={group.subject_id}
                  gradeId={group.grade_id || unassignedGrade}
                />
              ) : statistics ? (
                <StatisticsResults endpoint={'/projects/'+project.id+'/statistics'} groupId={group.id} name={group.name}
                  closed={!!closed} canChange={!project.scans_purged} onCollectionChange={groups.reload} />
              ) : (
                <Results admin projectId={project.id} groupId={group.id} />
              ),
          }))}
      />
    </>
  )
}
