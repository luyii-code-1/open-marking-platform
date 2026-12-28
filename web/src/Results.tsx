import {loadPage} from './loadPage';
import './results-workspace.css';

const MobileClassResults = loadPage(() => import('./MobileClassResults'));
import {useEffect, useState} from 'react';
import {ArrowLeftOutlined} from '@ant-design/icons';
import {Space, Tabs} from 'antd';
import {CardWorkflow} from './CardWorkflow';
import {ClassLessonReports, type ClassNavigation} from './ClassResults';
import {ExamScoreOverview} from './ExamScoreOverview';
import {ExamResultsList} from './ExamResultsList';
import {Gradebook} from './Gradebook';
import {ResultOverview} from './ResultOverview';
import {SingleSubjectOverview} from './SingleSubjectOverview';
import {examResultsPath, resultViewPath} from './examNavigation';

type ResultsProps = {
	admin: boolean;
	teacher?: boolean;
	mobile?: boolean;
	projectId?: string;
	subjectId?: string;
	gradeId?: string;
	groupId?: string;
	navigation?: ClassNavigation;
};

export function Results({admin, teacher, mobile, projectId, subjectId, gradeId, groupId, navigation}: ResultsProps) {
	const [activeTab, setActiveTab] = useState(groupId ? 'gradebook' : 'overview');
	useEffect(() => {
		setActiveTab(groupId ? 'gradebook' : 'overview');
	}, [projectId, groupId]);

	if (projectId || groupId) {
		return (
			<Space direction='vertical' size={12} style={{width: '100%'}}>
				{admin && groupId && <CardWorkflow groupId={groupId} />}
				<Tabs
					destroyOnHidden
					activeKey={activeTab}
					onChange={setActiveTab}
					items={[
						{
							key: 'gradebook',
							label: '成绩明细',
							children: <Gradebook projectId={projectId} subjectId={subjectId} gradeId={gradeId} groupId={groupId} compact />,
						},
						{
							key: 'overview',
							label: groupId ? '班均分与统计' : '成绩总览',
							children: groupId
								? (
									<SingleSubjectOverview groupId={groupId} />
								)
								: (
									<ExamScoreOverview projectId={projectId!} onOpenAll={() => setActiveTab('gradebook')} />
								),
						},
					]}
				/>
			</Space>
		);
	}

	return <GlobalResults admin={admin} teacher={teacher} mobile={mobile} navigation={navigation} />;
}

function GlobalResults({admin, teacher, navigation, mobile}: ResultsProps) {
	const location = navigation?.location;
	const view = location?.resultView || (location?.lessonCard || Object.keys(location?.lessonScope || {}).length ? 'class' : 'overview');
	const projectId = location?.resultProjectId;
	const showWideTable = !!(projectId && !location?.resultAverages && (teacher || location?.resultGroupId || view === 'details' || view === 'combined'));
	const navItems = teacher
		? ([['overview', '考试成绩'], ['compare', '多次对比']] as const)
		: ([['overview', '考试成绩'], ['class', '班级成绩'], ['compare', '多次对比'], ['export', '成绩导出']] as const);
	return <section className={showWideTable ? 'results-workspace results-workspace-wide' : 'results-workspace'}>
		{!projectId && <header className='results-heading'><h1>成绩总览</h1></header>}
		{!projectId && <nav className='results-navigation' aria-label='成绩页面'>
			{navItems.map(([key, label]) =>
				<a key={key} href={key === 'overview' ? examResultsPath() : resultViewPath(key)} aria-current={view === key || (view === 'details' && key === 'overview') ? 'page' : undefined}>{label}</a>)}
		</nav>}
		{view === 'class'
			? mobile && navigation
				? <MobileClassResults {...navigation} onSwitchDesktop={() => {
					window.location.search = '?platform=desktop';
				}} />
				: <ClassLessonReports admin={admin} navigation={navigation} />
			: view === 'compare'
				? <ResultOverview onOpenExam={id => {
					window.location.hash = examResultsPath(id);
				}} />
				: view === 'export' || (view === 'details' && !teacher)
					? (
						<>
							<div className='results-class-bar'>
								<a className='results-back' style={{marginBottom: 0}} href={examResultsPath(projectId)}><ArrowLeftOutlined /> 返回{projectId ? '考试总览' : '考试列表'}</a>
								{projectId && view === 'details' && (
									<div className='results-view-switch' role='navigation' aria-label='全科查看方式'>
										<a href={resultViewPath('details', projectId)} aria-current='page'>全范围全科明细</a>
										<a href={resultViewPath('combined', projectId)}>按班全科总表</a>
									</div>
								)}
							</div>
							<Gradebook key={projectId || 'all'} projectId={projectId} compact />
						</>
					)
					: <ExamResultsList key={projectId || 'list'} projectId={projectId} teacher={teacher} combined={view === 'combined'} groupId={location?.resultGroupId} classId={location?.resultClassId} averages={location?.resultAverages} />}
	</section>;
}
