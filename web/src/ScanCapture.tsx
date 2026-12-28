import {useEffect, useState} from 'react';
import {
	Alert,
	App,
	Card,
	Checkbox,
	Empty,
	InputNumber,
	Modal,
	Popconfirm,
	Select,
	Space,
	Statistic,
	Tag,
	Typography,
	Upload,
} from 'antd';
import {Table} from './DataTable';
import {ArrowLeftOutlined, ReloadOutlined, UploadOutlined} from '@ant-design/icons';
import {Button} from './Button';
import {ListActionButton, ListActionGroup} from './ListActions';
import {TagPicker} from './TagPicker';
import {
	describeStatus,
	download,
	request,
	send,
	useResource,
	type Row,
} from './api';
import {HierarchyPicker} from './HierarchyPicker';
import {ErrorNotice} from './EntityTable';
import {FullscreenSheetModal} from './LazySheetModal';
import {
	cardScopeLabel,
	examPath,
	groupGradeIds,
	readLocation,
	unassignedGrade,
} from './examNavigation';
import {rowNavigation} from './rowNavigation';

export function ScanCapture({groupId, selectedGroup: externalGroup, onGroupChange, selectedBatch: externalBatch, onBatchChange, onOpenCorrection}: {groupId?: string; selectedGroup?: string; onGroupChange?: (id: string) => void; selectedBatch?: string; onBatchChange?: (id: string) => void; onOpenCorrection?: (batchId: string) => void}) {
	const {message} = App.useApp(),
		[chosenGroup, setChosenGroup] = useState(externalGroup || ''),
		group = groupId || (externalGroup ?? chosenGroup);
	const projects = useResource<Row[]>('/projects', []),
		groups = useResource<Row[]>('/groups', []),
		subjects = useResource<Row[]>('/subjects', []);
	const batches = useResource<Row[]>(group ? `/scan-batches?group_id=${encodeURIComponent(group)}` : '/scan-batches', []);
	const grades = useResource<Row[]>('/grades', []);
	const [localBatch, setLocalBatch] = useState(externalBatch || ''),
		selectedId = externalBatch ?? localBatch,
		[status, setStatus] = useState<string>(),
		[showArchived, setShowArchived] = useState(false),
		[saving, setSaving] = useState(false);
	const [gradeScope, setGradeScope] = useState<{groupId: string; gradeId: string}>();
	const [createOpen, setCreateOpen] = useState(false),
		[createGrade, setCreateGrade] = useState('');
	function setGroup(id: string) {
		setChosenGroup(id);
		setGradeScope(undefined);
		onGroupChange?.(id);
	}

	function setSelected(id: string) {
		setLocalBatch(id);
		onBatchChange?.(id);
	}

	const selected = batches.data.find(b => b.id === selectedId),
		pages = useResource<Row[]>(selectedId ? `/scan-batches/${selectedId}/pages` : null, []);
	const [side, setSide] = useState('front'),
		[sequence, setSequence] = useState(1),
		[preview, setPreview] = useState<Row | null>(null);
	const currentGroup = groups.data.find(g => g.id === group);
	const currentSubject = subjects.data.find(s => s.id === currentGroup?.subject_id);
	const currentProject = projects.data.find(p => p.id === currentSubject?.project_id);
	const workflow = useResource<Row>(group ? `/groups/${group}/workflow` : null, {} as Row),
		templates = useResource<Row[]>('/templates', []);
	const pageRows = pages.data.filter(p => p.batch_id === selectedId);
	const selectedGroup = groups.data.find(g => g.id === selected?.group_id),
		selectedSubject = subjects.data.find(s => s.id === selectedGroup?.subject_id);
	const closed = !!selectedGroup?.frozen || selected?.status === 'paired';
	const readOnly = closed || selected?.status === 'frozen';
	const hasPageExceptions = pageRows.some(p => ['error', 'exception', 'quarantined', 'needs_review'].includes(p.status));
	const scanTemplate = templates.data.find(t => t.id === (selected?.template_id || currentGroup?.template_id));
	const anonymous = !!(selectedGroup || currentGroup)?.statistics_group || scanTemplate?.candidate_enabled === false;
	const statistics = !!(selectedGroup || currentGroup)?.statistics_mode || currentProject?.category === 'statistics' || anonymous;
	const gradeIds = statistics && currentGroup ? groupGradeIds(currentGroup) : [];
	const requestedGrade = gradeScope?.groupId === group ? gradeScope.gradeId : '';
	const selectedGrade = gradeIds.includes(requestedGrade) ? requestedGrade : '';
	const gradeName = (id: string) => grades.data.find(g => g.id === id)?.name || '';
	const batchGradeName = (row: Row) => row.statistics_grade_name || gradeName(row.statistics_grade_id);
	const archivedProjectIds = new Set(projects.data.filter(p => p.exam_status === 'archived').map(p => String(p.id)));
	const archivedGroupIds = new Set(
		groups.data
			.filter(g => {
				const subj = subjects.data.find(s => s.id === g.subject_id);
				return Boolean(subj && archivedProjectIds.has(String(subj.project_id)));
			})
			.map(g => String(g.id)),
	);
	const workflowBatches = new Map<string, Row>((workflow.data.batches || []).map((b: Row) => [b.id, b]));
	const rows = batches.data
		.map(b => ({...b, ...workflowBatches.get(b.id)}))
		.filter(b =>
			(!group || b.group_id === group)
			&& (!status || b.status === status)
			&& (!selectedGrade || b.statistics_grade_id === selectedGrade)
			&& (groupId || showArchived || !archivedGroupIds.has(String(b.group_id)) || b.group_id === group || b.id === selectedId),
		);
	const label = (id: string) => cardScopeLabel(groups.data.find(g => g.id === id), subjects.data, projects.data, grades.data);
	const routeLocation = readLocation(window.location.hash);
	const routeBatchId = groupId && routeLocation.groupId === groupId ? routeLocation.correction?.batchId : undefined;
	useEffect(() => {
		if (routeBatchId && !selectedId && batches.data.some(b => b.id === routeBatchId)) {
			setSelected(routeBatchId);
		}
	}, [routeBatchId, batches.data, selectedId]);
	useEffect(() => {
		if (!pages.loading) {
			setSequence(Math.max(0, ...pageRows.filter(p => p.side === side).map(p => p.sequence)) + 1);
		}
	}, [selectedId, side, pages.data, pages.loading]);
	function openImport() {
		if (gradeIds.length > 1) {
			setCreateGrade('');
			setCreateOpen(true);
		} else {
			void create(gradeIds[0] || '');
		}
	}

	async function create(gradeId: string) {
		setSaving(true);
		try {
			const batch = await send<Row>('/scan-batches', {group_id: groupId || group, back_order: 'same', ...(gradeIds.includes(gradeId) ? {statistics_grade_id: gradeId} : {})});
			await batches.reload();
			setCreateOpen(false);
			setSelected(batch.id);
		} catch (e) {
			message.error((e as Error).message);
		} finally {
			setSaving(false);
		}
	}

	async function pair() {
		setSaving(true);
		try {
			await send(`/scan-batches/${selectedId}/pair`);
			await Promise.all([pages.reload(), batches.reload(), workflow.reload()]);
			message.success('配对已确认，答卷已入库');
		} catch (e) {
			message.error((e as Error).message);
		} finally {
			setSaving(false);
		}
	}

	async function finishEmpty() {
		setSaving(true);
		try {
			await send(`/scan-batches/${selectedId}/finish-empty`, {confirm: true});
			await Promise.all([batches.reload(), workflow.reload()]);
			message.success('空记录已标记完成');
		} catch (e) {
			message.error((e as Error).message);
		} finally {
			setSaving(false);
		}
	}

	async function discardUnadmitted() {
		setSaving(true);
		try {
			const res = await send<{excluded_pages?: number}>(`/scan-batches/${selectedId}/discard-unadmitted`, {confirm: true});
			await Promise.all([pages.reload(), batches.reload(), workflow.reload()]);
			message.success(`已排除 ${res.excluded_pages ?? 0} 个未入库页面并结束该记录，请按需重扫`);
		} catch (e) {
			message.error((e as Error).message);
		} finally {
			setSaving(false);
		}
	}

	async function upload(file: File, pendingReview = false) {
		const body = new FormData();
		body.append('file', file);
		body.append('capture_id', crypto.randomUUID());
		body.append('side', side);
		body.append('sequence', String(sequence));
		setSaving(true);
		if (pendingReview) {
			body.append('pending_review', 'true');
		}

		try {
			await request(`/scan-batches/${selectedId}/pages`, {method: 'POST', body});
			await Promise.all([pages.reload(), batches.reload()]);
			message.success(pendingReview ? '原图已上传云端，等待核查' : '页面已上传');
		} catch (e) {
			message.error((e as Error).message);
		} finally {
			setSaving(false);
		}

		return false;
	}

	const activePages = pageRows.filter(p => !p.excluded && !p.superseded);
	const hasAdmittedPages = activePages.some(p => p.admitted || p.linked_submission_id);
	const frontCount = activePages.filter(p => p.side === 'front').length;
	const backCount = activePages.filter(p => p.side === 'back').length;
	const recordTitle = (row: Row) => `记录 ${row.id.slice(0, 8)}`;
	return <Space direction='vertical' size={12} style={{width: '100%'}}>
		<ErrorNotice error={projects.error || groups.error || subjects.error || grades.error || batches.error} retry={batches.reload}/>
		{!selected
			? <Card title={<Space wrap>扫描记录{gradeIds.map(id => gradeName(id) && <Tag color='blue' key={id}>{gradeName(id)}</Tag>)}</Space>} extra={<Space wrap><Button onClick={() => download(`/exports/scans?${new URLSearchParams({...group ? {group_id: group} : {}, ...selectedGrade ? {statistics_grade_id: selectedGrade} : {}, ...status ? {status} : {}})}`, '扫描记录.csv').catch(e => message.error(e.message))}>导出记录</Button><Button icon={<ReloadOutlined/>} onClick={batches.reload}>刷新</Button><Button type='primary' disabled={saving || !currentGroup || !currentProject || !!currentGroup.frozen} loading={saving && !createOpen} onClick={openImport}>导入扫描图像</Button></Space>}>
				<div className='scan-filters'>{!groupId && <HierarchyPicker value={group} grades={grades.data} allowClear statisticsUnits includeArchived={showArchived} showArchivedToggle={false} onChange={setGroup}/>}
					{!groupId && (archivedGroupIds.size > 0 || showArchived) && <Checkbox checked={showArchived} onChange={e => {
						const next = e.target.checked;
						setShowArchived(next);
						if (!next && group && archivedGroupIds.has(group)) {
							setGroup('');
						}
					}}>显示已归档</Checkbox>}
					{!!gradeIds.length && <TagPicker compact allowClear aria-label='扫描年级' clearLabel='全部年级' value={selectedGrade} disabled={saving}
						options={gradeIds.map(id => ({value: id, label: gradeName(id) || '年级'}))} onChange={id => setGradeScope({groupId: group, gradeId: id || ''})}/>}
					<TagPicker compact allowClear clearLabel='全部状态' value={status} onChange={setStatus} options={['front', 'frozen', 'paired'].map(value => ({value, label: describeStatus(value)}))}/></div>
				<Table rowKey='id' dataSource={rows} loading={batches.loading} onRow={row => rowNavigation(() => setSelected(row.id), recordTitle(row))} pagination={{defaultPageSize: 50, showSizeChanger: true}} scroll={{x: 'max-content'}} columns={[
					{title: '扫描记录', dataIndex: 'id', render: (_, row: Row) => <Button type='link' onClick={() => setSelected(row.id)}>{row.id.slice(0, 8)}</Button>},
					...!groupId ? [{title: '题卡', dataIndex: 'group_id', render: label}] : [],
					...(statistics || rows.some(row => row.statistics_grade_id) ? [{title: '批次年级', render: (_: unknown, row: Row) => batchGradeName(row) || (statistics ? (row.statistics_grade_id ? '历史年级' : '单位合计') : '—')}] : []),
					{
						title: '固定版式', render: (_: unknown, row: Row) => {
							const t = templates.data.find(t => t.id === row.template_id);
							return t?.name || '正式版式';
						},
					},
					{title: '服务端已接收', dataIndex: 'received_pages', render: v => v === undefined ? '—' : `${v} 页`},
					{title: '识读中 / 异常', render: (_: unknown, row: Row) => row.processing_pages === undefined ? '—' : `${row.processing_pages} / ${row.exception_pages}`},
					{title: '已入库页数', dataIndex: 'linked_pages', render: v => v ?? '—'},
					{
						title: '处理状态', dataIndex: 'status', render: (v, row: Row) => {
							const unpaired = (row.received_pages || 0) - (row.linked_pages || 0);
							return <Space size={4} wrap><Tag color={v === 'paired' ? 'green' : v === 'frozen' ? 'orange' : 'blue'}>{v === 'paired' ? '已完成' : v === 'frozen' ? '待核查' : '接收与配页中'}</Tag>{v !== 'paired' && unpaired > 0 && !(row.exception_pages > 0) && <Tag color='gold'>待核对入库 ({unpaired}页)</Tag>}</Space>;
						},
					},
					{title: '操作', className: 'row-actions', render: (_: unknown, row: Row) => <ListActionGroup><ListActionButton onClick={() => setSelected(row.id)}>{row.status === 'paired' ? '查看记录' : row.status === 'frozen' ? '查看异常' : '续扫 / 配页'}</ListActionButton>{row.status !== 'paired' && onOpenCorrection && <ListActionButton onClick={() => onOpenCorrection(row.id)}>答题卡纠错台</ListActionButton>}</ListActionGroup>},
				]}/>
			</Card>
			: <Card title={<Space><Button icon={<ArrowLeftOutlined/>} disabled={saving} onClick={() => setSelected('')}>扫描记录</Button><span>{recordTitle(selected)}</span><Tag>{describeStatus(selected.status)}</Tag></Space>} extra={<Space wrap><Button onClick={() => {
				void pages.reload();
				void batches.reload();
				void workflow.reload();
			}}>刷新批次状态</Button>{onOpenCorrection && <Button onClick={() => onOpenCorrection(selected.id)}>前往答题卡纠错台</Button>}{!readOnly && !activePages.length && <Popconfirm title='确认该记录无需接收页面？' description={statistics ? '结束该记录的页面接收。' : '结束空记录后不再阻塞成绩发布。'} onConfirm={finishEmpty}><Button loading={saving}>结束空记录</Button></Popconfirm>}{!closed && !!activePages.length && !hasAdmittedPages && <Popconfirm title='确认放弃此未入库批次并重扫？' description='将把当前批次中所有未入库页面标记为已排除（保留原图记录）并结束该批次，不再阻塞成绩发布。' onConfirm={discardUnadmitted}><Button danger loading={saving}>放弃未入库页并结束</Button></Popconfirm>}{!readOnly && !!activePages.length && <Popconfirm title='确认当前页面数量与正反面顺序正确？' description={anonymous ? '确认后的每张完整题卡计为一份。' : '确认后配对并关联考生入库。'} onConfirm={pair}><Button type='primary' loading={saving}>确认配对并入库</Button></Popconfirm>}</Space>}>
				<Space direction='vertical' size={12} style={{width: '100%'}}>
					<Space wrap><Typography.Text>{label(selected.group_id)}</Typography.Text>{batchGradeName(selected) && <Tag>{batchGradeName(selected)}</Tag>}<Typography.Text type='secondary'>背面{selected.back_order === 'reverse' ? '逆序' : '同序'}</Typography.Text></Space>
					<ErrorNotice error={pages.error} retry={pages.reload}/>
					{selectedGroup?.frozen && <Alert type='info' showIcon message={statistics ? '统计收集已结束，当前记录只读。' : '该题卡成绩已发布，当前记录只读。如需更正页面或补扫，请先发起成绩复核。'} action={!anonymous && selectedSubject && <Button href={examPath({
						projectId: selectedSubject.project_id, subjectId: selectedSubject.id, gradeId: selectedGroup.grade_id || unassignedGrade, groupId: selectedGroup.id, section: 'results',
					})}>{statistics ? '查看统计结果' : '前往成绩复核'}</Button>}/>}
					{!selectedGroup?.frozen && (selected.status === 'frozen' || hasPageExceptions) && <Alert type='warning' showIcon message='当前记录存在异常页面或处于待核查状态' description={anonymous ? '请在「答题卡纠错台」中核对选项、定位或排除异常页。' : '请在「答题卡纠错台」中核对考号、执行人工四点定位或排除异常页，恢复批次后再确认配对入库。'} action={onOpenCorrection && <Button type='primary' onClick={() => onOpenCorrection(selected.id)}>前往答题卡纠错台处理当前记录</Button>}/>}
					<div className='stat-grid'><Statistic title='正面页数' value={frontCount}/><Statistic title='背面页数' value={backCount}/><Statistic title='异常页面' value={pageRows.filter(p => ['error', 'exception', 'quarantined', 'needs_review'].includes(p.status)).length}/></div>
					{!closed && <div className='scan-filters'><Typography.Text strong>导入扫描图片</Typography.Text><TagPicker compact value={side} disabled={saving} onChange={v => v && setSide(v)} options={[{label: '正面', value: 'front'}, ...(templates.data.find(t => t.id === selected.template_id)?.sides === 1 ? [] : [{label: '背面', value: 'back'}])]}/><InputNumber disabled={saving} min={1} value={sequence} onChange={v => setSequence(v || 1)} addonBefore='序号'/>{!readOnly && <Upload accept='image/*' disabled={saving} showUploadList={false} beforeUpload={file => upload(file)}><Button icon={<UploadOutlined/>} loading={saving}>上传页面</Button></Upload>}<Upload accept='image/*' disabled={saving} showUploadList={false} beforeUpload={file => upload(file, true)}><Button icon={<UploadOutlined/>} loading={saving}>上传云端待处理</Button></Upload></div>}
					<Table rowKey='id' dataSource={pageRows} loading={pages.loading} columns={[{title: '面', dataIndex: 'side', render: v => v === 'back' ? '背面' : '正面'}, {title: '序号', dataIndex: 'sequence'}, ...(!anonymous ? [{title: '准考证号', dataIndex: 'candidate_number', render: (v: string) => v || '未识别'}] : []), {title: '状态', dataIndex: 'status', render: (v, row: Row) => <Tag color={row.excluded ? undefined : row.admitted ? 'green' : row.cloud_review_pending || ['error', 'exception', 'quarantined', 'needs_review'].includes(v) ? 'orange' : 'blue'}>{row.excluded ? '已排除' : row.admitted ? '已入库' : row.cloud_review_pending ? '已上传待核对' : v === 'recognized' ? '已上传 · 待入库' : describeStatus(v)}</Tag>}, {title: '操作', className: 'row-actions', render: (_, row) => <ListActionGroup><ListActionButton onClick={() => setPreview(row)}>查看原图</ListActionButton>{!row.admitted && !row.excluded && !closed && onOpenCorrection && <ListActionButton onClick={() => onOpenCorrection(selected.id)}>核对与更正</ListActionButton>}</ListActionGroup>}]}/>
				</Space>
			</Card>}

		<Modal title='新建扫描批次' open={createOpen} confirmLoading={saving} okText='新建并导入' onCancel={() => !saving && setCreateOpen(false)} onOk={() => create(createGrade)}>
			<Space direction='vertical' style={{width: '100%'}}>
				<Typography.Text>批次年级（选填）</Typography.Text>
				<Select aria-label='批次年级（选填）' value={createGrade} disabled={saving} style={{width: '100%'}} onChange={setCreateGrade}
					options={[{value: '', label: '单位合计'}, ...gradeIds.map(id => ({value: id, label: gradeName(id) || '年级'}))]}/>
			</Space>
		</Modal>
		<FullscreenSheetModal
			open={!!preview}
			title={preview ? `扫描原图 · ${preview.side === 'back' ? '背面' : '正面'} · 序号 ${preview.sequence ?? ''}` : '扫描原图'}
			pages={preview?.image_url
				? [{
					key: preview.id,
					label: preview.side === 'back' ? '背面' : '正面',
					src: preview.image_url,
					side: preview.side,
					geometry: preview.osd_geometry,
					osd: preview.recognition_osd,
					candidateNumber: preview.candidate_number,
					selections: preview.selections,
				}]
				: []}
			onClose={() => setPreview(null)}
		/>
	</Space>;
}
