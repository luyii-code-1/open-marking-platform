import { bjtDateTime } from './beijingTime'
import { useEffect, useMemo, useState } from 'react'
import { DeleteOutlined, EyeOutlined, SendOutlined, TeamOutlined } from '@ant-design/icons'
import { Alert, App, Card, Form, Input, Modal, Popconfirm, Radio, Select, Space, Tag, Tooltip, Typography } from 'antd'
import { Button } from './Button'
import { Table } from './DataTable'
import { ErrorNotice } from './EntityTable'
import { SUBJECT_PRESETS } from './TagPicker'
import { announceChanges, request, send, useResource, type Row } from './api'

const { Text } = Typography

type ScopeMode = 'all' | 'roles' | 'grades' | 'subjects' | 'tags' | 'schools' | 'users'
type MessageLevel = 'info' | 'important' | 'warning'

type RecipientPreview = {
  count: number
  scope_label: string
  recipients: { id: string; name: string; username: string; role: string }[]
}

const ROLE_OPTIONS = [
  { label: '系统管理员', value: 'admin' },
  { label: '管理教师', value: 'manager' },
  { label: '普通教师', value: 'teacher' },
]

const LEVEL_META: Record<MessageLevel, { label: string; color: string }> = {
  info: { label: '普通通知', color: 'blue' },
  important: { label: '重要公告', color: 'gold' },
  warning: { label: '紧急提醒', color: 'red' },
}

const HREF_PRESETS = [
  { label: '不附带跳转链接', value: '' },
  { label: '工作概览 (#/dashboard)', value: '#/dashboard' },
  { label: '制卡中心 (#/teacher-templates)', value: '#/teacher-templates' },
  { label: '阅卷中心 (#/marking)', value: '#/marking' },
  { label: '考试项目 (#/exams)', value: '#/exams' },
  { label: '成绩总览 (#/results)', value: '#/results' },
  { label: '异常核查 (#/exceptions)', value: '#/exceptions' },
]

export default function SiteMessagesSettings() {
  const { message } = App.useApp()
  const sentList = useResource<Row[]>('/site-messages', [])
  const users = useResource<Row[]>('/users', [])
  const grades = useResource<Row[]>('/grades', [])
  const subjectTags = useResource<Row[]>('/subject-tags', [])
  const allTags = useResource<Row[]>('/tags', [])

  const [mode, setMode] = useState<ScopeMode>('all')
  const [roles, setRoles] = useState<string[]>([])
  const [gradeIds, setGradeIds] = useState<string[]>([])
  const [subjects, setSubjects] = useState<string[]>([])
  const [tags, setTags] = useState<string[]>([])
  const [schoolTags, setSchoolTags] = useState<string[]>([])
  const [userIds, setUserIds] = useState<string[]>([])

  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  const [level, setLevel] = useState<MessageLevel>('info')
  const [href, setHref] = useState('')

  const [sending, setSending] = useState(false)
  const [deletingId, setDeletingId] = useState('')
  const [viewing, setViewing] = useState<Row | null>(null)
  const [preview, setPreview] = useState<RecipientPreview | null>(null)
  const [previewError, setPreviewError] = useState('')

  const scope = useMemo(() => ({
    mode,
    ...(roles.length ? { roles } : {}),
    ...(mode === 'grades' ? { grade_ids: gradeIds } : {}),
    ...(mode === 'subjects' ? { subjects } : {}),
    ...(mode === 'tags' ? { tags } : {}),
    ...(mode === 'schools' ? { school_tags: schoolTags } : {}),
    ...(mode === 'users' ? { user_ids: userIds } : {}),
  }), [mode, roles, gradeIds, subjects, tags, schoolTags, userIds])

  const scopeMissingInput =
    (mode === 'roles' && !roles.length)
    || (mode === 'grades' && !gradeIds.length)
    || (mode === 'subjects' && !subjects.length)
    || (mode === 'tags' && !tags.length)
    || (mode === 'schools' && !schoolTags.length)
    || (mode === 'users' && !userIds.length)

  useEffect(() => {
    if (scopeMissingInput) {
      setPreview(null)
      setPreviewError('')
      return
    }
    const abort = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const res = await request<RecipientPreview>('/site-messages/preview-recipients', {
          method: 'POST',
          body: JSON.stringify({ scope }),
          signal: abort.signal,
        })
        if (!abort.signal.aborted) {
          setPreview(res)
          setPreviewError('')
        }
      } catch (err) {
        if (!abort.signal.aborted) {
          setPreview(null)
          setPreviewError((err as Error).message)
        }
      }
    }, 150)
    return () => {
      clearTimeout(timer)
      abort.abort()
    }
  }, [scope, scopeMissingInput])

  const subjectOptions = useMemo(() => {
    const names = [...new Set([...subjectTags.data.map(t => String(t.name)), ...SUBJECT_PRESETS].filter(Boolean))]
    return names.map(name => ({ label: name, value: name }))
  }, [subjectTags.data])

  const schoolOptions = useMemo(() => {
    const names = [...new Set(allTags.data.filter(t => t.category === 'school' && t.name).map(t => String(t.name)))]
    return names.map(name => ({ label: name, value: name }))
  }, [allTags.data])

  const teacherTagOptions = useMemo(() => {
    const names = [...new Set([
      ...allTags.data.filter(t => t.category !== 'school' && t.name).map(t => String(t.name)),
      ...users.data.flatMap(u => Array.isArray(u.tags) ? u.tags.map(String) : []),
    ])]
    return names.map(name => ({ label: name, value: name }))
  }, [allTags.data, users.data])

  const userOptions = useMemo(() => (
    users.data
      .filter(u => ['admin', 'manager', 'teacher'].includes(u.role))
      .map(u => {
        const roleLabel = ROLE_OPTIONS.find(r => r.value === u.role)?.label || u.role
        const subLabel = Array.isArray(u.subjects) && u.subjects.length ? ` · ${u.subjects.join('、')}` : ''
        return {
          value: u.id,
          label: `${u.name || u.username}（${u.username} · ${roleLabel}${subLabel}）`,
        }
      })
  ), [users.data])

  async function submitMessage() {
    if (sending) return
    if (scopeMissingInput) {
      message.warning('请先选择站内信接收范围')
      return
    }
    if (!title.trim() || !content.trim()) {
      message.warning('请填写站内信标题与正文')
      return
    }
    setSending(true)
    try {
      await send('/site-messages', {
        title: title.trim(),
        content: content.trim(),
        level,
        href: href.trim(),
        scope,
      })
      setTitle('')
      setContent('')
      setHref('')
      await sentList.reload()
      announceChanges(['site-messages'])
      message.success(`站内信已发送（覆盖 ${preview?.count ?? ''} 人）`)
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setSending(false)
    }
  }

  async function withdrawMessage(id: string) {
    setDeletingId(id)
    try {
      await request(`/site-messages/${id}`, { method: 'DELETE' })
      await sentList.reload()
      announceChanges(['site-messages'])
      message.success('已撤回并删除该站内信')
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setDeletingId('')
    }
  }

  return (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      <Card title="发送站内信">
        <Form layout="vertical" style={{ maxWidth: 820 }} disabled={sending}>
          <Form.Item label="接收范围">
            <Radio.Group
              value={mode}
              onChange={e => {
                setMode(e.target.value)
                setRoles([])
              }}
              options={[
                { label: '全站人员', value: 'all' },
                { label: '按账号角色', value: 'roles' },
                { label: '按年级', value: 'grades' },
                { label: '按学科', value: 'subjects' },
                { label: '按教师标签', value: 'tags' },
                { label: '按学校', value: 'schools' },
                { label: '指定具体人员', value: 'users' },
              ]}
            />
          </Form.Item>

          {mode === 'roles' && (
            <Form.Item label="选择账号角色" required>
              <Select
                mode="multiple"
                placeholder="选择一个或多个账号角色"
                value={roles}
                onChange={setRoles}
                options={ROLE_OPTIONS}
              />
            </Form.Item>
          )}
          {mode === 'grades' && (
            <Form.Item label="选择年级（自动匹配年级下管理及任课教师）" required>
              <Select
                mode="multiple"
                showSearch
                optionFilterProp="label"
                placeholder="选择一个或多个年级"
                value={gradeIds}
                onChange={setGradeIds}
                options={grades.data.filter(g => !g.archived).map(g => ({ label: g.name, value: g.id }))}
              />
            </Form.Item>
          )}
          {mode === 'subjects' && (
            <Form.Item label="选择学科" required>
              <Select
                mode="multiple"
                showSearch
                optionFilterProp="label"
                placeholder="选择一个或多个学科"
                value={subjects}
                onChange={setSubjects}
                options={subjectOptions}
              />
            </Form.Item>
          )}
          {mode === 'tags' && (
            <Form.Item label="选择教师标签" required>
              <Select
                mode="multiple"
                showSearch
                optionFilterProp="label"
                placeholder="例如：班主任、学科组长"
                value={tags}
                onChange={setTags}
                options={teacherTagOptions}
              />
            </Form.Item>
          )}
          {mode === 'schools' && (
            <Form.Item label="选择学校标签" required>
              <Select
                mode="multiple"
                showSearch
                optionFilterProp="label"
                placeholder="选择学校"
                value={schoolTags}
                onChange={setSchoolTags}
                options={schoolOptions}
              />
            </Form.Item>
          )}
          {mode === 'users' && (
            <Form.Item label="选择具体接收人员" required>
              <Select
                mode="multiple"
                showSearch
                optionFilterProp="label"
                placeholder="搜索姓名、账号或学科并勾选"
                value={userIds}
                onChange={setUserIds}
                options={userOptions}
              />
            </Form.Item>
          )}

          {mode !== 'roles' && mode !== 'users' && (
            <Form.Item label="叠加角色限定（可选，留空不限角色）">
              <Select
                mode="multiple"
                allowClear
                placeholder="例如仅限普通教师或管理教师"
                value={roles}
                onChange={setRoles}
                options={ROLE_OPTIONS}
              />
            </Form.Item>
          )}

          <Form.Item>
            {previewError ? (
              <Alert type="warning" showIcon message={previewError} />
            ) : preview ? (
              <Alert
                type={preview.count > 0 ? 'info' : 'warning'}
                showIcon
                icon={<TeamOutlined />}
                message={
                  <span>
                    范围：{preview.scope_label} · 预计送达 <strong>{preview.count}</strong> 人
                    {preview.recipients.length > 0 && (
                      <Text type="secondary" style={{ marginLeft: 8, fontSize: 12.5 }}>
                        （{preview.recipients.slice(0, 8).map(r => r.name || r.username).join('、')}
                        {preview.count > 8 ? ` 等 ${preview.count} 人` : ''}）
                      </Text>
                    )}
                  </span>
                }
              />
            ) : (
              <Text type="secondary" style={{ fontSize: 12.5 }}>请选择接收条件以预览送达名单。</Text>
            )}
          </Form.Item>

          <Space wrap size={12} style={{ width: '100%', alignItems: 'flex-start' }}>
            <Form.Item label="重要程度" style={{ minWidth: 260 }}>
              <Radio.Group
                value={level}
                onChange={e => setLevel(e.target.value)}
                options={[
                  { label: '普通通知', value: 'info' },
                  { label: '重要公告', value: 'important' },
                  { label: '紧急提醒', value: 'warning' },
                ]}
              />
            </Form.Item>
            <Form.Item label="快捷跳转入口（选填）" style={{ flex: 1, minWidth: 240 }}>
              <Select
                value={HREF_PRESETS.some(p => p.value === href) ? href : '__custom__'}
                onChange={v => setHref(v === '__custom__' ? '#/' : v)}
                options={[...HREF_PRESETS, { label: '自定义站内地址…', value: '__custom__' }]}
              />
              {!HREF_PRESETS.some(p => p.value === href) && (
                <Input
                  style={{ marginTop: 6 }}
                  placeholder="输入以 #/ 开头的站内路径"
                  value={href}
                  maxLength={200}
                  onChange={e => setHref(e.target.value)}
                />
              )}
            </Form.Item>
          </Space>

          <Form.Item label="站内信标题" required>
            <Input
              maxLength={120}
              placeholder="例如：高一年级月考阅卷分工与截止时间通知"
              value={title}
              onChange={e => setTitle(e.target.value)}
            />
          </Form.Item>
          <Form.Item label="正文内容" required>
            <Input.TextArea
              rows={4}
              maxLength={4000}
              showCount
              placeholder="请输入详细通知内容，接收人可在桌面端与手机端右上角「通知」中查看并标记已读"
              value={content}
              onChange={e => setContent(e.target.value)}
            />
          </Form.Item>

          <Button
            type="primary"
            icon={<SendOutlined />}
            loading={sending}
            disabled={scopeMissingInput || !title.trim() || !content.trim() || (preview?.count ?? 1) === 0}
            onClick={() => void submitMessage()}
          >
            发送站内信
          </Button>
        </Form>
      </Card>

      <Card title={`已发送站内信（${sentList.data.length}）`}>
        <ErrorNotice error={sentList.error} retry={sentList.reload} />
        <Table<Row>
          rowKey="id"
          size="small"
          loading={sentList.loading}
          dataSource={sentList.data}
          pagination={sentList.data.length > 10 ? { defaultPageSize: 10, size: 'small' } : false}
          columns={[
            {
              title: '标题',
              render: (_, row) => {
                const meta = LEVEL_META[(row.level as MessageLevel) || 'info'] || LEVEL_META.info
                return (
                  <Space size={6} wrap>
                    <Tag color={meta.color} style={{ marginInlineEnd: 0 }}>{meta.label}</Tag>
                    <strong>{row.title}</strong>
                  </Space>
                )
              },
            },
            {
              title: '发送范围',
              dataIndex: 'scope_label',
              width: 200,
              render: (v: string) => <Tooltip title={v}><Text ellipsis style={{ maxWidth: 190 }}>{v || '—'}</Text></Tooltip>,
            },
            {
              title: '已读 / 送达',
              width: 110,
              render: (_, row) => `${row.read_count ?? 0} / ${row.recipient_count ?? 0}`,
            },
            {
              title: '发送人',
              dataIndex: 'sender_name',
              width: 100,
            },
            {
              title: '发送时间',
              width: 155,
              render: (_, row) => (row.created_at ? bjtDateTime(row.created_at * 1000, {}, 'milliseconds') : '—'),
            },
            {
              title: '操作',
              width: 120,
              render: (_, row) => (
                <Space size={4}>
                  <Button size="small" icon={<EyeOutlined />} onClick={() => setViewing(row)}>详情</Button>
                  <Popconfirm title="撤回并删除这条站内信？" onConfirm={() => void withdrawMessage(row.id)}>
                    <Button size="small" danger icon={<DeleteOutlined />} loading={deletingId === row.id}>撤回</Button>
                  </Popconfirm>
                </Space>
              ),
            },
          ]}
        />
      </Card>

      <Modal
        title={viewing?.title || '站内信详情'}
        open={!!viewing}
        footer={<Button onClick={() => setViewing(null)}>关闭</Button>}
        onCancel={() => setViewing(null)}
      >
        {viewing && (
          <Space direction="vertical" size={10} style={{ width: '100%' }}>
            <Space wrap>
              <Tag color={(LEVEL_META[(viewing.level as MessageLevel) || 'info'] || LEVEL_META.info).color}>
                {(LEVEL_META[(viewing.level as MessageLevel) || 'info'] || LEVEL_META.info).label}
              </Tag>
              <Text type="secondary">范围：{viewing.scope_label || '—'}</Text>
              <Text type="secondary">已读 {viewing.read_count ?? 0} / {viewing.recipient_count ?? 0}</Text>
            </Space>
            <Typography.Paragraph style={{ whiteSpace: 'pre-wrap', marginBottom: 0 }}>
              {viewing.content}
            </Typography.Paragraph>
            {viewing.href && (
              <Text type="secondary" style={{ fontSize: 12 }}>快捷跳转：{viewing.href}</Text>
            )}
          </Space>
        )}
      </Modal>
    </Space>
  )
}
