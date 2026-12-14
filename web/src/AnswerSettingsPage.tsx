import { useEffect, useMemo, useState } from 'react'
import { Alert, App, Card, Empty, Space, Spin, Tag, Typography } from 'antd'
import { CheckCircleOutlined, ClockCircleOutlined } from '@ant-design/icons'
import { Button } from './Button'
import { Table } from './DataTable'
import { ErrorNotice } from './EntityTable'
import { AnswerEntry } from './AnswerEntry'
import { ScoringChanges } from './ScoringChanges'
import { announceChanges, send, useResource, type Question, type Row, type Template } from './api'

type ScoringTemplate = Template & { scoring_revision?: number }

function ruleLabel(rule?: Record<string, unknown>) {
  const mode = String(rule?.mode || 'exact')
  if (mode === 'partial') return `漏选得 ${rule?.partial_points ?? 0} 分，错选零分`
  if (mode === 'per_option') {
    const wrong = rule?.wrong_action === 'zero' ? '错选整题零分' : `错选扣 ${rule?.wrong_penalty ?? 1} 分`
    return `每选对得 ${rule?.correct_points ?? 1} 分，${wrong}`
  }
  return '全对得分'
}

export function AnswerSettingsPage({
  group,
  systemAdmin = false,
  onNavigate,
}: {
  group: Row
  systemAdmin?: boolean
  onNavigate: (section: string) => void
}) {
  const versionsPath = `/templates/versions?group_id=${encodeURIComponent(group.id)}`
  const templates = useResource<ScoringTemplate[]>(versionsPath, [])
  const workflow = useResource<Row>(`/groups/${encodeURIComponent(group.id)}/workflow`, {} as Row)
  const [busy, setBusy] = useState(false)
  const [draftAnswers, setDraftAnswers] = useState<Record<string, string[]>>({})
  const { message } = App.useApp()

  const publishedTemplate = useMemo(
    () => templates.data.find(t => t.id === group.template_id && t.status === 'published'),
    [templates.data, group.template_id],
  )
  const draftTemplate = useMemo(
    () => templates.data.find(t => t.status === 'draft'),
    [templates.data],
  )
  const target = publishedTemplate || draftTemplate

  const objectiveQuestions = useMemo(
    () => (target?.questions || []).filter(q => q.type !== 'subjective').sort((a, b) => a.number - b.number),
    [target],
  )

  const syncKey = target
    ? `${target.id}:${target.scoring_revision ?? 1}:${target.draft_version ?? 0}:${objectiveQuestions.map(q => `${q.id}=${(q.answer || []).join('')}`).join(',')}`
    : ''

  useEffect(() => {
    const initial: Record<string, string[]> = {}
    for (const q of objectiveQuestions) {
      initial[q.id] = [...(q.answer || [])]
    }
    setDraftAnswers(initial)
  }, [syncKey])

  const isDraft = target?.status === 'draft'
  const isFrozen = !!group.frozen
  const canEdit = systemAdmin && !isFrozen && !!target

  const savedMissing = useMemo(
    () => objectiveQuestions.filter(q => !q.answer?.length),
    [objectiveQuestions],
  )
  const savedAnsweredCount = objectiveQuestions.length - savedMissing.length
  const editableQuestions = useMemo(
    () => (isDraft ? objectiveQuestions : savedMissing),
    [isDraft, objectiveQuestions, savedMissing],
  )

  const entryQuestions = useMemo<Question[]>(
    () => editableQuestions.map(q => ({ ...q, answer: draftAnswers[q.id] || [] })),
    [editableQuestions, draftAnswers],
  )

  const pendingPayload = useMemo(() => {
    const payload: Record<string, string[]> = {}
    for (const q of editableQuestions) {
      const next = draftAnswers[q.id] || []
      const prev = q.answer || []
      if (isDraft) {
        if (JSON.stringify(next) !== JSON.stringify(prev)) payload[q.id] = next
      } else if (next.length > 0) {
        payload[q.id] = next
      }
    }
    return payload
  }, [editableQuestions, draftAnswers, isDraft])

  const pendingCount = Object.keys(pendingPayload).length
  const isDeferred = !!target?.answers_deferred && savedMissing.length > 0

  async function reloadAll() {
    announceChanges(['templates', 'groups', 'analysis', 'workflow'])
    await Promise.all([templates.reload(), workflow.reload()])
  }

  async function saveAnswers() {
    if (!target || !pendingCount || busy) return
    setBusy(true)
    try {
      const result = await send<{
        missing_answers?: number[]
        graded_submissions?: number
      }>(`/templates/${target.id}/answer-key`, { answers: pendingPayload, defer: false }, 'PUT')
      await reloadAll()
      const remaining = result?.missing_answers?.length ?? 0
      if (isDraft) {
        message.success(remaining ? `答案已保存，尚有 ${remaining} 题待设置` : '客观题答案已保存')
      } else {
        const graded = result?.graded_submissions ?? 0
        message.success(
          remaining
            ? `已保存 ${pendingCount} 题答案，已扫描答卷将按已设答案自动批阅（尚有 ${remaining} 题待设置）`
            : graded > 0
              ? `答案已保存，已为 ${graded} 份已扫描答卷启动客观题自动批阅`
              : '答案已保存，扫描入库后将自动批阅客观题',
        )
      }
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function deferAnswers() {
    if (!target || busy) return
    setBusy(true)
    try {
      await send(`/templates/${target.id}/answer-key`, { defer: true }, 'PUT')
      const reset: Record<string, string[]> = {}
      for (const q of objectiveQuestions) reset[q.id] = [...(q.answer || [])]
      setDraftAnswers(reset)
      await reloadAll()
      message.success('已选择暂不设置，可直接扫描；客观题自动批阅将在设置答案后开始')
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  if (templates.loading && !templates.loaded) {
    return (
      <Card>
        <Spin />
      </Card>
    )
  }

  if (templates.error) {
    return <ErrorNotice error={templates.error} retry={() => { void templates.reload(); void workflow.reload() }} />
  }

  if (!target) {
    return (
      <Card>
        <Empty description="尚未创建题卡版式，请先前往制版工作台设计题卡">
          <Button type="primary" onClick={() => onNavigate('template')}>
            前往制版工作台
          </Button>
        </Empty>
      </Card>
    )
  }

  if (!objectiveQuestions.length) {
    return (
      <Card>
        <Empty description="当前题卡不含客观题，无需设置客观题标准答案">
          <Space>
            <Button onClick={() => onNavigate('template')}>查看题卡版式</Button>
            {group.template_id && (
              <Button type="primary" onClick={() => onNavigate('scans')}>
                前往扫描与补扫
              </Button>
            )}
          </Space>
        </Empty>
      </Card>
    )
  }

  const scanReceived = workflow.data?.scan?.received ?? 0

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card
        size="small"
        title={
          <Space wrap size={8}>
            <span>客观题答案设置</span>
            <Tag style={{ marginInlineEnd: 0 }}>
              {isDraft ? `草稿版 · ${target.name}` : `正式版 · ${target.name}`}
            </Tag>
            {savedMissing.length === 0 ? (
              <Tag color="green" icon={<CheckCircleOutlined />} style={{ marginInlineEnd: 0 }}>
                已设全（{objectiveQuestions.length} / {objectiveQuestions.length}）· 自动批阅已启用
              </Tag>
            ) : isDeferred ? (
              <Tag color="blue" icon={<ClockCircleOutlined />} style={{ marginInlineEnd: 0 }}>
                已暂不设置 · 待设 {savedMissing.length} 题
              </Tag>
            ) : (
              <Tag color="orange" icon={<ClockCircleOutlined />} style={{ marginInlineEnd: 0 }}>
                待设答案（已设 {savedAnsweredCount} / {objectiveQuestions.length}）
              </Tag>
            )}
          </Space>
        }
        extra={
          <Space wrap size={8}>
            {canEdit && savedMissing.length > 0 && !isDeferred && (
              <Button disabled={busy} onClick={() => void deferAnswers()}>
                暂不设置
              </Button>
            )}
            {group.template_id && (
              <Button onClick={() => onNavigate('scans')}>前往扫描与补扫</Button>
            )}
            {!isDraft && systemAdmin && !isFrozen && savedMissing.length === 0 && (
              <ScoringChanges template={target} hideFillButton onSaved={reloadAll} />
            )}
          </Space>
        }
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          {isDraft && (
            <Alert
              type="info"
              showIcon
              message="当前版式尚未发布，您可以先录入答案，也可以直接发布并扫描，待答案公布后再回来设置。"
              action={
                <Button size="small" onClick={() => onNavigate('template')}>
                  前往制版发布
                </Button>
              }
            />
          )}

          {savedMissing.length > 0 && isDeferred && (
            <Alert
              type="info"
              showIcon
              message="当前已选择「暂不设置」客观题答案"
              description="扫描与入库无需检查答案，可直接进行扫描。客观题自动批阅将在下方录入并保存答案后自动开始。"
              action={
                group.template_id ? (
                  <Button size="small" type="primary" onClick={() => onNavigate('scans')}>
                    前往扫描与补扫
                  </Button>
                ) : undefined
              }
            />
          )}

          {savedMissing.length > 0 && !isDeferred && (
            <Alert
              type="info"
              showIcon
              message="客观题自动批阅将在设置答案后开始"
              description={
                scanReceived > 0
                  ? `当前已扫描入库 ${scanReceived} 份答卷，尚未设置答案的客观题暂不计分；在下方保存答案后将立即自动批阅。如暂未公布答案，可点击「暂不设置」。`
                  : '扫描时无需先设置答案。如当前考试暂未公布标准答案，可点击「暂不设置」先进行扫描，待答案公布后再回到本页录入。'
              }
            />
          )}

          {savedMissing.length === 0 && (
            <Alert
              type="success"
              showIcon
              message="全部客观题已设置标准答案，客观题自动批阅已生效"
              description={
                isFrozen
                  ? '成绩已发布。如需修改答案或给分规则，请先前往「成绩」发起成绩复核。'
                  : isDraft
                    ? '版式发布并扫描后将自动按标准答案批阅客观题。'
                    : '新扫描与已扫描答卷均已按当前标准答案自动批阅；如需修改已有答案或给分规则，请点击右上角「调整答案与评分」。'
              }
            />
          )}
        </Space>
      </Card>

      {canEdit && editableQuestions.length > 0 && (
        <Card
          size="small"
          title={isDraft ? '录入或修改客观题答案' : `录入待设答案（${editableQuestions.length} 题）`}
          extra={
            <Space wrap size={8}>
              <Button disabled={busy} onClick={() => void deferAnswers()}>
                暂不设置
              </Button>
              <Button
                type="primary"
                loading={busy}
                disabled={!pendingCount}
                onClick={() => void saveAnswers()}
              >
                {isDraft ? '保存答案' : '保存答案并开始自动批阅'}
              </Button>
            </Space>
          }
        >
          <AnswerEntry
            active={true}
            questions={entryQuestions}
            readOnly={busy}
            onChange={next => {
              setDraftAnswers(prev => {
                const updated = { ...prev }
                for (const q of next) updated[q.id] = q.answer
                return updated
              })
            }}
          />
        </Card>
      )}

      <Card size="small" title={`客观题答案总览（共 ${objectiveQuestions.length} 题）`}>
        <Table
          rowKey="id"
          size="small"
          pagination={false}
          dataSource={objectiveQuestions}
          columns={[
            {
              title: '题号',
              dataIndex: 'number',
              width: 90,
              render: (n: number) => `第 ${n} 题`,
            },
            {
              title: '题型',
              dataIndex: 'type',
              width: 90,
              render: (t: string) => (t === 'single' ? '单选题' : '多选题'),
            },
            {
              title: '选项数',
              dataIndex: 'options',
              width: 80,
              render: (n: number) => `${n} 项`,
            },
            {
              title: '分值',
              dataIndex: 'points',
              width: 80,
              render: (p: number) => `${p} 分`,
            },
            {
              title: '给分方式',
              dataIndex: 'rule',
              render: (rule: Record<string, unknown>) => (
                <Typography.Text type="secondary">{ruleLabel(rule)}</Typography.Text>
              ),
            },
            {
              title: '标准答案',
              width: 140,
              render: (_: unknown, q: Question) => {
                const saved = q.answer || []
                const pending = draftAnswers[q.id] || []
                if (saved.length > 0 && (!isDraft || JSON.stringify(saved) === JSON.stringify(pending))) {
                  return <Tag color="green">{saved.join('')}</Tag>
                }
                if (pending.length > 0) {
                  return <Tag color="processing">{pending.join('')}（未保存）</Tag>
                }
                return <Tag color={isDeferred ? 'blue' : 'default'}>{isDeferred ? '暂不设置' : '待设置'}</Tag>
              },
            },
            {
              title: '自动批阅状态',
              width: 170,
              render: (_: unknown, q: Question) =>
                q.answer?.length ? (
                  <Typography.Text type="success">{isDraft ? '发布后自动批阅' : '已启用自动批阅'}</Typography.Text>
                ) : (
                  <Typography.Text type="secondary">设答案后开始</Typography.Text>
                ),
            },
          ]}
        />
      </Card>
    </Space>
  )
}
