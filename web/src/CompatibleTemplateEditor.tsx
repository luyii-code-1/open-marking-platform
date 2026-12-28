import {
	useEffect,
	useMemo,
	useRef,
	useState,
	type PointerEvent,
} from 'react';
import {
	CopyOutlined,
	DownOutlined,
	DownloadOutlined,
	UploadOutlined,
	ZoomInOutlined,
	ZoomOutOutlined,
} from '@ant-design/icons';
import {
	Alert,
	App,
	Card,
	Checkbox,
	Empty,
	Form,
	Input,
	InputNumber,
	Modal,
	Popconfirm,
	Radio,
	Select,
	Space,
	Steps,
	Tag,
	Typography,
	Upload,
} from 'antd';
import {copyPreparedAiPrompt} from './aiPromptClipboard';
import {Button} from './Button';
import {
	newQuestion,
	request,
	requestBlob,
	type ExternalAnchor,
	type ExternalPage,
	type ImageBox,
	type Question,
	type Row,
	type Template,
} from './api';
import {importCompatibleSubjective} from './compatibleSubjectiveImport';
import {
	buildCompatibleAiPrompt,
	exportCompatibleToAiJson,
	parseCompatibleAiJson,
	type ParsedAiLayout,
} from './compatibleAiJson';
import {
	nextQuestionNumber as calcNextQuestionNumber,
	parseFlexibleQuestionNumber,
	questionAllNumbers,
	questionNumberStr,
	questionSortKey,
} from './questionNumbers';
import {
	buildCompatibleCornersPrompt,
	cornerPixels,
	cornersForWarp,
	parseCompatibleCornersJson,
} from './compatibleCorners';
import {compatibleSourceOptions, StatisticsCandidateSetting} from './TemplateCreationField';
import {
	compatibleFaceStatus,
	compatibleGeometryKey,
	compatibleTrialBlockers,
	isAnonymousCompatible,
} from './templateWorkflow';
import {templateAiAuthorization, useExternalTemplateAi, type ExternalTemplateAiSession} from './externalTemplateAi';
import {buildCompatibleAiSessionPrompt} from './externalTemplateAiPrompt';
import {loadSiteOrigin} from './siteOrigin';
import './compatible-template.css';

type Point = [number, number];
type ResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';
type Reference = {
	source: string;
	image?: string;
	error?: string;
	anchors: ExternalAnchor[];
	rectified?: boolean;
	combined_count?: number;
};
type CornerSource = {source: string; width: number; height: number};
type CornerRotation = 0 | 90 | 180 | 270;
type CornerSample = CornerSource & {
	json: string;
	error?: string;
	points: Point[];
	rotation: CornerRotation | null;
	editPoint?: number;
	confirmed: boolean;
};
type Calibration = {current: number; samples: CornerSample[]};
const cornerLabels = ['左上', '右上', '右下', '左下'];
const cornerRotations: {value: CornerRotation; label: string}[] = [
	{value: 0, label: '保持方向'},
	{value: 90, label: '顺时针 90°'},
	{value: 180, label: '旋转 180°'},
	{value: 270, label: '逆时针 90°'},
];
type FiducialMode = 'anchors' | 'simple_5pt' | 'v4';
type PositioningMarker = {
	id: 'TL' | 'TR' | 'BR' | 'BL' | 'OR';
	x_mm: number;
	y_mm: number;
	role: 'corner' | 'orientation';
	size_mm?: number;
};
type ExternalPageWithPositioning = ExternalPage & {positioning_markers?: PositioningMarker[]};
type TemplateWithPositioning = Template & {
	fiducial_mode?: FiducialMode;
	positioning_markers?: PositioningMarker[];
	external_sheet?: Template['external_sheet'] & {
		fiducial_mode?: FiducialMode;
		positioning_mode?: FiducialMode;
		positioning_markers?: PositioningMarker[];
		pages: Record<string, ExternalPageWithPositioning>;
	};
};
type TrialOsd = {
	positioning_mode?: FiducialMode;
	fiducials_detected?: number;
	fiducials_total?: number;
	rotated_180?: boolean;
	skew_deg?: number;
	code_bar?: {crc_ok?: boolean};
};
type Trial = {
	image: string;
	candidate: string | null;
	selections: Record<string, string[]>;
	absent: boolean;
	fiducial_mode?: FiducialMode;
	recognition_osd?: TrialOsd | null;
};
type ActiveMark =
	| {kind: 'anchor'; index: number}
	| {kind: 'marker'; id: PositioningMarker['id']}
	| {kind: 'candidate'}
	| {kind: 'candidate-cell'; col: number; digit: number}
	| {kind: 'absent'}
	| {kind: 'redact'; index: number}
	| {kind: 'question'; id: string; regionIndex: number}
	| {kind: 'choice-cell'; id: string; optionIndex: number};

const fiducialModeOptions: {value: FiducialMode; label: string}[] = [
	{value: 'anchors', label: '印刷锚点定位'},
	{value: 'simple_5pt', label: '简单 5 点定位'},
	{value: 'v4', label: 'V4 多点抗干扰定位'},
];
const markerOrder: PositioningMarker['id'][] = ['TL', 'TR', 'BR', 'BL', 'OR'];
const markerLabels: Record<PositioningMarker['id'], string> = {
	TL: '左上',
	TR: '右上',
	BR: '右下',
	BL: '左下',
	OR: '方向',
};

function resolveFiducialMode(template: TemplateWithPositioning): FiducialMode {
	const raw = template.fiducial_mode || template.external_sheet?.fiducial_mode || template.external_sheet?.positioning_mode;
	if (raw === 'v4' || raw === 'simple_5pt' || raw === 'anchors') {
		return raw;
	}

	return template.external_sheet ? 'anchors' : 'v4';
}

function defaultSimple5ptMarkers(paper: Template['paper']): PositioningMarker[] {
	const w = paper === 'A3' ? 420 : 210;
	const h = 297;
	return [
		{
			id: 'TL', x_mm: 7, y_mm: 7, role: 'corner', size_mm: 4.5,
		},
		{
			id: 'TR', x_mm: w - 7, y_mm: 7, role: 'corner', size_mm: 4.5,
		},
		{
			id: 'BR', x_mm: w - 7, y_mm: h - 7, role: 'corner', size_mm: 4.5,
		},
		{
			id: 'BL', x_mm: 7, y_mm: h - 7, role: 'corner', size_mm: 4.5,
		},
		{
			id: 'OR', x_mm: w - 7, y_mm: 42, role: 'orientation', size_mm: 4.5,
		},
	];
}

function v4ReferencePoints(paper: Template['paper']): Array<{id: string; x_mm: number; y_mm: number}> {
	const w = paper === 'A3' ? 420 : 210;
	const h = 297;
	const yTop = 7;
	const yBot = h - 5.5;
	if (w >= 350) {
		return [
			{id: 'M1', x_mm: 7, y_mm: yTop},
			{id: 'M2', x_mm: w / 2, y_mm: yTop},
			{id: 'M3', x_mm: w - 7, y_mm: yTop},
			{id: 'M4', x_mm: 7, y_mm: 102},
			{id: 'M5', x_mm: w - 7, y_mm: 102},
			{id: 'M6', x_mm: 7, y_mm: 196},
			{id: 'M7', x_mm: w - 7, y_mm: 196},
			{id: 'M8', x_mm: 7, y_mm: yBot},
			{id: 'M9', x_mm: 145, y_mm: yBot},
			{id: 'M10', x_mm: w / 2, y_mm: yBot},
			{id: 'M11', x_mm: 275, y_mm: yBot},
			{id: 'M12', x_mm: w - 7, y_mm: yBot},
		];
	}

	return [
		{id: 'M1', x_mm: 7, y_mm: yTop},
		{id: 'M2', x_mm: w - 7, y_mm: yTop},
		{id: 'M3', x_mm: 7, y_mm: 102},
		{id: 'M4', x_mm: w - 7, y_mm: 102},
		{id: 'M5', x_mm: 7, y_mm: 196},
		{id: 'M6', x_mm: w - 7, y_mm: 196},
		{id: 'M7', x_mm: 7, y_mm: yBot},
		{id: 'M8', x_mm: w / 2, y_mm: yBot},
		{id: 'M9', x_mm: w - 7, y_mm: yBot},
	];
}

function fiducialModeLabel(mode?: string): string {
	if (mode === 'simple_5pt') {
		return '简单 5 点定位';
	}

	if (mode === 'v4') {
		return 'V4 多点抗干扰定位';
	}

	return '印刷锚点定位';
}

type EditDrag = {
	mark: ActiveMark;
	action: 'move' | ResizeHandle;
	origin: Point;
	initialBox: ImageBox;
	currentBox: ImageBox;
};

const formats = '.pdf,.png,.jpg,.jpeg,.tif,.tiff,.bmp';
const handles: {id: ResizeHandle; cx: (b: ImageBox) => number; cy: (b: ImageBox) => number; cursor: string}[] = [
	{
		id: 'nw', cx: b => b.x, cy: b => b.y, cursor: 'nwse-resize',
	},
	{
		id: 'n', cx: b => b.x + (b.width / 2), cy: b => b.y, cursor: 'ns-resize',
	},
	{
		id: 'ne', cx: b => b.x + b.width, cy: b => b.y, cursor: 'nesw-resize',
	},
	{
		id: 'e', cx: b => b.x + b.width, cy: b => b.y + (b.height / 2), cursor: 'ew-resize',
	},
	{
		id: 'se', cx: b => b.x + b.width, cy: b => b.y + b.height, cursor: 'nwse-resize',
	},
	{
		id: 's', cx: b => b.x + (b.width / 2), cy: b => b.y + b.height, cursor: 'ns-resize',
	},
	{
		id: 'sw', cx: b => b.x, cy: b => b.y + b.height, cursor: 'nesw-resize',
	},
	{
		id: 'w', cx: b => b.x, cy: b => b.y + (b.height / 2), cursor: 'ew-resize',
	},
];

const round2 = (n: number) => Math.round(n * 100) / 100;

function enclosing(cells: ImageBox[]): ImageBox {
	const x = Math.min(...cells.map(cell => cell.x)),
		y = Math.min(...cells.map(cell => cell.y));
	return {
		x: round2(x),
		y: round2(y),
		width: round2(Math.max(...cells.map(cell => cell.x + cell.width)) - x),
		height: round2(Math.max(...cells.map(cell => cell.y + cell.height)) - y),
	};
}

function sameMark(a?: ActiveMark, b?: ActiveMark): boolean {
	if (!a || !b || a.kind !== b.kind) {
		return false;
	}

	if (a.kind === 'anchor' && b.kind === 'anchor') {
		return a.index === b.index;
	}

	if (a.kind === 'marker' && b.kind === 'marker') {
		return a.id === b.id;
	}

	if (a.kind === 'candidate' || a.kind === 'absent') {
		return true;
	}

	if (a.kind === 'redact' && b.kind === 'redact') {
		return a.index === b.index;
	}

	if (a.kind === 'candidate-cell' && b.kind === 'candidate-cell') {
		return a.col === b.col && a.digit === b.digit;
	}

	if (a.kind === 'question' && b.kind === 'question') {
		return a.id === b.id && a.regionIndex === b.regionIndex;
	}

	if (a.kind === 'choice-cell' && b.kind === 'choice-cell') {
		return a.id === b.id && a.optionIndex === b.optionIndex;
	}

	return false;
}

function remapBox(cell: ImageBox, from: ImageBox, to: ImageBox): ImageBox {
	const sx = from.width > 1e-4 ? to.width / from.width : 1;
	const sy = from.height > 1e-4 ? to.height / from.height : 1;
	return {
		x: round2(to.x + ((cell.x - from.x) * sx)),
		y: round2(to.y + ((cell.y - from.y) * sy)),
		width: round2(Math.max(1, cell.width * sx)),
		height: round2(Math.max(1, cell.height * sy)),
	};
}

function clampBox(box: ImageBox, maxW: number, maxH: number, minSize = 1.2): ImageBox {
	const w = Math.min(maxW, Math.max(minSize, box.width));
	const h = Math.min(maxH, Math.max(minSize, box.height));
	const x = Math.min(maxW - w, Math.max(0, box.x));
	const y = Math.min(maxH - h, Math.max(0, box.y));
	return {
		x: round2(x), y: round2(y), width: round2(w), height: round2(h),
	};
}

function applyDragDelta(initial: ImageBox, action: 'move' | ResizeHandle, dx: number, dy: number, maxW: number, maxH: number, minSize: number): ImageBox {
	if (action === 'move') {
		return clampBox({
			x: initial.x + dx, y: initial.y + dy, width: initial.width, height: initial.height,
		}, maxW, maxH, minSize);
	}

	let left = initial.x,
		top = initial.y,
		right = initial.x + initial.width,
		bottom = initial.y + initial.height;
	if (action.includes('w')) {
		left = Math.min(right - minSize, Math.max(0, initial.x + dx));
	}

	if (action.includes('e')) {
		right = Math.max(left + minSize, Math.min(maxW, initial.x + initial.width + dx));
	}

	if (action.includes('n')) {
		top = Math.min(bottom - minSize, Math.max(0, initial.y + dy));
	}

	if (action.includes('s')) {
		bottom = Math.max(top + minSize, Math.min(maxH, initial.y + initial.height + dy));
	}

	return {
		x: round2(left), y: round2(top), width: round2(right - left), height: round2(bottom - top),
	};
}

type Props = {
	value: Template;
	disabled: boolean;
	readOnly: boolean;
	persistedVersion?: boolean;
	change: (patch: Partial<Template>) => void;
	flush: () => Promise<Template>;
	settings: (id: string) => void;
	onCalibrationPendingChange?: (pending: boolean) => void;
	persistAiDraft?: () => Promise<Template>;
	acceptAiDraft?: (result: Template) => boolean;
	compatibleEndpoint?: string;
	trialEndpoint?: string;
	enableAiSession?: boolean;
	onTrialSaved?: (payload: Record<string, unknown>) => void;
};

export function CompatibleTemplateEditor({
	value,
	disabled,
	readOnly,
	change,
	flush,
	settings,
	onCalibrationPendingChange,
	persistAiDraft,
	acceptAiDraft,
	compatibleEndpoint,
	trialEndpoint,
	enableAiSession = true,
	onTrialSaved,
	persistedVersion = !!value.draft_version,
}: Props) {
	const template = value as TemplateWithPositioning;
	const profile = template.external_sheet!;
	const fiducialMode = resolveFiducialMode(template);
	const legacyStatistics = value.statistics_sheet === true;
	const statistics = legacyStatistics || value.statistics_mode === true;
	const anonymous = isAnonymousCompatible(value);

	const [page, setPage] = useState(1);
	const [picking5ptIndex, setPicking5ptIndex] = useState<number | null>(null);
	const [step, setStep] = useState(() => {
		if (readOnly || value.questions.length > 0 || (profile.pages['1']?.anchors.length ?? 0) >= 4 || fiducialMode !== 'anchors') {
			return 1;
		}

		return value.background_assets?.['1'] ? 1 : 0;
	});
	const [pickingCorners, setPickingCorners] = useState(false);
	const [manualCalibration, setManualCalibration] = useState(false);
	const [pendingPrompt, setPendingPrompt] = useState('');
	const preparedSessionId = useRef<string | undefined>(undefined);
	const seenResult = useRef('');
	const [applyGrayscale, setApplyGrayscale] = useState(true);
	const [refs, setRefs] = useState<Record<number, Reference>>({});
	const [calibrations, setCalibrations] = useState<Partial<Record<number, Calibration>>>({});
	const [savedArt, setSavedArt] = useState('');
	const [error, setError] = useState('');
	const [notice, setNotice] = useState('');
	const [busy, setBusy] = useState(false);
	const [combine, setCombine] = useState(false);
	const [activeMark, setActiveMark] = useState<ActiveMark>();
	const [editGranularCell, setEditGranularCell] = useState(false);
	const [trial, setTrial] = useState<Trial>();
	const [sessionTrialPassed, setSessionTrialPassed] = useState<Record<number, boolean>>({});
	const [geometryEdited, setGeometryEdited] = useState(false);
	const initialGeometryKeyRef = useRef(compatibleGeometryKey(value));
	const prevGeometryKeyRef = useRef(initialGeometryKeyRef.current);
	const currentGeometryKey = useMemo(() => compatibleGeometryKey(value), [value]);
	const [unconfirmedIds, setUnconfirmedIds] = useState<string[]>([]);
	const [aiPanelOpen, setAiPanelOpen] = useState(() => value.questions.length === 0);
	const [aiImportError, setAiImportError] = useState('');
	const [rawSize, setRawSize] = useState<Point>([1, 1]);
	const [corners, setCorners] = useState<Point[]>([]);
	const [zoom, setZoom] = useState(100);
	const [editDrag, setEditDrag] = useState<EditDrag>();
	const [aiJsonText, setAiJsonText] = useState('');
	const [aiImportMode, setAiImportMode] = useState<'replace' | 'append'>('replace');
	const [aiScopes, setAiScopes] = useState<string[]>(['anchors', 'candidate', 'absent', 'redact', 'choices', 'subjective']);
	const [promptPreviewOpen, setPromptPreviewOpen] = useState<'layout' | 'corners'>();
	const imgRef = useRef<HTMLImageElement | null>(null);
	const {message} = App.useApp();

	const workPath = '/groups/' + value.group_id + '/compatible/ai-sessions';
	const workEnabled = enableAiSession && !legacyStatistics && !readOnly && !!persistAiDraft && !!acceptAiDraft && !!value.group_id;
	const work = useExternalTemplateAi(workPath, value.id, workEnabled && !!value.draft_version, page, 'compatible');
	const workSession = work.session;
	const sessionUsable = !!workSession && workSession.status !== 'cancelled' && workSession.status !== 'expired';
	const staleWork = !!workSession && workSession.template_version < (value.draft_version ?? 0);
	const workPending = sessionUsable && !staleWork && workSession.status !== 'applied';
	const authorizedUntil = sessionUsable ? templateAiAuthorization(workSession) : '';
	const workApplied = sessionUsable && workSession.revision > 0;
	const workOwnsPage = workApplied && workSession.pages.some(item => item.page === page);
	const face: ExternalPageWithPositioning = profile.pages[String(page)] ?? {anchors: []};
	const activeMarkers = useMemo<PositioningMarker[]>(() => {
		const raw = face.positioning_markers ?? profile.positioning_markers ?? template.positioning_markers;
		if (Array.isArray(raw) && raw.length === 5) {
			return raw;
		}

		return defaultSimple5ptMarkers(value.paper);
	}, [face.positioning_markers, profile.positioning_markers, template.positioning_markers, value.paper]);
	const reference = refs[page];
	const hasPendingCalibration = Object.values(calibrations).some(Boolean);
	const calibration = calibrations[page];
	const sample = calibration?.samples[calibration.current];
	const cornerContext = {
		paper: value.paper, page, sample: (calibration?.current ?? 0) + 1, samples: calibration?.samples.length ?? 1,
	};
	const correctingSource = sample?.source || reference?.source || savedArt;
	const correcting = !!sample || (pickingCorners && !!correctingSource);
	const displayedCorners = sample?.points ?? corners;
	const dimensions: Point = value.paper === 'A3' ? [420, 297] : [210, 297];
	const [width, height] = sample ? [sample.width, sample.height] : correcting ? rawSize : dimensions;
	const image = correcting ? correctingSource : trial?.image || (!staleWork && work.preview) || reference?.image || savedArt;
	const asset = value.background_assets?.[String(page)];
	const blocked = disabled || readOnly || busy;
	const endpoint = compatibleEndpoint || `/groups/${value.group_id}/compatible`;
	const canEditOnCanvas = !blocked && !trial && !correcting && step === 1;

	const calibrationInProgress = (hasPendingCalibration && (manualCalibration || !(sessionUsable && preparedSessionId.current === workSession?.id)))
		|| (workEnabled && step === 0 && busy);
	useEffect(() => {
		if (!workApplied || !workSession.template || disabled || busy) {
			return;
		}

		if (hasPendingCalibration && preparedSessionId.current !== workSession.id) {
			return;
		}

		const key = workSession.id + ':' + workSession.revision;
		if (seenResult.current === key || !acceptAiDraft?.(workSession.template)) {
			return;
		}

		seenResult.current = key;
		if (preparedSessionId.current === workSession.id) {
			setCalibrations({});
		}

		setTrial(undefined);
		setActiveMark(undefined);
		setPickingCorners(false);
		setAiPanelOpen(false);
		setStep(1);
		if (!workOwnsPage) {
			setPage(workSession.pages[0]?.page ?? 1);
		}
	}, [workSession, workApplied, workOwnsPage, acceptAiDraft, disabled, busy, hasPendingCalibration, value.draft_version]);
	useEffect(() => {
		onCalibrationPendingChange?.(calibrationInProgress);
		return () => onCalibrationPendingChange?.(false);
	}, [calibrationInProgress, onCalibrationPendingChange]);

	useEffect(() => {
		let active = true;
		let url = '';
		setSavedArt('');
		if (asset) {
			void requestBlob(`/assets/${asset}`).then(blob => {
				if (active) {
					url = URL.createObjectURL(blob);
					setSavedArt(url);
				}
			}).catch(e => {
				if (active) {
					setError(e.message);
				}
			});
		}

		return () => {
			active = false;
			if (url) {
				URL.revokeObjectURL(url);
			}
		};
	}, [asset]);

	useEffect(() => {
		if (pickingCorners && imgRef.current && imgRef.current.complete && imgRef.current.naturalWidth > 0) {
			setRawSize([imgRef.current.naturalWidth, imgRef.current.naturalHeight]);
		}
	}, [pickingCorners, correctingSource]);

	useEffect(() => {
		if (currentGeometryKey === prevGeometryKeyRef.current) {
			return;
		}

		prevGeometryKeyRef.current = currentGeometryKey;
		setTrial(undefined);
		setSessionTrialPassed({});
		setGeometryEdited(currentGeometryKey !== initialGeometryKeyRef.current);
	}, [currentGeometryKey]);

	function getMarkBox(mark: ActiveMark): ImageBox | undefined {
		if (mark.kind === 'anchor') {
			const a = face.anchors[mark.index];
			return a
				? {
					x: a.x, y: a.y, width: a.width, height: a.height,
				}
				: undefined;
		}

		if (mark.kind === 'marker') {
			const m = activeMarkers.find(item => item.id === mark.id);
			if (!m) {
				return undefined;
			}

			const size = m.size_mm ?? 4.5;
			return {
				x: round2(m.x_mm - (size / 2)),
				y: round2(m.y_mm - (size / 2)),
				width: size,
				height: size,
			};
		}

		if (mark.kind === 'candidate') {
			const flat = (face.candidate ?? []).flat();
			return flat.length ? enclosing(flat) : undefined;
		}

		if (mark.kind === 'candidate-cell') {
			return face.candidate?.[mark.col]?.[mark.digit];
		}

		if (mark.kind === 'absent') {
			return face.absent;
		}

		if (mark.kind === 'redact') {
			return face.redact_regions?.[mark.index];
		}

		if (mark.kind === 'question') {
			const q = value.questions.find(item => item.id === mark.id);
			const r = q?.regions[mark.regionIndex];
			return r
				? {
					x: r.x, y: r.y, width: r.width, height: r.height,
				}
				: undefined;
		}

		if (mark.kind === 'choice-cell') {
			const q = value.questions.find(item => item.id === mark.id);
			return q?.external_options?.[mark.optionIndex];
		}

		return undefined;
	}

	function markLabel(mark: ActiveMark): string {
		if (mark.kind === 'anchor') {
			return `定位块 ${mark.index + 1}`;
		}

		if (mark.kind === 'marker') {
			return `定位点 ${markerLabels[mark.id]}（${mark.id}）`;
		}

		if (mark.kind === 'candidate') {
			return `考号整体（${face.candidate?.length || 0} 位）`;
		}

		if (mark.kind === 'candidate-cell') {
			return `考号第 ${mark.col + 1} 位 · 数字 ${mark.digit}`;
		}

		if (mark.kind === 'absent') {
			return '缺考格';
		}

		if (mark.kind === 'redact') {
			return `身份遮挡区 ${mark.index + 1}`;
		}

		if (mark.kind === 'question') {
			const q = value.questions.find(item => item.id === mark.id);
			return q ? `第 ${q.number} 题${mark.regionIndex > 0 ? `（续区 ${mark.regionIndex + 1}）` : ''}` : '题目';
		}

		const q = value.questions.find(item => item.id === mark.id);
		return q ? `第 ${q.number} 题 · 选项 ${String.fromCharCode(65 + mark.optionIndex)}` : '选项格';
	}

	function applyTemplateChange(patch: Partial<TemplateWithPositioning>, invalidateTrial = true) {
		change(patch);
		if (invalidateTrial) {
			setTrial(undefined);
			setSessionTrialPassed({});
			setGeometryEdited(true);
		}
	}

	function setPositioningMarkers(nextMarkers: PositioningMarker[]) {
		const ordered = markerOrder.map(id => nextMarkers.find(item => item.id === id)!).filter(Boolean);
		if (ordered.length !== 5) {
			return;
		}

		const nextFace: ExternalPageWithPositioning = {...face, positioning_markers: ordered};
		applyTemplateChange({
			fiducial_mode: 'simple_5pt',
			positioning_markers: ordered,
			layout_version: Math.max(4, value.layout_version ?? 4),
			external_sheet: {
				...profile,
				fiducial_mode: 'simple_5pt',
				positioning_markers: ordered,
				pages: {...profile.pages, [page]: nextFace},
			},
		}, true);
	}

	function handleFiducialModeChange(nextMode: FiducialMode) {
		setPicking5ptIndex(null);
		setActiveMark(undefined);
		if (nextMode === 'simple_5pt') {
			const markers = (Array.isArray(template.positioning_markers) && template.positioning_markers.length === 5)
				? template.positioning_markers
				: defaultSimple5ptMarkers(value.paper);
			applyTemplateChange({
				fiducial_mode: 'simple_5pt',
				positioning_markers: markers,
				layout_version: Math.max(4, value.layout_version ?? 4),
				external_sheet: {
					...profile,
					fiducial_mode: 'simple_5pt',
					positioning_markers: markers,
					pages: {...profile.pages, [page]: {...face, positioning_markers: markers}},
				},
			}, true);
			return;
		}

		applyTemplateChange({
			fiducial_mode: nextMode,
			layout_version: nextMode === 'v4' ? Math.max(4, value.layout_version ?? 4) : value.layout_version,
			external_sheet: {
				...profile,
				fiducial_mode: nextMode,
			},
		}, true);
	}

	function setFace(next: ExternalPage) {
		applyTemplateChange({external_sheet: {...profile, pages: {...profile.pages, [page]: next}}}, true);
	}

	function questionUpdate(id: string, patch: Partial<Question>) {
		if (patch.points !== undefined) {
			setUnconfirmedIds(prev => prev.filter(item => item !== id));
		}

		const touchesGeometry = patch.number !== undefined || patch.type !== undefined || patch.options !== undefined || patch.regions !== undefined || patch.external_options !== undefined;
		applyTemplateChange({questions: value.questions.map(q => q.id === id ? {...q, ...patch} : q)}, touchesGeometry);
	}

	async function run(work: () => Promise<void>) {
		setBusy(true);
		setError('');
		setNotice('');
		try {
			await work();
		} catch (e) {
			setError((e as Error).message);
		} finally {
			setBusy(false);
		}
	}

	async function saveBlankAsset(imageUrl: string, targetPage: number, currentAssets?: Record<string, string>) {
		if (profile.mode !== 'blank') {
			return currentAssets;
		}

		const form = new FormData();
		form.append('file', await (await fetch(imageUrl)).blob(), 'answer-sheet.png');
		const uploaded = await request<Row>('/assets', {method: 'POST', body: form});
		return {...(currentAssets ?? value.background_assets), [String(targetPage)]: uploaded.id};
	}

	async function importFiles(
		files: File[],
		rotation = 0,
		points?: Point[],
		opts?: {alreadyCorrected?: boolean; preserveSource?: string; targetStep?: number; grayscale?: boolean; merge?: boolean},
	) {
		const body = new FormData();
		files.forEach(file => body.append('files', file));
		body.append('paper', value.paper);
		body.append('rotation', String(rotation));
		body.append('apply_grayscale', String(opts?.grayscale ?? applyGrayscale));
		if (opts?.alreadyCorrected) {
			body.append('already_corrected', 'true');
		}

		if ((opts?.merge ?? combine) && !points && !opts?.alreadyCorrected) {
			body.append('combine', 'true');
		}

		if (points) {
			body.append('corners', JSON.stringify(points));
		}

		const result = await request<{pages: Reference[]}>(endpoint + '/reference', {method: 'POST', body});
		if (result.pages.length > value.sides - page + 1) {
			throw new Error('请先选择双面题卡，并从正面导入两页原稿');
		}

		const next = {...refs};
		let assets = {...value.background_assets};
		let nextPages = {...profile.pages};
		for (let i = 0; i < result.pages.length; i++) {
			const sheet = {...result.pages[i], rectified: !!result.pages[i].image};
			const n = page + i;
			next[n] = opts?.preserveSource && i === 0 ? {...sheet, source: opts.preserveSource} : sheet;
			if (sheet.image && profile.mode === 'blank') {
				assets = (await saveBlankAsset(sheet.image, n, assets)) || assets;
			}

			// Pre-populate auto-detected tight corner anchors if that face has none yet.
			if (sheet.anchors?.length >= 4 && !(nextPages[String(n)]?.anchors?.length)) {
				nextPages = {...nextPages, [String(n)]: {...(nextPages[String(n)] ?? {anchors: []}), anchors: sheet.anchors}};
			}
		}

		setRefs(next);
		setTrial(undefined);
		setCorners([]);
		setActiveMark(undefined);
		const hasErr = !!next[page]?.error;
		setPickingCorners(hasErr);
		applyTemplateChange({
			...(profile.mode === 'blank' ? {background_assets: assets} : {}),
			external_sheet: {...profile, pages: nextPages},
		}, true);
		if (!hasErr) {
			setStep(opts?.targetStep ?? 1);
			setAiPanelOpen(value.questions.filter(q => q.regions.some(r => r.page === page)).length === 0);
			setNotice('已完成灰度与矩形校正，可直接下载校正图并复制 AI 提示词发给外部 AI。');
		}
	}

	async function prepareCalibration(files: File[], merge = combine) {
		const body = new FormData();
		files.forEach(file => body.append('files', file));
		body.append('paper', value.paper);
		body.append('source_only', 'true');
		if (merge) {
			body.append('combine', 'true');
		}

		const {pages} = await request<{pages: CornerSource[]}>(endpoint + '/reference', {method: 'POST', body});
		if (!pages.length) {
			throw new Error('未读到可用于校准的纸样');
		}

		if (!merge && pages.length > value.sides - page + 1) {
			throw new Error('请先选择双面题卡，并从正面导入两页原稿');
		}

		const sources = merge ? [pages] : pages.map(item => [item]);
		preparedSessionId.current = undefined;
		setManualCalibration(false);
		setCalibrations(prev => {
			const next = {...prev};
			sources.forEach((items, i) => {
				next[page + i] = {
					current: 0,
					samples: items.map(item => ({
						...item, json: '', points: [], rotation: 0, confirmed: false,
					})),
				};
			});
			return next;
		});
		setStep(0);
		setTrial(undefined);
		setPickingCorners(false);
		setCorners([]);
		setActiveMark(undefined);
		setAiJsonText('');
		setAiImportError('');
		setPromptPreviewOpen(undefined);
	}

	async function autoCorrectPreparedStats() {
		if (!calibration) {
			return;
		}

		const files = await Promise.all(calibration.samples.map(async (item, index) => {
			const blob = await (await fetch(item.source)).blob();
			return new File([blob], 'sample-' + (index + 1) + '.jpg', {type: blob.type});
		}));
		await importFiles(files, 0, undefined, {merge: files.length > 1});
		setCalibrations(previous => {
			const next = {...previous};
			delete next[page];
			return next;
		});
	}

	async function copyExternalAiPrompt() {
		async function prepare() {
			const origin = await loadSiteOrigin();
			const prepared = !!workSession && preparedSessionId.current === workSession.id;
			const session = sessionUsable && !staleWork && (!hasPendingCalibration || prepared)
				? workSession
				: await startExternalAi();
			return buildCompatibleAiSessionPrompt(origin, session, value.paper);
		}

		const result = await copyPreparedAiPrompt(prepare());
		if (result?.copied) {
			message.success('已复制提示词，请在外部 AI 发起授权');
		} else if (result) {
			setPendingPrompt(result.text);
		}
	}

	async function startExternalAi() {
		if (!persistAiDraft) {
			throw new Error('无法保存当前题卡草稿');
		}

		const entries = Object.entries(calibrations).flatMap(([target, item]) =>
			(item?.samples ?? []).map(source => ({target: Number(target), source})));
		if (!entries.length || entries.length > 5) {
			throw new Error('请先上传纸样，每次可制版 1 至 5 张');
		}

		const draft = await persistAiDraft();
		if (!draft.draft_version) {
			throw new Error('草稿尚未保存，请保存后重试');
		}

		const body = new FormData();
		body.append('template_id', draft.id);
		body.append('base_version', String(draft.draft_version));
		body.append('apply_grayscale', String(applyGrayscale));
		body.append('targets', JSON.stringify(entries.map(item => item.target)));
		for (const [index, item] of entries.entries()) {
			const image = await (await fetch(item.source.source)).blob();
			body.append('files', image, 'sample-' + (index + 1) + '.jpg');
		}

		const session = await work.update(() => request<ExternalTemplateAiSession>(workPath, {method: 'POST', body}), draft.id);
		preparedSessionId.current = session.id;
		setManualCalibration(false);
		return session;
	}

	function updateCornerSample(patch: Partial<CornerSample>) {
		setCalibrations(prev => {
			const current = prev[page];
			if (!current) {
				return prev;
			}

			const samples = current.samples.map((item, index) => index === current.current ? {...item, ...patch} : item);
			return {...prev, [page]: {...current, samples}};
		});
	}

	function readCornerJson(json: string) {
		if (!sample) {
			return;
		}

		const clean = {
			json, points: [], rotation: 0 as const, confirmed: false, editPoint: undefined,
		};
		if (!json.trim()) {
			updateCornerSample({...clean, error: undefined});
			return;
		}

		try {
			const parsed = parseCompatibleCornersJson(json, cornerContext);
			updateCornerSample({
				...clean,
				points: cornerPixels(parsed, sample),
				rotation: parsed.rotationNeedsReview ? null : parsed.rotation,
				error: undefined,
			});
		} catch (e) {
			updateCornerSample({...clean, error: (e as Error).message});
		}
	}

	function markCalibrationCorner(position: Point) {
		if (!sample) {
			return;
		}

		const index = sample.editPoint ?? sample.points.length;
		if (index >= 4) {
			return;
		}

		const points = [...sample.points];
		points[index] = position;
		updateCornerSample({
			points, ...(sample.error ? {json: ''} : {}), editPoint: undefined, confirmed: false, error: undefined,
		});
	}

	function clearCalibration() {
		setCalibrations(prev => {
			const next = {...prev};
			delete next[page];
			return next;
		});
		setPickingCorners(false);
		setCorners([]);
		setError('');
		setPromptPreviewOpen(undefined);
	}

	async function acceptCalibrationResult(result: Reference | undefined, source: string) {
		if (!result?.image) {
			throw new Error('校正图未生成，请检查纸角后重试');
		}

		const nextAssets = await saveBlankAsset(result.image, page);
		const nextAnchors = face.anchors.length ? face.anchors : result.anchors;
		applyTemplateChange({
			...(nextAssets ? {background_assets: nextAssets} : {}),
			external_sheet: {...profile, pages: {...profile.pages, [page]: {...face, anchors: nextAnchors}}},
		}, true);
		setRefs(prev => ({...prev, [page]: {...result, source, rectified: true}}));
		clearCalibration();
		setActiveMark(undefined);
		setAiPanelOpen(!value.questions.some(q => q.regions.some(r => r.page === page)));
		setStep(1);
		const combinedNote = calibration && calibration.samples.length > 1 && result.combined_count !== undefined
			? '，合用 ' + result.combined_count + '/' + calibration.samples.length + ' 张样张'
			: '';
		const existingMarks = face.anchors.length || face.candidate?.length || face.absent || value.questions.some(q => q.regions.some(r => r.page === page));
		setNotice('本面校正完成' + combinedNote + (existingMarks ? '。请核对现有定位块和题区，再重新试扫。' : '。可下载校正图进行 AI 题区识别。'));
	}

	async function confirmCalibration() {
		if (!calibration || !sample || sample.points.length !== 4 || sample.rotation === null) {
			return;
		}

		cornersForWarp(sample.points, sample.rotation);
		const samples = calibration.samples.map((item, index) => index === calibration.current ? {...item, confirmed: true} : item);
		const next = samples.findIndex(item => !item.confirmed);
		if (next >= 0) {
			setCalibrations(prev => ({...prev, [page]: {current: next, samples}}));
			return;
		}

		const body = new FormData();
		for (let i = 0; i < samples.length; i++) {
			const response = await fetch(samples[i].source);
			body.append('files', await response.blob(), 'sample-' + (i + 1) + '.jpg');
		}

		body.append('paper', value.paper);
		body.append('apply_grayscale', String(applyGrayscale));
		if (samples.length > 1) {
			body.append('combine', 'true');
		}

		body.append('corner_sets', JSON.stringify(samples.map(item => {
			if (item.rotation === null) {
				throw new Error('请确认每张样张的纸面方向');
			}

			return cornersForWarp(item.points, item.rotation);
		})));
		const {pages} = await request<{pages: Reference[]}>(endpoint + '/reference', {method: 'POST', body});
		await acceptCalibrationResult(pages[0], samples[0].source);
	}

	async function adoptCorrectedImage(sourceImage: string, successText: string) {
		const blob = await (await fetch(sourceImage)).blob();
		const file = new File([blob], 'corrected.png', {type: blob.type || 'image/png'});
		await importFiles([file], 0, undefined, {
			alreadyCorrected: true,
			preserveSource: reference?.source || sourceImage,
			targetStep: 1,
			grayscale: true,
		});
		setNotice(successText);
	}

	async function rectifyPage(kind: 'auto' | 'corners' | 'anchors') {
		const sourceUrl = kind === 'anchors' ? (reference?.image || savedArt) : correctingSource;
		if (!sourceUrl) {
			return;
		}

		const blob = await (await fetch(sourceUrl)).blob();
		const body = new FormData();
		body.append('file', blob, kind === 'anchors' ? 'page.png' : 'sample.jpg');
		body.append('paper', value.paper);
		body.append('apply_grayscale', String(applyGrayscale));
		body.append('detect_regions', 'false');
		if (kind === 'corners') {
			body.append('corners', JSON.stringify(corners));
		} else if (kind === 'anchors') {
			body.append('anchors', JSON.stringify(face.anchors.map(({x, y, width: w, height: h}) => ({
				x, y, width: w, height: h,
			}))));
		}

		const result = await request<{image: string; anchors: ExternalAnchor[]}>(endpoint + '/rectify', {method: 'POST', body});
		if (sample && kind === 'auto') {
			await acceptCalibrationResult({...result, source: sourceUrl}, sourceUrl);
			return;
		}

		const updatedRef: Reference = {
			source: reference?.source || sourceUrl,
			image: result.image,
			anchors: result.anchors,
			rectified: true,
		};
		setRefs(prev => ({...prev, [page]: updatedRef}));
		setTrial(undefined);
		setCorners([]);
		setPickingCorners(false);
		setActiveMark(undefined);
		const nextAssets = profile.mode === 'blank' ? await saveBlankAsset(result.image, page) : undefined;
		const nextAnchors = kind === 'anchors' || !face.anchors.length ? result.anchors : face.anchors;
		applyTemplateChange({
			...(nextAssets ? {background_assets: nextAssets} : {}),
			external_sheet: {...profile, pages: {...profile.pages, [page]: {...face, anchors: nextAnchors}}},
		}, true);
		setStep(1);
		setNotice('已完成灰度与矩形校正，可下载当前校正图发给外部 AI 或直接粘贴 JSON 导入。');
	}

	async function sampleSingleAnchor(box: ImageBox, replaceIndex: number) {
		if (!image) {
			return;
		}

		const blob = await (await fetch(image)).blob();
		const body = new FormData();
		body.append('file', blob, 'anchor.png');
		body.append('paper', value.paper);
		body.append('box', JSON.stringify(box));
		body.append('tighten', 'false');
		const sampled = await request<ExternalAnchor>(endpoint + '/anchor', {method: 'POST', body});
		setFace({...face, anchors: face.anchors.map((a, idx) => idx === replaceIndex ? sampled : a)});
	}

	function commitMarkBox(mark: ActiveMark, nextBox: ImageBox, syncAnchorPattern = true) {
		if (mark.kind === 'anchor') {
			const existing = face.anchors[mark.index];
			if (!existing) {
				return;
			}

			const nextAnchors = face.anchors.map((a, idx) => idx === mark.index ? {...a, ...nextBox} : a);
			setFace({...face, anchors: nextAnchors});
			if (syncAnchorPattern && image) {
				void run(() => sampleSingleAnchor(nextBox, mark.index));
			}
		} else if (mark.kind === 'marker') {
			const nextMarkers = activeMarkers.map(m => m.id === mark.id
				? {
					...m,
					x_mm: round2(nextBox.x + (nextBox.width / 2)),
					y_mm: round2(nextBox.y + (nextBox.height / 2)),
					size_mm: round2(Math.max(2, Math.min(12, nextBox.width))),
				}
				: m);
			setPositioningMarkers(nextMarkers);
		} else if (mark.kind === 'candidate') {
			const cols = face.candidate;
			if (!cols?.length) {
				return;
			}

			const oldBox = enclosing(cols.flat());
			setFace({...face, candidate: cols.map(col => col.map(cell => remapBox(cell, oldBox, nextBox)))});
		} else if (mark.kind === 'candidate-cell') {
			const cols = face.candidate;
			if (!cols?.[mark.col]?.[mark.digit]) {
				return;
			}

			setFace({
				...face,
				candidate: cols.map((col, ci) => ci === mark.col ? col.map((cell, di) => di === mark.digit ? nextBox : cell) : col),
			});
		} else if (mark.kind === 'absent') {
			setFace({...face, absent: nextBox});
		} else if (mark.kind === 'redact') {
			const list = face.redact_regions ?? [];
			setFace({...face, redact_regions: list.map((b, idx) => idx === mark.index ? nextBox : b)});
		} else if (mark.kind === 'question') {
			const q = value.questions.find(item => item.id === mark.id);
			const oldRegion = q?.regions[mark.regionIndex];
			if (!q || !oldRegion) {
				return;
			}

			if (q.type === 'subjective') {
				questionUpdate(q.id, {regions: q.regions.map((r, idx) => idx === mark.regionIndex ? {...r, ...nextBox} : r)});
			} else {
				const oldBox = {
					x: oldRegion.x, y: oldRegion.y, width: oldRegion.width, height: oldRegion.height,
				};
				const cells = (q.external_options || []).map(cell => remapBox(cell, oldBox, nextBox));
				questionUpdate(q.id, {external_options: cells, regions: [{page: oldRegion.page, ...nextBox}]});
			}
		} else if (mark.kind === 'choice-cell') {
			const q = value.questions.find(item => item.id === mark.id);
			if (!q?.external_options?.[mark.optionIndex]) {
				return;
			}

			const cells = q.external_options.map((cell, idx) => idx === mark.optionIndex ? nextBox : cell);
			questionUpdate(q.id, {external_options: cells, regions: [{page: q.regions[0]?.page ?? page, ...enclosing(cells)}]});
		}
	}

	function deleteActiveMark(mark: ActiveMark) {
		if (mark.kind === 'anchor') {
			setFace({...face, anchors: face.anchors.filter((_, idx) => idx !== mark.index)});
		} else if (mark.kind === 'candidate') {
			setFace({...face, candidate: undefined});
		} else if (mark.kind === 'absent') {
			setFace({...face, absent: undefined});
		} else if (mark.kind === 'redact') {
			const next = (face.redact_regions ?? []).filter((_, idx) => idx !== mark.index);
			setFace({...face, redact_regions: next.length ? next : undefined});
		} else if (mark.kind === 'question') {
			const q = value.questions.find(item => item.id === mark.id);
			if (!q) {
				return;
			}

			if (q.type === 'subjective' && q.regions.length > 1) {
				questionUpdate(q.id, {regions: q.regions.filter((_, idx) => idx !== mark.regionIndex)});
			} else {
				setUnconfirmedIds(prev => prev.filter(id => id !== q.id));
				applyTemplateChange({questions: value.questions.filter(other => other.id !== q.id)}, true);
			}
		}

		setActiveMark(undefined);
	}

	useEffect(() => {
		if (!canEditOnCanvas || !activeMark) {
			return;
		}

		function onKeyDown(event: KeyboardEvent) {
			const tag = (event.target as HTMLElement | null)?.tagName;
			if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
				return;
			}

			if (event.key === 'Escape') {
				setActiveMark(undefined);
				return;
			}

			if (event.key === 'Delete' || event.key === 'Backspace') {
				if (activeMark && activeMark.kind !== 'candidate-cell' && activeMark.kind !== 'choice-cell' && activeMark.kind !== 'marker') {
					event.preventDefault();
					deleteActiveMark(activeMark);
				}

				return;
			}

			const delta = event.shiftKey ? 2 : 0.5;
			let dx = 0,
				dy = 0;
			if (event.key === 'ArrowLeft') {
				dx = -delta;
			} else if (event.key === 'ArrowRight') {
				dx = delta;
			} else if (event.key === 'ArrowUp') {
				dy = -delta;
			} else if (event.key === 'ArrowDown') {
				dy = delta;
			} else {
				return;
			}

			const currentBox = activeMark ? getMarkBox(activeMark) : undefined;
			if (!activeMark || !currentBox) {
				return;
			}

			event.preventDefault();
			const minSize = activeMark.kind === 'anchor' ? 3 : 1.2;
			commitMarkBox(activeMark, clampBox({...currentBox, x: currentBox.x + dx, y: currentBox.y + dy}, width, height, minSize), true);
		}

		window.addEventListener('keydown', onKeyDown);
		return () => window.removeEventListener('keydown', onKeyDown);
	});

	function point(event: PointerEvent<SVGSVGElement>): Point {
		const rect = event.currentTarget.getBoundingClientRect();
		return [
			Math.min(correcting ? width - 1 : width, Math.max(0, (event.clientX - rect.left) / rect.width * width)),
			Math.min(correcting ? height - 1 : height, Math.max(0, (event.clientY - rect.top) / rect.height * height)),
		];
	}

	function goStep(nextStep: number) {
		if (busy || disabled || (calibration && nextStep !== 0)) {
			return;
		}

		setTrial(undefined);
		setPickingCorners(false);
		setPicking5ptIndex(null);
		setCorners([]);
		setActiveMark(undefined);
		setAiImportError('');
		setStep(nextStep);
	}

	function switchPage(next: number, options?: {targetStep?: number; preserveAiJson?: boolean}) {
		if (busy || disabled) {
			return;
		}

		const {targetStep, preserveAiJson = false} = options || {};
		setPage(next);
		setPromptPreviewOpen(undefined);
		setTrial(undefined);
		setCorners([]);
		setError('');
		setNotice('');
		if (!preserveAiJson) {
			setAiJsonText('');
		}

		setAiImportError('');
		setActiveMark(undefined);
		setPicking5ptIndex(null);
		const nextRef = refs[next];
		const nextCalibration = calibrations[next];
		const nextNeedsCorners = Boolean(nextRef?.error && nextRef.source && !nextRef.image);
		setPickingCorners(!nextCalibration && targetStep === undefined && nextNeedsCorners);
		const nextHasQuestions = value.questions.some(q => q.regions.some(r => r.page === next));
		setAiPanelOpen(preserveAiJson || !nextHasQuestions);
		if (nextCalibration) {
			setStep(0);
			return;
		}

		if (targetStep !== undefined) {
			setStep(targetStep);
			return;
		}

		if (nextNeedsCorners) {
			setStep(0);
			return;
		}

		const nextHasAnchors = (profile.pages[String(next)]?.anchors?.length ?? 0) >= 4;
		setStep(nextRef?.image || value.background_assets?.[String(next)] || nextHasAnchors || nextHasQuestions ? 1 : 0);
	}

	async function tryScan(file: Blob) {
		if (hasPendingCalibration) {
			throw new Error('请先完成待校准纸面的四角校正');
		}

		if (image && !readOnly && fiducialMode === 'anchors' && face.anchors.length >= 4) {
			const avoid: ImageBox[] = [
				...(face.candidate?.length ? [enclosing(face.candidate.flat())] : []),
				...(face.absent ? [face.absent] : []),
				...pageQuestions.flatMap(q => q.regions.filter(r => r.page === page).map(({x, y, width: w, height: h}) => ({
					x, y, width: w, height: h,
				}))),
			];
			const blob = await (await fetch(image)).blob();
			const checkBody = new FormData();
			checkBody.append('file', blob, 'page.png');
			checkBody.append('paper', value.paper);
			checkBody.append('tighten', 'false');
			checkBody.append('lenient', 'true');
			checkBody.append('ensure_distinctive', 'true');
			checkBody.append('avoid_boxes', JSON.stringify(avoid));
			checkBody.append('boxes', JSON.stringify(face.anchors.map(({x, y, width: w, height: h}) => ({
				x, y, width: w, height: h,
			}))));
			const ensured = await request<{anchors: ExternalAnchor[]; distinctive_added?: boolean}>(endpoint + '/reextract-anchors', {method: 'POST', body: checkBody});
			if (ensured.distinctive_added) {
				applyTemplateChange({external_sheet: {...profile, pages: {...profile.pages, [page]: {...face, anchors: ensured.anchors}}}}, true);
				setNotice('已自动补充 1 处辨别版式与方向的固定印刷参照');
			}
		}

		const saved = await flush();
		const body = new FormData();
		body.append('file', file, file instanceof File ? file.name : 'sample.jpg');
		body.append('side', page === 1 ? 'front' : 'back');
		const result = await request<Trial & Record<string, unknown>>(trialEndpoint || `/templates/${saved.id}/compatible/trial`, {method: 'POST', body});
		onTrialSaved?.(result);
		setTrial(result);
		setSessionTrialPassed(prev => ({...prev, [page]: true}));
	}

	function startEditDrag(event: PointerEvent<SVGElement>, mark: ActiveMark, action: 'move' | ResizeHandle) {
		if (!canEditOnCanvas) {
			return;
		}

		event.stopPropagation();
		const box = getMarkBox(mark);
		if (!box) {
			return;
		}

		setActiveMark(mark);
		const svg = event.currentTarget.ownerSVGElement;
		if (!svg) {
			return;
		}

		const rect = svg.getBoundingClientRect();
		const origin: Point = [
			Math.min(width, Math.max(0, (event.clientX - rect.left) / rect.width * width)),
			Math.min(height, Math.max(0, (event.clientY - rect.top) / rect.height * height)),
		];
		setEditDrag({
			mark, action, origin, initialBox: box, currentBox: box,
		});
		svg.setPointerCapture(event.pointerId);
	}

	const pageQuestions = value.questions.filter(q => q.regions.some(r => r.page === page));
	const candidateEnvelope = !anonymous && face.candidate?.length ? enclosing(face.candidate.flat()) : undefined;
	const activeBox = editDrag ? editDrag.currentBox : (activeMark ? getMarkBox(activeMark) : undefined);
	const canAutoCorrect = !!(reference?.source || savedArt);
	const hasRectifiedPage = !calibration && !!(work.preview || reference?.image || savedArt);

	const nextQuestionNumber = calcNextQuestionNumber(value.questions.flatMap(questionAllNumbers));
	const otherSideSubjectiveNumbers = useMemo(() => value.questions
		.filter(q => q.type === 'subjective' && q.regions.some(r => r.page !== page))
		.map(q => q.number), [value.questions, page]);
	const aiContext = useMemo(() => ({
		paper: value.paper,
		page,
		sides: value.sides,
		statistics,
		anonymous,
		candidateLength: value.candidate_length || 9,
		nextQuestionNumber,
		otherSideSubjectiveNumbers,
		sheetName: value.name,
	}), [value.paper, page, value.sides, statistics, anonymous, value.candidate_length, nextQuestionNumber, otherSideSubjectiveNumbers, value.name]);
	const aiPromptText = useMemo(() => buildCompatibleAiPrompt(aiContext), [aiContext]);
	const aiParsed = useMemo<{layout?: ParsedAiLayout; error?: string}>(() => {
		if (!aiJsonText.trim()) {
			return {};
		}

		try {
			return {layout: parseCompatibleAiJson(aiJsonText, aiContext)};
		} catch (err) {
			return {error: (err as Error).message};
		}
	}, [aiJsonText, aiContext]);

	async function copyTextToClipboard(text: string, okMsg: string, kind: 'layout' | 'corners' = 'layout') {
		try {
			await navigator.clipboard.writeText(text);
			message.success(okMsg);
		} catch {
			setPromptPreviewOpen(kind);
			message.info('请直接全选复制弹窗中的内容');
		}
	}

	function downloadCalibrationSource() {
		if (!sample) {
			return;
		}

		const link = document.createElement('a');
		link.href = sample.source;
		link.download = (value.name.trim() || '题卡') + '-第' + page + '面-样张' + cornerContext.sample + '-校准原图.jpg';
		document.body.appendChild(link);
		link.click();
		link.remove();
	}

	function downloadRectifiedImage() {
		if (!image) {
			return;
		}

		const link = document.createElement('a');
		link.href = image;
		link.download = `${(value.name || '题卡').trim()}-第${page}面-校正图.png`;
		document.body.appendChild(link);
		link.click();
		link.remove();
		message.success('已下载当前校正基准图，请连同提示词发给外部 AI');
	}

	async function applyAiJsonImport() {
		const layout = aiParsed.layout;
		if (!layout) {
			return;
		}

		setAiImportError('');
		const scopeSet = new Set(aiScopes);
		let nextFace: ExternalPage = {...face};
		let nextCandidateLength = value.candidate_length;
		const summary: string[] = [];
		const extraNotes: string[] = [];
		let nextUnconfirmedIds = unconfirmedIds.filter(id => value.questions.some(q => q.id === id));

		const importingChoices = scopeSet.has('choices') && layout.choices.length > 0;
		const importingSubjective = !statistics && scopeSet.has('subjective') && layout.subjective.length > 0;
		const replacing = aiImportMode === 'replace';
		let nextQuestions = value.questions;
		if (replacing && importingChoices) {
			nextQuestions = nextQuestions.flatMap(q => {
				if (q.type === 'subjective') {
					return [q];
				}

				const regions = q.regions.filter(r => r.page !== page);
				return regions.length ? [{...q, regions}] : [];
			});
		}

		if (importingSubjective) {
			const numbers = new Set(layout.subjective.map(q => questionNumberStr(q.number)));
			const conflict = importingChoices && layout.choices.find(q => numbers.has(questionNumberStr(q.number)));
			if (conflict) {
				throw new Error(`第 ${conflict.number} 题同时出现在客观题和主观题中，请核对 JSON 后重试`);
			}

			const result = importCompatibleSubjective(nextQuestions, layout.subjective, page, aiImportMode, newQuestion);
			nextQuestions = result.questions;
			summary.push(`主观题 ${result.count} 题`);
			if (result.continued.length) {
				extraNotes.push(`第 ${result.continued.join('、')} 题已关联两面作答区`);
			}

			if (result.unconfirmed.length) {
				extraNotes.push(`第 ${result.unconfirmed.join('、')} 题暂按 10 分，发布前请核对`);
				const pendingSet = new Set(result.unconfirmed.map(questionNumberStr));
				for (const q of nextQuestions) {
					if (q.type === 'subjective' && pendingSet.has(questionNumberStr(q.number)) && !nextUnconfirmedIds.includes(q.id)) {
						nextUnconfirmedIds.push(q.id);
					}
				}
			}

			if (result.scoreConflicts.length) {
				extraNotes.push(`第 ${result.scoreConflicts.join('、')} 题保留草稿中的分值，请核对`);
			}
		}

		const usedNumbers = new Set(nextQuestions.flatMap(questionAllNumbers).map(questionNumberStr));
		const takeNumber = (preferred: import('./api').QuestionNumber) => {
			if (!usedNumbers.has(questionNumberStr(preferred))) {
				usedNumbers.add(questionNumberStr(preferred));
				return preferred;
			}

			let n = Math.max(1, questionSortKey(preferred)[0] || 1);
			while (usedNumbers.has(String(n))) {
				n++;
			}

			usedNumbers.add(String(n));
			return n;
		};

		if (importingChoices) {
			const additions: Question[] = layout.choices.map(item => {
				const num = takeNumber(item.number);
				return {
					...newQuestion(num),
					type: item.type,
					options: item.options,
					points: statistics ? 0 : item.points,
					title: item.title,
					answer: [],
					external_options: item.cells,
					regions: [{page, ...item.region}],
				};
			});
			nextQuestions = [...nextQuestions, ...additions];
			summary.push(`${statistics ? '选择题' : '客观题'} ${additions.length} 题`);
		}

		const avoidBoxes: ImageBox[] = [
			...(layout.candidate?.length ? [enclosing(layout.candidate.flat())] : (face.candidate?.length ? [enclosing(face.candidate.flat())] : [])),
			...(layout.absent ? [layout.absent] : (face.absent ? [face.absent] : [])),
			...layout.choices.map(c => c.region),
			...layout.subjective.flatMap(s => s.regions),
		];

		if (image && scopeSet.has('anchors') && (fiducialMode === 'anchors' || layout.anchors.length > 0)) {
			const candidateAnchors = layout.anchors.length > 0
				? (aiImportMode === 'replace'
					? layout.anchors
					: [...face.anchors.map(({x, y, width: w, height: h}) => ({
						x, y, width: w, height: h,
					})), ...layout.anchors].slice(0, 8))
				: face.anchors.map(({x, y, width: w, height: h}) => ({
					x, y, width: w, height: h,
				}));
			try {
				const blob = await (await fetch(image)).blob();
				const body = new FormData();
				body.append('file', blob, 'page.png');
				body.append('paper', value.paper);
				body.append('tighten', String(layout.anchors.length > 0));
				body.append('lenient', 'true');
				body.append('ensure_distinctive', 'true');
				body.append('avoid_boxes', JSON.stringify(avoidBoxes));
				body.append('boxes', JSON.stringify(candidateAnchors));
				const sampled = await request<{anchors: ExternalAnchor[]; skipped?: number; distinctive_added?: boolean}>(endpoint + '/reextract-anchors', {method: 'POST', body});
				if (sampled.anchors.length > 0) {
					nextFace = {...nextFace, anchors: sampled.anchors};
					summary.push(`定位块 ${sampled.anchors.length} 个`);
				}

				if (sampled.distinctive_added) {
					extraNotes.push('已自动添加 1 处辨别版式与方向的固定印刷参照');
				}

				if (sampled.skipped) {
					extraNotes.push(`${sampled.skipped} 个空白或重复定位框已自动忽略`);
				}
			} catch (err) {
				if (face.anchors.length >= 4) {
					extraNotes.push(`AI 定位块未通过图案验证（${(err as Error).message}），已保留当前底图定位块`);
				} else {
					throw new Error(`定位块自动提取失败：${(err as Error).message}。可先取消勾选「定位块」导入题目，或检查校正底图后重试`);
				}
			}
		} else if (scopeSet.has('anchors') && layout.anchors.length > 0) {
			extraNotes.push('尚未导入校正底图，已先导入题目与考号，请回步骤 1 补导本面纸样以采样定位块');
		}

		if (scopeSet.has('candidate') && !anonymous && page === 1 && layout.candidate?.length) {
			nextFace = {...nextFace, candidate: layout.candidate};
			if (layout.candidateLength) {
				nextCandidateLength = layout.candidateLength;
			}

			summary.push(`考号 ${layout.candidate.length} 位`);
		}

		if (scopeSet.has('absent') && !statistics && page === 1 && layout.absent) {
			nextFace = {...nextFace, absent: layout.absent};
			summary.push('缺考格');
		}

		if (scopeSet.has('redact') && layout.redactRegions.length > 0) {
			const existingRedacts = Array.isArray(nextFace.redact_regions) ? nextFace.redact_regions : [];
			nextFace = {
				...nextFace,
				redact_regions: replacing ? layout.redactRegions : [...existingRedacts, ...layout.redactRegions],
			};
			summary.push(`身份遮挡区 ${layout.redactRegions.length} 处`);
		}

		setUnconfirmedIds(nextUnconfirmedIds);
		applyTemplateChange({
			candidate_length: nextCandidateLength,
			external_sheet: {...profile, pages: {...profile.pages, [page]: nextFace}},
			questions: nextQuestions,
		}, true);
		setActiveMark(undefined);
		setAiJsonText('');
		if (nextQuestions.some(q => q.regions.some(r => r.page === page))) {
			setAiPanelOpen(false);
		}

		setNotice(
			`已导入：${summary.join('、') || '无新增区域'}${extraNotes.length ? `（${extraNotes.join('；')}）` : ''}。可在右侧画布点击任意标记微调位置。`,
		);
	}

	type RenderMark = {key: string; box: ImageBox; kind: string; label?: string; mark?: ActiveMark};
	const marks: RenderMark[] = [
		...(fiducialMode === 'anchors'
			? face.anchors.map((box, index) => {
				const m: ActiveMark = {kind: 'anchor', index};
				const b = editDrag && sameMark(editDrag.mark, m) ? editDrag.currentBox : box;
				return {
					key: `anchor-${index}`, box: b, kind: sameMark(activeMark, m) ? 'selected' : 'anchor', label: `定${index + 1}`, mark: m,
				};
			})
			: []),
		...(fiducialMode === 'simple_5pt'
			? activeMarkers.map(marker => {
				const m: ActiveMark = {kind: 'marker', id: marker.id};
				const size = marker.size_mm ?? 4.5;
				const defaultBox: ImageBox = {
					x: round2(marker.x_mm - (size / 2)),
					y: round2(marker.y_mm - (size / 2)),
					width: size,
					height: size,
				};
				const b = editDrag && sameMark(editDrag.mark, m) ? editDrag.currentBox : defaultBox;
				return {
					key: `marker-${marker.id}`,
					box: b,
					kind: sameMark(activeMark, m) ? 'selected' : 'anchor',
					label: marker.id,
					mark: m,
				};
			})
			: []),
		...(fiducialMode === 'v4'
			? v4ReferencePoints(value.paper).map(pt => ({
				key: `v4-${pt.id}`,
				box: {
					x: pt.x_mm - 2.25, y: pt.y_mm - 2.25, width: 4.5, height: 4.5,
				},
				kind: 'anchor',
				label: pt.id,
			}))
			: []),
		...(candidateEnvelope && !editGranularCell
			? [{
				key: 'candidate-envelope',
				box: editDrag && sameMark(editDrag.mark, {kind: 'candidate'}) ? editDrag.currentBox : candidateEnvelope,
				kind: sameMark(activeMark, {kind: 'candidate'}) ? 'selected' : 'candidate-group',
				label: '考号',
				mark: {kind: 'candidate'} as ActiveMark,
			}]
			: []),
		...(!anonymous ? (face.candidate ?? []) : []).flatMap((col, cIndex) => col.map((box, dIndex) => {
			const cellMark: ActiveMark = {kind: 'candidate-cell', col: cIndex, digit: dIndex};
			let b = box;
			if (editDrag && sameMark(editDrag.mark, {kind: 'candidate'}) && candidateEnvelope) {
				b = remapBox(box, candidateEnvelope, editDrag.currentBox);
			} else if (editDrag && sameMark(editDrag.mark, cellMark)) {
				b = editDrag.currentBox;
			}

			return {
				key: `cand-${cIndex}-${dIndex}`,
				box: b,
				kind: sameMark(activeMark, cellMark) ? 'selected' : 'candidate',
				label: dIndex === 0 ? `${cIndex + 1}` : undefined,
				mark: editGranularCell ? cellMark : ({kind: 'candidate'} as ActiveMark),
			};
		})),
		...(!statistics && face.absent
			? [{
				key: 'absent',
				box: editDrag && sameMark(editDrag.mark, {kind: 'absent'}) ? editDrag.currentBox : face.absent,
				kind: sameMark(activeMark, {kind: 'absent'}) ? 'selected' : 'absent',
				label: '缺考',
				mark: {kind: 'absent'} as ActiveMark,
			}]
			: []),
		...(face.redact_regions ?? []).map((box, index) => {
			const rMark: ActiveMark = {kind: 'redact', index};
			return {
				key: `redact-${index}`,
				box: editDrag && sameMark(editDrag.mark, rMark) ? editDrag.currentBox : box,
				kind: sameMark(activeMark, rMark) ? 'selected' : 'absent',
				label: `身份遮挡${index + 1}`,
				mark: rMark,
			};
		}),
		...pageQuestions.flatMap(q => q.regions.map((r, regionIndex) => ({r, regionIndex})).filter(({r}) => r.page === page).map(({r, regionIndex}, visIdx) => {
			const qMark: ActiveMark = {kind: 'question', id: q.id, regionIndex};
			const b = editDrag && sameMark(editDrag.mark, qMark) ? editDrag.currentBox : r;
			return {
				key: `q-${q.id}-${regionIndex}`,
				box: b,
				kind: sameMark(activeMark, qMark) ? 'selected' : 'question',
				label: visIdx === 0 ? `Q${q.number}` : `Q${q.number}续`,
				mark: editGranularCell && q.type !== 'subjective' ? undefined : qMark,
			};
		})),
		...value.questions.filter(q => q.regions[0]?.page === page).flatMap(q => (q.external_options || []).map((box, optionIndex) => {
			const cellMark: ActiveMark = {kind: 'choice-cell', id: q.id, optionIndex};
			const qMark: ActiveMark = {kind: 'question', id: q.id, regionIndex: 0};
			let b = box;
			if (editDrag && sameMark(editDrag.mark, qMark)) {
				b = remapBox(box, editDrag.initialBox, editDrag.currentBox);
			} else if (editDrag && sameMark(editDrag.mark, cellMark)) {
				b = editDrag.currentBox;
			}

			return {
				key: `opt-${q.id}-${optionIndex}`,
				box: b,
				kind: sameMark(activeMark, cellMark) ? 'selected' : 'choice',
				label: String.fromCharCode(65 + optionIndex),
				mark: editGranularCell ? cellMark : qMark,
			};
		})),
	];

	const showCanvas = !!image || marks.length > 0;
	const facePages = Array.from({length: value.sides}, (_, idx) => idx + 1);
	const rawFaceStatuses = facePages.map(p => {
		const status = compatibleFaceStatus({
			template: value,
			page: p,
			ref: refs[p] || (workApplied && workSession.pages.some(item => item.page === p) ? {image: work.preview || '校正图'} : undefined),
			sessionTrialPassed: !!sessionTrialPassed[p],
			geometryEditedSinceLoad: geometryEdited,
		});
		const workPage = workPending ? workSession.pages.find(item => item.page === p) : undefined;
		if (workPage) {
			return {...status, badgeText: workPage.laid_out ? '题区已提交' : workPage.calibrated ? '识别题区中' : '等待 AI 校准', badgeColor: 'processing'};
		}

		if (calibrations[p]) {
			return {
				...status, hasSource: true, hasRectified: false, hasError: false, calibrated: false, trialState: 'pending' as const, badgeText: '待校准四角', badgeColor: 'processing',
			};
		}

		if (fiducialMode !== 'anchors') {
			const adjustedCalibrated = !status.needsCandidate && (value.sides === 1 ? status.questionCount > 0 : true);
			const nextBadge = status.hasError
				? '需手动校正'
				: status.needsCandidate
					? '缺考号区'
					: status.questionCount === 0 && value.sides === 1
						? '待导入题目'
						: status.trialState === 'passed'
							? `试扫通过 · ${status.questionCount}题`
							: status.trialState === 'recorded'
								? `已有试扫 · ${status.questionCount}题`
								: `待试扫 · ${status.questionCount}题`;
			const nextColor = status.hasError || status.needsCandidate
				? 'warning'
				: status.questionCount === 0 && value.sides === 1
					? 'processing'
					: status.trialState === 'passed'
						? 'green'
						: status.trialState === 'recorded'
							? 'blue'
							: 'orange';
			return {
				...status,
				calibrated: adjustedCalibrated,
				badgeText: nextBadge,
				badgeColor: nextColor,
			};
		}

		return status;
	});
	const faceStatuses = rawFaceStatuses;
	const currentFaceStatus = faceStatuses.find(item => item.page === page) || faceStatuses[0];
	const otherPage = value.sides === 2 ? (page === 1 ? 2 : 1) : undefined;
	const otherFaceStatus = otherPage ? faceStatuses.find(item => item.page === otherPage) : undefined;
	const rawTrialBlockers = compatibleTrialBlockers(value, refs).filter(item => {
		if (calibrations[item.page]) {
			return false;
		}

		if (fiducialMode !== 'anchors' && item.reason.includes('定位块')) {
			return false;
		}

		return true;
	});
	const trialBlockers = [...rawTrialBlockers];
	for (const status of faceStatuses) {
		if (calibrations[status.page]) {
			trialBlockers.push({page: status.page, label: status.label, reason: status.label + '尚未完成四角校准'});
		}
	}

	const allSidesTrialPassed = faceStatuses.every(item => item.trialState === 'passed');
	const unconfirmedOnPage = pageQuestions.filter(q => unconfirmedIds.includes(q.id));
	const canChangeSourceMode = !readOnly && !legacyStatistics && !Object.keys(refs).length && !hasPendingCalibration && !Object.keys(profile.pages).length && !value.questions.length && !Object.keys(value.background_assets || {}).length;
	const pageMismatchTarget = aiParsed.error?.includes('第 1 面') ? 1 : aiParsed.error?.includes('第 2 面') ? 2 : undefined;
	const showAiImportBox = !readOnly && (aiPanelOpen || pageQuestions.length === 0 || !!aiJsonText.trim() || !!aiImportError);

	const cornerPrompt = sample ? buildCompatibleCornersPrompt(cornerContext) : '';
	const stepItems = [
		{
			title: workEnabled ? '导入纸样' : '导入与校正底图',
			description: sample ? '核对原图纸角' : currentFaceStatus.hasError ? '需手动校正' : currentFaceStatus.hasRectified ? '底图已就绪' : '待导入纸样',
		},
		{
			title: 'AI 题区识别与微调',
			disabled: !!calibration,
			description: `${pageQuestions.length} 题${fiducialMode === 'anchors' && face.anchors.length < 4 ? ' · 缺定位块' : ''}`,
		},
		{
			title: '试扫核验',
			disabled: !!calibration,
			description: currentFaceStatus.trialState === 'passed' ? '本次已通过' : currentFaceStatus.trialState === 'recorded' ? '已有记录' : '待核验',
		},
	];

	function handleDuplicateNumberWarning(rawInput: string, currentId: string) {
		const nextNum = parseFlexibleQuestionNumber(rawInput);
		if (nextNum === null) {
			message.warning('题号格式无效（支持如 1、1.1 或 26(1)）');
			return;
		}

		const key = questionNumberStr(nextNum);
		if (value.questions.some(other => other.id !== currentId && questionAllNumbers(other).some(n => questionNumberStr(n) === key))) {
			message.warning(`第 ${nextNum} 题已存在，请换一个题号`);
			return;
		}

		questionUpdate(currentId, {number: nextNum});
	}

	function removeQuestion(q: Question) {
		if (activeMark && (activeMark.kind === 'question' || activeMark.kind === 'choice-cell') && activeMark.id === q.id) {
			setActiveMark(undefined);
		}

		setUnconfirmedIds(prev => prev.filter(id => id !== q.id));
		applyTemplateChange({questions: value.questions.filter(other => other.id !== q.id)}, true);
	}

	return <div className='compatible-layout'>
		<Card size='small' className='compatible-steps-card'>
			<div className='compatible-face-bar'>
				<div className='compatible-face-tabs'>
					{faceStatuses.map(item => (
						<Button
							key={item.page}
							size='small'
							type={item.page === page ? 'primary' : 'default'}
							className='compatible-face-btn'
							disabled={busy}
							onClick={() => switchPage(item.page)}
						>
							<span>{item.label}</span>
							<Tag color={item.badgeColor} style={{marginInlineEnd: 0}}>{item.badgeText}</Tag>
						</Button>
					))}
				</div>
				<Space wrap size={6}>
					<Tag>{profile.mode === 'blank' ? '空白原稿' : '已填样张'}</Tag>
					<Tag>{value.paper} · {value.sides === 2 ? '双面' : '单面'}</Tag>
					{!readOnly && value.sides === 2 && otherFaceStatus && !otherFaceStatus.calibrated && (
						<Button size='small' type='link' onClick={() => switchPage(otherFaceStatus.page)}>
							去处理{otherFaceStatus.label}
						</Button>
					)}
				</Space>
			</div>
			<Steps size='small' current={step} onChange={goStep} items={stepItems} />
			{workEnabled && (hasPendingCalibration || workSession || work.error) && <div className='compatible-panel-box'>
				<Space direction='vertical' size={6}>
					<Typography.Text strong>外部 AI 自动制版</Typography.Text>
					{workSession && <Space wrap size={6}>
						<Tag color={workSession.status === 'applied' ? 'green' : sessionUsable ? 'processing' : 'default'}>
							{{
								awaiting_corners: '待校准', awaiting_layout: '正在识别题区', awaiting_paper: '等待原卷', ready: '等待保存', applied: '草稿已生成',
								cancelled: '已结束', expired: '样张已过期',
							}[workSession.status]}
						</Tag>
						{sessionUsable && (!authorizedUntil && workSession.status !== 'applied'
							? <Tag>待授权</Tag>
							: authorizedUntil && <Typography.Text type='secondary'>授权有效至 {authorizedUntil}</Typography.Text>)}
						{sessionUsable && workSession.pages.map(item => <Tag key={item.page}>
							{item.page === 1 ? '正面' : '背面'} · {item.laid_out ? '题区已提交' : item.calibrated ? '已校准' : '待校准'}
						</Tag>)}
					</Space>}
					{workSession?.message && <Alert showIcon type={workSession.status === 'applied' && !staleWork ? 'info' : 'warning'} message={workSession.message} />}
					{work.error && <Alert showIcon type='warning' message={work.error} />}
					{staleWork && !workSession?.message && <Typography.Text type='secondary'>可用「AI 修改草稿」继续编辑已保存的题区。</Typography.Text>}
					{workSession?.status === 'applied' && !staleWork
						? <Typography.Text type='secondary'>{statistics ? '请检查画布上的题号和填涂选项。' : '请检查画布上的题区和分值。'}如需修正，可继续在同一外部 AI 对话里提出要求。</Typography.Text>
						: <Typography.Text type='secondary'>将提示词发给外部 AI，在自动打开的浏览器页面或授权链接中确认授权。AI 读取本次样张并保存草稿。请使用空白或已脱敏样张。</Typography.Text>}
					<Space wrap size={6}>
						{((hasPendingCalibration && !workPending) || (sessionUsable && !staleWork))
							&& <Button type={workPending ? 'default' : 'primary'} icon={<CopyOutlined />} loading={busy} disabled={disabled}
								onClick={() => void run(copyExternalAiPrompt)}>
								{workSession?.status === 'applied' && !hasPendingCalibration ? '复制继续修改提示词' : '复制外部 AI 提示词'}
							</Button>}
						{authorizedUntil && workSession && <Button disabled={disabled || busy} onClick={() => void run(async () => {
							await work.update(() => request<ExternalTemplateAiSession>(workPath + '/' + workSession.id + '/authorization', {method: 'DELETE'}));
							message.success('已撤销 AI 授权');
						})}>撤销授权</Button>}
						{sessionUsable && <Popconfirm title='结束此制版任务？' onConfirm={() => run(async () => {
							await work.update(() => request<ExternalTemplateAiSession>(workPath + '/' + workSession.id, {method: 'DELETE'}));
							setPendingPrompt('');
						})}>
							<Button disabled={disabled || busy}>结束任务</Button>
						</Popconfirm>}
						{hasPendingCalibration && <Button disabled={blocked} type='link' onClick={() => setManualCalibration(item => !item)}>
							{manualCalibration ? '收起手动校准' : '手动校准'}
						</Button>}
						{statistics && calibration && <Button disabled={blocked} onClick={() => void run(autoCorrectPreparedStats)}>
							系统自动校正本面
						</Button>}
					</Space>
				</Space>
			</div>}
			{(error || (!calibration && reference?.error)) && (
				<Alert
					showIcon
					type='warning'
					message={error || reference?.error}
					closable={!!error && (!!calibration || !reference?.error)}
					onClose={() => setError('')}
					action={!calibration && reference?.error && reference?.source && !pickingCorners
						? (
							<Space wrap size={6}>
								<Button size='small' type='primary' disabled={blocked} onClick={() => {
									setStep(0);
									setTrial(undefined);
									setCorners([]);
									setPickingCorners(true);
								}}>
									手动标定四角
								</Button>
								<Button size='small' disabled={blocked} onClick={() => void run(async () => importFiles([new File([await (await fetch(reference.source)).blob()], 'sample.jpg')], 2))}>
									旋转 180°
								</Button>
							</Space>
						)
						: undefined}
				/>
			)}
			{notice && <Alert showIcon type='info' message={notice} closable onClose={() => setNotice('')} />}
		</Card>
		<div className='compatible-workbench'>
			<Card
				title={`步骤 ${step + 1} · ${stepItems[step].title}`}
				className='compatible-controls'
				extra={<Tag color={currentFaceStatus.badgeColor}>{currentFaceStatus.label} · {currentFaceStatus.badgeText}</Tag>}
			>
				{step === 0 && <>
					<Form layout='vertical'>
						<Form.Item label='题卡名称'><Input disabled={blocked} value={value.name} onChange={e => applyTemplateChange({name: e.target.value}, false)} /></Form.Item>
						{statistics && !legacyStatistics && <StatisticsCandidateSetting enabled={!anonymous} disabled={blocked} saved={persistedVersion}
							onChange={candidate_enabled => {
								applyTemplateChange({candidate_enabled}, true);
								setActiveMark(undefined);
							}} />}
						<Space wrap>
							{canChangeSourceMode && (
								<Select aria-label='样张模式' disabled={blocked} value={profile.mode}
									options={compatibleSourceOptions}
									onChange={mode => applyTemplateChange({external_sheet: {...profile, mode}}, true)} />
							)}
							<Select aria-label='纸型' disabled={blocked || !!value.questions.length || !!Object.keys(refs).length || hasPendingCalibration || !!Object.keys(profile.pages).length}
								value={value.paper} onChange={paper => applyTemplateChange({paper}, true)} options={[{value: 'A4', label: 'A4 纵向'}, {value: 'A3', label: 'A3 横向'}]} />
							<Select aria-label='面数' disabled={blocked}
								value={value.sides}
								onChange={sides => {
									if (sides === 1) {
										const backFace = profile.pages['2'] as (ExternalPage & {identity_regions?: ImageBox[]}) | undefined;
										const hasBack = !!refs[2] || !!calibrations[2] || !!value.background_assets?.['2'] || (backFace?.anchors?.length ?? 0) > 0 || !!backFace?.candidate?.length || !!backFace?.absent || (backFace?.redact_regions?.length ?? 0) > 0 || (backFace?.identity_regions?.length ?? 0) > 0 || value.questions.some(q => q.regions.some(r => r.page === 2));
										if (hasBack) {
											message.warning('背面已有标定、身份遮挡区或题目，请先清理背面后再改为单面');
											return;
										}

										const nextPages = {...profile.pages};
										delete nextPages['2'];
										applyTemplateChange({sides, external_sheet: {...profile, pages: nextPages}}, true);
										if (page === 2) {
											switchPage(1, {targetStep: 0});
										}

										return;
									}

									applyTemplateChange({sides}, true);
								}}
								options={[{value: 1, label: '单面'}, {value: 2, label: '双面'}]} />
							{!anonymous && <InputNumber aria-label='考号位数' min={1} max={20} value={value.candidate_length} disabled={blocked} addonBefore='考号位数' style={{width: 136}}
								onChange={length => {
									if (length) {
										applyTemplateChange({candidate_length: length}, true);
									}
								}} />}
						</Space>
						<Form.Item label='定位方式' style={{marginTop: 12, marginBottom: 0}}>
							<Select<FiducialMode>
								aria-label='定位方式'
								disabled={blocked}
								value={fiducialMode}
								options={fiducialModeOptions}
								onChange={handleFiducialModeChange}
							/>
						</Form.Item>
					</Form>
					{!readOnly && <>
						{!calibration && <Typography.Paragraph type='secondary' className='compatible-tools'>
							{workEnabled
								? '上传纸样后复制外部 AI 提示词，完成后可在画布核对制版结果。'
								: profile.mode === 'blank'
									? '导入空白原稿并完成矩形与灰度校正。'
									: '导入已填样张并校正纸面，可合用同一面的多张样张。'}
						</Typography.Paragraph>}
						<Space wrap className='compatible-tools'>
							<Upload accept={formats} multiple showUploadList={false} disabled={blocked}
								beforeUpload={(file, files) => {
									if (file.uid === files[0].uid) {
										void run(() => workEnabled ? prepareCalibration(files) : importFiles(files));
									}

									return false;
								}}>
								<Button type={calibration ? 'default' : 'primary'} icon={<UploadOutlined />} disabled={blocked}>
									{calibration ? '重新导入纸样' : profile.mode === 'blank' ? `导入${currentFaceStatus.label}空白原稿` : combine ? `导入${currentFaceStatus.label}同面样张` : `导入${currentFaceStatus.label}样张`}
								</Button>
							</Upload>
							<Checkbox disabled={blocked} checked={applyGrayscale} onChange={e => setApplyGrayscale(e.target.checked)}>灰度光照校正</Checkbox>
							{profile.mode === 'completed' && <Checkbox disabled={blocked} checked={combine} onChange={e => setCombine(e.target.checked)}>合用同面样张</Checkbox>}
						</Space>
						{!calibration && canAutoCorrect && <Space wrap className='compatible-tools'>
							{workEnabled && <Button disabled={blocked} onClick={() => void run(async () => {
								const blob = await (await fetch(correctingSource)).blob();
								await prepareCalibration([new File([blob], 'sample.jpg', {type: blob.type})], false);
							})}>AI 校准四角</Button>}
							<Button disabled={blocked} onClick={() => void run(() => rectifyPage('auto'))}>自动灰度与矩形校正</Button>
							<Button type={reference?.error ? 'primary' : 'default'} disabled={blocked} onClick={() => {
								setTrial(undefined);
								setCorners([]);
								setPickingCorners(true);
							}}>手动标定四角</Button>
							<Button disabled={blocked} onClick={() => void run(async () => importFiles([new File([await (await fetch(correctingSource)).blob()], 'sample.jpg')], 2))}>旋转 180°</Button>
						</Space>}
						{calibration && sample && manualCalibration && <div className='compatible-panel-box'>
							<Space direction='vertical' size={8} style={{width: '100%'}}>
								<Typography.Text strong>核对纸张四角</Typography.Text>
								{calibration.samples.length > 1 && <Space wrap>
									<Select<number> aria-label='当前校准样张' value={calibration.current} disabled={blocked}
										options={calibration.samples.map((item, index) => ({
											value: index,
											label: '样张 ' + (index + 1) + (item.confirmed ? ' · 已确认' : ''),
										}))}
										onChange={current => {
											setError('');
											setPromptPreviewOpen(undefined);
											setCalibrations(prev => ({...prev, [page]: {...calibration, current}}));
										}} />
									<Typography.Text type='secondary'>已确认 {calibration.samples.filter(item => item.confirmed).length} / {calibration.samples.length} 张</Typography.Text>
								</Space>}
								<Typography.Text type='secondary'>把下载的原图和提示词一起发给外部 AI，再粘贴返回的 JSON。请使用空白或已脱敏样张。</Typography.Text>
								<Space wrap>
									<Button icon={<DownloadOutlined />} disabled={blocked} onClick={downloadCalibrationSource}>下载校准原图</Button>
									<Button type='primary' icon={<CopyOutlined />} disabled={blocked}
										onClick={() => void copyTextToClipboard(cornerPrompt, '已复制四角校准提示词', 'corners')}>复制校准提示词</Button>
									<Button size='small' type='link' onClick={() => setPromptPreviewOpen('corners')}>查看提示词</Button>
								</Space>
								<Input.TextArea rows={4} value={sample.json} aria-label='纸角坐标 JSON' placeholder='粘贴 AI 返回的纸角坐标 JSON'
									disabled={blocked} onChange={e => readCornerJson(e.target.value)} />
								{sample.error && <Alert type='error' showIcon message={sample.error} />}
								{sample.points.length === 4
									? <>
										<Typography.Text type='secondary'>核对原图上的四角。选中一角后，可点击原图调整该点。</Typography.Text>
										<Space wrap size={4}>
											{cornerLabels.map((label, index) => (
												<Button key={label} size='small' disabled={blocked} type={sample.editPoint === index ? 'primary' : 'default'}
													aria-pressed={sample.editPoint === index} onClick={() => updateCornerSample({editPoint: sample.editPoint === index ? undefined : index})}>
													{index + 1} {label}
												</Button>
											))}
										</Space>
									</>
									: <Typography.Text type='secondary'>也可按左上、右上、右下、左下的顺序，在原图上手动标点（{sample.points.length} / 4）。</Typography.Text>}
								{sample.rotation === null && <Alert type='info' showIcon message='AI 无法确定纸面方向，请选择旋转角度。' />}
								<Select<CornerRotation> aria-label='校正后的旋转方向' disabled={blocked} options={cornerRotations}
									value={sample.rotation ?? undefined} placeholder='请选择纸面方向'
									onChange={rotation => updateCornerSample({rotation, confirmed: false})} />
								<Space wrap>
									<Button type='primary' disabled={blocked || sample.points.length !== 4 || sample.rotation === null}
										onClick={() => void run(confirmCalibration)}>
										{calibration.samples.some((item, index) => index !== calibration.current && !item.confirmed) ? '确认此张，继续下一张' : '确认四角并校正'}
									</Button>
									<Button disabled={blocked || (!sample.points.length && !sample.json)}
										onClick={() => readCornerJson('')}>重选四角</Button>
								</Space>
								<Space wrap>
									{calibration.samples.length === 1 && <Button size='small' disabled={blocked} onClick={() => void run(() => rectifyPage('auto'))}>自动校正</Button>}
									<Button size='small' disabled={blocked} onClick={clearCalibration}>取消本次校准</Button>
								</Space>
							</Space>
						</div>}
						{!calibration && correcting && <div className='compatible-panel-box'>
							<Typography.Text strong>手动四角校正（{corners.length} / 4）</Typography.Text>
							<Typography.Paragraph type='secondary' style={{margin: '4px 0 8px'}}>
								请按「1. 左上、2. 右上、3. 右下、4. 左下」顺序点击右侧原图纸角。
							</Typography.Paragraph>
							<Space wrap>
								<Button type='primary' disabled={blocked || corners.length !== 4} onClick={() => void run(() => rectifyPage('corners'))}>执行灰度与矩形校正</Button>
								<Button disabled={blocked || !corners.length} onClick={() => setCorners(prev => prev.slice(0, -1))}>撤销一点</Button>
								<Button disabled={blocked} onClick={() => setCorners([])}>重选四角</Button>
								{hasRectifiedPage && <Button disabled={blocked} onClick={() => {
									setCorners([]);
									setPickingCorners(false);
								}}>取消</Button>}
							</Space>
						</div>}
					</>}
					{!calibration && <div className='compatible-step-footer'>
						<Button type='primary' disabled={!hasRectifiedPage || pickingCorners} onClick={() => goStep(1)}>下一步：AI 题区识别</Button>
					</div>}
					{!hasRectifiedPage && !pickingCorners && (
						<Typography.Text type='secondary' className='compatible-step-hint'>完成{currentFaceStatus.label}纸样导入并校正后，即可进入 AI 识别与区域微调。</Typography.Text>
					)}
				</>}

				{step === 1 && <>
					{!readOnly && !image && (
						<Alert
							className='compatible-tools'
							type='info'
							showIcon
							message={`当前${currentFaceStatus.label}尚未载入校正底图`}
							description={profile.mode === 'completed'
								? '已填样张刷新后不保留原图；如需对照底图微调、下载校正图或自动提取定位块，请先载入本面样张。'
								: '请先导入并校正本面原稿，再下载校正图或自动提取定位块。'}
							action={<Button size='small' onClick={() => goStep(0)}>去导入纸样</Button>}
						/>
					)}

					{!readOnly && (
						<div className='compatible-panel-box'>
							<Space style={{width: '100%', justifyContent: 'space-between'}}>
								<Typography.Text strong>外部 AI 识别与 JSON 导入</Typography.Text>
								{pageQuestions.length > 0 && (
									<Button size='small' type='link' icon={<DownOutlined rotate={showAiImportBox ? 180 : 0} />}
										onClick={() => setAiPanelOpen(!showAiImportBox)}>
										{showAiImportBox ? '收起' : '重新识别 / 追加导入'}
									</Button>
								)}
							</Space>
							{showAiImportBox && <>
								<Typography.Paragraph type='secondary' style={{margin: '6px 0 8px'}}>
									{statistics
										? '1. 下载当前校正图并复制提示词发给外部 AI；2. 核对识别概要后，粘贴返回的 JSON 生成区域。'
										: '1. 发送空白或已脱敏校正图与提示词；2. 先与 AI 核对题号、印刷分值和续答区，再粘贴最终 JSON。'}
								</Typography.Paragraph>
								<Space wrap style={{marginBottom: 10}}>
									<Button icon={<DownloadOutlined />} disabled={blocked || !image} onClick={downloadRectifiedImage}>
										下载当前校正图
									</Button>
									<Button type='primary' icon={<CopyOutlined />} disabled={blocked} onClick={() => void copyTextToClipboard(aiPromptText, '已复制 AI 识别提示词')}>
										复制 AI 提示词
									</Button>
									<Button size='small' type='link' onClick={() => setPromptPreviewOpen('layout')}>查看提示词</Button>
									<Button size='small' type='link' disabled={!marks.length} onClick={() => void copyTextToClipboard(exportCompatibleToAiJson(value, page), '已复制当前面 JSON，可发给 AI 微调')}>
										导出当前 JSON
									</Button>
								</Space>

								<Space style={{width: '100%', justifyContent: 'space-between', marginBottom: 6}}>
									<Typography.Text strong>粘贴 AI 返回的 JSON</Typography.Text>
									{aiJsonText && <Button size='small' type='link' onClick={() => {
										setAiJsonText('');
										setAiImportError('');
									}}>清空</Button>}
								</Space>
								<Input.TextArea
									rows={6}
									disabled={blocked}
									value={aiJsonText}
									onChange={e => {
										setAiJsonText(e.target.value);
										setAiImportError('');
									}}
									placeholder='将 AI 确认后返回的 JSON（支持直接粘贴整段带 ```json 代码块的回复）粘贴到此处…'
									style={{fontFamily: 'monospace'}}
								/>
								{aiParsed.error && (
									<Alert
										style={{marginTop: 8}}
										type='error'
										showIcon
										message={aiParsed.error}
										action={value.sides === 2 && pageMismatchTarget && pageMismatchTarget !== page
											? (
												<Button size='small' type='primary' onClick={() => switchPage(pageMismatchTarget, {targetStep: 1, preserveAiJson: true})}>
													切换到第 {pageMismatchTarget} 面
												</Button>
											)
											: undefined}
									/>
								)}
								{aiImportError && <Alert style={{marginTop: 8}} type='error' showIcon message={aiImportError} closable onClose={() => setAiImportError('')} />}
								{aiParsed.layout && <Space direction='vertical' size={8} style={{width: '100%', marginTop: 8}}>
									<Space wrap size={[6, 6]}>
										<Tag color='purple'>定位块 {aiParsed.layout.anchors.length}</Tag>
										{!anonymous && page === 1 && <Tag color='green'>考号 {aiParsed.layout.candidate ? `${aiParsed.layout.candidate.length}位` : '无'}</Tag>}
										{!statistics && page === 1 && <Tag color='green'>缺考 {aiParsed.layout.absent ? '有' : '无'}</Tag>}
										<Tag color='blue'>{statistics ? '选择题' : '客观题'} {aiParsed.layout.choices.length} 题</Tag>
										{!statistics && <Tag color='blue'>主观题 {aiParsed.layout.subjective.length} 题</Tag>}
									</Space>
									{aiParsed.layout.warnings.length > 0 && <Alert type='warning' showIcon message={aiParsed.layout.warnings.join('；')} />}
									<Radio.Group size='small' value={aiImportMode} onChange={e => setAiImportMode(e.target.value)}>
										<Radio value='replace'>替换本面同类区域</Radio>
										<Radio value='append'>保留现有并追加</Radio>
									</Radio.Group>
									{!statistics && aiParsed.layout.subjective.length > 0 && <Typography.Text type='secondary'>
										同题号的主观题沿用已录入的评分设置，正反面续答区归入同一题。
									</Typography.Text>}
									<Checkbox.Group
										value={aiScopes}
										onChange={vals => setAiScopes(vals.map(String))}
										options={[
											{label: `定位块(${aiParsed.layout.anchors.length})`, value: 'anchors', disabled: !aiParsed.layout.anchors.length},
											...(!anonymous && page === 1 ? [{label: `考号(${aiParsed.layout.candidate?.length || 0}位)`, value: 'candidate', disabled: !aiParsed.layout.candidate?.length}] : []),
											...(!statistics && page === 1 ? [{label: '缺考', value: 'absent', disabled: !aiParsed.layout.absent}] : []),
											...(aiParsed.layout.redactRegions.length ? [{label: `身份遮挡(${aiParsed.layout.redactRegions.length})`, value: 'redact'}] : []),
											{label: `${statistics ? '选择题' : '客观题'}(${aiParsed.layout.choices.length})`, value: 'choices', disabled: !aiParsed.layout.choices.length},
											...(!statistics ? [{label: `主观题(${aiParsed.layout.subjective.length})`, value: 'subjective', disabled: !aiParsed.layout.subjective.length}] : []),
										]}
									/>
									<Button type='primary' block loading={busy} onClick={() => {
										void run(async () => {
											try {
												await applyAiJsonImport();
											} catch (err) {
												setAiImportError((err as Error).message);
												throw err;
											}
										});
									}}>
										导入并生成题卡区域
									</Button>
								</Space>}
							</>}
						</div>
					)}

					<div className='compatible-tools'>
						<Space wrap size={[6, 6]}>
							{fiducialMode === 'anchors' && <Tag color={face.anchors.length >= 4 ? 'purple' : 'orange'}>定位块 {face.anchors.length}</Tag>}
							{fiducialMode === 'simple_5pt' && <Tag color='purple'>简单 5 点定位</Tag>}
							{fiducialMode === 'v4' && <Tag color='purple'>V4 多点定位</Tag>}
							{!anonymous && page === 1 && <Tag color={face.candidate?.length === value.candidate_length ? 'green' : 'orange'}>
								考号 {face.candidate?.length || 0} / {value.candidate_length} 位
							</Tag>}
							{!statistics && page === 1 && <Tag color={face.absent ? 'green' : 'default'}>缺考 {face.absent ? '已标定' : '未标定'}</Tag>}
							<Tag color='blue'>本面 {pageQuestions.length} 题</Tag>
							{(face.redact_regions?.length ?? 0) > 0 && <Tag color='volcano'>身份遮挡 {face.redact_regions?.length} 处</Tag>}
							{!readOnly && fiducialMode === 'simple_5pt' && (
								<>
									<Button
										size='small'
										type={picking5ptIndex !== null ? 'primary' : 'default'}
										disabled={blocked || !image}
										onClick={() => setPicking5ptIndex(prev => prev === null ? 0 : null)}
									>
										{picking5ptIndex === null ? '画布标定 5 点' : `点击定位：${markerLabels[markerOrder[picking5ptIndex]]}`}
									</Button>
									<Button
										size='small'
										disabled={blocked}
										onClick={() => {
											setPicking5ptIndex(null);
											setPositioningMarkers(defaultSimple5ptMarkers(value.paper));
										}}
									>
										恢复默认 5 点
									</Button>
								</>
							)}
							{!readOnly && (
								<Button
									size='small'
									disabled={blocked || (face.redact_regions?.length ?? 0) >= 16}
									onClick={() => {
										const list = face.redact_regions ?? [];
										const offset = (list.length % 4) * 6;
										const nextBox: ImageBox = {
											x: round2(Math.min(width - 44, 14 + offset)),
											y: round2(Math.min(height - 22, 14 + offset)),
											width: 40,
											height: 16,
										};
										setFace({...face, redact_regions: [...list, nextBox]});
										setActiveMark({kind: 'redact', index: list.length});
									}}
								>
									+ 身份遮挡区
								</Button>
							)}
							{!readOnly && fiducialMode === 'anchors' && face.anchors.length >= 4 && !!image && <Button size='small' disabled={blocked} onClick={() => void run(() => rectifyPage('anchors'))}>按定位块再拉正</Button>}
						</Space>
					</div>

					{unconfirmedOnPage.length > 0 && (
						<Alert
							className='compatible-tools'
							type='warning'
							showIcon
							message={`第 ${unconfirmedOnPage.map(q => q.number).join('、')} 题分值待核对（暂按 10 分）`}
							description='请在下方确认印刷满分，修改后将自动消除待核对提示。'
						/>
					)}

					<div className='compatible-questions'>
						{pageQuestions.map(q => {
							const samePageRegions = q.regions.filter(r => r.page === page);
							const crossFace = q.regions.some(r => r.page !== page);
							const isSelected = activeMark?.kind === 'question' && activeMark.id === q.id;
							const needsPoints = unconfirmedIds.includes(q.id);
							return (
								<div key={q.id} className={`compatible-question-row${isSelected ? ' active' : ''}`}>
									<div className='compatible-question-meta'>
										<Button size='small' type={isSelected ? 'primary' : 'default'} onClick={() => {
											const regionIndex = q.regions.findIndex(r => r.page === page);
											if (regionIndex >= 0) {
												setActiveMark({kind: 'question', id: q.id, regionIndex});
											}
										}}>第 {q.number} 题</Button>
										<Space size={4} wrap>
											<Tag style={{marginInlineEnd: 0}}>
												{q.type === 'subjective' ? '主观' : q.type === 'multiple' ? `多选 ${q.options}项` : `单选 ${q.options}项`}
											</Tag>
											{samePageRegions.length > 1 && <Tag style={{marginInlineEnd: 0}}>{samePageRegions.length}块</Tag>}
											{crossFace && <Tag color='blue' style={{marginInlineEnd: 0}}>跨面</Tag>}
											{needsPoints && <Tag color='orange' style={{marginInlineEnd: 0}}>待核分</Tag>}
										</Space>
									</div>
									<div className='compatible-question'>
										<Input key={`${q.id}-${q.number}`} size='small' aria-label={`第 ${q.number} 题题号`} disabled={blocked} defaultValue={String(q.number)}
											style={{width: 72}}
											onBlur={e => {
												if (e.target.value.trim() !== String(q.number)) {
													handleDuplicateNumberWarning(e.target.value, q.id);
												}
											}}
											onPressEnter={e => (e.target as HTMLInputElement).blur()} />
										{statistics
											? <>
												<Select size='small' aria-label={`第 ${q.number} 题题型`} disabled={blocked} value={q.type}
													options={[{value: 'single', label: '单选'}, {value: 'multiple', label: '多选'}]}
													onChange={type => questionUpdate(q.id, {type})} />
												<Input size='small' aria-label={`第 ${q.number} 题说明`} disabled={blocked} maxLength={64}
													placeholder='题目说明' value={q.title || ''} onChange={e => questionUpdate(q.id, {title: e.target.value})} />
											</>
											: <>
												<InputNumber size='small' aria-label={`第 ${q.number} 题分值`} disabled={blocked} value={q.points} min={0.01} precision={2}
													onChange={points => {
														if (points) {
															questionUpdate(q.id, {points});
														}
													}} />
												<Button size='small' disabled={blocked} onClick={() => settings(q.id)}>设置</Button>
											</>}
										{crossFace
											? (
												<Popconfirm
													title={`删除跨面题第 ${q.number} 题？`}
													description='此操作将删除整道题（含正反面区域）；若仅删除本面区域，请在右侧画布选中后删除。'
													onConfirm={() => removeQuestion(q)}
												>
													<Button size='small' disabled={blocked} danger>删除</Button>
												</Popconfirm>
											)
											: (
												<Button size='small' disabled={blocked} danger onClick={() => removeQuestion(q)}>删除</Button>
											)}
									</div>
								</div>
							);
						})}
					</div>

					<div className='compatible-step-footer'>
						<Button onClick={() => goStep(0)}>上一步</Button>
						{otherFaceStatus && !otherFaceStatus.calibrated && (
							<Button onClick={() => switchPage(otherFaceStatus.page)}>前往{otherFaceStatus.label}标定</Button>
						)}
						<Button type='primary' disabled={busy || disabled || (fiducialMode === 'anchors' && face.anchors.length < 4) || !value.questions.length} onClick={() => goStep(2)}>下一步：试扫核验</Button>
					</div>
					{((fiducialMode === 'anchors' && face.anchors.length < 4) || !value.questions.length) && (
						<Typography.Text type='secondary' className='compatible-step-hint'>
							{fiducialMode === 'anchors' && face.anchors.length < 4 ? '本面至少需要 4 个有效定位块才能进入试扫。' : '请先通过 AI JSON 导入题目，再进入试扫核验。'}
						</Typography.Text>
					)}
				</>}

				{step === 2 && <>
					<Typography.Paragraph type='secondary'>
						上传一张实扫答卷或使用当前样张进行试扫，确认定位和{anonymous ? '选项' : '考号及选项'}识读准确后即可在顶栏点击「审查发布」。
					</Typography.Paragraph>
					{trialBlockers.length > 0 && (
						<Alert
							className='compatible-tools'
							type='warning'
							showIcon
							message='试扫前需先补全以下标定'
							description={<ul style={{margin: '4px 0 0', paddingInlineStart: 18}}>
								{trialBlockers.map((item, idx) => (
									<li key={idx}>
										{item.reason}{' '}
										{item.page !== page && (
											<Button size='small' type='link' style={{paddingInline: 4}} onClick={() => switchPage(item.page)}>
												去{item.label}处理
											</Button>
										)}
									</li>
								))}
							</ul>}
						/>
					)}
					{!readOnly && <Space wrap className='compatible-tools'>
						<Upload accept={formats} showUploadList={false} disabled={blocked || trialBlockers.length > 0}
							beforeUpload={file => {
								void run(() => tryScan(file));
								return false;
							}}>
							<Button type='primary' icon={<UploadOutlined />} disabled={blocked || trialBlockers.length > 0}>上传本面试扫件</Button>
						</Upload>
						{canAutoCorrect && <Button disabled={blocked || trialBlockers.length > 0} onClick={() => void run(async () => tryScan(await (await fetch(reference?.source || savedArt)).blob()))}>
							使用当前样张试扫
						</Button>}
					</Space>}
					<div className='compatible-tools'>
						<Space wrap size={[6, 6]}>
							<Tag color={currentFaceStatus.trialState === 'passed' ? 'green' : currentFaceStatus.trialState === 'recorded' ? 'blue' : 'orange'}>
								{currentFaceStatus.label}：{currentFaceStatus.trialState === 'passed' ? '本次试扫已通过' : currentFaceStatus.trialState === 'recorded' ? '已有试扫记录' : '待试扫'}
							</Tag>
							{otherFaceStatus && (
								<Tag color={otherFaceStatus.trialState === 'passed' ? 'green' : otherFaceStatus.trialState === 'recorded' ? 'blue' : 'orange'}>
									{otherFaceStatus.label}：{otherFaceStatus.trialState === 'passed' ? '本次试扫已通过' : otherFaceStatus.trialState === 'recorded' ? '已有试扫记录' : '待试扫'}
								</Tag>
							)}
						</Space>
					</div>
					{trial && otherFaceStatus && otherFaceStatus.trialState === 'pending' && (
						<Alert
							className='compatible-tools'
							type='info'
							showIcon
							message={`${currentFaceStatus.label}试扫已记录，下一步请完成${otherFaceStatus.label}试扫`}
							action={<Button size='small' type='primary' onClick={() => switchPage(otherFaceStatus.page, {targetStep: 2})}>去{otherFaceStatus.label}试扫</Button>}
						/>
					)}
					{allSidesTrialPassed && !readOnly && (
						<Alert
							className='compatible-tools'
							type='success'
							showIcon
							message={value.sides === 2 ? '正反两面试扫均已通过' : '试扫已通过'}
							description='请核对右侧识读结果无误后，点击页面顶部「审查发布」启用正式题卡。'
						/>
					)}
					<div className='compatible-step-footer'>
						<Button onClick={() => goStep(1)}>返回微调 / 重导 JSON</Button>
						{otherFaceStatus && <Button onClick={() => switchPage(otherFaceStatus.page, {targetStep: 2})}>切换到{otherFaceStatus.label}试扫</Button>}
					</div>
				</>}
			</Card>

			<Card
				title={correcting ? '原图四角校正' : trial ? '试扫自动校正预览' : '标定预览（点击标记可微调位置）'}
				extra={<Space wrap size={6}>
					{canEditOnCanvas && <Checkbox checked={editGranularCell} onChange={e => {
						setEditGranularCell(e.target.checked);
						setActiveMark(undefined);
					}}>微调单格</Checkbox>}
					<Button size='small' icon={<ZoomOutOutlined />} aria-label='缩小画布' disabled={!showCanvas || zoom <= 50} onClick={() => setZoom(z => Math.max(50, z - 25))} />
					<Button size='small' disabled={!showCanvas} onClick={() => setZoom(100)}>{zoom}%</Button>
					<Button size='small' icon={<ZoomInOutlined />} aria-label='放大画布' disabled={!showCanvas || zoom >= 250} onClick={() => setZoom(z => Math.min(250, z + 25))} />
				</Space>}
			>
				{canEditOnCanvas && activeMark && activeBox && <div className='compatible-selection-bar'>
					<Space wrap size={8}>
						<Tag color='orange'>{markLabel(activeMark)}</Tag>
						<Typography.Text type='secondary'>
							X {activeBox.x} · Y {activeBox.y} · {activeBox.width} × {activeBox.height} mm（可拖动或用方向键微调）
						</Typography.Text>
						{!statistics && (activeMark.kind === 'question' || activeMark.kind === 'choice-cell') && (
							<Button size='small' onClick={() => settings(activeMark.id)}>题目设置</Button>
						)}
						{activeMark.kind !== 'candidate-cell' && activeMark.kind !== 'choice-cell' && activeMark.kind !== 'marker' && <Button size='small' danger onClick={() => deleteActiveMark(activeMark)}>删除此标记</Button>}
						<Button size='small' onClick={() => setActiveMark(undefined)}>取消选中</Button>
					</Space>
				</div>}
				{trial && <Alert className='compatible-tools' showIcon type='success' message='请核对本面试扫结果（当前显示自动校正图）'
					description={<div>
						{trial.recognition_osd && (
							<div style={{marginBottom: 4}}>
								{fiducialModeLabel(trial.recognition_osd.positioning_mode || trial.fiducial_mode || fiducialMode)}
								{typeof trial.recognition_osd.fiducials_total === 'number' && ` · 命中 ${trial.recognition_osd.fiducials_detected ?? 0}/${trial.recognition_osd.fiducials_total}`}
								{trial.recognition_osd.rotated_180 ? ' · 已 180° 纠偏' : ''}
								{typeof trial.recognition_osd.skew_deg === 'number' && Math.abs(trial.recognition_osd.skew_deg) >= 0.2 ? ` · 偏斜 ${trial.recognition_osd.skew_deg}°` : ''}
								{trial.recognition_osd.code_bar && (trial.recognition_osd.code_bar.crc_ok ? ' · 页面核验通过' : ' · 页面核验未通过')}
							</div>
						)}
						{!anonymous && page === 1 && <div>考号 {trial.candidate || '未识读'}{!statistics && trial.absent ? ' · 缺考' : ''}</div>}
						<Space wrap size={[4, 4]} style={{marginTop: 4}}>
							{Object.entries(trial.selections).map(([id, choices]) => {
								const q = value.questions.find(item => item.id === id);
								const color = choices.length === 0 ? 'orange' : (q?.type === 'single' && choices.length > 1 ? 'red' : undefined);
								return <Tag key={id} color={color}>第 {q?.number} 题 {choices.join('') || '空白'}</Tag>;
							})}
						</Space>
					</div>}
					action={<Space direction='vertical' size={6}>
						{!readOnly && !(statistics && profile.mode === 'blank') && <Button type='primary' size='small' disabled={blocked} onClick={() => void run(() => adoptCorrectedImage(trial.image, '已引用自动校正图作为当前底图，可导出给 AI 或继续微调'))}>引用此校正图</Button>}
						<Button size='small' onClick={() => setTrial(undefined)}>返回预览</Button>
					</Space>} />}
				{showCanvas
					? <div className='compatible-canvas-viewport'><div className='compatible-canvas' style={{aspectRatio: `${width}/${height}`, width: `${zoom}%`, maxWidth: zoom > 100 ? 'none' : 920}}>
						{image && <img ref={imgRef} src={image} alt={correcting ? '待校正原图' : '当前纸面'} draggable={false}
							onLoad={event => {
								if (correcting && !sample) {
									setRawSize([event.currentTarget.naturalWidth, event.currentTarget.naturalHeight]);
								}
							}} />}
						<svg role='img' aria-label='题卡标定区域' viewBox={`0 0 ${width} ${height}`}
							className={(correcting || picking5ptIndex !== null) ? 'compatible-draw' : canEditOnCanvas ? 'compatible-edit' : ''}
							onPointerDown={event => {
								if (blocked || trial) {
									return;
								}

								if (sample) {
									if (manualCalibration) {
										markCalibrationCorner(point(event));
									}

									return;
								}

								if (correcting) {
									if (corners.length < 4) {
										setCorners([...corners, point(event)]);
									}

									return;
								}

								if (canEditOnCanvas) {
									if (picking5ptIndex !== null && fiducialMode === 'simple_5pt') {
										const [px, py] = point(event);
										const targetId = markerOrder[picking5ptIndex];
										const updated = activeMarkers.map(m => m.id === targetId
											? {
												...m,
												x_mm: round2(Math.max(0.5, Math.min(width - 0.5, px))),
												y_mm: round2(Math.max(0.5, Math.min(height - 0.5, py))),
											}
											: m);
										setPositioningMarkers(updated);
										setPicking5ptIndex(picking5ptIndex >= 4 ? null : picking5ptIndex + 1);
										return;
									}

									setActiveMark(undefined);
								}
							}}
							onPointerMove={event => {
								if (!editDrag) {
									return;
								}

								const cur = point(event);
								const dx = cur[0] - editDrag.origin[0],
									dy = cur[1] - editDrag.origin[1];
								const minSize = editDrag.mark.kind === 'anchor' ? 3 : 1.2;
								setEditDrag({...editDrag, currentBox: applyDragDelta(editDrag.initialBox, editDrag.action, dx, dy, width, height, minSize)});
							}}
							onPointerCancel={() => setEditDrag(undefined)}
							onPointerUp={() => {
								if (!editDrag) {
									return;
								}

								const {mark, initialBox, currentBox} = editDrag;
								setEditDrag(undefined);
								if (initialBox.x !== currentBox.x || initialBox.y !== currentBox.y || initialBox.width !== currentBox.width || initialBox.height !== currentBox.height) {
									commitMarkBox(mark, currentBox, true);
								}
							}}>
							{correcting
								? <>
									{displayedCorners.length > 1 && <polyline points={(displayedCorners.length === 4 ? [...displayedCorners, displayedCorners[0]] : displayedCorners).map(([cx, cy]) => `${cx},${cy}`).join(' ')} className='compatible-corners-poly' />}
									{displayedCorners.map(([cx, cy], index) => <g key={index}><circle cx={cx} cy={cy} r={Math.max(width, height) / 120}
										style={sample?.editPoint === index ? {fill: '#e35d03'} : undefined} />
									<text x={cx + (Math.max(width, height) / 100)} y={cy} fontSize={Math.max(width, height) / 45}>{index + 1}</text></g>)}
								</>
								: <>
									{marks.map(({key, box, kind, label, mark}) => <g key={key}>
										<rect {...box}
											className={`compatible-mark-${kind}${canEditOnCanvas && mark ? ' compatible-mark-interactive' : ''}`}
											onPointerDown={canEditOnCanvas && mark ? event => startEditDrag(event, mark, 'move') : undefined}
										/>
										{label && <text x={box.x + 0.45} y={box.y + Math.min(box.height - 0.3, 2.8)} className={`compatible-label compatible-label-${kind}`}>{label}</text>}
									</g>)}
									{canEditOnCanvas && activeMark && activeBox && handles.map(h => {
										const size = 2.1;
										return <rect key={h.id} x={h.cx(activeBox) - (size / 2)} y={h.cy(activeBox) - (size / 2)} width={size} height={size}
											className='compatible-handle' style={{cursor: h.cursor}}
											onPointerDown={event => startEditDrag(event, activeMark, h.id)} />;
									})}
								</>}
						</svg>
					</div></div>
					: <Empty description={readOnly ? '已保存题区与扫描定位配置' : '请先在左侧步骤 1 导入该面的空白原稿或扫描样张'} />}
			</Card>
		</div>
		<Modal title='外部 AI 提示词' open={!!pendingPrompt} width={680}
			footer={null} onCancel={() => setPendingPrompt('')}>
			<Typography.Paragraph>请全选并复制到外部 AI。</Typography.Paragraph>
			<Input.TextArea rows={10} readOnly value={pendingPrompt} />
		</Modal>
		<Modal
			title={promptPreviewOpen === 'corners' ? 'AI 四角校准提示词' : 'AI 题区识别提示词'}
			open={!!promptPreviewOpen}
			width={680}
			onCancel={() => setPromptPreviewOpen(undefined)}
			footer={<Space>
				<Button onClick={() => setPromptPreviewOpen(undefined)}>关闭</Button>
				<Button type='primary' icon={<CopyOutlined />} onClick={() => void copyTextToClipboard(
					promptPreviewOpen === 'corners' ? cornerPrompt : aiPromptText, '已复制提示词', promptPreviewOpen,
				)}>复制全部提示词</Button>
			</Space>}
		>
			<Input.TextArea rows={promptPreviewOpen === 'corners' ? 12 : 18} readOnly
				value={promptPreviewOpen === 'corners' ? cornerPrompt : aiPromptText} style={{fontFamily: 'monospace'}} />
		</Modal>
	</div>;
}
