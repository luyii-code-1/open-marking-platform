import {
	useEffect,
	useMemo,
	useRef,
	useState,
} from 'react';
import {
	CompressOutlined,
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
import type {Row} from './api';
import {OsdOverlay, useOsdEnabled} from './OsdOverlay';
import {
	SHEET_SOURCE_LABELS,
	useProtectedSheetImage,
	useStudentSheetMetadata,
	type StudentSheetPage,
} from './studentSheet';

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 4;
const ZOOM_STEP = 0.25;

export function StudentSheetModal({
	open,
	groupId,
	student,
	cardName,
	subjectName,
	onClose,
}: {
	open: boolean;
	groupId?: string;
	student?: Row | null;
	cardName?: string;
	subjectName?: string;
	onClose: () => void;
}) {
	const studentId = student?.student_id ? String(student.student_id) : undefined;
	const meta = useStudentSheetMetadata(groupId, studentId, open);
	const [side, setSide] = useState<'front' | 'back'>('front');
	const [pageIndex, setPageIndex] = useState(0);
	const [zoom, setZoom] = useState(1);
	const [rotate, setRotate] = useState(0);
	const [pan, setPan] = useState({x: 0, y: 0});
	const [osdEnabled, toggleOsd] = useOsdEnabled();
	const drag = useRef<{x: number; y: number; px: number; py: number} | null>(null);

	useEffect(() => {
		setSide('front');
		setPageIndex(0);
		setZoom(1);
		setRotate(0);
		setPan({x: 0, y: 0});
	}, [open, groupId, studentId]);

	const pages: StudentSheetPage[] = meta.data?.pages || [];
	const sides = meta.data?.sides ?? 1;
	const sidePages = useMemo(
		() => pages.filter(p => (p.side || 'front') === side),
		[pages, side],
	);
	const activePage = sidePages[pageIndex] || sidePages[0];
	const image = useProtectedSheetImage(
		activePage?.image_url,
		open && meta.data?.status === 'available' && !!activePage,
	);

	const resolvedSource = image.sourceKind || activePage?.source_kind || null;
	const sourceLabel = resolvedSource ? SHEET_SOURCE_LABELS[resolvedSource] : activePage?.source_label || null;

	const titleParts = [
		student?.name || meta.data?.student_name,
		student?.candidate_number || meta.data?.candidate_number,
		subjectName || meta.data?.subject_name,
		cardName && cardName !== subjectName ? cardName : undefined,
	].filter(Boolean);

	function resetView() {
		setZoom(1);
		setRotate(0);
		setPan({x: 0, y: 0});
	}

	return (
		<Modal
			title={titleParts.length ? `答题卡原卡 · ${titleParts.join(' · ')}` : '查看答题卡'}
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
			onCancel={onClose}
			footer={null}
			destroyOnHidden
		>
			{meta.loading
				? (
					<div style={{display: 'grid', placeItems: 'center', padding: 48}}>
						<Spin tip='正在核验权限并加载答题卡信息…' />
					</div>
				)
				: meta.error
					? (
						<Alert
							type='error'
							showIcon
							message='无法查看答题卡'
							description={meta.error}
							action={<Button size='small' onClick={meta.reload}>重试</Button>}
						/>
					)
					: !meta.data
						? null
						: meta.data.status === 'purged'
							? (
								<Alert type='info' showIcon message={meta.data.message || '该考试的扫描文件已清理，无法查看原卡。成绩和统计仍可查询与导出。'} />
							)
							: meta.data.status === 'duplicate_submissions'
								? (
									<Alert type='warning' showIcon message={meta.data.message || '该学生在本题卡存在多份异常答卷，不自动展示原卡。'} />
								)
								: meta.data.status !== 'available'
									? (
										<Empty description={meta.data.message || '暂无可查看的答题卡原图'} />
									)
									: (
										<div style={{
											flex: 1, display: 'flex', flexDirection: 'column', gap: 10, minHeight: 0,
										}}>
											<div style={{
												display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexShrink: 0,
											}}>
												<Space wrap size={8}>
													{sides >= 2 && (
														<Segmented
															value={side}
															onChange={v => {
																setSide(v as 'front' | 'back');
																setPageIndex(0);
																resetView();
															}}
															options={[
																{label: `正面${pages.some(p => (p.side || 'front') === 'front') ? '' : '（缺面）'}`, value: 'front'},
																{label: `背面${pages.some(p => p.side === 'back') ? '' : '（缺面）'}`, value: 'back'},
															]}
														/>
													)}
													{sidePages.length > 1 && (
														<Segmented
															value={pageIndex}
															onChange={v => {
																setPageIndex(Number(v));
																resetView();
															}}
															options={sidePages.map((_, idx) => ({label: `第 ${idx + 1} 页`, value: idx}))}
														/>
													)}
													{activePage && sourceLabel && (
														<Tag color={resolvedSource === 'original_scan' ? 'blue' : 'default'}>
															{sourceLabel}
														</Tag>
													)}
												</Space>
												{activePage && (
													<Space wrap size={6}>
														{Boolean(meta.data?.osd_geometry || activePage.recognition_osd) && (
															<Button
																size='small'
																type={osdEnabled ? 'primary' : 'default'}
																icon={<RadarChartOutlined />}
																onClick={toggleOsd}
															>
																{osdEnabled ? '隐藏 OSD 识读层' : '显示 OSD 识读层'}
															</Button>
														)}
														<Button size='small' icon={<ZoomOutOutlined />} disabled={zoom <= ZOOM_MIN} onClick={() => setZoom(z => Math.max(ZOOM_MIN, Number((z - ZOOM_STEP).toFixed(2))))}>缩小</Button>
														<Button size='small' icon={<CompressOutlined />} onClick={resetView}>{Math.round(zoom * 100)}% 复位</Button>
														<Button size='small' icon={<ZoomInOutlined />} disabled={zoom >= ZOOM_MAX} onClick={() => setZoom(z => Math.min(ZOOM_MAX, Number((z + ZOOM_STEP).toFixed(2))))}>放大</Button>
														<Button size='small' icon={<RotateRightOutlined />} onClick={() => setRotate(r => (r + 90) % 360)}>旋转 90°</Button>
														<Typography.Text type='secondary' style={{fontSize: 12}}>滚轮缩放 · 拖拽平移</Typography.Text>
													</Space>
												)}
											</div>

											{!activePage
												? (
													<Empty description={`${side === 'front' ? '正面' : '背面'}缺面，暂无扫描图像`} />
												)
												: image.loading
													? (
														<div style={{
															flex: 1, display: 'grid', placeItems: 'center', minHeight: 'calc(100vh - 150px)',
														}}>
															<Spin size='large' tip='正在加载原卡图像…' />
														</div>
													)
													: image.error
														? (
															<Alert
																type='error'
																showIcon
																message='原卡图像加载失败'
																description={image.error}
																action={<Button size='small' onClick={image.reload}>重试</Button>}
															/>
														)
														: image.blobUrl
															? (
																<div
																	style={{
																		flex: 1,
																		minHeight: 'calc(100vh - 150px)',
																		position: 'relative',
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
																		setZoom(z => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number((z + delta).toFixed(2)))));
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
																			src={image.blobUrl}
																			alt={`${meta.data.student_name || '学生'}的${side === 'front' ? '正面' : '背面'}答题卡`}
																			draggable={false}
																			style={{
																				display: 'block',
																				maxWidth: 'calc(100vw - 48px)',
																				maxHeight: 'calc(100vh - 160px)',
																				objectFit: 'contain',
																				background: '#ffffff',
																				boxShadow: '0 8px 32px rgba(0,0,0,0.45)',
																			}}
																		/>
																		{Boolean(meta.data?.osd_geometry || activePage.recognition_osd) && (
																			<OsdOverlay
																				enabled={osdEnabled}
																				geometry={meta.data?.osd_geometry}
																				osd={activePage.recognition_osd}
																				side={activePage.side}
																				candidateNumber={meta.data?.candidate_number}
																				selections={activePage.selections}
																				absentMark={activePage.absent_mark ?? meta.data?.absent_mark ?? null}
																			/>
																		)}
																	</div>
																</div>
															)
															: null}

											<Typography.Text type='secondary' style={{fontSize: 12, flexShrink: 0}}>
												可查看成绩授权范围内的答题卡原图。关闭窗口后自动清理本地图像缓存。
											</Typography.Text>
										</div>
									)}
		</Modal>
	);
}
