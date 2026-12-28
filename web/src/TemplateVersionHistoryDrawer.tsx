import {bjtDateTime} from './beijingTime';
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from 'react';
import {
	BranchesOutlined,
	DiffOutlined,
	DownloadOutlined,
	HistoryOutlined,
	PlusOutlined,
	RollbackOutlined,
} from '@ant-design/icons';
import {
	Alert,
	App,
	Drawer,
	Empty,
	Input,
	Popconfirm,
	Popover,
	Select,
	Space,
	Spin,
	Tag,
	Typography,
} from 'antd';
import {request, send} from './api';
import {Button} from './Button';
import {
	VERSION_BRANCH_META,
	formatReleaseBadge,
	normalizeSnapshotBranch,
	type ReleaseExportEntry,
	type ReleaseStateSummary,
	type VersionBranch,
} from './templateWorkflow';

const {Text} = Typography;

export type TemplateSnapshotItem = {
	id: string;
	version_code?: string;
	parent_id?: string | null;
	merged_from_id?: string | null;
	forked_from_id?: string | null;
	branch?: string;
	legacy_branch?: string;
	is_head?: boolean;
	is_branch_head?: boolean;
	scope: 'template' | 'teacher';
	target_id: string;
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
	review_status?: string | null;
	status_label?: string;
	revision?: number | null;
	export_count?: number;
	last_exported_at?: number | null;
	last_exported_by_name?: string;
	export_history?: ReleaseExportEntry[];
	release_state?: ReleaseStateSummary | null;
};

type SnapshotDiffData = {
	meta_changes: string[];
	added_questions: string[];
	removed_questions: string[];
	modified_questions: {question: string; changes: string[]}[];
	question_delta: number;
	points_delta: number;
	notes_changed: boolean;
};

type GraphEdge = {
	key: string;
	d: string;
	color: string;
	dashed?: boolean;
	opacity: number;
	width: number;
};

type GraphNodePos = {
	id: string;
	x: number;
	y: number;
	branch: VersionBranch;
	color: string;
	isHead: boolean;
	isBranchHead: boolean;
};

const DRAFT_X = 16;
const RELEASE_X = 40;
const RAIL_WIDTH = 56;
const NODE_OFFSET_Y = 24;

const TRIGGER_META: Record<string, {label: string; color: string}> = {
	manual: {label: '手动保存', color: 'blue'},
	branch: {label: 'Fork 修订', color: 'orange'},
	fork: {label: 'Fork 修订', color: 'orange'},
	checkout: {label: '检出恢复', color: 'geekblue'},
	export_pdf: {label: '导出记录', color: 'purple'},
	save: {label: '自动保存', color: 'default'},
	merge_release: {label: '发布合并', color: 'green'},
	publish: {label: '正式发布', color: 'green'},
	submit: {label: '推送审查', color: 'cyan'},
	approve: {label: '审查通过', color: 'cyan'},
	adopt: {label: '采用到考试', color: 'geekblue'},
	restore_backup: {label: '切换前保护', color: 'gold'},
};

function formatTime(ts?: number | null): string {
	return ts ? bjtDateTime(ts, {}) : '—';
}

function laneX(branch: VersionBranch): number {
	return branch === 'release' ? RELEASE_X : DRAFT_X;
}

function ExportHistoryPopover({
	count,
	lastAt,
	lastBy,
	history,
}: {
	count: number;
	lastAt?: number | null;
	lastBy?: string;
	history?: ReleaseExportEntry[];
}) {
	if (count <= 0) {
		return null;
	}

	const entries = Array.isArray(history) ? history.slice(0, 10) : [];
	const content = (
		<Space direction='vertical' size={6} style={{maxWidth: 280}}>
			<Text strong style={{fontSize: 12}}>最近导出记录（共 {count} 次）</Text>
			{entries.length > 0
				? entries.map((entry, idx) => (
					<div key={`${entry.at || 0}-${idx}`} style={{fontSize: 12, lineHeight: 1.4}}>
						<span>{entry.by_name || '系统'}</span>
						<Text type='secondary'> · {formatTime(entry.at)}</Text>
						{entry.status_label && <Text type='secondary'> · {entry.status_label}</Text>}
					</div>
				))
				: (
					<Text type='secondary' style={{fontSize: 12}}>
						最近导出：{lastBy || '系统'} · {formatTime(lastAt)}
					</Text>
				)}
		</Space>
	);

	return (
		<Popover trigger='hover' content={content}>
			<span style={{
				display: 'inline-flex',
				alignItems: 'center',
				gap: 4,
				fontSize: 12,
				color: '#047857',
				cursor: 'pointer',
				whiteSpace: 'nowrap',
			}}>
				<DownloadOutlined />
				已导出 {count} 次
			</span>
		</Popover>
	);
}

export function TemplateVersionHistoryDrawer({
	open,
	onClose,
	scope,
	identifier,
	canCreateSnapshot,
	canRestoreInPlace,
	baseVersion,
	expectedVersion,
	expectedUpdatedAt,
	dirty = false,
	onRestored,
}: {
	open: boolean;
	onClose: () => void;
	scope: 'exam' | 'teacher';
	identifier?: string;
	canCreateSnapshot: boolean;
	canRestoreInPlace: boolean;
	baseVersion?: number;
	expectedVersion?: number;
	expectedUpdatedAt?: number;
	dirty?: boolean;
	onRestored: (result: any) => void | Promise<void>;
}) {
	const {message} = App.useApp();
	const [items, setItems] = useState<TemplateSnapshotItem[]>([]);
	const [loading, setLoading] = useState(false);
	const [creating, setCreating] = useState(false);
	const [restoringId, setRestoringId] = useState('');
	const [noteInput, setNoteInput] = useState('');
	const [branchFilter, setBranchFilter] = useState<'ALL' | VersionBranch>('ALL');
	const [diffId, setDiffId] = useState('');
	const [diffLoading, setDiffLoading] = useState(false);
	const [diffMap, setDiffMap] = useState<Record<string, SnapshotDiffData>>({});
	const [error, setError] = useState('');
	const listRef = useRef<HTMLDivElement | null>(null);
	const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
	const [graphLayout, setGraphLayout] = useState<{height: number; nodes: GraphNodePos[]; edges: GraphEdge[]}>({
		height: 0,
		nodes: [],
		edges: [],
	});

	const basePath = scope === 'teacher'
		? `/teacher-templates/${identifier}/snapshots`
		: `/templates/${identifier}/snapshots`;

	const loadSnapshots = useCallback(async () => {
		if (!identifier) {
			return;
		}

		setLoading(true);
		setError('');
		try {
			const rows = await request<TemplateSnapshotItem[]>(basePath, {cache: 'no-store'});
			setItems(Array.isArray(rows) ? rows : []);
		} catch (e) {
			setError((e as Error).message || '加载版本记录失败');
		} finally {
			setLoading(false);
		}
	}, [identifier, basePath]);

	useEffect(() => {
		if (open && identifier) {
			void loadSnapshots();
		}
	}, [open, identifier, loadSnapshots]);

	const normalizedItems = useMemo(
		() => items.map(it => ({
			...it,
			branch: normalizeSnapshotBranch(it.branch, it.trigger),
		})),
		[items],
	);

	const branchCounts = useMemo(() => {
		let draft = 0;
		let release = 0;
		for (const it of normalizedItems) {
			if (it.branch === 'release') {
				release += 1;
			} else {
				draft += 1;
			}
		}

		return {draft, release};
	}, [normalizedItems]);

	const visibleItems = useMemo(
		() => (branchFilter === 'ALL' ? normalizedItems : normalizedItems.filter(it => it.branch === branchFilter)),
		[normalizedItems, branchFilter],
	);

	const recomputeGraph = useCallback(() => {
		const container = listRef.current;
		if (!container || visibleItems.length === 0) {
			setGraphLayout({height: 0, nodes: [], edges: []});
			return;
		}

		const containerRect = container.getBoundingClientRect();
		const posById = new Map<string, GraphNodePos>();
		const nodes: GraphNodePos[] = [];

		for (const snap of visibleItems) {
			const el = rowRefs.current.get(snap.id);
			if (!el) {
				continue;
			}

			const rect = el.getBoundingClientRect();
			const branch = normalizeSnapshotBranch(snap.branch, snap.trigger);
			const pos: GraphNodePos = {
				id: snap.id,
				x: laneX(branch),
				y: (rect.top - containerRect.top) + NODE_OFFSET_Y,
				branch,
				color: VERSION_BRANCH_META[branch].color,
				isHead: Boolean(snap.is_head),
				isBranchHead: Boolean(snap.is_branch_head),
			};
			posById.set(snap.id, pos);
			nodes.push(pos);
		}

		const edges: GraphEdge[] = [];
		const addedKeys = new Set<string>();
		const pushCurve = (from: GraphNodePos, to: GraphNodePos, color: string, options?: {dashed?: boolean; opacity?: number; width?: number}) => {
			const key = `${from.id}->${to.id}:${options?.dashed ? 'd' : 's'}`;
			if (addedKeys.has(key)) {
				return;
			}

			addedKeys.add(key);
			const dy = to.y - from.y;
			const d = from.x === to.x
				? `M ${from.x} ${from.y} L ${to.x} ${to.y}`
				: `M ${from.x} ${from.y} C ${from.x} ${from.y + (dy * 0.45)}, ${to.x} ${to.y - (dy * 0.45)}, ${to.x} ${to.y}`;
			edges.push({
				key,
				d,
				color,
				dashed: options?.dashed,
				opacity: options?.opacity ?? 0.72,
				width: options?.width ?? 2,
			});
		};

		// Same-branch continuous trunks connect consecutive visible nodes on each lane.
		const lastByBranch: Partial<Record<VersionBranch, GraphNodePos>> = {};
		for (const node of nodes) {
			const prev = lastByBranch[node.branch];
			if (prev) {
				pushCurve(prev, node, node.color, {opacity: 0.42, width: 2});
			}

			lastByBranch[node.branch] = node;
		}

		// Explicit dual-line cross edges: Merge (draft -> release) and Fork (release -> draft).
		for (const snap of visibleItems) {
			const current = posById.get(snap.id);
			if (!current) {
				continue;
			}

			if (snap.merged_from_id) {
				const source = posById.get(snap.merged_from_id);
				if (source) {
					pushCurve(current, source, '#059669', {dashed: true, opacity: 0.85, width: 2});
				}
			}

			if (snap.forked_from_id) {
				const source = posById.get(snap.forked_from_id);
				if (source) {
					pushCurve(current, source, '#d97706', {dashed: false, opacity: 0.85, width: 2});
				}
			}
		}

		setGraphLayout({
			height: Math.max(container.scrollHeight, 1),
			nodes,
			edges,
		});
	}, [visibleItems]);

	useLayoutEffect(() => {
		if (!open) {
			return;
		}

		recomputeGraph();
		const container = listRef.current;
		if (!container || typeof ResizeObserver === 'undefined') {
			return;
		}

		const observer = new ResizeObserver(() => recomputeGraph());
		observer.observe(container);
		return () => observer.disconnect();
	}, [open, recomputeGraph, diffId, diffMap]);

	async function handleCreate() {
		if (!identifier || creating) {
			return;
		}

		setCreating(true);
		try {
			await send(basePath, {
				label: noteInput.trim() || '手动保存点',
				branch: 'draft',
			});
			setNoteInput('');
			message.success('已保存到草稿分支');
			await loadSnapshots();
		} catch (e) {
			message.error((e as Error).message);
		} finally {
			setCreating(false);
		}
	}

	async function handleRestore(snap: TemplateSnapshotItem) {
		if (!identifier || restoringId) {
			return;
		}

		const isRelease = normalizeSnapshotBranch(snap.branch, snap.trigger) === 'release';
		setRestoringId(snap.id);
		try {
			const payload = scope === 'teacher'
				? {
					...(expectedVersion !== undefined ? {expected_version: expectedVersion} : {}),
					...(expectedUpdatedAt !== undefined ? {expected_updated_at: expectedUpdatedAt} : {}),
				}
				: {
					mode: 'in_place',
					...(baseVersion !== undefined ? {base_version: baseVersion} : {}),
				};
			const res = await send(`${basePath}/${snap.id}/restore`, payload);
			await onRestored(res);
			message.success(
				isRelease
					? `已从发布版 v${snap.version_number} Fork 至草稿修订`
					: `已检出 v${snap.version_number} 到草稿`,
			);
			await loadSnapshots();
			onClose();
		} catch (e) {
			message.error((e as Error).message);
		} finally {
			setRestoringId('');
		}
	}

	async function toggleDiff(snap: TemplateSnapshotItem) {
		if (diffId === snap.id) {
			setDiffId('');
			return;
		}

		setDiffId(snap.id);
		if (diffMap[snap.id]) {
			return;
		}

		setDiffLoading(true);
		try {
			const res = await request<{diff: SnapshotDiffData}>(`${basePath}/${snap.id}/diff`, {cache: 'no-store'});
			if (res?.diff) {
				setDiffMap(prev => ({...prev, [snap.id]: res.diff}));
			}
		} catch (e) {
			message.error((e as Error).message || '加载差异失败');
		} finally {
			setDiffLoading(false);
		}
	}

	return (
		<Drawer
			title={
				<Space size={8}>
					<BranchesOutlined />
					<span>版本记录</span>
					<Tag color='blue' style={{marginInlineEnd: 0}}>{normalizedItems.length} 条</Tag>
				</Space>
			}
			width={680}
			open={open}
			onClose={onClose}
			extra={
				<Space size={6}>
					<Select<'ALL' | VersionBranch>
						size='small'
						style={{width: 120}}
						value={branchFilter}
						onChange={setBranchFilter}
						options={[
							{value: 'ALL', label: `全部 (${normalizedItems.length})`},
							{value: 'release', label: `发布分支 (${branchCounts.release})`},
							{value: 'draft', label: `草稿分支 (${branchCounts.draft})`},
						]}
					/>
					<Button size='small' loading={loading} onClick={() => void loadSnapshots()}>
						刷新
					</Button>
				</Space>
			}
		>
			<Space direction='vertical' size={12} style={{width: '100%'}}>
				<div style={{
					display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap',
					fontSize: 12, color: '#64748b',
				}}>
					<Space size={14} wrap>
						<span style={{display: 'inline-flex', alignItems: 'center', gap: 5}}>
							<span style={{
								width: 8, height: 8, borderRadius: '50%', background: VERSION_BRANCH_META.draft.color, display: 'inline-block',
							}} />
							草稿分支 ({branchCounts.draft})
						</span>
						<span style={{display: 'inline-flex', alignItems: 'center', gap: 5}}>
							<span style={{
								width: 8, height: 8, borderRadius: '50%', background: VERSION_BRANCH_META.release.color, display: 'inline-block',
							}} />
							发布分支 ({branchCounts.release})
						</span>
					</Space>
					<Space size={12} wrap>
						<span style={{display: 'inline-flex', alignItems: 'center', gap: 4}}>
							<svg width={18} height={8} aria-hidden='true'>
								<line x1={0} y1={4} x2={18} y2={4} stroke='#059669' strokeWidth={2} strokeDasharray='3 2' />
							</svg>
							Merge 发布
						</span>
						<span style={{display: 'inline-flex', alignItems: 'center', gap: 4}}>
							<svg width={18} height={8} aria-hidden='true'>
								<line x1={0} y1={4} x2={18} y2={4} stroke='#d97706' strokeWidth={2} />
							</svg>
							Fork 修订
						</span>
					</Space>
				</div>

				{dirty && (
					<Alert
						type='warning'
						showIcon
						message='当前画布有尚未保存的改动，建议先保存后再新建版本或切换历史记录。'
					/>
				)}

				{canCreateSnapshot && (
					<div style={{display: 'flex', gap: 8}}>
						<Input
							maxLength={80}
							value={noteInput}
							disabled={creating || !identifier}
							placeholder='输入版本说明（例如：调整第 18 题作文格高度）'
							onChange={e => setNoteInput(e.target.value)}
							onPressEnter={() => void handleCreate()}
						/>
						<Button
							type='primary'
							icon={<PlusOutlined />}
							loading={creating}
							disabled={!identifier || dirty}
							onClick={() => void handleCreate()}
						>
							手动保存草稿版本
						</Button>
					</div>
				)}

				{error && <Alert type='error' showIcon message={error} />}

				<Spin spinning={loading}>
					{visibleItems.length === 0
						? (
							<Empty description='暂无版本记录' />
						)
						: (
							<div
								ref={listRef}
								className='commit-tree-list'
								style={{position: 'relative', paddingLeft: RAIL_WIDTH + 6}}
							>
								{graphLayout.height > 0 && (
									<svg
										width={RAIL_WIDTH}
										height={graphLayout.height}
										style={{
											position: 'absolute',
											left: 0,
											top: 0,
											pointerEvents: 'none',
											overflow: 'visible',
										}}
										aria-hidden='true'
									>
										{graphLayout.edges.map(edge => (
											<path
												key={edge.key}
												d={edge.d}
												fill='none'
												stroke={edge.color}
												strokeWidth={edge.width}
												strokeOpacity={edge.opacity}
												strokeDasharray={edge.dashed ? '4 3' : undefined}
											/>
										))}
										{graphLayout.nodes.map(node => (
											<g key={node.id}>
												<circle
													cx={node.x}
													cy={node.y}
													r={node.isHead ? 6.5 : node.branch === 'release' ? 5.5 : 4.5}
													fill='var(--card-bg, #ffffff)'
													stroke={node.color}
													strokeWidth={2.5}
												/>
												{(node.isHead || node.isBranchHead) && (
													<circle
														cx={node.x}
														cy={node.y}
														r={node.isHead ? 2.6 : 1.8}
														fill={node.color}
													/>
												)}
											</g>
										))}
									</svg>
								)}

								{visibleItems.map(snap => {
									const branch = normalizeSnapshotBranch(snap.branch, snap.trigger);
									const bMeta = VERSION_BRANCH_META[branch];
									const relBadge = formatReleaseBadge(snap);
									const relState = snap.release_state;
									const exportCount = Number(snap.export_count ?? relState?.export_count ?? 0) || 0;
									const exportHistory = snap.export_history || relState?.export_history || [];
									const lastExportAt = snap.last_exported_at ?? relState?.last_exported_at;
									const lastExportBy = snap.last_exported_by_name || relState?.last_exported_by_name;
									const tMeta = TRIGGER_META[snap.trigger] || {label: snap.trigger || '记录', color: 'default'};
									const shortHash = snap.version_code || snap.id.replace(/-/g, '').slice(0, 8).toUpperCase();
									const isDiffOpen = diffId === snap.id;
									const diffData = diffMap[snap.id];
									const adoptedTarget = [relState?.adopted_project_name, relState?.adopted_group_name].filter(Boolean).join(' / ');

									return (
										<div
											key={snap.id}
											ref={el => {
												if (el) {
													rowRefs.current.set(snap.id, el);
												} else {
													rowRefs.current.delete(snap.id);
												}
											}}
											className={`commit-tree-row${snap.is_head ? ' is-head' : ''}`}
										>
											<div className='commit-tree-card'>
												<div className='commit-tree-card-head' style={{flexWrap: 'nowrap', alignItems: 'flex-start'}}>
													<Space size={5} wrap style={{minWidth: 0, flex: 1}}>
														<Tag
															style={{
																marginInlineEnd: 0,
																borderColor: bMeta.color,
																color: bMeta.color,
																background: 'transparent',
																fontWeight: 600,
															}}
														>
															{bMeta.shortLabel}
														</Tag>
														{snap.is_head && (
															<Tag color='processing' style={{marginInlineEnd: 0}}>当前</Tag>
														)}
														{relBadge.isRelease && relBadge.revisionLabel && (
															<Tag color='green' style={{marginInlineEnd: 0, fontWeight: 600}}>
																{relBadge.revisionLabel}
															</Tag>
														)}
														{relBadge.isRelease && relBadge.statusLabel && (
															<Tag color={relBadge.statusColor} style={{marginInlineEnd: 0}}>
																{relBadge.statusLabel}
															</Tag>
														)}
														{!relBadge.isRelease && (
															<>
																<Tag color='geekblue' style={{marginInlineEnd: 0}}>v{snap.version_number}</Tag>
																<Tag color={tMeta.color} style={{marginInlineEnd: 0}}>{tMeta.label}</Tag>
															</>
														)}
														<Tag style={{marginInlineEnd: 0, fontFamily: 'monospace'}}>#{shortHash}</Tag>
													</Space>
													<Space size={4} style={{flexShrink: 0}}>
														<Button
															size='small'
															type={isDiffOpen ? 'primary' : 'text'}
															ghost={isDiffOpen}
															icon={<DiffOutlined />}
															onClick={() => void toggleDiff(snap)}
														>
															对比
														</Button>
														{canRestoreInPlace && (
															<Popconfirm
																title={
																	relBadge.isRelease
																		? `从发布版 ${relBadge.revisionLabel || `v${snap.version_number}`} Fork 到草稿？`
																		: `检出草稿版本 v${snap.version_number}（#${shortHash}）？`
																}
																description={
																	relBadge.isRelease
																		? '将基于此发布版本生成新的草稿修订，不会改动原发布记录。'
																		: '当前工作区会先留存保护记录后再切换。'
																}
																okText={relBadge.isRelease ? 'Fork 到草稿' : '确认检出'}
																cancelText='取消'
																disabled={dirty || (restoringId !== '' && restoringId !== snap.id)}
																onConfirm={() => void handleRestore(snap)}
															>
																<Button
																	size='small'
																	icon={relBadge.isRelease ? <BranchesOutlined /> : <RollbackOutlined />}
																	disabled={dirty}
																	loading={restoringId === snap.id}
																>
																	{relBadge.isRelease ? 'Fork 到草稿' : '检出到草稿'}
																</Button>
															</Popconfirm>
														)}
													</Space>
												</div>

												{snap.label && (
													<div className='commit-tree-message'>
														<Text strong style={{fontSize: 13}}>{snap.label}</Text>
													</div>
												)}

												{(relBadge.isRelease && (adoptedTarget || relState?.reviewed_by_name || relState?.published_by_name || exportCount > 0)) && (
													<div style={{
														display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap',
														fontSize: 12,
													}}>
														<Space size={10} wrap>
															{adoptedTarget && <Text type='secondary' style={{fontSize: 12}}>{adoptedTarget}</Text>}
															{relState?.published_by_name && <Text type='secondary' style={{fontSize: 12}}>发布：{relState.published_by_name}</Text>}
															{!relState?.published_by_name && relState?.reviewed_by_name && <Text type='secondary' style={{fontSize: 12}}>审核：{relState.reviewed_by_name}</Text>}
														</Space>
														<ExportHistoryPopover
															count={exportCount}
															lastAt={lastExportAt}
															lastBy={lastExportBy}
															history={exportHistory}
														/>
													</div>
												)}

												<div className='commit-tree-meta'>
													<Text type='secondary' style={{fontSize: 12}}>
														{snap.question_count ?? 0} 题 · {snap.total_points ?? 0} 分 · {snap.paper || 'A4'} {snap.sides || 2} 面
													</Text>
													<Text type='secondary' style={{fontSize: 12}}>
														<HistoryOutlined style={{marginRight: 4}} />
														{snap.actor_name || '系统'} · {formatTime(snap.created_at)}
													</Text>
												</div>

												{isDiffOpen && (
													<div className='commit-tree-diff'>
														{diffLoading && !diffData
															? <Text type='secondary' style={{fontSize: 12}}>正在计算差异…</Text>
															: diffData
																? (
																	<Space direction='vertical' size={4} style={{width: '100%', fontSize: 12}}>
																		<Space size={6} wrap>
																			<Tag color={diffData.question_delta >= 0 ? 'green' : 'red'} style={{marginInlineEnd: 0}}>
																				题数 {diffData.question_delta >= 0 ? `+${diffData.question_delta}` : diffData.question_delta}
																			</Tag>
																			<Tag color={diffData.points_delta >= 0 ? 'green' : 'red'} style={{marginInlineEnd: 0}}>
																				总分 {diffData.points_delta >= 0 ? `+${diffData.points_delta}` : diffData.points_delta}
																			</Tag>
																			{diffData.notes_changed && <Tag color='blue' style={{marginInlineEnd: 0}}>版面文字有变动</Tag>}
																		</Space>
																		{diffData.meta_changes.length > 0 && (
																			<div><strong>版式：</strong>{diffData.meta_changes.join('；')}</div>
																		)}
																		{diffData.added_questions.length > 0 && (
																			<div style={{color: '#15803d'}}><strong>新增题目：</strong>{diffData.added_questions.join('、')}</div>
																		)}
																		{diffData.removed_questions.length > 0 && (
																			<div style={{color: '#b91c1c'}}><strong>删除题目：</strong>{diffData.removed_questions.join('、')}</div>
																		)}
																		{diffData.modified_questions.length > 0 && (
																			<div>
																				<strong>修改题目：</strong>
																				{diffData.modified_questions.map(m => `第${m.question}题（${m.changes.join('/')}）`).join('；')}
																			</div>
																		)}
																		{diffData.meta_changes.length === 0
																			&& diffData.added_questions.length === 0
																			&& diffData.removed_questions.length === 0
																			&& diffData.modified_questions.length === 0
																			&& !diffData.notes_changed && (
																			<Text type='secondary'>无结构化内容差异</Text>
																		)}
																	</Space>
																)
																: null}
													</div>
												)}
											</div>
										</div>
									);
								})}
							</div>
						)}
				</Spin>
			</Space>
		</Drawer>
	);
}
