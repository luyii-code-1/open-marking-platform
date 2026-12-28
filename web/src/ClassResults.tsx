import {UnpublishedResultsNotice} from './UnpublishedResultsNotice';
import {useEffect, useRef, useState} from 'react';
import {
	Alert,
	Checkbox,
	Drawer,
	Empty,
	Input,
	Select,
	Space,
	Spin,
	Tag,
	Typography,
} from 'antd';
import {ArrowLeftOutlined, ReadOutlined} from '@ant-design/icons';
import {Button} from './Button';
import {Table} from './DataTable';
import {examOption} from './ExamName';
import {useResource, type Row} from './api';
import {ResultExport} from './ResultExport';
import {PaperLesson, type LessonScope} from './PaperLesson';
import type {useNavigation} from './useNavigation';
import {ClassCardReports} from './ResultReports';
import {CardWorkflow} from './CardWorkflow';
import {cardName, classResultsPath, rememberExamContext} from './examNavigation';
import {resultState} from './resultFilterParams';
import './class-results.css';

const display = (value: unknown) => value == null ? '—' : String(value);

type ClassRoute = {lessonScope?: LessonScope; lessonCard?: string};
export type ClassNavigation = Pick<ReturnType<typeof useNavigation>, 'location' | 'navigate'>;

export function ClassLessonReports({admin, mobile = false, navigation}: {
	admin: boolean;
	mobile?: boolean;
	navigation?: ClassNavigation;
}) {
	const [local, setLocal] = useState<ClassRoute>({});
	const {lessonScope, lessonCard} = navigation?.location ?? local;
	const scope = lessonScope ?? {};
	const effectiveScope = admin && lessonCard && !scope.card ? {...scope, card: lessonCard} : scope;
	const activeLessonCard = admin ? undefined : lessonCard;
	const [refresh, setRefresh] = useState(0);
	const previousLesson = useRef(activeLessonCard);
	useEffect(() => {
		if (previousLesson.current && !activeLessonCard) {
			setRefresh(n => n + 1);
		}

		previousLesson.current = activeLessonCard;
	}, [activeLessonCard]);
	useEffect(() => {
		if (admin && lessonCard && navigation) {
			navigation.navigate(classResultsPath(effectiveScope), true);
		}
	}, [admin, lessonCard, navigation, effectiveScope]);

	function show(next: LessonScope, card?: string, replace = false) {
		if (navigation) {
			navigation.navigate(classResultsPath(next, admin ? undefined : card), replace);
		} else {
			setLocal({lessonScope: next, lessonCard: admin ? undefined : card});
		}
	}

	return <>
		<div hidden={!!activeLessonCard}>
			<ClassResults admin={admin} scope={effectiveScope} refreshKey={refresh}
				onScopeChange={next => show(next, undefined, true)}
				onLesson={!admin ? target => show({...scope, project: target.project, cls: target.cls}, target.card) : undefined}/>
		</div>
		{activeLessonCard && <PaperLesson mobile={mobile} initial={{...scope, card: activeLessonCard}} onBack={() => show(scope, undefined, true)}/>}
	</>;
}

const cardTitle = (card: Row) => {
	const label = cardName(card, {id: card.subject, name: card.subject});
	return label === card.subject || label === card.subject + '题卡' ? card.subject : `${card.subject} · ${label}`;
};

function ClassDirectory({classes, onSelect}: {classes: Row[]; onSelect: (id: string) => void}) {
	const [term, setTerm] = useState('');
	const [schoolFilter, setSchoolFilter] = useState('');
	const schoolOptions = [...new Set(classes.flatMap(c => Array.isArray(c.schools) ? c.schools.map(String) : []))];
	const grades = new Map<string, Row[]>();
	for (const cls of classes) {
		const clsSchools = Array.isArray(cls.schools) ? cls.schools.map(String) : [];
		if (schoolFilter && !clsSchools.includes(schoolFilter)) {
			continue;
		}

		const grade = String(cls.grade || '未设置年级');
		if (!([grade, ...clsSchools, cls.name, cls.subject, cls.class_type === 'teaching' ? '走班' : '行政班'].join('')).toLocaleLowerCase().includes(term.trim().toLocaleLowerCase())) {
			continue;
		}

		if (!grades.has(grade)) {
			grades.set(grade, []);
		}

		grades.get(grade)!.push(cls);
	}

	return <div className='class-directory'>
		<div className='class-directory-heading'>
			<h3>选择班级</h3>
			<Space wrap>
				{schoolOptions.length > 0 && <Select allowClear placeholder='按学校筛选' style={{minWidth: 140}} value={schoolFilter || undefined} options={schoolOptions.map(s => ({value: s, label: s}))} onChange={v => setSchoolFilter(v || '')}/>}
				<Input.Search allowClear placeholder='搜索学校、年级或班级' aria-label='搜索年级或班级' value={term} onChange={e => setTerm(e.target.value)}/>
			</Space>
		</div>
		{[...grades].map(([grade, rows]) => <section key={grade}><h4>{grade}</h4><div className='class-directory-list'>{rows.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-CN', {numeric: true})).map(cls => <button key={cls.id} type='button' onClick={() => onSelect(cls.id)}>{[cls.name, cls.class_type === 'teaching' ? `走班 · ${cls.subject}` : '', ...(cls.schools || [])].filter(Boolean).join(' · ')}</button>)}</div></section>)}
		{!grades.size && <Empty description={term || schoolFilter ? '没有匹配的班级' : '此范围暂无可查看的班级'}/>}
	</div>;
}

function ClassTotals({admin, project, cls, cards, onCard}: {admin: boolean; project: Row; cls: Row; cards: Row[]; onCard: (id: string) => void}) {
	const query = new URLSearchParams({project_id: project.id, class_ids: cls.id});
	query.set('group_ids', cards.map(card => card.id).join(','));
	const data = useResource<any>('/analysis/project/class-summary?' + query, null);
	const columns = (data.data?.columns || []).filter((col: Row) => cards.some(card => card.id === col.id)).map((col: Row) => {
		const duplicate = cards.filter(card => card.subject === col.subject).length > 1;
		const title = <button className='report-subject-link' type='button' onClick={() => onCard(col.id)}>{col.subject}{duplicate ? ' · ' + col.group : ''}</button>;
		const score = (key: string) => (_: unknown, row: Row) => {
			const value = row.scores[col.id];
			return value?.status === 'completed' ? display(value[key]) : resultState[value?.status] || '—';
		};

		return col.conversion_enabled
			? {
				key: col.id, title, children: [{
					key: col.id + '-raw', title: '原始分', width: 76, render: score('raw'),
				}, {
					key: col.id + '-converted', title: '赋分', width: 76, render: score('converted'),
				}],
			}
			: {
				key: col.id, title, width: 94, render: score('raw'),
			};
	});
	return <section className='class-report-panel'>
		<div className='class-report-heading'><h3>班级成绩总表</h3><ResultExport scope={{
			kind: 'project', id: project.id, classId: cls.id, query, cardCount: cards.length,
		}} parts={[project.name, cls.grade, cls.name]} disabled={!data.data || !!data.error} initialReport='class-summary' quickReport='class-summary'/></div>
		{cards.length > 0 && <Space wrap size={[8, 8]} style={{marginBottom: 12}}>
			<Typography.Text type='secondary'>{admin ? '单科成绩与复核：' : '单科明细：'}</Typography.Text>
			{cards.map(c => <Button key={c.id} size='small' onClick={() => onCard(c.id)}>{cardTitle(c)} <Tag color={c.published ? 'green' : undefined} style={{marginInlineStart: 4, marginInlineEnd: 0}}>{c.published ? '已发布' : '未发布'}</Tag></Button>)}
		</Space>}
		{cards.some(c => !c.published) && <Alert type='warning' showIcon style={{marginBottom: 12}} message='部分科目成绩尚未发布或仍在批阅中；点击具体科目可查看实时累计进度与明细。'/>}
		{data.error && <Alert type='error' message={data.error} action={<Button onClick={data.reload}>重试</Button>}/>}
		{data.data?.warnings?.length > 0 && <Alert type='warning' message='同一学生同科有多张题卡，点击科目可核对各题卡成绩。'/>}
		<Table<Row> bordered columnChooser={false} rowKey='student_id' loading={data.loading} dataSource={data.data?.students || []} scroll={{x: 'max-content', y: 'max(180px, calc(100dvh - 400px))'}} columns={[
			{
				title: '姓名', dataIndex: 'name', width: 92, fixed: 'left',
			},
			{title: '准考证号', dataIndex: 'candidate_number', width: 122},
			{
				title: cls.all_subjects || cls.class_type === 'teaching' ? '班内名次' : '合计班内名次', dataIndex: 'class_rank', width: 94, render: display, defaultSortOrder: 'ascend', sorter: (a, b) => (a.class_rank ?? Infinity) - (b.class_rank ?? Infinity),
			},
			...(cls.class_type === 'teaching' || cls.all_subjects
				? [{
					title: cls.class_type === 'teaching' ? '科目成绩' : '总分', dataIndex: 'total', width: 100, render: display,
				}]
				: []),
			...columns,
			{
				title: '状态', dataIndex: 'status', width: 108, render: (s: string) => resultState[s] || s,
			},
		]}/>
	</section>;
}

export function ClassResults({admin, projectId, groupId, initialProject, refreshKey, onProjectChange, onCardChange, onLesson, scope, onScopeChange}: {onLesson?: (scope: LessonScope) => void; admin: boolean; projectId?: string; groupId?: string; initialProject?: string; refreshKey?: number; onProjectChange?: (id: string) => void; onCardChange?: (id: string) => void; scope?: LessonScope; onScopeChange?: (scope: LessonScope) => void}) {
	const catalog = useResource<{projects: Row[]}>('/analysis/class-catalog', {projects: []});
	const schoolTags = useResource<Row[]>('/tags?category=school', []);
	const [schoolFilter, setSchoolFilter] = useState('');
	const [showArchived, setShowArchived] = useState(false);
	const [localScope, setLocalScope] = useState<LessonScope>({project: initialProject});
	const [managing, setManaging] = useState(false);
	const {project: choice, cls: classId = '', card: cardId} = scope ?? localScope;
	const selectScope = onScopeChange ?? setLocalScope;
	useEffect(() => {
		if (initialProject) {
			setLocalScope({project: initialProject});
		}
	}, [initialProject]);
	useEffect(() => {
		if (refreshKey) {
			void catalog.reload();
		}
	}, [refreshKey]);
	const allProjects = catalog.data.projects;
	const hasArchived = allProjects.some(p => p.exam_status === 'archived');
	const schoolOptions = [...new Set([...schoolTags.data.filter(t => t.category === 'school').map(t => String(t.name)), ...allProjects.flatMap(p => Array.isArray(p.school_tags) ? p.school_tags.map(String) : [])].filter(Boolean))].sort().map(s => ({value: s, label: s}));
	const schoolProjects = schoolFilter ? allProjects.filter(p => (Array.isArray(p.school_tags) && p.school_tags.includes(schoolFilter)) || (Array.isArray(p.classes) && p.classes.some((c: Row) => Array.isArray(c.schools) && c.schools.includes(schoolFilter)))) : allProjects;
	const projects = showArchived || projectId || groupId ? schoolProjects : schoolProjects.filter(p => p.exam_status !== 'archived' || p.id === choice);
	const project = projectId ? allProjects.find(p => p.id === projectId) : groupId ? allProjects.find(p => p.cards.some((g: Row) => g.id === groupId)) : choice ? schoolProjects.find(p => p.id === choice) : projects[0];
	const fixed = groupId ? project?.cards.find((c: Row) => c.id === groupId) : undefined;
	const classes: Row[] = (project?.classes || []).filter((c: Row) => !groupId || fixed?.class_ids.includes(c.id));
	const cls = classes.find(c => c.id === classId);
	const cards: Row[] = (project?.cards || []).filter((c: Row) => c.class_ids.includes(classId) && (!groupId || c.id === groupId));
	const card = cards.find(c => c.id === (groupId || cardId));
	const lessonCard = groupId || cardId ? card : cards.find(c => c.published) || cards[0];
	const managementCard = groupId ? undefined : (card || (cls && cards.length === 1 ? cards[0] : undefined));
	function chooseCard(id: string) {
		selectScope({project: project?.id, cls: classId, card: id});
		if (id) {
			if (admin) {
				rememberExamContext({projectId: project?.id, groupId: id});
			}

			onCardChange?.(id);
		}
	}

	if (catalog.error) {
		return <Alert type='error' message={catalog.error} action={<Button onClick={catalog.reload}>重试</Button>}/>;
	}

	if (!catalog.loaded) {
		return <Spin/>;
	}

	return <section className='class-results'>
		{!admin && cls && <UnpublishedResultsNotice key={[project?.id, cls.id, card?.id].join(':')}
			incomplete={card ? card.published === false : cards.some(c => c.published === false)} />}
		<div className='class-results-heading'>
			{!projectId && !groupId && schoolOptions.length > 0 && <Select allowClear placeholder='全部学校' style={{minWidth: 140}} value={schoolFilter || undefined} options={schoolOptions} onChange={v => {
				setSchoolFilter(v || '');
				selectScope({});
				setManaging(false);
			}}/>}
			{!projectId && !groupId && <Select aria-label='成绩考试' showSearch optionFilterProp='searchText' value={project?.id} placeholder='选择考试' options={projects.map(p => {
				const base = examOption(p);
				return p.exam_status === 'archived'
					? {...base, label: <span style={{display: 'inline-flex', alignItems: 'center', gap: 6}}>{base.label}<Typography.Text type='secondary'>（已归档）</Typography.Text></span>}
					: base;
			})} onChange={id => {
				selectScope({project: id});
				setManaging(false);
				onProjectChange?.(id);
			}}/>}
			{!projectId && !groupId && (hasArchived || showArchived) && <Checkbox checked={showArchived} onChange={e => {
				const next = e.target.checked;
				setShowArchived(next);
				if (!next && choice && allProjects.find(p => p.id === choice)?.exam_status === 'archived') {
					selectScope({});
					setManaging(false);
				}
			}}>显示已归档</Checkbox>}
			{cls && <><Button type='text' icon={<ArrowLeftOutlined/>} onClick={() => {
				selectScope({project: project?.id, cls: card && !groupId ? cls.id : undefined});
				setManaging(false);
			}}>{card && !groupId ? '班级总表' : '班级列表'}</Button><strong>{[cls.grade, cls.name, card?.subject].filter(Boolean).join(' / ')}</strong></>}
			{!admin && onLesson && cls && project && lessonCard && <Button type='primary' icon={<ReadOutlined/>} onClick={() => onLesson({project: project.id, cls: cls.id, card: lessonCard.id})}>讲评试卷</Button>}
			{admin && managementCard && <Button className='class-management' onClick={() => setManaging(true)}>成绩管理</Button>}
		</div>
		{!project ? <Empty description={admin ? '暂无可查看的考试成绩，请先在考试项目中发布题卡并配置应考名单或扫描答卷' : '暂无可查看的班级成绩'}/> : !cls ? <ClassDirectory key={project.id} classes={classes} onSelect={id => selectScope({project: project.id, cls: id})}/> : card ? <ClassCardReports key={card.id + cls.id} project={project} card={card} cls={cls}/> : <ClassTotals key={project.id + cls.id} admin={admin} project={project} cls={cls} cards={cards} onCard={chooseCard}/>}
		{admin && managementCard && <Drawer title={`题卡成绩管理 · ${[project?.name, managementCard.grade, cardTitle(managementCard)].filter(Boolean).join(' / ')}`} width={720} open={managing} onClose={() => setManaging(false)}><CardWorkflow key={managementCard.id} groupId={managementCard.id} onSaved={catalog.reload}/></Drawer>}
	</section>;
}
