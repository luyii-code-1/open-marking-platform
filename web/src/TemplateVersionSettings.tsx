import {bjtDateTime} from './beijingTime';
import {useCallback, useEffect, useState} from 'react';
import {
	CopyOutlined,
	DeleteOutlined,
	DownloadOutlined,
	HistoryOutlined,
	ReloadOutlined,
	RollbackOutlined,
} from '@ant-design/icons';
import {
	App,
	Card,
	Col,
	Form,
	Input,
	InputNumber,
	Popconfirm,
	Popover,
	Row,
	Select,
	Space,
	Statistic,
	Switch,
	Table,
	Tag,
	Typography,
} from 'antd';
import {request, requestBlob, send} from './api';
import {Button} from './Button';
import {ErrorNotice} from './ErrorNotice';
import {
	VERSION_BRANCH_META,
	formatReleaseBadge,
	normalizeSnapshotBranch,
	type ReleaseExportEntry,
	type ReleaseStateSummary,
	type VersionBranch,
} from './templateWorkflow';
import {useUnsavedChanges} from './useNavigation';

const {Text} = Typography;

type VersionSettings = {
	pdf_stamp_enabled: boolean;
	record_pdf_export_snapshot: boolean;
	max_auto_snapshots_per_target: number;
	pdf_stamp_prefix: string;
};

type SnapshotStats = {
	total: number;
	draft?: number;
	release?: number;
	merge_release?: number;
	fork?: number;
	export_pdf: number;
	publish: number;
	manual: number;
	save: number;
	other: number;
};

type GlobalSnapshotItem = {
	id: string;
	version_code?: string;
	branch?: string;
	scope: 'template' | 'teacher';
	target_id: string;
	group_id?: string | null;
	version_number: number;
	label?: string;
	trigger: string;
	actor_name?: string;
	created_at?: number;
	name?: string;
	paper?: string;
	sides?: number;
	question_count?: number;
	total_points?: number;
	project_name?: string;
	subject_name?: string;
	group_name?: string;
	target_status?: string;
	target_exists?: boolean;
	review_status?: string | null;
	status_label?: string;
	revision?: number | null;
	export_count?: number;
	last_exported_at?: number | null;
	last_exported_by_name?: string;
	export_history?: ReleaseExportEntry[];
	release_state?: ReleaseStateSummary | null;
};

const DEFAULT_SETTINGS: VersionSettings = {
	pdf_stamp_enabled: true,
	record_pdf_export_snapshot: true,
	max_auto_snapshots_per_target: 50,
	pdf_stamp_prefix: '',
};

const TRIGGER_META: Record<string, {label: string; color: string}> = {
	merge_release: {label: '发布合并', color: 'green'},
	fork: {label: 'Fork 修订', color: 'orange'},
	manual: {label: '手动保存', color: 'blue'},
	branch: {label: 'Fork 修订', color: 'orange'},
	checkout: {label: '检出恢复', color: 'geekblue'},
	save: {label: '自动保存', color: 'default'},
	export_pdf: {label: '导出记录', color: 'purple'},
	publish: {label: '审查发布', color: 'green'},
	submit: {label: '推送审核', color: 'cyan'},
	approve: {label: '审核通过', color: 'cyan'},
	adopt: {label: '采用到考试', color: 'geekblue'},
	restore_backup: {label: '切换前保护', color: 'gold'},
};

const TARGET_STATUS_LABEL: Record<string, string> = {
	draft: '草稿',
	published: '已发布',
	superseded: '已替代',
	submitted: '待审核',
	reviewing: '审核中',
	approved: '已审核',
	rejected: '已退回',
};

function formatTime(ts?: number | null): string {
	return ts ? bjtDateTime(ts, {second: undefined}) : '—';
}

function displayCode(item: GlobalSnapshotItem): string {
	return item.version_code || item.id.replace(/-/g, '').slice(0, 8).toUpperCase();
}

export default function TemplateVersionSettings() {
	const {message} = App.useApp();

	const [savedSettings, setSavedSettings] = useState<VersionSettings | null>(null);
	const [draft, setDraft] = useState<VersionSettings>(DEFAULT_SETTINGS);
	const [stats, setStats] = useState<SnapshotStats | null>(null);
	const [settingsLoading, setSettingsLoading] = useState(true);
	const [settingsError, setSettingsError] = useState('');
	const [saving, setSaving] = useState(false);
	const [pruning, setPruning] = useState(false);

	const [query, setQuery] = useState('');
	const [appliedQuery, setAppliedQuery] = useState('');
	const [scopeFilter, setScopeFilter] = useState('');
	const [branchFilter, setBranchFilter] = useState<'' | VersionBranch>('');
	const [triggerFilter, setTriggerFilter] = useState('');
	const [page, setPage] = useState(1);
	const [pageSize, setPageSize] = useState(20);
	const [items, setItems] = useState<GlobalSnapshotItem[]>([]);
	const [total, setTotal] = useState(0);
	const [listLoading, setListLoading] = useState(false);
	const [listError, setListError] = useState('');
	const [busyId, setBusyId] = useState('');

	const dirty =
		!!savedSettings
		&& (draft.pdf_stamp_enabled !== savedSettings.pdf_stamp_enabled
			|| draft.record_pdf_export_snapshot !== savedSettings.record_pdf_export_snapshot
			|| draft.max_auto_snapshots_per_target !== savedSettings.max_auto_snapshots_per_target
			|| draft.pdf_stamp_prefix.trim() !== savedSettings.pdf_stamp_prefix);

	useUnsavedChanges(dirty);

	const loadSettings = useCallback(async () => {
		setSettingsLoading(true);
		setSettingsError('');
		try {
			const res = await request<{settings: VersionSettings; stats: SnapshotStats}>(
				'/system/template-versions/settings',
				{cache: 'no-store'},
			);
			setSavedSettings(res.settings);
			setDraft(res.settings);
			setStats(res.stats);
		} catch (e) {
			setSettingsError((e as Error).message);
		} finally {
			setSettingsLoading(false);
		}
	}, []);

	const loadSnapshots = useCallback(async () => {
		setListLoading(true);
		setListError('');
		try {
			const params = new URLSearchParams();
			if (appliedQuery.trim()) {
				params.set('q', appliedQuery.trim());
			}

			if (scopeFilter) {
				params.set('scope', scopeFilter);
			}

			if (branchFilter) {
				params.set('branch', branchFilter);
			}

			if (triggerFilter) {
				params.set('trigger', triggerFilter);
			}

			params.set('limit', String(pageSize));
			params.set('offset', String((page - 1) * pageSize));
			const res = await request<{items: GlobalSnapshotItem[]; total: number}>(
				`/system/template-versions/snapshots?${params.toString()}`,
				{cache: 'no-store'},
			);
			setItems(Array.isArray(res.items) ? res.items : []);
			setTotal(Number(res.total || 0));
		} catch (e) {
			setListError((e as Error).message);
		} finally {
			setListLoading(false);
		}
	}, [appliedQuery, scopeFilter, branchFilter, triggerFilter, page, pageSize]);

	useEffect(() => {
		void loadSettings();
	}, [loadSettings]);

	useEffect(() => {
		void loadSnapshots();
	}, [loadSnapshots]);

	async function handleSaveSettings() {
		if (!dirty || saving) {
			return;
		}

		setSaving(true);
		setSettingsError('');
		try {
			const payload: VersionSettings = {
				...draft,
				pdf_stamp_prefix: draft.pdf_stamp_prefix.trim(),
			};
			const res = await send<{settings: VersionSettings; stats: SnapshotStats}>(
				'/system/template-versions/settings',
				payload,
				'PUT',
			);
			setSavedSettings(res.settings);
			setDraft(res.settings);
			setStats(res.stats);
			message.success('题卡版本与导出标识设置已保存');
		} catch (e) {
			setSettingsError((e as Error).message);
		} finally {
			setSaving(false);
		}
	}

	async function handlePruneOldSaves() {
		if (pruning) {
			return;
		}

		setPruning(true);
		try {
			const res = await send<{deleted: number}>('/system/template-versions/snapshots/prune', {
				older_than_days: 30,
				include_manual: false,
			});
			message.success(`已清理 ${res.deleted} 条 30 天前的自动保存记录`);
			await Promise.all([loadSettings(), loadSnapshots()]);
		} catch (e) {
			message.error((e as Error).message);
		} finally {
			setPruning(false);
		}
	}

	async function handleDownloadPdf(item: GlobalSnapshotItem) {
		if (busyId) {
			return;
		}

		setBusyId(item.id);
		try {
			const blob = await requestBlob(`/system/template-versions/snapshots/${item.id}/pdf?inline=1`);
			const url = URL.createObjectURL(blob);
			window.open(url, '_blank', 'noopener,noreferrer');
			setTimeout(() => URL.revokeObjectURL(url), 120000);
			message.info('已在新标签页打开快照 PDF 预览');
		} catch (e) {
			message.error((e as Error).message);
		} finally {
			setBusyId('');
		}
	}

	async function handleRestore(item: GlobalSnapshotItem) {
		if (busyId) {
			return;
		}

		setBusyId(item.id);
		try {
			const res = await send<{mode: string; template?: {name?: string}; teacher_template?: {name?: string}}>(
				`/system/template-versions/snapshots/${item.id}/restore`,
				{},
			);
			const code = displayCode(item);
			const targetName = res.teacher_template?.name || res.template?.name || item.name;
			message.success(`已将 #${code} 恢复至「${targetName}」`);

			await Promise.all([loadSettings(), loadSnapshots()]);
		} catch (e) {
			message.error((e as Error).message);
		} finally {
			setBusyId('');
		}
	}

	async function handleDelete(item: GlobalSnapshotItem) {
		if (busyId) {
			return;
		}

		setBusyId(item.id);
		try {
			await send(`/system/template-versions/snapshots/${item.id}`, undefined, 'DELETE');
			message.success(`已删除版本记录 #${displayCode(item)}`);
			await Promise.all([loadSettings(), loadSnapshots()]);
		} catch (e) {
			message.error((e as Error).message);
		} finally {
			setBusyId('');
		}
	}

	async function copyCode(code: string) {
		try {
			await navigator.clipboard.writeText(code);
			message.success(`已复制标识码 ${code}`);
		} catch {
			message.info(`标识码：${code}`);
		}
	}

	const stampPreview = [
		draft.pdf_stamp_prefix.trim(),
		'r2v3-a1b2c3d4',
	]
		.filter(Boolean)
		.join('-');

	const releaseCount = stats ? (stats.release ?? stats.publish) : 0;
	const draftCount = stats ? (stats.draft ?? (stats.save + stats.manual)) : 0;

	return (
		<Space direction='vertical' size={16} style={{width: '100%'}}>
			<Card
				title={
					<Space size={8}>
						<HistoryOutlined />
						<span>PDF 导出标识与版本留存策略</span>
					</Space>
				}
				loading={settingsLoading}
				extra={
					<Popconfirm
						title='清理 30 天前的自动保存草稿？'
						description='仅清理自动保存记录；发布版本与手动保存点均会保留。'
						okText='确认清理'
						cancelText='取消'
						onConfirm={() => void handlePruneOldSaves()}
					>
						<Button size='small' loading={pruning}>
							清理旧自动保存
						</Button>
					</Popconfirm>
				}
			>
				<ErrorNotice error={settingsError} retry={loadSettings} />
				{stats && (
					<Row gutter={16} style={{marginBottom: 16}}>
						<Col xs={12} sm={6}>
							<Statistic title='版本记录总数' value={stats.total} />
						</Col>
						<Col xs={12} sm={6}>
							<Statistic title='发布分支' value={releaseCount} valueStyle={{color: '#047857'}} />
						</Col>
						<Col xs={12} sm={6}>
							<Statistic title='草稿分支' value={draftCount} valueStyle={{color: '#1677ff'}} />
						</Col>
						<Col xs={12} sm={6}>
							<Statistic title='自动保存草稿' value={stats.save} />
						</Col>
					</Row>
				)}

				<Form layout='vertical' onFinish={() => void handleSaveSettings()} style={{maxWidth: 640}}>
					<Form.Item
						label='导出 PDF 附带页底版本标识'
						extra='在每页底部安全白边居中印制紧凑版次标识（如 r2v3-a1b2c3d4，远离定位块），同时写入 PDF 文件属性。'
					>
						<Switch
							checked={draft.pdf_stamp_enabled}
							onChange={checked => setDraft(prev => ({...prev, pdf_stamp_enabled: checked}))}
						/>
					</Form.Item>

					<Form.Item
						label='导出正式 PDF 时记录导出次数与历史'
						extra='在对应发布版本上累加导出次数并留存最近导出记录，便于核对印刷版次。'
					>
						<Switch
							checked={draft.record_pdf_export_snapshot}
							onChange={checked => setDraft(prev => ({...prev, record_pdf_export_snapshot: checked}))}
						/>
					</Form.Item>

					<Form.Item label='标识前缀（选填）' extra='例如填写学校或年级简称，留空则直接以版次标识开头。'>
						<Input
							maxLength={24}
							allowClear
							placeholder='例如：高三联考'
							value={draft.pdf_stamp_prefix}
							onChange={e => setDraft(prev => ({...prev, pdf_stamp_prefix: e.target.value}))}
						/>
					</Form.Item>

					{draft.pdf_stamp_enabled && (
						<div
							style={{
								padding: '6px 12px',
								marginBottom: 16,
								background: '#fafafa',
								border: '1px dashed #d9d9d9',
								borderRadius: 6,
								textAlign: 'center',
							}}
						>
							<Text type='secondary' style={{fontSize: 12}}>
								页底印字示例：{stampPreview}
							</Text>
						</div>
					)}

					<Form.Item
						label='单张题卡自动保存草稿上限（10–200）'
						extra='超出上限时仅按时间淘汰最早的自动保存记录，发布分支与手动保存点不受影响。'
					>
						<InputNumber
							min={10}
							max={200}
							precision={0}
							value={draft.max_auto_snapshots_per_target}
							onChange={v =>
								setDraft(prev => ({
									...prev,
									max_auto_snapshots_per_target: typeof v === 'number' ? Math.max(10, Math.min(200, v)) : 50,
								}))
							}
						/>
					</Form.Item>

					<Button type='primary' htmlType='submit' loading={saving} disabled={!dirty}>
						保存设置
					</Button>
				</Form>
			</Card>

			<Card
				title='题卡双线版本记录'
				extra={
					<Button icon={<ReloadOutlined />} loading={listLoading} onClick={() => void loadSnapshots()}>
						刷新
					</Button>
				}
			>
				<Space wrap style={{marginBottom: 12, width: '100%'}}>
					<Input.Search
						allowClear
						style={{width: 300}}
						placeholder='按 8 位标识码、题卡名或操作人搜索'
						value={query}
						onChange={e => {
							const next = e.target.value;
							setQuery(next);
							if (!next) {
								setAppliedQuery('');
								setPage(1);
							}
						}}
						onSearch={val => {
							setAppliedQuery(val);
							setPage(1);
						}}
					/>
					<Select
						style={{width: 128}}
						value={scopeFilter}
						onChange={val => {
							setScopeFilter(val);
							setPage(1);
						}}
						options={[
							{value: '', label: '全部来源'},
							{value: 'template', label: '考试题卡'},
							{value: 'teacher', label: '教师制卡'},
						]}
					/>
					<Select<'' | VersionBranch>
						style={{width: 128}}
						value={branchFilter}
						onChange={val => {
							setBranchFilter(val);
							setPage(1);
						}}
						options={[
							{value: '', label: '全部分支'},
							{value: 'release', label: '发布分支'},
							{value: 'draft', label: '草稿分支'},
						]}
					/>
					<Select
						style={{width: 140}}
						value={triggerFilter}
						onChange={val => {
							setTriggerFilter(val);
							setPage(1);
						}}
						options={[
							{value: '', label: '全部类型'},
							{value: 'merge_release', label: '发布合并'},
							{value: 'fork', label: 'Fork 修订'},
							{value: 'manual', label: '手动保存'},
							{value: 'checkout', label: '检出恢复'},
							{value: 'save', label: '自动保存'},
							{value: 'restore_backup', label: '切换前保护'},
							{value: 'export_pdf', label: '导出记录'},
						]}
					/>
				</Space>

				<ErrorNotice error={listError} retry={loadSnapshots} />

				<Table<GlobalSnapshotItem>
					rowKey='id'
					size='small'
					loading={listLoading}
					dataSource={items}
					scroll={{x: 1040}}
					pagination={{
						current: page,
						pageSize,
						total,
						showSizeChanger: true,
						showTotal: t => `共 ${t} 条记录`,
						onChange: (nextPage, nextSize) => {
							setPage(nextPage);
							setPageSize(nextSize);
						},
					}}
					columns={[
						{
							title: '版本与标识码',
							width: 240,
							render: (_, item) => {
								const code = displayCode(item);
								const branch = normalizeSnapshotBranch(item.branch, item.trigger);
								const bMeta = VERSION_BRANCH_META[branch];
								const relBadge = formatReleaseBadge(item);
								return (
									<Space direction='vertical' size={4}>
										<Space size={4} wrap>
											<Tag
												style={{
													marginInlineEnd: 0,
													borderColor: bMeta.color,
													color: bMeta.color,
													background: 'transparent',
												}}
											>
												{bMeta.shortLabel}
											</Tag>
											{relBadge.isRelease && relBadge.revisionLabel
												? <Tag color='green' style={{marginInlineEnd: 0}}>{relBadge.revisionLabel}</Tag>
												: <Tag color='geekblue' style={{marginInlineEnd: 0}}>v{item.version_number}</Tag>}
											<Tag
												style={{marginInlineEnd: 0, fontFamily: 'monospace', cursor: 'pointer'}}
												onClick={() => void copyCode(code)}
											>
												#{code} <CopyOutlined />
											</Tag>
										</Space>
										{item.label && (
											<Text type='secondary' style={{fontSize: 12}}>
												{item.label}
											</Text>
										)}
									</Space>
								);
							},
						},
						{
							title: '状态 / 导出',
							width: 150,
							render: (_, item) => {
								const relBadge = formatReleaseBadge(item);
								const meta = TRIGGER_META[item.trigger] || {label: item.trigger || '记录', color: 'default'};
								const exportCount = Number(item.export_count ?? item.release_state?.export_count ?? 0) || 0;
								const exportHistory = item.export_history || item.release_state?.export_history || [];
								return (
									<Space direction='vertical' size={3}>
										{relBadge.isRelease && relBadge.statusLabel
											? <Tag color={relBadge.statusColor} style={{marginInlineEnd: 0}}>{relBadge.statusLabel}</Tag>
											: <Tag color={meta.color} style={{marginInlineEnd: 0}}>{meta.label}</Tag>}
										{exportCount > 0 && (
											<Popover
												trigger='hover'
												content={
													<Space direction='vertical' size={4} style={{maxWidth: 260}}>
														<Text strong style={{fontSize: 12}}>最近导出（共 {exportCount} 次）</Text>
														{exportHistory.length > 0
															? exportHistory.slice(0, 8).map((entry, idx) => (
																<Text key={`${entry.at || 0}-${idx}`} style={{fontSize: 12}}>
																	{entry.by_name || '系统'} · {formatTime(entry.at)}
																</Text>
															))
															: (
																<Text type='secondary' style={{fontSize: 12}}>
																	{item.last_exported_by_name || '系统'} · {formatTime(item.last_exported_at)}
																</Text>
															)}
													</Space>
												}
											>
												<Text style={{fontSize: 12, color: '#047857', cursor: 'pointer'}}>
													已导出 {exportCount} 次
												</Text>
											</Popover>
										)}
									</Space>
								);
							},
						},
						{
							title: '题卡与归属',
							render: (_, item) => (
								<Space direction='vertical' size={2}>
									<Space size={6} wrap>
										<Text strong>{item.name || '未命名题卡'}</Text>
										<Tag style={{marginInlineEnd: 0}}>
											{item.scope === 'teacher' ? '教师制卡' : '考试题卡'}
										</Tag>
										{item.target_exists
											? (
												<Tag color='processing' style={{marginInlineEnd: 0}}>
													{TARGET_STATUS_LABEL[item.target_status || ''] || item.target_status || '在用'}
												</Tag>
											)
											: (
												<Tag color='default' style={{marginInlineEnd: 0}}>
													原卡已删
												</Tag>
											)}
									</Space>
									<Text type='secondary' style={{fontSize: 12}}>
										{[item.project_name, item.subject_name, item.group_name].filter(Boolean).join(' / ')
											|| `ID: ${item.target_id.slice(0, 8)}`}
									</Text>
								</Space>
							),
						},
						{
							title: '规格',
							width: 145,
							render: (_, item) => (
								<Text type='secondary' style={{fontSize: 12}}>
									{item.paper || 'A4'} {item.sides || 2}面 · {item.question_count ?? 0}题 / {item.total_points ?? 0}分
								</Text>
							),
						},
						{
							title: '操作人 / 时间',
							width: 165,
							render: (_, item) => (
								<Space direction='vertical' size={2}>
									<Text style={{fontSize: 12}}>{item.actor_name || '系统'}</Text>
									<Text type='secondary' style={{fontSize: 12}}>
										{formatTime(item.created_at)}
									</Text>
								</Space>
							),
						},
						{
							title: '操作',
							width: 220,
							render: (_, item) => (
								<Space size={4}>
									<Button
										size='small'
										icon={<DownloadOutlined />}
										loading={busyId === item.id}
										disabled={!!busyId && busyId !== item.id}
										onClick={() => void handleDownloadPdf(item)}
									>
										PDF
									</Button>
									<Popconfirm
										title='在原题卡上恢复此版本？'
										description='将先保留当前状态再恢复该版本内容与区域坐标。'
										okText='确认恢复'
										cancelText='取消'
										disabled={!item.target_exists || (!!busyId && busyId !== item.id)}
										onConfirm={() => void handleRestore(item)}
									>
										<Button
											size='small'
											icon={<RollbackOutlined />}
											loading={busyId === item.id}
											disabled={!item.target_exists || (!!busyId && busyId !== item.id)}
										>
											恢复
										</Button>
									</Popconfirm>
									<Popconfirm
										title={`删除版本记录 #${displayCode(item)}？`}
										description='删除后无法通过此标识码还原该快照，不影响现行题卡。'
										okText='确认删除'
										cancelText='取消'
										onConfirm={() => void handleDelete(item)}
									>
										<Button
											size='small'
											danger
											icon={<DeleteOutlined />}
											loading={busyId === item.id}
											disabled={!!busyId && busyId !== item.id}
										/>
									</Popconfirm>
								</Space>
							),
						},
					]}
				/>
			</Card>
		</Space>
	);
}
