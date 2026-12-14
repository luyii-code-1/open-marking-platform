import { useEffect, useMemo, useState } from 'react'
import { Alert, App, Empty, Input, Popconfirm, Space, Tag, Typography } from 'antd'
import { CheckCircleOutlined, ClearOutlined, ThunderboltOutlined, WarningOutlined } from '@ant-design/icons'
import { Button } from './Button'
import type { Question, SubjectSection, SubjectSectionKey, Template } from './api'
import { questionLabel } from './mergeQuestions'
import { compareQuestionNumbers, normalizeQuestionNumber, questionAllNumbers, questionNumberStr, type QuestionNumber } from './questionNumbers'
import {
  TECH_SECTIONS,
  analyzeSubjectSections,
  formatSectionNumbers,
  normalizeSubjectSections,
  parseSectionRangeInput,
} from './subjectSections'

const { Text } = Typography

function questionSectionNumbers(q: Question): QuestionNumber[] {
  return questionAllNumbers(q)
    .map(n => normalizeQuestionNumber(n) ?? n)
    .sort(compareQuestionNumbers)
}

export function SubjectSpecialSettings({
  template,
  readOnly = false,
  onChange,
}: {
  template: Template
  readOnly?: boolean
  onChange: (subject_sections: SubjectSection[] | undefined) => void
}) {
  const { message } = App.useApp()
  const questions = useMemo(
    () => [...(template.questions || [])].sort((a, b) => compareQuestionNumbers(a.number, b.number)),
    [template.questions],
  )
  const analysis = useMemo(() => analyzeSubjectSections(template), [template])
  const totalPoints = useMemo(
    () => Math.round(questions.reduce((sum, q) => sum + Math.round(Number(q.points || 0) * 100), 0)) / 100,
    [questions],
  )

  const [inputs, setInputs] = useState<Record<SubjectSectionKey, string>>({ it: '', gt: '' })

  useEffect(() => {
    setInputs({
      it: formatSectionNumbers(analysis.sections.it.numbers),
      gt: formatSectionNumbers(analysis.sections.gt.numbers),
    })
  }, [template.id, analysis.sections.it.numbers.join(','), analysis.sections.gt.numbers.join(',')])

  function commitSections(nextIt: QuestionNumber[], nextGt: QuestionNumber[]) {
    const next = normalizeSubjectSections([
      { key: 'it', label: '信息技术', question_numbers: nextIt },
      { key: 'gt', label: '通用技术', question_numbers: nextGt },
    ])
    onChange(next)
  }

  function applyRange(key: SubjectSectionKey) {
    if (readOnly) return
    const otherKey: SubjectSectionKey = key === 'it' ? 'gt' : 'it'
    const parsed = parseSectionRangeInput(inputs[key], questions)
    if (parsed.invalidTokens.length) {
      message.warning(`以下格式无法识别：${parsed.invalidTokens.join('、')}`)
      return
    }
    if (parsed.missingNumbers.length) {
      message.warning(`题卡中不存在以下题号：${parsed.missingNumbers.join('、')}`)
      return
    }
    const pickedKeys = new Set(parsed.numbers.map(n => questionNumberStr(n)))
    const otherFiltered = analysis.sections[otherKey].numbers.filter(
      n => !pickedKeys.has(questionNumberStr(n)),
    )
    if (key === 'it') commitSections(parsed.numbers, otherFiltered)
    else commitSections(otherFiltered, parsed.numbers)
    message.success(`已更新${key === 'it' ? '信息技术' : '通用技术'}题号`)
  }

  function toggleQuestion(key: SubjectSectionKey, q: Question) {
    if (readOnly) return
    const otherKey: SubjectSectionKey = key === 'it' ? 'gt' : 'it'
    const qNums = questionSectionNumbers(q)
    const qKeys = new Set(qNums.map(n => questionNumberStr(n)))
    const inSelf = qKeys.size > 0 && [...qKeys].every(k => analysis.sections[key].numberKeys.has(k))

    const nextSelf = inSelf
      ? analysis.sections[key].numbers.filter(n => !qKeys.has(questionNumberStr(n)))
      : [...analysis.sections[key].numbers, ...qNums]
    const nextOther = inSelf
      ? analysis.sections[otherKey].numbers
      : analysis.sections[otherKey].numbers.filter(n => !qKeys.has(questionNumberStr(n)))

    if (key === 'it') commitSections(nextSelf, nextOther)
    else commitSections(nextOther, nextSelf)
  }

  function assignRemaining(key: SubjectSectionKey) {
    if (readOnly || !analysis.unassignedQuestions.length) return
    const remNums = analysis.unassignedQuestions.flatMap(questionSectionNumbers)
    const remKeys = new Set(remNums.map(n => questionNumberStr(n)))
    const otherKey: SubjectSectionKey = key === 'it' ? 'gt' : 'it'
    const nextSelf = [...analysis.sections[key].numbers, ...remNums]
    const nextOther = analysis.sections[otherKey].numbers.filter(n => !remKeys.has(questionNumberStr(n)))
    if (key === 'it') commitSections(nextSelf, nextOther)
    else commitSections(nextOther, nextSelf)
  }

  const objectiveQuestions = useMemo(() => questions.filter(q => q.type !== 'subjective'), [questions])
  const subjectiveQuestions = useMemo(() => questions.filter(q => q.type === 'subjective'), [questions])

  if (!questions.length) {
    return (
      <div className="editor-section">
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="请先在「选择题」和「主观题」中添加题目，再分配信息技术与通用技术题号。" />
      </div>
    )
  }

  return (
    <div className="editor-section">
      <div className="tech-special-summary">
        <div className="tech-special-summary-head">
          <Text strong>技术分科设定</Text>
          <Text type="secondary" style={{ fontSize: 12 }}>
            全卷 {questions.length} 题 · {totalPoints} 分
          </Text>
        </div>
        <div className="tech-special-pills">
          <Tag color="blue" style={{ marginInlineEnd: 0 }}>
            信息技术 {analysis.sections.it.questionCount} 题 · {analysis.sections.it.points} 分
          </Tag>
          <Tag color="cyan" style={{ marginInlineEnd: 0 }}>
            通用技术 {analysis.sections.gt.questionCount} 题 · {analysis.sections.gt.points} 分
          </Tag>
          {analysis.configured && analysis.unassignedQuestions.length > 0 && (
            <Tag color="orange" style={{ marginInlineEnd: 0 }}>
              未归类 {analysis.unassignedQuestions.length} 题
            </Tag>
          )}
        </div>
      </div>

      {!analysis.configured ? (
        <Alert
          type="info"
          showIcon
          message="尚未启用分科设定（可选）"
          description="考试仍作为「技术」1 门课发布和赋分。若需要按信息技术、通用技术分别查看成绩与批阅，请为两科分配题号；一旦启用须覆盖全卷全部题目才能发布。"
        />
      ) : analysis.valid ? (
        <Alert
          type="success"
          showIcon
          icon={<CheckCircleOutlined />}
          message="已覆盖全卷全部题目，满足发布前分科校验"
        />
      ) : (
        <Alert
          type="warning"
          showIcon
          icon={<WarningOutlined />}
          message="发布前需完善分科设定"
          description={
            <ul className="tech-issues-list">
              {analysis.issues.map((issue, idx) => (
                <li key={idx}>{issue}</li>
              ))}
            </ul>
          }
        />
      )}

      {TECH_SECTIONS.map(({ key, label }) => {
        const sec = analysis.sections[key]
        const otherKey: SubjectSectionKey = key === 'it' ? 'gt' : 'it'
        return (
          <div key={key} className={`tech-section-card is-${key}`}>
            <div className="tech-section-head">
              <Space size={6}>
                <Text strong>{label}</Text>
                <Tag color={key === 'it' ? 'blue' : 'cyan'} style={{ marginInlineEnd: 0 }}>
                  {sec.questionCount} 题 · {sec.points} 分
                </Tag>
              </Space>
              {!readOnly && analysis.unassignedQuestions.length > 0 && (
                <Button
                  size="small"
                  type="link"
                  icon={<ThunderboltOutlined />}
                  style={{ paddingInline: 2 }}
                  onClick={() => assignRemaining(key)}
                >
                  其余归入{label.slice(0, 2)}
                </Button>
              )}
            </div>

            <Space.Compact size="small" style={{ width: '100%' }}>
              <Input
                disabled={readOnly}
                aria-label={`${label}题号区间`}
                placeholder={key === 'it' ? '输入题号或区间，如：1-12, 26-27' : '输入题号或区间，如：13-25, 28.1-28.4'}
                value={inputs[key]}
                onChange={e => setInputs(prev => ({ ...prev, [key]: e.target.value }))}
                onPressEnter={() => applyRange(key)}
              />
              <Button disabled={readOnly} onClick={() => applyRange(key)}>
                应用
              </Button>
            </Space.Compact>

            <div className="tech-q-groups">
              {objectiveQuestions.length > 0 && (
                <div className="tech-q-group">
                  <span className="tech-q-group-label">客观题</span>
                  <div className="tech-q-chips">
                    {objectiveQuestions.map(q => {
                      const qKeys = questionSectionNumbers(q).map(n => questionNumberStr(n))
                      const inSelf = qKeys.length > 0 && qKeys.every(k => sec.numberKeys.has(k))
                      const inOther = qKeys.length > 0 && qKeys.some(k => analysis.sections[otherKey].numberKeys.has(k))
                      return (
                        <button
                          key={q.id}
                          type="button"
                          disabled={readOnly}
                          title={`第 ${questionLabel(q)} 题（${q.points} 分）${inOther ? ' · 当前在另一分科，点击调入' : ''}`}
                          className={`tech-q-chip${inSelf ? ` is-selected is-${key}` : inOther ? ' is-other' : ''}`}
                          onClick={() => toggleQuestion(key, q)}
                        >
                          <span>{questionLabel(q)}</span>
                          <small>{q.points}分</small>
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}

              {subjectiveQuestions.length > 0 && (
                <div className="tech-q-group">
                  <span className="tech-q-group-label">主观题</span>
                  <div className="tech-q-chips">
                    {subjectiveQuestions.map(q => {
                      const qKeys = questionSectionNumbers(q).map(n => questionNumberStr(n))
                      const inSelf = qKeys.length > 0 && qKeys.every(k => sec.numberKeys.has(k))
                      const inOther = qKeys.length > 0 && qKeys.some(k => analysis.sections[otherKey].numberKeys.has(k))
                      return (
                        <button
                          key={q.id}
                          type="button"
                          disabled={readOnly}
                          title={`第 ${questionLabel(q)} 题（${q.points} 分）${inOther ? ' · 当前在另一分科，点击调入' : ''}`}
                          className={`tech-q-chip${inSelf ? ` is-selected is-${key}` : inOther ? ' is-other' : ''}`}
                          onClick={() => toggleQuestion(key, q)}
                        >
                          <span>{questionLabel(q)}</span>
                          <small>{q.points}分</small>
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>
        )
      })}

      {!readOnly && analysis.configured && (
        <div className="tech-special-footer">
          <Popconfirm
            title="清空技术分科设定？"
            description="清空后不再区分信息技术与通用技术题号。"
            okText="清空"
            cancelText="取消"
            onConfirm={() => {
              onChange(undefined)
              message.success('已清空分科设定')
            }}
          >
            <Button size="small" icon={<ClearOutlined />} danger>
              清空分科设定
            </Button>
          </Popconfirm>
        </div>
      )}
    </div>
  )
}
