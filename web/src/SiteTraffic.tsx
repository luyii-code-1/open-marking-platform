import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { Card, Segmented, Select, Space, Spin, Tag, Typography } from 'antd'
import { ApartmentOutlined, ArrowLeftOutlined, AuditOutlined, BarChartOutlined, FileSearchOutlined, ReadOutlined, TeamOutlined } from '@ant-design/icons'
import { Button } from './Button'
import { Table } from './DataTable'
import { ErrorNotice } from './EntityTable'
import { useResource } from './api'
import type { TrafficView } from './examNavigation'
import { SiteTrafficAccounts } from './SiteTrafficAccounts'
import { AccountHistory, type Person } from './AccountActivity'
import { SiteTrafficLog } from './SiteTrafficLog'
import {
  bytes,
  clientLabels,
  connectionTime,
  countryName,
  dateTime,
  formatRate,
  trafficApi,
  numberFormat,
  periods,
  roleColors,
  roleLabels,
  summarizePerformance,
  type AccountStat,
  type Analytics,
  type ClientStat,
  type ErrorRouteStat,
} from './siteTrafficData'
import './site-traffic.css'
const ReviewStatistics = lazy(() => import('./ReviewMonitor').then(m => ({ default: m.ReviewStatistics })))
const SiteTrafficChart = lazy(() => import('./SiteTrafficChart'))

type Bucket = { ts: number; requests: number; observed: number; blocked: number }
type IpCount = { ip: string; country: string; requests: number; blocked: number }
type CountryCount = { country: string; requests: number }
type Overview = {
  requests: number; unique_ips: number; blocked: number; observed: number; server_errors: number
  avg_ms: number; bytes_out: number; series: Bucket[]; top_ips: IpCount[]; countries: CountryCount[]
}
type PerfFilter = 'all' | 'slow' | 'errors'

const views = [
  { key: 'overview', name: '访问概览', icon: <ApartmentOutlined /> },
  { key: 'traffic', name: '访问统计', icon: <BarChartOutlined /> },
  { key: 'accounts', name: '账号统计', icon: <TeamOutlined /> },
  { key: 'review', name: '阅卷统计', icon: <ReadOutlined /> },
  { key: 'events', name: '访问日志', icon: <FileSearchOutlined /> },
  { key: 'performance', name: '接口性能', icon: <ReadOutlined /> },
] as const

const methodColors: Record<string, string> = { GET: 'blue', POST: 'green', PUT: 'gold', PATCH: 'orange', DELETE: 'red' }

const pageNames: Record<string, string> = {
  'exam-progress': '考试阅卷进度', dashboard: '工作概览', scanner: '扫描台', 'subject-catalog': '科目管理', electives: '选科管理', exams: '考试项目', marking: '阅卷中心',
  exceptions: '异常总览', results: '成绩分析', lesson: '讲评试卷', 'teacher-templates': '制卡中心', 'assistant-oauth': 'AI 助手授权',
  people: '人员与班级', conversions: '赋分方案', settings: '系统设置',
  account: '个人账号', login: '登录', 'login/admin': '管理员登录', 'login/marking': '教师端登录', archives: '归档文件',
  ...Object.fromEntries(views.map(view => ['site-traffic/' + view.key, '站点统计 / ' + view.name])),
}

function Period({ hours, onChange }: { hours: number; onChange: (hours: number) => void }) {
  return <Select aria-label="统计时段" value={hours} onChange={onChange} options={periods} style={{ minWidth: 120 }} />
}

function TrendChart({ series, visits = false }: { series: Bucket[]; visits?: boolean }) {
  const [activeTs, setActiveTs] = useState<number | null>(null)
  const hasData = series.some(bucket => bucket.requests > 0)
  const max = Math.max(1, ...series.map(bucket => bucket.requests))
  const total = series.reduce((sum, b) => sum + b.requests, 0)

  if (!hasData) {
    return <Typography.Text type="secondary">{visits ? '所选时段暂无页面浏览记录。' : '所选时段暂无请求。'}</Typography.Text>
  }

  const activeBucket = (activeTs !== null ? series.find(b => b.ts === activeTs) : null) || null
  const midBucket = series.length >= 3 ? series[Math.floor(series.length / 2)] : null
  const yTicks = [max, Math.round(max * 0.5), 0]

  return (
    <figure className="site-traffic-trend" onMouseLeave={() => setActiveTs(null)}>
      <figcaption className="guard-trend-head">
        <div className="guard-trend-summary">
          <span>{visits ? '总浏览 ' : '总请求 '}<strong>{numberFormat.format(total)}</strong></span>
          <span>峰值 <strong>{numberFormat.format(max)}</strong> / 时段</span>
        </div>
      </figcaption>

      <div className="guard-trend-readout" aria-live="polite">
        {activeBucket ? (
          <>
            <span className="guard-readout-time">{dateTime(activeBucket.ts)} 起</span>
            <span className="guard-readout-vals">
              {visits ? (
                <>浏览 <strong>{numberFormat.format(activeBucket.requests)}</strong> 次</>
              ) : (
                <>
                  请求 <strong>{numberFormat.format(activeBucket.requests)}</strong>
                </>
              )}
            </span>
          </>
        ) : (
          <span className="guard-readout-hint">悬停或聚焦柱条查看时段明细</span>
        )}
      </div>

      <div className="guard-chart-frame">
        <div className="guard-chart-yaxis" aria-hidden="true">
          {yTicks.map((tick, idx) => <span key={idx}>{numberFormat.format(tick)}</span>)}
        </div>
        <div className="guard-chart-plot">
          <div className="site-traffic-bars" role="img" aria-label={(visits ? '页面浏览趋势' : '请求趋势') + '，峰值 ' + max}>
            {series.map(bucket => {
              const passed = bucket.requests
              const passPct = (passed / max) * 100
              const isActive = activeTs === bucket.ts
              return (
                <button
                  type="button"
                  className={'site-traffic-bin' + (isActive ? ' is-active' : '')}
                  key={bucket.ts}
                  onMouseEnter={() => setActiveTs(bucket.ts)}
                  onFocus={() => setActiveTs(bucket.ts)}
                  aria-label={dateTime(bucket.ts) + ' 起，' + bucket.requests + (visits ? ' 次浏览' : ` 次请求`)}
                >
                  {passed > 0 && <i className="pass" style={{ height: passPct + '%' }} />}
                </button>
              )
            })}
          </div>
          <div className="site-traffic-axis">
            <span>{dateTime(series[0].ts, true)}</span>
            {midBucket && <span className="guard-axis-mid">{dateTime(midBucket.ts, true)}</span>}
            <span>{dateTime(series[series.length - 1].ts, true)}</span>
          </div>
        </div>
      </div>
    </figure>
  )
}

type KpiItem = {
  label: string
  value: string | number
  hint?: string
  tone?: 'neutral' | 'primary' | 'success' | 'warn' | 'danger'
}

function KpiGrid({ items, primary = false }: { items: KpiItem[]; primary?: boolean }) {
  return (
    <dl className={'guard-kpi-grid' + (primary ? ' guard-kpi-primary' : '')}>
      {items.map(item => (
        <div key={item.label} className={'guard-kpi-tile' + (item.tone ? ` is-${item.tone}` : '')}>
          <dt>{item.label}</dt>
          <dd>{typeof item.value === 'number' ? numberFormat.format(item.value) : item.value}</dd>
          {item.hint && <span className="guard-kpi-hint">{item.hint}</span>}
        </div>
      ))}
    </dl>
  )
}

function RankValue({ value, max }: { value: number; max: number }) {
  const width = max > 0 ? Math.max(4, Math.round((value / max) * 100)) : 0
  return (
    <div className="guard-rank-cell">
      <span className="guard-rank-num">{numberFormat.format(value)}</span>
      <span className="guard-rank-track" aria-hidden="true"><i style={{ width: width + '%' }} /></span>
    </div>
  )
}

type LogSeed = { ip?: string; actor?: string; statusGroup?: string; route?: string }
type TimeProps = { hours: number; setHours: (value: number) => void }

function TrafficOverview({
  hours,
  setHours,
  inspectLog,
  inspectAccount,
  openAccounts,
}: TimeProps & {
  inspectLog: (seed: LogSeed) => void
  inspectAccount: (person: AccountStat) => void
  openAccounts: () => void
}) {
  const resource = useResource<Overview | null>(trafficApi + '/overview?hours=' + hours, null, { live: false })
  const activity = useResource<Analytics | null>(trafficApi + '/analytics?hours=' + hours, null, { live: false })
  const data = resource.data
  const visits = activity.data

  const topAccounts = (visits?.accounts || []).slice(0, 10)
  const clients = visits?.clients || []
  const statusGroups = visits?.status_groups
  const statuses = visits?.statuses || []
  const methods = visits?.methods || []
  const totalStatusReq = statusGroups
    ? statusGroups['2xx'] + statusGroups['3xx'] + statusGroups['4xx'] + statusGroups['5xx']
    : 0
  const maxPagePv = Math.max(1, ...(visits?.pages.map(p => p.pv) || [1]))
  const maxIpReq = Math.max(1, ...(data?.top_ips.map(i => i.requests) || [1]))
  const maxCountryReq = Math.max(1, ...(data?.countries.map(c => c.requests) || [1]))
  const maxAccountReq = Math.max(1, ...topAccounts.map(a => a.requests))
  const maxClientReq = Math.max(1, ...clients.map(c => c.requests))

  return (
    <div className="site-traffic-stack">
      <Card
        title="站点访问"
        extra={
          <Space wrap>
            <Period hours={hours} onChange={setHours} />
            <Button loading={resource.loading || activity.loading} onClick={() => Promise.all([resource.reload(), activity.reload()])}>刷新</Button>
          </Space>
        }
      >
        <ErrorNotice error={activity.error} retry={activity.reload} />
        {visits ? (
          <div className="guard-card-body-stack">
            <KpiGrid
              primary
              items={[
                { label: '页面浏览量（PV）', value: visits.pv, hint: '页面访问总次数', tone: 'primary' },
                { label: '独立浏览器（UV）', value: visits.uv, hint: '按浏览器标识去重', tone: 'neutral' },
                { label: '有请求的账号', value: visits.active_accounts, hint: '按时段内已认证用户去重', tone: 'success' },
              ]}
            />
            {visits.since && <Typography.Text type="secondary" className="guard-footnote">统计起于 {dateTime(visits.since)}。</Typography.Text>}
          </div>
        ) : !activity.error && <Spin />}
      </Card>

      {visits && (
        <div className="site-traffic-rankings">
          <Card title="页面浏览趋势">
            <TrendChart visits series={visits.series.map(row => ({ ts: row.ts, requests: row.pv, observed: 0, blocked: 0 }))} />
          </Card>
          <Card title="热门页面">
            <Table
              rowKey="page"
              dataSource={visits.pages}
              query=""
              columnChooser={false}
              pagination={{ pageSize: 5, hideOnSinglePage: true }}
              columns={[
                { title: '页面', dataIndex: 'page', render: (code: string) => pageNames[code] || code },
                { title: '浏览次数', dataIndex: 'pv', align: 'right', width: 130, render: (pv: number) => <RankValue value={pv} max={maxPagePv} /> },
              ]}
            />
          </Card>
        </div>
      )}

      <Card title="访问流量">
        <ErrorNotice error={resource.error} retry={resource.reload} />
        {data ? (
          <KpiGrid
            items={[
              { label: '访问总数', value: data.requests, tone: 'primary' },
              { label: '来源 IP', value: data.unique_ips, tone: 'neutral' },
              { label: '服务端错误（5xx）', value: data.server_errors, hint: '占比 ' + formatRate(data.server_errors, data.requests), tone: data.server_errors > 0 ? 'danger' : 'neutral' },
              { label: 'HTTP 平均耗时', value: numberFormat.format(data.avg_ms) + ' ms', tone: data.avg_ms >= 200 ? 'warn' : 'neutral' },
              { label: '响应流量', value: bytes(data.bytes_out), tone: 'neutral' },
            ]}
          />
        ) : !resource.error && <Spin />}
      </Card>

      {data && (
        <>
          <Card title="请求趋势">
            <TrendChart series={data.series} />
          </Card>

          {statusGroups && totalStatusReq > 0 && (
            <Card title="状态码与请求方法分布" extra={<Typography.Text type="secondary">点击 4xx / 5xx 标签可直达错误日志</Typography.Text>}>
              <div className="guard-card-body-stack">
                <KpiGrid
                  items={[
                    { label: '2xx 成功', value: statusGroups['2xx'], hint: '占比 ' + formatRate(statusGroups['2xx'], totalStatusReq), tone: 'success' },
                    { label: '3xx 重定向 / 缓存', value: statusGroups['3xx'], hint: '占比 ' + formatRate(statusGroups['3xx'], totalStatusReq), tone: 'primary' },
                    { label: '4xx 客户端错误', value: statusGroups['4xx'], hint: '占比 ' + formatRate(statusGroups['4xx'], totalStatusReq), tone: statusGroups['4xx'] > 0 ? 'warn' : 'neutral' },
                    { label: '5xx 服务端错误', value: statusGroups['5xx'], hint: '占比 ' + formatRate(statusGroups['5xx'], totalStatusReq), tone: statusGroups['5xx'] > 0 ? 'danger' : 'neutral' },
                  ]}
                />
                <Space wrap size={[6, 8]}>
                  <Typography.Text type="secondary">高频状态码：</Typography.Text>
                  {statuses.slice(0, 10).map(item => {
                    const group = String(Math.floor(item.status / 100))
                    const clickable = item.status >= 400
                    const color = item.status >= 500 ? 'red' : item.status >= 400 ? 'orange' : item.status >= 300 ? 'blue' : 'green'
                    return clickable ? (
                      <Button key={item.status} size="small" type="text" style={{ paddingInline: 4 }} onClick={() => inspectLog({ statusGroup: group })}>
                        <Tag color={color} style={{ marginInlineEnd: 0 }}>
                          {item.status} · {numberFormat.format(item.requests)}
                        </Tag>
                      </Button>
                    ) : (
                      <Tag key={item.status} color={color}>
                        {item.status} · {numberFormat.format(item.requests)}
                      </Tag>
                    )
                  })}
                </Space>
                {methods.length > 0 && (
                  <Space wrap size={[6, 8]}>
                    <Typography.Text type="secondary">请求方法：</Typography.Text>
                    {methods.map(item => (
                      <Tag key={item.method} color={methodColors[item.method] || 'default'}>
                        {item.method} · {numberFormat.format(item.requests)} ({formatRate(item.requests, totalStatusReq)})
                      </Tag>
                    ))}
                  </Space>
                )}
              </div>
            </Card>
          )}

          {visits && (topAccounts.length > 0 || clients.length > 0) && (
            <div className="site-traffic-rankings">
              <Card
                title="账号与设备请求量（Top 10）"
                extra={<Button type="link" size="small" onClick={openAccounts}>查看全部账号</Button>}
              >
                <Table<AccountStat>
                  rowKey={row => `${row.actor_kind}:${row.actor}`}
                  dataSource={topAccounts}
                  pagination={false}
                  query=""
                  columnChooser={false}
                  columns={[
                    {
                      title: '账号',
                      key: 'account',
                      render: (_: unknown, row: AccountStat) => {
                        const display = row.name && row.username && row.name !== row.username
                          ? `${row.name}（${row.username}）`
                          : row.name || row.actor_label || row.actor
                        return (
                          <Button type="link" size="small" className="guard-ip-link" onClick={() => inspectAccount(row)}>
                            {display}
                          </Button>
                        )
                      },
                    },
                    {
                      title: '角色',
                      dataIndex: 'role',
                      width: 100,
                      render: (role: string) => <Tag color={roleColors[role] || 'default'}>{roleLabels[role] || role}</Tag>,
                    },
                    {
                      title: '请求数',
                      dataIndex: 'requests',
                      align: 'right',
                      width: 120,
                      render: (req: number) => <RankValue value={req} max={maxAccountReq} />,
                    },
                  ]}
                />
              </Card>
              <Card title="客户端与终端分布">
                <Table<ClientStat>
                  rowKey="client"
                  dataSource={clients}
                  pagination={false}
                  query=""
                  columnChooser={false}
                  columns={[
                    { title: '终端类型', dataIndex: 'client', render: (code: string) => clientLabels[code] || code },
                    { title: '请求数', dataIndex: 'requests', align: 'right', width: 130, render: (req: number) => <RankValue value={req} max={maxClientReq} /> },
                  ]}
                />
              </Card>
            </div>
          )}

          <div className="site-traffic-rankings">
            <Card title="访问量最高的 IP" extra={<Typography.Text type="secondary">点击 IP 查看访问日志</Typography.Text>}>
              <Table<IpCount>
                rowKey="ip"
                dataSource={data.top_ips}
                pagination={false}
                query=""
                columnChooser={false}
                columns={[
                  {
                    title: '来源 IP',
                    dataIndex: 'ip',
                    render: (ip: string) => (
                      <Button type="link" size="small" className="guard-ip-link" onClick={() => inspectLog({ ip })}>
                        <span className="guard-mono">{ip}</span>
                      </Button>
                    ),
                  },
                  { title: 'IP 归属地', dataIndex: 'country', render: countryName },
                  { title: '请求数', dataIndex: 'requests', align: 'right', width: 120, render: (req: number) => <RankValue value={req} max={maxIpReq} /> },
                ]}
              />
            </Card>
            <Card title="IP 归属国家 / 地区" className="guard-country-ranking">
              <div className="guard-card-body-stack">
                <Table<CountryCount>
                  rowKey="country"
                  dataSource={data.countries}
                  tableLayout="fixed"
                  scroll={{ x: undefined, y: undefined }}
                  pagination={false}
                  query=""
                  columnChooser={false}
                  columns={[
                    { title: '国家 / 地区', dataIndex: 'country', render: countryName },
                    { title: '请求数', dataIndex: 'requests', align: 'right', width: 120, render: (req: number) => <RankValue value={req} max={maxCountryReq} /> },
                  ]}
                />
                <Typography.Text type="secondary" className="guard-footnote">使用 VPN 时显示出口 IP 的归属地。</Typography.Text>
              </div>
            </Card>
          </div>
        </>
      )}
    </div>
  )
}

function Performance({ hours, setHours, inspectRoute }: TimeProps & { inspectRoute: (route: string) => void }) {
  const activity = useResource<Analytics | null>(trafficApi + '/analytics?hours=' + hours, null, { live: false })
  const [filter, setFilter] = useState<PerfFilter>('all')
  const routes = activity.data?.routes || []
  const errorRoutes = activity.data?.error_routes || []
  const summary = useMemo(() => summarizePerformance(routes), [routes])

  const filteredRoutes = useMemo(() => {
    if (filter === 'slow') return routes.filter(r => r.p95_ms >= 200)
    if (filter === 'errors') return routes.filter(r => r.errors > 0)
    return routes
  }, [routes, filter])

  const ms = (value: number) => <span className="guard-mono">{value.toLocaleString('zh-CN', { maximumFractionDigits: 2 })} ms</span>
  const latencyCell = (value: number) => (
    <span className={'guard-mono ' + (value >= 500 ? 'guard-text-danger' : value >= 200 ? 'guard-text-warn' : '')}>
      {value.toLocaleString('zh-CN', { maximumFractionDigits: 2 })} ms
    </span>
  )

  return (
    <div className="site-traffic-stack">
      <Card
        title="HTTP 业务接口耗时"
        extra={
          <Space wrap>
            <Period hours={hours} onChange={setHours} />
            <Button loading={activity.loading} onClick={activity.reload}>刷新</Button>
          </Space>
        }
      >
        <div className="site-traffic-stack">
          <ErrorNotice error={activity.error} retry={activity.reload} />
          <KpiGrid
            items={[
              { label: '接口数量', value: summary.routeCount, tone: 'primary' },
              { label: '样本总数', value: summary.totalRequests, tone: 'neutral' },
              { label: '5xx 错误总数', value: summary.totalErrors, hint: '占比 ' + formatRate(summary.totalErrors, summary.totalRequests), tone: summary.totalErrors > 0 ? 'danger' : 'neutral' },
              {
                label: '最高 P95 上界',
                value: summary.slowest ? summary.slowest.p95_ms.toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + ' ms' : '—',
                hint: summary.slowest ? `${summary.slowest.method} ${summary.slowest.route}` : '暂无样本',
                tone: summary.slowest && summary.slowest.p95_ms >= 500 ? 'danger' : summary.slowest && summary.slowest.p95_ms >= 200 ? 'warn' : 'neutral',
              },
            ]}
          />
          <div className="site-traffic-nav">
            <Typography.Text type="secondary">按 HTTP 方法和路由模板统计（已剥离安装包、归档与备份等大文件下载接口）。P95 上界取第 95 百分位所在耗时区间内的实测最大值。</Typography.Text>
            <Segmented
              value={filter}
              onChange={value => setFilter(value as PerfFilter)}
              options={[
                { value: 'all', label: `全部接口 (${routes.length})` },
                { value: 'slow', label: `慢接口 ≥200ms (${routes.filter(r => r.p95_ms >= 200).length})` },
                { value: 'errors', label: `含 5xx 错误 (${routes.filter(r => r.errors > 0).length})` },
              ]}
            />
          </div>
          <Table
            rowKey={row => row.method + ' ' + row.route}
            dataSource={filteredRoutes}
            loading={activity.loading}
            columns={[
              {
                title: '方法',
                dataIndex: 'method',
                width: 90,
                render: (method: string) => <Tag color={methodColors[method] || 'default'}>{method}</Tag>,
              },
              { title: '接口', dataIndex: 'route', render: (route: string) => <span className="guard-mono">{route}</span> },
              { title: '样本数', dataIndex: 'requests', align: 'right', render: (v: number) => <span className="guard-mono">{numberFormat.format(v)}</span> },
              {
                title: '5xx 错误',
                dataIndex: 'errors',
                align: 'right',
                render: (errors: number, row: Analytics['routes'][number]) =>
                  errors > 0 ? (
                    <span className="guard-text-danger guard-mono">
                      {numberFormat.format(errors)} ({formatRate(errors, row.requests)})
                    </span>
                  ) : (
                    <span className="guard-muted">0</span>
                  ),
              },
              { title: '平均耗时', dataIndex: 'avg_ms', align: 'right', render: ms },
              { title: 'P95 上界', dataIndex: 'p95_ms', align: 'right', defaultSortOrder: 'descend', render: latencyCell },
              { title: '最大耗时', dataIndex: 'max_ms', align: 'right', render: latencyCell },
            ]}
          />
        </div>
      </Card>
      {activity.data?.websocket && <Card title="WebSocket 连接时长" extra={<Typography.Text type="secondary">按连接结束时间统计</Typography.Text>}>
        <Space size="large" wrap>
          <span>已结束连接　<strong>{numberFormat.format(activity.data.websocket.connections)}</strong></span>
          <span>平均时长　<strong>{activity.data.websocket.connections ? connectionTime(activity.data.websocket.avg_ms) : '—'}</strong></span>
          <span>最长连接　<strong>{activity.data.websocket.connections ? connectionTime(activity.data.websocket.max_ms) : '—'}</strong></span>
        </Space>
      </Card>}
      {errorRoutes.length > 0 && (
        <Card title={`异常热点接口（4xx + 5xx，Top ${errorRoutes.length}）`} extra={<Typography.Text type="secondary">点击路由查看对应错误日志</Typography.Text>}>
          <Table<ErrorRouteStat>
            rowKey={row => row.method + ' ' + row.route}
            dataSource={errorRoutes}
            pagination={false}
            query=""
            columnChooser={false}
            columns={[
              {
                title: '方法',
                dataIndex: 'method',
                width: 90,
                render: (method: string) => <Tag color={methodColors[method] || 'default'}>{method}</Tag>,
              },
              {
                title: '接口路由',
                dataIndex: 'route',
                render: (route: string) => (
                  <Button type="link" size="small" className="guard-ip-link" onClick={() => inspectRoute(route)}>
                    <span className="guard-mono">{route}</span>
                  </Button>
                ),
              },
              {
                title: '4xx',
                dataIndex: 'errors_4xx',
                align: 'right',
                width: 90,
                render: (v: number) => <span className={'guard-mono ' + (v > 0 ? 'guard-text-warn' : 'guard-muted')}>{numberFormat.format(v)}</span>,
              },
              {
                title: '5xx',
                dataIndex: 'errors_5xx',
                align: 'right',
                width: 90,
                render: (v: number) => <span className={'guard-mono ' + (v > 0 ? 'guard-text-danger' : 'guard-muted')}>{numberFormat.format(v)}</span>,
              },
              {
                title: '合计',
                dataIndex: 'total',
                align: 'right',
                width: 90,
                render: (v: number) => <strong className="guard-mono">{numberFormat.format(v)}</strong>,
              },
            ]}
          />
        </Card>
      )}
    </div>
  )
}

export default function SiteTraffic({ view, onView, onExit, account }: { view: TrafficView; onView: (view: TrafficView) => void; onExit: () => void; account: string }) {
  const [hours, setHours] = useState(24)
  const [logSeed, setLogSeed] = useState<LogSeed>({})
  const [person, setPerson] = useState<Person | null>(null)
  useEffect(() => setPerson(null), [view])
  const openEvents = (seed: LogSeed) => {
    setPerson(null)
    setLogSeed(seed)
    onView('events')
  }
  function inspectAccount(row: Person & { actor_kind?: string }) {
    if ((row.actor_kind && row.actor_kind !== 'user') || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(row.actor)) {
      openEvents({ actor: row.actor })
    } else setPerson(row)
  }
  return (
    <div className="guard-workspace">
      <aside className="guard-rail">
        <div className="guard-identity">
          <AuditOutlined />
          <div className="guard-identity-text">
            <strong>站点访问统计</strong>
          </div>
        </div>
        <nav aria-label="统计导航">
          {views.map(item => (
            <a
              key={item.key}
              href={'#/site-traffic/' + item.key}
              aria-current={view === item.key ? 'page' : undefined}
              onClick={() => setLogSeed({})}
            >
              {item.icon}
              <span>{item.name}</span>
            </a>
          ))}
        </nav>
        <button type="button" className="guard-return" onClick={onExit}>
          <ArrowLeftOutlined />
          <span>返回管理后台</span>
        </button>
      </aside>
      <main className="guard-main">
        <header className="guard-header">
          <div>
            <h1>{views.find(item => item.key === view)?.name}</h1>
          </div>
          <Space wrap className="guard-header-meta">
            <span className="guard-account-pill">{account}</span>
          </Space>
        </header>
        <section className="site-traffic-stack">
          {view === 'overview' && (
            <TrafficOverview
              hours={hours}
              setHours={setHours}
              inspectLog={openEvents}
              inspectAccount={inspectAccount}
              openAccounts={() => onView('accounts')}
            />
          )}
          {view === 'review' && <Suspense fallback={<Spin />}><ReviewStatistics /></Suspense>}
          {view === 'traffic' && <Suspense fallback={<Spin aria-label="加载访问统计" />}><SiteTrafficChart /></Suspense>}
          {view === 'accounts' && (
            <SiteTrafficAccounts
              hours={hours}
              setHours={setHours}
              inspectAccount={inspectAccount}
            />
          )}
          {view === 'events' && (
            <SiteTrafficLog
              key={JSON.stringify(logSeed)}
              hours={hours}
              setHours={setHours}
              initialIp={logSeed.ip || ''}
              initialActor={logSeed.actor || ''}
              initialStatusGroup={logSeed.statusGroup || ''}
              initialRoute={logSeed.route || ''}
            />
          )}
          {view === 'performance' && <Performance hours={hours} setHours={setHours} inspectRoute={route => openEvents({ route, statusGroup: '4' })} />}
        </section>
      </main>
      {person && (view === 'accounts' || view === 'overview') && <AccountHistory key={person.actor}
        person={person} initialHours={hours} close={() => setPerson(null)}
        showLog={period => { setHours(period); openEvents({ actor: person.actor }) }} />}
    </div>
  )
}
