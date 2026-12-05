import { useMemo, useState } from 'react'
import { Card, Drawer, Empty, Input, Space, Tag, Typography } from 'antd'
import { BarChartOutlined, BookOutlined, HistoryOutlined, ReadOutlined } from '@ant-design/icons'
import { Button } from './Button'
import { Table } from './DataTable'
import { ClassTags, GradeTag } from './SchoolTags'
import { classResultsPath, lessonPath } from './examNavigation'

export type TeacherExamCard = {
  id: string
  name: string
  subject: string
  published: boolean
  conversion_enabled: boolean
}

export type TeacherClassExam = {
  project_id: string
  project_name: string
  card_count: number
  cards: TeacherExamCard[]
}

export type TeacherClassItem = {
  id: string
  name: string
  grade_id: string
  grade: string
  tags: string[]
  homeroom: boolean
  subjects: string[]
  student_count: number
  exam_count: number
  latest_exam: TeacherClassExam | null
  exams: TeacherClassExam[]
}

export type TeacherRecentExam = {
  project_id: string
  project_name: string
  classes: { id: string; name: string; grade: string }[]
  subjects: string[]
  card_count: number
}

export type TeacherWorkspaceData = {
  summary: {
    class_count: number
    homeroom_count: number
    student_count: number
    exam_count: number
    assigned_groups: number
    pending_tasks: number
  }
  subjects: string[]
  classes: TeacherClassItem[]
  recent_exams: TeacherRecentExam[]
}

function toPageTarget(hash: string) {
  return hash.replace(/^#\//, '')
}

function classTitle(cls: { grade?: string; name: string }) {
  return [cls.grade, cls.name].filter(Boolean).join(' · ')
}

export function TeacherWorkspacePanel({
  data,
  loading,
  onReload,
  onNavigate,
}: {
  data: TeacherWorkspaceData
  loading: boolean
  onReload: () => void
  onNavigate: (target: string) => void
}) {
  const [activeClassId, setActiveClassId] = useState<string | null>(null)
  const [examQuery, setExamQuery] = useState('')

  const activeClass = useMemo(
    () => data.classes.find(item => item.id === activeClassId) || null,
    [data.classes, activeClassId],
  )

  const filteredExams = useMemo(() => {
    if (!activeClass) return []
    const q = examQuery.trim().toLocaleLowerCase()
    if (!q) return activeClass.exams
    return activeClass.exams.filter(
      exam =>
        exam.project_name.toLocaleLowerCase().includes(q) ||
        exam.cards.some(card => card.subject.toLocaleLowerCase().includes(q) || card.name.toLocaleLowerCase().includes(q)),
    )
  }, [activeClass, examQuery])

  const openClassHistory = (cls: TeacherClassItem) => {
    setExamQuery('')
    setActiveClassId(cls.id)
  }

  const openClassResult = (projectId: string, classId: string, cardId?: string) => {
    onNavigate(toPageTarget(classResultsPath({ project: projectId, cls: classId, card: cardId })))
  }

  const openClassLesson = (projectId: string, classId: string, cardId?: string) => {
    onNavigate(toPageTarget(lessonPath({ project: projectId, cls: classId, card: cardId })))
  }

  return (
    <>
      <Card
        title={
          <Space size={8} wrap>
            <span>我的任教班级</span>
            {data.classes.length > 0 && (
              <Typography.Text type="secondary" style={{ fontSize: 13, fontWeight: 400 }}>
                点击班级查看历史考试记录与成绩
              </Typography.Text>
            )}
          </Space>
        }
        extra={
          <Space size={8}>
            <Button size="small" onClick={() => onNavigate('results')}>
              成绩总览
            </Button>
            <Button size="small" onClick={onReload} loading={loading}>
              刷新
            </Button>
          </Space>
        }
      >
        {data.classes.length > 0 ? (
          <div className="teacher-class-grid">
            {data.classes.map(cls => {
              const latest = cls.latest_exam
              const latestPublishedCard = latest?.cards.find(c => c.published) || latest?.cards[0]
              return (
                <div
                  key={cls.id}
                  className="teacher-class-card"
                  role="button"
                  tabIndex={0}
                  onClick={() => openClassHistory(cls)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      openClassHistory(cls)
                    }
                  }}
                >
                  <div className="teacher-class-card-head">
                    <Space size={6} wrap>
                      {cls.grade && <GradeTag name={cls.grade} />}
                      <strong className="teacher-class-card-name">{cls.name}</strong>
                    </Space>
                    <Space size={4} wrap>
                      {cls.homeroom && (
                        <Tag color="gold" style={{ marginInlineEnd: 0 }}>
                          班主任
                        </Tag>
                      )}
                      {cls.tags.length > 0 && <ClassTags tags={cls.tags} empty={null} />}
                    </Space>
                  </div>

                  <div className="teacher-class-card-meta">
                    <span>{cls.student_count} 名学生</span>
                    <span>·</span>
                    <span>{cls.exam_count} 场历史考试</span>
                  </div>

                  {cls.subjects.length > 0 && (
                    <div className="teacher-class-card-subjects">
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        任教科目：
                      </Typography.Text>
                      <ClassTags tags={cls.subjects} empty={null} />
                    </div>
                  )}

                  <div className="teacher-class-card-latest">
                    {latest ? (
                      <Typography.Text type="secondary" ellipsis title={latest.project_name} style={{ fontSize: 12 }}>
                        最近考试：{latest.project_name}
                      </Typography.Text>
                    ) : (
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        暂无已发布的历史考试成绩
                      </Typography.Text>
                    )}
                  </div>

                  <div className="teacher-class-card-actions" onClick={e => e.stopPropagation()}>
                    <Button size="small" icon={<HistoryOutlined />} onClick={() => openClassHistory(cls)}>
                      历史考试（{cls.exam_count}）
                    </Button>
                    {latest && (
                      <Button
                        size="small"
                        type="primary"
                        ghost
                        icon={<BarChartOutlined />}
                        onClick={() => openClassResult(latest.project_id, cls.id)}
                      >
                        最近成绩
                      </Button>
                    )}
                    {latest && latestPublishedCard && (
                      <Button
                        size="small"
                        icon={<ReadOutlined />}
                        onClick={() => openClassLesson(latest.project_id, cls.id, latestPublishedCard.id)}
                      >
                        讲评
                      </Button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          <Empty description={loading ? '正在加载任教班级…' : '当前账号暂未绑定任教班级，请联系管理员在「人员与班级」中配置任教关系'} />
        )}
      </Card>

      {data.recent_exams.length > 0 && (
        <Card
          title="任教班级历史考试记录"
          extra={
            <Button size="small" onClick={() => onNavigate('results')}>
              查看全部与多次对比
            </Button>
          }
        >
          <Table<TeacherRecentExam>
            rowKey="project_id"
            columnChooser={false}
            pagination={data.recent_exams.length > 8 ? { pageSize: 8, showSizeChanger: false } : false}
            dataSource={data.recent_exams}
            columns={[
              {
                title: '考试项目',
                dataIndex: 'project_name',
                render: (name: string, row) => (
                  <Space size={6}>
                    <BookOutlined />
                    <strong>{name}</strong>
                  </Space>
                ),
              },
              {
                title: '任教班级（点击直达成绩总表）',
                render: (_, row) => (
                  <Space size={[6, 6]} wrap>
                    {row.classes.map(cls => (
                      <Tag
                        key={cls.id}
                        color="blue"
                        style={{ cursor: 'pointer', marginInlineEnd: 0 }}
                        onClick={() => openClassResult(row.project_id, cls.id)}
                      >
                        {classTitle(cls)}
                      </Tag>
                    ))}
                  </Space>
                ),
              },
              {
                title: '可查科目',
                render: (_, row) => <ClassTags tags={row.subjects} />,
              },
              {
                title: '操作',
                width: 160,
                render: (_, row) => {
                  const firstClass = row.classes[0]
                  return (
                    <Space size={8}>
                      <Button
                        size="small"
                        type="link"
                        style={{ paddingInline: 0 }}
                        onClick={() =>
                          firstClass
                            ? openClassResult(row.project_id, firstClass.id)
                            : onNavigate(toPageTarget(classResultsPath({ project: row.project_id })))
                        }
                      >
                        班级成绩
                      </Button>
                      {firstClass && (
                        <Button
                          size="small"
                          type="link"
                          style={{ paddingInline: 0 }}
                          onClick={() => openClassLesson(row.project_id, firstClass.id)}
                        >
                          讲评试卷
                        </Button>
                      )}
                    </Space>
                  )
                },
              },
            ]}
          />
        </Card>
      )}

      <Drawer
        title={activeClass ? `${classTitle(activeClass)} · 历史考试记录` : '班级历史考试记录'}
        width={680}
        open={!!activeClass}
        onClose={() => setActiveClassId(null)}
        extra={
          <Button size="small" onClick={() => onNavigate('results')}>
            成绩总览 / 多次对比
          </Button>
        }
      >
        {activeClass && (
          <Space direction="vertical" size={16} style={{ width: '100%' }}>
            <Card size="small">
              <Space direction="vertical" size={8} style={{ width: '100%' }}>
                <Space size={8} wrap>
                  {activeClass.grade && <GradeTag name={activeClass.grade} />}
                  <strong>{activeClass.name}</strong>
                  {activeClass.homeroom && (
                    <Tag color="gold" style={{ marginInlineEnd: 0 }}>
                      班主任（可查看全科成绩）
                    </Tag>
                  )}
                  <Typography.Text type="secondary">
                    {activeClass.student_count} 名学生 · {activeClass.exam_count} 场历史考试
                  </Typography.Text>
                </Space>
                {activeClass.subjects.length > 0 && (
                  <Space size={6} wrap>
                    <Typography.Text type="secondary">任教科目：</Typography.Text>
                    <ClassTags tags={activeClass.subjects} empty={null} />
                  </Space>
                )}
                {activeClass.tags.length > 0 && (
                  <Space size={6} wrap>
                    <Typography.Text type="secondary">班级标签：</Typography.Text>
                    <ClassTags tags={activeClass.tags} empty={null} />
                  </Space>
                )}
              </Space>
            </Card>

            {activeClass.exams.length > 0 ? (
              <>
                <Input.Search
                  allowClear
                  placeholder="按考试名称或科目筛选历史记录"
                  value={examQuery}
                  onChange={e => setExamQuery(e.target.value)}
                />
                {filteredExams.length > 0 ? (
                  <Space direction="vertical" size={12} style={{ width: '100%' }}>
                    {filteredExams.map(exam => {
                      const firstPublished = exam.cards.find(c => c.published) || exam.cards[0]
                      return (
                        <Card
                          key={exam.project_id}
                          size="small"
                          title={exam.project_name}
                          extra={
                            <Space size={8}>
                              <Button
                                size="small"
                                type="primary"
                                ghost
                                icon={<BarChartOutlined />}
                                onClick={() => {
                                  setActiveClassId(null)
                                  openClassResult(exam.project_id, activeClass.id)
                                }}
                              >
                                班级总表
                              </Button>
                              {firstPublished && (
                                <Button
                                  size="small"
                                  icon={<ReadOutlined />}
                                  onClick={() => {
                                    setActiveClassId(null)
                                    openClassLesson(exam.project_id, activeClass.id, firstPublished.id)
                                  }}
                                >
                                  讲评试卷
                                </Button>
                              )}
                            </Space>
                          }
                        >
                          <Space size={[6, 6]} wrap>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              单科明细：
                            </Typography.Text>
                            {exam.cards.map(card => (
                              <Tag
                                key={card.id}
                                color="geekblue"
                                style={{ cursor: 'pointer', marginInlineEnd: 0 }}
                                onClick={() => {
                                  setActiveClassId(null)
                                  openClassResult(exam.project_id, activeClass.id, card.id)
                                }}
                              >
                                {card.subject}
                                {card.conversion_enabled ? '（赋分）' : ''}
                              </Tag>
                            ))}
                          </Space>
                        </Card>
                      )
                    })}
                  </Space>
                ) : (
                  <Empty description="没有匹配的历史考试记录" />
                )}
              </>
            ) : (
              <Empty description="该班级暂无已发布的历史考试成绩" />
            )}
          </Space>
        )}
      </Drawer>
    </>
  )
}
