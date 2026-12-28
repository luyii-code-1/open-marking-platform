import {
	useEffect,
	useMemo,
	useState,
	type ReactNode,
} from 'react';
import {
	Alert,
	Card,
	Checkbox,
	Col,
	Empty,
	Row as AntRow,
	Select,
	Space,
	Statistic,
	Tag,
	Typography,
} from 'antd';
import {Table} from './DataTable';
import {ErrorNotice} from './EntityTable';
import {ExamName} from './ExamName';
import {Button} from './Button';
import {ListActionButton} from './ListActions';
import {cardMetrics, SingleSubjectOverview} from './SingleSubjectOverview';
import {resultViewPath} from './examNavigation';
import {useResource, type Row} from './api';

type ProgressCounts = {
	records: number;
	papers: number;
	completed: number;
	pending: number;
	partial_count: number;
	analyzed: number;
	unscanned: number;
	absent: number;
	duplicate: number;
};
type OverviewPayload = {
	project_id: string;
	project_name: string;
	school_tags: string[];
	subject_count: number;
	card_count: number;
	unpublished_count: number;
	include_absent: boolean;
	total_summary: ProgressCounts;
	subjects: Row[];
	schools: Row[];
	filter_options: {
		schools: string[];
		grades: {id: string; name: string}[];
		classes: {id: string; name: string; grade: string; school_tags: string[]}[];
	};
};

export const cardName = (row: Row) => [row.subject_name, row.grade_name, row.group_name].filter(Boolean).join(' · ');
const cardOption = (row: Row) => ({value: row.group_id, label: cardName(row)});

function ExamProgress({data, filtered, refresh}: {
	data: OverviewPayload;
	filtered: boolean;
	refresh: () => void;
}) {
	const total = data.total_summary;
	const counts = [
		['涉及学生（人）', total.records],
		['应考（份）', total.papers],
		['已结分（份）', total.completed],
		['批阅中（份）', total.pending],
		['未扫描（份）', total.unscanned],
		['缺考（份）', total.absent],
	] as const;
	const noData = data.card_count === 0
		? data.subject_count ? '已建 ' + data.subject_count + ' 个科目，尚无可统计的题卡' : '尚未设置考试科目'
		: filtered ? '当前筛选范围内没有考生或答卷' : '已有题卡，尚无考生名单或答卷';
	return (
		<Card size='small' extra={!data.card_count && <Button size='small' onClick={refresh}>刷新</Button>} title={
			<Space wrap>
				<ExamName name={data.project_name} id={data.project_id} />
				{data.school_tags.map(tag => <Tag key={tag} color='blue'>{tag}</Tag>)}
				{!!data.subjects.length && <Tag color={data.unpublished_count ? 'orange' : 'green'}>
					{data.unpublished_count ? data.unpublished_count + ' 张题卡未发布' : '全部已发布'}
				</Tag>}
			</Space>
		}>
			{!total.papers
				? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={noData} />
				: (
					<Space direction='vertical' size={12} style={{width: '100%'}}>
						<AntRow gutter={[16, 10]}>
							{counts.map(([label, count]) => (
								<Col xs={12} sm={8} lg={4} key={label}><Statistic title={label} value={count} /></Col>
							))}
						</AntRow>
						<Typography.Text type='secondary'>
							学生按人去重，答卷按题卡计份。
							{total.analyzed ? '各题卡共计入 ' + total.analyzed + ' 份' : '暂时没有可计入统计的分数'}
							{total.partial_count > 0 && '，其中 ' + total.partial_count + ' 份按批阅中已得分实时统计'}
							{data.include_absent && total.absent > 0 && '，' + total.absent + ' 份缺考按 0 分计入'}。
						</Typography.Text>
						{total.duplicate > 0 && <Alert type='warning' showIcon
							message={'同一学生同科有多份答卷，已排除 ' + total.duplicate + ' 份异常卷。'} />}
					</Space>
				)}
		</Card>
	);
}

function SchoolComparison({data}: {data: OverviewPayload}) {
	const [selection, setSelection] = useState('');
	const groups = new Map<string, Row[]>();
	for (const row of data.schools) {
		const bucket = groups.get(row.group_id) || [];
		bucket.push(row);
		groups.set(row.group_id, bucket);
	}

	const comparable = data.subjects.filter(r => (groups.get(r.group_id)?.length || 0) > 1);
	const card = comparable.find(r => r.group_id === selection) || comparable[0];
	if (!card) {
		return null;
	}

	const rows = groups.get(card.group_id)!;
	const unmatched = card.records - rows.reduce((count, row) => count + row.records, 0);
	return (
		<Card size='small' title='同一题卡分校对比'>
			<Space wrap style={{marginBottom: 12}}>
				<Select aria-label='选择分校对比题卡' showSearch optionFilterProp='label' style={{minWidth: 220}}
					value={card.group_id} options={comparable.map(cardOption)} onChange={setSelection} />
				<Typography.Text type='secondary'>满分 {card.full_score} 分</Typography.Text>
				{unmatched > 0 && <Typography.Text type='secondary'>{unmatched} 份学校归属待确认，仅计入题卡整体统计</Typography.Text>}
			</Space>
			<Table<Row> key={card.group_id} rowKey='school' dataSource={rows} pagination={false}
				exportable={{filename: cardName(card) + '分校对比'}} scroll={{x: 'max-content'}}
				columns={[
					{title: '学校', dataIndex: 'school', fixed: 'left'},
					...cardMetrics(rows),
				]} />
		</Card>
	);
}

export function ExamScoreOverview({
	projectId,
	detailsFirst,
	renderCard,
	initialGroupId,
	onFocusGroup,
	onOpenAll,
}: {
	projectId: string;
	detailsFirst?: boolean;
	initialGroupId?: string;
	onFocusGroup?: (id?: string) => void;
	onOpenAll?: () => void;
	renderCard?: (card: Row, cards: Row[]) => ReactNode;
}) {
	const [schoolFilter, setSchoolFilter] = useState('');
	const [gradeId, setGradeId] = useState('');
	const [classId, setClassId] = useState('');
	const [focusGroupId, setLocalFocus] = useState(initialGroupId || '');
	useEffect(() => setLocalFocus(initialGroupId || ''), [initialGroupId]);
	const setFocusGroupId = (id: string) => {
		setLocalFocus(id);
		onFocusGroup?.(id || undefined);
	};

	const [includeAbsent, setIncludeAbsent] = useState(false);
	const query = useMemo(() => {
		if (!projectId) {
			return null;
		}

		const params = new URLSearchParams({project_id: projectId, include_absent: String(includeAbsent)});
		if (schoolFilter) {
			params.set('school_tag', schoolFilter);
		}

		if (gradeId) {
			params.set('grade_id', gradeId);
		}

		if (classId) {
			params.set('class_id', classId);
		}

		return '/analysis/project-overview?' + params;
	}, [projectId, schoolFilter, gradeId, classId, includeAbsent]);
	const overview = useResource<OverviewPayload | null>(query, null);
	const data = overview.error ? null : overview.data;
	const filters = data?.filter_options;
	const focused = data?.subjects.find(row => row.group_id === focusGroupId);
	const filtered = !!(schoolFilter || gradeId || classId);

	if (detailsFirst) {
		if (overview.error) {
			return <ErrorNotice error={overview.error} retry={overview.reload} />;
		}

		if (!data) {
			return <Card loading aria-label='正在加载可见科目' />;
		}

		const card = initialGroupId ? data.subjects.find(row => row.group_id === initialGroupId) : data.subjects[0];
		if (!card) {
			return <Empty description={initialGroupId ? '此题卡不在当前可查看范围' : '此考试暂无可查看的科目'} />;
		}

		return renderCard?.(card, data.subjects);
	}

	return (
		<Space direction='vertical' size={12} style={{width: '100%'}}>
			<ErrorNotice error={overview.error} retry={overview.reload} />
			{!initialGroupId && (!data || data.card_count > 0 || filtered) && (
				<details className='score-fold'><summary>筛选范围{filtered ? '（已筛选）' : ''}</summary>
					<Space wrap size={10}>
						<Select allowClear showSearch placeholder='全部学校' aria-label='学校' style={{minWidth: 150}}
							value={schoolFilter || undefined} options={filters?.schools.map(value => ({value, label: value}))}
							onChange={value => {
								setSchoolFilter(value || '');
								setGradeId('');
								setClassId('');
								setFocusGroupId('');
							}} />
						<Select allowClear placeholder='全部年级' aria-label='年级' style={{minWidth: 130}}
							value={gradeId || undefined} options={filters?.grades.map(g => ({value: g.id, label: g.name}))}
							onChange={value => {
								setGradeId(value || '');
								setClassId('');
								setFocusGroupId('');
							}} />
						<Select allowClear showSearch optionFilterProp='label' placeholder='全部班级' aria-label='班级'
							style={{minWidth: 160}} value={classId || undefined}
							options={filters?.classes.map(c => ({value: c.id, label: c.grade ? c.grade + ' · ' + c.name : c.name}))}
							onChange={value => setClassId(value || '')} />
						<Select allowClear showSearch optionFilterProp='label' placeholder='全部科目与题卡' aria-label='科目与题卡'
							style={{minWidth: 210}} value={focused?.group_id} options={data?.subjects.map(cardOption)}
							onChange={value => setFocusGroupId(value || '')} />
						{!focused && (
							<>
								<Checkbox checked={includeAbsent} onChange={e => setIncludeAbsent(e.target.checked)}>缺考按 0 分计入统计</Checkbox>
								<Button onClick={() => void overview.reload()} loading={overview.loading} disabled={!projectId}>刷新</Button>
							</>
						)}
					</Space>
				</details>
			)}
			{initialGroupId && data && !focused
				? <Empty description='此题卡不存在或不在当前可查看范围，请返回考试总览' />
				: focused
					? (
						renderCard
							? renderCard(focused, data?.subjects || [])
							: <SingleSubjectOverview key={focused.group_id} groupId={focused.group_id} title={cardName(focused)}
								includeAbsent={includeAbsent} onIncludeAbsentChange={setIncludeAbsent}
								classIds={classId ? [classId] : undefined} schoolTags={schoolFilter ? [schoolFilter] : undefined}
								onBack={() => setFocusGroupId('')} />
					)
					: data
						? (
							<>
								<details className='score-fold'><summary>考试进度与统计</summary><ExamProgress data={data} filtered={filtered} refresh={() => void overview.reload()} /></details>
								{data.subjects.length > 0 && (
									<Card size='small' title='分科成绩'>
										<div className='results-subject-grid'>
											<article
												className='results-subject-card'
												style={{
													borderColor: 'var(--ant-color-primary-border, #91caff)',
													background: 'var(--ant-color-primary-bg, #f0f7ff)',
												}}
											>
												<div className='results-subject-title'>
													<h3>全科</h3>
													<Tag color={data.unpublished_count ? 'orange' : 'green'}>
														{data.unpublished_count ? `${data.unpublished_count} 张未发布` : '全部已发布'}
													</Tag>
												</div>
												<p>{data.subject_count} 科 · {data.card_count} 张题卡</p>
												<dl className='results-metrics'>
													<div><dt>参考学生</dt><dd>{data.total_summary.records}<small> 人</small></dd></div>
													<div><dt>已结分 / 应考</dt><dd>{data.total_summary.completed} / {data.total_summary.papers}</dd></div>
												</dl>
												<ListActionButton
													type='primary'
													onClick={() => {
														if (onOpenAll) {
															onOpenAll();
														} else {
															window.location.hash = resultViewPath('details', projectId);
														}
													}}
												>
													查看全科成绩
												</ListActionButton>
											</article>
											{data.subjects.map(row => <article key={row.group_id} className='results-subject-card'>
												<div className='results-subject-title'><h3>{row.subject_name}<small>{row.grade_name}</small></h3><Tag color={row.published ? 'green' : 'orange'}>{row.published ? '已发布' : '未发布'}</Tag></div>
												<p>{row.group_name}</p>
												<dl className='results-metrics'><div><dt>平均分</dt><dd>{row.average ?? '—'}<small> / {row.full_score}</small></dd></div><div><dt>已结分 / 应考</dt><dd>{row.completed} / {row.records}</dd></div></dl>
												{Array.isArray(row.section_subtotals) && row.section_subtotals.length > 0 && (
													<dl className='results-metrics' style={{marginTop: -6}}>
														{row.section_subtotals.map((sec: Row) => (
															<div key={sec.key}>
																<dt>{sec.label}均分</dt>
																<dd>{sec.average ?? '—'}<small> / {sec.full_score}</small></dd>
															</div>
														))}
													</dl>
												)}
												<details><summary>更多统计</summary><dl className='results-metrics'>{[['中位数', row.median], ['最高分', row.maximum], ['最低分', row.minimum], ['统计样本', row.analyzed], ['标准差', row.standard_deviation], ['及格率', row.pass_rate == null ? null : row.pass_rate + '%']].map(([label, value]) => <div key={String(label)}><dt>{label}</dt><dd>{value ?? '—'}</dd></div>)}</dl></details>
												<ListActionButton type='primary' onClick={() => setFocusGroupId(row.group_id)}>查看成绩明细</ListActionButton>
											</article>)}
										</div>
									</Card>
								)}
								<details className='results-school-comparison'><summary>分校成绩对比</summary><SchoolComparison data={data} /></details>
							</>
						)
						: !overview.error && <Card loading />}
		</Space>
	);
}
