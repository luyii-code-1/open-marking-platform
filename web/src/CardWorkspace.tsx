import { useEffect, useState, type ReactNode } from 'react'
import { CheckCircleFilled, ClockCircleOutlined, RightOutlined, WarningOutlined } from '@ant-design/icons'
import { Alert, App, Card, Empty, Popconfirm, Progress, Space, Tabs, Tag, Typography } from 'antd'
import { AnswerStatusTag } from './AnswerKeyPanel'
import { Button } from './Button'
import { ConversionWorkspace, readConversionDeleteReturn, writeConversionDeleteReturn } from './ConversionWorkspace'
import { ErrorNotice } from './EntityTable'
import { ListActionButton } from './ListActions'
import { send, useResource, type Row, type Template } from './api'
import { unassignedGrade } from './examNavigation'
import { loadPage } from './loadPage'

const SheetLookup = loadPage(() => import('./SheetLookup').then(module => ({ default: module.SheetLookup })))
const AnswerPool = loadPage(() => import('./AnswerPool').then(module => ({ default: module.AnswerPool })))
const Roster = loadPage(() => import('./Roster').then(module => ({ default: module.Roster })))
const Scans = loadPage(() => import('./Management').then(module => ({ default: module.Scans })))
const ReviewAllocation = loadPage(() => import('./ReviewAllocation').then(module => ({ default: module.ReviewAllocation })))
const Exceptions = loadPage(() => import('./Exceptions').then(module => ({ default: module.Exceptions })))
const StatisticsResults = loadPage(() => import('./StatisticsWorkspace').then(module => ({ default: module.StatisticsResults })))
const Results = loadPage(() => import('./Results').then(module => ({ default: module.Results })))
const AnswerSettingsPage = loadPage(() => import('./AnswerSettingsPage').then(module => ({ default: module.AnswerSettingsPage })))

type StageStatus = 'done' | 'active' | 'warning' | 'pending'

function StageBadgeIcon({ status }: { status: StageStatus }) {
  if (status === 'done') return <CheckCircleFilled style={{ color: '#218755' }} />
  if (status === 'warning') return <WarningOutlined style={{ color: '#d48806' }} />
  if (status === 'active') return <ClockCircleOutlined style={{ color: '#0866ff' }} />
  return <ClockCircleOutlined style={{ color: 'var(--text-tertiary)' }} />
}

function CardOverviewDashboard({
  group,
  project,
  onSection,
  statistics,
  anonymous,
}: {
  group: Row
  project: Row
  onSection: (section: string, exceptionTab?: 'anomalies' | 'objective') => void
  statistics: boolean
  anonymous: boolean
}) {
  const workflow = useResource<Row>(`/groups/${group.id}/workflow`, {} as Row)
  const templates = useResource<Template[]>('/templates', [])
  const roster = useResource<any>(`/groups/${group.id}/roster`, null)
  const jobs = useResource<Row[]>(`/jobs?project_id=${project.id}`, [])
  const [reprocessing, setReprocessing] = useState(false)
  const { message } = App.useApp()

  const template = templates.data.find(t => t.id === group.template_id)
  const drafts = templates.data.filter(t => t.group_id === group.id && t.status === 'draft')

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
      active ? 5000 : 15000,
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
  const percent = (done: number, total: number) => (total ? Math.round((done / total) * 100) : 0)

  const templateStatus: StageStatus = template ? 'done' : drafts.length ? 'active' : 'pending'
  const scanReceived = w.scan?.received ?? 0
  const scanExpected = w.scan?.expected
  const scanExceptions = w.scan?.exceptions ?? 0
  const scanStatus: StageStatus =
    scanExceptions > 0
      ? 'warning'
      : scanReceived > 0 && (!scanExpected || scanReceived >= scanExpected)
        ? 'done'
        : template
          ? 'active'
          : 'pending'
  const totalExceptions = w.open_exceptions ?? 0
  const reviewPending = (w.objective?.pending ?? 0) + (w.subjective?.pending ?? 0) + (w.subjective?.arbitration ?? 0)
  const reviewStatus: StageStatus =
    totalExceptions > 0
      ? 'warning'
      : w.published || (w.results?.completed > 0 && reviewPending === 0 && (w.results?.pending ?? 0) === 0)
        ? 'done'
        : scanReceived > 0
          ? 'active'
          : 'pending'
  const resultStatus: StageStatus = w.published ? 'done' : w.in_review ? 'warning' : scanReceived > 0 ? 'active' : 'pending'

  const stages: { key: string; title: string; summary: string; status: StageStatus; section: string }[] = [
    {
      key: 'template',
      title: '1. 制版发布',
      summary: template ? `${template.name} · 已发布` : drafts.length ? `${drafts.length} 份草稿待发布` : '等待创建版式',
      status: templateStatus,
      section: 'template',
    },
    {
      key: 'scans',
      title: anonymous ? '2. 扫描收集' : '2. 名单与扫描',
      summary: w.scan
        ? `已入库 ${scanReceived}${anonymous ? ' 份' : ` / ${scanExpected ?? '待设名单'}`}${scanExceptions ? ` · 异常 ${scanExceptions}` : ''}`
        : roster.data?.configured
          ? `${roster.data.students.length} 名学生`
          : '等待配置名单',
      status: scanStatus,
      section: template ? 'scans' : 'roster',
    },
    {
      key: 'review',
      title: statistics ? '3. 核查与汇总' : '3. 阅卷与核查',
      summary: totalExceptions
        ? `${totalExceptions} 项待核查`
        : statistics
          ? '等待汇总结果'
          : w.results
            ? `${w.results.pending} 份待结分`
            : '等待分配阅卷',
      status: reviewStatus,
      section: totalExceptions ? 'exceptions' : statistics ? 'results' : 'marking',
    },
    {
      key: 'results',
      title: statistics ? '4. 统计结果' : '4. 成绩与赋分',
      summary: statistics
        ? (w.published ? '收集已结束' : '收集中')
        : w.published
          ? '成绩已发布'
          : w.in_review
            ? '复核中 · 待重新发布'
            : '未发布 · 可预览实时分',
      status: resultStatus,
      section: 'results',
    },
  ]

  const conversionSummary =
    group.conversion_id && group.conversion_mode !== 'none'
      ? '已启用赋分方案'
      : '当前不赋分（继承或未绑定）'

  const rosterSummary = anonymous
    ? '匿名问卷模式（无需学生名单）'
    : roster.data?.configured
      ? `${roster.data.students.length} 名学生 · ${roster.data.mode === 'selected' ? '指定名单' : '年级全体'}`
      : '尚未配置应考名单'

  return (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      <ErrorNotice
        error={templates.error || roster.error || workflow.error}
        retry={() => {
          void templates.reload()
          void roster.reload()
          void workflow.reload()
        }}
      />

      <Card
        size="small"
        title="工作流程概览"
        extra={
          <Space size={8}>
            <Tag color={w.published ? 'green' : w.in_review ? 'blue' : undefined} style={{ marginInlineEnd: 0 }}>
              {statistics ? (w.published ? '收集已结束' : '收集中') : w.published ? '成绩已发布' : w.in_review ? '成绩复核中' : '成绩未发布'}
            </Tag>
            <ListActionButton loading={workflow.loading} onClick={workflow.reload}>
              刷新进度
            </ListActionButton>
          </Space>
        }
      >
        <div className="card-stage-pipeline">
          {stages.map(stage => (
            <button
              key={stage.key}
              type="button"
              className={`card-stage-step is-${stage.status}`}
              onClick={() => onSection(stage.section)}
            >
              <div className="card-stage-step-head">
                <span className="card-stage-step-title">
                  <StageBadgeIcon status={stage.status} />
                  {stage.title}
                </span>
                <RightOutlined className="card-stage-step-arrow" />
              </div>
              <div className="card-stage-step-desc">{stage.summary}</div>
            </button>
          ))}
        </div>
      </Card>

      {w.scan && (
        <div className="card-telemetry-grid">
          <section className="card-telemetry-tile">
            <div className="card-telemetry-head">
              <h4>扫描与入库</h4>
              <span className="card-telemetry-unit">份</span>
            </div>
            <div className="card-telemetry-value">
              {w.scan.received}
              {!anonymous && <span className="card-telemetry-denom"> / {w.scan.expected ?? '待设置'}</span>}
            </div>
            {!anonymous && <Progress percent={percent(w.scan.received, w.scan.expected)} size="small" showInfo={false} />}
            <div className="card-telemetry-stats">
              {!anonymous && <span>待扫描 {w.scan.pending}</span>}
              <span>异常 {w.scan.exceptions}</span>
              {!statistics && <span>缺考 {w.scan.absent}</span>}
            </div>
            <div className="card-telemetry-actions">
              <ListActionButton onClick={() => onSection('scans')}>查看扫描记录</ListActionButton>
              {statistics && (
                <Popconfirm
                  title="重新识别当前题卡的选择题？"
                  onConfirm={reprocess}
                  disabled={!!active || reprocessing || !w.objective_reprocess_allowed}
                >
                  <ListActionButton loading={reprocessing} disabled={!!active || !w.objective_reprocess_allowed}>
                    重新自动识别
                  </ListActionButton>
                </Popconfirm>
              )}
            </div>
          </section>

          {!statistics && (
            <section className="card-telemetry-tile">
              <div className="card-telemetry-head">
                <h4>客观题阅卷</h4>
                <span className="card-telemetry-unit">题次</span>
              </div>
              <div className="card-telemetry-value">
                {w.objective.completed}
                <span className="card-telemetry-denom"> / {w.objective.total}</span>
              </div>
              <Progress percent={percent(w.objective.completed, w.objective.total)} size="small" showInfo={false} />
              <div className="card-telemetry-stats">
                <span>待处理 {w.objective.pending}</span>
                <span>异常 {w.objective.exceptions}</span>
                <span>未扫描 {w.objective.unscanned}</span>
                {!!w.missing_answers?.length && (
                  <span>{w.answers_deferred ? `已暂不设置（${w.missing_answers.length} 题）` : `待设答案 ${w.missing_answers.length} 题`}</span>
                )}
              </div>
              <div className="card-telemetry-actions">
                {!!w.missing_answers?.length && (
                  <ListActionButton type="primary" onClick={() => onSection('answers')}>
                    设置答案
                  </ListActionButton>
                )}
                <ListActionButton onClick={() => onSection('exceptions', 'objective')}>详细记录与重批</ListActionButton>
                <Popconfirm
                  title="重新识别当前题卡的客观题？"
                  description="从扫描原图重新读取填涂并计分，保留人工更正和主观题评分。"
                  onConfirm={reprocess}
                  disabled={!!active || reprocessing || !w.objective_reprocess_allowed}
                >
                  <ListActionButton loading={reprocessing} disabled={!!active || !w.objective_reprocess_allowed}>
                    重新自动识别
                  </ListActionButton>
                </Popconfirm>
              </div>
            </section>
          )}

          {!statistics && (
            <section className="card-telemetry-tile">
              <div className="card-telemetry-head">
                <h4>主观题阅卷</h4>
                <span className="card-telemetry-unit">题次</span>
              </div>
              <div className="card-telemetry-value">
                {w.subjective.completed}
                <span className="card-telemetry-denom"> / {w.subjective.total}</span>
              </div>
              <Progress percent={percent(w.subjective.completed, w.subjective.total)} size="small" showInfo={false} />
              <div className="card-telemetry-stats">
                <span>待评 {w.subjective.pending}</span>
                <span>待仲裁 {w.subjective.arbitration}</span>
                <span>异常 {w.subjective.exceptions}</span>
                <span>未扫描 {w.subjective.unscanned}</span>
              </div>
              <div className="card-telemetry-actions">
                <ListActionButton onClick={() => onSection('marking')}>阅卷分配与进度</ListActionButton>
              </div>
            </section>
          )}
        </div>
      )}

      {w.scans_purged && (
        <Alert
          type="info"
          showIcon
          message={statistics ? '扫描文件已清理，统计结果保留。' : '扫描文件已清理，成绩与评分记录保留。'}
        />
      )}

      {!!w.regrades && (
        <Alert
          type="warning"
          showIcon
          message={`当前有 ${w.regrades} 项待重阅任务`}
          action={<ListActionButton onClick={() => onSection('marking')}>查看阅卷池</ListActionButton>}
        />
      )}

      {!!w.publication_blockers?.length && !w.published && (
        <Alert
          type="warning"
          showIcon
          message={statistics ? '当前仍有待处理事项' : '成绩发布前还需处理以下事项'}
          description={
            <div className="card-blocker-list">
              {(w.publication_actions ?? w.publication_blockers.map((issue: string) => ({ issue }))).map(
                (actionItem: { issue: string; section?: string; label?: string }) => (
                  <div key={actionItem.issue} className="card-blocker-item">
                    <span>{actionItem.issue}</span>
                    {actionItem.section && (
                      <ListActionButton onClick={() => onSection(actionItem.section!)}>
                        {actionItem.label || '前往处理'}
                      </ListActionButton>
                    )}
                  </div>
                ),
              )}
            </div>
          }
        />
      )}

      {recent && (
        <Alert
          type={recent.status === 'failed' ? 'error' : reprocessFailures.length ? 'warning' : recent.status === 'completed' ? 'success' : 'info'}
          showIcon
          message={`客观题重新识别：${
            reprocessFailures.length
              ? `${recent.result.updated_pages} 页已更新，${reprocessFailures.length} 页需核查`
              : recent.status === 'running' && recent.progress_total
                ? `处理中（${recent.progress_current}/${recent.progress_total}）`
                : ({ pending: '等待处理', running: '处理中', completed: '已完成', failed: '处理失败' } as Record<string, string>)[recent.status] || recent.status
          }`}
          description={recent.error_detail || (reprocessFailures.length ? reprocessFailures.slice(0, 3).map(f => f.reason).join('；') : recent.phase)}
          action={
            <ListActionButton
              onClick={() => {
                void jobs.reload()
                void workflow.reload()
              }}
            >
              刷新状态
            </ListActionButton>
          }
        />
      )}

      <Card size="small" title="配置与常用入口">
        <div className="card-config-grid">
          <div className="card-config-item">
            <div>
              <div className="card-config-label">题卡版式</div>
              <div className="card-config-value">
                {template ? `${template.name}（已发布）` : drafts.length ? `${drafts.length} 份草稿待发布` : '尚未创建版式'}
              </div>
            </div>
            <ListActionButton onClick={() => onSection('template')}>打开制版</ListActionButton>
          </div>

          {!statistics && (
            <div className="card-config-item">
              <div>
                <div className="card-config-label">客观题答案</div>
                <div className="card-config-value">
                  {!template && !drafts.length
                    ? '等待创建版式'
                    : w.has_objective === false
                      ? '本题卡无客观题'
                      : w.missing_answers?.length
                        ? w.answers_deferred
                          ? `已暂不设置（${w.missing_answers.length} 题）· 设答案后自动批阅`
                          : `待设置 ${w.missing_answers.length} 题 · 设答案后自动批阅`
                        : '已设全 · 自动批阅已启用'}
                </div>
              </div>
              <ListActionButton onClick={() => onSection('answers')}>答案设置</ListActionButton>
            </div>
          )}

          {!anonymous && (
            <div className="card-config-item">
              <div>
                <div className="card-config-label">应考名单</div>
                <div className="card-config-value">{rosterSummary}</div>
              </div>
              <ListActionButton onClick={() => onSection('roster')}>管理名单</ListActionButton>
            </div>
          )}

          <div className="card-config-item">
            <div>
              <div className="card-config-label">异常核查</div>
              <div className="card-config-value">
                {w.group_id ? `${w.open_exceptions} 项待核查` : '核查识别与评阅待处理事项'}
              </div>
            </div>
            <ListActionButton onClick={() => onSection('exceptions')}>进入核查</ListActionButton>
          </div>

          {!anonymous && (
            <div className="card-config-item">
              <div>
                <div className="card-config-label">扫描与答卷查询</div>
                <div className="card-config-value">查看扫描记录、按姓名/考号查卷、删卡或更正识读</div>
              </div>
              <ListActionButton onClick={() => onSection('scans')}>进入管理</ListActionButton>
            </div>
          )}

          {!statistics && (
            <div className="card-config-item">
              <div>
                <div className="card-config-label">赋分方案</div>
                <div className="card-config-value">{conversionSummary}</div>
              </div>
              <ListActionButton onClick={() => onSection('conversions')}>赋分设置</ListActionButton>
            </div>
          )}
        </div>
      </Card>
    </Space>
  )
}

export function CardWorkspace({
  group,
  project,
  systemAdmin = false,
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
  systemAdmin?: boolean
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
  const templates = useResource<Template[]>(group.template_id ? '/templates' : null, [])
  const activeTemplate = templates.data.find(t => t.id === group.template_id)
  const anonymous = statistics && activeTemplate?.candidate_enabled === false
  const visibleSections = sections.filter(
    ([key]) =>
      key !== 'template'
      && (!statistics || !['answers', 'marking', 'conversions'].includes(key))
      && (!anonymous || !['roster', 'sheets'].includes(key)),
  )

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
              <ListActionButton onClick={() => onSection('conversions')}>前往题卡赋分</ListActionButton>
              <ListActionButton
                type="primary"
                onClick={() => {
                  window.location.hash = deleteReturn.returnHash
                }}
              >
                返回方案页并重新核查
              </ListActionButton>
              <ListActionButton
                onClick={() => {
                  writeConversionDeleteReturn(null)
                  setDismissReturnBanner(true)
                }}
              >
                忽略
              </ListActionButton>
            </Space>
          }
        />
      )}

      {group.frozen && !statistics && section !== 'results' && (
        <Alert
          type="info"
          showIcon
          message={project.scans_purged ? '扫描文件已清理，可在「成绩」中查询或导出。' : '成绩已发布。如需更正答卷、名单或评分，请先到「成绩」发起复核。'}
          action={<ListActionButton onClick={() => onSection('results')}>{project.scans_purged ? '查看成绩' : '前往成绩复核'}</ListActionButton>}
        />
      )}

      <Tabs
        activeKey={visibleSections.some(([key]) => key === section) ? section : 'overview'}
        onChange={key => onSection(key)}
        tabBarExtraContent={
          <Button type={group.template_id ? 'default' : 'primary'} onClick={() => onSection('template')}>
            制版工作台
          </Button>
        }
        items={visibleSections.map(([key, label]) => ({
          key,
          label:
            statistics && key === 'results' ? (
              '统计结果'
            ) : key === 'answers' && activeTemplate ? (
              <Space size={6}>
                <span>{label}</span>
                <AnswerStatusTag template={activeTemplate} compact />
              </Space>
            ) : (
              label
            ),
          children:
            key === 'sheets' ? (
              <SheetLookup key={group.id} projectId={project.id} groupId={group.id} />
            ) : key === 'overview' ? (
              <CardOverviewDashboard
                group={group}
                project={project}
                onSection={onSection}
                statistics={statistics}
                anonymous={anonymous}
              />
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
            ) : key === 'answers' ? (
              <AnswerSettingsPage group={group} systemAdmin={systemAdmin} onNavigate={onSection} />
            ) : key === 'roster' ? (
              <Roster groupId={group.id} statistics={statistics} />
            ) : key === 'scans' ? (
              <Scans groupId={group.id} projectId={project.id} anonymous={anonymous} frozen={!!group.frozen} tab={scanTab} onTab={onScanTab} />
            ) : key === 'marking' ? (
              <Tabs
                defaultActiveKey="teachers"
                items={[
                  { key: 'answers', label: '答卷池', children: <AnswerPool groupId={group.id} projectId={project.id} /> },
                  {
                    key: 'teachers',
                    label: '阅卷池',
                    children: (
                      <ReviewAllocation
                        key={group.template_id}
                        templateId={group.template_id}
                        frozen={!!group.frozen}
                        systemAdmin={systemAdmin}
                        onOpenResults={() => onSection('results')}
                      />
                    ),
                  },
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
              <StatisticsResults
                endpoint={`/projects/${project.id}/statistics`}
                groupId={group.id}
                name={group.name}
                closed={!!closed}
                canChange={!project.scans_purged}
                onCollectionChange={groups.reload}
              />
            ) : (
              <Results admin projectId={project.id} groupId={group.id} />
            ),
        }))}
      />
    </>
  )
}
