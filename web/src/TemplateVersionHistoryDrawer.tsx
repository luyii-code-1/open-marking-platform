import {bjtDateTime} from './beijingTime';
import {
	useCallback,
	useEffect,
	useMemo,
	useState,
} from 'react';
import {
	BranchesOutlined,
	DiffOutlined,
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

const {Text} = Typography;

export type TemplateSnapshotItem = {
	id: string;
	version_code?: string;
	parent_id?: string | null;
	branch?: string;
	is_head?: boolean;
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

const TRIGGER_META: Record<string, {label: string; color: string}> = {
	manual: {label: 'Commit', color: 'blue'},
	branch: {label: '建分支', color: 'magenta'},
	checkout: {label: '检出', color: 'geekblue'},
	export_pdf: {label: '导出 PDF', color: 'purple'},
	save: {label: '自动保存', color: 'default'},
	publish: {label: '审查发布', color: 'green'},
	submit: {label: '推送审核', color: 'cyan'},
	approve: {label: '审核通过', color: 'green'},
	adopt: {label: '采用到考试', color: 'geekblue'},
	restore_backup: {label: '切换前保护', color: 'orange'},
};

const LANE_COLORS = ['#1677ff', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899', '#06b6d4'];

function formatTime(ts?: number): string {
	return ts ? bjtDateTime(ts, {}) : '—';
}

export function TemplateVersionHistoryDrawer({
	open,
	onClose,
	scope,
	identifier,
	canCreateSnapshot,
	canRestoreInPlace,
	canRestoreAsNewDraft = false,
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
	canRestoreAsNewDraft?: boolean;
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
	const [branchFilter, setBranchFilter] = useState<string>('ALL');
	const [branchPopoverId, setBranchPopoverId] = useState('');
	const [newBranchName, setNewBranchName] = useState('');
	const [diffId, setDiffId] = useState('');
	const [diffLoading, setDiffLoading] = useState(false);
	const [diffMap, setDiffMap] = useState<Record<string, SnapshotDiffData>>({});
	const [error, setError] = useState('');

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
			setError((e as Error).message || '加载 Commit 记录树失败');
		} finally {
			setLoading(false);
		}
	}, [identifier, basePath]);

	useEffect(() => {
		if (open && identifier) {
			void loadSnapshots();
		}
	}, [open, identifier, loadSnapshots]);

	const branches = useMemo(() => {
		const seen = new Set<string>(['main']);
		for (const it of items) {
			seen.add(it.branch || 'main');
		}

		return [...seen];
	}, [items]);

	const branchLaneMap = useMemo(() => {
		const map = new Map<string, number>();
		branches.forEach((b, idx) => map.set(b, idx));
		return map;
	}, [branches]);

	const visibleItems = useMemo(
		() => (branchFilter === 'ALL' ? items : items.filter(it => (it.branch || 'main') === branchFilter)),
		[items, branchFilter],
	);

	const indexById = useMemo(() => {
		const map = new Map<string, number>();
		visibleItems.forEach((it, idx) => map.set(it.id, idx));
		return map;
	}, [visibleItems]);

	async function handleCreate() {
		if (!identifier || creating) {
			return;
		}

		setCreating(true);
		try {
			const activeBranch = branchFilter === 'ALL' ? (items[0]?.branch || 'main') : branchFilter;
			await send(basePath, {
				label: noteInput.trim() || '手动提交',
				branch: activeBranch,
			});
			setNoteInput('');
			message.success(`已提交到分支「${activeBranch}」`);
			await loadSnapshots();
		} catch (e) {
			message.error((e as Error).message);
		} finally {
			setCreating(false);
		}
	}

	async function handleRestore(snap: TemplateSnapshotItem, targetBranch?: string) {
		if (!identifier || restoringId) {
			return;
		}

		setRestoringId(snap.id);
		try {
			const payload =
				scope === 'teacher'
					? {
						...(expectedVersion !== undefined ? {expected_version: expectedVersion} : {}),
						...(expectedUpdatedAt !== undefined ? {expected_updated_at: expectedUpdatedAt} : {}),
						...(targetBranch ? {branch: targetBranch} : {}),
					}
					: {
						mode: canRestoreInPlace ? 'in_place' : 'as_new_draft',
						...(canRestoreInPlace && baseVersion !== undefined ? {base_version: baseVersion} : {}),
						...(targetBranch ? {branch: targetBranch} : {}),
					};
			const res = await send(`${basePath}/${snap.id}/restore`, payload);
			await onRestored(res);
			setBranchPopoverId('');
			setNewBranchName('');
			message.success(
				targetBranch
					? `已从 v${snap.version_number} 创建分支「${targetBranch}」并切换`
					: canRestoreInPlace
						? `已检出 v${snap.version_number}（原工作区已自动保留为 Commit）`
						: `已从 v${snap.version_number} 派生新草稿`,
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

	const canRestore = canRestoreInPlace || (scope === 'exam' && canRestoreAsNewDraft);
	const laneCount = Math.max(1, Math.min(5, branches.length));
	const railWidth = 18 + (laneCount * 16);

	return (
		<Drawer
			title={
				<Space size={8}>
					<BranchesOutlined />
					<span>题卡 Commit 记录树</span>
					<Tag color='blue' style={{marginInlineEnd: 0}}>{items.length} 条提交</Tag>
				</Space>
			}
			width={660}
			open={open}
			onClose={onClose}
			extra={
				<Space size={6}>
					<Select
						size='small'
						style={{minWidth: 120}}
						value={branchFilter}
						onChange={setBranchFilter}
						options={[
							{value: 'ALL', label: `全部分支 (${branches.length})`},
							...branches.map(b => ({value: b, label: b})),
						]}
					/>
					<Button size='small' loading={loading} onClick={() => void loadSnapshots()}>
						刷新
					</Button>
				</Space>
			}
		>
			<Space direction='vertical' size={12} style={{width: '100%'}}>
				{dirty && (
					<Alert
						type='warning'
						showIcon
						message='当前画布有尚未保存的改动，建议先保存草稿再提交 Commit 或切换历史节点。'
					/>
				)}

				{canCreateSnapshot && (
					<div style={{display: 'flex', gap: 8}}>
						<Input
							maxLength={80}
							value={noteInput}
							disabled={creating || !identifier}
							placeholder='输入 Commit 说明（例如：调整第 18 题作文格高度）'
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
							提交 Commit
						</Button>
					</div>
				)}

				{error && <Alert type='error' showIcon message={error} />}

				<Spin spinning={loading}>
					{visibleItems.length === 0
						? (
							<Empty description='暂无 Commit 记录，保存或提交后将在此形成版本树' />
						)
						: (
							<div className='commit-tree-list'>
								{visibleItems.map((snap, rowIdx) => {
									const branch = snap.branch || 'main';
									const lane = (branchLaneMap.get(branch) ?? 0) % laneCount;
									const color = LANE_COLORS[lane % LANE_COLORS.length];
									const cx = 12 + (lane * 16);
									const parentIdx = snap.parent_id ? indexById.get(snap.parent_id) : undefined;
									const parentSnap = parentIdx !== undefined ? visibleItems[parentIdx] : undefined;
									const parentLane = parentSnap ? ((branchLaneMap.get(parentSnap.branch || 'main') ?? 0) % laneCount) : lane;
									const parentCx = 12 + (parentLane * 16);
									const tMeta = TRIGGER_META[snap.trigger] || {label: snap.trigger || 'Commit', color: 'default'};
									const shortHash = snap.version_code || snap.id.replace(/-/g, '').slice(0, 8).toUpperCase();
									const isDiffOpen = diffId === snap.id;
									const diffData = diffMap[snap.id];

									return (
										<div key={snap.id} className={`commit-tree-row${snap.is_head ? ' is-head' : ''}`}>
											<svg
												className='commit-tree-rail'
												width={railWidth}
												height='100%'
												viewBox={`0 0 ${railWidth} 84`}
												preserveAspectRatio='none'
												aria-hidden='true'
											>
												{rowIdx > 0 && (
													<line x1={cx} y1={0} x2={cx} y2={24} stroke={color} strokeWidth={2} strokeOpacity={0.35} />
												)}
												{parentIdx !== undefined && (
													parentLane === lane
														? <line x1={cx} y1={24} x2={cx} y2={84} stroke={color} strokeWidth={2} strokeOpacity={0.65} />
														: (
															<path
																d={`M ${cx} 24 C ${cx} 54, ${parentCx} 54, ${parentCx} 84`}
																fill='none'
																stroke={color}
																strokeWidth={2}
																strokeOpacity={0.75}
															/>
														)
												)}
												<circle cx={cx} cy={24} r={snap.is_head ? 6 : 4.5} fill='#ffffff' stroke={color} strokeWidth={2.5} />
												{snap.is_head && <circle cx={cx} cy={24} r={2.2} fill={color} />}
											</svg>

											<div className='commit-tree-card'>
												<div className='commit-tree-card-head'>
													<Space size={5} wrap>
														{snap.is_head && <Tag color='processing' style={{marginInlineEnd: 0, fontWeight: 700}}>HEAD</Tag>}
														<Tag
															style={{
																marginInlineEnd: 0,
																borderColor: color,
																color,
																background: '#ffffff',
																fontWeight: 600,
															}}
														>
															{branch}
														</Tag>
														<Tag color='geekblue' style={{marginInlineEnd: 0}}>v{snap.version_number}</Tag>
														<Tag style={{marginInlineEnd: 0, fontFamily: 'monospace'}}>#{shortHash}</Tag>
														<Tag color={tMeta.color} style={{marginInlineEnd: 0}}>{tMeta.label}</Tag>
													</Space>
													<Space size={4}>
														<Button
															size='small'
															type={isDiffOpen ? 'primary' : 'text'}
															ghost={isDiffOpen}
															icon={<DiffOutlined />}
															onClick={() => void toggleDiff(snap)}
														>
															差异
														</Button>
														{canRestore && canRestoreInPlace && (
															<Popover
																open={branchPopoverId === snap.id}
																onOpenChange={v => {
																	setBranchPopoverId(v ? snap.id : '');
																	if (v) {
																		setNewBranchName(`branch-v${snap.version_number}`);
																	}
																}}
																trigger='click'
																title={`从 v${snap.version_number} 拉出新分支`}
																content={
																	<Space direction='vertical' size={8} style={{width: 220}}>
																		<Input
																			size='small'
																			maxLength={32}
																			value={newBranchName}
																			placeholder='输入新分支名'
																			onChange={e => setNewBranchName(e.target.value)}
																			onPressEnter={() => newBranchName.trim() && void handleRestore(snap, newBranchName.trim())}
																		/>
																		<Button
																			size='small'
																			type='primary'
																			block
																			disabled={dirty || !newBranchName.trim()}
																			loading={restoringId === snap.id}
																			onClick={() => void handleRestore(snap, newBranchName.trim())}
																		>
																			创建分支并切换
																		</Button>
																	</Space>
																}
															>
																<Button size='small' type='text' icon={<BranchesOutlined />} disabled={dirty}>
																	建分支
																</Button>
															</Popover>
														)}
														{canRestore && (
															<Popconfirm
																title={
																	canRestoreInPlace
																		? `检出 Commit v${snap.version_number}（#${shortHash}）？`
																		: `基于 v${snap.version_number} 派生新的可编辑草稿？`
																}
																description={
																	canRestoreInPlace
																		? '当前工作区会先自动留存一条保护 Commit，零丢失切换。'
																		: '不影响已发布的正式版本，可作为新草稿继续调整。'
																}
																okText='确认切换'
																cancelText='取消'
																disabled={dirty || (restoringId !== '' && restoringId !== snap.id)}
																onConfirm={() => void handleRestore(snap)}
															>
																<Button
																	size='small'
																	icon={<RollbackOutlined />}
																	disabled={dirty}
																	loading={restoringId === snap.id}
																>
																	{canRestoreInPlace ? '检出' : '派生草稿'}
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
															? <Text type='secondary' style={{fontSize: 12}}>正在计算与父提交的差异…</Text>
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
																			<Text type='secondary'>与父提交无结构化内容差异</Text>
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
