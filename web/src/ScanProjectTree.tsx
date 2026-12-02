import { useEffect, useMemo, useState } from 'react'
import {
  BookOutlined, CheckCircleOutlined, DownOutlined, FileOutlined, HistoryOutlined, InfoCircleOutlined,
  ReadOutlined, ReloadOutlined, ScanOutlined, SearchOutlined, UpOutlined,
} from '@ant-design/icons'
import { Card, Collapse, Empty, Flex, Input, Space, Tag, Typography } from 'antd'
import type { Row } from './api'
import { Button } from './Button'
import { cardName, groupInGrade, subjectGrades } from './examNavigation'
import { scannerGroupGrades, scannerStatisticalUnits } from './scannerWorkflow'

type TreeProps = {
  project: Row
  subjects: Row[]
  groups: Row[]
  localRecovery: Row[]
  online: boolean
  locked: boolean
  storageKey?: string
  onRefresh: () => void
  onOpen: (group: Row) => void
}

type Expansion = { subjects: string[]; closedGrades: string[] }
const gradeKey = (subject: Row, grade: Row) => subject.id + ':' + grade.id

function initialExpansion(key: string, subjects: Row[]): Expansion {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) || 'null')
    const valid = (keys: unknown): keys is string[] => Array.isArray(keys) && keys.every(value => typeof value === 'string')
    if (saved && valid(saved.subjects) && valid(saved.closedGrades)) return saved
  } catch {}
  return { subjects: subjects.slice(0, 4).map(subject => subject.id), closedGrades: [] }
}

export function ScanProjectTree({ project, subjects, groups, localRecovery, storageKey, online, locked, onOpen, onRefresh }: TreeProps) {
  const key = 'omp-scanner-tree:' + (storageKey || project.id)
  const [expansion, setExpansion] = useState(() => initialExpansion(key, subjects))
  const [keyword, setKeyword] = useState('')
  // Searching reveals matches while keeping the operator's normal expansion state.
  const [searchExpansion, setSearchExpansion] = useState<Expansion | null>(null)
  useEffect(() => {
    try { sessionStorage.setItem(key, JSON.stringify(expansion)) } catch {}
  }, [expansion, key])

  const query = keyword.trim().toLocaleLowerCase()
  const tree = useMemo(() => {
    const matches = (name: string) => name.toLocaleLowerCase().includes(query)
    const namedGrades = groups.flatMap(group => group.grades || [])
    return subjects.map(subject => {
      const subjectMatch = matches(subject.name)
      const cards = groups.filter(group => group.subject_id === subject.id)
      const units = scannerStatisticalUnits(cards, project.category === 'statistics')
      const unitIds = new Set(units.map(group => group.id))
      const unitCards = units.filter(group => subjectMatch || matches(cardName(group, subject))
        || scannerGroupGrades(group).some(grade => matches(grade.name)))
      const ordinaryCards = cards.filter(group => !unitIds.has(group.id))
      const grades = subjectGrades(subject, ordinaryCards, namedGrades).filter(grade => grade.count)
      const visibleGrades = grades.map(grade => {
        const siblings = ordinaryCards.filter(group => groupInGrade(group, grade.id))
        return {
          grade,
          cards: subjectMatch || matches(grade.name) ? siblings : siblings.filter(group => matches(cardName(group, subject))),
        }
      }).filter(row => row.cards.length)
      return { subject, grades: visibleGrades, unitCards, gradeCount: grades.length, cardCount: ordinaryCards.length + units.length, subjectMatch }
    }).filter(row => row.subjectMatch || row.grades.length || row.unitCards.length)
  }, [query, subjects, groups, project.category])
  const recovery = localRecovery.filter(record => record.project_id === project.id)
  const pendingSubjects = new Set(recovery.map(record => record.subject_id))
  const pendingGroups = new Set(recovery.map(record => record.group_id))
  const visibleSubjectIds = tree.map(row => row.subject.id)
  const current = query ? searchExpansion || { subjects: visibleSubjectIds, closedGrades: [] } : expansion
  const change = query ? setSearchExpansion : setExpansion
  const fullyExpanded = visibleSubjectIds.length > 0 && tree.every(({ subject, grades }) =>
    current.subjects.includes(subject.id) && grades.every(({ grade }) => !current.closedGrades.includes(gradeKey(subject, grade))),
  )

  function cardRow(group: Row, subject: Row, unit = false) {
    const pending = pendingGroups.has(group.id)
    const disabled = locked || (group.frozen && !pendingGroups.has(group.id))
    const open = () => onOpen(group)
    return (
      <div key={group.id} className={disabled ? 'scan-tree-row' : 'scan-tree-row navigable-row'} onClick={disabled ? undefined : open}>
        <Space wrap size={[6, 4]}>
          <FileOutlined />
          <Typography.Text strong>{cardName(group, subject)}</Typography.Text>
          {unit && scannerGroupGrades(group).map(grade => <Tag color="blue" key={grade.id}>{grade.name}</Tag>)}
          <Tag>{group.template.paper} · {group.template.sides === 2 ? '双面' : '单面'}</Tag>
          {group.frozen ? <Tag icon={<InfoCircleOutlined />}>{group.statistics_mode ? '收集已结束' : '成绩已发布'}</Tag>
            : <Tag color="green" icon={<CheckCircleOutlined />}>可扫描</Tag>}
          {pending && <Tag color="orange" icon={<HistoryOutlined />}>有待传记录</Tag>}
        </Space>
        <Button size="small" type="link" icon={<ScanOutlined />} disabled={disabled}
          onClick={e => { e.stopPropagation(); open() }}>进入扫描</Button>
      </div>
    )
  }

  return (
    <section className="scan-directory">
      <Flex vertical gap={12}>
        <div className="scan-directory-toolbar">
          <Typography.Title level={3} style={{ margin: 0 }}>{project.name}</Typography.Title>
          <Space wrap>
            <Input allowClear prefix={<SearchOutlined />} placeholder="搜索科目、年级或题卡" aria-label="搜索科目、年级或题卡"
              value={keyword} onChange={e => { setKeyword(e.target.value); setSearchExpansion(null) }} style={{ width: 240 }} />
            <Button icon={fullyExpanded ? <UpOutlined /> : <DownOutlined />} disabled={!tree.length}
              onClick={() => change({ subjects: fullyExpanded ? [] : visibleSubjectIds, closedGrades: [] })}>
              {fullyExpanded ? '全部收起' : '全部展开'}
            </Button>
            <Button icon={<ReloadOutlined />} disabled={locked || !online} onClick={onRefresh}>刷新项目配置</Button>
          </Space>
        </div>
        {tree.length ? (
          <Collapse className="scan-tree-subjects" activeKey={current.subjects}
            onChange={keys => change({ ...current, subjects: Array.isArray(keys) ? keys : [keys] })}
            items={tree.map(({ subject, grades, unitCards, gradeCount, cardCount }) => ({
              key: subject.id,
              label: (
                <Space wrap size={8}>
                  <BookOutlined /><Typography.Text strong>{subject.name}</Typography.Text>
                  <Typography.Text type="secondary">{gradeCount ? `${gradeCount} 个年级 · ` : ''}{cardCount} 份题卡</Typography.Text>
                  {pendingSubjects.has(subject.id) && <Tag icon={<HistoryOutlined />} color="orange">本机有待传记录</Tag>}
                </Space>
              ),
              children: grades.length || unitCards.length ? <>
                {unitCards.map(group => cardRow(group, subject, true))}
                {!!grades.length && <Collapse size="small" className="scan-tree-grades"
                  activeKey={grades.filter(({ grade }) => !current.closedGrades.includes(gradeKey(subject, grade))).map(({ grade }) => grade.id)}
                  onChange={keys => {
                    const open = new Set(Array.isArray(keys) ? keys : [keys])
                    const otherGrades = current.closedGrades.filter(id => !grades.some(({ grade }) => gradeKey(subject, grade) === id))
                    const nowClosed = grades.filter(({ grade }) => !open.has(grade.id)).map(({ grade }) => gradeKey(subject, grade))
                    change({ ...current, closedGrades: [...otherGrades, ...nowClosed] })
                  }}
                  items={grades.map(({ grade, cards }) => ({
                    key: grade.id,
                    label: <Space><ReadOutlined /><Typography.Text strong>{grade.name}</Typography.Text><Typography.Text type="secondary">{grade.count} 份题卡</Typography.Text></Space>,
                    children: cards.map(group => cardRow(group, subject)),
                  }))} />
                }
              </> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该科目暂无可扫描的题卡" />,
            }))} />
        ) : (
          <Card><Empty description={query ? '没有匹配的科目、年级或题卡' : '当前项目暂无扫描科目'} /></Card>
        )}
      </Flex>
    </section>
  )
}
