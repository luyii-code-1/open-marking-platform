import {
	useEffect,
	useRef,
	useState,
	type ReactNode,
} from 'react';
import {
	CompressOutlined,
	EyeOutlined,
	RadarChartOutlined,
	RotateRightOutlined,
	ZoomInOutlined,
	ZoomOutOutlined,
} from '@ant-design/icons';
import {
	Alert,
	Empty,
	Modal,
	Segmented,
	Space,
	Spin,
	Tag,
	Typography,
} from 'antd';
import {Button} from './Button';
import {requestBlob} from './api';
import {loadImageSheet, type ReviewSheet} from './reviewImages';
import {ReviewImage} from './ReviewImage';
import {
	OsdOverlay,
	useOsdEnabled,
	type OsdGeometry,
	type RecognitionOsd,
} from './OsdOverlay';

export type LazySheetPage = {
	key?: string;
	label: string;
	src: string;
	badge?: string;
	side?: 'front' | 'back' | string;
	geometry?: OsdGeometry | null;
	osd?: RecognitionOsd | null;
	candidateNumber?: string | null;
	selections?: Record<string, string[]> | null;
	absentMark?: boolean | null;
	anonymous?: boolean;
};

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;

function isReviewSheetPath(src: string): string | null {
	try {
		const target = new URL(src, window.location.origin);
		if (target.origin !== window.location.origin) {
			return null;
		}

		if (/^\/api\/v1\/(?:tasks\/[^/]+|analysis\/groups\/[^/]+\/answers\/[^/]+\/[^/]+)\/image$/.test(target.pathname)) {
			return target.pathname.slice('/api/v1'.length);
		}
	} catch {}

	return null;
}

export function FullscreenSheetModal({
	open,
	title = '查看原卷',
	pages,
	initialIndex = 0,
	extraHeader,
	onClose,
}: {
	open: boolean;
	title?: string;
	pages: LazySheetPage[];
	initialIndex?: number;
	extraHeader?: ReactNode;
	onClose: () => void;
}) {
	const [activeIdx, setActiveIdx] = useState(initialIndex);
	const [zoom, setZoom] = useState(1);
	const [rotate, setRotate] = useState(0);
	const [pan, setPan] = useState({x: 0, y: 0});
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState('');
	const [blobUrl, setBlobUrl] = useState('');
	const [reviewSheet, setReviewSheet] = useState<ReviewSheet | null>(null);
	const [osdEnabled, toggleOsd] = useOsdEnabled();
	const drag = useRef<{x: number; y: number; px: number; py: number} | null>(null);
	const viewportRef = useRef<HTMLDivElement | null>(null);
	const urlCache = useRef<Map<string, string>>(new Map());

	useEffect(() => {
		if (!open) {
			return;
		}

		const el = viewportRef.current;
		if (!el) {
			return;
		}

		const onNativeWheel = (e: WheelEvent) => {
			e.preventDefault();
			e.stopPropagation();
			const delta = e.deltaY < 0 ? 0.2 : -0.2;
			setZoom(z => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number((z + delta).toFixed(2)))));
		};

		el.addEventListener('wheel', onNativeWheel, {passive: false});
		return () => el.removeEventListener('wheel', onNativeWheel);
	}, [open]);

	useEffect(() => {
		if (!open) {
			urlCache.current.forEach(url => URL.revokeObjectURL(url));
			urlCache.current.clear();
			setBlobUrl('');
			setReviewSheet(null);
			setError('');
			setLoading(false);
			return;
		}

		setActiveIdx(Math.min(Math.max(0, initialIndex), Math.max(0, pages.length - 1)));
		setZoom(1);
		setRotate(0);
		setPan({x: 0, y: 0});
	}, [open, initialIndex, pages.length]);

	useEffect(() => {
		return () => {
			urlCache.current.forEach(url => URL.revokeObjectURL(url));
			urlCache.current.clear();
		};
	}, []);

	const current = pages[activeIdx];

	useEffect(() => {
		if (!open || !current?.src) {
			setBlobUrl('');
			setReviewSheet(null);
			setError('');
			return;
		}

		let cancelled = false;
		const src = current.src;
		if (src.startsWith('blob:') || src.startsWith('data:')) {
			setReviewSheet(null);
			setError('');
			setLoading(false);
			setBlobUrl(src);
			return;
		}

		const sheetPath = isReviewSheetPath(src);
		if (sheetPath) {
			setBlobUrl('');
			setReviewSheet(null);
			setError('');
			setLoading(true);
			void loadImageSheet(sheetPath)
				.then(sheet => {
					if (!cancelled) {
						setReviewSheet(sheet);
					}
				})
				.catch(e => {
					if (!cancelled) {
						setError((e as Error).message || '加载原卷图像失败');
					}
				})
				.finally(() => {
					if (!cancelled) {
						setLoading(false);
					}
				});
			return () => {
				cancelled = true;
			};
		}

		const cached = urlCache.current.get(src);
		if (cached) {
			setReviewSheet(null);
			setError('');
			setLoading(false);
			setBlobUrl(cached);
			return;
		}

		setBlobUrl('');
		setReviewSheet(null);
		setError('');
		setLoading(true);
		void (async () => {
			try {
				const target = new URL(src, window.location.origin);
				const sameOrigin = target.origin === window.location.origin;
				const blob = sameOrigin && target.pathname.startsWith('/api/v1/')
					? await requestBlob(target.pathname.slice('/api/v1'.length) + target.search, {timeoutMs: 30000})
					: await fetch(target.href).then(async res => {
						if (!res.ok) {
							throw new Error(`原卷图像加载失败（${res.status}）`);
						}

						return res.blob();
					});
				if (cancelled) {
					return;
				}

				const objectUrl = URL.createObjectURL(blob);
				urlCache.current.set(src, objectUrl);
				setBlobUrl(objectUrl);
			} catch (e) {
				if (!cancelled) {
					setError((e as Error).message || '原卷图像加载失败');
				}
			} finally {
				if (!cancelled) {
					setLoading(false);
				}
			}
		})();

		return () => {
			cancelled = true;
		};
	}, [open, current?.src]);

	function resetView() {
		setZoom(1);
		setRotate(0);
		setPan({x: 0, y: 0});
	}

	return (
		<Modal
			open={open}
			title={
				<Space wrap size={10}>
					<span>{title}</span>
					{current?.badge && <Tag color='blue'>{current.badge}</Tag>}
					{extraHeader}
				</Space>
			}
			width='100vw'
			style={{top: 0, maxWidth: '100vw', paddingBottom: 0}}
			styles={{
				content: {
					borderRadius: 0, minHeight: '100vh', display: 'flex', flexDirection: 'column', padding: '12px 16px',
				},
				body: {
					flex: 1, display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 8, overflow: 'hidden',
				},
			}}
			footer={null}
			onCancel={onClose}
			destroyOnHidden
		>
			<div style={{
				display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexShrink: 0,
			}}>
				<Space wrap size={8}>
					{pages.length > 1
						? (
							<Segmented
								value={activeIdx}
								onChange={value => {
									setActiveIdx(Number(value));
									resetView();
								}}
								options={pages.map((p, idx) => ({value: idx, label: p.label}))}
							/>
						)
						: (
							<Typography.Text type='secondary'>{current?.label || '原卷图像'}</Typography.Text>
						)}
				</Space>
				<Space wrap size={6}>
					{Boolean(current?.geometry || current?.osd) && (
						<Button
							size='small'
							type={osdEnabled ? 'primary' : 'default'}
							icon={<RadarChartOutlined />}
							onClick={toggleOsd}
						>
							{osdEnabled ? '隐藏 OSD 识读层' : '显示 OSD 识读层'}
						</Button>
					)}
					<Button size='small' icon={<ZoomOutOutlined />} disabled={zoom <= MIN_ZOOM} onClick={() => setZoom(z => Math.max(MIN_ZOOM, Number((z - ZOOM_STEP).toFixed(2))))}>缩小</Button>
					<Button size='small' onClick={resetView} icon={<CompressOutlined />}>{Math.round(zoom * 100)}% 复位</Button>
					<Button size='small' icon={<ZoomInOutlined />} disabled={zoom >= MAX_ZOOM} onClick={() => setZoom(z => Math.min(MAX_ZOOM, Number((z + ZOOM_STEP).toFixed(2))))}>放大</Button>
					<Button size='small' icon={<RotateRightOutlined />} onClick={() => setRotate(r => (r + 90) % 360)}>旋转 90°</Button>
					<Typography.Text type='secondary' style={{fontSize: 12}}>滚轮缩放 · 拖拽平移</Typography.Text>
				</Space>
			</div>

			<div
				ref={viewportRef}
				style={{
					flex: 1,
					minHeight: 'calc(100vh - 126px)',
					position: 'relative',
					overflow: 'hidden',
					overscrollBehavior: 'contain',
					borderRadius: 8,
					background: '#0f172a',
					display: 'flex',
					alignItems: 'center',
					justifyContent: 'center',
					cursor: drag.current ? 'grabbing' : 'grab',
					userSelect: 'none',
					touchAction: 'none',
				}}
				onPointerDown={e => {
					drag.current = {
						x: e.clientX, y: e.clientY, px: pan.x, py: pan.y,
					};
					e.currentTarget.setPointerCapture(e.pointerId);
				}}
				onPointerMove={e => {
					const d = drag.current;
					if (d) {
						setPan({x: d.px + e.clientX - d.x, y: d.py + e.clientY - d.y});
					}
				}}
				onPointerUp={() => {
					drag.current = null;
				}}
				onPointerCancel={() => {
					drag.current = null;
				}}
			>
				{loading
					? (
						<Spin size='large' tip='正在加载高清原卷…' />
					)
					: error
						? (
							<Alert type='error' showIcon message={error} />
						)
						: reviewSheet
							? (
								<ReviewImage
									sheet={reviewSheet}
									style={{
										maxWidth: '100%',
										maxHeight: '100%',
										transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom}) rotate(${rotate}deg)`,
										transformOrigin: 'center center',
									}}
								/>
							)
							: blobUrl
								? (
									<div
										style={{
											position: 'relative',
											display: 'inline-block',
											lineHeight: 0,
											transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom}) rotate(${rotate}deg)`,
											transformOrigin: 'center center',
										}}
									>
										<img
											src={blobUrl}
											alt={current?.label || '原卷'}
											draggable={false}
											style={{
												display: 'block',
												maxWidth: 'calc(100vw - 48px)',
												maxHeight: 'calc(100vh - 140px)',
												objectFit: 'contain',
												background: '#ffffff',
												boxShadow: '0 8px 32px rgba(0,0,0,0.45)',
											}}
										/>
										{Boolean(current?.geometry || current?.osd) && (
											<OsdOverlay
												enabled={osdEnabled}
												geometry={current?.geometry}
												osd={current?.osd}
												side={current?.side}
												candidateNumber={current?.anonymous ? undefined : current?.candidateNumber}
												selections={current?.selections}
												absentMark={current?.anonymous ? undefined : current?.absentMark}
												anonymous={current?.anonymous}
											/>
										)}
									</div>
								)
								: (
									<Empty description={<span style={{color: '#cbd5e1'}}>暂无原卷图像</span>} />
								)}
			</div>
		</Modal>
	);
}

export function LazySheetTrigger({
	pages,
	title = '查看原卷',
	buttonLabel = '点击全屏查看原卷',
	description = '默认不自动加载原卷图像以节省流量与加速页面，点击后全屏弹窗加载并支持缩放平移。',
	compact = false,
}: {
	pages: LazySheetPage[];
	title?: string;
	buttonLabel?: string;
	description?: string;
	compact?: boolean;
}) {
	const [open, setOpen] = useState(false);
	const [initialIndex, setInitialIndex] = useState(0);

	if (!pages.length) {
		return <Typography.Text type='secondary'>暂无原卷图像</Typography.Text>;
	}

	return (
		<>
			{compact
				? (
					<Space wrap size={6}>
						{pages.map((p, idx) => (
							<Button
								key={p.key || p.src || idx}
								size='small'
								icon={<EyeOutlined />}
								onClick={() => {
									setInitialIndex(idx);
									setOpen(true);
								}}
							>
								{pages.length > 1 ? `查看${p.label}` : buttonLabel}
							</Button>
						))}
					</Space>
				)
				: (
					<div
						style={{
							display: 'flex',
							flexWrap: 'wrap',
							alignItems: 'center',
							justifyContent: 'space-between',
							gap: 10,
							padding: '10px 14px',
							borderRadius: 8,
							border: '1px dashed #cbd5e1',
							background: '#f8fafc',
						}}
					>
						<Space direction='vertical' size={2}>
							<Typography.Text strong>{title}</Typography.Text>
							<Typography.Text type='secondary' style={{fontSize: 12}}>{description}</Typography.Text>
						</Space>
						<Space wrap size={6}>
							{pages.map((p, idx) => (
								<Button
									key={p.key || p.src || idx}
									type={idx === 0 ? 'primary' : 'default'}
									ghost={idx === 0}
									icon={<EyeOutlined />}
									onClick={() => {
										setInitialIndex(idx);
										setOpen(true);
									}}
								>
									{pages.length > 1 ? `查看${p.label}` : buttonLabel}
								</Button>
							))}
						</Space>
					</div>
				)}
			<FullscreenSheetModal
				open={open}
				title={title}
				pages={pages}
				initialIndex={initialIndex}
				onClose={() => setOpen(false)}
			/>
		</>
	);
}
