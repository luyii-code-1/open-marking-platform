import { useMemo, useState } from 'react'
import { Card, Input, Segmented, Select, Space, Spin, Tag, Typography } from 'antd'
import { SearchOutlined } from '@ant-design/icons'
import { Button } from './Button'
import { Table } from './DataTable'
import { ErrorNotice } from './EntityTable'
import { useResource } from './api'
import {
  bytes,
  clientLabels,
  dateTime,
  formatRate,
  trafficApi,
  numberFormat,
  periods,
  roleColors,
  roleLabels,
  type AccountStat,
  type Analytics,
  type ClientStat,
  type RoleStat,
} from './siteTrafficData'

type AccountFilter = 'all' | 'teacher' | 'manager' | 'admin' | 'scanner' | 'multi_ip' | 'errors'

function RankBar({ value, max, suffix }: { value: number; max: number; suffix?: string }) {
  const width = max > 0 ? Math.max(4, Math.round((value / max) * 100)) : 0
  return (
    <div className="guard-rank-cell">
      <span className="guard-rank-num">
        {numberFormat.format(value)}
        {suffix ? ` (${suffix})` : ''}
      </span>
      <span className="guard-rank-track" aria-hidden="true"><i style={{ width: width + '%' }} /></span>
    </div>
  )
}

export function SiteTrafficAccounts({
  hours,
  setHours,
  inspectActor,
}: {
  hours: number
  setHours: (hours: number) => void
  inspectActor: (actor: string) => void
}) {
  const activity = useResource<Analytics | null>(trafficApi + '/analytics?hours=' + hours, null, { live: false })
  const [filter, setFilter] = useState<AccountFilter>('all')
  const [keyword, setKeyword] = useState('')

  const data = activity.data
  const accounts = data?.accounts || []
  const roles = data?.roles || []
  const clients = data?.clients || []
  const kinds = data?.actor_kinds || {}

  const totalRequests = useMemo(() => {
    const sum = Object.values(kinds).reduce((acc, item) => acc + (item.requests || 0), 0)
    return sum || accounts.reduce((acc, item) => acc + item.requests, 0)
  }, [kinds, accounts])

  const accountSummary = data?.account_summary
  const multiIpCount = accountSummary?.multi_ip_accounts ?? accounts.filter(a => a.unique_ips > 1).length
  const errorAccountCount = accountSummary?.error_accounts ?? accounts.filter(a => a.errors_4xx + a.errors_5xx > 0).length

  const filteredAccounts = useMemo(() => {
    const q = keyword.trim().toLowerCase()
    return accounts.filter(item => {
      if (filter === 'teacher' && item.role !== 'teacher') return false
      if (filter === 'manager' && item.role !== 'manager') return false
      if (filter === 'admin' && item.role !== 'admin') return false
      if (filter === 'scanner' && item.role !== 'scanner' && item.actor_kind !== 'device') return false
      if (filter === 'multi_ip' && item.unique_ips <= 1) return false
      if (filter === 'errors' && item.errors_4xx + item.errors_5xx === 0) return false
      if (!q) return true
      const text = `${item.name || ''} ${item.username || ''} ${item.actor_label || ''} ${item.actor}`.toLowerCase()
      return text.includes(q)
    })
  }, [accounts, filter, keyword])

  const maxAccountReq = Math.max(1, ...filteredAccounts.map(a => a.requests))
  const maxRoleReq = Math.max(1, ...roles.map(r => r.requests))
  const maxClientReq = Math.max(1, ...clients.map(c => c.requests))

  const userKind = kinds.user
  const deviceKind = kinds.device
  const anonKind = kinds.anonymous

  return (
    <div className="site-traffic-stack">
      <Card
        title="账号与身份概览"
        extra={
          <Space wrap>
            <Select aria-label="统计时段" value={hours} onChange={setHours} options={periods} style={{ minWidth: 120 }} />
            <Button loading={activity.loading} onClick={activity.reload}>刷新</Button>
          </Space>
        }
      >
        <ErrorNotice error={activity.error} retry={activity.reload} />
        {data ? (
          <dl className="guard-kpi-grid guard-kpi-primary">
            <div className="guard-kpi-tile is-primary">
              <dt>活跃用户账号</dt>
              <dd>{numberFormat.format(userKind?.entities ?? data.active_accounts)}</dd>
              <span className="guard-kpi-hint">
                发起 {numberFormat.format(userKind?.requests ?? 0)} 次请求（占比 {formatRate(userKind?.requests ?? 0, totalRequests)}）
              </span>
            </div>
            <div className="guard-kpi-tile is-success">
              <dt>活跃扫描设备</dt>
              <dd>{numberFormat.format(deviceKind?.entities ?? 0)}</dd>
              <span className="guard-kpi-hint">
                发起 {numberFormat.format(deviceKind?.requests ?? 0)} 次请求 · {bytes(deviceKind?.bytes_out ?? 0)}
              </span>
            </div>
            <div className="guard-kpi-tile is-neutral">
              <dt>未认证 / 匿名访问</dt>
              <dd>{numberFormat.format(anonKind?.requests ?? 0)}</dd>
              <span className="guard-kpi-hint">
                {numberFormat.format(anonKind?.entities ?? 0)} 个来源 IP · 占比 {formatRate(anonKind?.requests ?? 0, totalRequests)}
              </span>
            </div>
            <div className={'guard-kpi-tile ' + (multiIpCount > 0 ? 'is-warn' : 'is-neutral')}>
              <dt>多 IP 活跃账号</dt>
              <dd>{numberFormat.format(multiIpCount)}</dd>
              <span className="guard-kpi-hint">
                {errorAccountCount > 0 ? `${errorAccountCount} 个账号含 4xx/5xx 异常` : '时段内来源 IP 单一'}
              </span>
            </div>
          </dl>
        ) : !activity.error && <Spin />}
      </Card>

      {data && (
        <>
          <div className="site-traffic-rankings">
            <Card title="按角色与身份分布">
              <Table<RoleStat>
                rowKey="role"
                dataSource={roles}
                pagination={false}
                query=""
                columnChooser={false}
                columns={[
                  {
                    title: '身份角色',
                    dataIndex: 'role',
                    render: (role: string) => <Tag color={roleColors[role] || 'default'}>{roleLabels[role] || role}</Tag>,
                  },
                  {
                    title: '活跃数',
                    dataIndex: 'entities',
                    align: 'right',
                    width: 82,
                    render: (v: number, row: RoleStat) => (
                      <span className="guard-mono">{numberFormat.format(v)}{row.role === 'anonymous' ? ' IP' : ''}</span>
                    ),
                  },
                  {
                    title: '请求数',
                    dataIndex: 'requests',
                    align: 'right',
                    width: 150,
                    render: (v: number) => <RankBar value={v} max={maxRoleReq} suffix={formatRate(v, totalRequests)} />,
                  },
                  {
                    title: '流量',
                    dataIndex: 'bytes_out',
                    align: 'right',
                    width: 96,
                    render: (v: number) => <span className="guard-mono">{bytes(v)}</span>,
                  },
                ]}
              />
            </Card>

            <Card title="客户端与终端类型分布">
              <Table<ClientStat>
                rowKey="client"
                dataSource={clients}
                pagination={false}
                query=""
                columnChooser={false}
                columns={[
                  {
                    title: '客户端类型',
                    dataIndex: 'client',
                    render: (client: string) => clientLabels[client] || client,
                  },
                  {
                    title: '请求数',
                    dataIndex: 'requests',
                    align: 'right',
                    width: 170,
                    render: (v: number) => <RankBar value={v} max={maxClientReq} suffix={formatRate(v, totalRequests)} />,
                  },
                ]}
              />
            </Card>
          </div>

          <Card
            title={`活跃账号与设备排行（${filteredAccounts.length} / ${accountSummary?.total_accounts ?? accounts.length}${accountSummary?.truncated ? `，明细展示前 ${accountSummary.shown_accounts} 名` : ''}）`}
            extra={<Typography.Text type="secondary">点击账号可直接下钻查看该账号的原始请求日志</Typography.Text>}
          >
            <div className="site-traffic-stack">
              <div className="site-traffic-nav">
                <Segmented
                  value={filter}
                  onChange={v => setFilter(v as AccountFilter)}
                  options={[
                    { value: 'all', label: `全部 (${accounts.length})` },
                    { value: 'teacher', label: `阅卷教师 (${accounts.filter(a => a.role === 'teacher').length})` },
                    { value: 'manager', label: `管理教师 (${accounts.filter(a => a.role === 'manager').length})` },
                    { value: 'admin', label: `管理员 (${accounts.filter(a => a.role === 'admin').length})` },
                    { value: 'scanner', label: `扫描设备 (${accounts.filter(a => a.role === 'scanner' || a.actor_kind === 'device').length})` },
                    { value: 'multi_ip', label: `多 IP (${multiIpCount})` },
                    { value: 'errors', label: `含异常 (${errorAccountCount})` },
                  ]}
                />
                <Input
                  allowClear
                  prefix={<SearchOutlined />}
                  placeholder="搜索姓名或账号"
                  value={keyword}
                  onChange={e => setKeyword(e.target.value)}
                  style={{ width: 220 }}
                />
              </div>

              <Table<AccountStat>
                rowKey={row => `${row.actor_kind}:${row.actor}`}
                dataSource={filteredAccounts}
                loading={activity.loading}
                query=""
                columnChooser={false}
                pagination={{ pageSize: 15, hideOnSinglePage: true }}
                columns={[
                  {
                    title: '账号 / 姓名',
                    key: 'account',
                    render: (_: unknown, row: AccountStat) => {
                      const display = row.name && row.username && row.name !== row.username
                        ? `${row.name}（${row.username}）`
                        : row.name || row.actor_label || row.actor
                      return (
                        <Button type="link" size="small" className="guard-ip-link" onClick={() => inspectActor(row.actor)}>
                          {display}
                        </Button>
                      )
                    },
                  },
                  {
                    title: '角色',
                    dataIndex: 'role',
                    width: 112,
                    render: (role: string) => <Tag color={roleColors[role] || 'default'}>{roleLabels[role] || role}</Tag>,
                  },
                  {
                    title: '请求数',
                    dataIndex: 'requests',
                    align: 'right',
                    width: 145,
                    sorter: (a: AccountStat, b: AccountStat) => a.requests - b.requests,
                    render: (v: number) => <RankBar value={v} max={maxAccountReq} />,
                  },
                  {
                    title: '来源 IP',
                    dataIndex: 'unique_ips',
                    align: 'right',
                    width: 86,
                    sorter: (a: AccountStat, b: AccountStat) => a.unique_ips - b.unique_ips,
                    render: (v: number) => v > 1 ? <Tag color="orange">{v} 个</Tag> : <span className="guard-mono">{v}</span>,
                  },
                  {
                    title: '4xx / 5xx',
                    key: 'errors',
                    align: 'right',
                    width: 110,
                    render: (_: unknown, row: AccountStat) => (
                      <span className="guard-mono">
                        <span className={row.errors_4xx > 0 ? 'guard-text-warn' : 'guard-muted'}>{row.errors_4xx}</span>
                        {' / '}
                        <span className={row.errors_5xx > 0 ? 'guard-text-danger' : 'guard-muted'}>{row.errors_5xx}</span>
                      </span>
                    ),
                  },
                  {
                    title: '平均耗时',
                    dataIndex: 'avg_ms',
                    align: 'right',
                    width: 96,
                    sorter: (a: AccountStat, b: AccountStat) => a.avg_ms - b.avg_ms,
                    render: (v: number) => <span className="guard-mono">{numberFormat.format(v)} ms</span>,
                  },
                  {
                    title: '响应流量',
                    dataIndex: 'bytes_out',
                    align: 'right',
                    width: 96,
                    sorter: (a: AccountStat, b: AccountStat) => a.bytes_out - b.bytes_out,
                    render: (v: number) => <span className="guard-mono">{bytes(v)}</span>,
                  },
                  {
                    title: '最近活跃',
                    dataIndex: 'last_seen',
                    width: 158,
                    sorter: (a: AccountStat, b: AccountStat) => a.last_seen - b.last_seen,
                    render: (ts: number) => <span className="guard-mono">{dateTime(ts, true)}</span>,
                  },
                ]}
              />
            </div>
          </Card>
        </>
      )}
    </div>
  )
}
