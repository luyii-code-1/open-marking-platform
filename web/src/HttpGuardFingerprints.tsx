import { useState } from 'react'
import { Alert, Card, Form, Input, InputNumber, Modal, Popconfirm, Radio, Select, Space, Tag, Typography } from 'antd'
import { Button } from './Button'
import { ListActionButton, ListActionGroup } from './ListActions'
import { Table } from './DataTable'
import { ErrorNotice } from './EntityTable'
import { request, send, useResource } from './api'
import { dateTime, formatExpiry, guardApi } from './httpGuardData'

type RuleDraft = {
  kind: 'ja3' | 'ja4'; value: string; action: 'observe' | 'challenge' | 'block'
  confidence: 'low' | 'medium' | 'high'; source: string; reason: string; ttl_hours: number
}
type Rule = Omit<RuleDraft, 'ttl_hours'> & {
  id: string; expires_at: number; revision: number; actor: string; last_seen: number | null
}
type RulesPage = {
  items: Rule[]; next_before: string | null
  feed: { fetched_at: number; last_seen: number; entries: number } | null
}

const endpoint = guardApi + '/fingerprints'
const actions = { observe: '观察', challenge: '高风险验证', block: '拦截' }
const confidence = { low: '低', medium: '中', high: '高' }
const defaultRule = { kind: 'ja4', action: 'challenge', confidence: 'medium', ttl_hours: 24 }
const options = (labels: Record<string, string>) => Object.entries(labels).map(([value, label]) => ({ value, label }))

export function HttpGuardFingerprints() {
  const [form] = Form.useForm<RuleDraft>()
  const [provider, setProvider] = useState<'local' | 'sslbl'>('local')
  const [pages, setPages] = useState<string[]>([])
  const [editing, setEditing] = useState<Rule | null | undefined>()
  const [importText, setImportText] = useState<string | null>(null)
  const [pending, setPending] = useState('')
  const [error, setError] = useState('')
  const before = pages.at(-1)
  const list = useResource<RulesPage>(
    endpoint + '?' + new URLSearchParams({ provider, ...(before ? { before } : {}) }),
    { items: [], next_before: null, feed: null },
    { live: false },
  )

  function showEditor(rule: Rule | null) {
    setError('')
    setEditing(rule)
  }

  async function mutate(name: string, operation: () => Promise<unknown>, onSuccess?: () => void) {
    setPending(name)
    setError('')
    try {
      await operation()
      onSuccess?.()
      if (name !== 'delete') setPages([])
      await list.reload()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setPending('')
    }
  }

  function save(rule: RuleDraft) {
    const existing = editing
    const body = { ...rule, value: rule.value.trim(), source: rule.source.trim(), reason: rule.reason.trim() }
    return mutate('save', () => existing
      ? send(endpoint + '/' + existing.id, { ...body, revision: existing.revision }, 'PUT')
      : send(endpoint, body), () => setEditing(undefined))
  }

  function importRules() {
    let rules: unknown
    try {
      rules = JSON.parse(importText || '')
      if (!Array.isArray(rules) || !rules.length || rules.length > 500) throw new Error()
    } catch {
      setError('请输入包含 1 至 500 条规则的 JSON 数组。')
      return
    }
    return mutate('import', () => send(endpoint + '/import', { rules }), () => setImportText(null))
  }

  const feed = list.data.feed
  return (
    <Card
      title="TLS 指纹情报"
      extra={<Button loading={list.loading} onClick={list.reload}>刷新</Button>}
    >
      <div className="http-guard-stack">
        <Space wrap>
          <Radio.Group
            aria-label="指纹情报来源"
            optionType="button"
            value={provider}
            options={[{ value: 'local', label: '本地规则' }, { value: 'sslbl', label: 'SSLBL 情报' }]}
            onChange={e => { setProvider(e.target.value); setPages([]); setError('') }}
          />
          {provider === 'local' ? <>
            <Button type="primary" disabled={!!pending} onClick={() => showEditor(null)}>新增指纹规则</Button>
            <Button disabled={!!pending} onClick={() => { setError(''); setImportText('') }}>导入规则</Button>
          </> : <Button disabled={!!pending} loading={pending === 'sync'} onClick={() => mutate('sync', () => send(endpoint + '/refresh-sslbl'))}>同步 SSLBL</Button>}
        </Space>
        {provider === 'sslbl' && (
          <Typography.Text type="secondary">
            命中此来源时使用高风险验证。{feed
              ? `已同步 ${feed.entries} 条 · 最近同步 ${dateTime(feed.fetched_at)} · 数据最新观测 ${dateTime(feed.last_seen)}`
              : '同步后可查看来源观测时间。'}
          </Typography.Text>
        )}
        <ErrorNotice error={list.error} retry={list.reload} />
        {error && editing === undefined && importText === null && <Alert type="error" showIcon message={error} />}
        <Table<Rule>
          rowKey="id"
          dataSource={list.error ? [] : list.data.items}
          query=""
          columnChooser={false}
          pagination={false}
          loading={list.loading}
          columns={[
            { title: '指纹', key: 'value', render: (_, rule) => <Space wrap><Tag>{rule.kind.toUpperCase()}</Tag><Typography.Text copyable>{rule.value}</Typography.Text></Space> },
            { title: '动作', dataIndex: 'action', render: (action: RuleDraft['action']) => <Tag color={action === 'block' ? 'red' : action === 'challenge' ? 'blue' : 'gold'}>{actions[action]}</Tag> },
            { title: '置信度', dataIndex: 'confidence', render: (level: RuleDraft['confidence']) => confidence[level] },
            { title: '来源与依据', key: 'source', render: (_, rule) => <><div>{rule.source}</div><Typography.Text type="secondary">{rule.reason}</Typography.Text></> },
            { title: '到期时间', dataIndex: 'expires_at', render: (ts: number) => formatExpiry(ts).label },
            ...(provider === 'sslbl' ? [
              { title: '最后观测', dataIndex: 'last_seen', render: (ts: number | null) => ts ? dateTime(ts) : '—' },
            ] : [
              { title: '操作', key: 'actions', className: 'row-actions', render: (_: unknown, rule: Rule) => <ListActionGroup>
                <ListActionButton disabled={!!pending} onClick={() => showEditor(rule)}>编辑</ListActionButton>
                <Popconfirm title="撤销此指纹规则？" okText="撤销" cancelText="取消"
                  onConfirm={() => mutate('delete', () => request(endpoint + '/' + rule.id + '?revision=' + rule.revision, { method: 'DELETE' }))}>
                  <ListActionButton danger disabled={!!pending}>撤销</ListActionButton>
                </Popconfirm>
              </ListActionGroup> },
            ]),
          ]}
        />
        <Space>
          <Button disabled={!pages.length || list.loading} onClick={() => setPages(previous => previous.slice(0, -1))}>上一页</Button>
          <Button disabled={!list.data.next_before || !!list.error || list.loading} onClick={() => {
            if (list.data.next_before) setPages([...pages, list.data.next_before])
          }}>下一页</Button>
        </Space>
      </div>

      <Modal
        title={editing ? '编辑指纹规则' : '新增指纹规则'}
        open={editing !== undefined}
        destroyOnHidden
        confirmLoading={pending === 'save'}
        okText="保存规则"
        cancelText="取消"
        onOk={() => form.submit()}
        onCancel={() => { if (!pending) { setError(''); setEditing(undefined) } }}
      >
        <Form<RuleDraft> form={form} preserve={false} layout="vertical" onFinish={save}
          initialValues={editing ? { ...editing, ttl_hours: Math.max(1, Math.ceil((editing.expires_at - Date.now() / 1000) / 3600)) } : defaultRule}>
          <Form.Item name="kind" label="指纹类型" rules={[{ required: true }]}>
            <Select options={options({ ja3: 'JA3', ja4: 'JA4' })} />
          </Form.Item>
          <Form.Item name="value" label="指纹" rules={[{ required: true, whitespace: true }]}>
            <Input maxLength={40} autoComplete="off" spellCheck={false} />
          </Form.Item>
          <Form.Item name="action" label="动作" rules={[{ required: true }]}>
            <Select options={options(actions)} />
          </Form.Item>
          <Form.Item name="confidence" label="置信度" rules={[{ required: true }]}>
            <Select options={options(confidence)} />
          </Form.Item>
          <Form.Item name="source" label="情报来源" rules={[{ required: true, whitespace: true }]}>
            <Input maxLength={64} />
          </Form.Item>
          <Form.Item name="reason" label="判断依据" rules={[{ required: true, whitespace: true }]}>
            <Input.TextArea maxLength={200} autoSize={{ minRows: 2, maxRows: 4 }} />
          </Form.Item>
          <Form.Item name="ttl_hours" label="有效期" extra="保存后重新计时。"
            rules={[{ required: true, type: 'integer', min: 1, max: 2160 }]}>
            <InputNumber min={1} max={2160} precision={0} addonAfter="小时" />
          </Form.Item>
        </Form>
        {error && editing !== undefined && <Alert type="error" showIcon message={error} />}
      </Modal>

      <Modal title="导入指纹规则" open={importText !== null} width={680}
        okText="导入" cancelText="取消" confirmLoading={pending === 'import'}
        onOk={importRules} onCancel={() => { if (!pending) { setError(''); setImportText(null) } }}>
        <div className="http-guard-stack">
          <Typography.Text>粘贴 JSON 数组。每条规则填写类型、指纹、动作、置信度、来源、依据和有效时长，单次最多 500 条。</Typography.Text>
          <Input.TextArea
            aria-label="待导入规则 JSON"
            value={importText || ''}
            onChange={e => setImportText(e.target.value)}
            maxLength={220000}
            autoSize={{ minRows: 5, maxRows: 12 }}
            placeholder='[{"kind":"ja3","value":"完整指纹","action":"challenge","confidence":"medium","source":"来源","reason":"依据","ttl_hours":24}]'
          />
          {error && importText !== null && <Alert type="error" showIcon message={error} />}
        </div>
      </Modal>
    </Card>
  )
}
