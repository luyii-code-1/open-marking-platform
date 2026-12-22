import { useEffect, useMemo, useRef, useState } from 'react'
import { Alert, App, Card, Descriptions, Form, Input, InputNumber, List, Modal, Select, Space, Spin, Switch, Tabs, Tag, Typography, Upload } from 'antd'
import { Table } from './DataTable'
import { Button } from './Button'
import { ErrorNotice } from './EntityTable'
import { readConversionDeleteReturn, writeConversionDeleteReturn } from './ConversionWorkspace'
import { examPath, examStatusMeta, unassignedGrade } from './examNavigation'
import { ApiError, announceChanges, request, send, useResource, type Row } from './api'
import { ConversionWorkbookImport } from './ConversionWorkbookImport'

type ConversionRef = {
  kind: string
  scope: string
  binding_kind?: 'direct' | 'inherited' | 'frozen' | 'snapshot' | string
  target_kind?: 'project' | 'subject' | 'grade' | 'group' | string
  target_section?: 'conversions' | 'results' | string
  project_id?: string
  subject_id?: string
  grade_id?: string | null
  group_id?: string
  label: string
  reason: string
  frozen?: boolean
}

type ConversionRefsResponse = {
  id: string
  name: string
  revision: number
  in_use: boolean
  deletable: boolean
  references: ConversionRef[]
}

const modeLabels: Record<string, string> = {
  table: '对照表',
  segments: '原始分分段',
  percentile: '百分位分段',
}

const initial = {
  name: '',
  mode: 'segments',
  precision: 2,
  boundary: 'lower',
  segments: [{ min: 0, max: 100, target_min: 40, target_max: 100 }],
}

export function Conversions({ projectId, systemAdmin = false }: { projectId?: string; systemAdmin?: boolean }) {
  const schemes = useResource<Row[]>('/score-conversions', [])
  const groups = useResource<Row[]>('/groups', [])
  const projects = useResource<Row[]>('/projects', [])
  const [form] = Form.useForm()
  const [open, setOpen] = useState(false)
  const [workbookOpen, setWorkbookOpen] = useState(false)
  const [source, setSource] = useState<Row | null>(null)
  const [viewing, setViewing] = useState<Row | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Row | null>(null)
  const [refsLoading, setRefsLoading] = useState(false)
  const [refsError, setRefsError] = useState('')
  const [refsData, setRefsData] = useState<ConversionRefsResponse | null>(null)
  const refsRequest = useRef(0)
  const [pending, setPending] = useState('')
  const [table, setTable] = useState<Record<string, string | number>>({})
  const [paste, setPaste] = useState('')
  const [advanced, setAdvanced] = useState(false)
  const [json, setJson] = useState('')
  const [showInactiveProjects, setShowInactiveProjects] = useState(false)

  const projectMap = useMemo(() => new Map(projects.data.map(p => [p.id, p])), [projects.data])
  const projectExamStatus = (proj?: Row): string => {
    if (!proj) return 'in_progress'
    if (proj.exam_status) return String(proj.exam_status)
    if (proj.archived) return 'archived'
    return String(proj.status || 'in_progress')
  }
  const isInactiveProjectScheme = (row: Row) => {
    if (!row.project_id) return false
    const proj = projectMap.get(row.project_id)
    if (!proj) return false
    return projectExamStatus(proj) !== 'in_progress'
  }
  const hiddenCount = useMemo(
    () => (projectId ? 0 : schemes.data.filter(isInactiveProjectScheme).length),
    [projectId, schemes.data, projectMap],
  )
  const visibleSchemes = useMemo(() => {
    if (projectId || showInactiveProjects) return schemes.data
    return schemes.data.filter(row => !isInactiveProjectScheme(row))
  }, [projectId, showInactiveProjects, schemes.data, projectMap])

  const busy = !!pending
  const mode = Form.useWatch('mode', form) || 'segments'
  const { message } = App.useApp()

  function load(row?: Row, copy = false) {
    if (!systemAdmin) return
    const value: Record<string, any> = row ? structuredClone(row) : structuredClone(initial)
    setSource(row && !copy ? row : null)
    form.resetFields()
    form.setFieldsValue({ ...value, name: copy ? `${value.name}（副本）` : value.name, reason: '' })
    setTable(value.table || {})
    setJson(JSON.stringify(value, null, 2))
    setPaste('')
    setAdvanced(false)
    setOpen(true)
  }

  async function loadReferences(row: Row) {
    const req = ++refsRequest.current
    setRefsLoading(true)
    setRefsError('')
    try {
      const result = await request<ConversionRefsResponse>(`/score-conversions/${row.id}/references`)
      if (req === refsRequest.current) setRefsData(result)
    } catch (e) {
      if (req === refsRequest.current) {
        setRefsData(null)
        setRefsError((e as Error).message)
      }
    } finally {
      if (req === refsRequest.current) setRefsLoading(false)
    }
  }

  function closeDeleteModal() {
    refsRequest.current++
    writeConversionDeleteReturn(null)
    setDeleteTarget(null)
    setRefsData(null)
    setRefsError('')
  }

  function openDelete(row: Row) {
    if (!systemAdmin || busy) return
    setDeleteTarget(row)
    setRefsData(null)
    void loadReferences(row)
  }

  function referenceTargetHash(ref: ConversionRef): string {
    if (!ref.project_id) return '#/exams'
    const targetKind = ref.target_kind || ref.kind
    const section = ref.target_section || (ref.frozen ? 'results' : 'conversions')
    if (targetKind === 'project') return examPath({ projectId: ref.project_id, section: 'conversions' })
    if (targetKind === 'subject' && ref.subject_id) {
      return examPath({ projectId: ref.project_id, subjectId: ref.subject_id, section: 'conversions' })
    }
    if (targetKind === 'grade' && ref.subject_id && ref.grade_id) {
      return examPath({ projectId: ref.project_id, subjectId: ref.subject_id, gradeId: ref.grade_id, section: 'conversions' })
    }
    if (ref.subject_id && ref.group_id) {
      return examPath({
        projectId: ref.project_id,
        subjectId: ref.subject_id,
        gradeId: ref.grade_id || unassignedGrade,
        groupId: ref.group_id,
        section,
      })
    }
    return examPath({ projectId: ref.project_id, section: 'conversions' })
  }

  function referenceActionLabel(ref: ConversionRef): string {
    if (ref.frozen || ref.binding_kind === 'frozen' || ref.binding_kind === 'snapshot') return '前往成绩复核'
    if (ref.binding_kind === 'inherited') return '去上级解绑'
    return '去解绑'
  }

  function navigateToReference(ref: ConversionRef) {
    if (!deleteTarget) return
    const currentHash = window.location.hash || (projectId ? examPath({ projectId, section: 'conversions' }) : '#/conversions')
    const targetHash = referenceTargetHash(ref)
    const samePage = targetHash === currentHash
    writeConversionDeleteReturn({
      schemeId: deleteTarget.id,
      schemeName: refsData?.name || deleteTarget.name,
      returnHash: currentHash,
      targetHash,
      refLabel: ref.label,
      samePage,
    })
    refsRequest.current++
    setDeleteTarget(null)
    setRefsData(null)
    setRefsError('')
    window.dispatchEvent(new CustomEvent('omp:conversion-delete-start'))
    if (samePage) {
      document.getElementById('scope-conversion-binding')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      return
    }
    window.location.hash = targetHash
  }

  useEffect(() => {
    if (!systemAdmin) return
    const checkPendingReturn = (explicit = false) => {
      const pendingReturn = readConversionDeleteReturn()
      if (!pendingReturn) return
      const currentHash = window.location.hash || (projectId ? examPath({ projectId, section: 'conversions' }) : '#/conversions')
      if (currentHash !== pendingReturn.returnHash) return
      if (pendingReturn.samePage && !explicit) return
      const match = schemes.data.find(s => s.id === pendingReturn.schemeId)
      if (!match) {
        if (schemes.loaded) writeConversionDeleteReturn(null)
        return
      }
      if (pendingReturn.samePage) writeConversionDeleteReturn({ ...pendingReturn, samePage: false })
      setDeleteTarget(match)
      setRefsData(null)
      void loadReferences(match)
    }
    if (schemes.loaded) checkPendingReturn(false)
    const onExplicitReturn = () => checkPendingReturn(true)
    const onHashChange = () => checkPendingReturn(false)
    window.addEventListener('omp:conversion-delete-return', onExplicitReturn)
    window.addEventListener('hashchange', onHashChange)
    return () => {
      window.removeEventListener('omp:conversion-delete-return', onExplicitReturn)
      window.removeEventListener('hashchange', onHashChange)
    }
  }, [systemAdmin, projectId, schemes.loaded, schemes.data])

  async function confirmDelete() {
    if (!systemAdmin || !deleteTarget || busy || refsLoading || !refsData || refsData.in_use) return
    const target = deleteTarget
    setPending(`delete:${target.id}`)
    try {
      await send(`/score-conversions/${target.id}?base_revision=${refsData.revision}`, undefined, 'DELETE')
      writeConversionDeleteReturn(null)
      setDeleteTarget(null)
      setRefsData(null)
      announceChanges(['score-conversions', 'groups', 'conversion-bindings', 'projects', 'subjects'])
      await Promise.all([schemes.reload(), groups.reload(), projects.reload()])
      message.success('赋分方案已删除')
    } catch (e) {
      const msg = e instanceof Error ? e.message : '删除失败'
      message.error(msg)
      if (e instanceof ApiError && e.status === 404) {
        setDeleteTarget(null)
        setRefsData(null)
        announceChanges(['score-conversions', 'groups', 'conversion-bindings', 'projects'])
        await Promise.all([schemes.reload(), groups.reload(), projects.reload()])
      } else {
        await Promise.all([loadReferences(target), schemes.reload(), groups.reload(), projects.reload()])
      }
    } finally {
      setPending('')
    }
  }

  async function importCsv(file: File, origin = 'csv') {
    if (busy) return
    setPending(origin)
    try {
      const data = new FormData()
      data.append('file', file)
      data.append('name', form.getFieldValue('name') || file.name.replace(/\.csv$/i, ''))
      data.append('precision', String(form.getFieldValue('precision') ?? 2))
      const result = await request<{ config: Row; row_count: number }>('/score-conversions/import-preview', { method: 'POST', body: data })
      setTable(result.config.table)
      form.setFieldsValue(result.config)
      message.success(`已校验 ${result.row_count} 行，保存后建立方案`)
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setPending('')
    }
  }

  async function save() {
    if (busy) return
    try {
      const values = advanced ? JSON.parse(json) : await form.validateFields()
      const config = advanced
        ? values
        : {
            name: values.name,
            mode: values.mode,
            precision: values.precision,
            boundary: values.boundary,
            rounding: values.rounding,
            step: values.step,
            table_match: values.table_match,
            table_bounds: values.table_bounds,
            table_floor: values.table_floor,
            table_ceiling: values.table_ceiling,
            ...(values.mode === 'table' ? { table } : { segments: values.segments }),
          }
      setPending('save')
      await send(
        source ? `/score-conversions/${source.id}` : '/score-conversions',
        {
          ...config,
          project_id: source?.project_id || projectId,
          ...(source ? { base_revision: source.revision || 1, reason: form.getFieldValue('reason') } : {}),
        },
        source ? 'PUT' : 'POST',
      )
      setOpen(false)
      announceChanges(['score-conversions', 'groups', 'conversion-bindings'])
      await Promise.all([schemes.reload(), groups.reload()])
      message.success('赋分方案已保存')
    } catch (e) {
      if (e instanceof Error) message.error(e.message)
    } finally {
      setPending('')
    }
  }

  function template() {
    const url = URL.createObjectURL(new Blob(['\uFEFF原始分,赋分\r\n'], { type: 'text/csv;charset=utf-8' }))
    const link = document.createElement('a')
    link.href = url
    link.download = '赋分对照表.csv'
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const reloadAll = () => {
    void schemes.reload()
    void groups.reload()
    void projects.reload()
  }

  return (
    <Card>
      <ErrorNotice error={schemes.error || groups.error || projects.error} retry={reloadAll} />
      {!systemAdmin && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message="赋分方案由系统管理员维护；当前可查看已有方案并在新建题卡时选择使用。"
        />
      )}
      <Table
        rowKey="id"
        dataSource={visibleSchemes}
        loading={schemes.loading}
        toolbar={
          <Space wrap>
            {!projectId && (
              <Space size={6}>
                <Switch
                  size="small"
                  checked={showInactiveProjects}
                  onChange={setShowInactiveProjects}
                  aria-label="显示已完成或已归档考试的赋分方案"
                />
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  显示已完成/已归档考试方案{hiddenCount > 0 && !showInactiveProjects ? `（已隐藏 ${hiddenCount} 项）` : ''}
                </Typography.Text>
              </Space>
            )}
            <Button onClick={reloadAll} loading={schemes.loading}>
              刷新
            </Button>
            {systemAdmin && (
              <Button disabled={busy} onClick={() => setWorkbookOpen(true)}>批量导入科目大表</Button>
            )}
            {systemAdmin && (
              <Button type="primary" disabled={busy} onClick={() => load()}>
                新建方案
              </Button>
            )}
          </Space>
        }
        filterFields={[
          { key: 'subject', label: '科目', options: [...new Set(visibleSchemes.map(row => String(row.subject_name || '通用')))].map(value => ({ value, label: value })),
            values: row => [String(row.subject_name || '通用')] },
          {
            key: 'project',
            label: '来源考试',
            options: projects.data
              .filter(p => p.category !== 'statistics' && (showInactiveProjects || projectExamStatus(p) === 'in_progress'))
              .map(p => ({ value: p.id, label: p.name })),
            values: r => (r.project_id ? [r.project_id] : []),
          },
        ]}
        columns={[
          {
            title: '来源考试',
            render: (_, r) => {
              const proj = r.project_id ? projectMap.get(r.project_id) : undefined
              if (!proj) return <Tag>通用模板</Tag>
              const statusKey = projectExamStatus(proj)
              const meta = examStatusMeta(statusKey)
              return (
                <Space size={4} wrap>
                  <Tag color="blue" style={{ marginInlineEnd: 0 }}>{proj.name}</Tag>
                  <Tag color={meta.color} style={{ marginInlineEnd: 0 }}>{meta.label}</Tag>
                </Space>
              )
            },
          },
          { title: '名称', dataIndex: 'name' },
          { title: '科目', render: (_, row) => row.subject_name || '通用' },
          { title: '版本', render: (_, r) => `v${r.revision || 1}` },
          {
            title: '方式',
            dataIndex: 'mode',
            render: v => modeLabels[v] || '原始分分段',
          },
          {
            title: '定义',
            render: (_, r) => (r.mode === 'table' ? `${Object.keys(r.table).length} 个原始分值` : `${r.segments.length} 个分段`),
          },
          {
            title: '发布锁定',
            render: (_, r) => (groups.data.some(g => g.frozen && g.conversion_id === r.id) ? <Tag color="green">已锁定（已发布使用）</Tag> : <Tag>未锁定</Tag>),
          },
          {
            title: '操作',
            render: (_, r) => {
              if (!systemAdmin) {
                return (
                  <Button onClick={() => setViewing(r)}>
                    查看详情
                  </Button>
                )
              }
              const locked = groups.data.some(g => g.frozen && g.conversion_id === r.id)
              return (
                <Space>
                  <Button disabled={locked || busy} onClick={() => load(r)}>
                    编辑
                  </Button>
                  <Button disabled={busy} onClick={() => load(r, true)}>
                    另存副本
                  </Button>
                  <Button danger disabled={busy} loading={pending === `delete:${r.id}`} onClick={() => openDelete(r)}>
                    删除
                  </Button>
                </Space>
              )
            },
          },
        ]}
      />
      <Modal
        width={850}
        title={source ? '编辑赋分方案' : '新建赋分方案'}
        open={open}
        onCancel={() => !busy && setOpen(false)}
        onOk={save}
        confirmLoading={pending === 'save'}
        okButtonProps={{ disabled: busy && pending !== 'save' }}
        cancelButtonProps={{ disabled: busy }}
        maskClosable={!busy}
      >
        <Alert
          type="info"
          message="赋分从40分起；比例与档位按学校规则填写。对照表支持精确或相邻分数点匹配，结果按设置的步长取整。"
          style={{ marginBottom: 16 }}
        />
        <Form form={form} layout="vertical" disabled={busy}>
          <Tabs
            activeKey={advanced ? 'json' : 'form'}
            onChange={key => {
              if (key === 'json') {
                const values = form.getFieldsValue()
                setJson(
                  JSON.stringify(
                    {
                      name: values.name,
                      mode: values.mode,
                      precision: values.precision,
                      boundary: values.boundary,
                      rounding: values.rounding,
                      step: values.step,
                      table_match: values.table_match,
                      table_bounds: values.table_bounds,
                      table_floor: values.table_floor,
                      table_ceiling: values.table_ceiling,
                      ...(values.mode === 'table' ? { table } : { segments: values.segments }),
                    },
                    null,
                    2,
                  ),
                )
              } else {
                try {
                  const parsed = JSON.parse(json)
                  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error('方案应为JSON对象')
                  form.setFieldsValue(parsed)
                  setTable(parsed.table || {})
                } catch (e) {
                  message.error((e as Error).message)
                  return
                }
              }
              setAdvanced(key === 'json')
            }}
            items={[
              {
                key: 'form',
                label: '规则表单',
                children: (
                  <>
                    <Form.Item name="name" label="方案名称" rules={[{ required: true, whitespace: true }]}>
                      <Input maxLength={100} />
                    </Form.Item>
                    <Space align="start">
                      <Form.Item name="mode" label="方式">
                        <Select
                          style={{ width: 180 }}
                          options={[
                            { label: '原始分分段', value: 'segments' },
                            { label: '百分位分段', value: 'percentile' },
                            { label: '外部对照表', value: 'table' },
                          ]}
                          onChange={value => {
                            if (value !== 'table' && !form.getFieldValue('segments')?.length) {
                              form.setFieldsValue({ segments: structuredClone(initial.segments) })
                            }
                          }}
                        />
                      </Form.Item>
                      <Form.Item name="precision" label="小数位数">
                        <Select style={{ width: 120 }} options={[0, 1, 2].map(n => ({ label: `${n}位`, value: n }))} />
                      </Form.Item>
                      <Form.Item name="boundary" label="共同端点归属">
                        <Select
                          style={{ width: 150 }}
                          options={[
                            { label: '较低原始区间', value: 'lower' },
                            { label: '较高原始区间', value: 'upper' },
                          ]}
                        />
                      </Form.Item>
                    </Space>
                    <Space wrap>
                      <Form.Item name="rounding" label="结果取整" initialValue="nearest">
                        <Select
                          style={{ width: 150 }}
                          options={[
                            { value: 'nearest', label: '四舍五入' },
                            { value: 'up', label: '向上取整' },
                            { value: 'down', label: '向下取整' },
                          ]}
                        />
                      </Form.Item>
                      <Form.Item name="step" label="赋分步长" initialValue={0.01}>
                        <InputNumber min={0.01} max={100} step={0.01} />
                      </Form.Item>
                      {mode === 'table' && (
                        <>
                        <Form.Item name="table_match" label="原始分查表" initialValue="exact">
                          <Select
                            style={{ width: 170 }}
                            options={[
                              { value: 'exact', label: '精确匹配' },
                              { value: 'up', label: '向上匹配分数点' },
                              { value: 'down', label: '向下匹配分数点' },
                            ]}
                          />
                        </Form.Item>
                        <Form.Item name="table_bounds" label="超出对照表范围" initialValue="error">
                          <Select options={[{ value: 'error', label: '提示补齐对照表' }, { value: 'clamp', label: '取最低或最高赋分' }]} />
                        </Form.Item>
                        <Form.Item name="table_floor" hidden><InputNumber /></Form.Item>
                        <Form.Item name="table_ceiling" hidden><InputNumber /></Form.Item>
                        </>
                      )}
                    </Space>
                    {mode === 'table' ? (
                      <Space direction="vertical" style={{ width: '100%' }}>
                        <Space>
                          <Button onClick={template}>下载CSV表头</Button>
                          <Upload
                            accept=".xlsx,.csv,.tsv,.txt"
                            showUploadList={false}
                            beforeUpload={file => {
                              void importCsv(file)
                              return false
                            }}
                          >
                            <Button loading={pending === 'csv'} disabled={busy}>
                              读取并校验表格
                            </Button>
                          </Upload>
                          <Typography.Text>{Object.keys(table).length} 行已准备</Typography.Text>
                        </Space>
                        <Input.TextArea
                          rows={4}
                          placeholder={'可粘贴Excel两列文本，首行：原始分\t赋分'}
                          value={paste}
                          onChange={e => setPaste(e.target.value)}
                        />
                        <Button
                          disabled={busy || !paste.trim()}
                          loading={pending === 'paste'}
                          onClick={() => importCsv(new File([paste], '粘贴对照表.csv', { type: 'text/csv' }), 'paste')}
                        >
                          校验粘贴内容
                        </Button>
                        <Table
                          size="small"
                          pagination={false}
                          rowKey="raw"
                          dataSource={Object.entries(table).map(([raw, converted]) => ({ raw, converted }))}
                          columns={[
                            { title: '原始分', dataIndex: 'raw' },
                            { title: '赋分', dataIndex: 'converted' },
                          ]}
                        />
                      </Space>
                    ) : (
                      <>
                        <Typography.Paragraph type="secondary">
                          {mode === 'percentile'
                            ? '百分位随原始分增大；同分使用全组实考成绩的居中百分位，缺考和未扫描不参与。'
                            : '按原始分所在区间进行线性换算。'}
                        </Typography.Paragraph>
                        <Form.List name="segments">
                          {(fields, { add, remove }) => (
                            <>
                              {fields.map(field => (
                                <Space key={field.key} align="start">
                                  {(['min', 'max', 'target_min', 'target_max'] as const).map((key, i) => (
                                    <Form.Item
                                      key={key}
                                      name={[field.name, key]}
                                      label={['区间起点', '区间终点', '起点赋分', '终点赋分'][i]}
                                      rules={[{ required: true }]}
                                    >
                                      <InputNumber min={i > 1 ? 40 : 0} style={{ width: 135 }} />
                                    </Form.Item>
                                  ))}
                                  <Button style={{ marginTop: 30 }} onClick={() => remove(field.name)}>
                                    删除
                                  </Button>
                                </Space>
                              ))}
                              <Button onClick={() => add({ min: 0, max: 100, target_min: 40, target_max: 100 })}>添加分段</Button>
                            </>
                          )}
                        </Form.List>
                      </>
                    )}
                  </>
                ),
              },
              {
                key: 'json',
                label: '高级JSON',
                children: <Input.TextArea rows={16} value={json} onChange={e => setJson(e.target.value)} style={{ fontFamily: 'monospace' }} />,
              },
            ]}
          />
          {source && (
            <Form.Item name="reason" label="修改说明（选填）">
              <Input.TextArea rows={2} maxLength={1000} />
            </Form.Item>
          )}
        </Form>
      </Modal>
      <Modal
        width={680}
        title={viewing ? `赋分方案详情 · ${viewing.name}` : '赋分方案详情'}
        open={!!viewing}
        onCancel={() => setViewing(null)}
        footer={<Button onClick={() => setViewing(null)}>关闭</Button>}
      >
        {viewing && (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Descriptions
              size="small"
              bordered
              column={2}
              items={[
                { key: 'name', label: '方案名称', children: viewing.name },
                { key: 'version', label: '版本', children: `v${viewing.revision || 1}` },
                { key: 'mode', label: '赋分方式', children: modeLabels[viewing.mode] || '原始分分段' },
                { key: 'precision', label: '小数位数', children: `${viewing.precision ?? 2} 位` },
                { key: 'source', label: '来源考试', children: projects.data.find(p => p.id === viewing.project_id)?.name || '通用模板' },
              ]}
            />
            {viewing.mode === 'table' ? (
              <Table
                size="small"
                pagination={{ defaultPageSize: 20 }}
                rowKey="raw"
                dataSource={Object.entries(viewing.table || {}).map(([raw, converted]) => ({ raw, converted }))}
                columns={[
                  { title: '原始分', dataIndex: 'raw' },
                  { title: '赋分', dataIndex: 'converted' },
                ]}
              />
            ) : (
              <Table
                size="small"
                pagination={false}
                rowKey={(_, i) => String(i)}
                dataSource={viewing.segments || []}
                columns={[
                  { title: '区间起点', dataIndex: 'min' },
                  { title: '区间终点', dataIndex: 'max' },
                  { title: '起点赋分', dataIndex: 'target_min' },
                  { title: '终点赋分', dataIndex: 'target_max' },
                ]}
              />
            )}
          </Space>
        )}
      </Modal>
      <Modal
        width={680}
        title="删除赋分方案"
        open={!!deleteTarget}
        onCancel={() => {
          if (!busy) closeDeleteModal()
        }}
        maskClosable={!busy}
        footer={[
          <Button
            key="refresh"
            disabled={busy || refsLoading}
            onClick={() => {
              if (deleteTarget) void loadReferences(deleteTarget)
            }}
          >
            刷新引用
          </Button>,
          <Button
            key="cancel"
            disabled={busy}
            onClick={closeDeleteModal}
          >
            取消
          </Button>,
          <Button
            key="confirm"
            type="primary"
            danger
            loading={!!deleteTarget && pending === `delete:${deleteTarget.id}`}
            disabled={busy || refsLoading || !refsData || refsData.in_use}
            onClick={() => void confirmDelete()}
          >
            确认删除
          </Button>,
        ]}
      >
        {deleteTarget && (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Descriptions
              size="small"
              bordered
              column={2}
              items={[
                { key: 'name', label: '方案名称', children: refsData?.name || deleteTarget.name },
                { key: 'rev', label: '当前版本', children: `v${refsData?.revision ?? deleteTarget.revision ?? 1}` },
                { key: 'mode', label: '赋分方式', children: modeLabels[deleteTarget.mode] || '原始分分段' },
                {
                  key: 'origin',
                  label: '来源考试',
                  children: projects.data.find(p => p.id === deleteTarget.project_id)?.name || '通用模板',
                },
              ]}
            />
            {refsLoading ? (
              <div style={{ padding: '16px 0', textAlign: 'center' }}>
                <Spin tip="正在检查考试项目、科目、年级与题卡引用…" />
              </div>
            ) : refsError ? (
              <Alert type="error" showIcon message={refsError} />
            ) : refsData?.in_use ? (
              <>
                <Alert
                  type="warning"
                  showIcon
                  message={`该赋分方案正在被 ${refsData.references.length} 处使用，请先解除绑定后再删除`}
                  description="点击每条引用右侧操作可直接进入对应绑定作用域或成绩复核页面；解除后返回此弹窗并刷新引用。"
                />
                <List
                  size="small"
                  bordered
                  dataSource={refsData.references}
                  renderItem={item => (
                    <List.Item
                      actions={[
                        <Button
                          key="nav"
                          size="small"
                          type={item.frozen ? 'default' : 'link'}
                          onClick={() => navigateToReference(item)}
                        >
                          {referenceActionLabel(item)}
                        </Button>,
                      ]}
                    >
                      <List.Item.Meta
                        title={
                          <Space wrap size={6}>
                            <Tag color={item.frozen ? 'green' : item.binding_kind === 'inherited' ? 'purple' : 'blue'}>
                              {item.frozen ? '已发布锁定' : item.binding_kind === 'inherited' ? '继承生效' : item.scope}
                            </Tag>
                            <Typography.Text strong>{item.label}</Typography.Text>
                          </Space>
                        }
                        description={item.reason}
                      />
                    </List.Item>
                  )}
                />
              </>
            ) : refsData ? (
              <Alert
                type="info"
                showIcon
                message="当前未被任何考试项目、科目、年级或题卡引用"
                description="删除后该方案将从列表与选择器中移除且原编号不可复用，已保存的历史归档不受影响。"
              />
            ) : null}
          </Space>
        )}
      </Modal>
      {systemAdmin && workbookOpen && <ConversionWorkbookImport open projectId={projectId}
        onClose={() => setWorkbookOpen(false)} onSaved={async () => {
          announceChanges(['score-conversions', 'conversion-bindings'])
          await schemes.reload()
        }} />}
    </Card>
  )
}
