import {
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type PointerEvent as ReactPointerEvent,
} from 'react';
import {
	Button,
	CapsuleTabs,
	Empty,
	ErrorBlock,
	NoticeBar,
	Popup,
	SpinLoading,
	Tag,
} from 'antd-mobile';
import type {Row} from './api';
import {OsdOverlay, useOsdEnabled} from './OsdOverlay';
import {
	beginPinch,
	canZoomIn,
	canZoomOut,
	computeStagePixelWidth,
	isDefaultZoom,
	isValidDoubleTap,
	stepZoom,
	toggleDoubleTapZoom,
	updatePinch,
	type PinchState,
	type TapRecord,
} from './mobileZoom';
import {
	SHEET_SOURCE_LABELS,
	useProtectedSheetImage,
	useStudentSheetMetadata,
	type StudentSheetPage,
} from './studentSheet';

export function MobileStudentSheet({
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
	const [osdEnabled, toggleOsd] = useOsdEnabled();
	const [pinching, setPinching] = useState(false);
	const [viewportWidth, setViewportWidth] = useState(0);

	const readingRef = useRef<HTMLDivElement>(null);
	const pointers = useRef(new Map<number, {x: number; y: number}>());
	const pinchStart = useRef<PinchState | null>(null);
	const panStart = useRef<{id: number; x: number; y: number; scrollLeft: number; scrollTop: number} | null>(null);
	const tapStart = useRef<{id: number; x: number; y: number; moved: number} | null>(null);
	const lastTap = useRef<TapRecord | null>(null);

	useLayoutEffect(() => {
		if (!open) {
			return;
		}

		const syncViewport = () => {
			const vh = window.visualViewport?.height ?? window.innerHeight;
			document.documentElement.style.setProperty('--mobile-vh', `${Math.max(180, Math.round(vh))}px`);
		};

		syncViewport();
		window.addEventListener('resize', syncViewport);
		window.addEventListener('orientationchange', syncViewport);
		window.visualViewport?.addEventListener('resize', syncViewport);
		return () => {
			document.documentElement.style.removeProperty('--mobile-vh');
			window.removeEventListener('resize', syncViewport);
			window.removeEventListener('orientationchange', syncViewport);
			window.visualViewport?.removeEventListener('resize', syncViewport);
		};
	}, [open]);

	useEffect(() => {
		setSide('front');
		setPageIndex(0);
		setZoom(1);
		pointers.current.clear();
		pinchStart.current = null;
		panStart.current = null;
		tapStart.current = null;
		lastTap.current = null;
		setPinching(false);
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

	useLayoutEffect(() => {
		const el = readingRef.current;
		if (!open || !el) {
			return;
		}

		const measure = () => {
			if (el.clientWidth > 0) {
				setViewportWidth(el.clientWidth);
			}
		};

		measure();
		const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
		observer?.observe(el);
		window.addEventListener('resize', measure);
		return () => {
			observer?.disconnect();
			window.removeEventListener('resize', measure);
		};
	}, [open, activePage?.id, image.blobUrl]);

	function resetZoomAndScroll() {
		setZoom(1);
		requestAnimationFrame(() => {
			if (readingRef.current) {
				readingRef.current.scrollTop = 0;
				readingRef.current.scrollLeft = 0;
			}
		});
	}

	function handlePointerDown(e: ReactPointerEvent<HTMLDivElement>) {
		try {
			e.currentTarget.setPointerCapture(e.pointerId);
		} catch {}

		pointers.current.set(e.pointerId, {x: e.clientX, y: e.clientY});
		const el = readingRef.current;
		if (pointers.current.size === 2) {
			panStart.current = null;
			tapStart.current = null;
			lastTap.current = null;
			setPinching(true);
			if (el) {
				const [a, b] = [...pointers.current.values()];
				pinchStart.current = beginPinch(a, b, el.getBoundingClientRect(), el.scrollLeft, el.scrollTop, zoom);
			}
		} else if (pointers.current.size === 1) {
			if (el) {
				panStart.current = {
					id: e.pointerId, x: e.clientX, y: e.clientY, scrollLeft: el.scrollLeft, scrollTop: el.scrollTop,
				};
			}

			if (e.pointerType === 'touch') {
				tapStart.current = {
					id: e.pointerId, x: e.clientX, y: e.clientY, moved: 0,
				};
			}
		}
	}

	function handlePointerMove(e: ReactPointerEvent<HTMLDivElement>) {
		if (!pointers.current.has(e.pointerId)) {
			return;
		}

		pointers.current.set(e.pointerId, {x: e.clientX, y: e.clientY});
		if (tapStart.current && tapStart.current.id === e.pointerId) {
			tapStart.current.moved = Math.max(tapStart.current.moved, Math.hypot(e.clientX - tapStart.current.x, e.clientY - tapStart.current.y));
		}

		const el = readingRef.current;
		if (pointers.current.size === 2 && pinchStart.current && el) {
			const [a, b] = [...pointers.current.values()];
			const next = updatePinch(pinchStart.current, a, b, el.getBoundingClientRect());
			setZoom(next.zoom);
			el.scrollLeft = next.scrollLeft;
			el.scrollTop = next.scrollTop;
		} else if (pointers.current.size === 1 && panStart.current && panStart.current.id === e.pointerId && el) {
			el.scrollLeft = Math.max(0, panStart.current.scrollLeft - (e.clientX - panStart.current.x));
			el.scrollTop = Math.max(0, panStart.current.scrollTop - (e.clientY - panStart.current.y));
		}
	}

	function handlePointerCancel(e: ReactPointerEvent<HTMLDivElement>) {
		try {
			if (e.currentTarget.hasPointerCapture(e.pointerId)) {
				e.currentTarget.releasePointerCapture(e.pointerId);
			}
		} catch {}

		pointers.current.delete(e.pointerId);
		if (pointers.current.size < 2) {
			pinchStart.current = null;
			setPinching(false);
		}

		if (panStart.current?.id === e.pointerId) {
			panStart.current = null;
		}

		if (tapStart.current?.id === e.pointerId) {
			tapStart.current = null;
		}

		lastTap.current = null;
	}

	function handlePointerUp(e: ReactPointerEvent<HTMLDivElement>) {
		try {
			if (e.currentTarget.hasPointerCapture(e.pointerId)) {
				e.currentTarget.releasePointerCapture(e.pointerId);
			}
		} catch {}

		pointers.current.delete(e.pointerId);
		if (pointers.current.size < 2) {
			pinchStart.current = null;
			setPinching(false);
		}

		if (panStart.current?.id === e.pointerId) {
			panStart.current = null;
		}

		if (tapStart.current && tapStart.current.id === e.pointerId) {
			const {moved} = tapStart.current;
			tapStart.current = null;
			if (pointers.current.size === 0 && e.pointerType === 'touch') {
				const currentTap: TapRecord = {time: Date.now(), x: e.clientX, y: e.clientY};
				if (isValidDoubleTap(lastTap.current, currentTap, moved)) {
					const nextZoom = toggleDoubleTapZoom(zoom);
					if (nextZoom === 1) {
						resetZoomAndScroll();
					} else {
						setZoom(nextZoom);
					}

					lastTap.current = null;
				} else if (moved <= 12) {
					lastTap.current = currentTap;
				} else {
					lastTap.current = null;
				}
			}
		}
	}

	const stageWidthStyle = viewportWidth > 0
		? {width: `${computeStagePixelWidth(viewportWidth, zoom)}px`}
		: {width: `${Math.round(zoom * 100)}%`};

	const resolvedSource = image.sourceKind || activePage?.source_kind || null;
	const sourceLabel = resolvedSource ? SHEET_SOURCE_LABELS[resolvedSource] : activePage?.source_label || null;

	const titleText = [student?.name || meta.data?.student_name || '答题卡原卡', subjectName || meta.data?.subject_name || cardName]
		.filter(Boolean)
		.join(' · ');

	return (
		<Popup
			visible={open}
			onMaskClick={onClose}
			position='bottom'
			destroyOnClose
			bodyStyle={{
				borderTopLeftRadius: 16,
				borderTopRightRadius: 16,
				height: 'min(92dvh, calc(var(--mobile-vh, 100dvh) - 8px))',
				maxHeight: 'calc(var(--mobile-vh, 100dvh) - 8px)',
				display: 'flex',
				flexDirection: 'column',
				overflow: 'hidden',
			}}
		>
			<div className='m-adm-popup-head'>
				<strong>{titleText}</strong>
				<Button size='mini' fill='none' onClick={onClose}>关闭</Button>
			</div>

			<div className='m-adm-popup-body' style={{
				flex: 1, minHeight: 0, overflow: 'hidden', gap: 8,
			}}>
				{meta.loading
					? (
						<div style={{display: 'grid', placeItems: 'center', padding: 36}}>
							<SpinLoading color='primary' />
						</div>
					)
					: meta.error
						? (
							<ErrorBlock status='default' title='无法查看答题卡' description={meta.error}>
								<Button size='small' color='primary' onClick={meta.reload}>重试</Button>
							</ErrorBlock>
						)
						: !meta.data
							? null
							: meta.data.status === 'purged'
								? (
									<NoticeBar color='info' wrap content={meta.data.message || '该考试的扫描文件已清理，无法查看原卡。成绩和统计仍可查询与导出。'} />
								)
								: meta.data.status === 'duplicate_submissions'
									? (
										<NoticeBar color='alert' wrap content={meta.data.message || '该学生在本题卡存在多份异常答卷，不自动展示原卡。'} />
									)
									: meta.data.status !== 'available'
										? (
											<Empty description={meta.data.message || '暂无可查看的答题卡原图'} />
										)
										: (
											<>
												<div className='m-adm-tag-row' style={{flexShrink: 0, justifyContent: 'space-between'}}>
													<span style={{fontSize: 12, color: 'var(--adm-color-text-secondary)'}}>
														考号：{meta.data.candidate_number || student?.candidate_number || '—'}
													</span>
													{activePage && sourceLabel && (
														<Tag color={resolvedSource === 'original_scan' ? 'primary' : 'default'} fill='outline'>
															{sourceLabel}
														</Tag>
													)}
												</div>

												{sides >= 2 && (
													<div style={{flexShrink: 0}}>
														<CapsuleTabs
															activeKey={side}
															onChange={key => {
																setSide(key as 'front' | 'back');
																setPageIndex(0);
																resetZoomAndScroll();
															}}
														>
															<CapsuleTabs.Tab
																key='front'
																title={`正面${pages.some(p => (p.side || 'front') === 'front') ? '' : '（缺面）'}`}
															/>
															<CapsuleTabs.Tab
																key='back'
																title={`背面${pages.some(p => p.side === 'back') ? '' : '（缺面）'}`}
															/>
														</CapsuleTabs>
													</div>
												)}

												{sidePages.length > 1 && (
													<div style={{flexShrink: 0}}>
														<CapsuleTabs
															activeKey={String(pageIndex)}
															onChange={key => {
																setPageIndex(Number(key));
																resetZoomAndScroll();
															}}
														>
															{sidePages.map((p, idx) => (
																<CapsuleTabs.Tab key={String(idx)} title={`第 ${idx + 1} 页`} />
															))}
														</CapsuleTabs>
													</div>
												)}

												{!activePage
													? (
														<Empty description={`${side === 'front' ? '正面' : '背面'}缺面，暂无扫描图像`} />
													)
													: (
														<div className='m-reading-wrap' style={{
															flex: 1, minHeight: 0, borderRadius: 10, border: '1px solid var(--adm-color-border)',
														}}>
															<div
																ref={readingRef}
																className='m-reading'
																aria-label='学生答题卡图像区'
																onPointerDown={handlePointerDown}
																onPointerMove={handlePointerMove}
																onPointerUp={handlePointerUp}
																onPointerCancel={handlePointerCancel}
															>
																{image.loading
																	? (
																		<div style={{display: 'grid', placeItems: 'center', padding: 36}}>
																			<SpinLoading color='primary' />
																		</div>
																	)
																	: image.error
																		? (
																			<ErrorBlock status='default' title='原卡图像加载失败' description={image.error}>
																				<Button size='small' color='primary' onClick={image.reload}>重试</Button>
																			</ErrorBlock>
																		)
																		: image.blobUrl
																			? (
																				<div className={`m-sheet-stage${pinching ? ' is-pinching' : ''}`} style={{...stageWidthStyle, position: 'relative'}}>
																					<img
																						src={image.blobUrl}
																						alt={`${meta.data.student_name || '学生'}的${side === 'front' ? '正面' : '背面'}答题卡`}
																						draggable={false}
																						style={{display: 'block', width: '100%'}}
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
																			)
																			: null}
															</div>
															<div className='m-zoom-bar' role='toolbar' aria-label='原卡缩放'>
																<button
																	type='button'
																	aria-label='缩小原卡'
																	disabled={!canZoomOut(zoom)}
																	onClick={() => setZoom(z => stepZoom(z, -1))}
																>
																	−
																</button>
																<button
																	type='button'
																	aria-label='原卡适宽'
																	aria-pressed={isDefaultZoom(zoom)}
																	onClick={resetZoomAndScroll}
																>
																	{Math.round(zoom * 100)}%
																</button>
																<button
																	type='button'
																	aria-label='放大原卡'
																	disabled={!canZoomIn(zoom)}
																	onClick={() => setZoom(z => stepZoom(z, 1))}
																>
																	+
																</button>
																{Boolean(meta.data?.osd_geometry || activePage.recognition_osd) && (
																	<button
																		type='button'
																		aria-label='切换 OSD 识读层'
																		aria-pressed={osdEnabled}
																		onClick={toggleOsd}
																		style={osdEnabled ? {background: '#1677ff', color: '#ffffff'} : undefined}
																	>
																		OSD
																	</button>
																)}
															</div>
														</div>
													)}
											</>
										)}
			</div>
		</Popup>
	);
}
