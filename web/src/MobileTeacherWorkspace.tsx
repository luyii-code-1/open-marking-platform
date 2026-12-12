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
  const classSections = [
    { title: '我的任教班级', rows: classes, scoped: false },
    { title: '权限范围班级', rows: scopedClasses, scoped: true },
  ]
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
          <List mode="card" header="授权职位与所属学校">
            {schoolTags.length > 0 && (
              <List.Item title="所属学校" extra={<Space wrap>{schoolTags.map(s => <Tag key={s} color="primary" fill="outline">{s}</Tag>)}</Space>} />
            )}
            {permissionTags.map(pt => (
              <List.Item
                key={pt.id}
                title={
                  <div className="m-adm-tag-row">
                    {(pt.titles?.length ? pt.titles : [pt.name]).map(title => (
                      <Tag key={title} color="primary" fill="outline">{title}</Tag>
                    ))}
                  </div>
                }
                description={pt.summary}
              />
            ))}
          </List>
        )}

        {allDisplayClasses.length === 0 && (
          <List mode="card">
            <List.Item description={loading ? '正在加载班级…' : '当前授权范围内暂无符合选课条件的班级'} />
          </List>
        )}
        {classSections.filter(section => section.rows.length).map(({ title, rows, scoped }) => (
          <List mode="card" key={title} header={scoped && summary.scoped_student_count != null
            ? `${title}（${rows.length} 班 · ${summary.scoped_student_count} 人）`
            : `${title}（${rows.length}）`}>
            {rows.map(cls => (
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
                    {scoped && cls.schools?.map(s => <Tag key={s} fill="outline">{s}</Tag>)}
                    {(cls.subject_labels ?? cls.subjects).map(sub => <Tag key={sub} fill="outline">{sub}</Tag>)}
                    {cls.authorization_titles?.map(position => (
                      <Tag key={position} color="primary" fill="outline">{position}</Tag>
                    ))}
                  </div>
                }
                description={<>
                  {scoped ? `覆盖 ${cls.student_count} 人` : `${cls.student_count} 名学生`} · {cls.latest_exam ? `最近：${cls.latest_exam.project_name}` : '暂无考试记录'}
                </>}
              />
            ))}
          </List>
        ))}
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
                {selectedClass.homeroom ? '班主任（可看全科）' : scopedClasses.includes(selectedClass)
                  ? `可查科目：${selectedClass.all_subjects ? '全科' : (selectedClass.subject_labels ?? selectedClass.subjects).join('、')}`
                  : `任教：${(selectedClass.subject_labels ?? selectedClass.subjects).join('、') || '—'}`} · {selectedClass.student_count} 人
                {!!selectedClass.authorization_titles?.length && <div>{selectedClass.authorization_titles.join('、')}</div>}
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
