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
	status: 'detected' | 'recovered' | 'missing' | string;
	error_mm?: number | null;
	role?: string;
};

export type OsdGeometryFiducial = {
	id: string;
	x_mm: number;
	y_mm: number;
	role?: string;
};

export type OsdTopCodeSlot = {
	x_mm: number;
	y_mm: number;
	role: string;
};

export type OsdBottomCodeSlot = {
	x_mm: number;
	y_mm: number;
	bit: number | null;
};

export type OsdGrayStripCell = {
	x_mm: number;
	y_mm: number;
	width_mm: number;
	height_mm: number;
	index: number;
};

export type OsdCandidateGrid = {
	left_mm: number;
	top_mm: number;
	right_mm: number;
	bottom_mm: number;
	title_bottom_mm: number;
	write_bottom_mm: number;
	cols: number;
	digit_x0_mm: number;
	digit_dx_mm: number;
	digit_y0_mm: number;
	digit_dy_mm: number;
};

export type OsdBox = {
	x_mm: number;
	y_mm: number;
	width_mm: number;
	height_mm: number;
};

export type OsdExternalBox = {
	x: number;
	y: number;
	width: number;
	height: number;
};

export type OsdBubbleGeometry = {
	page: number;
	label: string;
	x_mm: number;
	y_mm: number;
	half_w_mm: number;
	half_h_mm: number;
};

export type OsdScoringPoint = {
	id: string;
	label: string;
	max_points: number;
};

export type OsdCandidateRead = {
	value?: string | null;
	digits?: Array<{
		col: number;
		value?: string | number | null;
		status?: 'detected' | 'blank' | 'multi' | 'uncertain' | string;
		selected?: Array<number | string>;
		cells?: Array<{
			digit: number;
			x_mm?: number;
			y_mm?: number;
			fill?: number | null;
			hit?: boolean;
		}>;
	}>;
	columns?: Array<{
		col?: number;
		digit?: string | number | null;
		value?: string | number | null;
		selected?: Array<number | string>;
		status?: string;
	}>;
	status?: string;
};

export type OsdAbsentRead = {
	marked?: boolean | null;
	fill?: number | null;
	status?: string;
	x_mm?: number;
	y_mm?: number;
	width_mm?: number;
	height_mm?: number;
};

export type OsdObjectiveBubbleRead = {
	label: string;
	x_mm: number;
	y_mm: number;
	fill?: number | null;
	hit: boolean;
};

export type OsdObjectiveRead = {
	number?: string | number;
	selected?: string[];
	shift_mm?: number | [number, number] | {x?: number; y?: number} | null;
	status?: string;
	bubbles?: OsdObjectiveBubbleRead[];
};

export type OsdGrayStripRead = {
	levels?: number[];
	values?: number[];
	cells?: Array<{
		index: number;
		level?: number;
		value?: number;
		ok?: boolean;
	}>;
	calibrated?: boolean;
	contrast?: number | null;
};

export type OsdAnchorRead = {
	index: number;
	x_mm: number;
	y_mm: number;
	width_mm: number;
	height_mm: number;
	score?: number | null;
	matched: boolean;
};

export type RecognitionOsd = {
	version?: number;
	positioning_mode?: 'v4' | 'simple_5pt' | 'anchors' | string;
	paper?: string;
	sides?: number;
	expected_side?: string | null;
	detected_side?: string | null;
	detected_page?: number | null;
	side_verified?: boolean | null;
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
		top_bits?: Array<number | null>;
		bottom_bits?: Array<number | null>;
		fused_bits?: Array<number | null>;
	};
	candidate_osd?: OsdCandidateRead | null;
	absent_osd?: OsdAbsentRead | null;
	objective_osd?: Record<string, OsdObjectiveRead> | null;
	gray_strip_osd?: OsdGrayStripRead | null;
	anchors_osd?: OsdAnchorRead[] | null;
};

export type OsdQuestion = {
	id: string;
	number?: string | number;
	type?: string;
	points?: number;
	options?: number;
	choice_style?: string;
	regions?: Array<{page: number; x: number; y: number; width: number; height: number}>;
	scoring_points?: OsdScoringPoint[];
	external_options?: OsdExternalBox[];
	bubbles?: OsdBubbleGeometry[];
};

export type OsdExternalPage = {
	anchors?: OsdExternalBox[];
	candidate?: OsdExternalBox[][];
	absent?: OsdExternalBox | null;
	positioning_markers?: OsdGeometryFiducial[];
};

export type OsdGeometry = {
	paper?: string;
	sides?: number;
	layout_version?: number;
	fiducial_mode?: 'v4' | 'simple_5pt' | 'anchors' | string;
	positioning_markers?: OsdGeometryFiducial[];
	sheet_columns?: number;
	candidate_length?: number;
	candidate_enabled?: boolean;
	notice_template?: string;
	notice_layout?: number;
	print_style?: string;
	statistics_sheet?: boolean;
	statistics_mode?: boolean;
	statistics_layout?: number;
	width_mm?: number;
	height_mm?: number;
	fiducials?: OsdGeometryFiducial[];
	top_code_slots?: OsdTopCodeSlot[];
	bottom_code_slots?: OsdBottomCodeSlot[];
	gray_strip?: OsdGrayStripCell[];
	candidate_grid?: OsdCandidateGrid | null;
	absent_box?: OsdBox | null;
	external_sheet?: {
		mode?: string;
		pages?: Record<string, OsdExternalPage>;
	} | null;
	questions?: OsdQuestion[];
};

export type OsdContentProps = {
	geometry?: OsdGeometry | null;
	osd?: RecognitionOsd | null;
	side?: 'front' | 'back' | string;
	candidateNumber?: string | null;
	selections?: Record<string, string[]> | null;
	absentMark?: boolean | null;
	anonymous?: boolean;
	codeBits?: number[] | null;
	showHud?: boolean;
};

type Props = OsdContentProps & {
	enabled: boolean;
};

type ResolvedBubble = {
	label: string;
	x_mm: number;
	y_mm: number;
	half_w_mm: number;
	half_h_mm: number;
	fill?: number | null;
	hitFromOsd?: boolean;
};

const GRAY_LEVELS = [255, 192, 128, 64, 0];

function estimateTextWidthMm(text: string, fontSize: number): number {
	let units = 0;
	for (const ch of text) {
		const code = ch.codePointAt(0) ?? 0;
		units += code > 0x7f ? 1.02 : 0.56;
	}

	return (units * fontSize) + 1.8;
}

function clamp(val: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, val));
}

function defaultV4Fiducials(w: number, h: number): OsdGeometryFiducial[] {
	const yTop = 7.0;
	const yBot = h - 5.5;
	if (w >= 350) {
		return [
			{id: 'M1', x_mm: 7.0, y_mm: yTop},
			{id: 'M2', x_mm: w / 2, y_mm: yTop},
			{id: 'M3', x_mm: w - 7.0, y_mm: yTop},
			{id: 'M4', x_mm: 7.0, y_mm: 102.0},
			{id: 'M5', x_mm: w - 7.0, y_mm: 102.0},
			{id: 'M6', x_mm: 7.0, y_mm: 196.0},
			{id: 'M7', x_mm: w - 7.0, y_mm: 196.0},
			{id: 'M8', x_mm: 7.0, y_mm: yBot},
			{id: 'M9', x_mm: 145.0, y_mm: yBot},
			{id: 'M10', x_mm: w / 2, y_mm: yBot},
			{id: 'M11', x_mm: 275.0, y_mm: yBot},
			{id: 'M12', x_mm: w - 7.0, y_mm: yBot},
		];
	}

	return [
		{id: 'M1', x_mm: 7.0, y_mm: yTop},
		{id: 'M2', x_mm: w - 7.0, y_mm: yTop},
		{id: 'M3', x_mm: 7.0, y_mm: 102.0},
		{id: 'M4', x_mm: w - 7.0, y_mm: 102.0},
		{id: 'M5', x_mm: 7.0, y_mm: 196.0},
		{id: 'M6', x_mm: w - 7.0, y_mm: 196.0},
		{id: 'M7', x_mm: 7.0, y_mm: yBot},
		{id: 'M8', x_mm: w / 2, y_mm: yBot},
		{id: 'M9', x_mm: w - 7.0, y_mm: yBot},
	];
}

function defaultSimple5ptMarkers(w: number, h: number): OsdGeometryFiducial[] {
	return [
		{
			id: 'TL', x_mm: 7.0, y_mm: 7.0, role: 'corner',
		},
		{
			id: 'TR', x_mm: w - 7.0, y_mm: 7.0, role: 'corner',
		},
		{
			id: 'BL', x_mm: 7.0, y_mm: h - 7.0, role: 'corner',
		},
		{
			id: 'BR', x_mm: w - 7.0, y_mm: h - 7.0, role: 'corner',
		},
		{
			id: 'OR', x_mm: w / 2, y_mm: 7.0, role: 'orientation',
		},
	];
}

function defaultLegacyCorners(w: number, h: number): OsdGeometryFiducial[] {
	return [
		{
			id: 'TL', x_mm: 7.0, y_mm: 7.0, role: 'corner',
		},
		{
			id: 'TR', x_mm: w - 7.0, y_mm: 7.0, role: 'corner',
		},
		{
			id: 'BL', x_mm: 7.0, y_mm: h - 7.0, role: 'corner',
		},
		{
			id: 'BR', x_mm: w - 7.0, y_mm: h - 7.0, role: 'corner',
		},
	];
}

function defaultTopCodeSlots(w: number): OsdTopCodeSlot[] {
	const y = 7.0;
	const pitch = 6.2;
	const slots: number[] = [];
	for (let x = 17.5; x <= w - 17.5 + 1e-6; x += pitch) {
		if (w >= 350 && Math.abs(x - (w / 2)) < 7.0) {
			continue;
		}

		slots.push(x);
	}

	return slots.map((sx, i) => {
		if (i >= 1 && i <= 20) {
			return {x_mm: sx, y_mm: y, role: `code_${i - 1}`};
		}

		if (i === slots.length - 2) {
			return {x_mm: sx, y_mm: y, role: 'orient_gap'};
		}

		return {x_mm: sx, y_mm: y, role: 'sync'};
	});
}

function defaultBottomCodeSlots(h: number): OsdBottomCodeSlot[] {
	const y = h - 5.5;
	const x0 = 16.5;
	const pitch = 3.55;
	const out: OsdBottomCodeSlot[] = [{x_mm: x0, y_mm: y, bit: null}];
	for (let i = 0; i < 20; i++) {
		out.push({x_mm: x0 + ((i + 1) * pitch), y_mm: y, bit: i});
	}

	out.push({x_mm: x0 + (21 * pitch), y_mm: y, bit: null});
	return out;
}

function defaultGrayStrip(w: number, h: number, layoutVersion: number): OsdGrayStripCell[] {
	const yMm = layoutVersion >= 4 ? h - 4.6 - 1.5 : 6.0;
	return GRAY_LEVELS.map((_, index) => ({
		x_mm: w - 44 + (index * 5),
		y_mm: yMm,
		width_mm: 4,
		height_mm: 1.5,
		index,
	}));
}

function resolveCandidateGrid(geometry: OsdGeometry | null | undefined, layoutVersion: number): OsdCandidateGrid | null {
	if (geometry?.candidate_grid) {
		return geometry.candidate_grid;
	}

	const cols = Math.max(0, Number(geometry?.candidate_length || 0));
	if (cols <= 0) {
		return null;
	}

	const styled = geometry?.print_style === 'standard-v2' && layoutVersion >= 3;
	const stdNotices = geometry?.notice_template === 'standard-v1' && layoutVersion >= 3;
	const top = styled || stdNotices || geometry?.statistics_layout === 1 ? 35 : 41;
	const titleBottom = top === 35 ? 43 : 47;
	const writeBottom = top === 35 ? 52 : 53;
	return {
		left_mm: 15,
		top_mm: top,
		right_mm: 15 + (cols * 6),
		bottom_mm: 94,
		title_bottom_mm: titleBottom,
		write_bottom_mm: writeBottom,
		cols,
		digit_x0_mm: 18,
		digit_dx_mm: 6,
		digit_y0_mm: 57,
		digit_dy_mm: 3.5,
	};
}

function resolveAbsentBox(
	geometry: OsdGeometry | null | undefined,
	osd: RecognitionOsd | null | undefined,
	externalPage: OsdExternalPage | null | undefined,
	w: number,
	layoutVersion: number,
): OsdBox | null {
	const aOsd = osd?.absent_osd;
	if (
		aOsd
		&& Number.isFinite(aOsd.x_mm)
		&& Number.isFinite(aOsd.y_mm)
		&& Number.isFinite(aOsd.width_mm)
		&& Number.isFinite(aOsd.height_mm)
	) {
		return {
			x_mm: Number(aOsd.x_mm),
			y_mm: Number(aOsd.y_mm),
			width_mm: Number(aOsd.width_mm),
			height_mm: Number(aOsd.height_mm),
		};
	}

	if (geometry?.absent_box) {
		return geometry.absent_box;
	}

	if (externalPage?.absent) {
		return {
			x_mm: externalPage.absent.x,
			y_mm: externalPage.absent.y,
			width_mm: externalPage.absent.width,
			height_mm: externalPage.absent.height,
		};
	}

	if (geometry?.statistics_sheet || geometry?.statistics_mode) {
		return null;
	}

	const isManual = layoutVersion >= 3;
	const count = isManual ? (w >= 350 ? (geometry?.sheet_columns || 2) : 1) : 1;
	const panelW = (w - 24 - ((count - 1) * 8)) / count;
	const styled = geometry?.print_style === 'standard-v2' && isManual;
	const stdNotices = geometry?.notice_template === 'standard-v1' && isManual;
	const candLen = Math.max(1, Number(geometry?.candidate_length || 9));
	const noticeLeft = styled ? Math.max(69, 21 + ((candLen - 1) * 6)) + 1 : Math.max(70, 22 + ((candLen - 1) * 6));
	const noticeWidth = 12 + panelW - noticeLeft;

	let ax = 124;
	let ay = 45;
	if (isManual) {
		if (stdNotices && (geometry?.notice_layout ?? 2) === 2) {
			ax = noticeLeft + (noticeWidth * 0.275);
			ay = 88.5;
		} else if (stdNotices) {
			ax = noticeLeft + noticeWidth - 10;
			ay = 44.5;
		} else {
			ax = Math.min(124, panelW - 8);
			ay = 45;
		}
	}

	return {
		x_mm: ax - 2,
		y_mm: ay - 1.5,
		width_mm: 4,
		height_mm: 3,
	};
}

function defaultBubblesForRegion(
	question: OsdQuestion,
	region: {page: number; x: number; y: number; width: number; height: number},
	isStatisticsSheet = false,
): ResolvedBubble[] {
	const count = Math.max(2, Number(question.options || 4));
	const style = question.choice_style || (isStatisticsSheet ? 'statistics' : undefined);
	const out: ResolvedBubble[] = [];
	for (let i = 0; i < count; i++) {
		const label = String.fromCharCode(65 + i);
		if (style === 'statistics') {
			out.push({
				label,
				x_mm: region.x + 9 + ((i % 13) * 13.5),
				y_mm: region.y + 10 + (Math.floor(i / 13) * 7),
				half_w_mm: 1.8,
				half_h_mm: 1.8,
			});
		} else if (style === 'compact') {
			out.push({
				label,
				x_mm: region.x + 9 + (i * 5),
				y_mm: region.y + 2.4,
				half_w_mm: 2.0,
				half_h_mm: 1.15,
			});
		} else if (style === 'bracket') {
			out.push({
				label,
				x_mm: region.x + 14 + (i * 9.5),
				y_mm: region.y + 3,
				half_w_mm: 3.8,
				half_h_mm: 1.2,
			});
		} else {
			const spacing = Math.min(12, (region.width - 12) / count);
			out.push({
				label,
				x_mm: region.x + 12 + (i * spacing),
				y_mm: region.y + 7,
				half_w_mm: 2.0,
				half_h_mm: 1.5,
			});
		}
	}

	return out;
}

function resolveBubbles(
	question: OsdQuestion,
	region: {page: number; x: number; y: number; width: number; height: number},
	pageNum: number,
	qOsd: OsdObjectiveRead | undefined,
	isStatisticsSheet = false,
): ResolvedBubble[] {
	const geomBubbles = (question.bubbles || []).filter(b => Number(b.page) === pageNum);
	const geomByLabel = new Map(geomBubbles.map(b => [b.label, b]));

	if (qOsd?.bubbles?.length) {
		return qOsd.bubbles.map(b => {
			const g = geomByLabel.get(b.label);
			const defaultHalfW = question.choice_style === 'bracket' ? 3.8 : 2.0;
			const defaultHalfH = question.choice_style === 'compact' ? 1.15 : question.choice_style === 'statistics' ? 1.8 : 1.4;
			return {
				label: b.label,
				x_mm: b.x_mm,
				y_mm: b.y_mm,
				half_w_mm: g?.half_w_mm ?? defaultHalfW,
				half_h_mm: g?.half_h_mm ?? defaultHalfH,
				fill: b.fill,
				hitFromOsd: b.hit,
			};
		});
	}

	if (geomBubbles.length > 0) {
		return geomBubbles.map(b => ({
			label: b.label,
			x_mm: b.x_mm,
			y_mm: b.y_mm,
			half_w_mm: b.half_w_mm,
			half_h_mm: b.half_h_mm,
		}));
	}

	if (question.external_options?.length) {
		return question.external_options.map((opt, idx) => ({
			label: String.fromCharCode(65 + idx),
			x_mm: opt.x + (opt.width / 2),
			y_mm: opt.y + (opt.height / 2),
			half_w_mm: opt.width / 2,
			half_h_mm: opt.height / 2,
		}));
	}

	return defaultBubblesForRegion(question, region, isStatisticsSheet);
}

function formatCodeBarSource(source?: string): string {
	switch (source) {
		case 'bottom': {
			return '底部';
		}

		case 'fused': {
			return '融合';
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
			return '顶部补偿';
		}

		case 'bottom_shift': {
			return '底部补偿';
		}

		case 'fused_shift': {
			return '融合补偿';
		}

		case 'none': {
			return '未检出';
		}

		default: {
			return '顶部';
		}
	}
}

function formatModeLabel(mode: string): string {
	switch (mode) {
		case 'simple_5pt': {
			return '五点定位';
		}

		case 'anchors': {
			return '锚点兼容';
		}

		case 'v4': {
			return '多点定位';
		}

		default: {
			return '四角定位';
		}
	}
}

function formatShift(shift: OsdObjectiveRead['shift_mm']): string {
	if (typeof shift === 'number' && Math.abs(shift) >= 0.15) {
		return `${shift > 0 ? '+' : ''}${shift.toFixed(1)}`;
	}

	if (Array.isArray(shift) && shift.length >= 2) {
		const [dx, dy] = shift;
		if (Math.abs(dx) >= 0.15 || Math.abs(dy) >= 0.15) {
			return `${dx.toFixed(1)},${dy.toFixed(1)}`;
		}
	}

	return '';
}

function resolveCandidateColumnState(
	col: number,
	candStr: string,
	candOsd: OsdCandidateRead | null | undefined,
): {
	displayChar: string;
	selectedDigits: number[];
	status: 'ok' | 'blank' | 'multi' | 'uncertain' | 'idle';
	cellFills: Map<number, {x_mm?: number; y_mm?: number; fill?: number | null; hit?: boolean}>;
} {
	const cellFills = new Map<number, {x_mm?: number; y_mm?: number; fill?: number | null; hit?: boolean}>();
	const digitEntry = candOsd?.digits?.find(d => d.col === col);
	const colEntry = candOsd?.columns?.find((c, idx) => (c.col ?? idx) === col);
	if (digitEntry?.cells) {
		for (const c of digitEntry.cells) {
			cellFills.set(c.digit, c);
		}
	}

	const rawStatus = digitEntry?.status || colEntry?.status || '';
	const rawVal = digitEntry?.value ?? colEntry?.value ?? colEntry?.digit;
	const ch = rawVal !== undefined && rawVal !== null && String(rawVal) !== ''
		? String(rawVal)
		: (col < candStr.length ? candStr[col] : '');

	const selectedSet = new Set<number>();
	for (const src of [digitEntry?.selected, colEntry?.selected]) {
		if (Array.isArray(src)) {
			for (const item of src) {
				const n = Number(item);
				if (Number.isInteger(n) && n >= 0 && n <= 9) {
					selectedSet.add(n);
				}
			}
		}
	}

	for (const [digit, info] of cellFills.entries()) {
		if (info.hit) {
			selectedSet.add(digit);
		}
	}

	if (selectedSet.size === 0 && ch.length === 1 && ch >= '0' && ch <= '9') {
		selectedSet.add(Number(ch));
	}

	const selectedDigits = [...selectedSet].sort((a, b) => a - b);
	let status: 'ok' | 'blank' | 'multi' | 'uncertain' | 'idle' = 'idle';
	if (rawStatus === 'multi' || selectedDigits.length > 1) {
		status = 'multi';
	} else if (rawStatus === 'blank' || (candStr && ch === '?') || (candOsd && selectedDigits.length === 0)) {
		status = 'blank';
	} else if (rawStatus === 'uncertain') {
		status = 'uncertain';
	} else if (selectedDigits.length === 1) {
		status = 'ok';
	}

	const displayChar = status === 'multi'
		? '!'
		: (ch === '?' || status === 'blank')
			? '?'
			: (selectedDigits.length === 1 ? String(selectedDigits[0]) : ch);

	return {
		displayChar,
		selectedDigits,
		status,
		cellFills,
	};
}

export function OsdSvgContent({
	geometry,
	osd,
	side = 'front',
	candidateNumber,
	selections,
	absentMark,
	anonymous = false,
	codeBits,
	showHud = true,
}: OsdContentProps) {
	const pageNum = side === 'back' ? 2 : 1;
	const paper = osd?.paper || geometry?.paper || 'A4';
	const w = geometry?.width_mm ?? (paper === 'A3' ? 420 : 210);
	const h = geometry?.height_mm ?? 297;
	const layoutVersion = osd?.version || geometry?.layout_version || 3;
	const externalPage = geometry?.external_sheet?.pages?.[String(pageNum)] || null;
	const isExternal = Boolean(externalPage?.anchors?.length || osd?.anchors_osd?.length || geometry?.fiducial_mode === 'anchors' || osd?.positioning_mode === 'anchors');
	const positioningMode = osd?.positioning_mode
		|| geometry?.fiducial_mode
		|| (isExternal ? 'anchors' : layoutVersion >= 4 ? 'v4' : 'legacy');
	const isV4Track = !isExternal && positioningMode === 'v4';

	const candStr = anonymous ? '' : String(candidateNumber || osd?.candidate_osd?.value || '').trim();
	const isAbsent = anonymous ? null : (absentMark ?? osd?.absent_osd?.marked ?? null);

	const stats = useMemo(() => {
		const questions = geometry?.questions || [];
		let objTotal = 0;
		let objNormal = 0;
		let objBlank = 0;
		let objMulti = 0;
		let subjCount = 0;
		for (const q of questions) {
			const hasPage = (q.regions || []).some(r => Number(r.page) === pageNum);
			if (!hasPage) {
				continue;
			}

			if (q.type === 'subjective') {
				subjCount++;
				continue;
			}

			objTotal++;
			const qOsd = osd?.objective_osd?.[q.id];
			const chosen = selections && q.id in selections ? (selections[q.id] || []) : (qOsd?.selected || []);
			if (chosen.length === 0) {
				objBlank++;
			} else if (q.type === 'single' && chosen.length > 1) {
				objMulti++;
			} else {
				objNormal++;
			}
		}

		return {
			objTotal,
			objNormal,
			objBlank,
			objMulti,
			subjCount,
		};
	}, [geometry?.questions, osd?.objective_osd, pageNum, selections]);

	// 1. Positioning markers (V4 / simple_5pt / external anchors / legacy)
	const refFiducials: OsdGeometryFiducial[] = useMemo(() => {
		if (geometry?.fiducials?.length) {
			return geometry.fiducials;
		}

		if (geometry?.positioning_markers?.length) {
			return geometry.positioning_markers;
		}

		if (externalPage?.positioning_markers?.length) {
			return externalPage.positioning_markers;
		}

		if (positioningMode === 'simple_5pt') {
			return defaultSimple5ptMarkers(w, h);
		}

		if (positioningMode === 'v4' || layoutVersion >= 4) {
			return defaultV4Fiducials(w, h);
		}

		return isExternal ? [] : defaultLegacyCorners(w, h);
	}, [geometry?.fiducials, geometry?.positioning_markers, externalPage?.positioning_markers, positioningMode, layoutVersion, isExternal, w, h]);

	const topSlots = useMemo(
		() => (geometry?.top_code_slots?.length ? geometry.top_code_slots : (isV4Track ? defaultTopCodeSlots(w) : [])),
		[geometry?.top_code_slots, isV4Track, w],
	);
	const bottomSlots = useMemo(
		() => (geometry?.bottom_code_slots?.length ? geometry.bottom_code_slots : (isV4Track ? defaultBottomCodeSlots(h) : [])),
		[geometry?.bottom_code_slots, isV4Track, h],
	);
	const grayStrip = useMemo(
		() => (geometry?.gray_strip?.length ? geometry.gray_strip : (!isExternal && layoutVersion >= 3 ? defaultGrayStrip(w, h, layoutVersion) : [])),
		[geometry?.gray_strip, isExternal, layoutVersion, w, h],
	);

	const activeTopBits = osd?.code_bar?.top_bits ?? osd?.code_bar?.fused_bits ?? codeBits ?? null;
	const activeBottomBits = osd?.code_bar?.bottom_bits ?? osd?.code_bar?.fused_bits ?? codeBits ?? null;

	const candidateGrid = !anonymous && pageNum === 1 && !externalPage?.candidate?.length && geometry?.candidate_enabled !== false && !geometry?.statistics_sheet
		? resolveCandidateGrid(geometry, layoutVersion)
		: null;
	const externalCandidateCols = !anonymous && pageNum === 1 && externalPage?.candidate?.length
		? externalPage.candidate
		: null;
	const absentBox = !anonymous && pageNum === 1 && !geometry?.statistics_sheet
		? resolveAbsentBox(geometry, osd, externalPage, w, layoutVersion)
		: null;

	// HUD text preparation (compact 3 lines, positioned clear of bottom fiducials & gray strip)
	const hudWidth = 76;
	const hudHeight = 14.5;
	const hudX = w - hudWidth - 5.5;
	const hudY = h - hudHeight - 12.2;
	const fidDet = osd?.fiducials_detected ?? (osd?.anchors_osd ? osd.anchors_osd.filter(a => a.matched).length : 0);
	const fidTot = osd?.fiducials_total ?? (osd?.anchors_osd ? osd.anchors_osd.length : refFiducials.length);

	return (
		<g pointerEvents='none'>
			{/* 1a. External printed anchors */}
			{osd?.anchors_osd?.length
				? osd.anchors_osd.map(anchor => {
					const ok = anchor.matched;
					const stroke = ok ? '#10b981' : '#ef4444';
					const fill = ok ? 'rgba(16,185,129,0.12)' : 'rgba(239,68,68,0.14)';
					const labelText = anchor.score != null && Number.isFinite(anchor.score)
						? `A${anchor.index + 1} ${Number(anchor.score).toFixed(2)}`
						: `A${anchor.index + 1}${ok ? '' : ' 未匹配'}`;
					const tagW = estimateTextWidthMm(labelText, 2.2);
					const tagY = anchor.y_mm >= 6 ? anchor.y_mm - 3.6 : anchor.y_mm + anchor.height_mm + 0.6;
					const tagX = clamp(anchor.x_mm, 1, Math.max(1, w - tagW - 1));
					return (
						<g key={`anchor-osd-${anchor.index}`}>
							<rect
								x={anchor.x_mm}
								y={anchor.y_mm}
								width={anchor.width_mm}
								height={anchor.height_mm}
								fill={fill}
								stroke={stroke}
								strokeWidth={0.55}
								strokeDasharray={ok ? undefined : '1.4 0.8'}
							/>
							<rect x={tagX} y={tagY} width={tagW} height={3.2} rx={0.6} fill={ok ? 'rgba(5,150,105,0.88)' : 'rgba(220,38,38,0.9)'} />
							<text x={tagX + 0.9} y={tagY + 2.3} fill='#ffffff' fontSize={2.15} fontWeight={700}>
								{labelText}
							</text>
						</g>
					);
				})
				: externalPage?.anchors?.map((anchor, idx) => {
					const labelText = `A${idx + 1}`;
					const tagW = estimateTextWidthMm(labelText, 2.2);
					const tagY = anchor.y >= 6 ? anchor.y - 3.5 : anchor.y + anchor.height + 0.6;
					const tagX = clamp(anchor.x, 1, Math.max(1, w - tagW - 1));
					return (
						<g key={`anchor-ref-${idx}`}>
							<rect
								x={anchor.x}
								y={anchor.y}
								width={anchor.width}
								height={anchor.height}
								fill='rgba(14,165,233,0.08)'
								stroke='#0284c7'
								strokeWidth={0.5}
								strokeDasharray='1.4 0.8'
							/>
							<rect x={tagX} y={tagY} width={tagW} height={3.1} rx={0.6} fill='rgba(2,132,199,0.85)' />
							<text x={tagX + 0.9} y={tagY + 2.2} fill='#ffffff' fontSize={2.1} fontWeight={700}>
								{labelText}
							</text>
						</g>
					);
				})}

			{/* 1b. Fiducial markers (V4 9/12, simple_5pt, or legacy 4 corners) */}
			{osd?.fiducials?.length
				? osd.fiducials.map(f => {
					const isDetected = f.status === 'detected';
					const isRecovered = f.status === 'recovered';
					const stroke = isDetected ? '#10b981' : isRecovered ? '#f59e0b' : '#ef4444';
					const fill = isDetected ? 'rgba(16,185,129,0.12)' : isRecovered ? 'rgba(245,158,11,0.14)' : 'rgba(239,68,68,0.16)';
					const bg = isDetected ? 'rgba(5,150,105,0.88)' : isRecovered ? 'rgba(217,119,6,0.9)' : 'rgba(220,38,38,0.92)';
					const errPart = f.error_mm != null && Number.isFinite(f.error_mm) && f.error_mm > 0
						? ` ${Number(f.error_mm).toFixed(2)}`
						: '';
					const label = isDetected ? `${f.id}${errPart}` : isRecovered ? `${f.id} 推算${errPart}` : `${f.id} 缺失`;
					const tagW = estimateTextWidthMm(label, 2.25);
					const lx = f.x_mm < w * 0.72 ? f.x_mm + 3.9 : f.x_mm - 3.9 - tagW;
					const ly = clamp(f.y_mm - 1.8, 1.0, h - 4.4);
					return (
						<g key={`fid-${f.id}`}>
							<rect
								x={f.x_mm - 3.4}
								y={f.y_mm - 3.4}
								width={6.8}
								height={6.8}
								fill={fill}
								stroke={stroke}
								strokeWidth={0.65}
								strokeDasharray={isDetected ? undefined : '1.2 0.8'}
							/>
							{isRecovered && (
								<>
									<line x1={f.x_mm - 2.3} y1={f.y_mm} x2={f.x_mm + 2.3} y2={f.y_mm} stroke='#d97706' strokeWidth={0.55} />
									<line x1={f.x_mm} y1={f.y_mm - 2.3} x2={f.x_mm} y2={f.y_mm + 2.3} stroke='#d97706' strokeWidth={0.55} />
								</>
							)}
							{!isDetected && !isRecovered && (
								<>
									<line x1={f.x_mm - 2.3} y1={f.y_mm - 2.3} x2={f.x_mm + 2.3} y2={f.y_mm + 2.3} stroke='#dc2626' strokeWidth={0.6} />
									<line x1={f.x_mm - 2.3} y1={f.y_mm + 2.3} x2={f.x_mm + 2.3} y2={f.y_mm - 2.3} stroke='#dc2626' strokeWidth={0.6} />
								</>
							)}
							<rect x={lx} y={ly} width={tagW} height={3.5} rx={0.6} fill={bg} />
							<text x={lx + 0.9} y={ly + 2.5} fill='#ffffff' fontSize={2.2} fontWeight={700}>
								{label}
							</text>
						</g>
					);
				})
				: refFiducials.map(f => {
					const isOrient = f.role === 'orientation' || f.id === 'OR';
					const stroke = isOrient ? '#f59e0b' : '#10b981';
					const bg = isOrient ? 'rgba(217,119,6,0.84)' : 'rgba(5,150,105,0.78)';
					const tagW = estimateTextWidthMm(f.id, 2.2);
					const lx = clamp(f.x_mm - (tagW / 2), 1, w - tagW - 1);
					const ly = f.y_mm < 20 ? f.y_mm + 3.8 : f.y_mm - 7.1;
					return (
						<g key={`fid-ref-${f.id}`}>
							<rect
								x={f.x_mm - 3.2}
								y={f.y_mm - 3.2}
								width={6.4}
								height={6.4}
								fill={isOrient ? 'rgba(245,158,11,0.08)' : 'rgba(16,185,129,0.06)'}
								stroke={stroke}
								strokeWidth={0.45}
								strokeDasharray='1.2 0.8'
							/>
							<rect x={lx} y={ly} width={tagW} height={3.2} rx={0.5} fill={bg} />
							<text x={lx + (tagW / 2)} y={ly + 2.3} textAnchor='middle' fill='#ffffff' fontSize={2.1} fontWeight={700}>
								{f.id}
							</text>
						</g>
					);
				})}

			{/* 2a. Top 20-bit optical code & sync track */}
			{topSlots.length > 0 && (
				<g>
					{topSlots.map((slot, idx) => {
						if (slot.role === 'orient_gap') {
							return (
								<g key={`top-gap-${idx}`}>
									<rect
										x={slot.x_mm - 1.85}
										y={slot.y_mm - 1.35}
										width={3.7}
										height={2.7}
										fill='rgba(245,158,11,0.10)'
										stroke='#d97706'
										strokeWidth={0.35}
										strokeDasharray='0.7 0.5'
									/>
									<text x={slot.x_mm} y={slot.y_mm + 3.2} textAnchor='middle' fill='#b45309' fontSize={1.7} fontWeight={700}>
										方向缺口
									</text>
								</g>
							);
						}

						if (slot.role.startsWith('code_')) {
							const bitIdx = Number(slot.role.slice(5));
							const bitVal = activeTopBits?.[bitIdx] ?? null;
							const isOne = bitVal === 1;
							const isZero = bitVal === 0;
							return (
								<rect
									key={`top-bit-${idx}`}
									x={slot.x_mm - 1.85}
									y={slot.y_mm - 1.35}
									width={3.7}
									height={2.7}
									fill={isOne ? 'rgba(16,185,129,0.34)' : isZero ? 'rgba(255,255,255,0.10)' : 'rgba(14,165,233,0.10)'}
									stroke={isOne ? '#059669' : isZero ? '#0284c7' : 'rgba(2,132,199,0.55)'}
									strokeWidth={isOne ? 0.4 : 0.25}
								/>
							);
						}

						return (
							<rect
								key={`top-sync-${idx}`}
								x={slot.x_mm - 1.8}
								y={slot.y_mm - 1.3}
								width={3.6}
								height={2.6}
								fill='none'
								stroke='rgba(100,116,139,0.45)'
								strokeWidth={0.22}
							/>
						);
					})}
				</g>
			)}

			{/* 2b. Bottom redundant 20-bit optical code bar */}
			{bottomSlots.length > 0 && (
				<g>
					{bottomSlots.map((slot, idx) => {
						const bitVal = slot.bit === null ? 1 : (activeBottomBits?.[slot.bit] ?? null);
						const isSync = slot.bit === null;
						const isOne = bitVal === 1;
						const isZero = bitVal === 0;
						return (
							<rect
								key={`bot-bit-${idx}`}
								x={slot.x_mm - 1.2}
								y={slot.y_mm - 1.05}
								width={2.4}
								height={2.1}
								fill={isSync ? 'rgba(100,116,139,0.16)' : isOne ? 'rgba(16,185,129,0.34)' : isZero ? 'rgba(255,255,255,0.10)' : 'rgba(14,165,233,0.10)'}
								stroke={isSync ? '#64748b' : isOne ? '#059669' : isZero ? '#0284c7' : 'rgba(2,132,199,0.5)'}
								strokeWidth={isSync ? 0.25 : 0.3}
							/>
						);
					})}
				</g>
			)}

			{/* 2c. Code bar status pill */}
			{osd?.code_bar && (
				<g>
					{(() => {
						const ok = Boolean(osd.code_bar.crc_ok);
						const decodedPaper = osd.code_bar.decoded?.paper || paper;
						const decodedPage = osd.code_bar.decoded?.page || pageNum;
						const decodedSide = osd.code_bar.decoded?.side === 'back' ? '背面' : '正面';
						const text = ok
							? `光学码 OK · ${formatCodeBarSource(osd.code_bar.source)} · ${decodedPaper} · 第${decodedPage}面(${decodedSide})`
							: `光学码未通过校验（${formatCodeBarSource(osd.code_bar.source)}）`;
						const pillW = estimateTextWidthMm(text, 2.25);
						const isBottom = String(osd.code_bar.source || '').startsWith('bottom');
						const py = isBottom ? h - 11.4 : 9.8;
						const px = 16.5;
						return (
							<>
								<rect
									x={px}
									y={py}
									width={pillW}
									height={3.6}
									rx={0.7}
									fill={ok ? 'rgba(5,150,105,0.86)' : 'rgba(217,119,6,0.9)'}
								/>
								<text x={px + 0.9} y={py + 2.55} fill='#ffffff' fontSize={2.15} fontWeight={700}>
									{text}
								</text>
							</>
						);
					})()}
				</g>
			)}

			{/* 2d. Bottom-right gray calibration strip */}
			{grayStrip.length > 0 && (
				<g>
					{grayStrip.map(cell => {
						const cellOsd = osd?.gray_strip_osd?.cells?.find(c => c.index === cell.index);
						const ok = cellOsd?.ok;
						const stroke = ok === false ? '#ef4444' : ok === true ? '#10b981' : '#0284c7';
						return (
							<rect
								key={`gray-${cell.index}`}
								x={cell.x_mm - 0.2}
								y={cell.y_mm - 0.2}
								width={cell.width_mm + 0.4}
								height={cell.height_mm + 0.4}
								fill='none'
								stroke={stroke}
								strokeWidth={0.28}
							/>
						);
					})}
					{(() => {
						const first = grayStrip[0];
						const gOsd = osd?.gray_strip_osd;
						const label = gOsd?.calibrated === false
							? '灰度校准异常'
							: gOsd?.calibrated === true
								? '灰度校准 OK'
								: '灰度校准';
						const lx = first.x_mm;
						const ly = first.y_mm - 1.1;
						return (
							<text
								x={lx}
								y={ly}
								fill={gOsd?.calibrated === false ? '#dc2626' : '#0369a1'}
								fontSize={1.9}
								fontWeight={700}
							>
								{label}
							</text>
						);
					})()}
				</g>
			)}

			{/* 3a. Standard Candidate Number Grid (STRICTLY hidden when anonymous === true) */}
			{candidateGrid && (
				<g>
					<rect
						x={candidateGrid.left_mm}
						y={candidateGrid.top_mm}
						width={candidateGrid.right_mm - candidateGrid.left_mm}
						height={candidateGrid.bottom_mm - candidateGrid.top_mm}
						fill='rgba(14,165,233,0.03)'
						stroke='#0284c7'
						strokeWidth={0.45}
					/>
					<rect
						x={candidateGrid.left_mm}
						y={candidateGrid.title_bottom_mm}
						width={candidateGrid.right_mm - candidateGrid.left_mm}
						height={candidateGrid.write_bottom_mm - candidateGrid.title_bottom_mm}
						fill='rgba(14,165,233,0.05)'
						stroke='#0284c7'
						strokeWidth={0.35}
					/>
					{(() => {
						const titleText = candStr ? `考号 ${candStr}` : '考号采样区';
						const tagW = Math.min(Math.max(16, estimateTextWidthMm(titleText, 2.25)), w - candidateGrid.left_mm - 2);
						return (
							<>
								<rect
									x={candidateGrid.left_mm}
									y={candidateGrid.top_mm - 3.9}
									width={tagW}
									height={3.6}
									rx={0.6}
									fill='rgba(2,132,199,0.88)'
								/>
								<text
									x={candidateGrid.left_mm + 0.9}
									y={candidateGrid.top_mm - 1.35}
									fill='#ffffff'
									fontSize={2.15}
									fontWeight={700}
								>
									{titleText}
								</text>
							</>
						);
					})()}
					{Array.from({length: candidateGrid.cols}).map((_, col) => {
						const colX = candidateGrid.left_mm + (col * candidateGrid.digit_dx_mm);
						const cx = candidateGrid.digit_x0_mm + (col * candidateGrid.digit_dx_mm);
						const colState = resolveCandidateColumnState(col, candStr, osd?.candidate_osd);
						const colBorder = colState.status === 'multi'
							? '#dc2626'
							: colState.status === 'blank' || colState.status === 'uncertain'
								? '#d97706'
								: null;
						return (
							<g key={`cand-col-${col}`}>
								{col > 0 && (
									<line
										x1={colX}
										y1={candidateGrid.title_bottom_mm}
										x2={colX}
										y2={candidateGrid.bottom_mm}
										stroke='rgba(2,132,199,0.35)'
										strokeWidth={0.2}
									/>
								)}
								{colBorder && (
									<rect
										x={colX + 0.15}
										y={candidateGrid.write_bottom_mm + 0.15}
										width={candidateGrid.digit_dx_mm - 0.3}
										height={candidateGrid.bottom_mm - candidateGrid.write_bottom_mm - 0.3}
										fill={colState.status === 'multi' ? 'rgba(220,38,38,0.06)' : 'rgba(245,158,11,0.06)'}
										stroke={colBorder}
										strokeWidth={0.42}
										strokeDasharray='1 0.6'
									/>
								)}
								{colState.displayChar && (
									<text
										x={cx}
										y={candidateGrid.title_bottom_mm - 1.5}
										textAnchor='middle'
										fill={colState.status === 'multi' ? '#dc2626' : colState.status === 'blank' || colState.status === 'uncertain' ? '#b45309' : '#047857'}
										fontSize={2.6}
										fontWeight={700}
									>
										{colState.displayChar}
									</text>
								)}
								{Array.from({length: 10}).map((__, digit) => {
									const cellInfo = colState.cellFills.get(digit);
									const cellX = cellInfo?.x_mm ?? cx;
									const cellY = cellInfo?.y_mm ?? (candidateGrid.digit_y0_mm + (digit * candidateGrid.digit_dy_mm));
									const hit = colState.selectedDigits.includes(digit);
									const multiHit = hit && colState.status === 'multi';
									return (
										<rect
											key={`cand-${col}-${digit}`}
											x={cellX - 1.85}
											y={cellY - 1.25}
											width={3.7}
											height={2.5}
											fill={multiHit ? 'rgba(220,38,38,0.32)' : hit ? 'rgba(16,185,129,0.32)' : 'rgba(255,255,255,0.04)'}
											stroke={multiHit ? '#dc2626' : hit ? '#059669' : 'rgba(2,132,199,0.42)'}
											strokeWidth={hit ? 0.5 : 0.2}
											strokeDasharray={hit ? undefined : '0.7 0.5'}
										/>
									);
								})}
							</g>
						);
					})}
				</g>
			)}

			{/* 3b. External Sheet Free-form Candidate Grid (STRICTLY hidden when anonymous === true) */}
			{externalCandidateCols && (() => {
				const allCells = externalCandidateCols.flat();
				if (!allCells.length) {
					return null;
				}

				const minX = Math.min(...allCells.map(c => c.x));
				const minY = Math.min(...allCells.map(c => c.y));
				const maxX = Math.max(...allCells.map(c => c.x + c.width));
				const maxY = Math.max(...allCells.map(c => c.y + c.height));
				const titleText = candStr ? `考号 ${candStr}` : '考号采样区';
				const tagW = estimateTextWidthMm(titleText, 2.25);
				return (
					<g>
						<rect
							x={minX - 0.8}
							y={minY - 0.8}
							width={(maxX - minX) + 1.6}
							height={(maxY - minY) + 1.6}
							fill='rgba(14,165,233,0.03)'
							stroke='#0284c7'
							strokeWidth={0.45}
						/>
						<rect x={minX - 0.8} y={Math.max(0.6, minY - 4.7)} width={tagW} height={3.5} rx={0.6} fill='rgba(2,132,199,0.88)' />
						<text x={minX + 0.1} y={Math.max(3.0, minY - 2.2)} fill='#ffffff' fontSize={2.15} fontWeight={700}>
							{titleText}
						</text>
						{externalCandidateCols.map((cells, col) => {
							const colState = resolveCandidateColumnState(col, candStr, osd?.candidate_osd);
							const colMinX = Math.min(...cells.map(c => c.x));
							const colMaxX = Math.max(...cells.map(c => c.x + c.width));
							const colMinY = Math.min(...cells.map(c => c.y));
							const colMaxY = Math.max(...cells.map(c => c.y + c.height));
							return (
								<g key={`ext-cand-col-${col}`}>
									{(colState.status === 'multi' || colState.status === 'blank' || colState.status === 'uncertain') && (
										<rect
											x={colMinX - 0.4}
											y={colMinY - 0.4}
											width={(colMaxX - colMinX) + 0.8}
											height={(colMaxY - colMinY) + 0.8}
											fill={colState.status === 'multi' ? 'rgba(220,38,38,0.06)' : 'rgba(245,158,11,0.06)'}
											stroke={colState.status === 'multi' ? '#dc2626' : '#d97706'}
											strokeWidth={0.4}
											strokeDasharray='1 0.6'
										/>
									)}
									{colState.displayChar && (
										<text
											x={(colMinX + colMaxX) / 2}
											y={colMinY - 1.0}
											textAnchor='middle'
											fill={colState.status === 'multi' ? '#dc2626' : colState.status === 'blank' ? '#b45309' : '#047857'}
											fontSize={2.4}
											fontWeight={700}
										>
											{colState.displayChar}
										</text>
									)}
									{cells.map((cell, digit) => {
										const hit = colState.selectedDigits.includes(digit);
										const multiHit = hit && colState.status === 'multi';
										return (
											<rect
												key={`ext-cand-${col}-${digit}`}
												x={cell.x}
												y={cell.y}
												width={cell.width}
												height={cell.height}
												fill={multiHit ? 'rgba(220,38,38,0.32)' : hit ? 'rgba(16,185,129,0.32)' : 'rgba(255,255,255,0.04)'}
												stroke={multiHit ? '#dc2626' : hit ? '#059669' : 'rgba(2,132,199,0.45)'}
												strokeWidth={hit ? 0.5 : 0.22}
												strokeDasharray={hit ? undefined : '0.7 0.5'}
											/>
										);
									})}
								</g>
							);
						})}
					</g>
				);
			})()}

			{/* 4. Absent Mark Box (front page, hidden in anonymous mode) */}
			{absentBox && (
				<g>
					{(() => {
						const marked = isAbsent === true;
						const stroke = marked ? '#dc2626' : isAbsent === false ? '#059669' : '#64748b';
						const fill = marked ? 'rgba(220,38,38,0.28)' : isAbsent === false ? 'rgba(16,185,129,0.08)' : 'rgba(100,116,139,0.08)';
						const label = marked ? '缺考' : '缺考格';
						const tagW = estimateTextWidthMm(label, 2.0);
						const tagX = clamp(absentBox.x_mm + absentBox.width_mm + 0.8, 1, w - tagW - 1);
						const tagY = absentBox.y_mm + ((absentBox.height_mm - 3.0) / 2);
						return (
							<>
								<rect
									x={absentBox.x_mm - 0.3}
									y={absentBox.y_mm - 0.3}
									width={absentBox.width_mm + 0.6}
									height={absentBox.height_mm + 0.6}
									fill={fill}
									stroke={stroke}
									strokeWidth={marked ? 0.55 : 0.35}
									strokeDasharray={marked ? undefined : '0.8 0.5'}
								/>
								<rect x={tagX} y={tagY} width={tagW} height={3.0} rx={0.5} fill={marked ? 'rgba(220,38,38,0.9)' : 'rgba(71,85,105,0.78)'} />
								<text x={tagX + 0.85} y={tagY + 2.15} fill='#ffffff' fontSize={1.95} fontWeight={700}>
									{label}
								</text>
							</>
						);
					})()}
				</g>
			)}

			{/* 5. Objective & Subjective Regions */}
			{(geometry?.questions || []).map(q => {
				const allRegions = q.regions || [];
				const pageRegions = allRegions
					.map((r, globalIdx) => ({r, globalIdx}))
					.filter(({r}) => Number(r.page) === pageNum);
				if (!pageRegions.length) {
					return null;
				}

				if (q.type === 'subjective') {
					const totalParts = allRegions.length;
					const ptsLabel = q.points != null && q.points > 0 ? ` · ${q.points}分` : '';
					const spCount = q.scoring_points?.length || 0;
					const spLabel = spCount > 0 ? ` · ${spCount}采分点` : '';
					return (
						<g key={`subj-${q.id}`}>
							{pageRegions.map(({r, globalIdx}) => {
								const partSuffix = totalParts > 1 ? ` (${globalIdx + 1}/${totalParts})` : '';
								const fullLabel = `切题 Q${q.number ?? ''}${partSuffix}${ptsLabel}${spLabel}`;
								const tagW = Math.min(Math.max(14, estimateTextWidthMm(fullLabel, 2.35)), Math.max(10, r.width - 1.4));
								const summaryPoints = spCount > 0 && r.height >= 16
									? q.scoring_points!.slice(0, 4).map(sp => `${sp.label || sp.id}(${sp.max_points}分)`).join(' · ') + (spCount > 4 ? '…' : '')
									: '';
								return (
									<g key={`subj-${q.id}-${globalIdx}`}>
										<rect
											x={r.x}
											y={r.y}
											width={r.width}
											height={r.height}
											fill='rgba(37,99,235,0.035)'
											stroke='#2563eb'
											strokeWidth={0.55}
											strokeDasharray='2.2 1.2'
										/>
										<rect x={r.x + 0.7} y={r.y + 0.7} width={tagW} height={4.0} rx={0.7} fill='rgba(37,99,235,0.88)' />
										<text x={r.x + 1.6} y={r.y + 3.45} fill='#ffffff' fontSize={2.3} fontWeight={700}>
											{fullLabel}
										</text>
										{summaryPoints && (
											<text x={r.x + 1.4} y={r.y + 7.2} fill='#1d4ed8' fontSize={1.95} fontWeight={600}>
												{summaryPoints}
											</text>
										)}
									</g>
								);
							})}
						</g>
					);
				}

				const qOsd = osd?.objective_osd?.[q.id];
				const hasExplicitSelection = Boolean(selections && q.id in selections);
				const chosen = hasExplicitSelection ? (selections?.[q.id] || []) : (qOsd?.selected || []);
				const isMulti = (q.type === 'single' && chosen.length > 1) || (!hasExplicitSelection && qOsd?.status === 'multi');
				const isBlank = Boolean(osd || selections) && (chosen.length === 0 || (!hasExplicitSelection && qOsd?.status === 'blank'));
				const frameStroke = isMulti ? '#dc2626' : isBlank ? '#d97706' : '#0284c7';
				const frameFill = isMulti ? 'rgba(220,38,38,0.05)' : isBlank ? 'rgba(245,158,11,0.06)' : 'rgba(2,132,199,0.03)';
				const shiftLabel = formatShift(qOsd?.shift_mm);
				const resultText = osd || selections
					? (chosen.length > 0 ? chosen.join('') : '空')
					: '';
				const badgeText = resultText
					? `Q${q.number ?? ''}:${resultText}${shiftLabel ? ` Δ${shiftLabel}` : ''}`
					: `Q${q.number ?? ''}`;

				return (
					<g key={`obj-${q.id}`}>
						{pageRegions.map(({r, globalIdx}) => {
							const bubbles = resolveBubbles(q, r, pageNum, qOsd, Boolean(geometry?.statistics_sheet));
							const lastBubbleRight = bubbles.length
								? Math.max(...bubbles.map(b => b.x_mm + b.half_w_mm))
								: r.x;
							const badgeW = estimateTextWidthMm(badgeText, 2.0);
							const isTall = r.height >= 7;
							const insideFits = r.x + r.width - badgeW - 0.5 > lastBubbleRight + 0.6;
							const badgeX = isTall
								? clamp(r.x + r.width - badgeW - 0.8, r.x + 0.5, w - badgeW - 0.6)
								: insideFits
									? r.x + r.width - badgeW - 0.4
									: clamp(Math.max(lastBubbleRight + 0.6, r.x + r.width + 0.4), 1, w - badgeW - 0.6);
							const badgeY = isTall ? r.y + 0.6 : r.y + ((r.height - 2.9) / 2);
							const badgeBg = isMulti ? 'rgba(220,38,38,0.9)' : isBlank ? 'rgba(217,119,6,0.9)' : chosen.length > 0 ? 'rgba(5,150,105,0.88)' : 'rgba(2,132,199,0.8)';

							return (
								<g key={`obj-${q.id}-${globalIdx}`}>
									<rect
										x={r.x}
										y={r.y}
										width={r.width}
										height={r.height}
										fill={frameFill}
										stroke={frameStroke}
										strokeWidth={isMulti || isBlank ? 0.38 : 0.25}
										strokeDasharray={isMulti || isBlank ? '1.1 0.7' : undefined}
									/>
									{bubbles.map(b => {
										const hit = hasExplicitSelection
											? chosen.includes(b.label)
											: (b.hitFromOsd ?? chosen.includes(b.label));
										const stroke = isMulti && hit
											? '#dc2626'
											: hit
												? '#059669'
												: isBlank
													? '#d97706'
													: 'rgba(100,116,139,0.58)';
										const fill = isMulti && hit
											? 'rgba(220,38,38,0.30)'
											: hit
												? 'rgba(16,185,129,0.30)'
												: isBlank
													? 'rgba(245,158,11,0.08)'
													: 'rgba(255,255,255,0.05)';
										const bw = b.half_w_mm * 2;
										const bh = b.half_h_mm * 2;
										return (
											<g key={`b-${q.id}-${globalIdx}-${b.label}`}>
												<rect
													x={b.x_mm - b.half_w_mm}
													y={b.y_mm - b.half_h_mm}
													width={bw}
													height={bh}
													rx={q.choice_style === 'statistics' ? Math.min(b.half_w_mm, b.half_h_mm) : 0.2}
													fill={fill}
													stroke={stroke}
													strokeWidth={hit ? 0.52 : 0.22}
													strokeDasharray={!hit && isBlank ? '0.6 0.4' : undefined}
												/>
												{hit && (
													<text
														x={b.x_mm}
														y={b.y_mm + 0.72}
														textAnchor='middle'
														fill={isMulti ? '#991b1b' : '#065f46'}
														fontSize={Math.min(2.1, Math.max(1.5, bh * 0.72))}
														fontWeight={800}
													>
														{b.label}
													</text>
												)}
											</g>
										);
									})}
									{(Boolean(osd || selections) || isTall || !q.choice_style) && (
										<g>
											<rect x={badgeX} y={badgeY} width={badgeW} height={2.9} rx={0.5} fill={badgeBg} />
											<text x={badgeX + 0.85} y={badgeY + 2.1} fill='#ffffff' fontSize={1.9} fontWeight={700}>
												{badgeText}
											</text>
										</g>
									)}
								</g>
							);
						})}
					</g>
				);
			})}

			{/* 6. Compact non-overlapping HUD */}
			{showHud && (
				<g transform={`translate(${hudX}, ${hudY})`}>
					<rect
						x={0}
						y={0}
						width={hudWidth}
						height={hudHeight}
						rx={1.8}
						fill='rgba(15,23,42,0.82)'
						stroke='rgba(56,189,248,0.72)'
						strokeWidth={0.45}
					/>
					<text x={2.6} y={4.0} fill='#7dd3fc' fontSize={2.45} fontWeight={700}>
						{`OSD · ${formatModeLabel(positioningMode)} · OMP-V${layoutVersion} (${paper})`}
					</text>
					<text x={2.6} y={8.0} fill='#f1f5f9' fontSize={2.2}>
						{(() => {
							if (!osd) {
								const markerCount = refFiducials.length || externalPage?.anchors?.length || 0;
								return `参考叠层 · 第${pageNum}面(${side === 'back' ? '背面' : '正面'}) · ${markerCount}点`;
							}

							const parts = [`定位 ${fidDet}/${fidTot}`];
							if (osd.skew_deg != null) {
								parts.push(`偏斜 ${Number(osd.skew_deg).toFixed(1)}°`);
							}

							if (osd.rotated_180) {
								parts.push('180°纠偏');
							}

							if (osd.code_bar) {
								parts.push(osd.code_bar.crc_ok ? '码OK' : '码异常');
							} else if (osd.side_verified === false || (positioningMode === 'simple_5pt' && !osd.detected_side)) {
								parts.push('未校验正反面');
							} else if (osd.detected_side) {
								parts.push(osd.detected_side === 'back' ? '实测背面' : '实测正面');
							}

							return parts.join(' · ');
						})()}
					</text>
					<text x={2.6} y={11.8} fill='#cbd5e1' fontSize={2.1}>
						{(() => {
							const parts = [anonymous ? '已隐去考号' : `考号 ${candStr || (pageNum === 1 ? '未识别' : '—')}`];
							if (stats.objTotal > 0) {
								const flags = [
									stats.objBlank ? `空${stats.objBlank}` : '',
									stats.objMulti ? `多${stats.objMulti}` : '',
								].filter(Boolean).join(' ');
								parts.push(`客观 ${stats.objNormal}/${stats.objTotal}${flags ? ` ${flags}` : ''}`);
							}

							if (stats.subjCount > 0) {
								parts.push(`主观${stats.subjCount}`);
							}

							return parts.join(' · ');
						})()}
					</text>
				</g>
			)}
		</g>
	);
}

export function OsdOverlay({
	enabled,
	geometry,
	osd,
	side = 'front',
	candidateNumber,
	selections,
	absentMark,
	anonymous = false,
	codeBits,
	showHud = true,
}: Props) {
	if (!enabled) {
		return null;
	}

	const paper = osd?.paper || geometry?.paper || 'A4';
	const w = geometry?.width_mm ?? (paper === 'A3' ? 420 : 210);
	const h = geometry?.height_mm ?? 297;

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
			<OsdSvgContent
				geometry={geometry}
				osd={osd}
				side={side}
				candidateNumber={candidateNumber}
				selections={selections}
				absentMark={absentMark}
				anonymous={anonymous}
				codeBits={codeBits}
				showHud={showHud}
			/>
		</svg>
	);
}
