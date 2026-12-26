import {useCallback, useEffect, useState} from 'react';
import {
	DashboardOutlined,
	LoadingOutlined,
	ReloadOutlined,
	WifiOutlined,
} from '@ant-design/icons';
import {
	Card,
	Modal,
	Popover,
	Space,
	Tag,
	Typography,
} from 'antd';
import {Button} from './Button';
import {
	currentToken,
	getClientLatencySnapshot,
	OVERVIEW_REFRESH_INTERVAL_MS,
	request,
	subscribeClientLatency,
	type ClientLatencySnapshot,
} from './api';
import {probeRealtimeLatency} from './RealtimeStatus';

export type ServerLoadLevel = 'fast' | 'normal' | 'light' | 'medium' | 'high';

export type ServerLoadData = {
	load_1m: number;
	load_5m: number;
	load_15m: number;
	cpu_count: number;
	ratio: number;
	level: ServerLoadLevel;
	label: string;
	message: string;
	sampled_at: number;
};

const LEVEL_META: Record<ServerLoadLevel, {color: string; tagColor: string; dotClass: string}> = {
	fast: {color: '#16a34a', tagColor: 'success', dotClass: 'is-fast'},
	normal: {color: '#10b981', tagColor: 'green', dotClass: 'is-normal'},
	light: {color: '#0284c7', tagColor: 'processing', dotClass: 'is-light'},
	medium: {color: '#d97706', tagColor: 'warning', dotClass: 'is-medium'},
	high: {color: '#dc2626', tagColor: 'error', dotClass: 'is-high'},
};

type StoreSnapshot = {data: ServerLoadData | null; error: string; loading: boolean};
let storeState: StoreSnapshot = {data: null, error: '', loading: false};
const storeListeners = new Set<(snap: StoreSnapshot) => void>();
let inflight: Promise<void> | null = null;
let lastFetchedAt = 0;

function emitStore() {
	for (const fn of storeListeners) {
		fn(storeState);
	}
}

async function fetchServerLoad(force = false) {
	if (!currentToken()) {
		return;
	}

	if (!force && document.hidden) {
		return;
	}

	if (inflight) {
		return inflight;
	}

	const now = Date.now();
	if (lastFetchedAt > 0 && now - lastFetchedAt < OVERVIEW_REFRESH_INTERVAL_MS) {
		return;
	}

	lastFetchedAt = now;
	storeState = {...storeState, loading: true};
	emitStore();
	inflight = request<ServerLoadData>('/system/load', {timeoutMs: 8000})
		.then(data => {
			storeState = {data, error: '', loading: false};
			emitStore();
		})
		.catch(err => {
			storeState = {...storeState, error: err instanceof Error ? err.message : '负载获取失败', loading: false};
			emitStore();
		})
		.finally(() => {
			inflight = null;
		});
	return inflight;
}

export function useServerLoad(enabled = true) {
	const [snap, setSnap] = useState<StoreSnapshot>(storeState);
	const [latency, setLatency] = useState<ClientLatencySnapshot>(getClientLatencySnapshot);

	useEffect(() => {
		if (!enabled) {
			return;
		}

		storeListeners.add(setSnap);
		if (!storeState.data) {
			void fetchServerLoad(true);
		}

		const unsubLatency = subscribeClientLatency(setLatency);
		return () => {
			storeListeners.delete(setSnap);
			unsubLatency();
		};
	}, [enabled]);

	const refresh = useCallback(() => {
		probeRealtimeLatency();
		void fetchServerLoad(true);
	}, []);

	return {...snap, latency, refresh};
}

function latencyLabel(ms: number | null) {
	if (ms === null) {
		return '测速中';
	}

	if (ms < 150) {
		return `${ms}ms`;
	}

	if (ms < 500) {
		return `${ms}ms`;
	}

	return `${ms}ms`;
}

function diagnosePerformance(data: ServerLoadData | null, latency: ClientLatencySnapshot): {text: string; tone: 'success' | 'warning' | 'error' | 'info'} {
	const rtt = latency.avgMs ?? latency.lastMs;
	if (!data) {
		if (rtt !== null && rtt >= 800) {
			return {text: '网络响应较慢，正在重连获取服务器状态', tone: 'warning'};
		}

		return {text: '正在采集服务器运行与网络延迟指标', tone: 'info'};
	}

	if (data.level === 'high') {
		return {text: data.message, tone: 'error'};
	}

	if (data.level === 'medium') {
		return {text: data.message, tone: 'warning'};
	}

	if (rtt !== null && rtt >= 800) {
		return {text: '服务器运行正常，当前偏慢主要来自网络波动', tone: 'warning'};
	}

	if (rtt !== null && rtt >= 350) {
		return {text: '服务器运行正常，当前网络存在轻微延迟', tone: 'info'};
	}

	return {text: `${data.message}，当前网络连接流畅`, tone: 'success'};
}

export type ReviewQueueBadgeState = {
	queued: number;
	failed: number;
	conflicts: number;
	storageError?: string;
	onOpenQueue: () => void;
};

function LoadDetailsContent({
	data,
	latency,
	error,
	loading,
	onRefresh,
	queueState,
}: {
	data: ServerLoadData | null;
	latency: ClientLatencySnapshot;
	error: string;
	loading: boolean;
	onRefresh: () => void;
	queueState?: ReviewQueueBadgeState;
}) {
	const meta = data ? LEVEL_META[data.level] || LEVEL_META.normal : LEVEL_META.normal;
	const diagnosis = diagnosePerformance(data, latency);
	const rtt = latency.lastMs;
	const pendingTotal = (queueState?.queued ?? 0) + (queueState?.failed ?? 0) + (queueState?.conflicts ?? 0);

	return (
		<div className='load-detail-panel'>
			<div className='load-detail-head'>
				<Space size={6}>
					<span className={`load-dot ${data ? meta.dotClass : 'is-unknown'}`} />
					<strong>{data ? data.label : '检测中'}</strong>
					{data && <Tag color={meta.tagColor} style={{marginInlineEnd: 0}}>负载比 {(data.ratio * 100).toFixed(0)}%</Tag>}
				</Space>
				<Button size='small' type='text' icon={<ReloadOutlined spin={loading} />} onClick={onRefresh}>刷新</Button>
			</div>
			<div className={`load-detail-diagnosis is-${diagnosis.tone}`}>{diagnosis.text}</div>
			{error && <Typography.Text type='danger' style={{fontSize: 12}}>{error}</Typography.Text>}
			<div className='load-metrics-grid'>
				<div className='load-metric-cell'>
					<span>1 分钟负载</span>
					<strong>{data ? data.load_1m.toFixed(2) : '—'}</strong>
				</div>
				<div className='load-metric-cell'>
					<span>5 分钟负载</span>
					<strong>{data ? data.load_5m.toFixed(2) : '—'}</strong>
				</div>
				<div className='load-metric-cell'>
					<span>15 分钟负载</span>
					<strong>{data ? data.load_15m.toFixed(2) : '—'}</strong>
				</div>
			</div>
			<div className='load-detail-foot'>
				<span><WifiOutlined /> 网络往返延迟：<strong>{rtt !== null ? `${rtt} ms` : '—'}</strong>{latency.avgMs !== null ? `（均值 ${latency.avgMs} ms）` : ''}</span>
				{data && <span>核心：{data.cpu_count} 核</span>}
			</div>
			{queueState && (pendingTotal > 0 || queueState.storageError) && (
				<div className='load-detail-queue'>
					<span>
						{queueState.storageError
							? `本地保存异常：${queueState.storageError}`
							: (queueState.failed + queueState.conflicts > 0
								? `${queueState.failed + queueState.conflicts} 份评分待处理`
								: `${queueState.queued} 份评分正在提交`)}
					</span>
					<Button size='small' type='link' onClick={queueState.onOpenQueue}>查看记录</Button>
				</div>
			)}
		</div>
	);
}

export function ServerLoadIndicator({compact = false, disabled = false, queueState}: {compact?: boolean; disabled?: boolean; queueState?: ReviewQueueBadgeState}) {
	const {data, latency, error, loading, refresh} = useServerLoad(!disabled);
	const [modalOpen, setModalOpen] = useState(false);
	const queueIssues = (queueState?.failed ?? 0) + (queueState?.conflicts ?? 0);
	const queueUploading = (queueState?.queued ?? 0) > 0 && queueIssues === 0 && !queueState?.storageError;
	if (disabled && !queueState?.storageError && queueIssues === 0 && !queueUploading) {
		return null;
	}

	const meta = data ? LEVEL_META[data.level] || LEVEL_META.normal : LEVEL_META.normal;
	const rtt = latency.lastMs;
	const slowNet = data && !['medium', 'high'].includes(data.level) && rtt !== null && rtt >= 800;
	const hasQueueError = Boolean(queueState?.storageError || queueIssues > 0);
	const dotClass = hasQueueError ? 'is-high' : !data ? 'is-unknown' : slowNet ? 'is-medium' : meta.dotClass;
	const shortText = hasQueueError
		? (queueIssues > 0 ? `待处理 ${queueIssues}` : '保存异常')
		: queueUploading
			? (queueState!.queued > 1 ? `提交中 ${queueState!.queued}` : '提交中')
			: (!data ? '状态' : slowNet ? '网络慢' : data.label);

	if (compact) {
		return (
			<>
				<button
					type='button'
					className={`load-indicator-pill is-compact ${dotClass}${queueUploading ? ' is-uploading' : ''}`}
					aria-label={`服务器状态：${shortText}`}
					onClick={() => setModalOpen(true)}
				>
					{queueUploading ? <LoadingOutlined className='load-sync-spin' /> : <span className={`load-dot ${dotClass}`} />}
					<span className='load-pill-text'>{shortText}</span>
					{rtt !== null && <span className='load-pill-ms'>{rtt}ms</span>}
				</button>
				<Modal
					open={modalOpen}
					title={<Space size={6}><DashboardOutlined /><span>服务器负载与网络延迟</span></Space>}
					footer={null}
					onCancel={() => setModalOpen(false)}
					width={360}
				>
					<LoadDetailsContent data={data} latency={latency} error={error} loading={loading} onRefresh={refresh} queueState={queueState} />
				</Modal>
			</>
		);
	}

	return (
		<Popover
			trigger={['click', 'hover']}
			placement='bottomRight'
			content={<LoadDetailsContent data={data} latency={latency} error={error} loading={loading} onRefresh={refresh} queueState={queueState} />}
		>
			<button
				type='button'
				className={`load-indicator-pill ${dotClass}${queueUploading ? ' is-uploading' : ''}`}
				aria-label={`服务器状态：${shortText}`}
				onClick={hasQueueError ? queueState?.onOpenQueue : undefined}
			>
				{queueUploading ? <LoadingOutlined className='load-sync-spin' /> : <span className={`load-dot ${dotClass}`} />}
				<span className='load-pill-text'>{shortText}</span>
				<span className='load-pill-sep'>·</span>
				<span className='load-pill-ms'>{latencyLabel(rtt)}</span>
			</button>
		</Popover>
	);
}

export function ServerLoadOverviewCard() {
	const {data, latency, error, loading, refresh} = useServerLoad(true);
	const meta = data ? LEVEL_META[data.level] || LEVEL_META.normal : LEVEL_META.normal;
	const diagnosis = diagnosePerformance(data, latency);
	const rtt = latency.lastMs;

	return (
		<Card size='small' className='dash-load-card'>
			<div className='dash-load-row'>
				<div className='dash-load-left'>
					<span className={`load-dot ${data ? meta.dotClass : 'is-unknown'}`} />
					<div className='dash-load-title'>
						<Space size={6} wrap>
							<strong>服务器运行状态</strong>
							<Tag color={data ? meta.tagColor : 'default'} style={{marginInlineEnd: 0}}>
								{data ? data.label : '检测中'}
							</Tag>
						</Space>
						<Typography.Text type='secondary' style={{fontSize: 12}}>
							{error ? error : diagnosis.text}
						</Typography.Text>
					</div>
				</div>
				<div className='dash-load-metrics'>
					<div className='dash-load-chip'>
						<span>1 / 5 / 15 分钟负载</span>
						<strong>{data ? `${data.load_1m.toFixed(2)} / ${data.load_5m.toFixed(2)} / ${data.load_15m.toFixed(2)}` : '—'}</strong>
					</div>
					<div className='dash-load-chip'>
						<span>本机请求延迟</span>
						<strong>{rtt !== null ? `${rtt} ms` : '—'}</strong>
					</div>
					<Button size='small' type='text' icon={<ReloadOutlined spin={loading} />} onClick={refresh} aria-label='刷新服务器负载' />
				</div>
			</div>
		</Card>
	);
}
