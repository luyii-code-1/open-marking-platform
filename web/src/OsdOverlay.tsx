import {
	useCallback,
	useEffect,
	useMemo,
	useState,
} from 'react';

const OSD_PREF_KEY = 'omp-osd-enabled';
const OSD_EVENT = 'omp-osd-pref-changed';

export function readOsdEnabled(): boolean {
	try {
		return localStorage.getItem(OSD_PREF_KEY) !== '0';
	} catch {
		return true;
	}
}

export function writeOsdEnabled(next: boolean): void {
	try {
		localStorage.setItem(OSD_PREF_KEY, next ? '1' : '0');
	} catch {}

	if (typeof window !== 'undefined') {
		window.dispatchEvent(new CustomEvent(OSD_EVENT, {detail: next}));
	}
}

export function useOsdEnabled(): [boolean, () => void, (next: boolean) => void] {
	const [enabled, setEnabled] = useState<boolean>(readOsdEnabled);

	useEffect(() => {
		const onChange = (event: Event) => {
			const detail = (event as CustomEvent<boolean>).detail;
			if (typeof detail === 'boolean') {
				setEnabled(detail);
			} else {
				setEnabled(readOsdEnabled());
			}
		};

		window.addEventListener(OSD_EVENT, onChange);
		return () => window.removeEventListener(OSD_EVENT, onChange);
	}, []);

	const setOsd = useCallback((next: boolean) => {
		setEnabled(next);
		writeOsdEnabled(next);
	}, []);

	const toggleOsd = useCallback(() => {
		setEnabled(prev => {
			const next = !prev;
			writeOsdEnabled(next);
			return next;
		});
	}, []);

	return [enabled, toggleOsd, setOsd];
}

export type OsdFiducial = {
	id: string;
	x_mm: number;
	y_mm: number;
	status: 'detected' | 'recovered';
	error_mm?: number | null;
};

export type RecognitionOsd = {
	version?: number;
	paper?: string;
	sides?: number;
	expected_side?: string | null;
	detected_side?: string | null;
	detected_page?: number | null;
	rotated_180?: boolean;
	skew_deg?: number;
	fiducials_detected?: number;
	fiducials_total?: number;
	fiducials?: OsdFiducial[];
	code_bar?: {
		source?: 'top' | 'bottom' | 'fused' | 'top_ecc' | 'bottom_ecc' | 'fused_ecc' | 'top_shift' | 'bottom_shift' | 'fused_shift' | 'none' | string;
		crc_ok?: boolean;
		decoded?: {
			version?: number;
			paper?: string;
			sides?: number;
			page?: number;
			side?: string;
			columns?: number;
			fingerprint?: number;
		} | null;
		expected_fingerprint?: number;
	};
};

export type OsdQuestion = {
	id: string;
	number?: string | number;
	type?: string;
	options?: number;
	choice_style?: string;
	regions?: Array<{page: number; x: number; y: number; width: number; height: number}>;
};

export type OsdGeometry = {
	paper?: string;
	sides?: number;
	layout_version?: number;
	candidate_length?: number;
	questions?: OsdQuestion[];
};

type Props = {
	enabled: boolean;
	geometry?: OsdGeometry | null;
	osd?: RecognitionOsd | null;
	side?: 'front' | 'back' | string;
	candidateNumber?: string | null;
	selections?: Record<string, string[]> | null;
	anonymous?: boolean;
};

function bubbleCenters(question: OsdQuestion, region: {x: number; y: number; width: number; height: number}) {
	const count = Math.max(2, Number(question.options || 4));
	const style = question.choice_style;
	const out: Array<{label: string; x: number; y: number}> = [];
	for (let i = 0; i < count; i++) {
		const label = String.fromCharCode(65 + i);
		if (style === 'compact') {
			out.push({label, x: region.x + 9 + (i * 5), y: region.y + 2.4});
		} else if (style === 'bracket') {
			out.push({label, x: region.x + 14 + (i * 9.5), y: region.y + 3});
		} else {
			const spacing = Math.min(12, (region.width - 12) / count);
			out.push({label, x: region.x + 12 + (i * spacing), y: region.y + 7});
		}
	}

	return out;
}

function formatCodeBarSource(source?: string): string {
	switch (source) {
		case 'bottom': {
			return '底部备份';
		}

		case 'fused': {
			return '上下融合';
		}

		case 'top_ecc': {
			return '顶部纠错';
		}

		case 'bottom_ecc': {
			return '底部纠错';
		}

		case 'fused_ecc': {
			return '融合纠错';
		}

		case 'top_shift': {
			return '顶部偏移补偿';
		}

		case 'bottom_shift': {
			return '底部偏移补偿';
		}

		case 'fused_shift': {
			return '融合偏移补偿';
		}

		default: {
			return '顶部';
		}
	}
}

export function OsdOverlay({
	enabled,
	geometry,
	osd,
	side = 'front',
	candidateNumber,
	selections,
	anonymous = false,
}: Props) {
	const pageNum = side === 'back' ? 2 : 1;
	const paper = osd?.paper || geometry?.paper || 'A4';
	const w = paper === 'A3' ? 420 : 210;
	const h = 297;
	const layoutVersion = osd?.version || geometry?.layout_version || 3;

	const stats = useMemo(() => {
		const questions = geometry?.questions || [];
		let objTotal = 0;
		let objNormal = 0;
		let objBlank = 0;
		let objMulti = 0;
		for (const q of questions) {
			if (q.type === 'subjective') {
				continue;
			}

			if (!(q.regions || []).some(r => Number(r.page) === pageNum)) {
				continue;
			}

			objTotal++;
			const chosen = selections?.[q.id] || [];
			if (chosen.length === 0) {
				objBlank++;
			} else if (q.type === 'single' && chosen.length > 1) {
				objMulti++;
			} else {
				objNormal++;
			}
		}

		return {
			objTotal, objNormal, objBlank, objMulti,
		};
	}, [geometry?.questions, pageNum, selections]);

	if (!enabled) {
		return null;
	}

	const fiducials = osd?.fiducials || [];
	const candLen = Math.max(0, Number(geometry?.candidate_length || 0));
	const candStr = String(candidateNumber || '').trim();

	return (
		<svg
			viewBox={`0 0 ${w} ${h}`}
			preserveAspectRatio='none'
			aria-label='OSD 识读诊断叠加层'
			style={{
				position: 'absolute',
				inset: 0,
				width: '100%',
				height: '100%',
				pointerEvents: 'none',
				userSelect: 'none',
			}}
		>
			{/* 1. V4 Fiducials */}
			{fiducials.map(f => {
				const ok = f.status === 'detected';
				const stroke = ok ? '#10b981' : '#ef4444';
				const label = ok ? f.id : `${f.id} 推算`;
				const lx = f.x_mm < w * 0.75 ? f.x_mm + 4 : f.x_mm - 14;
				return (
					<g key={f.id}>
						<rect
							x={f.x_mm - 3.6}
							y={f.y_mm - 3.6}
							width={7.2}
							height={7.2}
							fill={ok ? 'rgba(16,185,129,0.14)' : 'rgba(239,68,68,0.16)'}
							stroke={stroke}
							strokeWidth={0.8}
							strokeDasharray={ok ? undefined : '1.4 0.9'}
						/>
						{!ok && (
							<>
								<line x1={f.x_mm - 2.6} y1={f.y_mm} x2={f.x_mm + 2.6} y2={f.y_mm} stroke='#f59e0b' strokeWidth={0.7} />
								<line x1={f.x_mm} y1={f.y_mm - 2.6} x2={f.x_mm} y2={f.y_mm + 2.6} stroke='#f59e0b' strokeWidth={0.7} />
							</>
						)}
						<rect x={lx} y={f.y_mm - 2.1} width={ok ? 7.5 : 13.5} height={4.2} rx={0.8} fill={ok ? 'rgba(5,150,105,0.88)' : 'rgba(220,38,38,0.9)'} />
						<text x={lx + 0.9} y={f.y_mm + 1.0} fill='#ffffff' fontSize={2.7} fontWeight={700}>
							{label}
						</text>
					</g>
				);
			})}

			{/* 2. V4 Optical Code Bar status */}
			{osd?.code_bar && (
				<g>
					<rect
						x={16}
						y={String(osd.code_bar.source || '').startsWith('bottom') ? h - 8.2 : 4.4}
						width={128}
						height={5.2}
						fill={osd.code_bar.crc_ok ? 'rgba(16,185,129,0.12)' : 'rgba(245,158,11,0.16)'}
						stroke={osd.code_bar.crc_ok ? '#10b981' : '#f59e0b'}
						strokeWidth={0.65}
					/>
					<text
						x={18}
						y={String(osd.code_bar.source || '').startsWith('bottom') ? h - 9.4 : 12.2}
						fill={osd.code_bar.crc_ok ? '#047857' : '#b45309'}
						fontSize={2.8}
						fontWeight={700}
					>
						{osd.code_bar.crc_ok
							? `20-bit 光学码 [OK/${formatCodeBarSource(osd.code_bar.source)}] · ${osd.code_bar.decoded?.paper || paper} · 第${osd.code_bar.decoded?.page || pageNum}面(${osd.code_bar.decoded?.side === 'back' ? '背面' : '正面'})`
							: '光学码未通过 CRC-4 校验'}
					</text>
				</g>
			)}

			{/* 3. Candidate Number sampled cells (front page, hidden in anonymous mode) */}
			{!anonymous && pageNum === 1 && candLen > 0 && candStr && (
				<g>
					{Array.from({length: candLen}).map((_, col) => {
						const ch = candStr[col];
						const digit = ch >= '0' && ch <= '9' ? Number(ch) : -1;
						if (digit < 0) {
							return null;
						}

						const cx = 18 + (col * 6);
						const cy = 53 + (digit * 4.2);
						return (
							<rect
								key={`cand-${col}`}
								x={cx - 2.3}
								y={cy - 1.5}
								width={4.6}
								height={3.0}
								fill='rgba(16,185,129,0.28)'
								stroke='#10b981'
								strokeWidth={0.55}
							/>
						);
					})}
				</g>
			)}

			{/* 4. Objective & Subjective Regions */}
			{(geometry?.questions || []).map(q => {
				const regions = (q.regions || []).filter(r => Number(r.page) === pageNum);
				if (!regions.length) {
					return null;
				}

				if (q.type === 'subjective') {
					return (
						<g key={q.id}>
							{regions.map((r, idx) => (
								<g key={`${q.id}-${idx}`}>
									<rect
										x={r.x}
										y={r.y}
										width={r.width}
										height={r.height}
										fill='rgba(37,99,235,0.05)'
										stroke='#2563eb'
										strokeWidth={0.55}
										strokeDasharray='2 1.2'
									/>
									<rect x={r.x + 1} y={r.y + 1} width={22} height={4.4} rx={0.7} fill='rgba(37,99,235,0.85)' />
									<text x={r.x + 2.2} y={r.y + 4.1} fill='#ffffff' fontSize={2.8} fontWeight={700}>
										切题 Q{q.number}
									</text>
								</g>
							))}
						</g>
					);
				}

				const chosen = selections?.[q.id] || [];
				const isMulti = q.type === 'single' && chosen.length > 1;
				const isBlank = chosen.length === 0;
				return (
					<g key={q.id}>
						{regions.map((r, idx) => (
							<g key={`${q.id}-${idx}`}>
								{bubbleCenters(q, r).map(b => {
									const hit = chosen.includes(b.label);
									if (!hit && !isBlank) {
										return null;
									}

									const stroke = isMulti ? '#dc2626' : hit ? '#10b981' : '#f59e0b';
									const fill = isMulti ? 'rgba(220,38,38,0.26)' : hit ? 'rgba(16,185,129,0.26)' : 'rgba(245,158,11,0.10)';
									return (
										<rect
											key={`${q.id}-${idx}-${b.label}`}
											x={b.x - 2.1}
											y={b.y - 1.35}
											width={4.2}
											height={2.7}
											fill={fill}
											stroke={stroke}
											strokeWidth={hit ? 0.55 : 0.35}
											strokeDasharray={hit ? undefined : '1 0.8'}
										/>
									);
								})}
							</g>
						))}
					</g>
				);
			})}

			{/* 5. Floating HUD diagnostic card */}
			<g transform={`translate(${w - 88}, ${h - 36})`}>
				<rect x={0} y={0} width={80} height={27} rx={2.2} fill='rgba(15,23,42,0.86)' stroke='#38bdf8' strokeWidth={0.55} />
				<text x={3} y={4.8} fill='#7dd3fc' fontSize={3.0} fontWeight={700}>
					OSD 识读层 · OMP-V{layoutVersion} ({paper})
				</text>
				<text x={3} y={9.5} fill='#f1f5f9' fontSize={2.6}>
					{osd
						? `定位点: ${osd.fiducials_detected ?? 0}/${osd.fiducials_total ?? 0} · 偏斜 ${osd.skew_deg ?? 0}°${osd.rotated_180 ? ' · 已180°纠偏' : ''}`
						: `历史卷几何叠层 · 第${pageNum}面(${side === 'back' ? '背面' : '正面'})`}
				</text>
				<text x={3} y={14.0} fill='#f1f5f9' fontSize={2.6}>
					{anonymous ? '匿名脱敏模式（已隐藏考号）' : `考号: ${candStr || '未识别'}`}
				</text>
				<text x={3} y={18.5} fill='#f1f5f9' fontSize={2.6}>
					{stats.objTotal > 0
						? `客观题: ${stats.objNormal} 正常 · ${stats.objBlank} 空 · ${stats.objMulti} 多涂`
						: '本面无客观题（仅主观题切题框）'}
				</text>
				<text x={3} y={23.2} fill='#94a3b8' fontSize={2.3}>
					绿=命中/选中 · 橙=空/恢复 · 红=多涂/遮挡 · 蓝=切题框
				</text>
			</g>
		</svg>
	);
}
