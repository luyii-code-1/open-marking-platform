import { bjtFormatter } from './beijingTime'
import { useState } from 'react'
import { Alert, Card, Descriptions, Drawer, Input, Select, Space, Tag, Typography } from 'antd'
import { Table } from './DataTable'
import { Button } from './Button'
import { ErrorNotice } from './EntityTable'
import { useResource } from './api'
import {
  actorKindOptions,
  bytes,
  connectionTime,
  countryName,
  dateTime,
  trafficApi,
  numberFormat,
  periods,
  type AccessEvent,
} from './siteTrafficData'

const searchFields = {
  route: '脱敏路由 · 包含',
  method: 'HTTP 方法',
  status: '精确状态码',
  country: '地区代码',
  asn: 'ASN',
  user_agent: 'User-Agent · 包含',
  request_id: '请求 ID',
} as const
type SearchField = keyof typeof searchFields
function statusTone(code: number) {
  if (code >= 500) return 'red'
  if (code >= 400) return 'orange'
  if (code >= 300) return 'blue'
  return 'default'
}

type Props = {
  hours: number
  setHours: (hours: number) => void
  initialIp: string
  initialActor?: string
  initialStatusGroup?: string
  initialRoute?: string
}

type LogRange = { start: number; end: number }
const logTime = bjtFormatter({
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

export function SiteTrafficLog(props: Props) {
  const query = new URLSearchParams(window.location.hash.split('?')[1])
  let range: LogRange | undefined
  if (query.has('start') || query.has('end')) {
    const start = Number(query.get('start'))
    const end = Number(query.get('end'))
    const validTime = (key: string, seconds: number) => /^\d+$/.test(query.get(key) || '')
      && Number.isSafeInteger(seconds) && seconds % 60 === 0 && Number.isFinite(new Date(seconds * 1000).getTime())
    if (!validTime('start', start) || !validTime('end', end) || end <= start) {
      return <Alert type="error" message="链接中的日志时段无效" action={<a href="#/site-traffic/events">查看最近日志</a>} />
    }
    range = { start, end }
  }
  return <LogRecords key={range ? range.start + '-' + range.end : 'recent'} {...props} range={range} />
}

function LogRecords({ hours, setHours, initialIp, initialActor = '', initialStatusGroup = '', initialRoute = '', range }: Props & {range?: LogRange}) {
  const [ip, setIp] = useState(initialIp)
  const [input, setInput] = useState(initialIp)
  const [actor, setActor] = useState(initialActor)
  const [actorInput, setActorInput] = useState(initialActor)
  const [actorKind, setActorKind] = useState('')
  const [statusGroup, setStatusGroup] = useState(initialStatusGroup)
  const [field, setField] = useState<SearchField>('route')
  const [fieldInput, setFieldInput] = useState(initialRoute)
  const [filters, setFilters] = useState<Partial<Record<SearchField, string>>>(() => (initialRoute ? { route: initialRoute } : {}))
  const [detail, setDetail] = useState<AccessEvent | null>(null)
  const [pages, setPages] = useState<number[]>([])
  const query = new URLSearchParams({ limit: '50' })
  if (range) {
    query.set('start', String(range.start))
    query.set('end', String(range.end))
  } else {
    query.set('hours', String(hours))
  }
  if (ip) query.set('ip', ip)
  if (actor) query.set('actor', actor)
  if (actorKind) query.set('actor_kind', actorKind)
  if (statusGroup) query.set('status_group', statusGroup)
  for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value)
  const before = pages.at(-1)
  if (before) query.set('before', String(before))

  const events = useResource<{ items: AccessEvent[]; next_before: number | null }>(
    trafficApi + '/events?' + query,
    { items: [], next_before: null },
    { live: false },
  )

  const hasFilters = !!(ip || actor || actorKind || statusGroup || Object.keys(filters).length)

  function resetPagination() {
    setPages([])
  }

  function applyIp(value: string) {
    const trimmed = value.trim()
    setInput(trimmed)
    setIp(trimmed)
    resetPagination()
  }

  function applyActor(value: string) {
    const trimmed = value.trim()
    setActorInput(trimmed)
    setActor(trimmed)
    resetPagination()
  }

  function clearAllFilters() {
    setIp('')
    setInput('')
    setActor('')
    setActorInput('')
    setActorKind('')
    setStatusGroup('')
    setFilters({})
    setFieldInput('')
    resetPagination()
  }

  function applySearch(key: SearchField, value: string) {
    const text = value.trim()
    setFilters(previous => {
      const next = { ...previous }
      if (text) next[key] = text
      else delete next[key]
      return next
    })
    if (key === field) setFieldInput(text)
    resetPagination()
  }

  return (
    <Card title="请求记录" extra={<Button onClick={events.reload} loading={events.loading}>刷新</Button>}>
      <div className="site-traffic-stack">
        {range && (
          <div>
            <Typography.Text strong>统计时段</Typography.Text>
            {'　'}{logTime.format(range.start * 1000)} 至 {logTime.format(range.end * 1000)}（北京时间）
          </div>
        )}
        <div className="guard-log-filters">
          <Select
            aria-label="日志时段"
            value={range ? 'range' : hours}
            onChange={value => {
              if (typeof value !== 'number') return
              resetPagination()
              setHours(value)
              if (range) window.location.hash = '#/site-traffic/events'
            }}
            options={range ? [{ value: 'range', label: '所选统计时段' }, ...periods] : periods}
          />
          <Input.Search
            aria-label="按来源 IP 或网段查询"
            placeholder="来源 IP / CIDR"
            allowClear
            value={input}
            onChange={e => {
              setInput(e.target.value)
              if (!e.target.value) applyIp('')
            }}
            onSearch={applyIp}
          />
          <Input.Search
            aria-label="按账号或用户 ID 精确查询"
            placeholder="账号或用户 ID"
            allowClear
            value={actorInput}
            onChange={e => {
              setActorInput(e.target.value)
              if (!e.target.value) applyActor('')
            }}
            onSearch={applyActor}
          />
          <Select
            aria-label="身份类型"
            value={actorKind}
            onChange={value => {
              resetPagination()
              setActorKind(value)
            }}
            options={actorKindOptions}
          />
          <Select
            aria-label="状态码分类"
            value={statusGroup}
            onChange={value => {
              resetPagination()
              setStatusGroup(value)
            }}
            options={['', '2', '3', '4', '5'].map(value => ({
              value,
              label: value ? value + 'xx' : '全部状态码',
            }))}
          />
        </div>
        <Space wrap>
          <Space.Compact>
            <Select
              aria-label="添加搜索字段"
              value={field}
              onChange={value => { setField(value); setFieldInput(filters[value] || '') }}
              options={Object.entries(searchFields).map(([value, label]) => ({ value, label }))}
            />
            <Input.Search
              aria-label={searchFields[field]}
              value={fieldInput}
              allowClear
              placeholder="输入筛选值"
              onChange={e => setFieldInput(e.target.value)}
              onSearch={value => applySearch(field, value)}
            />
          </Space.Compact>
        </Space>

        {hasFilters && (
          <div className="guard-active-filters">
            <span className="guard-filter-label">当前筛选：</span>
            {ip && <Tag closable onClose={() => applyIp('')}>IP：{ip}</Tag>}
            {actor && <Tag closable onClose={() => applyActor('')}>账号：{actor}</Tag>}
            {actorKind && (
              <Tag closable onClose={() => { setActorKind(''); resetPagination() }}>
                身份：{actorKindOptions.find(o => o.value === actorKind)?.label || actorKind}
              </Tag>
            )}
            {statusGroup && (
              <Tag closable onClose={() => { setStatusGroup(''); resetPagination() }}>
                状态码：{statusGroup}xx
              </Tag>
            )}
            {Object.entries(filters).map(([key, value]) => (
              <Tag key={key} closable onClose={() => applySearch(key as SearchField, '')}>
                {searchFields[key as SearchField]} · {value}
              </Tag>
            ))}
            <Button type="link" size="small" onClick={clearAllFilters}>重置筛选</Button>
          </div>
        )}

        <ErrorNotice error={events.error} retry={events.reload} />

        <Table<AccessEvent>
          rowKey="id"
          dataSource={events.error ? [] : events.data.items}
          loading={events.loading}
          query=""
          pagination={false}
          columns={[
            { title: '时间', dataIndex: 'ts', render: (value: number) => <span className="guard-mono">{range ? logTime.format(value * 1000) : dateTime(value)}</span> },
            {
              title: '来源 IP',
              dataIndex: 'ip',
              render: (value: string) =>
                value ? (
                  <Button type="link" size="small" className="guard-ip-link" onClick={() => applyIp(value)} title="点击按此 IP 筛选">
                    <span className="guard-mono">{value}</span>
                  </Button>
                ) : '—',
            },
            {
              title: '账号',
              dataIndex: 'actor_label',
              render: (label: string | null, row: AccessEvent) => {
                const target = row.actor || label || ''
                if (!target) return <span className="guard-muted">匿名</span>
                return (
                  <Space size={4}>
                    {row.actor_kind === 'device' && <Tag color="cyan" style={{ marginInlineEnd: 0 }}>设备</Tag>}
                    <Button type="link" size="small" className="guard-ip-link" onClick={() => applyActor(target)} title="点击按此账号筛选">
                      {label || target}
                    </Button>
                  </Space>
                )
              },
            },
            { title: 'IP 归属地', dataIndex: 'country', render: countryName },
            { title: '方法', dataIndex: 'method', render: (m: string) => <span className="guard-mono">{m}</span> },
            {
              title: '路由',
              dataIndex: 'route',
              width: 240,
              ellipsis: true,
              render: (route: string) =>
                route === '<blocked>'
                  ? '防护层已拦截'
                  : route === '<unmatched>'
                    ? '未匹配路由'
                    : <span className="guard-mono">{route}</span>,
            },
            {
              title: 'HTTP 状态',
              dataIndex: 'status',
              render: (code: number) => <Tag color={statusTone(code)} className="guard-mono">{code}</Tag>,
            },
            {
              title: '耗时',
              dataIndex: 'duration_ms',
              align: 'right',
              render: (ms: number, row: AccessEvent) => <span className="guard-mono">{row.method === 'WS' && row.status === 101
                ? '连接 ' + connectionTime(ms) : numberFormat.format(ms) + ' ms'}</span>,
            },
            {
              title: '响应大小',
              dataIndex: 'bytes_out',
              align: 'right',
              render: (v: number) => <span className="guard-mono">{bytes(v)}</span>,
            },
            { title: '详情', render: (_value: unknown, row: AccessEvent) => <Button type="link" size="small" onClick={() => setDetail(row)}>查看</Button> },
          ]}
        />

        <div className="site-traffic-nav">
          <Space wrap>
            <Button disabled={!pages.length || events.loading} onClick={() => setPages(p => p.slice(0, -1))}>
              较新记录
            </Button>
            <Button
              disabled={!events.data.next_before || events.loading || !!events.error}
              onClick={() => {
                if (events.data.next_before) setPages([...pages, events.data.next_before])
              }}
            >
              更早记录
            </Button>
            <Typography.Text type="secondary">
              第 {pages.length + 1} 页 · 每页 50 条
            </Typography.Text>
          </Space>
        </div>
      </div>

      <Drawer title="请求详情" open={!!detail} onClose={() => setDetail(null)}>
        {detail && <Descriptions
          bordered
          size="small"
          column={1}
          items={[
            { key: 'request', label: '请求 ID', children: detail.request_id ? <Typography.Text copyable>{detail.request_id}</Typography.Text> : '—' },
            { key: 'asn', label: 'ASN', children: detail.asn ? <Space wrap>{detail.asn}<Typography.Link href="https://db-ip.com" target="_blank" rel="noreferrer">数据来源 DB-IP</Typography.Link></Space> : '—' },
            { key: 'ua', label: 'User-Agent', children: detail.user_agent || '—' },
          ]}
        />}
      </Drawer>

    </Card>
  )
}
