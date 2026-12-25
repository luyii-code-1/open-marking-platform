import {useEffect, useRef, useState} from 'react';
import {
	Alert,
	App,
	Checkbox,
	Descriptions,
	Dropdown,
	Input,
	Modal,
	Progress,
	Space,
	Typography,
} from 'antd';
import {Table} from './DataTable';
import {Button} from './Button';
import {ListActionButton} from './ListActions';
import {MoreOutlined} from '@ant-design/icons';
import {
	announceChanges,
	download,
	request,
	send,
	type Row,
} from './api';

type HierarchyKind = 'projects' | 'subjects' | 'groups';

const KIND_LABELS: Record<HierarchyKind, string> = {
	projects: '考试项目',
	subjects: '科目',
	groups: '题卡',
};

export function useHierarchyDelete(onDeleted: () => void | Promise<unknown>) {
	const [previewState, setPreviewState] = useState<{kind: HierarchyKind; target: Row; plan: Row} | null>(null);
	const [reason, setReason] = useState(''),
		[accepted, setAccepted] = useState(false),
		[skipArchive, setSkipArchive] = useState(false),
		[busy, setBusy] = useState(false),
		[error, setError] = useState('');
	const {message} = App.useApp();
	const [job, setJob] = useState<Row | null>(null),
		done = useRef(''),
		callback = useRef(onDeleted),
		requestSeq = useRef(0);
	callback.current = onDeleted;
	const plan = previewState?.plan ?? null;
	const active = previewState ? {kind: previewState.kind, target: previewState.target} : null;
	const executing = !!plan && plan.status !== 'preview',
		jobId = plan?.job_id;
	const removesScores = plan?.target.kind === 'projects' && plan.deleted_score_history != null;
	const label = active ? KIND_LABELS[active.kind] : '';

	useEffect(() => {
		if (!jobId) {
			return;
		}

		let mounted = true,
			loading = false;
		async function poll() {
			if (loading) {
				return;
			}

			loading = true;
			try {
				const current = await request<Row>(`/jobs/${jobId}`);
				if (!mounted) {
					return;
				}

				setJob(current);
				setError(current.error_detail || '');
				if (current.status === 'completed' && done.current !== jobId) {
					done.current = jobId;
					setPreviewState(null);
					announceChanges(['projects', 'subjects', 'groups', 'templates', 'scan-batches', 'submissions', 'assignments', 'tasks', 'review-progress', 'exceptions', 'results', 'analysis', 'jobs', 'archives', 'dashboard']);
					message.success('删除完成');
					await callback.current();
				}
			} catch (e) {
				if (mounted) {
					setError((e as Error).message);
				}
			} finally {
				loading = false;
			}
		}

		void poll();
		const timer = setInterval(poll, 2000);
		return () => {
			mounted = false;
			clearInterval(timer);
		};
	}, [jobId, message]);

	async function openDelete(kind: HierarchyKind, target: Row) {
		const seq = ++requestSeq.current;
		setBusy(true);
		setError('');
		setAccepted(false);
		setSkipArchive(false);
		setJob(null);
		try {
			const nextPlan = await send<Row>(`/${kind}/${target.id}/deletion-preview`);
			if (requestSeq.current !== seq) {
				return;
			}

			const isActiveOther = nextPlan?.status !== 'preview';
			if (!isActiveOther && nextPlan?.target?.id && nextPlan.target.id !== target.id) {
				return;
			}

			const resolvedKind: HierarchyKind = (nextPlan?.target?.kind as HierarchyKind) || kind;
			const resolvedTarget: Row = nextPlan?.target?.id && nextPlan.target.id !== target.id
				? {id: nextPlan.target.id, name: nextPlan.target.name || ''}
				: target;
			setAccepted(false);
			setSkipArchive(Boolean(nextPlan?.scans_purged));
			setPreviewState({kind: resolvedKind, target: resolvedTarget, plan: nextPlan});
		} catch (e) {
			if (requestSeq.current === seq) {
				message.error((e as Error).message);
			}
		} finally {
			if (requestSeq.current === seq) {
				setBusy(false);
			}
		}
	}

	async function confirm() {
		if (!previewState || !accepted) {
			return;
		}

		const snapshot = previewState;
		const seq = requestSeq.current;
		setBusy(true);
		setError('');
		try {
			const confirmed = await send<Row>(`/deletion-plans/${snapshot.plan.id}/confirm`, {confirm: true, reason: reason.trim(), skip_archive: skipArchive});
			if (requestSeq.current !== seq) {
				return;
			}

			setPreviewState({...snapshot, plan: confirmed});
		} catch (e) {
			if (requestSeq.current === seq) {
				setError((e as Error).message);
				setAccepted(false);
			}
		} finally {
			if (requestSeq.current === seq) {
				setBusy(false);
			}
		}
	}

	const targetDisplayName = plan?.target?.name || active?.target.name || '';
	const modal = (
		<Modal title={executing ? `删除任务 · ${targetDisplayName}` : `删除${label} · ${targetDisplayName}`} width={720} styles={{body: {maxHeight: '70vh', overflowY: 'auto'}}} open={!!plan} onCancel={() => !busy && setPreviewState(null)} confirmLoading={busy} onOk={confirm} okText={skipArchive ? '直接删除（不归档）' : '归档后清理并删除'} okButtonProps={{danger: true, disabled: busy || !accepted || !!plan?.blockers?.length || !plan || plan.expires_at < Date.now() / 1000 || (!!plan.scans_purged && !skipArchive)}} cancelButtonProps={{disabled: busy}} maskClosable={!busy} footer={executing ? <Button onClick={() => setPreviewState(null)}>关闭</Button> : undefined}>
			{plan && <Space direction='vertical' size={20} style={{width: '100%'}}>
				<Typography.Text type='secondary'>{plan.path.join(' / ')}</Typography.Text>
				{executing
					? <>
						<Alert type={job?.status === 'failed' ? 'error' : 'info'} showIcon message={job?.status === 'failed' ? '删除任务中断，请核查后重试。业务记录保留，考试暂停写入。' : plan.skip_archive ? '正在清理扫描图片和业务记录。' : '正在生成归档、校验并清理扫描图片，完成后移除业务记录。'} description='关闭此窗口后任务仍会继续，可从考试的更多操作中重新查看。' />
						<Typography.Text>{job?.phase || '等待执行'}{job?.progress_total ? ` · ${job.progress_current || 0}/${job.progress_total}` : ''}</Typography.Text>
						<Progress percent={job?.progress_total ? Math.round(100 * (job.progress_current || 0) / job.progress_total) : 0} status={job?.status === 'failed' ? 'exception' : 'active'} />
						{error && <Alert type='warning' message={error} />}
						{job?.status === 'failed' && <Space>
							<Button loading={busy} onClick={async () => {
								setBusy(true);
								try {
									setJob(await send<Row>(`/jobs/${job.id}/retry`));
									setError('');
								} catch (e) {
									setError((e as Error).message);
								} finally {
									setBusy(false);
								}
							}}>重试原任务</Button>
							<Button danger loading={busy} onClick={async () => {
								setBusy(true);
								try {
									await send<Row>(`/deletion-plans/${plan.id}/cancel`);
									setPreviewState(null);
									message.success('已取消失败任务并解除考试写锁');
									await callback.current();
								} catch (e) {
									setError((e as Error).message);
								} finally {
									setBusy(false);
								}
							}}>取消并解除写锁</Button>
						</Space>}
						{plan.archive_id && <Button onClick={async () => {
							try {
								await download(`/archives/${plan.archive_id}/download`, '考试归档.zip');
							} catch (e) {
								setError((e as Error).message);
							}
						}}>下载本次归档</Button>}
					</>
					: <>
						<Alert type='warning' showIcon message='以下业务记录将从日常功能中移除，已领取的相关阅卷任务也将失效。' />
						<Table rowKey='kind' size='middle' pagination={false} dataSource={plan.counts} columns={[{title: '涉及记录', dataIndex: 'label'}, {title: '数量', dataIndex: 'count', width: 100}]} />
						<Descriptions size='small' column={2} items={[
							{label: '涉及题目编号', children: plan.question_count},
							{label: removesScores ? '删除评分流水' : '保留评分流水', children: removesScores ? plan.deleted_score_history : plan.retained_score_history},
							{label: removesScores ? '删除结分记录' : '保留结分记录', children: removesScores ? plan.deleted_score_results : plan.retained_score_results},
							{label: '取消待执行后台任务', children: plan.cancel_pending_jobs},
							{label: '清除重阅队列', children: plan.runtime_regrades},
							{label: '失效文件释放清单', children: plan.invalidate_release_plans},
							{label: '保留项目归档', children: plan.retained_archives},
							{label: '清理扫描页', children: plan.scan_pages},
						]} />
						<Typography.Paragraph type='secondary'>确认后将暂停本考试写入，清理以上范围内的业务记录和扫描图片。{skipArchive ? '本次跳过归档。' : '系统会先生成并校验项目归档，可在“归档文件”下载。'}清理中断可重试。</Typography.Paragraph>
						<Button onClick={async () => {
							try {
								await download(`/deletion-plans/${plan.id}/manifest`, '删除影响清单.json');
							} catch (e) {
								setError((e as Error).message);
							}
						}}>下载完整影响清单</Button>
						{plan.blockers.map((item: Row) => <Alert key={item.id} type='warning' message={item.reason} />)}
						{plan.expires_at < Date.now() / 1000 && <Alert type='warning' message='预览已过期，请重新预览。' />}
						{error && <Alert type='error' message={error} action={active && <Button onClick={() => void openDelete(active.kind, active.target)} disabled={busy}>重新预览</Button>} />}
						<div style={{width: '100%'}}><Typography.Paragraph>删除说明（选填）</Typography.Paragraph><Input.TextArea value={reason} disabled={busy} onChange={event => setReason(event.target.value)} rows={2} maxLength={1000} /></div>
						{plan.scans_purged && <Alert type='info' showIcon message='该考试的扫描原卷已清理，无法再生成新归档，需直接删除。' />}
						<Checkbox checked={skipArchive} disabled={busy || !!plan.scans_purged} onChange={event => setSkipArchive(event.target.checked)}>不归档，直接删除项目及扫描数据（跳过归档打包，删除后无法通过归档恢复）</Checkbox>
						<Checkbox checked={accepted} disabled={busy} onChange={event => setAccepted(event.target.checked)}>已核对以上范围，确认删除“{targetDisplayName}”</Checkbox>
						<Typography.Text type='secondary'>预览有效期10分钟；数据发生变化时需重新预览。</Typography.Text>
					</>}
			</Space>}
		</Modal>
	);

	return {openDelete, busy, modal};
}

export function HierarchyDelete({kind, target, onDeleted, trigger}: {kind: HierarchyKind; target: Row; onDeleted: () => void | Promise<unknown>; trigger?: 'menu' | 'button'}) {
	const {openDelete, busy, modal} = useHierarchyDelete(onDeleted);
	const label = KIND_LABELS[kind];
	return <>
		{trigger === 'button'
			? (
				<ListActionButton danger loading={busy} onClick={() => void openDelete(kind, target)}>
					删除{label}
				</ListActionButton>
			)
			: (
				<Dropdown menu={{
					items: [{
						key: 'delete', label: `删除${label}`, danger: true, onClick: () => void openDelete(kind, target),
					}],
				}}>
					<ListActionButton icon={<MoreOutlined />} loading={busy} aria-label={`${target.name}更多操作`} />
				</Dropdown>
			)}
		{modal}
	</>;
}
