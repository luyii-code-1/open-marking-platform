import { useEffect, useState } from 'react'
import { Card, Drawer, Empty, Input, Segmented, Space, Spin, Tag, Typography } from 'antd'
import { BarChartOutlined, BookOutlined, HistoryOutlined, ReadOutlined, TeamOutlined } from '@ant-design/icons'
import { Button } from './Button'
import { ErrorNotice } from './ErrorNotice'
import { ListActionButton, ListActionGroup } from './ListActions'
import { Table } from './DataTable'
import { ExamName } from './ExamName'
import { ClassTags, GradeTag } from './SchoolTags'
import { classResultsPath, lessonPath } from './examNavigation'
import { classTitle, studentCountLabel, useClassStudents, useTeacherClassDetails, type ClassStudent, type ClassTab } from './teacherClassDetails'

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
  class_type: 'teaching' | 'administrative'
  grade_id: string
  grade: string
  tags: string[]
  schools?: string[]
  homeroom: boolean
  all_subjects?: boolean
  subjects: string[]
  subject_labels?: string[]
  authorization_titles?: string[]
  student_count: number
  exam_count: number
  latest_exam: TeacherClassExam | null
  exams: TeacherClassExam[]
}

export type TeacherPermissionTag = {
  id: string
  name: string
  titles?: string[]
  color: string
  builtin: boolean
  include_unpublished: boolean
  summary: string
  class_count: number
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
    scoped_class_count?: number
    scoped_student_count?: number
    homeroom_count: number
    student_count: number
    exam_count: number
    published_exam_count?: number
    assigned_groups: number
    pending_tasks: number
  }
  subjects: string[]
  school_tags?: string[]
  permission_tags?: TeacherPermissionTag[]
  classes: TeacherClassItem[]
  scoped_classes?: TeacherClassItem[]
  recent_exams: TeacherRecentExam[]
}

function toPageTarget(hash: string) {
  return hash.replace(/^#\//, '')
}

function ClassStudents({ cls }: { cls: TeacherClassItem }) {
  const { students, query, setQuery, emptyText, total, pending, loading, error, reload } = useClassStudents(cls)
  if (error) return <ErrorNotice error={error} retry={reload} />
  if (pending) return <Spin aria-label="正在加载学生名单" />
  if (!total) return <Empty description={emptyText} />
  return (
    <Table<ClassStudent>
      rowKey="id"
      columnChooser={false}
      exportable={false}
      query=""
      toolbar={
        <Input.Search
          allowClear
          aria-label="搜索姓名或考号"
          placeholder="搜索姓名或考号"
          value={query}
          onChange={e => setQuery(e.target.value)}
        />
      }
      loading={loading}
      dataSource={students}
      pagination={false}
      scroll={{ y: 'min(50dvh, 540px)' }}
      locale={{ emptyText }}
      columns={[
        { title: '姓名', dataIndex: 'name' },
        { title: '考号', dataIndex: 'candidate_number' },
        { title: '行政班', dataIndex: 'class_name' },
      ]}
    />
  )
}

function AuthorizationTitles({ titles, color = 'cyan' }: { titles?: string[]; color?: string }) {
  if (!titles?.length) return null
  return (
    <div className="teacher-class-card-subjects">
      {titles.map(title => (
        <Tag key={title} color={color} style={{ marginInlineEnd: 0, whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
          {title}
        </Tag>
      ))}
    </div>
  )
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
  const { activeClass, openClass, closeClass, tab, setTab, examQuery, setExamQuery, filteredExams } = useTeacherClassDetails(data)
  const [scopeTab, setScopeTab] = useState<'taught' | 'scoped'>('taught')

  const scopedClasses = data.scoped_classes || []
  const scopedCount = data.summary.scoped_student_count
  const permissionTags = data.permission_tags || []
  const schoolTags = data.school_tags || []

  useEffect(() => {
    if (data.classes.length === 0 && scopedClasses.length > 0) {
      setScopeTab('scoped')
    } else if (scopeTab === 'scoped' && scopedClasses.length === 0) {
      setScopeTab('taught')
    }
  }, [data.classes.length, scopedClasses.length, scopeTab])

  const displayedClasses = scopeTab === 'scoped' ? scopedClasses : data.classes

  const openClassResult = (projectId: string, classId: string, cardId?: string) => {
    onNavigate(toPageTarget(classResultsPath({ project: projectId, cls: classId, card: cardId })))
  }

  const openClassLesson = (projectId: string, classId: string, cardId?: string) => {
    onNavigate(toPageTarget(lessonPath({ project: projectId, cls: classId, card: cardId })))
  }

  return (
    <>
      {(schoolTags.length > 0 || permissionTags.length > 0) && (
        <Card size="small" style={{ marginBottom: 12 }}>
          <Space direction="vertical" size={6} style={{ width: '100%' }}>
            {schoolTags.length > 0 && (
              <Space size={[6, 6]} wrap>
                <Typography.Text type="secondary">所属学校：</Typography.Text>
                {schoolTags.map(s => (
                  <Tag key={s} color="geekblue" style={{ marginInlineEnd: 0 }}>
                    {s}
                  </Tag>
                ))}
              </Space>
            )}
            {permissionTags.map(pt => (
              <Space key={pt.id} size={[8, 6]} wrap>
                <Typography.Text type="secondary">授权职位</Typography.Text>
                <AuthorizationTitles titles={pt.titles?.length ? pt.titles : [pt.name]} color={pt.color} />
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>{pt.summary}</Typography.Text>
              </Space>
            ))}
          </Space>
        </Card>
      )}
      <Card
        title={
          <Space size={8} wrap>
            <span>{scopeTab === 'scoped' ? '权限范围班级' : '我的任教班级'}</span>
            {scopedClasses.length > 0 && (
              <Segmented
                size="small"
                value={scopeTab}
                onChange={v => setScopeTab(v as 'taught' | 'scoped')}
                options={[
                  { value: 'taught', label: `本人任教（${data.classes.length}）` },
                  { value: 'scoped', label: scopedCount == null
                    ? `权限范围（${scopedClasses.length}）`
                    : `权限范围（${scopedClasses.length} 班 · ${scopedCount} 人）` },
                ]}
              />
            )}
            {displayedClasses.length > 0 && (
              <Typography.Text type="secondary" style={{ fontSize: 13, fontWeight: 400 }}>
                点击班级查看学生名单与历史考试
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
        {displayedClasses.length > 0 ? (
          <div className="teacher-class-grid">
            {displayedClasses.map(cls => {
              const latest = cls.latest_exam
              const latestPublishedCard = latest?.cards.find(c => c.published) || latest?.cards[0]
              return (
                <div
                  key={cls.id}
                  className="teacher-class-card"
                  role="group"
                  aria-label={classTitle(cls)}
                  onClick={() => openClass(cls)}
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
                      {cls.all_subjects && !cls.homeroom && (
                        <Tag color="volcano" style={{ marginInlineEnd: 0 }}>
                          全科可查
                        </Tag>
                      )}
                      {cls.tags.length > 0 && <ClassTags tags={cls.tags} empty={null} />}
                    </Space>
                  </div>

                  <div className="teacher-class-card-meta">
                    <span>{studentCountLabel(cls, scopeTab === 'scoped')}</span>
                    <span>·</span>
                    <span>{cls.exam_count} 场历史考试</span>
                  </div>

                  <AuthorizationTitles titles={cls.authorization_titles} />
                  {cls.subjects.length > 0 && (
                    <div className="teacher-class-card-subjects">
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {scopeTab === 'scoped' ? '可查科目：' : '任教科目：'}
                      </Typography.Text>
                      <ClassTags tags={cls.subject_labels ?? cls.subjects} empty={null} />
                    </div>
                  )}

                  <div className="teacher-class-card-latest">
                    {latest ? (
                      <Typography.Text type="secondary" ellipsis title={latest.project_name} style={{ fontSize: 12 }}>
                        最近考试：{latest.project_name}
                      </Typography.Text>
                    ) : (
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        暂无可查看的历史考试成绩
                      </Typography.Text>
                    )}
                  </div>

                  <div className="teacher-class-card-actions" onClick={e => e.stopPropagation()}>
                    <Button size="small" icon={<TeamOutlined />} onClick={() => openClass(cls, 'students')}>
                      学生名单
                    </Button>
                    <Button size="small" icon={<HistoryOutlined />} onClick={() => openClass(cls, 'exams')}>
                      历史考试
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
          <Empty description={loading ? '正在加载班级…' : permissionTags.length ? '当前授权范围内暂无符合选课条件的班级' : '当前账号暂未绑定任教班级或成绩权限范围，请联系管理员在「人员与班级」中配置'} />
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
                    <strong><ExamName name={name} id={row.project_id} /></strong>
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
                width: 168,
                className: 'row-actions',
                render: (_, row) => {
                  const firstClass = row.classes[0]
                  return (
                    <ListActionGroup>
                      <ListActionButton
                        onClick={() =>
                          firstClass
                            ? openClassResult(row.project_id, firstClass.id)
                            : onNavigate(toPageTarget(classResultsPath({ project: row.project_id })))
                        }
                      >
                        班级成绩
                      </ListActionButton>
                      {firstClass && (
                        <ListActionButton onClick={() => openClassLesson(row.project_id, firstClass.id)}>
                          讲评试卷
                        </ListActionButton>
                      )}
                    </ListActionGroup>
                  )
                },
              },
            ]}
          />
        </Card>
      )}

      <Drawer
        title={activeClass ? classTitle(activeClass) : '班级详情'}
        width={680}
        open={!!activeClass}
        onClose={closeClass}
        extra={
          <Button size="small" onClick={() => onNavigate('results')}>
            成绩总览 / 多次对比
          </Button>
        }
      >
        {activeClass && (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Card size="small">
              <Space direction="vertical" size={8} style={{ width: '100%' }}>
                <Space size={8} wrap>
                  {activeClass.homeroom && (
                    <Tag color="gold" style={{ marginInlineEnd: 0 }}>
                      班主任（可查看全科成绩）
                    </Tag>
                  )}
                  <Typography.Text type="secondary">
                    {studentCountLabel(activeClass, scopedClasses.includes(activeClass))} · {activeClass.exam_count} 场历史考试
                  </Typography.Text>
                </Space>
                <AuthorizationTitles titles={activeClass.authorization_titles} />
                {activeClass.subjects.length > 0 && (
                  <Space size={6} wrap>
                    <Typography.Text type="secondary">{scopedClasses.includes(activeClass) ? '可查科目' : '任教科目'}</Typography.Text>
                    <ClassTags tags={activeClass.subject_labels ?? activeClass.subjects} empty={null} />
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

            <Segmented<ClassTab>
              block
              aria-label="班级详情"
              value={tab}
              onChange={setTab}
              options={[
                { value: 'students', label: '学生名单' },
                { value: 'exams', label: '历史考试' },
              ]}
            />
            {tab === 'students' ? (
              <ClassStudents key={activeClass.id} cls={activeClass} />
            ) : activeClass.exams.length > 0 ? (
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
                          title={<ExamName name={exam.project_name} id={exam.project_id} />}
                          extra={
                            <Space size={8}>
                              <Button
                                size="small"
                                type="primary"
                                ghost
                                icon={<BarChartOutlined />}
                                onClick={() => {
                                  closeClass()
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
                                    closeClass()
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
                                  closeClass()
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
              <Empty description="该班级暂无可查看的考试成绩" />
            )}
          </Space>
        )}
      </Drawer>
    </>
  )
}
