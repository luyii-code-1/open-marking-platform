import {useEffect, useMemo, useState} from 'react';
import {
	Alert,
	App,
	Card,
	Checkbox,
	Form,
	Segmented,
	Space,
	Tag,
	Typography,
} from 'antd';
import {Button} from './Button';
import {ErrorNotice} from './EntityTable';
import {RecordSelect} from './RecordSelect';
import {useReviewWorkspace} from './ReviewWorkspace';
import {
	announceChanges,
	send,
	useResource,
	type Row,
} from './api';
import {examPath} from './examNavigation';

export const CONVERSION_DELETE_RETURN_KEY = 'omp-conversion-delete-return';

export type ConversionDeleteReturnContext = {
	schemeId: string;
	schemeName: string;
	returnHash: string;
	targetHash?: string;
	refLabel?: string;
	samePage?: boolean;
};

export function readConversionDeleteReturn(): ConversionDeleteReturnContext | null {
	try {
		const raw = sessionStorage.getItem(CONVERSION_DELETE_RETURN_KEY);
		if (!raw) {
			return null;
		}

		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed.schemeId === 'string' && typeof parsed.returnHash === 'string') {
			return parsed;
		}
	} catch {}

	return null;
}

export function writeConversionDeleteReturn(ctx: ConversionDeleteReturnContext | null) {
	try {
		if (ctx) {
			sessionStorage.setItem(CONVERSION_DELETE_RETURN_KEY, JSON.stringify(ctx));
		} else {
			sessionStorage.removeItem(CONVERSION_DELETE_RETURN_KEY);
		}
	} catch {}
}

type BindingMode = 'inherit' | 'none' | 'override';
type BindingScopeKind = 'projects' | 'subjects' | 'groups';

type ScopeConversionProps = {
	projectId: string;
	kind: BindingScopeKind;
	targetId: string;
	gradeId?: string;
	subjectId?: string;
	scopeTitle?: string;
	description?: string;
	onChanged?: () => Promise<unknown> | void;
};

type CardConversionProps = {
	projectId: string;
	groupId: string;
	subjectId?: string;
	gradeId?: string;
};

function useSchemeChoices(projectId?: string, subjectId?: string, includeArchived = false, keepSchemeId = '') {
	const schemes = useResource<Row[]>('/score-conversions', []);
	const projects = useResource<Row[]>('/projects', []);
	const projectMap = useMemo(() => new Map(projects.data.map(p => [p.id, p])), [projects.data]);
	const hasArchivedSchemes = useMemo(
		() => schemes.data.some(s => s.project_id && s.project_id !== projectId && projectMap.get(s.project_id)?.exam_status === 'archived'),
		[schemes.data, projectId, projectMap],
	);
	const records = useMemo<Row[]>(
		() =>
			[...schemes.data]
				.filter(s => {
					if (includeArchived || !s.project_id || s.project_id === projectId || s.id === keepSchemeId) {
						return true;
					}

					return projectMap.get(s.project_id)?.exam_status !== 'archived';
				})
				.sort((a, b) => Number(b.subject_id === subjectId && !!subjectId) - Number(a.subject_id === subjectId && !!subjectId)
					|| Number(b.project_id === projectId) - Number(a.project_id === projectId))
				.map(s => {
					const proj = s.project_id ? projectMap.get(s.project_id) : undefined;
					const baseName = s.project_id ? proj?.name || '其他考试' : '通用模板';
					return {
						...s,
						source_name: proj?.exam_status === 'archived' ? `${baseName}（已归档）` : baseName,
						subject_label: s.subject_name || '通用',
					};
				}),
		[schemes.data, projectId, subjectId, projectMap, includeArchived, keepSchemeId],
	);
	return {
		schemes, projects, records, hasArchivedSchemes,
	};
}

export function CardConversionFields({projectId}: {projectId?: string}) {
	const form = Form.useFormInstance();
	const enabled = Boolean(Form.useWatch('conversion_enabled', form));
	const selectedId = String(Form.useWatch('conversion_id', form) || '');
	const [showArchived, setShowArchived] = useState(false);
	const {records, hasArchivedSchemes} = useSchemeChoices(projectId, undefined, showArchived, selectedId);

	return (
		<>
			<Form.Item name='conversion_enabled' label='是否赋分' initialValue={false}>
				<Segmented<boolean>
					options={[
						{value: false, label: '不赋分'},
						{value: true, label: '启用赋分'},
					]}
					onChange={next => {
						if (!next) {
							form?.setFieldValue('conversion_id', undefined);
						}
					}}
				/>
			</Form.Item>
			{enabled && (
				<Form.Item name='conversion_id' label='赋分方案' rules={[{required: true, message: '请选择赋分方案'}]}>
					<Space wrap align='center'>
						<RecordSelect
							title='赋分方案'
							records={records}
							label={row => `${row.name}（${row.source_name || '通用模板'}）`}
							columns={[
								{title: '方案名称', dataIndex: 'name'},
								{title: '来源', dataIndex: 'source_name'},
								{title: '科目', dataIndex: 'subject_label'},
							]}
						/>
						{(hasArchivedSchemes || showArchived) && (
							<Checkbox checked={showArchived} onChange={e => setShowArchived(e.target.checked)}>
								含已归档来源
							</Checkbox>
						)}
					</Space>
				</Form.Item>
			)}
		</>
	);
}

function AdminScopeConversion({
	projectId,
	kind,
	targetId,
	gradeId,
	subjectId,
	scopeTitle,
	description,
	onChanged,
}: ScopeConversionProps) {
	const data = useResource<{project: Row; subjects: Row[]; groups: Row[]}>(
		`/conversion-bindings?project_id=${projectId}`,
		{project: {id: projectId}, subjects: [], groups: []},
	);
	const [showArchivedSchemes, setShowArchivedSchemes] = useState(false);

	const projectRow = data.data.project;
	const subjectRow = kind === 'subjects' ? data.data.subjects.find(s => s.id === targetId) : undefined;
	const groupRow = kind === 'groups' ? data.data.groups.find(g => g.id === targetId) : undefined;
	const locked = kind === 'groups' && !!groupRow?.frozen;

	const savedBinding = useMemo<{mode: BindingMode; schemeId: string; statusText: string; effectiveId: string}>(() => {
		if (kind === 'projects') {
			const hasOverride = Boolean(projectRow?.conversion_id && projectRow?.conversion_mode !== 'none');
			return {
				mode: hasOverride ? 'override' : 'none',
				schemeId: hasOverride ? String(projectRow.conversion_id) : '',
				statusText: hasOverride ? '已启用项目默认' : '不赋分',
				effectiveId: hasOverride ? String(projectRow.conversion_id) : '',
			};
		}

		if (kind === 'subjects' && gradeId) {
			const mapping = (subjectRow?.grade_conversions || {}) as Record<string, string | null>;
			if (Object.prototype.hasOwnProperty.call(mapping, gradeId)) {
				const cid = mapping[gradeId];
				return cid
					? {
						mode: 'override', schemeId: cid, statusText: '已单独指定', effectiveId: cid,
					}
					: {
						mode: 'none', schemeId: '', statusText: '本年级不赋分', effectiveId: '',
					};
			}

			const inheritedCid =
				subjectRow?.conversion_mode === 'none'
					? ''
					: subjectRow?.conversion_id || (projectRow?.conversion_mode === 'none' ? '' : projectRow?.conversion_id) || '';
			return {
				mode: 'inherit',
				schemeId: '',
				statusText: inheritedCid ? '继承自科目/项目' : '继承上级（未赋分）',
				effectiveId: String(inheritedCid),
			};
		}

		if (kind === 'subjects') {
			if (subjectRow?.conversion_mode === 'none') {
				return {
					mode: 'none', schemeId: '', statusText: '本科目不赋分', effectiveId: '',
				};
			}

			if (subjectRow?.conversion_id) {
				return {
					mode: 'override',
					schemeId: String(subjectRow.conversion_id),
					statusText: '已指定科目默认',
					effectiveId: String(subjectRow.conversion_id),
				};
			}

			const inheritedCid = projectRow?.conversion_mode === 'none' ? '' : projectRow?.conversion_id || '';
			return {
				mode: 'inherit',
				schemeId: '',
				statusText: inheritedCid ? '继承自考试项目' : '继承上级（未赋分）',
				effectiveId: String(inheritedCid),
			};
		}

		// kind === 'groups'
		if (groupRow?.conversion_mode === 'none') {
			return {
				mode: 'none', schemeId: '', statusText: '不赋分', effectiveId: '',
			};
		}

		if (groupRow?.conversion_mode === 'override' || (!groupRow?.conversion_mode && groupRow?.conversion_id && groupRow?.conversion_source === '题卡')) {
			const cid = String(groupRow?.conversion_id || '');
			return {
				mode: 'override', schemeId: cid, statusText: cid ? '已启用' : '不赋分', effectiveId: cid,
			};
		}

		const inheritedCid = String(groupRow?.conversion_id || '');
		const sourceName = groupRow?.conversion_source || '上级';
		return {
			mode: 'inherit',
			schemeId: '',
			statusText: inheritedCid ? `继承自${sourceName}` : '继承上级（未赋分）',
			effectiveId: inheritedCid,
		};
	}, [kind, gradeId, projectRow, subjectRow, groupRow]);

	const [mode, setMode] = useState<BindingMode>(savedBinding.mode);
	const [schemeId, setSchemeId] = useState(savedBinding.schemeId);
	const [busy, setBusy] = useState(false);
	const [deleteReturn, setDeleteReturn] = useState<ConversionDeleteReturnContext | null>(() => readConversionDeleteReturn());
	const {schemes, projects, records, hasArchivedSchemes} = useSchemeChoices(
		projectId,
		subjectId || (kind === 'subjects' ? targetId : undefined),
		showArchivedSchemes,
		schemeId || savedBinding.effectiveId,
	);
	const {message} = App.useApp();

	useEffect(() => {
		const syncReturn = () => setDeleteReturn(readConversionDeleteReturn());
		window.addEventListener('omp:conversion-delete-start', syncReturn);
		window.addEventListener('omp:conversion-delete-return', syncReturn);
		return () => {
			window.removeEventListener('omp:conversion-delete-start', syncReturn);
			window.removeEventListener('omp:conversion-delete-return', syncReturn);
		};
	}, []);

	useEffect(() => {
		setMode(savedBinding.mode);
		setSchemeId(savedBinding.schemeId);
	}, [savedBinding.mode, savedBinding.schemeId, targetId, gradeId]);

	const reloadAll = async () => {
		await Promise.all([data.reload(), schemes.reload(), projects.reload()]);
	};

	async function save() {
		if (locked || busy) {
			return;
		}

		if (mode === 'override' && !schemeId) {
			message.warning('请选择赋分方案');
			return;
		}

		setBusy(true);
		try {
			await send(
				'/conversion-bindings',
				{
					kind,
					id: targetId,
					...(kind === 'subjects' && gradeId ? {grade_id: gradeId} : {}),
					mode,
					conversion_id: mode === 'override' ? schemeId : null,
				},
				'PUT',
			);
			announceChanges(['score-conversions', 'groups', 'conversion-bindings', 'projects', 'subjects']);
			await reloadAll();
			await onChanged?.();
			message.success(
				mode === 'override'
					? '赋分绑定已保存'
					: mode === 'inherit'
						? '已恢复继承上级赋分设置'
						: '已设为不赋分（已解除当前作用域直接绑定）',
			);
		} catch (e) {
			message.error((e as Error).message);
		} finally {
			setBusy(false);
		}
	}

	const effectiveScheme = savedBinding.effectiveId
		? records.find(s => s.id === savedBinding.effectiveId)
		: undefined;

	const modeOptions: {value: BindingMode; label: string}[] =
		kind === 'projects'
			? [
				{value: 'none', label: '不赋分'},
				{value: 'override', label: '启用项目默认赋分'},
			]
			: [
				{value: 'inherit', label: '继承上级'},
				{value: 'none', label: '不赋分'},
				{value: 'override', label: '指定赋分方案'},
			];

	const targetMissing =
		data.loaded
		&& ((kind === 'subjects' && !subjectRow) || (kind === 'groups' && !groupRow));

	return (
		<Card size='small' id='scope-conversion-binding' title={scopeTitle}>
			<Space direction='vertical' size={14} style={{width: '100%'}}>
				<ErrorNotice error={data.error || schemes.error || projects.error} retry={reloadAll} />

				{deleteReturn && (
					<Alert
						type='info'
						showIcon
						message={`正在处理待删方案「${deleteReturn.schemeName}」的绑定引用${deleteReturn.refLabel ? `：${deleteReturn.refLabel}` : ''}`}
						description='在此调整或解除当前作用域的赋分绑定并保存后，返回赋分方案页即可自动重新核查引用。'
						action={
							<Button
								size='small'
								type='primary'
								onClick={() => {
									writeConversionDeleteReturn({...deleteReturn, samePage: false});
									if (window.location.hash !== deleteReturn.returnHash) {
										window.location.hash = deleteReturn.returnHash;
									}

									window.dispatchEvent(new CustomEvent('omp:conversion-delete-return'));
								}}
							>
								返回方案页并重新核查
							</Button>
						}
					/>
				)}

				<div className='conversion-priority-bar'>
					<Space wrap size={8}>
						<span className='conversion-priority-label'>当前生效</span>
						{savedBinding.effectiveId
							? (
								<Tag color='blue'>
									{savedBinding.statusText} · {effectiveScheme?.name || savedBinding.effectiveId}
								</Tag>
							)
							: (
								<Tag>{savedBinding.statusText}</Tag>
							)}
						{kind === 'groups' && (locked ? <Tag color='green'>已发布锁定</Tag> : <Tag>未发布 · 可修改</Tag>)}
					</Space>
					<Space size={8}>
						{kind !== 'projects' && (
							<a href={examPath({projectId, section: 'conversions'})}>管理项目赋分方案</a>
						)}
						<Button size='small' loading={data.loading || schemes.loading} onClick={() => void reloadAll()}>
							刷新
						</Button>
					</Space>
				</div>

				{locked && (
					<Alert
						type='warning'
						showIcon
						message='当前题卡成绩已发布锁定'
						description='已发布成绩沿用发布时的赋分快照；如需解绑或修改赋分设置，请先前往「成绩」中发起成绩复核。'
						action={
							kind === 'groups' && subjectId
								? (
									<Button
										size='small'
										type='primary'
										onClick={() => {
											window.location.hash = examPath({
												projectId,
												subjectId,
												gradeId,
												groupId: targetId,
												section: 'results',
											});
										}}
									>
										前往成绩复核
									</Button>
								)
								: undefined
						}
					/>
				)}

				{targetMissing && (
					<Alert type='warning' showIcon message='未找到对应的绑定作用域对象，请刷新或返回上级检查。' />
				)}

				<div className='conversion-rule-grid'>
					<div className='conversion-rule-field'>
						<span className='conversion-rule-label'>绑定方式</span>
						<Segmented<BindingMode>
							aria-label='绑定方式'
							value={mode}
							disabled={busy || locked || targetMissing}
							onChange={next => {
								setMode(next);
								if (next !== 'override') {
									setSchemeId('');
								}
							}}
							options={modeOptions}
						/>
					</div>

					{mode === 'override' && (
						<div className='conversion-rule-field'>
							<span className='conversion-rule-label'>赋分方案</span>
							<Space wrap align='center'>
								<RecordSelect
									title='赋分方案'
									records={records}
									value={schemeId}
									disabled={busy || locked || targetMissing}
									label={row => `${row.name}（${row.source_name || '通用模板'}）`}
									columns={[
										{title: '方案名称', dataIndex: 'name'},
										{title: '来源', dataIndex: 'source_name'},
										{title: '科目', dataIndex: 'subject_label'},
									]}
									onChange={setSchemeId}
								/>
								{(hasArchivedSchemes || showArchivedSchemes) && (
									<Checkbox checked={showArchivedSchemes} disabled={busy || locked} onChange={e => setShowArchivedSchemes(e.target.checked)}>
										含已归档来源
									</Checkbox>
								)}
							</Space>
						</div>
					)}

					<div className='conversion-rule-submit'>
						<Button
							type='primary'
							loading={busy}
							disabled={locked || targetMissing || (mode === 'override' && !schemeId)}
							onClick={() => void save()}
						>
							保存设置
						</Button>
					</div>
				</div>

				<Typography.Text type='secondary' style={{fontSize: 12}}>
					{description
						|| (kind === 'projects'
							? '作用于当前考试项目默认赋分（未被下级覆盖的科目与未发布题卡会继承此设置）。'
							: kind === 'subjects' && gradeId
								? '作用于当前科目下指定年级；选择「继承上级」将清除年级单独覆盖并跟随科目默认设置。'
								: kind === 'subjects'
									? '作用于当前科目默认赋分；选择「继承上级」将清除科目覆盖并跟随考试项目默认设置。'
									: '仅作用于当前题卡；选择「继承上级」将清除题卡覆盖并跟随所属年级/科目/项目设置。')}
				</Typography.Text>
			</Space>
		</Card>
	);
}

export function ScopeConversionPanel(props: ScopeConversionProps) {
	const {user} = useReviewWorkspace();
	return user.role === 'admin'
		? (
			<AdminScopeConversion {...props} />
		)
		: (
			<Alert type='info' showIcon message='赋分绑定规则由系统管理员维护' />
		);
}

export function ConversionWorkspace({projectId, groupId, subjectId, gradeId}: CardConversionProps) {
	return (
		<ScopeConversionPanel
			projectId={projectId}
			kind='groups'
			targetId={groupId}
			subjectId={subjectId}
			gradeId={gradeId}
		/>
	);
}
