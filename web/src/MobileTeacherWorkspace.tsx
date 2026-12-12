import { Button, Empty, List, Popup, SearchBar, Space, SpinLoading, Tag } from 'antd-mobile'
import { BarChartOutlined, ReadOutlined } from '@ant-design/icons'
import { ExamName } from './ExamName'
import { classResultsPath, lessonPath } from './examNavigation'
import type { TeacherClassItem, TeacherWorkspaceData } from './TeacherWorkspacePanel'
import { classTitle, studentCountLabel, useClassStudents, useTeacherClassDetails } from './teacherClassDetails'

function toPageTarget(hash: string) {
  return hash.replace(/^#\//, '')
}

type Props = {
  data: TeacherWorkspaceData
  loading: boolean
  onNavigate: (target: string) => void
}

function MobileClassStudents({ cls }: { cls: TeacherClassItem }) {
  const { students, query, setQuery, emptyText, total, pending, error, reload } = useClassStudents(cls)
  if (error) {
    return (
      <Space align="center">
        <span role="alert">{error}</span>
        <Button size="small" onClick={reload}>重试</Button>
      </Space>
    )
  }
  if (pending) {
    return <Space align="center"><SpinLoading color="primary" />正在加载学生名单…</Space>
  }
  if (!total) return <Empty description={emptyText} />
  return (
    <>
      <SearchBar placeholder="搜索姓名或考号" clearable value={query} onChange={setQuery} />
      {students.length ? (
        <List header={query.trim() ? `匹配 ${students.length} 人，共 ${total} 人` : `共 ${total} 人`}>
          {students.map(student => (
            <List.Item
              key={student.id}
              description={`考号 ${student.candidate_number}`}
              extra={student.class_name}
            >
              {student.name}
            </List.Item>
          ))}
        </List>
      ) : <Empty description={emptyText} />}
    </>
  )
}

export function MobileTeacherWorkspace({ data, loading, onNavigate }: Props) {
  const { activeClass: selectedClass, openClass, closeClass, tab, setTab, examQuery, setExamQuery, filteredExams } = useTeacherClassDetails(data)

  const classes = data.classes || []
  const scopedClasses = data.scoped_classes || []
  const permissionTags = data.permission_tags || []
  const schoolTags = data.school_tags || []
  const classSections = [
    { title: '我的任教班级', rows: classes, scoped: false },
    { title: '权限范围班级', rows: scopedClasses, scoped: true },
  ]
  const hasClasses = classes.length + scopedClasses.length > 0
  const summary = data.summary

  if (!loading && !hasClasses && permissionTags.length === 0) return null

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

        {!hasClasses && (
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
                clickable={false}
                onClick={() => openClass(cls)}
                extra={
                  <Button
                    size="small"
                    color="primary"
                    fill="outline"
                    onClick={e => {
                      e.stopPropagation()
                      openClass(cls, 'students')
                    }}
                  >
                    学生名单
                  </Button>
                }
                title={
                  <div className="m-adm-tag-row">
                    <strong>{classTitle(cls)}</strong>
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
                  {studentCountLabel(cls, scoped)} · {cls.exam_count} 场考试
                  {cls.latest_exam && <div>最近考试：{cls.latest_exam.project_name}</div>}
                </>}
              />
            ))}
          </List>
        ))}
      </section>

      <Popup
        visible={!!selectedClass}
        onMaskClick={closeClass}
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
            <strong>{selectedClass ? classTitle(selectedClass) : '班级详情'}</strong>
            {selectedClass && (
              <div className="m-app-sheet-sub">
                {selectedClass.homeroom ? '班主任（可看全科）' : scopedClasses.includes(selectedClass)
                  ? `可查科目：${selectedClass.all_subjects ? '全科' : (selectedClass.subject_labels ?? selectedClass.subjects).join('、')}`
                  : `任教：${(selectedClass.subject_labels ?? selectedClass.subjects).join('、') || '—'}`} · {studentCountLabel(selectedClass, scopedClasses.includes(selectedClass))}
                {!!selectedClass.authorization_titles?.length && <div>{selectedClass.authorization_titles.join('、')}</div>}
              </div>
            )}
          </div>
          <Button size="mini" fill="none" onClick={closeClass}>关闭</Button>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, padding: '12px 16px 0' }}>
          <Button size="small" color="primary" fill={tab === 'students' ? 'solid' : 'none'} aria-pressed={tab === 'students'} onClick={() => setTab('students')}>
            学生名单
          </Button>
          <Button size="small" color="primary" fill={tab === 'exams' ? 'solid' : 'none'} aria-pressed={tab === 'exams'} onClick={() => setTab('exams')}>
            历史考试
          </Button>
        </div>
        <div className="m-adm-popup-body" key={tab}>
          {tab === 'exams' && selectedClass && selectedClass.exams.length > 4 && (
            <SearchBar placeholder="搜索考试名称或科目" value={examQuery} onChange={setExamQuery} />
          )}

          {selectedClass && tab === 'students' ? (
            <MobileClassStudents key={selectedClass.id} cls={selectedClass} />
          ) : !selectedClass || filteredExams.length === 0 ? (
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
                      closeClass()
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
                        closeClass()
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
                      closeClass()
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
