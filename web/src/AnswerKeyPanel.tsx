import { useEffect, useMemo, useState } from 'react'
import { CheckCircleOutlined, ClockCircleOutlined } from '@ant-design/icons'
import { Alert, App, Card, Empty, Space, Tag, Typography } from 'antd'
import { AnswerEntry } from './AnswerEntry'
import { Button } from './Button'
import { Table } from './DataTable'
import { ScoringChanges } from './ScoringChanges'
import { ObjectiveRuleModal } from './ObjectiveRuleEditor'
import { formatObjectiveAnswer, formatRuleShortTag, formatRuleSummary, isSingleAnomalyRule, type ObjectiveRule } from './objectiveScoring'
import { ApiError, send, type Question, type QuestionNumber, type Template } from './api'
import { compareQuestionNumbers } from './questionNumbers'

type ScoringTemplate = Template & { scoring_revision?: number }

export type AnswerStatusMeta = {
  hasObjective: boolean
  total: number
  answered: number
  missing: number
  deferred: boolean
  shortLabel: string
  label: string
  color: string
}

export function answerStatusMeta(
  template?: Pick<Template, 'questions' | 'answers_deferred' | 'statistics_mode' | 'statistics_sheet'> | null,
): AnswerStatusMeta {
  const objective = (template?.questions || []).filter(q => q.type !== 'subjective')
  const total = objective.length
  const missing = objective.filter(q => !q.answer?.length).length
  const answered = total - missing
  const deferred = !!template?.answers_deferred && missing > 0
  if (!total) {
    return {
      hasObjective: false,
      total: 0,
      answered: 0,
      missing: 0,
      deferred: false,
      shortLabel: '无客观题',
      label: '无客观题',
      color: 'default',
    }
  }
  if (missing === 0) {
    return {
      hasObjective: true,
      total,
      answered,
      missing: 0,
      deferred: false,
      shortLabel: '已设全',
      label: '已设全 · 自动批阅已启用',
      color: 'green',
    }
  }
  if (deferred) {
    return {
      hasObjective: true,
      total,
      answered,
      missing,
      deferred: true,
      shortLabel: '暂不设置',
      label: '暂不设置 · 设答案后自动批阅',
      color: 'blue',
    }
  }
  return {
    hasObjective: true,
    total,
    answered,
    missing,
    deferred: false,
    shortLabel: `待设 ${missing} 题`,
    label: `待设 ${missing} 题 · 设答案后自动批阅`,
    color: 'orange',
  }
}

export function AnswerStatusTag({
  template,
  compact = false,
  onClick,
}: {
  template?: Pick<Template, 'questions' | 'answers_deferred' | 'statistics_mode' | 'statistics_sheet'> | null
  compact?: boolean
  onClick?: () => void
}) {
  if (!template || template.statistics_mode || template.statistics_sheet) return null
  const meta = answerStatusMeta(template)
  if (compact && !meta.hasObjective) return null
  return (
    <Tag
      color={meta.color}
      onClick={onClick}
      style={{
        marginInlineEnd: 0,
        ...(compact ? { fontSize: 11, paddingInline: 5, lineHeight: '17px' } : {}),
        ...(onClick ? { cursor: 'pointer' } : {}),
      }}
    >
      {compact ? meta.shortLabel : meta.label}
    </Tag>
  )
}

type RuleModalTarget = {
  title: string
  questionIds: string[]
  initialRule?: Record<string, unknown>
  points: number
  optionsCount: number
  answer: string[]
  questionType: 'single' | 'multiple'
}

type LocalProps = {
  mode: 'local'
  template: Template
  readOnly?: boolean
  compact?: boolean
  onChangeTemplate: (patch: Partial<Template>) => void
}

type ServerProps = {
  mode: 'server'
  template: ScoringTemplate
  frozen?: boolean
  canEdit?: boolean
  compact?: boolean
  scanReceived?: number
  onSaved: () => Promise<void>
  onOpenScans?: () => void
  onOpenTemplate?: () => void
}

export function AnswerKeyPanel(props: LocalProps | ServerProps) {
  if (props.mode === 'local') return <LocalAnswerPanel {...props} />
  return <ServerAnswerPanel {...props} />
}

function LocalAnswerPanel({ template, readOnly = false, compact = false, onChangeTemplate }: LocalProps) {
  const { message } = App.useApp()
  const [ruleModalTarget, setRuleModalTarget] = useState<RuleModalTarget | null>(null)
  const meta = answerStatusMeta(template)
  const objective = useMemo(
    () => (template.questions || []).filter(q => q.type !== 'subjective').sort((a, b) => compareQuestionNumbers(a.number, b.number)),
    [template.questions],
  )
  const multiObjective = useMemo(() => objective.filter(q => q.type === 'multiple'), [objective])

  if (!objective.length) {
    return (
      <Empty description="当前题卡暂无客观题，可在「选择题」页签添加选择题后再设答案" />
    )
  }

  return (
    <Space direction="vertical" size={compact ? 10 : 14} style={{ width: '100%' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <Space wrap size={6}>
          <AnswerStatusTag template={template} />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            已设 {meta.answered} / {meta.total} 题
          </Typography.Text>
        </Space>
        <Space wrap size={6}>
          {!readOnly && multiObjective.length > 0 && (
            <Button
              size="small"
              onClick={() => {
                const first = multiObjective[0]
                setRuleModalTarget({
                  title: `批量设置多选题计分规则（共 ${multiObjective.length} 题）`,
                  questionIds: multiObjective.map(q => q.id),
                  initialRule: first.rule || { mode: 'proportional', rounding: 'exact' },
                  points: first.points,
                  optionsCount: first.options,
                  answer: multiObjective.length === 1 ? first.answer : [],
                  questionType: 'multiple',
                })
              }}
            >
              多选规则
            </Button>
          )}
          {!readOnly && meta.missing > 0 && (
            meta.deferred ? (
              <Button
                size="small"
                type="primary"
                onClick={() => {
                  onChangeTemplate({ answers_deferred: false })
                  message.success('已切换为设置答案，可直接录入标准答案')
                }}
              >
                继续设置答案
              </Button>
            ) : (
              <Button
                size="small"
                onClick={() => {
                  onChangeTemplate({ answers_deferred: true })
                  message.success('已标记暂不设置，可直接发布并扫描')
                }}
              >
                暂不设置
              </Button>
            )
          )}
        </Space>
      </div>

      <Alert
        type={meta.missing === 0 ? 'success' : 'info'}
        showIcon
        message={
          meta.missing === 0
            ? '全部客观题已设标准答案，发布扫描后将自动批阅'
            : meta.deferred
              ? '已选「暂不设置」：扫描无需检查答案，可点击「继续设置答案」或在下方直接录入'
              : '扫描无需先设答案；客观题自动批阅将在设置答案后开始'
        }
        action={
          !readOnly && meta.missing > 0 && meta.deferred ? (
            <Button
              size="small"
              type="primary"
              onClick={() => {
                onChangeTemplate({ answers_deferred: false })
                message.success('已切换为设置答案')
              }}
            >
              继续设置答案
            </Button>
          ) : undefined
        }
      />

      <AnswerEntry
        active={true}
        questions={objective}
        readOnly={readOnly}
        onToggleRule={(question, nextRule) => {
          const nextQuestions = template.questions.map(q =>
            q.id === question.id
              ? { ...q, rule: nextRule, answer: question.answer }
              : q,
          )
          onChangeTemplate({ questions: nextQuestions })
          message.success(
            nextRule.mode === 'any_of'
              ? `第 ${question.number} 题已开启异常模式，可勾选多个可接受答案`
              : `第 ${question.number} 题已恢复普通单选模式`,
          )
        }}
        onChange={next => {
          const byId = new Map(next.map(q => [q.id, q]))
          const nextQuestions = template.questions.map(q => {
            const edited = byId.get(q.id)
            return edited ? { ...q, answer: edited.answer, rule: edited.rule } : q
          })
          const anySet = nextQuestions.some(q => q.type !== 'subjective' && q.answer?.length)
          const allSet = nextQuestions.filter(q => q.type !== 'subjective').every(q => !!q.answer?.length)
          onChangeTemplate({
            questions: nextQuestions,
            ...(allSet || anySet ? { answers_deferred: false } : {}),
          })
        }}
      />

      <Table<Question>
        rowKey="id"
        size="small"
        columnChooser={false}
        exportable={false}
        pagination={objective.length > 40 ? { defaultPageSize: 40, size: 'small' } : false}
        dataSource={objective}
        columns={[
          { title: '题号', dataIndex: 'number', width: 68, render: (n: QuestionNumber) => `第 ${n} 题` },
          { title: '题型', dataIndex: 'type', width: 64, render: (t: string) => (t === 'single' ? '单选' : '多选') },
          { title: '分值', dataIndex: 'points', width: 64, render: (p: number) => `${p} 分` },
          {
            title: '给分规则',
            width: 84,
            render: (_: unknown, q: Question) => {
              const tag = formatRuleShortTag(q.rule)
              return (
                <Tag
                  color={tag.color}
                  title={`${formatRuleSummary(q.rule, q.points)}${readOnly ? '' : '（点击调整规则）'}`}
                  style={{ marginInlineEnd: 0, cursor: readOnly ? 'default' : 'pointer' }}
                  onClick={() => {
                    if (readOnly) return
                    setRuleModalTarget({
                      title: `第 ${q.number} 题计分规则`,
                      questionIds: [q.id],
                      initialRule: q.rule,
                      points: q.points,
                      optionsCount: q.options,
                      answer: q.answer,
                      questionType: q.type === 'multiple' ? 'multiple' : 'single',
                    })
                  }}
                >
                  {tag.label}
                </Tag>
              )
            },
          },
          {
            title: '标准答案',
            render: (_: unknown, q: Question) =>
              q.answer?.length ? (
                <Tag color={isSingleAnomalyRule(q.rule) ? 'orange' : 'green'} style={{ marginInlineEnd: 0 }}>
                  {formatObjectiveAnswer(q.answer, q.rule)}
                </Tag>
              ) : (
                <Tag color={meta.deferred ? 'blue' : 'default'} style={{ marginInlineEnd: 0 }}>
                  {meta.deferred ? '暂不设置' : '待设置'}
                </Tag>
              ),
          },
        ]}
      />
      <ObjectiveRuleModal
        open={!!ruleModalTarget}
        title={ruleModalTarget?.title || '设置计分规则'}
        initialRule={ruleModalTarget?.initialRule}
        points={ruleModalTarget?.points ?? 2}
        optionsCount={ruleModalTarget?.optionsCount ?? 4}
        answer={ruleModalTarget?.answer ?? []}
        questionType={ruleModalTarget?.questionType ?? 'multiple'}
        onCancel={() => setRuleModalTarget(null)}
        onConfirm={(nextRule: ObjectiveRule) => {
          if (!ruleModalTarget) return
          const idSet = new Set(ruleModalTarget.questionIds)
          onChangeTemplate({
            questions: template.questions.map(item => {
              if (!idSet.has(item.id)) return item
              const trimmedAnswer = item.type === 'single' && nextRule.mode !== 'any_of' && item.answer.length > 1
                ? item.answer.slice(0, 1)
                : item.answer
              return { ...item, rule: nextRule, answer: trimmedAnswer }
            }),
          })
          setRuleModalTarget(null)
          message.success(`已更新 ${idSet.size} 道题的计分规则`)
        }}
      />
    </Space>
  )
}

function ServerAnswerPanel({
  template,
  frozen = false,
  canEdit = false,
  compact = false,
  scanReceived = 0,
  onSaved,
  onOpenScans,
  onOpenTemplate,
}: ServerProps) {
  const [busy, setBusy] = useState(false)
  const [ruleSaving, setRuleSaving] = useState(false)
  const [ruleModalTarget, setRuleModalTarget] = useState<RuleModalTarget | null>(null)
  const [draftAnswers, setDraftAnswers] = useState<Record<string, string[]>>({})
  const [draftRules, setDraftRules] = useState<Record<string, ObjectiveRule>>({})
  const [conflictMessage, setConflictMessage] = useState('')
  const { message } = App.useApp()

  const objectiveQuestions = useMemo(
    () => (template.questions || []).filter(q => q.type !== 'subjective').sort((a, b) => compareQuestionNumbers(a.number, b.number)),
    [template.questions],
  )
  const multiObjective = useMemo(() => objectiveQuestions.filter(q => q.type === 'multiple'), [objectiveQuestions])

  const syncKey = `${template.id}:${template.scoring_revision ?? 1}:${template.draft_version ?? 0}:${template.answers_deferred ? 1 : 0}:${objectiveQuestions
    .map(q => `${q.id}=${(q.answer || []).join('')}:${String(q.rule?.mode || 'exact')}`)
    .join(',')}`

  useEffect(() => {
    const initial: Record<string, string[]> = {}
    const initialRules: Record<string, ObjectiveRule> = {}
    for (const q of objectiveQuestions) {
      initial[q.id] = [...(q.answer || [])]
      initialRules[q.id] = (q.rule || { mode: 'exact' }) as ObjectiveRule
    }
    setDraftAnswers(initial)
    setDraftRules(initialRules)
    setConflictMessage('')
  }, [syncKey])

  const isDraft = template.status === 'draft'
  const editableMode = canEdit && !frozen
  const savedMissing = useMemo(
    () => objectiveQuestions.filter(q => !q.answer?.length),
    [objectiveQuestions],
  )
  const meta = answerStatusMeta(template)
  const editableQuestions = useMemo(
    () => (isDraft ? objectiveQuestions : savedMissing),
    [isDraft, objectiveQuestions, savedMissing],
  )

  const entryQuestions = useMemo<Question[]>(
    () => editableQuestions.map(q => ({ ...q, answer: draftAnswers[q.id] || [], rule: draftRules[q.id] || q.rule })),
    [editableQuestions, draftAnswers, draftRules],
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

  const pendingRulesPayload = useMemo(() => {
    const payload: Record<string, ObjectiveRule> = {}
    for (const q of editableQuestions) {
      const next = draftRules[q.id] || ({ mode: 'exact' } as ObjectiveRule)
      const prev = (q.rule || { mode: 'exact' }) as ObjectiveRule
      if (JSON.stringify(next) !== JSON.stringify(prev)) {
        if (isDraft || (draftAnswers[q.id] || []).length > 0 || next.mode === 'any_of') {
          payload[q.id] = next
        }
      }
    }
    return payload
  }, [editableQuestions, draftRules, draftAnswers, isDraft])

  const pendingCount = new Set([...Object.keys(pendingPayload), ...Object.keys(pendingRulesPayload)]).size

  async function saveAnswers() {
    if (!pendingCount || busy) return
    setBusy(true)
    setConflictMessage('')
    try {
      const versionGuard = isDraft
        ? { expected_draft_version: template.draft_version ?? 0 }
        : { expected_scoring_revision: template.scoring_revision ?? 1 }
      const body: Record<string, unknown> = { defer: false, ...versionGuard }
      if (Object.keys(pendingPayload).length > 0) body.answers = pendingPayload
      if (Object.keys(pendingRulesPayload).length > 0) body.rules = pendingRulesPayload
      const result = await send<{
        missing_answers?: number[]
        graded_submissions?: number
      }>(`/templates/${template.id}/answer-key`, body, 'PUT')
      await onSaved()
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
      if (e instanceof ApiError && e.status === 409) {
        setConflictMessage(e.message || '草稿或答案已在其他窗口更新，请重新载入最新版本后再保存')
      } else {
        message.error((e as Error).message)
      }
    } finally {
      setBusy(false)
    }
  }

  async function deferAnswers() {
    if (busy) return
    setBusy(true)
    setConflictMessage('')
    try {
      const versionGuard = isDraft
        ? { expected_draft_version: template.draft_version ?? 0 }
        : { expected_scoring_revision: template.scoring_revision ?? 1 }
      await send(`/templates/${template.id}/answer-key`, { defer: true, ...versionGuard }, 'PUT')
      const reset: Record<string, string[]> = {}
      for (const q of objectiveQuestions) reset[q.id] = [...(q.answer || [])]
      setDraftAnswers(reset)
      await onSaved()
      message.success('已选择暂不设置，可直接扫描；客观题自动批阅将在设置答案后开始')
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setConflictMessage(e.message || '草稿或答案已在其他窗口更新，请重新载入最新版本后再保存')
      } else {
        message.error((e as Error).message)
      }
    } finally {
      setBusy(false)
    }
  }

  async function undeferAnswers() {
    if (busy) return
    setBusy(true)
    setConflictMessage('')
    try {
      const versionGuard = isDraft
        ? { expected_draft_version: template.draft_version ?? 0 }
        : { expected_scoring_revision: template.scoring_revision ?? 1 }
      await send(`/templates/${template.id}/answer-key`, { defer: false, ...versionGuard }, 'PUT')
      await onSaved()
      message.success('已切换为设置答案，可在下方录入并保存客观题答案')
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setConflictMessage(e.message || '草稿或答案已在其他窗口更新，请重新载入最新版本后再保存')
      } else {
        message.error((e as Error).message)
      }
    } finally {
      setBusy(false)
    }
  }

  async function saveDraftRules(nextRule: ObjectiveRule) {
    if (!ruleModalTarget || ruleSaving) return
    setRuleSaving(true)
    setConflictMessage('')
    try {
      const rules: Record<string, ObjectiveRule> = {}
      const trimmedAnswers: Record<string, string[]> = {}
      for (const qid of ruleModalTarget.questionIds) {
        rules[qid] = nextRule
        const q = objectiveQuestions.find(item => item.id === qid)
        const curAns = draftAnswers[qid] || q?.answer || []
        if (q?.type === 'single' && nextRule.mode !== 'any_of' && curAns.length > 1) {
          trimmedAnswers[qid] = curAns.slice(0, 1)
        }
      }
      const versionGuard = isDraft
        ? { expected_draft_version: template.draft_version ?? 0 }
        : { expected_scoring_revision: template.scoring_revision ?? 1 }
      await send(`/templates/${template.id}/answer-key`, {
        rules,
        ...(Object.keys(trimmedAnswers).length ? { answers: trimmedAnswers } : {}),
        ...versionGuard,
      }, 'PUT')
      setRuleModalTarget(null)
      await onSaved()
      message.success(`已更新 ${ruleModalTarget.questionIds.length} 道题的计分规则`)
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setRuleModalTarget(null)
        setConflictMessage(e.message || '草稿已在其他窗口更新，请重新载入最新版本后再修改规则')
      } else {
        message.error((e as Error).message)
      }
    } finally {
      setRuleSaving(false)
    }
  }

  if (!objectiveQuestions.length) {
    return (
      <Empty description="当前题卡不含客观题，无需设置客观题标准答案">
        <Space>
          {onOpenTemplate && <Button onClick={onOpenTemplate}>查看题卡版式</Button>}
          {onOpenScans && (
            <Button type="primary" onClick={onOpenScans}>
              前往扫描与补扫
            </Button>
          )}
        </Space>
      </Empty>
    )
  }

  return (
    <Space direction="vertical" size={compact ? 12 : 16} style={{ width: '100%' }}>
      {conflictMessage && (
        <Alert
          type="warning"
          showIcon
          message="版本冲突，未覆盖服务器最新修改"
          description={conflictMessage}
          action={
            <Button size="small" type="primary" onClick={() => void onSaved()}>
              重新加载服务器版本
            </Button>
          }
        />
      )}
      <Card
        size="small"
        title={
          <Space wrap size={8}>
            <span>客观题设答案</span>
            <Tag style={{ marginInlineEnd: 0 }}>
              {isDraft ? `草稿版 · ${template.name}` : `正式版 · ${template.name}`}
            </Tag>
            {meta.missing === 0 ? (
              <Tag color="green" icon={<CheckCircleOutlined />} style={{ marginInlineEnd: 0 }}>
                {meta.label}（{meta.total} / {meta.total}）
              </Tag>
            ) : meta.deferred ? (
              <Tag color="blue" icon={<ClockCircleOutlined />} style={{ marginInlineEnd: 0 }}>
                已暂不设置 · 待设 {meta.missing} 题
              </Tag>
            ) : (
              <Tag color="orange" icon={<ClockCircleOutlined />} style={{ marginInlineEnd: 0 }}>
                待设答案（已设 {meta.answered} / {meta.total}）
              </Tag>
            )}
          </Space>
        }
        extra={
          <Space wrap size={8}>
            {isDraft && editableMode && multiObjective.length > 0 && (
              <Button
                size={compact ? 'small' : 'middle'}
                disabled={busy || ruleSaving}
                onClick={() => {
                  const first = multiObjective[0]
                  setRuleModalTarget({
                    title: `批量设置多选题计分规则（共 ${multiObjective.length} 题）`,
                    questionIds: multiObjective.map(q => q.id),
                    initialRule: first.rule || { mode: 'proportional', rounding: 'exact' },
                    points: first.points,
                    optionsCount: first.options,
                    answer: multiObjective.length === 1 ? (draftAnswers[first.id] || first.answer || []) : [],
                    questionType: 'multiple',
                  })
                }}
              >
                多选规则
              </Button>
            )}
            {editableMode && savedMissing.length > 0 && (
              meta.deferred ? (
                <Button size={compact ? 'small' : 'middle'} type="primary" disabled={busy} onClick={() => void undeferAnswers()}>
                  继续设置答案
                </Button>
              ) : (
                <Button size={compact ? 'small' : 'middle'} disabled={busy} onClick={() => { if (window.confirm('确定暂不设置答案？未保存的答案将被清除。')) void deferAnswers() }}>
                  暂不设置
                </Button>
              )
            )}
            {onOpenScans && (
              <Button size={compact ? 'small' : 'middle'} onClick={onOpenScans}>
                前往扫描
              </Button>
            )}
            {!isDraft && editableMode && savedMissing.length === 0 && template.status === 'published' && (
              <ScoringChanges template={template} hideFillButton onSaved={onSaved} />
            )}
          </Space>
        }
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          {isDraft && (
            <Alert
              type="info"
              showIcon
              message="当前版式尚未发布，可在此先设答案，也可直接发布并扫描后再回来补设。"
              action={
                onOpenTemplate ? (
                  <Button size="small" onClick={onOpenTemplate}>
                    前往制版发布
                  </Button>
                ) : undefined
              }
            />
          )}

          {savedMissing.length > 0 && meta.deferred && (
            <Alert
              type="info"
              showIcon
              message="当前已选择「暂不设置」客观题答案"
              description="扫描与入库无需检查答案，可直接进行扫描。点击「继续设置答案」或在下方录入并保存答案即可启用自动批阅。"
              action={
                editableMode ? (
                  <Button size="small" type="primary" disabled={busy} onClick={() => void undeferAnswers()}>
                    继续设置答案
                  </Button>
                ) : undefined
              }
            />
          )}

          {savedMissing.length > 0 && !meta.deferred && (
            <Alert
              type="info"
              showIcon
              message="客观题自动批阅将在设置答案后开始"
              description={
                scanReceived > 0
                  ? `当前已扫描入库 ${scanReceived} 份答卷，未设答案的客观题暂不计分；在下方保存答案后立即自动批阅。如暂未公布答案，可点击「暂不设置」。`
                  : '扫描时无需先设置答案。如暂未公布标准答案，可点击「暂不设置」先进行扫描，待公布后再回到此处补设。'
              }
            />
          )}

          {savedMissing.length === 0 && (
            <Alert
              type="success"
              showIcon
              message="全部客观题已设标准答案，客观题自动批阅已生效"
              description={
                frozen
                  ? '成绩已发布。如需修改答案或给分规则，请先前往「成绩」发起成绩复核。'
                  : isDraft
                    ? '版式发布并扫描后将自动按标准答案批阅客观题。'
                    : '新扫描与已扫描答卷均已按当前标准答案自动批阅；如需修改已有答案或给分规则，请点击「调整答案与评分」。'
              }
            />
          )}
        </Space>
      </Card>

      {editableMode && editableQuestions.length > 0 && (
        <Card
          size="small"
          title={isDraft ? '录入或修改客观题答案' : `后续补设客观题答案（${editableQuestions.length} 题）`}
          extra={
            <Space wrap size={8}>
              {meta.deferred ? (
                <Button size={compact ? 'small' : 'middle'} disabled={busy} onClick={() => void undeferAnswers()}>
                  继续设置答案
                </Button>
              ) : (
                <Button size={compact ? 'small' : 'middle'} disabled={busy} onClick={() => { if (window.confirm('确定暂不设置答案？未保存的答案将被清除。')) void deferAnswers() }}>
                  暂不设置
                </Button>
              )}
              <Button
                size={compact ? 'small' : 'middle'}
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
            onToggleRule={(question, nextRule) => {
              setDraftRules(prev => ({ ...prev, [question.id]: nextRule }))
              setDraftAnswers(prev => ({ ...prev, [question.id]: question.answer }))
            }}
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
        <Table<Question>
          rowKey="id"
          size="small"
          columnChooser={false}
          exportable={false}
          pagination={objectiveQuestions.length > 40 ? { defaultPageSize: 40, size: 'small' } : false}
          dataSource={objectiveQuestions}
          columns={[
            {
              title: '题号',
              dataIndex: 'number',
              width: 76,
              render: (n: number) => `第 ${n} 题`,
            },
            {
              title: '题型',
              dataIndex: 'type',
              width: 70,
              render: (t: string) => (t === 'single' ? '单选题' : '多选题'),
            },
            ...(!compact
              ? [
                  {
                    title: '选项数',
                    dataIndex: 'options',
                    width: 72,
                    render: (n: number) => `${n} 项`,
                  },
                ]
              : []),
            {
              title: '分值',
              dataIndex: 'points',
              width: 72,
              render: (p: number) => `${p} 分`,
            },
            ...(!compact
              ? [
                  {
                    title: '给分方式',
                    dataIndex: 'rule',
                    render: (rule: Record<string, unknown>, q: Question) => {
                      const effectiveRule = draftRules[q.id] || rule
                      const summary = formatRuleSummary(effectiveRule, q.points)
                      const canEditRule = editableMode && (isDraft || !q.answer?.length)
                      const tag = formatRuleShortTag(effectiveRule)
                      if (canEditRule) {
                        return (
                          <Space size={6} wrap>
                            <Tag
                              color={tag.color}
                              style={{ marginInlineEnd: 0, cursor: 'pointer' }}
                              title="点击调整计分规则"
                              onClick={() =>
                                setRuleModalTarget({
                                  title: `第 ${q.number} 题计分规则`,
                                  questionIds: [q.id],
                                  initialRule: effectiveRule,
                                  points: q.points,
                                  optionsCount: q.options,
                                  answer: draftAnswers[q.id] || q.answer || [],
                                  questionType: q.type === 'multiple' ? 'multiple' : 'single',
                                })
                              }
                            >
                              {tag.label}
                            </Tag>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              {summary}
                            </Typography.Text>
                          </Space>
                        )
                      }
                      return (
                        <Space size={6} wrap>
                          {isSingleAnomalyRule(effectiveRule) && <Tag color={tag.color} style={{ marginInlineEnd: 0 }}>{tag.label}</Tag>}
                          <Typography.Text type="secondary">{summary}</Typography.Text>
                        </Space>
                      )
                    },
                  },
                ]
              : []),
            {
              title: '标准答案',
              width: 120,
              render: (_: unknown, q: Question) => {
                const saved = q.answer || []
                const pending = draftAnswers[q.id] || []
                const effectiveRule = draftRules[q.id] || q.rule
                if (saved.length > 0 && (!isDraft || JSON.stringify(saved) === JSON.stringify(pending))) {
                  return (
                    <Tag color={isSingleAnomalyRule(effectiveRule) ? 'orange' : 'green'} style={{ marginInlineEnd: 0 }}>
                      {formatObjectiveAnswer(saved, effectiveRule)}
                    </Tag>
                  )
                }
                if (pending.length > 0) {
                  return <Tag color="processing" style={{ marginInlineEnd: 0 }}>{formatObjectiveAnswer(pending, effectiveRule)}（未保存）</Tag>
                }
                return (
                  <Tag color={meta.deferred ? 'blue' : 'default'} style={{ marginInlineEnd: 0 }}>
                    {meta.deferred ? '暂不设置' : '待设置'}
                  </Tag>
                )
              },
            },
            ...(!compact
              ? [
                  {
                    title: '自动批阅状态',
                    width: 150,
                    render: (_: unknown, q: Question) =>
                      q.answer?.length ? (
                        <Typography.Text type="success">{isDraft ? '发布后自动批阅' : '已启用自动批阅'}</Typography.Text>
                      ) : (
                        <Typography.Text type="secondary">设答案后开始</Typography.Text>
                      ),
                  },
                ]
              : []),
          ]}
        />
      </Card>
      <ObjectiveRuleModal
        open={!!ruleModalTarget}
        title={ruleModalTarget?.title || '设置计分规则'}
        initialRule={ruleModalTarget?.initialRule}
        points={ruleModalTarget?.points ?? 2}
        optionsCount={ruleModalTarget?.optionsCount ?? 4}
        answer={ruleModalTarget?.answer ?? []}
        questionType={ruleModalTarget?.questionType ?? 'multiple'}
        confirmLoading={ruleSaving}
        onCancel={() => setRuleModalTarget(null)}
        onConfirm={saveDraftRules}
      />
    </Space>
  )
}
