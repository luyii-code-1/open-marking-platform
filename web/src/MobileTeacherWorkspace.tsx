import { useMemo, useState } from 'react'
import { Button, Empty, List, Popup, SearchBar, Space, Tag } from 'antd-mobile'
import { BarChartOutlined, ReadOutlined } from '@ant-design/icons'
import { ExamName } from './ExamName'
import { classResultsPath, lessonPath } from './examNavigation'
import type { TeacherClassItem, TeacherWorkspaceData } from './TeacherWorkspacePanel'

function toPageTarget(hash: string) {
  return hash.replace(/^#\//, '')
}

type Props = {
  data: TeacherWorkspaceData
  loading: boolean
  onNavigate: (target: string) => void
}

export function MobileTeacherWorkspace({ data, loading, onNavigate }: Props) {
  const [selectedClassId, setSelectedClassId] = useState<string | null>(null)
  const [examQuery, setExamQuery] = useState('')

  const classes = data.classes || []
  const scopedClasses = data.scoped_classes || []
  const permissionTags = data.permission_tags || []
  const schoolTags = data.school_tags || []
  const allDisplayClasses = useMemo(() => [...classes, ...scopedClasses], [classes, scopedClasses])
  const summary = data.summary
  const selectedClass: TeacherClassItem | undefined = useMemo(
    () => allDisplayClasses.find(item => item.id === selectedClassId),
    [allDisplayClasses, selectedClassId],
  )
  const filteredExams = useMemo(() => {
    if (!selectedClass) return []
    const q = examQuery.trim().toLowerCase()
    if (!q) return selectedClass.exams
    return selectedClass.exams.filter(exam =>
      exam.project_name.toLowerCase().includes(q) || exam.project_id.toLowerCase().includes(q)
      || exam.cards.some(card => `${card.subject} ${card.name}`.toLowerCase().includes(q)),
    )
  }, [selectedClass, examQuery])

  if (!loading && allDisplayClasses.length === 0 && permissionTags.length === 0) return null

  return (
    <>
      <section className="m-app-section" aria-label="任教班级概览">
        <div className="m-app-stat-strip">
          <div className="m-app-stat-cell">
            <strong>{summary.class_count}</strong>
            <span>任教班级</span>
          </div>
          <div className="m-app-stat-cell">
            <strong>{summary.student_count}</strong>
            <span>所带学生</span>
          </div>
          <div className="m-app-stat-cell">
            <strong>{summary.exam_count}</strong>
            <span>历史考试</span>
          </div>
          <div className="m-app-stat-cell">
            <strong>{summary.pending_tasks}</strong>
            <span>待评任务</span>
          </div>
        </div>

        {(schoolTags.length > 0 || permissionTags.length > 0) && (
          <List mode="card" header="权限标签与所属学校">
            {schoolTags.length > 0 && (
              <List.Item title="所属学校" extra={<Space wrap>{schoolTags.map(s => <Tag key={s} color="primary" fill="outline">{s}</Tag>)}</Space>} />
            )}
            {permissionTags.map(pt => (
              <List.Item
                key={pt.id}
                title={<Tag color="primary" fill="outline">{pt.name}</Tag>}
                description={pt.summary}
              />
            ))}
          </List>
        )}

        <List mode="card" header={classes.length > 0 ? `我的任教班级（${classes.length}）` : `权限范围班级（${scopedClasses.length}）`}>
          {loading && allDisplayClasses.length === 0 ? (
            <List.Item description="正在加载班级…" />
          ) : (
            (classes.length > 0 ? classes : scopedClasses).map(cls => (
              <List.Item
                key={cls.id}
                arrow
                onClick={() => {
                  setExamQuery('')
                  setSelectedClassId(cls.id)
                }}
                extra={<span className="m-app-item-hint">{cls.exam_count} 场考试</span>}
                title={
                  <div className="m-adm-tag-row">
                    <strong>{cls.grade ? `${cls.grade} ` : ''}{cls.name}</strong>
                    {cls.homeroom && <Tag color="primary" fill="outline">班主任</Tag>}
                    {cls.all_subjects && !cls.homeroom && <Tag color="warning" fill="outline">全科可查</Tag>}
                    {cls.subjects.map(sub => (
                      <Tag key={sub} fill="outline">{sub}</Tag>
                    ))}
                  </div>
                }
                description={
                  cls.latest_exam
                    ? `${cls.student_count} 名学生 · 最近：${cls.latest_exam.project_name}`
                    : `${cls.student_count} 名学生 · 暂无考试记录`
                }
              />
            ))
          )}
        </List>
        {classes.length > 0 && scopedClasses.length > 0 && (
          <List mode="card" header={`权限范围班级（${scopedClasses.length}）`}>
            {scopedClasses.map(cls => (
              <List.Item
                key={cls.id}
                arrow
                onClick={() => {
                  setExamQuery('')
                  setSelectedClassId(cls.id)
                }}
                extra={<span className="m-app-item-hint">{cls.exam_count} 场考试</span>}
                title={
                  <div className="m-adm-tag-row">
                    <strong>{cls.grade ? `${cls.grade} ` : ''}{cls.name}</strong>
                    {cls.all_subjects && <Tag color="warning" fill="outline">全科可查</Tag>}
                    {cls.schools?.map(s => <Tag key={s} fill="outline">{s}</Tag>)}
                  </div>
                }
                description={
                  cls.latest_exam
                    ? `${cls.student_count} 名学生 · 最近：${cls.latest_exam.project_name}`
                    : `${cls.student_count} 名学生 · 暂无考试记录`
                }
              />
            ))}
          </List>
        )}
      </section>

      <Popup
        visible={!!selectedClass}
        onMaskClick={() => setSelectedClassId(null)}
        position="bottom"
        bodyStyle={{
          borderTopLeftRadius: 18,
          borderTopRightRadius: 18,
          maxHeight: '84dvh',
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        <div className="m-app-sheet-handle" aria-hidden="true" />
        <div className="m-adm-popup-head">
          <div style={{ minWidth: 0 }}>
            <strong>{selectedClass ? `${selectedClass.grade ? `${selectedClass.grade} ` : ''}${selectedClass.name}` : '历史考试'}</strong>
            {selectedClass && (
              <div className="m-app-sheet-sub">
                {selectedClass.homeroom ? '班主任（可看全科）' : `任教：${selectedClass.subjects.join('、') || '—'}`} · {selectedClass.student_count} 人
              </div>
            )}
          </div>
          <Button size="mini" fill="none" onClick={() => setSelectedClassId(null)}>关闭</Button>
        </div>

        <div className="m-adm-popup-body">
          {selectedClass && selectedClass.exams.length > 4 && (
            <SearchBar placeholder="搜索考试名称或科目" value={examQuery} onChange={setExamQuery} />
          )}

          {!selectedClass || filteredExams.length === 0 ? (
            <Empty description={examQuery.trim() ? '没有匹配的考试记录' : '该班级暂无历史考试记录'} />
          ) : (
            filteredExams.map(exam => (
              <div key={exam.project_id} className="m-app-exam-card">
                <div className="m-app-exam-card-head">
                  <strong><ExamName name={exam.project_name} id={exam.project_id} /></strong>
                  <Tag fill="outline">{exam.card_count} 科</Tag>
                </div>
                <div className="m-adm-tag-row">
                  {exam.cards.map(card => (
                    <Tag key={card.id} color={card.published ? 'success' : 'default'} fill="outline">
                      {card.subject}
                    </Tag>
                  ))}
                </div>
                <Space wrap style={{ '--gap': '8px', marginTop: 4 }}>
                  <Button
                    size="small"
                    color="primary"
                    fill="outline"
                    onClick={() => {
                      const clsId = selectedClass.id
                      setSelectedClassId(null)
                      onNavigate(toPageTarget(classResultsPath({ project: exam.project_id, cls: clsId })))
                    }}
                  >
                    <BarChartOutlined /> 班级总表
                  </Button>
                  {exam.cards.length === 1 && (
                    <Button
                      size="small"
                      fill="outline"
                      onClick={() => {
                        const clsId = selectedClass.id
                        setSelectedClassId(null)
                        onNavigate(toPageTarget(classResultsPath({ project: exam.project_id, cls: clsId, card: exam.cards[0].id })))
                      }}
                    >
                      单科明细
                    </Button>
                  )}
                  <Button
                    size="small"
                    fill="outline"
                    onClick={() => {
                      const clsId = selectedClass.id
                      setSelectedClassId(null)
                      onNavigate(toPageTarget(lessonPath({
                        project: exam.project_id,
                        cls: clsId,
                        card: (exam.cards.find((c: any) => c.published) || exam.cards[0])?.id,
                      })))
                    }}
                  >
                    <ReadOutlined /> 讲评试卷
                  </Button>
                </Space>
              </div>
            ))
          )}
        </div>
      </Popup>
    </>
  )
}
