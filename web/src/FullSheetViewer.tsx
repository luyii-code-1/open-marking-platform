import {useEffect, useRef, useState} from 'react';
import {
	Alert,
	Empty,
	Modal,
	Segmented,
	Space,
	Spin,
	Typography,
} from 'antd';
import {
	CompressOutlined,
	RadarChartOutlined,
	RotateRightOutlined,
	ZoomInOutlined,
	ZoomOutOutlined,
} from '@ant-design/icons';
import {Button} from './Button';
import {request, requestBlob} from './api';
import {validatePage} from './reviewImages';
import {
	OsdOverlay,
	useOsdEnabled,
	type OsdGeometry,
	type RecognitionOsd,
} from './OsdOverlay';

type FullSheetPageSource = {
	key: string;
	sha256?: string;
	direct_url?: string;
	proxy_url: string;
	width?: number;
	height?: number;
	side?: string;
	page_num?: number;
	redact_boxes?: number[][];
	server_redacted?: boolean;
	recognition_osd?: RecognitionOsd | null;
	selections?: Record<string, string[]>;
};

type FullSheetManifest = {
	delivery: string;
	pages: FullSheetPageSource[];
	osd_geometry?: OsdGeometry | null;
};

type RedactedPage = {
	key: string;
	side: string;
	pageNum: number;
	width: number;
	height: number;
	url: string;
	recognition_osd?: RecognitionOsd | null;
	selections?: Record<string, string[]>;
};

async function fetchPageBlob(source: FullSheetPageSource): Promise<Blob> {
	if (source.direct_url) {
		try {
			const resp = await fetch(source.direct_url, {
				credentials: 'omit',
				referrerPolicy: 'no-referrer',
				signal: AbortSignal.timeout(12000),
			});
			if (resp.ok) {
				const verified = await validatePage(await resp.blob(), source);
				return verified.blob;
			}
		} catch {
			// Fallback to authenticated proxy URL when direct object-storage request fails CORS/expiry.
		}
	}

	const verified = await validatePage(await requestBlob(source.proxy_url, {timeoutMs: 30000}), source);
	return verified.blob;
}

async function redactInBrowser(source: FullSheetPageSource, blob: Blob): Promise<RedactedPage> {
	const bitmap = await createImageBitmap(blob);
	try {
		const canvas = document.createElement('canvas');
		canvas.width = bitmap.width;
		canvas.height = bitmap.height;
		const ctx = canvas.getContext('2d');
		if (!ctx) {
			throw new Error('浏览器画布初始化失败');
		}

		ctx.drawImage(bitmap, 0, 0);
		const boxes = source.redact_boxes || [];
		for (const [rx, ry, rw, rh] of boxes) {
			ctx.fillStyle = '#ffffff';
			ctx.fillRect(rx, ry, rw, rh);
		}

		const sanitizedBlob = await new Promise<Blob>((resolve, reject) => {
			canvas.toBlob(result => (result ? resolve(result) : reject(new Error('无法加载全卷'))), 'image/jpeg', 0.92);
		});
		return {
			key: source.key,
			side: source.side || 'front',
			pageNum: source.page_num || 1,
			width: bitmap.width,
			height: bitmap.height,
			url: URL.createObjectURL(sanitizedBlob),
			recognition_osd: source.recognition_osd,
			selections: source.selections,
		};
	} finally {
		bitmap.close();
	}
}

export function FullSheetViewer({
	taskId,
	open,
	onClose,
	afterClose,
}: {
	taskId: string;
	open: boolean;
	onClose: () => void;
	afterClose?: () => void;
}) {
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState('');
	const [pages, setPages] = useState<RedactedPage[]>([]);
	const [osdGeometry, setOsdGeometry] = useState<OsdGeometry | null>(null);
	const [osdEnabled, toggleOsd] = useOsdEnabled();
	const [activeIdx, setActiveIdx] = useState(0);
	const [zoom, setZoom] = useState(1);
	const [rotate, setRotate] = useState(0);
	const [pan, setPan] = useState({x: 0, y: 0});
	const drag = useRef<{x: number; y: number; px: number; py: number} | null>(null);
	const urlsRef = useRef<string[]>([]);

	useEffect(() => {
		urlsRef.current.forEach(url => URL.revokeObjectURL(url));
		urlsRef.current = [];
		setPages([]);
		if (!open || !taskId) {
			return;
		}

		let active = true;
		setLoading(true);
		setError('');
		setZoom(1);
		setRotate(0);
		setPan({x: 0, y: 0});
		setActiveIdx(0);
		void (async () => {
			const rendered: RedactedPage[] = [];
			try {
				const manifest = await request<FullSheetManifest>(`/tasks/${taskId}/full-sheet-manifest`, {
					timeoutMs: 15000,
					cache: 'no-store',
				});
				for (const source of manifest.pages) {
					const rawBlob = await fetchPageBlob(source);
					if (!active) {
						rendered.forEach(p => URL.revokeObjectURL(p.url));
						return;
					}

					rendered.push(await redactInBrowser(source, rawBlob));
				}

				if (!active) {
					rendered.forEach(p => URL.revokeObjectURL(p.url));
					return;
				}

				urlsRef.current.forEach(url => URL.revokeObjectURL(url));
				urlsRef.current = rendered.map(p => p.url);
				setPages(rendered);
				setOsdGeometry(manifest.osd_geometry || null);
			} catch (e) {
				rendered.forEach(p => URL.revokeObjectURL(p.url));
				if (active) {
					setPages([]);
					setError((e as Error).message || '无法加载完整答卷');
				}
			} finally {
				if (active) {
					setLoading(false);
				}
			}
		})();

		return () => {
			active = false;
		};
	}, [open, taskId]);

	useEffect(() => {
		return () => {
			urlsRef.current.forEach(url => URL.revokeObjectURL(url));
			urlsRef.current = [];
		};
	}, []);

	const current = pages[activeIdx];

	return (
		<Modal
			title='查看全卷（已脱敏）'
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
			open={open}
			footer={null}
			onCancel={onClose}
			afterOpenChange={nextOpen => {
				if (!nextOpen) {
					afterClose?.();
				}
			}}
			destroyOnHidden
		>
			<div style={{
				flex: 1, display: 'flex', flexDirection: 'column', gap: 10, minHeight: 0,
			}}>
				<Alert
					type='info'
					showIcon
					message='此全卷仅用于辅助结合上下文判卷，浏览器已在本地将姓名、准考证号与条码区域覆盖隐藏。'
				/>
				{error && <Alert type='error' showIcon message={error} />}
				<div style={{
					display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, flexShrink: 0,
				}}>
					{pages.length > 1
						? (
							<Segmented
								value={activeIdx}
								onChange={value => {
									setActiveIdx(Number(value));
									setZoom(1);
									setRotate(0);
									setPan({x: 0, y: 0});
								}}
								options={pages.map((p, idx) => ({
									value: idx,
									label: p.side === 'back' ? `第 ${idx + 1} 页（背面）` : `第 ${idx + 1} 页（正面）`,
								}))}
							/>
						)
						: (
							<Typography.Text type='secondary'>{current ? '单面答卷' : ''}</Typography.Text>
						)}
					<Space size={6} wrap>
						{Boolean(osdGeometry || current?.recognition_osd) && (
							<Button
								size='small'
								type={osdEnabled ? 'primary' : 'default'}
								icon={<RadarChartOutlined />}
								onClick={toggleOsd}
							>
								{osdEnabled ? '隐藏 OSD 识读层' : '显示 OSD 识读层'}
							</Button>
						)}
						<Button size='small' icon={<ZoomOutOutlined />} onClick={() => setZoom(z => Math.max(0.5, Number((z - 0.25).toFixed(2))))}>缩小</Button>
						<Button size='small' icon={<CompressOutlined />} onClick={() => {
							setZoom(1);
							setRotate(0);
							setPan({x: 0, y: 0});
						}}>{Math.round(zoom * 100)}% 复位</Button>
						<Button size='small' icon={<ZoomInOutlined />} onClick={() => setZoom(z => Math.min(4, Number((z + 0.25).toFixed(2))))}>放大</Button>
						<Button size='small' icon={<RotateRightOutlined />} onClick={() => setRotate(r => (r + 90) % 360)}>旋转 90°</Button>
						<Typography.Text type='secondary' style={{fontSize: 12}}>滚轮缩放 · 拖拽平移</Typography.Text>
					</Space>
				</div>
				<div
					style={{
						flex: 1,
						position: 'relative',
						width: '100%',
						minHeight: 'calc(100vh - 178px)',
						overflow: 'hidden',
						borderRadius: 8,
						background: '#0f172a',
						display: 'flex',
						alignItems: 'center',
						justifyContent: 'center',
						cursor: drag.current ? 'grabbing' : 'grab',
						userSelect: 'none',
						touchAction: 'none',
					}}
					onWheel={e => {
						e.preventDefault();
						const delta = e.deltaY < 0 ? 0.2 : -0.2;
						setZoom(z => Math.min(4, Math.max(0.5, Number((z + delta).toFixed(2)))));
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
							<Spin size='large' tip='正在加载脱敏全卷…' />
						)
						: current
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
										src={current.url}
										alt='答卷全图'
										draggable={false}
										style={{
											display: 'block',
											maxWidth: 'calc(100vw - 48px)',
											maxHeight: 'calc(100vh - 190px)',
											objectFit: 'contain',
											background: '#ffffff',
											boxShadow: '0 8px 32px rgba(0,0,0,0.45)',
										}}
									/>
									{Boolean(osdGeometry || current.recognition_osd) && (
										<OsdOverlay
											enabled={osdEnabled}
											geometry={osdGeometry}
											osd={current.recognition_osd}
											side={current.side}
											selections={current.selections}
											anonymous
										/>
									)}
								</div>
							)
							: (
								!error && <Empty description={<span style={{color: '#cbd5e1'}}>暂无全卷图像</span>} />
							)}
				</div>
			</div>
		</Modal>
	);
}
