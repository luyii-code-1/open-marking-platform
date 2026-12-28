import {bjtDateTime, bjtTime} from './beijingTime';
import {useEffect, useState} from 'react';
import {
	Card,
	Checkbox,
	Col,
	Empty,
	Input,
	Progress,
	Row as GridRow,
	Select,
	Space,
	Statistic,
	Typography,
} from 'antd';
import {ArrowLeftOutlined} from '@ant-design/icons';
import {Button} from './Button';
import {Table} from './DataTable';
import {ErrorNotice} from './EntityTable';
import {
	request,
	useResource,
	watchChanges,
	type Row,
} from './api';
import {examPath, examProgressPath, markingPath} from './examNavigation';

type Option = {value: string; label: string};
type Monitor = {rows: Row[]; total: number; summary: Record<string, number>; updated_at: number; project?: Row; subjects?: Option[]; grades?: Option[]; teacher_count?: number};
const blank: Monitor = {
	rows: [], total: 0, summary: {}, updated_at: 0,
};
const changes = new Set(['projects', 'subjects', 'groups', 'templates', 'assignments', 'tasks', 'submissions', 'results', 'review_results', 'review-results', 'review-progress', 'regrade-events', 'exceptions']);
function useMonitor(path: string | null) {
	const data = useResource<Monitor>(path, blank, {live: false, minIntervalMs: 5000, timeoutMs: 20000});
	useEffect(() => {
		if (!path) {
			return;
		}

		const refresh = () => {
			if (!document.hidden && navigator.onLine) {
				void data.reload();
			}
		};

		const timer = window.setInterval(refresh, 15000);
		const stop = watchChanges(roots => {
			if (!roots || roots.some(root => changes.has(root))) {
				refresh();
			}
		});
		window.addEventListener('focus', refresh);
		return () => {
			clearInterval(timer);
			stop();
			window.removeEventListener('focus', refresh);
		};
	}, [path, data.reload]);
	return data;
}

function ProjectSelect({value, onChange, all = false, includeArchived = false}: {value?: string; onChange: (id: string) => void; all?: boolean; includeArchived?: boolean}) {
	const [options, setOptions] = useState<Option[]>([]);
	const [search, setSearch] = useState('');
	const [loading, setLoading] = useState(false),
		[error, setError] = useState('');
	useEffect(() => {
		let active = true;
		const timer = setTimeout(() => {
			setLoading(true);
			setError('');
			void request<{rows: Row[]}>(`/review-monitor/projects?q=${encodeURIComponent(search)}&selected_id=${encodeURIComponent(value || '')}&include_archived=${includeArchived ? 'true' : 'false'}&page_size=200`).then(data => {
				if (active) {
					setOptions(old => [...new Map([
						...old.filter(o => o.value === value),
						...data.rows.map(r => ({value: r.id, label: r.exam_status === 'archived' ? `${r.name}（已归档）` : r.name})),
					].map(o => [o.value, o])).values()]);
				}
			}).catch(failure => {
				if (active) {
					setError((failure as Error).message);
				}
			}).finally(() => {
				if (active) {
					setLoading(false);
				}
			});
		}, 200);
		return () => {
			active = false;
			clearTimeout(timer);
		};
	}, [search, value, includeArchived]);
	return <Select aria-label='考试项目' status={error ? 'error' : undefined} notFoundContent={error || (loading ? '正在加载考试…' : '暂无匹配的考试')} showSearch filterOption={false} loading={loading} allowClear={all} value={value || undefined}
		placeholder={all ? '全部考试' : '选择考试项目'} style={{minWidth: 240, maxWidth: '100%'}} options={options}
		onSearch={setSearch} onChange={id => onChange(id || '')} />;
}

function Totals({values}: {values: [string, number | undefined][]}) {
	return <GridRow gutter={[16, 16]}>{values.map(([title, value]) => <Col key={title} xs={12} sm={8} xl={4}><Statistic title={title} value={value ?? 0} /></Col>)}</GridRow>;
}

function Updated({stamp}: {stamp: number}) {
	return <Typography.Text type='secondary'>每15秒自动更新{stamp ? ` · ${bjtTime(stamp * 1000, {}, 'milliseconds')} 更新` : ''}</Typography.Text>;
}

function Percentage({row}: {row: Row}) {
	return <Space direction='vertical' size={0} style={{minWidth: 130}}><span>{row.completed} / {row.eligible ?? row.total}</span>
		<Progress size='small' percent={row.percent} /></Space>;
}

function QuestionProgress({groupId}: {groupId: string}) {
	const data = useMonitor(`/review-monitor/questions?group_id=${encodeURIComponent(groupId)}`);
	return <><ErrorNotice error={data.error} retry={data.reload} /><Table<Row> rowKey='id' dataSource={data.data.rows} loading={data.loading} pagination={false} scroll={{x: 'max-content'}} columns={[
		{
			title: '题目 / 评分组', dataIndex: 'label', sorter: false, render: (v, r) => <Space>{v}<Typography.Text type='secondary'>v{r.version ?? '—'}</Typography.Text></Space>,
		},
		{
			title: '方式', dataIndex: 'review_mode', sorter: false, render: (v, r) => `${v === 'double' ? '双评' : '单评'}${r.assigned ? '' : ' · 未分配'}`,
		},
		{title: '最终结分 / 有效作答', sorter: false, render: (_, r) => <Percentage row={r} />},
		{title: '已一评', dataIndex: 'first_reviewed', sorter: false},
		{title: '已二评', dataIndex: 'second_reviewed', sorter: false},
		{title: '占用中', dataIndex: 'claimed', sorter: false},
		{title: '待仲裁', dataIndex: 'arbitration_pending', sorter: false},
		{title: '待回评', dataIndex: 'regrade_pending', sorter: false},
	]} locale={{emptyText: '本题卡无需主观评阅或尚未设置题目'}} /></>;
}

export function ExamReviewProgress({projectId, admin = false, onProject, embedded}: {projectId?: string; admin?: boolean; onProject?: (id: string) => void; embedded?: boolean}) {
	const [subject, setSubject] = useState(''),
		[grade, setGrade] = useState(''),
		[showArchived, setShowArchived] = useState(false),
		[page, setPage] = useState(1);
	const [query, setQuery] = useState(''),
		[expanded, setExpanded] = useState<React.Key[]>([]);
	useEffect(() => {
		setSubject('');
		setGrade('');
		setPage(1);
		setExpanded([]);
	}, [projectId]);
	const params = new URLSearchParams({
		project_id: projectId || '', subject_id: subject, grade_id: grade, page: String(page), q: query,
	});
	const data = useMonitor(projectId ? `/review-monitor/progress?${params}` : null),
		summary = data.data.summary;
	function select(id: string) {
		if (onProject) {
			onProject(id);
		} else {
			window.location.hash = examProgressPath(id);
		}
	}

	return <Space direction='vertical' size={16} style={{width: '100%'}}>
		{!embedded && <Space wrap><Button icon={<ArrowLeftOutlined />} onClick={() => {
			window.location.hash = admin ? examPath({projectId}) : markingPath(projectId);
		}}>返回{admin ? '考试项目' : '阅卷中心'}</Button>
		<Typography.Title level={3} style={{margin: 0}}>阅卷进度{data.data.project ? ` · ${data.data.project.name}` : ''}</Typography.Title></Space>}
		<Card><Space wrap>{!embedded && <><ProjectSelect value={projectId} includeArchived={showArchived} onChange={select} /><Checkbox checked={showArchived} onChange={e => setShowArchived(e.target.checked)}>显示已归档</Checkbox></>}
			<Select allowClear aria-label='科目' placeholder='全部科目' value={subject || undefined} options={data.data.subjects || []} style={{minWidth: 130}} onChange={v => {
				setSubject(v || '');
				setPage(1);
				setExpanded([]);
			}} />
			<Select allowClear aria-label='年级' placeholder='全部年级' value={grade || undefined} options={data.data.grades || []} style={{minWidth: 130}} onChange={v => {
				setGrade(v || '');
				setPage(1);
				setExpanded([]);
			}} />
			<Input.Search aria-label='查找题卡' placeholder='查找题卡' allowClear onSearch={v => {
				setQuery(v);
				setPage(1);
				setExpanded([]);
			}} style={{width: 180}} />
			<Button onClick={data.reload} disabled={!projectId} loading={data.loading}>刷新</Button><Updated stamp={data.data.updated_at} /></Space></Card>
		{!projectId
			? <Empty description='选择考试项目查看阅卷进度' />
			: <>
				<ErrorNotice error={data.error} retry={data.reload} />
				<Card><Space wrap size={20} style={{marginBottom: 18}}>
					<Progress type='circle' size={76} percent={summary.percent || 0} strokeColor='#1677ff' />
					<div><Typography.Text strong>全卷结分进度</Typography.Text><br />
						<Typography.Text type='secondary'>{summary.completed || 0} / {summary.eligible || 0} 份有效答卷</Typography.Text>
					</div>
				</Space><Totals values={[
					['应考份次', summary.expected], ['未扫描', summary.unscanned], ['已入库', summary.scanned], ['已结分', summary.completed], ['待评答卷', summary.pending], ['异常暂停', (summary.paused ?? 0) + (summary.scan_exceptions ?? 0)],
				]} /><Space wrap style={{marginTop: 16}}><Typography.Text>待入库 {summary.pending_scan ?? 0}（其中待核查 {summary.scan_exceptions ?? 0}） · 缺考 {summary.absent ?? 0} · 待仲裁 {summary.arbitration_pending ?? 0} · 待回评 {summary.regrade_pending ?? 0}</Typography.Text>
					{!!summary.unknown_roster && <Typography.Text type='warning'>{summary.unknown_roster} 个题卡未配置应考名单</Typography.Text>}</Space>
				<Typography.Paragraph type='secondary' style={{marginBottom: 0, marginTop: 8}}>完成率按已入库、可批阅答卷计算；缺考和异常暂停单列。双评须最终结分，待回评作答计入待评。展开题卡查看题目进度。</Typography.Paragraph></Card>
				<Card><Table<Row> rowKey='id' dataSource={data.data.rows} loading={data.loading} scroll={{x: 'max-content'}}
					pagination={{
						current: page, pageSize: 50, total: data.data.total, showSizeChanger: false, onChange: p => {
							setPage(p);
							setExpanded([]);
						},
					}}
					expandable={{expandedRowKeys: expanded, onExpandedRowsChange: keys => setExpanded([...keys]), expandedRowRender: (row, _index, _indent, isExpanded) => isExpanded ? <QuestionProgress key={row.id} groupId={row.id} /> : null}}
					columns={[
						{title: '科目', dataIndex: 'subject_name', sorter: false},
						{title: '年级', dataIndex: 'grade_name', sorter: false},
						{title: '题卡', dataIndex: 'name', sorter: false},
						{
							title: '应考', dataIndex: 'expected', sorter: false, render: v => v ?? '未配置',
						},
						{
							title: '未扫描', dataIndex: 'unscanned', sorter: false, render: v => v ?? '—',
						},
						{title: '已入库', dataIndex: 'scanned', sorter: false},
						{title: '已结分 / 有效答卷', sorter: false, render: (_, r) => <Percentage row={r} />},
						{title: '待评', dataIndex: 'pending', sorter: false},
						{title: '缺考', dataIndex: 'absent', sorter: false},
						{title: '待入库', dataIndex: 'pending_scan', sorter: false},
						{title: '异常暂停', sorter: false, render: (_, r) => (r.paused || 0) + (r.scan_exceptions || 0)},
						{
							title: '发布', dataIndex: 'published', sorter: false, render: v => v ? '已发布' : '未发布',
						},
					]} /></Card></>}
	</Space>;
}

export function ReviewStatistics() {
	const [project, setProject] = useState(''),
		[showArchived, setShowArchived] = useState(false),
		[days, setDays] = useState(1),
		[query, setQuery] = useState(''),
		[page, setPage] = useState(1);
	const params = new URLSearchParams({
		project_id: project, days: String(days), q: query, page: String(page),
	});
	const data = useMonitor(`/review-monitor/statistics?${params}`),
		summary = data.data.summary;
	return <Space direction='vertical' size={16} style={{width: '100%'}}>
		<Card><Space wrap><ProjectSelect value={project} includeArchived={showArchived} all onChange={v => {
			setProject(v);
			setPage(1);
		}} />
		<Checkbox checked={showArchived} onChange={e => {
			const next = e.target.checked;
			setShowArchived(next);
			if (!next && project) {
				setProject('');
				setPage(1);
			}
		}}>显示已归档</Checkbox>
		<Select aria-label='阅卷统计时段' value={days} options={[{value: 1, label: '今日（北京时间）'}, {value: 7, label: '近7天'}, {value: 30, label: '近30天'}, {value: 0, label: '累计'}]} onChange={v => {
			setDays(v);
			setPage(1);
		}} style={{minWidth: 160}} />
		<Input.Search aria-label='查找阅卷教师' placeholder='教师姓名 / 账号' allowClear onSearch={v => {
			setQuery(v);
			setPage(1);
		}} style={{width: 200}} />
		<Button onClick={data.reload} loading={data.loading}>刷新</Button><Updated stamp={data.data.updated_at} /></Space></Card>
		<ErrorNotice error={data.error} retry={data.reload} />
		<Card><Totals values={[
			['参与教师', data.data.teacher_count], ['评分操作', summary.operations], ['当前有效评阅', summary.effective], ['有效仲裁', summary.arbitration], ['改分操作', summary.changes], ['恢复操作', summary.restores],
		]} /><Typography.Paragraph type='secondary' style={{marginBottom: 0, marginTop: 12}}>评分操作按实际操作者计数，改分和恢复可重复计次；有效评阅按任务归属计一次，日期取最近评分时间，双评各计一次。下列待回评、异常暂停和已作废为当前数量。</Typography.Paragraph></Card>
		<Card><Table<Row> rowKey='id' dataSource={data.data.rows} loading={data.loading} scroll={{x: 'max-content'}}
			pagination={{
				current: page, pageSize: 50, total: data.data.total, showSizeChanger: false, onChange: setPage,
			}} columns={[
				{title: '教师', dataIndex: 'name', sorter: false},
				{title: '账号', dataIndex: 'username', sorter: false},
				{title: '评分操作', dataIndex: 'operations', sorter: false},
				{title: '当前有效评阅', dataIndex: 'effective', sorter: false},
				{title: '有效仲裁', dataIndex: 'arbitration', sorter: false},
				{title: '改分', dataIndex: 'changes', sorter: false},
				{title: '恢复', dataIndex: 'restores', sorter: false},
				{title: '待回评', dataIndex: 'regrade_pending', sorter: false},
				{title: '异常暂停', dataIndex: 'paused', sorter: false},
				{title: '已作废', dataIndex: 'invalidated', sorter: false},
				{
					title: '最近评分（北京）', dataIndex: 'last_scored_at', sorter: false, render: v => v ? bjtDateTime(v) : '—',
				},
			]} /></Card>
	</Space>;
}
