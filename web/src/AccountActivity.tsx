import { useEffect, useState } from 'react'
import { Card, Drawer, Empty, Input, Segmented, Select, Space, Spin, Table, Tag, Tooltip, Typography } from 'antd'
import { InfoCircleOutlined, SearchOutlined } from '@ant-design/icons'
import { useResource } from './api'
import { Button } from './Button'
import { ErrorNotice } from './ErrorNotice'
import { dateTime, periods, roleLabels, trafficApi } from './siteTrafficData'
import './account-activity.css'

const labels = { active: '操作中', idle: '空闲', background: '后台', offline: '离线' }
const colors = { active: 'green', idle: 'gold', background: 'blue', offline: 'default' }
type Status = keyof typeof labels
type Visit = { id: number; title: string; ts: number; platform: 'desktop' | 'mobile'; pwa: boolean }
export type Person = { actor: string; username?: string; name?: string; role?: string }
type Presence = Visit & Person & { status: Status; last_seen: number; last_action: number | null; visits: number }
type ListResult = { items: Presence[]; counts: Record<Status, number>; total: number; total_visits: number }
type HistoryResult = { items: Visit[]; next_before: number | null; total_visits: number }
const path = trafficApi + '/activity'
const pageSize = 15

function device(visit: Visit) {
  return (visit.platform === 'mobile' ? '手机版' : '桌面版') + (visit.pwa ? ' · PWA' : '')
}

function name(person: Person) {
  return person.name && person.username && person.name !== person.username
    ? `${person.name}（${person.username}）` : person.name || person.username || '历史账号'
}

function useVisibleRefresh(reload: () => void, enabled = true) {
  useEffect(() => {
    if (!enabled) return
    function refresh() { if (!document.hidden && navigator.onLine) reload() }
    const timer = window.setInterval(refresh, 15000)
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('online', refresh)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('online', refresh)
    }
  }, [enabled, reload])
}

export function AccountActivity({ hours, setHours, inspect }: {
  hours: number; setHours: (value: number) => void; inspect: (person: Person) => void
}) {
  const [status, setStatus] = useState<Status | 'all'>('all')
  const [keyword, setKeyword] = useState('')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  useEffect(() => {
    const timer = window.setTimeout(() => { setSearch(keyword.trim()); setPage(1) }, 300)
    return () => window.clearTimeout(timer)
  }, [keyword])
  const query = new URLSearchParams({ hours: String(hours), status, q: search, limit: String(pageSize), offset: String((page - 1) * pageSize) })
  const resource = useResource<ListResult | null>(path + '?' + query, null, { live: false, timeoutMs: 12000 })
  useVisibleRefresh(resource.reload)
  const data = resource.loaded && !resource.error ? resource.data : null
  useEffect(() => {
    if (data && !resource.loading && !resource.error && page > 1 && !data.items.length) {
      setPage(Math.max(1, Math.ceil(data.total / pageSize)))
    }
  }, [data, page, resource.loading, resource.error])
  const total = Object.values(data?.counts ?? {}).reduce((sum, count) => sum + count, 0)
  return <Card title={<Space>用户活动<Tooltip title="前台 90 秒内有操作为操作中，之后为空闲。页面隐藏时为后台。关闭、退出或超过 2 分钟未上报为离线。每 15 秒刷新。">
    <InfoCircleOutlined aria-label="状态说明" />
  </Tooltip></Space>} extra={<Space wrap>
    <Select aria-label="统计时段" value={hours} onChange={value => { setPage(1); setHours(value) }} options={periods} />
    <Button onClick={resource.reload} loading={resource.loading}>刷新</Button>
  </Space>}>
    <div className="site-traffic-stack">
      <div className="site-traffic-nav">
        <Segmented className="activity-status" value={status} onChange={value => { setStatus(value as Status | 'all'); setPage(1) }}
          options={[{ value: 'all', label: `全部 (${total})` }, ...(Object.keys(labels) as Status[]).map(key => ({
            value: key, label: `${labels[key]} (${data?.counts[key] ?? 0})`,
          }))]} />
        <Input aria-label="搜索用户活动" placeholder="搜索姓名或账号" prefix={<SearchOutlined />} allowClear
          value={keyword} maxLength={100} onChange={event => setKeyword(event.target.value)} style={{ width: 220 }} />
      </div>
      <ErrorNotice error={resource.error} retry={resource.reload} />
      {data && <Typography.Text type="secondary">
        页面访问总数 <strong>{data.total_visits?.toLocaleString() ?? '—'}</strong> 次 · {data.total.toLocaleString()} 个匹配账号
      </Typography.Text>}
      <Table<Presence> rowKey="actor" loading={resource.loading && !data} dataSource={data?.items ?? []}
        scroll={{ x: 1070 }} locale={{ emptyText: '所选范围暂无用户活动' }}
        pagination={{ current: page, pageSize, total: data?.total ?? 0, onChange: setPage, hideOnSinglePage: true, showSizeChanger: false }}
        columns={[
          { title: '姓名 / 账号', key: 'name', width: 210, render: (_, row) =>
            <Button type="link" size="small" className="guard-ip-link" onClick={() => inspect(row)}>{name(row)}</Button> },
          { title: '角色', dataIndex: 'role', width: 96, render: role => roleLabels[role] || role },
          { title: '当前状态', dataIndex: 'status', width: 96, render: (value: Status) =>
            <Tag color={colors[value]}>{labels[value]}</Tag> },
          { title: <Tooltip title="所选时段的已登录页面浏览次数">访问次数</Tooltip>, dataIndex: 'visits',
            align: 'right', width: 100, render: (value: number) => value?.toLocaleString() ?? '—' },
          { title: '最近浏览页面', dataIndex: 'title', render: title => <span className="activity-page-name">{title}</span> },
          { title: '终端', key: 'terminal', width: 110, render: (_, row) => device(row) },
          { title: '最近操作', dataIndex: 'last_action', width: 148, render: (ts: number | null, row) =>
            <Tooltip title={'此页面最近上报 ' + dateTime(row.last_seen)}><span>{ts ? dateTime(ts, true) : '—'}</span></Tooltip> },
          { title: '详情', key: 'history', width: 94, render: (_, row) =>
            <Button type="link" size="small" onClick={() => inspect(row)}>浏览历史</Button> },
        ]} />
    </div>
  </Card>
}

const day = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' })
const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })

export function AccountHistory({ person, initialHours, close, showLog }: {
  person: Person; initialHours: number; close: () => void; showLog: (hours: number) => void
}) {
  const [hours, setHours] = useState(initialHours)
  const [cursors, setCursors] = useState<number[]>([])
  const before = cursors.at(-1)
  const url = path + '/' + encodeURIComponent(person.actor) + '?hours=' + hours + (before ? '&before=' + before : '')
  const resource = useResource<HistoryResult | null>(url, null, { live: false, timeoutMs: 12000 })
  useVisibleRefresh(resource.reload, !before)
  const data = resource.loaded && !resource.error ? resource.data : null
  const entries = data?.items ?? []
  const next = data?.next_before
  return <Drawer title="浏览历史" open onClose={close} width="min(640px, 100vw)"
    extra={<Button onClick={() => showLog(hours)}>原始请求日志</Button>}>
    <div className="site-traffic-stack">
      <div className="site-traffic-nav">
        <strong>{name(person)}</strong>
        <Space>
          <Select aria-label="浏览历史时段" value={hours} options={periods} onChange={value => { setCursors([]); setHours(value) }} />
          <Button loading={resource.loading} onClick={resource.reload}>刷新</Button>
        </Space>
      </div>
      <ErrorNotice error={resource.error} retry={resource.reload} />
      {data && <Typography.Text type="secondary">所选时段共 {data.total_visits?.toLocaleString() ?? '—'} 次页面访问</Typography.Text>}
      {!data && !resource.error && <Spin />}
      {data && !entries.length && <Empty description="所选时段暂无页面浏览记录" />}
      <div className="account-history" key={url}>
        {entries.map((entry, index) => {
          const date = day.format(entry.ts * 1000)
          return <div key={entry.id}>
            {(!index || date !== day.format(entries[index - 1].ts * 1000)) && <h3>{date}</h3>}
            <div className="account-history-row">
              <time dateTime={new Date(entry.ts * 1000).toISOString()}>{time.format(entry.ts * 1000)}</time>
              <span className="activity-page-name">{entry.title}</span>
              <Typography.Text type="secondary">{device(entry)}</Typography.Text>
            </div>
          </div>
        })}
      </div>
      {(before || next) && <Space>
        <Button disabled={!before || resource.loading} onClick={() => setCursors(cursors.slice(0, -1))}>较新记录</Button>
        <Button disabled={!next || resource.loading} onClick={() => next && setCursors([...cursors, next])}>更早记录</Button>
      </Space>}
    </div>
  </Drawer>
}
