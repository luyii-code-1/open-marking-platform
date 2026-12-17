import { useState } from 'react'
import { Space, Tabs } from 'antd'
import { CardWorkflow } from './CardWorkflow'
import { ClassLessonReports, type ClassNavigation } from './ClassResults'
import { ExamScoreOverview } from './ExamScoreOverview'
import { ExamResultsList } from './ExamResultsList'
import { Gradebook } from './Gradebook'
import { ResultOverview } from './ResultOverview'
import { SingleSubjectOverview } from './SingleSubjectOverview'
import { examPath, examResultsPath } from './examNavigation'

type ResultsProps = {
  admin: boolean
  projectId?: string
  subjectId?: string
  gradeId?: string
  groupId?: string
  navigation?: ClassNavigation
}

export function Results({ admin, projectId, subjectId, gradeId, groupId, navigation }: ResultsProps) {
  if (projectId || groupId) {
    return (
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        {admin && groupId && <CardWorkflow groupId={groupId} />}
        <Tabs
          destroyOnHidden
          defaultActiveKey="overview"
          items={[
            {
              key: 'overview',
              label: groupId ? '单科成绩总览' : '成绩总览',
              children: groupId ? (
                <SingleSubjectOverview groupId={groupId} />
              ) : (
                <ExamScoreOverview projectId={projectId!} />
              ),
            },
            {
              key: 'gradebook',
              label: '成绩明细与导出',
              children: <Gradebook projectId={projectId} subjectId={subjectId} gradeId={gradeId} groupId={groupId} />,
            },
          ]}
        />
      </Space>
    )
  }

  return <GlobalResults admin={admin} navigation={navigation} />
}

function GlobalResults({ admin, navigation }: ResultsProps) {
  const [activeTab, setActiveTab] = useState('overview')
  const location = navigation?.location
  const routeTab = location?.resultProjectId ? 'overview' : location?.lessonScope || location?.lessonCard ? 'class' : null
  const overviewTab = {
    key: 'overview',
    label: '成绩总览',
    children: <ExamResultsList projectId={location?.resultProjectId} admin={admin} />,
  }

  const classTab = {
    key: 'class',
    label: '班级成绩',
    children: <ClassLessonReports admin={admin} navigation={navigation}/>,
  }

  const compareTab = {
    key: 'compare',
    label: '多次对比',
    children: <ResultOverview onOpenExam={id => {
      if (admin) {
        window.location.hash = examPath({ projectId: id, section: 'summary' })
      } else {
        navigation?.navigate(examResultsPath(id))
        setActiveTab('overview')
      }
    }} />,
  }

  const exportTab = {
    key: 'export',
    label: '成绩导出',
    children: <Gradebook />,
  }

  return (
    <Tabs
      destroyOnHidden
      activeKey={routeTab || activeTab}
      onChange={key => {
        if (routeTab && key !== routeTab) navigation?.navigate('#/results')
        setActiveTab(key)
      }}
      items={admin ? [overviewTab, compareTab, classTab, exportTab] : [overviewTab, classTab, compareTab, exportTab]}
    />
  )
}
