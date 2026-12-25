import {bjtDateTime} from './beijingTime';
import {examProgressPath} from './examNavigation';
import {useEffect, useMemo, useState} from 'react';
import {
	Alert,
	Card,
	Progress,
	Segmented,
	Select,
	Space,
	Tag,
	Typography,
} from 'antd';
import {ArrowLeftOutlined} from '@ant-design/icons';
import {Table} from './DataTable';
import {Button} from './Button';
import {ErrorNotice} from './EntityTable';
import {useResource, watchChanges} from './api';
import {rowNavigation} from './rowNavigation';
import {useReviewWorkspace} from './ReviewWorkspace';
import {
	localProjectId,
	projectQuestions,
	questionKey,
	withCachedProjects,
	type AssignedQuestion,
	type ProjectFilter,
	type ReviewProject,
} from './reviewProjects';

const catalogChanges = ['projects', 'subjects', 'groups', 'templates', 'assignments', 'results'];
const progressChanges = [...catalogChanges, 'tasks', 'review-results', 'submissions'];
function useReviewList<T>(path: string | null, changes: string[], interval: number) {
	const resource = useResource<T[]>(path, [], {live: false});
	const {reload} = resource;
	useEffect(() => {
		if (!path) {
			return;
		}

		const refresh = () => {
			if (!document.hidden && navigator.onLine) {
				void reload();
			}
		};

		const timer = window.setInterval(refresh, interval);
		const unwatch = watchChanges(roots => {
			if (!roots || roots.some(root => changes.includes(root))) {
				refresh();
			}
		});
		window.addEventListener('focus', refresh);
		return () => {
			clearInterval(timer);
			unwatch();
			window.removeEventListener('focus', refresh);
		};
	}, [path, reload, changes, interval]);
	return resource;
}

function Status({value}: {value: string}) {
	if (value === 'cached') {
		return <Tag>本机缓存</Tag>;
	}

	if (value === 'archived') {
		return <Tag>已归档</Tag>;
	}

	return value === 'completed' ? <Tag>已结束</Tag> : <Tag color='processing'>进行中</Tag>;
}

function TaskProgress({row}: {row: AssignedQuestion}) {
	if (row.ordinary_total === undefined) {
		return <Typography.Text type='secondary'>已缓存</Typography.Text>;
	}

	if (row.allocation_mode === 'free') {
		const poolTotal = row.pool_total || 0;
		const poolDone = row.pool_completed || 0;
		return <div className='review-task-progress'>
			<span>我已批 {row.ordinary_completed || 0} 份 · 全题 {poolDone} / {poolTotal}</span>
			<Progress percent={poolTotal ? Math.round(poolDone / poolTotal * 100) : 0} size='small' showInfo={false}/>
			{!!row.arbitration_pending && <Tag color='orange'>待仲裁 {row.arbitration_pending} 份</Tag>}
		</div>;
	}

	const total = row.ordinary_total + (row.arbitration_total || 0);
	const done = (row.ordinary_completed || 0) + (row.arbitration_completed || 0);
	return <div className='review-task-progress'>
		<span>阅卷 {row.ordinary_completed || 0} / {row.ordinary_total} · 仲裁 {row.arbitration_completed || 0} / {row.arbitration_total || 0}</span>
		<Progress percent={total ? Math.round(done / total * 100) : 0} size='small' showInfo={false}/>
		{!!row.arbitration_pending && <Tag color='orange'>待仲裁 {row.arbitration_pending} 份</Tag>}
	</div>;
}

type Props = {
	projectId?: string; filter: ProjectFilter; onFilter: (filter: ProjectFilter) => void;
	onProject: (id?: string) => void; onOpen: (templateId: string, questionId: string) => void;
};
export function ReviewTasks({projectId, filter, onFilter, onProject, onOpen}: Props) {
	const workspace = useReviewWorkspace();
	const catalog = useReviewList<ReviewProject>(workspace.offline ? null : '/review-projects', catalogChanges, 60000);
	const [schoolFilter, setSchoolFilter] = useState('');
	const {projects, cached} = withCachedProjects(catalog.data, workspace.records);
	const schoolOptions = useMemo(() => [...new Set(projects.flatMap(p => (p as ReviewProject & {school_tags?: string[]}).school_tags || []).filter(Boolean))].sort().map(s => ({value: s, label: s})), [projects]);
	const project = projects.find(p => p.id === projectId);
	if (projectId) {
		return <ProjectTasks key={projectId} projectId={projectId} project={project} cached={cached.get(projectId)}
			catalogPending={!workspace.offline && !catalog.loaded} catalogError={catalog.error} onBack={() => onProject()} onOpen={onOpen}/>;
	}

	const schoolScoped = schoolFilter ? projects.filter(p => ((p as ReviewProject & {school_tags?: string[]}).school_tags || []).includes(schoolFilter)) : projects;
	const isInProgress = (p: ReviewProject) =>
		p.exam_status === 'in_progress' || p.exam_status === 'cached';
	const counts = {
		in_progress: schoolScoped.filter(isInProgress).length,
		completed: schoolScoped.filter(p => p.exam_status === 'completed').length,
		archived: schoolScoped.filter(p => p.exam_status === 'archived').length,
		all: schoolScoped.filter(p => p.exam_status !== 'archived').length,
	};
	const visible = schoolScoped.filter(p => (filter === 'all' && p.exam_status !== 'archived') || (filter === 'in_progress' ? isInProgress(p) : p.exam_status === filter));
	const emptyText = schoolScoped.length
		? <span>此状态下暂无考试。<Button type='link' onClick={() => onFilter('all')}>查看全部考试</Button></span>
		: projects.length
			? <span>当前学校筛选下暂无考试。<Button type='link' onClick={() => setSchoolFilter('')}>清除学校筛选</Button></span>
			: workspace.offline
				? '本机暂无缓存的阅卷任务。联网后可在阅卷中心领取作答。'
				: !catalog.loaded || catalog.error
					? '考试列表尚未加载。'
					: '暂无分配给你的阅卷考试。请联系系统管理员，在题卡的「阅卷分配 / 阅卷池」中将你加入对应题目的阅卷池或仲裁池。';
	return <Card title='我的阅卷考试' extra={!workspace.offline && <Button onClick={catalog.reload} loading={catalog.loading}>刷新</Button>}>
		<ErrorNotice error={catalog.error}/>
		<Space wrap style={{marginBottom: 12}}>
			<Segmented<ProjectFilter> aria-label='考试状态' value={filter} onChange={onFilter} options={[
				{value: 'in_progress', label: `进行中 (${counts.in_progress})`}, {value: 'completed', label: `已完成 (${counts.completed})`}, {value: 'all', label: `全部 (${counts.all})`}, {value: 'archived', label: `已归档 (${counts.archived})`},
			]}/>
			{schoolOptions.length > 0 && <Select allowClear placeholder='全部学校' style={{minWidth: 150}} value={schoolFilter || undefined} options={schoolOptions} onChange={v => setSchoolFilter(v || '')}/>}
		</Space>
		<Table<ReviewProject> rowKey='id' dataSource={visible} loading={!catalog.loaded && catalog.loading}
			onRow={p => rowNavigation(() => onProject(p.id), p.name)} locale={{emptyText}}
			columns={[
				{
					title: '考试项目', dataIndex: 'name', render: (name, p) => {
						const schools = ((p as ReviewProject & {school_tags?: string[]}).school_tags) || [];
						return <Space size={4} wrap><Button type='link' onClick={() => onProject(p.id)}>{name}</Button>{schools.map(s => <Tag key={s} color='blue'>{s}</Tag>)}</Space>;
					},
				},
				{title: '我的科目', render: (_, p) => p.subjects.join('、') || '—'},
				{title: '分配题数', dataIndex: 'question_count', width: 100},
				{
					title: '创建时间', dataIndex: 'created_at', width: 170, render: (v?: number | null) => v ? bjtDateTime(v * 1000, {}, 'milliseconds') : '—',
				},
				{title: '考试状态', width: 110, render: (_, p) => <Status value={p.exam_status}/>},
			]}/>
	</Card>;
}

function ProjectTasks({projectId, project, cached, catalogPending, catalogError, onBack, onOpen}: {
	projectId: string; project?: ReviewProject; cached?: Map<string, AssignedQuestion>; catalogPending: boolean;
	catalogError: string; onBack: () => void; onOpen: Props['onOpen'];
}) {
	const workspace = useReviewWorkspace();
	const path = workspace.offline || projectId === localProjectId ? null : '/review-task-progress?project_id=' + encodeURIComponent(projectId);
	const progress = useReviewList<AssignedQuestion>(path, progressChanges, 15000);
	const rows = projectQuestions(progress.data, cached);
	const [sectionFilter, setSectionFilter] = useState<'all' | 'it' | 'gt'>('all');
	const hasTechSections = useMemo(() => rows.some(r => (r.subject_sections?.length || 0) > 0), [rows]);
	const visibleRows = useMemo(() => !hasTechSections || sectionFilter === 'all' ? rows : rows.filter(r => r.subject_sections?.some(s => s.key === sectionFilter)), [rows, hasTechSections, sectionFilter]);
	const pending = rows.reduce((sum, row) => sum + (row.arbitration_pending || 0), 0);
	return <Card title={<Space><Button type='text' aria-label='返回考试列表' icon={<ArrowLeftOutlined/>} onClick={onBack}/>
		{project?.name || '考试阅卷任务'}{project && <Status value={project.exam_status}/>}</Space>}
	extra={path && <Space><Button href={examProgressPath(projectId)}>全场阅卷进度</Button><Button onClick={progress.reload} loading={progress.loading}>刷新进度</Button></Space>}>
		<ErrorNotice error={progress.error || catalogError}/>
		{pending > 0 && <Alert type='warning' showIcon message={`本场有 ${pending} 份答卷待你仲裁`} style={{marginBottom: 12}}/>}
		{hasTechSections && <Space wrap style={{marginBottom: 12}}><Typography.Text type='secondary'>技术分科：</Typography.Text><Segmented<'all' | 'it' | 'gt'> aria-label='技术分科筛选' value={sectionFilter} onChange={setSectionFilter} options={[{value: 'all', label: '全部'}, {value: 'it', label: '信息技术'}, {value: 'gt', label: '通用技术'}]}/></Space>}
		<Table<AssignedQuestion> rowKey={questionKey} dataSource={visibleRows} loading={catalogPending || (!progress.loaded && progress.loading)}
			locale={{emptyText: '本场暂无分配给你的阅卷任务'}} columns={[
				{
					title: '科目 / 题卡', render: (_, r) => <Space direction='vertical' size={0}><strong>{r.subject_name || r.template_name}</strong>
						<Typography.Text type='secondary'>{[r.grade_name, r.card_name && r.card_name !== 'Default' ? r.card_name : r.template_name].filter(Boolean).join(' · ')}</Typography.Text></Space>,
				},
				{title: '评阅题目', render: (_, r) => <Space wrap>第 {r.question_label} 题 · {r.points} 分{r.subject_sections?.map(s => <Tag key={s.key} color={s.key === 'it' ? 'blue' : 'cyan'}>{s.label}</Tag>)}<Tag>{r.review_mode === 'double' ? '双评' : '单评'}</Tag>{r.allocation_mode === 'free' && <Tag color='geekblue'>自由模式</Tag>}{(r as AssignedQuestion & {scoring_mode?: string}).scoring_mode === 'split' && <Tag color='cyan'>分项给分</Tag>}{r.published && <Tag color='red'>成绩已锁定</Tag>}{!r.published && r.reopened && <Tag color='blue'>复核中 · 可回评</Tag>}</Space>},
				{title: '我的进度', render: (_, r) => <TaskProgress row={r}/>},
				{
					title: '操作', width: 140, render: (_, r) => <Button type={r.published ? 'default' : 'primary'} onClick={() => onOpen(r.template_id, r.question_id)}>
						{r.published ? '查看记录' : r.arbitration_pending ? '进入仲裁' : r.cached ? '继续阅卷' : r.ordinary_pending ? '进入阅卷' : r.reopened ? '复核回评' : '历史与回评'}</Button>,
				},
			]}/>
	</Card>;
}
