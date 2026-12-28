import {ReviewProgressBar} from './ReviewProgressBar';
import {bjtDateTime} from './beijingTime';
import {examPath} from './examNavigation';
import {questionLabel} from './mergeQuestions';
import {ReviewImage} from './ReviewImage';
import {
	clearCachedPrefetchSheet,
	getCachedPrefetchSheet,
	loadPrefetchSheet,
	loadReviewSheet,
	type ReviewSheet,
} from './reviewImages';
import {
	ArrowLeftOutlined,
	ArrowRightOutlined,
	BarChartOutlined,
	CommentOutlined,
	DownOutlined,
	ExclamationCircleFilled,
	EyeOutlined,
	FlagOutlined,
	HistoryOutlined,
	LoadingOutlined,
	ReloadOutlined,
	SettingOutlined,
	SlidersOutlined,
	UpOutlined,
	ZoomInOutlined,
	ZoomOutOutlined,
} from '@ant-design/icons';
import {Button} from './Button';
import {useAction} from './useAction';
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
	type CSSProperties,
} from 'react';
import {
	Alert,
	App,
	Badge,
	Checkbox,
	Drawer,
	Empty,
	Input,
	InputNumber,
	Modal,
	Progress,
	Select,
	Space,
	Spin,
	Switch,
	Tag,
	Typography,
} from 'antd';
import {Table} from './DataTable';
import {
	focusScoreInput,
	isExceptionScoreInput,
	previousReview,
	scoreInputError,
	scorePresets,
	validateSplitScores,
	type SplitItem,
} from './reviewInteraction';
import {reviewExceptionOptions} from './reviewExceptionCategories';
import {useReviewWorkspace} from './ReviewWorkspace';
import {
	cacheReview,
	enqueueReview,
	forgetReview,
	getReview,
	hasUnsentReview,
	listReviews,
	ReviewStateError,
	saveReviewDraft,
	settleReviewWrites,
	type ReviewRecord,
} from './reviewStore';
import {useUnsavedChanges} from './useNavigation';
import {
	ApiError,
	request,
	send,
	useResource,
	watchChanges,
	type Row,
	type Template,
} from './api';
import {ErrorNotice} from './EntityTable';
import {WorkspaceNotificationButton} from './WorkspaceNotifications';
import {MarkingExceptionReport} from './MarkingExceptionReport';
import {FullSheetViewer} from './FullSheetViewer';
import {questionSection} from './subjectSections';
import {useReviewLease, useReviewPoolArrival} from './useReviewLease';
import {subscribeReviewProgress, type LiveReviewProgress} from './RealtimeStatus';
import {ServerLoadIndicator} from './ServerLoadIndicator';
import {ReviewChatPanel} from './ReviewChatPanel';
import {
	DEFAULT_REVIEW_CHAT_SETTING,
	normalizeReviewChatSetting,
	type ReviewChatSetting,
	type SharedCursorState,
} from './reviewChatTransport';

const MARKING_ZOOM_KEY = 'omp-marking-zoom';
const MARKING_STEP_KEY = 'omp-marking-step';
const MARKING_TURBO_KEY = 'omp-turbo-marking';
const MARKING_PRESET_VIEW_KEY = 'omp-marking-preset-view';
const MARKING_ENHANCE_KEY = 'omp-marking-enhance';
const MARKING_CHAT_ENABLED_KEY = 'omp-review-chat-enabled';
const TURBO_DELAY_MS = 500;
const COMPACT_PRESET_THRESHOLD = 15;
const COMPACT_PRESET_VISIBLE = 10;

type PresetPanelMode = 'auto' | 'expanded' | 'collapsed';

type ScoreStripCard = {
	taskId: string;
	seq: number;
	score: number | null;
	subScores?: Record<string, number>;
	reported?: boolean;
	elapsedSec?: number;
	scoredAt: number;
	syncStatus: 'syncing' | 'synced' | 'failed' | 'conflict';
	freshKey: number;
	fromHistory?: boolean;
};

type PrefetchEntry = {
	from: string;
	work: Promise<ReviewRecord | null>;
	resolved?: ReviewRecord | null;
	consumed?: boolean;
};

type PreparedFreePrefetch = {
	meta: Row;
	sheet: ReviewSheet;
};

type FreePrefetchEntry = {
	from: string;
	templateId: string;
	questionId: string;
	work: Promise<PreparedFreePrefetch | null>;
	resolved?: PreparedFreePrefetch | null;
	consumed?: boolean;
};

type FlyingScore = {
	key: number;
	text: string;
	startX: number;
	startY: number;
	dx: number;
	dy: number;
	midX: number;
	midY: number;
};

function readSavedMarkingZoom(): number {
	try {
		const v = Number(localStorage.getItem(MARKING_ZOOM_KEY));
		if (Number.isFinite(v) && v >= 0.5 && v <= 4) {
			return v;
		}
	} catch {}

	return 1;
}

function readSavedMarkingStep(): number {
	try {
		const v = Number(localStorage.getItem(MARKING_STEP_KEY));
		if (Number.isFinite(v) && v >= 0.01 && v <= 50) {
			return v;
		}
	} catch {}

	return 0.5;
}

function readSavedTurboMode(): boolean {
	try {
		const turbo = localStorage.getItem(MARKING_TURBO_KEY);
		if (turbo === 'true' || turbo === 'false') {
			return turbo === 'true';
		}

		return localStorage.getItem('omp-quick-marking') === 'true';
	} catch {
		return false;
	}
}

function readSavedPresetView(): PresetPanelMode {
	try {
		const saved = localStorage.getItem(MARKING_PRESET_VIEW_KEY);
		if (saved === 'expanded' || saved === 'collapsed' || saved === 'auto') {
			return saved;
		}
	} catch {}

	return 'auto';
}

function readSavedInkEnhance(): boolean {
	try {
		return localStorage.getItem(MARKING_ENHANCE_KEY) === 'true';
	} catch {
		return false;
	}
}

function readSavedChatEnabled(): boolean {
	try {
		return localStorage.getItem(MARKING_CHAT_ENABLED_KEY) !== 'false';
	} catch {
		return true;
	}
}

async function prewarmSheetImages(sheet?: ReviewSheet) {
	if (!sheet?.pages?.length || typeof createImageBitmap !== 'function') {
		return;
	}

	await Promise.allSettled(sheet.pages.map(async page => {
		const bitmap = await createImageBitmap(page.blob);
		bitmap.close();
	}));
}

function formatSubSummary(subScores?: Record<string, number>, splitItems?: SplitItem[]): string {
	if (!subScores) {
		return '';
	}

	const entries = splitItems?.length
		? splitItems.map(it => subScores[it.id]).filter(v => typeof v === 'number')
		: Object.values(subScores).filter(v => typeof v === 'number');
	return entries.length ? entries.join('+') : '';
}

export function Marking({admin, groupId, initialProjectId, initialTemplateId, initialQuestionId, onExit}: {admin: boolean; groupId?: string; initialProjectId?: string; initialTemplateId?: string; initialQuestionId?: string; onExit?: (projectId?: string) => void}) {
	const workspace = useReviewWorkspace();
	const action = useAction(),
		busy = action.busy;
	const templateResource = useResource<Template[]>('/templates', [], {live: true}),
		templates = {...templateResource, data: [...new Map([...workspace.records.map(r => ({...r.template, questions: [r.question]} as Template)), ...templateResource.data].map(t => [t.id, t])).values()].filter(t => !groupId || t.group_id === groupId)},
		groups = useResource<Row[]>('/groups', [], {live: true}),
		subjects = useResource<Row[]>('/subjects', []),
		projects = useResource<Row[]>('/projects', []),
		assignments = useResource<Row[]>('/assignments', [], {live: true});
	const [templateId, setTemplateId] = useState(initialTemplateId || ''),
		[questionId, setQuestionId] = useState(initialQuestionId || ''),
		[task, setTask] = useState<Row | null>(null),
		[history, setHistory] = useState<Row[]>([]);
	const currentTaskIdRef = useRef<string | null>(null);
	currentTaskIdRef.current = task?.id ?? null;
	const [scoreText, setScoreText] = useState(''),
		[scoreError, setScoreError] = useState('');
	const [subScoresText, setSubScoresText] = useState<Record<string, string>>({});
	const [turboMode, setTurboModeState] = useState<boolean>(readSavedTurboMode);
	const [presetViewMode, setPresetViewModeState] = useState<PresetPanelMode>(readSavedPresetView);
	const [presetControlsOpen, setPresetControlsOpen] = useState(false);
	const [turboCountdownKey, setTurboCountdownKey] = useState(0);
	const [turboCountdownActive, setTurboCountdownActive] = useState(false);
	const quickTimerRef = useRef<number | null>(null);

	function clearQuickTimer() {
		if (quickTimerRef.current !== null) {
			window.clearTimeout(quickTimerRef.current);
			quickTimerRef.current = null;
		}

		setTurboCountdownActive(false);
	}

	function setTurboMode(nextVal: boolean) {
		setTurboModeState(nextVal);
		try {
			localStorage.setItem(MARKING_TURBO_KEY, String(nextVal));
		} catch {}

		if (nextVal) {
			setAutomatic(true);
		}
	}

	function setPresetViewMode(nextMode: PresetPanelMode) {
		setPresetViewModeState(nextMode);
		try {
			localStorage.setItem(MARKING_PRESET_VIEW_KEY, nextMode);
		} catch {}
	}

	const [activeSplitId, setActiveSplitId] = useState<string>('');
	const splitItems: SplitItem[] = task?.scoring_mode === 'split' && Array.isArray(task?.split_items) && task.split_items.length >= 1 ? task.split_items : [];
	const isSplit = splitItems.length >= 1;
	const splitValidation = isSplit ? validateSplitScores(splitItems, subScoresText) : null;
	const value = isSplit ? (splitValidation?.total ?? null) : (scoreText.trim() !== '' && Number.isFinite(Number(scoreText)) ? Number(scoreText) : null);
	const [step, setStepState] = useState<number>(readSavedMarkingStep);
	const [rangeMin, setRangeMin] = useState<number | null>(null);
	const [rangeMax, setRangeMax] = useState<number | null>(null);
	const [error, setError] = useState(''),
		[skipWarn, setSkipWarn] = useState(false),
		[automatic, setAutomatic] = useState(true),
		[osd, setOsd] = useState<{key: number; text: string} | null>(null);
	const osdSeqRef = useRef(0);
	const [flyingScores, setFlyingScores] = useState<FlyingScore[]>([]);
	const flySeqRef = useRef(0);
	const [zoom, setZoomState] = useState<number>(readSavedMarkingZoom),
		[inkEnhance, setInkEnhanceState] = useState<boolean>(readSavedInkEnhance);
	const zoomRef = useRef(zoom);
	zoomRef.current = zoom;

	function setInkEnhance(nextVal: boolean) {
		setInkEnhanceState(nextVal);
		try {
			localStorage.setItem(MARKING_ENHANCE_KEY, String(nextVal));
		} catch {}
	}

	function setStep(next: number) {
		const clamped = Math.min(50, Math.max(0.01, Number(next) || 0.5));
		setStepState(clamped);
		try {
			localStorage.setItem(MARKING_STEP_KEY, String(clamped));
		} catch {}
	}

	function updateZoom(nextOrUpdater: number | ((prev: number) => number)) {
		setZoomState(prev => {
			const raw = typeof nextOrUpdater === 'function' ? nextOrUpdater(prev) : nextOrUpdater;
			const clamped = Math.min(4, Math.max(0.5, Number(raw.toFixed(2))));
			zoomRef.current = clamped;
			try {
				localStorage.setItem(MARKING_ZOOM_KEY, String(clamped));
			} catch {}

			return clamped;
		});
	}

	const started = useRef(Date.now()),
		[count, setCount] = useState(0),
		{message, modal} = App.useApp();
	const historyVersion = useRef(0),
		historyContext = useRef('');
	historyContext.current = `${templateId}:${questionId}`;
	const progress = useResource<Row>(templateId && questionId ? `/review-progress?template_id=${templateId}&question_id=${questionId}` : null, {} as Row);
	const [liveProgress, setLiveProgress] = useState<LiveReviewProgress | null>(null);

	// Bottom score strip & in-memory fast cache for zero-wait switching
	const [scoreCards, setScoreCards] = useState<ScoreStripCard[]>([]);
	const [freshSlideTaskId, setFreshSlideTaskId] = useState('');
	const [highlightedCardId, setHighlightedCardId] = useState('');
	const [stripLeftFade, setStripLeftFade] = useState(false);
	const freshSeqRef = useRef(0);
	const cardSeqRef = useRef(0);
	const stripScrollRef = useRef<HTMLDivElement>(null);
	const sessionRecordsRef = useRef<Map<string, ReviewRecord>>(new Map());
	const [stashedDraft, setStashedDraft] = useState<ReviewRecord | null>(null);
	const stashedDraftRef = useRef<ReviewRecord | null>(null);
	stashedDraftRef.current = stashedDraft;

	const syncStripLeftFade = useCallback(() => {
		const el = stripScrollRef.current;
		if (!el) {
			setStripLeftFade(false);
			return;
		}

		setStripLeftFade(el.scrollLeft > 4);
	}, []);

	// Tasks currently being asynchronously committed in background so lease release never drops them
	const inFlightTaskIdsRef = useRef<Set<string>>(new Set());
	const inFlightCommitsRef = useRef<Map<string, Promise<void>>>(new Map());
	const getKeepTaskIds = useCallback(() => [...inFlightTaskIdsRef.current], []);

	useEffect(() => {
		if (groupId && !templateId) {
			const published = templates.data.find(t => t.id === groups.data.find(g => g.id === groupId)?.template_id);
			if (published) {
				setTemplateId(published.id);
			}
		}
	}, [groupId, templateId, templateResource.data, groups.data]);

	const [reportedRecord, setReportedRecord] = useState<ReviewRecord | null>(null);
	const [activeRecord, setActiveRecord] = useState<ReviewRecord | null>(null);
	const reported = task?.status === 'reported';
	const storeRecord = workspace.records.find(r => r.task.id === task?.id);
	const record = storeRecord || (activeRecord?.task.id === task?.id ? activeRecord : null) || (reported ? reportedRecord : null);
	const template = templates.data.find(t => t.id === templateId),
		question = record?.question || template?.questions.find(q => q.id === questionId);
	const effectivePoints = typeof task?.pool_points === 'number' ? task.pool_points : (question?.points ?? 0);
	const effectiveStep = typeof task?.pool_step === 'number' ? task.pool_step : (question?.step ?? 0.5);
	const effectiveLabel = task?.pool_label || (question ? questionLabel(question) : '');
	const activeSection = question ? questionSection(template, question) : null;
	const effectiveReviewMode = task?.review_mode || question?.review_mode || 'single';
	const group = groups.data.find(g => g.id === template?.group_id),
		subject = subjects.data.find(s => s.id === group?.subject_id),
		project = projects.data.find(p => p.id === subject?.project_id);
	const published = group?.frozen !== undefined ? Boolean(group.frozen) : Boolean((progress.data as Row | undefined)?.published);
	const reopened = !published && Boolean(((group as Row | undefined)?.reopened_at && (group as Row | undefined)?.published_at) || (progress.data as Row | undefined)?.reopened);
	const lease = useReviewLease(workspace.user.id, templateId, questionId, workspace.records, getKeepTaskIds);

	// Subscribe to real-time progress for the current template + question
	useEffect(() => {
		setLiveProgress(null);
		if (!templateId || !questionId || workspace.offline) {
			return;
		}

		return subscribeReviewProgress(
			templateId,
			questionId,
			lease.sessionId,
			data => {
				setLiveProgress(prev => {
					if (prev?.ts && data.ts && data.ts < prev.ts) {
						return prev;
					}

					return data;
				});
			},
		);
	}, [templateId, questionId, workspace.offline, lease.sessionId]);

	const [saveState, setSaveState] = useState(''),
		saveVersion = useRef(0),
		restored = useRef(false),
		submitted = useRef<string | null>(null);
	const displayedDraft = useRef<ReviewRecord | null>(null);
	const ahead = useRef<PrefetchEntry | null>(null);
	const freeAhead = useRef<FreePrefetchEntry | null>(null);

	function clearFreePrefetch() {
		const entry = freeAhead.current;
		freeAhead.current = null;
		if (entry) {
			clearCachedPrefetchSheet(entry.templateId, entry.questionId);
		} else if (templateId && questionId) {
			clearCachedPrefetchSheet(templateId, questionId);
		}
	}

	async function releasePrefetchedLock() {
		clearFreePrefetch();
		const entry = ahead.current;
		ahead.current = null;
		if (!entry) {
			return;
		}

		const prefetched = entry.resolved ?? await entry.work.catch(() => null);
		if (prefetched && prefetched.task.status === 'claimed' && prefetched.task.id !== currentTaskIdRef.current && !inFlightTaskIdsRef.current.has(prefetched.task.id)) {
			await lease.releaseTasks([prefetched.task.id]).catch(() => {});
		}
	}

	async function leave() {
		try {
			clearQuickTimer();
			await releasePrefetchedLock();
			await lease.release();
			onExit?.(subject?.project_id || record?.template.project_id || initialProjectId);
		} catch (failure) {
			setError((failure as Error).message);
		}
	}

	const structuralLocked = workspace.updateLocked || !!workspace.storageError;
	const blockingPending = Boolean(
		action.pending
		&& action.pending !== 'claim'
		&& action.pending !== 'score',
	);
	const locked = blockingPending || structuralLocked;
	const editable = record?.status === 'draft' && !structuralLocked && !blockingPending && !published && !reported;
	const reportable = !!record && !locked && !published && !reported && ['draft', 'confirmed'].includes(record.status);
	const pageRef = useRef<HTMLDivElement>(null),
		scoreRef = useRef<HTMLDivElement>(null),
		viewportRef = useRef<HTMLDivElement>(null);
	const [historyOpen, setHistoryOpen] = useState(false),
		[settingsOpen, setSettingsOpen] = useState(false),
		[progressOpen, setProgressOpen] = useState(false),
		[fullSheetOpen, setFullSheetOpen] = useState(false);
	const [chatOpen, setChatOpen] = useState(false);
	const [localChatEnabled, setLocalChatEnabledState] = useState<boolean>(readSavedChatEnabled);
	const [chatBadge, setChatBadge] = useState({
		unread: 0, onlineCount: 0, sharing: false, voiceActive: false,
	});
	const [chatSharing, setChatSharing] = useState(false);
	const sharedCursorRef = useRef<SharedCursorState>({
		rx: 0.5, ry: 0.5, visible: false, down: false,
	});
	const globalChatSetting = useResource<ReviewChatSetting>('/public/review-chat-setting', DEFAULT_REVIEW_CHAT_SETTING, {live: false});
	useEffect(() => watchChanges(roots => {
		if (!roots || roots.includes('review-chat-setting')) {
			void globalChatSetting.reload();
		}
	}), [globalChatSetting.reload]);
	function setLocalChatEnabled(nextVal: boolean) {
		setLocalChatEnabledState(nextVal);
		try {
			localStorage.setItem(MARKING_CHAT_ENABLED_KEY, String(nextVal));
		} catch {}

		if (!nextVal) {
			setChatOpen(false);
		}
	}

	const [regradeTaskId, setRegradeTaskId] = useState('');
	const [regradeReason, setRegradeReason] = useState('');
	const [regradeError, setRegradeError] = useState('');
	const startingRegrade = action.pending === 'regrade';
	const [reportTaskId, setReportTaskId] = useState('');
	const [reportQuickTrigger, setReportQuickTrigger] = useState(false);
	const overlayOpen = historyOpen || settingsOpen || progressOpen || fullSheetOpen || !!reportTaskId;

	function refocusScore() {
		requestAnimationFrame(() => {
			if (!overlayOpen && !reported) {
				focusScoreInput(scoreRef.current);
			}
		});
	}

	useLayoutEffect(() => {
		const page = pageRef.current;
		if (!page) {
			return;
		}

		const resize = () => page.style.setProperty('--marking-height', `${Math.max(240, (window.visualViewport?.height ?? window.innerHeight) - page.getBoundingClientRect().top - 12)}px`);
		resize();
		window.addEventListener('resize', resize);
		window.visualViewport?.addEventListener('resize', resize);
		const observer = new ResizeObserver(resize);
		if (page.parentElement) {
			observer.observe(page.parentElement);
		}

		return () => {
			window.removeEventListener('resize', resize);
			window.visualViewport?.removeEventListener('resize', resize);
			observer.disconnect();
		};
	}, []);

	useEffect(() => {
		const el = viewportRef.current;
		if (!el) {
			return;
		}

		const onWheel = (event: WheelEvent) => {
			if (event.deltaY === 0) {
				return;
			}

			event.preventDefault();
			const oldZoom = zoomRef.current;
			const stepDelta = event.deltaY < 0 ? 0.15 : -0.15;
			const nextZoom = Math.min(4, Math.max(0.5, Number((oldZoom + stepDelta).toFixed(2))));
			if (nextZoom === oldZoom) {
				return;
			}

			const rect = el.getBoundingClientRect();
			const mx = event.clientX - (rect.left + (rect.width / 2));
			const my = event.clientY - (rect.top + (rect.height / 2));
			const ratio = nextZoom / oldZoom;
			const curPan = panRef.current;
			const nextPan = {
				x: Number((mx - (ratio * (mx - curPan.x))).toFixed(1)),
				y: Number((my - (ratio * (my - curPan.y))).toFixed(1)),
			};
			panRef.current = nextPan;
			setPan(nextPan);
			updateZoom(nextZoom);
		};

		el.addEventListener('wheel', onWheel, {passive: false});
		return () => el.removeEventListener('wheel', onWheel);
	}, [task?.id]);

	useEffect(() => {
		if (!editable || overlayOpen) {
			return;
		}

		const frame = requestAnimationFrame(() => focusScoreInput(scoreRef.current));
		return () => cancelAnimationFrame(frame);
	}, [task?.id, editable, overlayOpen]);

	useUnsavedChanges(!reported && (saveState === '正在保存本地草稿' || saveState === '本地保存失败' || (record?.status === 'draft' && scoreText !== String(record.task.score ?? ''))));

	// Sync card statuses with workspace records (syncing -> synced / failed / conflict)
	useEffect(() => {
		const byTask = new Map(workspace.records.map(r => [r.task.id, r]));
		setScoreCards(prev => {
			let changed = false;
			const next = prev.map(card => {
				const rec = byTask.get(card.taskId);
				if (!rec) {
					if (card.syncStatus === 'syncing' && !inFlightTaskIdsRef.current.has(card.taskId)) {
						changed = true;
						return {...card, syncStatus: 'synced' as const};
					}

					return card;
				}

				if (rec.status === 'confirmed') {
					const latestScore = typeof rec.task.score === 'number' ? rec.task.score : card.score;
					if (card.syncStatus !== 'synced' || card.score !== latestScore) {
						changed = true;
						sessionRecordsRef.current.set(card.taskId, rec);
						return {...card, score: latestScore, syncStatus: 'synced' as const};
					}
				} else if (rec.status === 'failed' && card.syncStatus !== 'failed') {
					changed = true;
					return {...card, syncStatus: 'failed' as const};
				} else if (rec.status === 'conflict' && card.syncStatus !== 'conflict') {
					changed = true;
					return {...card, syncStatus: 'conflict' as const};
				} else if (rec.status === 'queued' && card.syncStatus !== 'syncing') {
					changed = true;
					return {...card, syncStatus: 'syncing' as const};
				}

				return card;
			});
			return changed ? next : prev;
		});
	}, [workspace.records]);

	// Clear slide-in animation class after motion finishes while keeping highlight persistent
	useEffect(() => {
		if (!freshSlideTaskId) {
			return;
		}

		const timer = window.setTimeout(() => setFreshSlideTaskId(''), 360);
		return () => window.clearTimeout(timer);
	}, [freshSlideTaskId]);

	useEffect(() => {
		if (!osd) {
			return;
		}

		const timer = window.setTimeout(() => setOsd(null), 800);
		return () => window.clearTimeout(timer);
	}, [osd]);

	useEffect(() => {
		const el = stripScrollRef.current;
		if (!el) {
			return;
		}

		syncStripLeftFade();
		const observer = new ResizeObserver(syncStripLeftFade);
		observer.observe(el);
		return () => observer.disconnect();
	}, [scoreCards.length, stashedDraft?.task.id, syncStripLeftFade]);

	function launchScoreFly(label: string) {
		if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
			return;
		}

		const sourceEl = scoreRef.current?.querySelector('input') || scoreRef.current;
		const targetEl = stripScrollRef.current;
		if (!sourceEl || !targetEl) {
			return;
		}

		const srcRect = sourceEl.getBoundingClientRect();
		const dstRect = targetEl.getBoundingClientRect();
		if (srcRect.width <= 0 || dstRect.width <= 0) {
			return;
		}

		const startX = srcRect.left + (srcRect.width / 2);
		const startY = srcRect.top + (srcRect.height / 2);
		const endX = Math.max(dstRect.left + 44, dstRect.right - 46);
		const endY = dstRect.top + (dstRect.height / 2);
		const dx = endX - startX;
		const dy = endY - startY;
		const key = ++flySeqRef.current;
		const item: FlyingScore = {
			key,
			text: label,
			startX,
			startY,
			dx,
			dy,
			midX: (dx * 0.42) - 18,
			midY: (dy * 0.34) - 20,
		};
		setFlyingScores(prev => [...prev.slice(-4), item]);
		window.setTimeout(() => {
			setFlyingScores(prev => prev.filter(entry => entry.key !== key));
		}, 380);
	}

	function pushScoreCard(entry: {
		taskId: string;
		score: number | null;
		subScores?: Record<string, number>;
		reported?: boolean;
		elapsedSec?: number;
		syncStatus: 'syncing' | 'synced' | 'failed' | 'conflict';
	}) {
		const freshKey = ++freshSeqRef.current;
		setFreshSlideTaskId(entry.taskId);
		setHighlightedCardId(entry.taskId);
		setScoreCards(prev => {
			const existing = prev.find(c => c.taskId === entry.taskId);
			const seq = existing ? existing.seq : ++cardSeqRef.current;
			const nextCard: ScoreStripCard = {
				taskId: entry.taskId,
				seq,
				score: entry.score,
				subScores: entry.subScores,
				reported: entry.reported,
				elapsedSec: entry.elapsedSec ?? existing?.elapsedSec,
				scoredAt: Date.now(),
				syncStatus: entry.syncStatus,
				freshKey,
			};
			const rest = prev.filter(c => c.taskId !== entry.taskId);
			return [...rest, nextCard].slice(-40);
		});
		requestAnimationFrame(() => {
			const el = stripScrollRef.current;
			if (el) {
				el.scrollTo({left: el.scrollWidth, behavior: 'smooth'});
				requestAnimationFrame(syncStripLeftFade);
			}
		});
	}

	function showRecord(row: ReviewRecord) {
		clearQuickTimer();
		sessionRecordsRef.current.set(row.task.id, row);
		setActiveRecord(row);
		displayedDraft.current = row.status === 'draft' ? row : null;
		++saveVersion.current;
		submitted.current = null;
		started.current = Date.now();
		setTemplateId(row.template.id);
		setQuestionId(row.question.id);
		setTask(row.task);
		setReportedRecord(null);
		if (stashedDraftRef.current?.task.id === row.task.id) {
			setStashedDraft(null);
		}

		const items: SplitItem[] = row.task.scoring_mode === 'split' && Array.isArray(row.task.split_items) ? row.task.split_items : [];
		if (items.length >= 1) {
			const nextSub: Record<string, string> = {};
			const serverSub = row.task.sub_scores && typeof row.task.sub_scores === 'object' ? row.task.sub_scores : {};
			for (const it of items) {
				nextSub[it.id] = row.draftSubScores?.[it.id] ?? (serverSub[it.id] != null ? String(serverSub[it.id]) : '');
			}

			setSubScoresText(nextSub);
			setActiveSplitId(items[0].id);
			const v = validateSplitScores(items, nextSub);
			setScoreText(v.total !== null ? String(v.total) : '');
			setScoreError(Object.values(nextSub).some(s => s.trim() !== '') ? v.summaryError : '');
		} else {
			setSubScoresText({});
			setActiveSplitId('');
			const text = row.draftText ?? String(row.draft ?? '');
			const pts = typeof row.task.pool_points === 'number' ? row.task.pool_points : row.question.points;
			const st = typeof row.task.pool_step === 'number' ? row.task.pool_step : row.question.step;
			setScoreText(text);
			setScoreError(text ? scoreInputError(text, pts, st) : '');
		}

		setSaveState('本地草稿已保存');
		setSkipWarn(false);
		setPan({x: 0, y: 0});
	}

	function clearTask() {
		clearQuickTimer();
		++saveVersion.current;
		displayedDraft.current = null;
		setActiveRecord(null);
		setTask(null);
		setReportedRecord(null);
		setScoreText('');
		setSubScoresText({});
		setActiveSplitId('');
		setScoreError('');
		setSkipWarn(false);
		setSaveState('');
	}

	function showReported(id: string) {
		if (task?.id !== id || !record) {
			return;
		}

		clearQuickTimer();
		++saveVersion.current;
		setReportedRecord(record);
		setTask({...task, status: 'reported'});
		setScoreText('-1');
		setScoreError('');
		setSkipWarn(false);
		setSaveState('');
		const draft = displayedDraft.current;
		if (draft?.task.id === id) {
			void forgetReview(draft).catch(e => setError((e as Error).message));
		}

		pushScoreCard({
			taskId: id,
			score: null,
			reported: true,
			syncStatus: 'synced',
		});
		if (!turboMode) {
			setOsd({key: ++osdSeqRef.current, text: '已上报异常卷'});
		}

		void progress.reload();
		if ((automatic || turboMode) && !workspace.offline && !published) {
			void advance(id);
		}
	}

	useEffect(() => {
		if (initialTemplateId || !workspace.ready || restored.current) {
			return;
		}

		restored.current = true;
		const drafts = workspace.records.filter(r => r.status === 'draft' && (!groupId || r.template.group_id === groupId));
		const row = drafts.find(hasUnsentReview) || drafts.at(-1);
		if (row) {
			showRecord(row);
		}
	}, [workspace.ready, workspace.records, groupId]);

	const [pan, setPan] = useState({x: 0, y: 0}),
		drag = useRef<{x: number; y: number; px: number; py: number} | null>(null);
	const panRef = useRef(pan);
	panRef.current = pan;

	// Reset per-question state when switching question/template; keep zoom intact
	useEffect(() => {
		historyVersion.current++;
		setHistory([]);
		setScoreCards([]);
		setHighlightedCardId('');
		setFreshSlideTaskId('');
		setStashedDraft(null);
		sessionRecordsRef.current.clear();
		cardSeqRef.current = 0;
		setError('');
		void releasePrefetchedLock();
		if (templateId && questionId && !workspace.offline) {
			void request<Row[]>(`/tasks/history?template_id=${templateId}&question_id=${questionId}`).then(rows => {
				if (`${templateId}:${questionId}` !== historyContext.current) {
					return;
				}

				const reversed = [...rows].reverse();
				setHistory(reversed);
				const totalHist = rows.length;
				const recent = rows.slice(-18);
				if (recent.length > 0) {
					setScoreCards(prev => {
						if (prev.length > 0) {
							return prev;
						}

						cardSeqRef.current = totalHist;
						const startSeq = totalHist - recent.length + 1;
						setHighlightedCardId(current => current || recent.at(-1)!.id);
						return recent.map((item, idx) => ({
							taskId: item.id,
							seq: startSeq + idx,
							score: typeof item.score === 'number' ? item.score : null,
							subScores: item.sub_scores && typeof item.sub_scores === 'object' ? item.sub_scores : undefined,
							scoredAt: (item.created_at || 0) * 1000,
							syncStatus: 'synced' as const,
							freshKey: 0,
							fromHistory: true,
						}));
					});
					requestAnimationFrame(() => {
						const el = stripScrollRef.current;
						if (el) {
							el.scrollLeft = el.scrollWidth;
							syncStripLeftFade();
						}
					});
				}
			}).catch(() => {});
		}
	}, [templateId, questionId]);

	async function cacheTask(row: Row, prefetchedSheet?: ReviewSheet) {
		if (!template) {
			throw new Error('题卡配置不可用');
		}

		const selected = template.questions.find(q => q.id === row.question_id);
		if (!selected) {
			throw new Error('题目配置不可用');
		}

		const cachedSheet = prefetchedSheet
			?? (row.submission_id ? getCachedPrefetchSheet(template.id, row.question_id, row.submission_id) : null);
		const sheet = cachedSheet ?? await loadReviewSheet(row.id);
		if (row.submission_id) {
			clearCachedPrefetchSheet(template.id, row.question_id, row.submission_id);
		}

		if (!cachedSheet) {
			void prewarmSheetImages(sheet);
		}

		const saved = await cacheReview(workspace.user.id, row, {
			id: template.id, name: template.name, group_id: template.group_id, revision: template.revision,
			project_id: subject?.project_id || initialProjectId, project_name: project?.name, subject_name: subject?.name, exam_status: project?.exam_status,
		}, selected, new Blob([]), sheet);
		sessionRecordsRef.current.set(saved.task.id, saved);
		return saved;
	}

	async function openTask(row: Row) {
		showRecord(await cacheTask(row));
	}

	const httpProgressTs = typeof progress.data.ts === 'number' ? progress.data.ts : 0;
	const effectiveLive = liveProgress && !(httpProgressTs > 0 && typeof liveProgress.ts === 'number' && liveProgress.ts < httpProgressTs)
		? liveProgress
		: null;
	const effectiveAllocMode = effectiveLive?.allocation_mode || progress.data.allocation_mode || task?.allocation_mode;
	const isFreeMode = effectiveAllocMode === 'free';

	function collectHeldIds(from?: string): {heldSet: Set<string>; local: ReviewRecord[]} {
		const local = workspace.records.filter(r => r.template.id === templateId && r.question.id === questionId);
		const heldSet = new Set(local.filter(r => r.operation).map(r => r.task.id));
		for (const id of inFlightTaskIdsRef.current) {
			heldSet.add(id);
		}

		if (from) {
			heldSet.add(from);
		}

		if (stashedDraftRef.current?.task.id) {
			heldSet.add(stashedDraftRef.current.task.id);
		}

		return {heldSet, local};
	}

	function takeReadyFreePrefetch(from?: string): PreparedFreePrefetch | null {
		const entry = freeAhead.current;
		if (!entry || (from && entry.from !== from) || entry.templateId !== templateId || entry.questionId !== questionId) {
			return null;
		}

		freeAhead.current = null;
		const candidate = entry.resolved;
		if (!candidate) {
			return null;
		}

		const arbitrationWaiting = (progress.data.my_arbitration_pending || 0) > 0;
		const notExpired = !candidate.meta.expires_at || candidate.meta.expires_at * 1000 > Date.now();
		const valid = notExpired
			&& candidate.meta.submission_id !== task?.submission_id
			&& (!arbitrationWaiting || candidate.meta.review_role === 'arbitration');
		if (!valid) {
			clearCachedPrefetchSheet(entry.templateId, entry.questionId, candidate.meta.submission_id);
			return null;
		}

		entry.consumed = true;
		return candidate;
	}

	async function availableTask(from?: string, startRegrade = false, preparedFree?: PreparedFreePrefetch | null): Promise<ReviewRecord | null> {
		const local = (await listReviews(workspace.user.id)).filter(r => r.template.id === templateId && r.question.id === questionId);
		const drafts = local.filter(r => r.status === 'draft' && r.task.id !== from && !inFlightTaskIdsRef.current.has(r.task.id) && (hasUnsentReview(r) || workspace.offline || r.task.status !== 'claimed' || r.task.expires_at * 1000 > Date.now()));
		const cached = drafts.find(hasUnsentReview) || drafts.at(-1);
		if (!startRegrade && cached && hasUnsentReview(cached)) {
			return cached;
		}

		if (workspace.offline || !navigator.onLine) {
			return startRegrade ? null : cached || null;
		}

		const heldSet = new Set(local.filter(r => r.operation).map(r => r.task.id));
		for (const id of inFlightTaskIdsRef.current) {
			heldSet.add(id);
		}

		if (from) {
			heldSet.add(from);
		}

		if (stashedDraftRef.current?.task.id) {
			heldSet.add(stashedDraftRef.current.task.id);
		}

		const held = [...heldSet];
		const claimOptions = !startRegrade && preparedFree?.meta?.submission_id
			? {
				preferredSubmissionId: String(preparedFree.meta.submission_id),
				prefetchToken: preparedFree.meta.prefetch_token ? String(preparedFree.meta.prefetch_token) : undefined,
			}
			: undefined;
		let row: Row | null;
		try {
			row = await lease.claim({template_id: templateId, question_id: questionId, pending_task_ids: held}, claimOptions);
		} catch (claimError) {
			if (!startRegrade && cached && (!(claimError instanceof ApiError) || claimError.status === 403)) {
				return cached;
			}

			throw claimError;
		}

		if (!row || heldSet.has(row.id)) {
			return null;
		}

		const reuseSheet = claimOptions?.preferredSubmissionId
			&& row.preferred_matched !== false
			&& row.submission_id === claimOptions.preferredSubmissionId
			? preparedFree?.sheet
			: undefined;
		const saved = await cacheTask(row, reuseSheet);
		if (saved.status !== 'draft') {
			return null;
		}

		return row.regrading ? {...saved, task: {...saved.task, regrading: true}} : saved;
	}

	const shouldFreePrefetch = Boolean(
		isFreeMode
		&& !published
		&& task
		&& record
		&& record.status === 'draft'
		&& !workspace.offline
		&& !workspace.updateLocked
		&& (task.status === 'claimed' || task.regrading),
	);

	// Free mode: parallel lightweight prefetch regardless of turbo/auto/manual mode.
	useEffect(() => {
		if (!shouldFreePrefetch) {
			if (!isFreeMode && freeAhead.current) {
				clearFreePrefetch();
			}

			return;
		}

		const from = task!.id;
		if (freeAhead.current?.from === from && freeAhead.current.templateId === templateId && freeAhead.current.questionId === questionId) {
			return;
		}

		clearFreePrefetch();
		let cancelled = false;
		const timer = window.setTimeout(() => {
			if (cancelled) {
				return;
			}

			const {heldSet} = collectHeldIds(from);
			const excluded = new Set<string>();
			if (task?.submission_id) {
				excluded.add(String(task.submission_id));
			}

			if (stashedDraftRef.current?.task.submission_id) {
				excluded.add(String(stashedDraftRef.current.task.submission_id));
			}

			for (const id of inFlightTaskIdsRef.current) {
				const subId = sessionRecordsRef.current.get(id)?.task.submission_id;
				if (subId) {
					excluded.add(String(subId));
				}
			}

			const work = (async (): Promise<PreparedFreePrefetch | null> => {
				const meta = await lease.prefetch({
					template_id: templateId,
					question_id: questionId,
					pending_task_ids: [...heldSet],
					exclude_submission_ids: [...excluded],
				});
				if (cancelled || !meta || !meta.submission_id || !meta.image_manifest_url) {
					return null;
				}

				const sheet = await loadPrefetchSheet(
					templateId,
					questionId,
					String(meta.submission_id),
					String(meta.image_manifest_url),
					meta.expires_at ? Number(meta.expires_at) * 1000 : undefined,
				);
				if (cancelled) {
					clearCachedPrefetchSheet(templateId, questionId, String(meta.submission_id));
					return null;
				}

				void prewarmSheetImages(sheet);
				return {meta, sheet};
			})();
			const entry: FreePrefetchEntry = {
				from,
				templateId,
				questionId,
				work,
			};
			freeAhead.current = entry;
			void work.then(prepared => {
				entry.resolved = prepared;
				if (!entry.consumed && (cancelled || freeAhead.current !== entry) && prepared?.meta?.submission_id) {
					clearCachedPrefetchSheet(templateId, questionId, String(prepared.meta.submission_id));
				}
			}).catch(() => {
				if (freeAhead.current === entry) {
					freeAhead.current = null;
				}
			});
		}, 40);
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
		};
	}, [shouldFreePrefetch, isFreeMode, task?.id, task?.submission_id, templateId, questionId, workspace.offline, workspace.updateLocked, published]);

	// Equal mode: prefetch & pre-lock the next task when turbo or automatic is active.
	const shouldPrefetch = Boolean(
		effectiveAllocMode === 'equal'
		&& !published
		&& task
		&& record
		&& record.status === 'draft'
		&& (turboMode || automatic)
		&& !workspace.offline
		&& !workspace.updateLocked
		&& (task.status === 'claimed' || task.regrading),
	);

	useEffect(() => {
		if (!shouldPrefetch) {
			if (!isFreeMode && !turboMode && !automatic && ahead.current) {
				void releasePrefetchedLock();
			}

			return;
		}

		const from = task!.id;
		if (ahead.current?.from === from) {
			return;
		}

		let cancelled = false;
		const timer = window.setTimeout(() => {
			if (cancelled) {
				return;
			}

			const work = availableTask(from);
			const entry: PrefetchEntry = {from, work};
			ahead.current = entry;
			void work.then(prefetched => {
				entry.resolved = prefetched;
				if (!entry.consumed && (cancelled || ahead.current !== entry)) {
					if (prefetched && prefetched.task.status === 'claimed' && prefetched.task.id !== currentTaskIdRef.current && !inFlightTaskIdsRef.current.has(prefetched.task.id)) {
						void lease.releaseTasks([prefetched.task.id]).catch(() => {});
					}
				}
			}).catch(() => {
				if (ahead.current === entry) {
					ahead.current = null;
				}
			});
		}, 40);
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
		};
	}, [shouldPrefetch, isFreeMode, task?.id, turboMode, automatic, workspace.offline, workspace.updateLocked, published]);

	function takeReadyPrefetch(from?: string): ReviewRecord | null {
		if (isFreeMode || !from || ahead.current?.from !== from || !ahead.current.resolved) {
			return null;
		}

		const candidate = ahead.current.resolved;
		const arbitrationWaiting = (progress.data.my_arbitration_pending || 0) > 0;
		const valid = candidate.status === 'draft'
			&& (!arbitrationWaiting || candidate.task.review_role === 'arbitration' || hasUnsentReview(candidate) || workspace.offline)
			&& (candidate.task.status !== 'claimed' || candidate.task.expires_at * 1000 > Date.now() || workspace.offline || hasUnsentReview(candidate));
		if (valid) {
			ahead.current.consumed = true;
		}

		ahead.current = null;
		return valid ? candidate : null;
	}

	async function advance(from?: string, afterSkip = false) {
		if (isFreeMode) {
			const preparedFree = takeReadyFreePrefetch(from);
			const saved = await availableTask(afterSkip ? undefined : from, false, preparedFree);
			if (saved) {
				showRecord(saved);
			} else {
				clearTask();
			}

			return;
		}

		const instant = !afterSkip ? takeReadyPrefetch(from) : null;
		if (instant) {
			showRecord(instant);
			return;
		}

		const matchingAhead = from && ahead.current?.from === from ? ahead.current : null;
		if (matchingAhead) {
			matchingAhead.consumed = true;
		}

		const prepared = matchingAhead ? matchingAhead.work : null;
		ahead.current = null;
		const prefetched = prepared && await prepared.catch(() => null);
		if (prefetched) {
			const latest = await getReview(workspace.user.id, prefetched.task.id);
			const arbitrationWaiting = (progress.data.my_arbitration_pending || 0) > 0;
			if (latest?.status === 'draft' && (!arbitrationWaiting || latest.task.review_role === 'arbitration' || hasUnsentReview(latest) || workspace.offline) && (latest.task.status !== 'claimed' || latest.task.expires_at * 1000 > Date.now() || workspace.offline || hasUnsentReview(latest))) {
				showRecord(latest);
				return;
			}
		}

		const saved = await availableTask(afterSkip ? undefined : from);
		if (saved) {
			showRecord(saved);
		} else {
			clearTask();
		}
	}

	async function next() {
		if (!templateId || !questionId || workspace.updateLocked || published) {
			return;
		}

		await action.run('claim', async () => {
			setError('');
			try {
				await advance(task?.id);
			} catch (e) {
				setError((e as Error).message);
			}
		});
	}

	const entered = useRef(false);
	useEffect(() => {
		if (!initialTemplateId || !initialQuestionId || !workspace.ready || entered.current) {
			return;
		}

		const drafts = workspace.records.filter(r => r.template.id === initialTemplateId && r.question.id === initialQuestionId && r.status === 'draft');
		const cached = drafts.find(hasUnsentReview) || drafts.at(-1);
		if (cached && (workspace.offline || !navigator.onLine || hasUnsentReview(cached))) {
			entered.current = true;
			showRecord(cached);
			return;
		}

		if (!template || !question || workspace.offline || workspace.updateLocked || workspace.storageError || !groups.loaded) {
			return;
		}

		entered.current = true;
		if (published) {
			openHistory();
		} else {
			void next();
		}
	}, [initialTemplateId, initialQuestionId, template?.id, question?.id, workspace.ready, workspace.offline, workspace.updateLocked, workspace.storageError, workspace.records, groups.loaded, published]);

	useEffect(() => {
		clearQuickTimer();
		return clearQuickTimer;
	}, [task?.id, turboMode]);

	function scheduleTurboSubmit(override: {scoreText?: string; subScoresText?: Record<string, string>}) {
		clearQuickTimer();
		setTurboCountdownKey(k => k + 1);
		setTurboCountdownActive(true);
		quickTimerRef.current = window.setTimeout(() => {
			quickTimerRef.current = null;
			setTurboCountdownActive(false);
			void submit(override);
		}, TURBO_DELAY_MS);
	}

	function editScore(text: string, opts?: {immediate?: boolean}) {
		if (!task || !editable) {
			return;
		}

		clearQuickTimer();
		const raw = text.trim(),
			score = raw && Number.isFinite(Number(raw)) ? Number(raw) : null;
		setScoreText(text);
		setSkipWarn(false);
		setSaveState('正在保存本地草稿');
		const errText = isExceptionScoreInput(text)
			? '已输入 -1：按 Enter 或点击评分将触发异常卷挂起确认'
			: (raw && question ? scoreInputError(text, effectivePoints, effectiveStep) : '');
		setScoreError(errText);
		const version = ++saveVersion.current;
		void saveReviewDraft(workspace.user.id, task.id, isExceptionScoreInput(text) ? null : score, text, task.score_revision ?? 0).then(saved => {
			if (version === saveVersion.current) {
				displayedDraft.current = saved;
				sessionRecordsRef.current.set(saved.task.id, saved);
				setSaveState('本地草稿已保存');
			}
		}).catch(e => {
			if (version === saveVersion.current) {
				setSaveState(e instanceof ReviewStateError ? '' : '本地保存失败');
				setError((e as Error).message);
			}
		});
		if (turboMode && raw && !isExceptionScoreInput(text) && !errText && score !== null) {
			if (opts?.immediate) {
				void submit({scoreText: text});
			} else {
				scheduleTurboSubmit({scoreText: text});
			}
		}
	}

	function editSplitScore(itemId: string, text: string, opts?: {immediate?: boolean}) {
		if (!task || !editable || !isSplit) {
			return;
		}

		clearQuickTimer();
		const nextSub = {...subScoresText, [itemId]: text};
		setSubScoresText(nextSub);
		setSkipWarn(false);
		setSaveState('正在保存本地草稿');
		const check = validateSplitScores(splitItems, nextSub);
		setScoreText(check.total !== null ? String(check.total) : '');
		setScoreError(Object.values(nextSub).some(s => s.trim() !== '') ? check.summaryError : '');
		const version = ++saveVersion.current;
		void saveReviewDraft(workspace.user.id, task.id, check.valid ? check.total : null, check.valid && check.total !== null ? String(check.total) : '', task.score_revision ?? 0, nextSub).then(saved => {
			if (version === saveVersion.current) {
				displayedDraft.current = saved;
				sessionRecordsRef.current.set(saved.task.id, saved);
				setSaveState('本地草稿已保存');
			}
		}).catch(e => {
			if (version === saveVersion.current) {
				setSaveState(e instanceof ReviewStateError ? '' : '本地保存失败');
				setError((e as Error).message);
			}
		});
		if (turboMode && check.valid && !check.exceptionTriggered && check.total !== null) {
			if (opts?.immediate) {
				void submit({subScoresText: nextSub});
			} else {
				scheduleTurboSubmit({subScoresText: nextSub});
			}
		} else if (turboMode && opts?.immediate) {
			const nextEmpty = splitItems.find(it => !(nextSub[it.id] ?? '').trim());
			if (nextEmpty) {
				setActiveSplitId(nextEmpty.id);
				document.getElementById(`marking-split-${nextEmpty.id}`)?.focus();
			}
		}
	}

	function triggerExceptionModalFromInput() {
		if (!task) {
			return;
		}

		if (workspace.offline) {
			setError('离线模式下暂不支持上报异常卷，请恢复联网后再试');
			return;
		}

		if (!reportable) {
			return;
		}

		setReportQuickTrigger(true);
		setReportTaskId(task.id);
	}

	function syncQueuedScoreInBackground(taskId: string) {
		const work: Promise<void> = workspace.sync().then(() => undefined).catch(commitError => {
			setError((commitError as Error).message);
			setScoreCards(prev => prev.map(card => card.taskId === taskId ? {...card, syncStatus: 'failed'} : card));
		}).finally(() => {
			inFlightTaskIdsRef.current.delete(taskId);
			if (inFlightCommitsRef.current.get(taskId) === work) {
				inFlightCommitsRef.current.delete(taskId);
			}
		});
		inFlightCommitsRef.current.set(taskId, work);
	}

	async function submit(override?: {scoreText?: string; subScoresText?: Record<string, string>}) {
		clearQuickTimer();
		if (!task || !editable || submitted.current === task.id) {
			return;
		}

		if (!question) {
			return;
		}

		const curScoreText = override?.scoreText ?? scoreText;
		const curSubScores = override?.subScoresText ?? subScoresText;
		let finalValue = curScoreText.trim() !== '' && Number.isFinite(Number(curScoreText.trim())) ? Number(curScoreText.trim()) : null;
		let numericSub: Record<string, number> | undefined;
		if (isSplit) {
			const check = validateSplitScores(splitItems, curSubScores);
			if (check.exceptionTriggered) {
				triggerExceptionModalFromInput();
				return;
			}

			if (!check.valid || check.total === null || !check.numeric) {
				setScoreError(check.summaryError);
				const bad = splitItems.find(it => check.itemErrors[it.id] || !(curSubScores[it.id] ?? '').trim());
				if (bad) {
					setActiveSplitId(bad.id);
					document.getElementById(`marking-split-${bad.id}`)?.focus();
				}

				return;
			}

			finalValue = check.total;
			numericSub = check.numeric;
		} else {
			if (isExceptionScoreInput(curScoreText)) {
				triggerExceptionModalFromInput();
				return;
			}

			const issue = scoreInputError(curScoreText, effectivePoints, effectiveStep);
			if (issue || finalValue === null) {
				setScoreError(issue);
				refocusScore();
				return;
			}
		}

		const targetTask = task;
		const wasRegradeOrHistory = targetTask.status === 'completed' && !targetTask.regrading;
		const elapsed = Math.max(0.1, (Date.now() - started.current) / 1000);
		submitted.current = targetTask.id;
		setError('');
		setSaveState('');
		inFlightTaskIdsRef.current.add(targetTask.id);
		let queuedRecord: ReviewRecord;
		try {
			queuedRecord = await enqueueReview(workspace.user.id, targetTask.id, finalValue!, targetTask.score_revision ?? 0, numericSub);
		} catch (enqueueError) {
			inFlightTaskIdsRef.current.delete(targetTask.id);
			if (submitted.current === targetTask.id) {
				submitted.current = null;
			}

			setError((enqueueError as Error).message);
			refocusScore();
			return;
		}

		sessionRecordsRef.current.set(targetTask.id, queuedRecord);
		setCount(n => n + 1);

		// Launch arc animation from score input to bottom strip & push card
		launchScoreFly(`${finalValue} 分`);
		pushScoreCard({
			taskId: targetTask.id,
			score: finalValue!,
			subScores: numericSub,
			elapsedSec: elapsed,
			syncStatus: 'syncing',
		});

		// Standard mode: show compact floating OSD feedback; turbo mode skips OSD
		if (!turboMode) {
			setOsd({key: ++osdSeqRef.current, text: `${finalValue} 分`});
		}

		// Sync queued record to server in background and advance without flashing page controls
		syncQueuedScoreInBackground(targetTask.id);
		if (turboMode || automatic) {
			if (wasRegradeOrHistory && stashedDraftRef.current) {
				showRecord(stashedDraftRef.current);
				refocusScore();
				return;
			}

			const instantNext = takeReadyPrefetch(targetTask.id);
			if (instantNext) {
				showRecord(instantNext);
				refocusScore();
				return;
			}

			try {
				await advance(targetTask.id);
			} catch (e) {
				setError((e as Error).message);
			}
		}

		refocusScore();
	}

	useEffect(() => {
		if (!record || record.status !== 'confirmed' || busy || reported) {
			return;
		}

		if (task?.status !== 'completed' || task.score_revision !== record.task.score_revision) {
			setTask(record.task);
			setScoreText(String(record.task.score ?? ''));
		}
	}, [record?.status, record?.task.score_revision, busy, reported]);

	async function skip() {
		if (!task || locked || workspace.offline || record?.status !== 'draft') {
			return;
		}

		if (value === null && !skipWarn) {
			setSkipWarn(true);
			refocusScore();
			return;
		}

		if (value !== null) {
			const ok = await new Promise<boolean>(resolve => modal.confirm({
				title: '跳过当前作答', content: '当前分数尚未提交，确认跳过这份作答？', okText: '确认跳过', cancelText: '取消', onOk: () => resolve(true), onCancel: () => resolve(false),
			}));
			if (!ok) {
				return;
			}
		}

		await action.run('skip', async () => {
			try {
				await settleReviewWrites(workspace.user.id);
				const draft = displayedDraft.current;
				if (task.status === 'claimed' || task.regrading) {
					await send(`/tasks/${task.id}/skip`);
				}

				if (draft?.task.id === task.id) {
					await forgetReview(draft);
				}

				await advance(task.id, true);
			} catch (e) {
				setError((e as Error).message);
			}
		});
	}

	function openRegrade(taskId: string) {
		setRegradeReason('');
		setRegradeError('');
		setRegradeTaskId(taskId);
	}

	async function regradeFrom() {
		const reason = regradeReason.trim();
		if (!regradeTaskId || published || workspace.offline || locked) {
			return;
		}

		await action.run('regrade', async () => {
			setRegradeError('');
			let queued: number;
			try {
				await settleReviewWrites(workspace.user.id);
				const result = await send<{queued: number}>(`/tasks/${regradeTaskId}/regrade-from`, {reason});
				queued = result.queued;
			} catch (failure) {
				setRegradeError((failure as Error).message);
				return;
			}

			await releasePrefetchedLock();
			setRegradeTaskId('');
			setHistoryOpen(false);
			setError('');
			void progress.reload();
			message.success(`已加入 ${queued} 份重阅任务`);
			try {
				const first = await availableTask(undefined, true);
				if (first) {
					showRecord(first);
				} else {
					setError('暂未领取到重阅作答，请稍后重新领取');
				}
			} catch (failure) {
				setError((failure as Error).message);
			}
		});
	}

	const progressLoadingRef = useRef(false);
	progressLoadingRef.current = progress.loading;
	useReviewPoolArrival(`${templateId}:${questionId}`, progress.data, !task && !busy && (automatic || turboMode) && workspace.ready && !workspace.offline && !published, next);
	useEffect(() => watchChanges(roots => {
		if (templateId && questionId && historyOpen && (!roots || roots.includes('tasks'))) {
			void loadHistory();
		}
	}), [templateId, questionId, historyOpen]);
	useEffect(() => watchChanges(roots => {
		if (!roots || roots.includes('assignments')) {
			void releasePrefetchedLock();
		}

		if (roots && roots.includes('review-results') && !roots.includes('review-progress') && templateId && questionId && !workspace.offline && !progressLoadingRef.current) {
			void progress.reload();
		}
	}), [templateId, questionId, workspace.offline, progress.reload]);

	// Keep periodic HTTP sync for personal metrics (average score, personal count) while WS handles instant progress bar
	useEffect(() => {
		if (!templateId || !questionId || workspace.offline) {
			return;
		}

		const timer = window.setInterval(() => {
			if (!document.hidden && navigator.onLine && !progressLoadingRef.current) {
				void progress.reload();
			}
		}, 30000);
		return () => window.clearInterval(timer);
	}, [templateId, questionId, workspace.offline, progress.reload]);

	const syncingModeRef = useRef('');
	useEffect(() => {
		if (!task || task.status !== 'claimed' || reported || workspace.offline || published || busy) {
			return;
		}

		const liveMode = progress.data?.scoring_mode;
		if (liveMode !== 'unified' && liveMode !== 'split') {
			return;
		}

		const liveItems = Array.isArray(progress.data?.split_items) ? progress.data.split_items : [];
		const curMode = task.scoring_mode === 'split' ? 'split' : 'unified';
		const curItems = Array.isArray(task.split_items) ? task.split_items : [];
		const liveSig = JSON.stringify([liveMode, liveItems]);
		const curSig = JSON.stringify([curMode, curItems]);
		if (liveSig === curSig) {
			return;
		}

		const syncKey = `${task.id}:${liveSig}`;
		if (syncingModeRef.current === syncKey) {
			return;
		}

		syncingModeRef.current = syncKey;
		void releasePrefetchedLock();
		void request<Row>(`/tasks/${task.id}`, {timeoutMs: 10000}).then(async fresh => {
			if (!fresh || fresh.id !== task.id) {
				return;
			}

			const refreshed = await cacheTask(fresh);
			showRecord(refreshed);
			message.info('后台已更新本题给分模式，已实时同步');
		}).catch(() => {
			syncingModeRef.current = '';
		});
	}, [task?.id, task?.status, task?.scoring_mode, task?.split_items, progress.data?.scoring_mode, progress.data?.split_items, reported, workspace.offline, published, busy]);

	async function loadHistory() {
		const context = historyContext.current,
			version = ++historyVersion.current;
		try {
			const rows = (await request<Row[]>(`/tasks/history?template_id=${templateId}&question_id=${questionId}`)).reverse();
			if (context === historyContext.current && version === historyVersion.current) {
				setHistory(rows);
				return rows;
			}
		} catch (e) {
			if (context === historyContext.current && version === historyVersion.current) {
				setError((e as Error).message);
			}
		}
	}

	const reloadProgress = useCallback(() => {
		setLiveProgress(null);
		return progress.reload();
	}, [progress.reload]);

	const origin = [project?.name, subject?.name, group?.grade_name, group?.name, template?.name].filter(Boolean).join(' / ');
	const myCompleted = progress.data.my_completed ?? 0,
		myTotal = progress.data.my_total ?? 0;
	const poolCompleted = effectiveLive?.pool_completed ?? progress.data.pool_completed ?? 0,
		poolTotal = effectiveLive?.pool_total ?? progress.data.pool_total ?? 0,
		poolPending = effectiveLive?.pool_pending ?? progress.data.pool_pending ?? 0;
	const questionCompleted = effectiveLive?.question_completed ?? progress.data.question_completed ?? 0;
	const totalSubmissions = effectiveLive?.total_submissions ?? progress.data.total_submissions ?? 0;
	const myProgress = isFreeMode
		? (effectiveLive?.my_progress ?? progress.data.my_progress ?? 0)
		: (progress.data.my_progress ?? 0);
	const questionProgressPct = effectiveLive?.question_progress ?? progress.data.question_progress ?? 0;
	const onlineReviewers = effectiveLive?.online_reviewers ?? (typeof progress.data.online_reviewers === 'number' ? progress.data.online_reviewers : undefined);
	const barTotal = isFreeMode ? poolTotal : totalSubmissions;
	const barDone = isFreeMode ? poolCompleted : questionCompleted;
	const barActive = typeof effectiveLive?.online_in_progress === 'number'
		? effectiveLive.online_in_progress
		: typeof progress.data.online_in_progress === 'number'
			? progress.data.online_in_progress
			: (isFreeMode ? (progress.data.pool_in_progress ?? 0) : (progress.data.question_in_progress ?? 0));

	const fmtAvg = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v.toFixed(2) : '—';
	const myAvg = fmtAvg(progress.data.my_average),
		overallAvg = fmtAvg(progress.data.overall_average);

	function openHistory() {
		setHistoryOpen(true);
		void loadHistory();
	}

	function stashCurrentIfClaimed(targetTaskId: string) {
		if (record && task && task.id !== targetTaskId && task.status === 'claimed' && record.status === 'draft' && !reported) {
			setStashedDraft(record);
		}
	}

	async function switchToScoreCard(card: ScoreStripCard) {
		if (task?.id === card.taskId) {
			refocusScore();
			return;
		}

		if (published) {
			message.warning('成绩已锁定，不可回评');
			return;
		}

		if (card.reported) {
			message.info('该份答卷已上报异常核查');
			return;
		}

		clearQuickTimer();
		setHighlightedCardId(card.taskId);
		stashCurrentIfClaimed(card.taskId);

		// If the score is still syncing in background, wait for its enqueue + sync commit before reloading
		const pendingCommit = inFlightCommitsRef.current.get(card.taskId);
		if (pendingCommit) {
			await pendingCommit;
		} else if (card.syncStatus === 'syncing') {
			await workspace.sync();
		}

		const memRecord = sessionRecordsRef.current.get(card.taskId);
		if (memRecord && memRecord.status === 'draft' && memRecord.task.status === 'completed') {
			showRecord(memRecord);
			return;
		}

		await action.run(`card:${card.taskId}`, async () => {
			try {
				const freshTask = await request<Row>(`/tasks/${card.taskId}`, {timeoutMs: 10000});
				if (memRecord?.sheet && template && question) {
					const updated = await cacheReview(
						workspace.user.id,
						freshTask,
						memRecord.template,
						memRecord.question,
						memRecord.image,
						memRecord.sheet,
					);
					showRecord(updated);
				} else {
					await openTask(freshTask);
				}
			} catch (e) {
				setError((e as Error).message);
			}
		});
	}

	function returnToStashedDraft() {
		if (!stashedDraftRef.current) {
			return;
		}

		clearQuickTimer();
		showRecord(stashedDraftRef.current);
		refocusScore();
	}

	async function reviewHistory(row: Row) {
		if (published) {
			message.warning('成绩已锁定，不可回评');
			return;
		}

		if (!reported && record?.status === 'draft' && value !== null && record.task.id !== row.id) {
			const ok = await new Promise<boolean>(resolve => modal.confirm({
				title: '回评历史作答', content: '当前给分尚未提交，确认先回评历史作答？本地草稿会保留。', okText: '去回评', cancelText: '取消', onOk: () => resolve(true), onCancel: () => resolve(false),
			}));
			if (!ok) {
				return;
			}
		}

		stashCurrentIfClaimed(row.id);
		await action.run(`history:${row.id}`, async () => {
			try {
				await openTask(await request<Row>(`/tasks/${row.id}`));
				setHistoryOpen(false);
			} catch (e) {
				setError((e as Error).message);
			}
		});
	}

	async function previous() {
		if (published) {
			message.warning('成绩已锁定，不可回评上一份');
			return;
		}

		if (!reported && record?.status === 'draft' && value !== null) {
			const ok = await new Promise<boolean>(resolve => modal.confirm({
				title: '回评上一份', content: '当前给分尚未提交，确认回评上一份？本地草稿会保留。', okText: '回评上一份', cancelText: '取消', onOk: () => resolve(true), onCancel: () => resolve(false),
			}));
			if (!ok) {
				return;
			}
		}

		await action.run('previous', async () => {
			try {
				const rows = await loadHistory();
				if (!rows) {
					return;
				}

				const row = previousReview(rows, task?.id);
				if (row) {
					stashCurrentIfClaimed(row.id);
					await openTask(await request<Row>(`/tasks/${row.id}`));
				} else {
					message.info('已到最早一份评分');
				}
			} catch (e) {
				setError((e as Error).message);
			}
		});
	}

	// Suppress bottom queue banner in Marking; surface sync status in top ServerLoadIndicator instead
	useEffect(() => {
		workspace.setSuppressQueueBanner(true);
		return () => workspace.setSuppressQueueBanner(false);
	}, [workspace.setSuppressQueueBanner]);

	const queuedTaskIds = new Set<string>(inFlightTaskIdsRef.current);
	for (const r of workspace.records) {
		if (r.operation && r.status === 'queued') {
			queuedTaskIds.add(r.task.id);
		}
	}

	const queuedCount = queuedTaskIds.size;
	const failedCount = workspace.records.filter(r => r.operation && r.status === 'failed').length;
	const conflictCount = workspace.records.filter(r => r.operation && r.status === 'conflict').length;

	const isZoomModified = Math.abs(zoom - 1) > 0.005 || Math.abs(pan.x) > 1 || Math.abs(pan.y) > 1;
	const activeCardMeta = task ? scoreCards.find(c => c.taskId === task.id) : undefined;
	const effectiveHighlightedCardId = activeCardMeta ? activeCardMeta.taskId : highlightedCardId;
	const resolvedChatSetting = normalizeReviewChatSetting(globalChatSetting.data);
	const globalChatAvailable = resolvedChatSetting.enabled
		&& (resolvedChatSetting.text_enabled || resolvedChatSetting.voice_enabled || resolvedChatSetting.screen_share_enabled);
	const chatFeatureActive = Boolean(
		globalChatAvailable
		&& localChatEnabled
		&& !published
		&& !workspace.offline
		&& templateId
		&& questionId,
	);
	const handleChatBadgeChange = useCallback((info: {unread: number; onlineCount: number; sharing: boolean; voiceActive: boolean}) => {
		setChatBadge(info);
	}, []);
	useEffect(() => {
		if (!chatFeatureActive) {
			setChatOpen(false);
			setChatSharing(false);
		}
	}, [chatFeatureActive]);

	return <div ref={pageRef} className='marking-page'>
		<svg className='marking-filter-defs' aria-hidden='true' focusable='false'>
			<defs>
				<filter id='omp-ink-enhance' colorInterpolationFilters='sRGB'>
					<feColorMatrix type='saturate' values='0.12'/>
					<feComponentTransfer>
						<feFuncR type='table' tableValues='0 0.02 0.06 0.13 0.23 0.36 0.54 0.78 0.96 1 1'/>
						<feFuncG type='table' tableValues='0 0.02 0.06 0.13 0.23 0.36 0.54 0.78 0.96 1 1'/>
						<feFuncB type='table' tableValues='0 0.02 0.06 0.13 0.23 0.36 0.54 0.78 0.96 1 1'/>
					</feComponentTransfer>
					<feConvolveMatrix order='3' kernelMatrix='0 -0.35 0 -0.35 2.4 -0.35 0 -0.35 0' preserveAlpha='true'/>
				</filter>
			</defs>
		</svg>
		<header className='marking-toolbar'>
			<div className='marking-selectors' hidden={!!onExit}>
				<Select aria-label='考试科目与题卡' className='marking-template-select' showSearch optionFilterProp='label' placeholder='选择考试 / 科目 / 年级 / 题卡' value={templateId || undefined} options={templates.data.map(t => ({label: groupId ? t.name : `${projects.data.find(p => p.id === subjects.data.find(s => s.id === groups.data.find(g => g.id === t.group_id)?.subject_id)?.project_id)?.name || ''} / ${subjects.data.find(s => s.id === groups.data.find(g => g.id === t.group_id)?.subject_id)?.name || ''} / ${groups.data.find(g => g.id === t.group_id)?.grade_name || '待设置年级'} / ${groups.data.find(g => g.id === t.group_id)?.name || ''} / ${t.name}`, value: t.id}))} disabled={locked || workspace.offline} onChange={id => {
					setTemplateId(id);
					setQuestionId('');
					clearTask();
				}} />
				<Select aria-label='评阅题目' className='marking-question-select' placeholder='选择主观题' value={questionId || undefined} options={template?.questions.filter(q => q.type === 'subjective').map(q => {
					const sec = questionSection(template, q);
					return {label: `${sec ? `[${sec.label}] ` : ''}第 ${questionLabel(q)} 题 · ${q.points} 分`, value: q.id};
				})} disabled={locked || workspace.offline} onChange={id => {
					setQuestionId(id);
					clearTask();
				}} />
				<Button type='primary' disabled={!question || workspace.updateLocked || !workspace.ready || busy || record?.status === 'draft'} loading={action.pending === 'claim'} onClick={next}>{task ? '领取下一份' : '进入阅卷'}</Button>
			</div>
			{onExit && question && (
				<div className='marking-toolbar-stats'>
					<span>本次完成 <b>{count}</b> 份</span>
					<span className='marking-toolbar-sep'>·</span>
					<span>平均分（我 / 全体）<b>{myAvg}</b> / {overallAvg}</span>
				</div>
			)}
			<Space size={4} wrap>
				<ServerLoadIndicator
					disabled={workspace.offline}
					queueState={{
						queued: queuedCount,
						failed: failedCount,
						conflicts: conflictCount,
						storageError: workspace.storageError,
						onOpenQueue: workspace.openQueueModal,
					}}
				/>
				<WorkspaceNotificationButton compact onlyWhenActive/>
				{onExit && <Button onClick={leave}>退出阅卷</Button>}
				<Button icon={<HistoryOutlined/>} disabled={!question || workspace.offline || locked} onClick={openHistory}>{published ? '评分记录' : '历史'}</Button>
				<Button icon={<BarChartOutlined/>} disabled={!question} onClick={() => setProgressOpen(true)}>进度</Button>
				{chatFeatureActive && (
					<Badge count={chatOpen ? 0 : chatBadge.unread} size='small' offset={[-4, 4]}>
						<Button
							type={chatOpen || chatBadge.sharing ? 'primary' : 'default'}
							ghost={chatOpen && !chatBadge.sharing}
							icon={<CommentOutlined/>}
							onClick={() => setChatOpen(v => !v)}
						>
							聊天室{chatBadge.onlineCount > 1 ? ` (${chatBadge.onlineCount})` : ''}
						</Button>
					</Badge>
				)}
				{task && question && (
					<>
						<Button icon={<EyeOutlined/>} disabled={!task || workspace.offline} onClick={() => setFullSheetOpen(true)}>查看全卷</Button>
						<Button icon={<FlagOutlined/>} disabled={!reportable || workspace.offline} onClick={() => {
							setReportQuickTrigger(false);
							setReportTaskId(task.id);
						}}>报告异常卷</Button>
					</>
				)}
				<Button icon={<SettingOutlined/>} onClick={() => setSettingsOpen(true)}>设置</Button>
			</Space>
		</header>
		<div className='marking-notices'>
			<ErrorNotice error={error || workspace.storageError || (workspace.offline ? '' : templates.error || assignments.error)} />
			{published && <Alert type='warning' showIcon message='成绩已锁定：题卡成绩已发布，教师端不可改回评；如需更正评分，请联系管理员在成绩页发起成绩复核。'/>}
			{reopened && <Alert type='info' showIcon message='复核中 · 可回评：管理员已发起成绩复核，当前可继续评分、回评历史作答或从此处重阅。'/>}
			{workspace.offline && <Alert type='info' showIcon message='离线评阅：评分保存在本机，恢复连接后上传。'/>}
		</div>
		<div className='marking-context'>
			<span title={origin}>{origin || '请选择阅卷任务'}{question && ` / 第 ${effectiveLabel} 题`}{task?.grade_name && ` · ${task.grade_name}`}{task?.room_tags?.length ? ` · ${task.room_tags.map((t: Row) => t.label || t.name).join('、')}` : ''}</span>
			<Space size={6} wrap>
				{activeSection && <Tag color={activeSection.key === 'it' ? 'blue' : 'cyan'}>{activeSection.label}</Tag>}
				{published && <Tag color='red'>成绩已锁定</Tag>}
				{reopened && <Tag color='blue'>复核中</Tag>}
				{task?.review_role === 'arbitration' && <Tag color='orange'>仲裁</Tag>}
				{isSplit && <Tag color='cyan'>分项给分</Tag>}
				{record?.status === 'draft' && saveState === '本地保存失败' && <Tag color='red'>{saveState}</Tag>}
			</Space>
		</div>

		{task && question
			? <main className='marking-layout'>
				<section className='marking-image-panel' aria-label='作答图像区'>
					<div className='marking-image-toolbar'>
						<Space size={8} wrap>
							<strong>第 {effectiveLabel} 题</strong>
							{activeCardMeta && <Tag color='blue'>回评 #{activeCardMeta.seq}</Tag>}
						</Space>
						<Space size={4} wrap>
							<Button type='text' aria-label='缩小作答' icon={<ZoomOutOutlined/>} onClick={() => {
								updateZoom(z => z - 0.15);
								refocusScore();
							}}/>
							<span className='marking-zoom-readout'>{Math.round(zoom * 100)}%</span>
							<Button type='text' aria-label='放大作答' icon={<ZoomInOutlined/>} onClick={() => {
								updateZoom(z => z + 0.15);
								refocusScore();
							}}/>
							<Button
								size='small'
								type={isZoomModified ? 'primary' : 'default'}
								ghost={isZoomModified}
								className='marking-zoom-reset-btn'
								aria-label='重置缩放为 100%'
								onClick={() => {
									updateZoom(1);
									setPan({x: 0, y: 0});
									refocusScore();
								}}
							>
								100%
							</Button>
							<Checkbox checked={inkEnhance} onChange={e => {
								setInkEnhance(e.target.checked);
								refocusScore();
							}}>笔迹增强</Checkbox>
						</Space>
					</div>
					<div
						ref={viewportRef}
						className='answer-viewport'
						onPointerDown={e => {
							drag.current = {
								x: e.clientX, y: e.clientY, px: pan.x, py: pan.y,
							};
							if (chatSharing) {
								const rect = e.currentTarget.getBoundingClientRect();
								if (rect.width > 0 && rect.height > 0) {
									sharedCursorRef.current = {
										rx: (e.clientX - rect.left) / rect.width,
										ry: (e.clientY - rect.top) / rect.height,
										visible: true,
										down: true,
									};
								}
							}

							e.currentTarget.setPointerCapture(e.pointerId);
						}}
						onPointerMove={e => {
							const d = drag.current;
							if (d) {
								setPan({x: d.px + e.clientX - d.x, y: d.py + e.clientY - d.y});
							}

							if (chatSharing) {
								const rect = e.currentTarget.getBoundingClientRect();
								if (rect.width > 0 && rect.height > 0) {
									sharedCursorRef.current = {
										rx: (e.clientX - rect.left) / rect.width,
										ry: (e.clientY - rect.top) / rect.height,
										visible: true,
										down: Boolean(d),
									};
								}
							}
						}}
						onPointerUp={() => {
							drag.current = null;
							if (chatSharing) {
								sharedCursorRef.current = {...sharedCursorRef.current, down: false};
							}

							refocusScore();
						}}
						onPointerLeave={() => {
							if (chatSharing) {
								sharedCursorRef.current = {...sharedCursorRef.current, visible: false, down: false};
							}
						}}
						onPointerCancel={() => {
							drag.current = null;
							if (chatSharing) {
								sharedCursorRef.current = {...sharedCursorRef.current, down: false};
							}
						}}
					>
						{record ? <ReviewImage sheet={record.sheet} image={record.image} style={{transform: `translate(${pan.x}px,${pan.y}px) scale(${zoom})`, filter: inkEnhance ? 'url(#omp-ink-enhance)' : undefined}}/> : <Empty description='正在准备题图'/>}
						{osd && <div key={osd.key} className='score-osd-pill' role='status'>{osd.text}</div>}
					</div>
				</section>
				<aside className='marking-score-panel' aria-label='评分板'>
					<div className='marking-score-heading'>
						<strong>评分板</strong>
						<span>{effectiveReviewMode === 'double' ? '双评盲评' : '单评'} · 满分 {effectivePoints}</span>
						{reported && <Tag color='orange'>已报告异常</Tag>}
						{published && <Tag color='red'>成绩已锁定</Tag>}
						{reopened && <Tag color='blue'>复核中 · 可回评</Tag>}
						{task.regrading && <Tag color='orange'>重阅</Tag>}
					</div>
					<div className='marking-score-body'>
						{isSplit
							? (
								<div className='marking-score-entry' ref={scoreRef}>
									<div style={{
										display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6,
									}}>
										<span>分项给分 {!reported && <Typography.Text type='secondary' style={{fontSize: 12}}>Enter 下一项/提交</Typography.Text>}</span>
										<Tag color={splitValidation?.valid ? 'success' : 'blue'} style={{marginInlineEnd: 0}}>
											合计：{splitValidation?.total ?? '—'} / {effectivePoints}
										</Tag>
									</div>
									<div className='marking-split-scroll'>
										<Space direction='vertical' size={8} style={{width: '100%'}}>
											{splitItems.map((item, idx) => {
												const err = splitValidation?.itemErrors[item.id];
												const isActive = (activeSplitId || splitItems[0]?.id) === item.id;
												return (
													<div
														key={item.id}
														style={{
															padding: '6px 8px',
															borderRadius: 6,
															border: `1px solid ${err ? '#ff4d4f' : isActive ? '#1677ff' : '#d9d9d9'}`,
															background: isActive ? '#f0f7ff' : '#fff',
														}}
														onClick={() => setActiveSplitId(item.id)}
													>
														<div style={{
															display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 4,
														}}>
															<strong>{item.label}</strong>
															<Typography.Text type='secondary'>满分 {item.max_points} 分</Typography.Text>
														</div>
														<div className='marking-score-input-wrap'>
															<Input
																id={`marking-split-${item.id}`}
																aria-label={`${item.label} 给分`}
																readOnly={!editable}
																status={err ? 'error' : undefined}
																size='middle'
																inputMode='decimal'
																autoComplete='off'
																value={subScoresText[item.id] ?? ''}
																onFocus={() => setActiveSplitId(item.id)}
																onChange={e => editSplitScore(item.id, e.target.value)}
																onKeyDown={e => {
																	if (e.key === 'Escape') {
																		clearQuickTimer();
																	}
																}}
																onPressEnter={e => {
																	e.preventDefault();
																	if (e.nativeEvent.isComposing || e.repeat) {
																		return;
																	}

																	if (isExceptionScoreInput(subScoresText[item.id] ?? '') || splitValidation?.exceptionTriggered) {
																		triggerExceptionModalFromInput();
																		return;
																	}

																	const nextItem = splitItems[idx + 1];
																	if (nextItem) {
																		setActiveSplitId(nextItem.id);
																		const nextEl = document.getElementById(`marking-split-${nextItem.id}`) as HTMLInputElement | null;
																		nextEl?.focus();
																		nextEl?.select();
																	} else {
																		void submit();
																	}
																}}
															/>
															{turboCountdownActive && isActive && (
																<button
																	type='button'
																	className='marking-cancel-countdown-btn is-compact'
																	onMouseDown={e => e.preventDefault()}
																	onClick={() => clearQuickTimer()}
																>
																	取消
																</button>
															)}
														</div>
													</div>
												);
											})}
										</Space>
									</div>
									<div className='marking-turbo-countdown' aria-hidden='true'>
										{turboCountdownActive && <div key={turboCountdownKey} className='marking-turbo-countdown-bar'/>}
									</div>
									<div id='marking-score-hint' className={published || scoreError || skipWarn ? 'marking-score-hint error' : 'marking-score-hint'} role={scoreError || skipWarn ? 'alert' : undefined}>
										{reported ? '等待核查' : published ? '成绩已锁定' : scoreError || (skipWarn ? '再次点击下一份将跳过当前作答' : (turboMode ? '填完分项停顿 0.5 秒自动切题 / Enter 提交' : 'Enter 切换下一项或提交'))}
									</div>
								</div>
							)
							: (
								<div className='marking-score-entry' ref={scoreRef}>
									<label htmlFor='marking-score'>给分</label>
									<div className='marking-score-input-wrap'>
										<Input id='marking-score' aria-label='给分' aria-describedby='marking-score-hint' aria-invalid={!!scoreError || skipWarn}
											readOnly={!editable} status={scoreError || skipWarn ? 'error' : undefined} size='large' inputMode='decimal' autoComplete='off'
											value={scoreText} onChange={e => editScore(e.target.value)}
											onKeyDown={e => {
												if (e.key === 'Escape') {
													clearQuickTimer();
												}
											}}
											onPressEnter={e => {
												e.preventDefault();
												if (!e.nativeEvent.isComposing && !e.repeat) {
													void submit();
												}
											}}/>
										{turboCountdownActive && (
											<button
												type='button'
												className='marking-cancel-countdown-btn'
												onMouseDown={e => e.preventDefault()}
												onClick={() => clearQuickTimer()}
											>
												取消
											</button>
										)}
									</div>
									<div className='marking-turbo-countdown' aria-hidden='true'>
										{turboCountdownActive && <div key={turboCountdownKey} className='marking-turbo-countdown-bar'/>}
									</div>
									<div id='marking-score-hint' className={published || scoreError || skipWarn ? 'marking-score-hint error' : 'marking-score-hint'} role={scoreError || skipWarn ? 'alert' : undefined}>
										{reported ? '等待核查' : published ? '成绩已锁定' : scoreError || (skipWarn ? '再次点击下一份将跳过当前作答' : (turboMode ? '停顿 0.5 秒自动切题 / Enter 提交' : 'Enter 提交'))}
									</div>
								</div>
							)}
						{!reported && (() => {
							const activeItem = isSplit ? (splitItems.find(it => it.id === activeSplitId) || splitItems[0]) : null;
							const presetPts = activeItem ? activeItem.max_points : effectivePoints;
							const presetStep = activeItem ? (activeItem.step ?? 0.5) : effectiveStep;
							const effectiveInterval = Math.max(step, presetStep);
							const effMin = rangeMin != null ? Math.max(0, Math.min(presetPts, rangeMin)) : 0;
							const effMax = rangeMax != null ? Math.max(effMin, Math.min(presetPts, rangeMax)) : presetPts;
							const isCustomRange = effMin > 0 || effMax < presetPts;
							const allPointsInRange = scorePresets(presetPts, effectiveInterval, {min: effMin, max: effMax})
								.filter(n => !scoreInputError(String(n), presetPts, presetStep));
							const activeVal = activeItem
								? (subScoresText[activeItem.id]?.trim() !== '' && Number.isFinite(Number(subScoresText[activeItem.id])) ? Number(subScoresText[activeItem.id]) : null)
								: value;
							const isLongList = allPointsInRange.length > COMPACT_PRESET_THRESHOLD;
							const isCollapsed = presetViewMode === 'collapsed';
							const isCompact = presetViewMode === 'auto' && isLongList;
							const visiblePoints = isCollapsed
								? []
								: isCompact
									? allPointsInRange.slice(0, COMPACT_PRESET_VISIBLE)
									: allPointsInRange;
							return (
								<div className={`score-presets-section${isCollapsed ? ' is-collapsed' : isCompact ? ' is-compact' : ' is-expanded'}`}>
									<div className='score-presets-header'>
										<span className='score-presets-title'>分卡</span>
										<div className='score-presets-actions'>
											<Button
												size='small'
												type={presetControlsOpen || isCustomRange ? 'link' : 'text'}
												icon={<SlidersOutlined/>}
												onClick={() => {
													setPresetControlsOpen(v => !v);
													refocusScore();
												}}
											>
												步长
											</Button>
											<Button
												size='small'
												type='text'
												aria-expanded={!isCollapsed && !isCompact}
												icon={isCollapsed || isCompact ? <DownOutlined/> : <UpOutlined/>}
												onClick={() => {
													if (isCollapsed || isCompact) {
														setPresetViewMode('expanded');
													} else {
														setPresetViewMode('collapsed');
													}

													refocusScore();
												}}
											>
												{isCollapsed || isCompact ? '展开' : '收起'}
											</Button>
										</div>
									</div>
									{presetControlsOpen && (
										<div className='score-presets-controls'>
											<Space size={4} wrap>
												<Typography.Text type='secondary' style={{fontSize: 12}}>步长</Typography.Text>
												{[0.5, 1, 2, 5].filter(s => s >= presetStep && s <= Math.max(presetPts, presetStep)).map(s => (
													<Tag
														key={s}
														color={Math.abs(effectiveInterval - s) < 1e-6 ? 'blue' : undefined}
														style={{cursor: 'pointer', marginInlineEnd: 0, paddingInline: 5}}
														onClick={() => setStep(s)}
													>
														{s}
													</Tag>
												))}
												<InputNumber
													size='small'
													aria-label='自定义步长'
													min={presetStep}
													max={Math.max(presetStep, presetPts)}
													step={presetStep}
													value={effectiveInterval}
													style={{width: 60}}
													onChange={n => {
														if (typeof n === 'number' && n > 0) {
															setStep(n);
														}
													}}
												/>
											</Space>
											<Space size={3} wrap>
												<Typography.Text type='secondary' style={{fontSize: 12}}>范围</Typography.Text>
												<InputNumber
													size='small'
													aria-label='分卡起始分'
													placeholder='0'
													min={0}
													max={presetPts}
													step={effectiveInterval}
													value={rangeMin ?? 0}
													style={{width: 54}}
													onChange={n => setRangeMin(typeof n === 'number' ? n : null)}
												/>
												<span>~</span>
												<InputNumber
													size='small'
													aria-label='分卡结束分'
													placeholder={String(presetPts)}
													min={0}
													max={presetPts}
													step={effectiveInterval}
													value={rangeMax ?? presetPts}
													style={{width: 54}}
													onChange={n => setRangeMax(typeof n === 'number' ? n : null)}
												/>
												{isCustomRange && (
													<Button size='small' type='link' style={{paddingInline: 2, height: 22}} onClick={() => {
														setRangeMin(null);
														setRangeMax(null);
													}}>
														全显
													</Button>
												)}
											</Space>
										</div>
									)}
									{!isCollapsed && (
										<>
											<div className='score-presets' aria-label={`预设分值（共 ${allPointsInRange.length} 项）`}>
												{visiblePoints.map(n => (
													<Button
														key={n}
														type={activeVal === n ? 'primary' : 'default'}
														disabled={!editable}
														onClick={() => {
															if (activeItem) {
																editSplitScore(activeItem.id, String(n), {immediate: true});
																if (!turboMode) {
																	const el = document.getElementById(`marking-split-${activeItem.id}`) as HTMLInputElement | null;
																	el?.focus();
																}
															} else {
																editScore(String(n), {immediate: true});
																if (!turboMode) {
																	refocusScore();
																}
															}
														}}
													>
														{n}
													</Button>
												))}
											</div>
											{isCompact && (
												<div className='score-presets-more'>
													<Button size='small' type='dashed' block icon={<DownOutlined/>} onClick={() => {
														setPresetViewMode('expanded');
														refocusScore();
													}}>
														展开全部（共 {allPointsInRange.length} 项）
													</Button>
												</div>
											)}
										</>
									)}
								</div>
							);
						})()}
						{!reported && (
							<div className='marking-mode-box'>
								<label className='marking-turbo-row'>
									<span className='marking-turbo-text'>
										<span>极速模式</span>
										<small>输入后 0.5 秒自动切题</small>
									</span>
									<Switch
										size='small'
										aria-label='切换极速模式'
										checked={turboMode}
										onChange={checked => {
											setTurboMode(checked);
											refocusScore();
										}}
									/>
								</label>
								{!turboMode && (
									<Checkbox checked={automatic} onChange={e => {
										setAutomatic(e.target.checked);
										refocusScore();
									}}>评分后自动下一份</Checkbox>
								)}
							</div>
						)}
						{!reported && (
							<Button className='marking-submit' block type='primary' size='large' disabled={!editable} onClick={() => void submit()}>
								评分
							</Button>
						)}
						<div className='marking-page-actions'>
							<Button icon={<ArrowLeftOutlined/>} disabled={published || locked || workspace.offline || record?.status === 'queued' || record?.status === 'conflict'} loading={action.pending === 'previous'} onClick={previous}>上一份</Button>
							<Button type={reported ? 'primary' : 'default'} icon={<ArrowRightOutlined/>} disabled={published || locked || (workspace.offline && editable)} loading={action.pending === 'skip' || action.pending === 'claim'} onClick={() => !reported && record?.status === 'draft' ? skip() : next()}>下一份</Button>
						</div>
						<div className='marking-shortcut-hint'>滚轮缩放 · Esc 取消切题</div>
					</div>
				</aside>
			</main>
			: <div className='marking-empty'>{(action.pending === 'claim' || (!workspace.ready) || ((templateResource.loading || groups.loading) && !question)) && !error
				? <Space direction='vertical' align='center' size={14}><Spin size='large'/><Typography.Text type='secondary'>正在领取作答并加载答卷图像，请稍候…</Typography.Text></Space>
				: <Empty description={published ? '成绩已锁定：题卡成绩已发布，教师端不可改回评。如需更正评分，请联系系统管理员，在该题卡的「成绩」中点击「发起成绩复核」。' : error ? `加载失败：${error}` : reopened ? '复核中 · 可回评：当前没有待领作答，可通过「复核回评」查看并回评历史作答' : onExit ? '当前没有可领取的作答' : '选择题目，进入阅卷'}>{onExit && <Space>{published
					? <Button disabled={!question || locked || workspace.offline} onClick={openHistory}>查看记录</Button>
					: <><Button disabled={!question || locked || workspace.offline} onClick={openHistory}>{reopened ? '复核回评' : '历史与回评'}</Button><Button type='primary' disabled={locked || workspace.offline} onClick={() => {
						if (!question) {
							void templateResource.reload();
							void groups.reload();
							void progress.reload();
							entered.current = false;
						} else {
							void next();
						}
					}}>重新领取</Button></>}<Button onClick={leave}>返回任务列表</Button></Space>}</Empty>}</div>}

		{question && (
			<section className='marking-score-strip' aria-label='近期评分记录'>
				<div className={`marking-strip-fade-left${stripLeftFade ? ' is-visible' : ''}`} aria-hidden='true'/>
				<div
					ref={stripScrollRef}
					className='marking-strip-cards'
					onScroll={syncStripLeftFade}
					onWheel={e => {
						if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && stripScrollRef.current) {
							stripScrollRef.current.scrollLeft += e.deltaY;
						}
					}}
				>
					<div className='marking-strip-track'>
						{scoreCards.length === 0 && !(stashedDraft && task?.id !== stashedDraft.task.id)
							? <div className='marking-strip-empty'>已评分作答将显示在此，点击可快速回评</div>
							: scoreCards.map(card => {
								const isHighlighted = effectiveHighlightedCardId === card.taskId;
								const isFresh = freshSlideTaskId === card.taskId;
								const subSummary = formatSubSummary(card.subScores, splitItems);
								return (
									<button
										key={`${card.taskId}-${card.freshKey}`}
										type='button'
										className={[
											'score-echo-card',
											isHighlighted ? 'is-highlighted' : '',
											isFresh ? 'is-fresh' : '',
											card.reported ? 'is-reported' : '',
											card.syncStatus === 'failed' || card.syncStatus === 'conflict' ? 'is-error' : '',
										].filter(Boolean).join(' ')}
										onClick={() => void switchToScoreCard(card)}
									>
										<div className='score-echo-top'>
											<span className='score-echo-seq'>#{card.seq}</span>
											{card.syncStatus === 'syncing' && <span className='score-echo-status is-syncing'><LoadingOutlined/></span>}
											{(card.syncStatus === 'failed' || card.syncStatus === 'conflict') && <span className='score-echo-status is-failed'><ExclamationCircleFilled/></span>}
										</div>
										<div className='score-echo-value'>
											{card.reported ? '异常卷' : `${card.score ?? '—'} 分`}
										</div>
										{subSummary && <div className='score-echo-sub'>{subSummary}</div>}
									</button>
								);
							})}
						{stashedDraft && task?.id !== stashedDraft.task.id && (
							<button type='button' className='score-echo-card is-pending-draft' onClick={returnToStashedDraft}>
								<div className='score-echo-top'>
									<span className='score-echo-seq'>待批</span>
								</div>
								<div className='score-echo-value'>返回新卷</div>
							</button>
						)}
					</div>
				</div>
			</section>
		)}

		<footer className='marking-progress-footer'>
			<div className='marking-progress-summary'>
				{isFreeMode
					? <strong>总池 <b>{poolCompleted}</b> / {poolTotal} · 我已批 {myCompleted}</strong>
					: <strong>本题 <b>{questionCompleted}</b> / {totalSubmissions} · 我已批 {myCompleted} / {myTotal}</strong>}
				<Space size={6}>
					<span>{isFreeMode ? myProgress : questionProgressPct}%</span>
					<Button size='small' type='text' aria-label='刷新进度' icon={<ReloadOutlined/>} loading={progress.loading} disabled={!question || workspace.offline} onClick={reloadProgress}/>
				</Space>
			</div>
			<ReviewProgressBar
				total={barTotal}
				done={barDone}
				active={barActive}
				extra={!onExit ? `本次完成 ${count} 份 · 平均分 ${myAvg} / ${overallAvg}` : undefined}
			/>
		</footer>
		<Drawer title={published ? '我的评分记录（成绩已锁定）' : reopened ? '我的历史与回评（复核中）' : '我的历史与回评'}
			width={840} open={historyOpen} onClose={() => {
				if (!startingRegrade) {
					setRegradeTaskId('');
					setHistoryOpen(false);
				}
			}} styles={{body: {display: 'flex', flexDirection: 'column'}}}>
			<div style={{flexShrink: 0}}>
				<ErrorNotice error={error}/>
				{published && <Alert type='warning' showIcon style={{marginBottom: 12}} message='成绩已锁定' description='题卡成绩已发布，教师端不可改回评。如需更正评分，请联系系统管理员，在该题卡的「成绩」中点击「发起复核」。'/>}
				{reopened && <Alert type='info' showIcon style={{marginBottom: 12}} message='复核中 · 可回评' description='管理员已发起成绩复核，当前可回评历史作答或从指定份数起顺序重阅；重新发布成绩后将再次锁定。'/>}
			</div>
			<div style={{flex: 1, minHeight: 0, minWidth: 0}}>
				<Table fitParent rowKey='id' dataSource={history} pagination={{defaultPageSize: 50}} scroll={{x: 700}} locale={{emptyText: '暂无历史评分'}}
					columns={[
						{title: '作答', dataIndex: 'id', ellipsis: true},
						{title: '我的给分', dataIndex: 'score'},
						{title: '实际给分', dataIndex: 'final_score', render: v => v ?? '待汇总'},
						{title: '评分时间', dataIndex: 'created_at', render: v => bjtDateTime(v * 1000, {}, 'milliseconds')},
						{
							title: '操作', render: (_, row) => published
								? <Tag color='red'>成绩已锁定</Tag>
								: <Space>
									<Button disabled={workspace.offline || locked || record?.status === 'queued' || record?.status === 'conflict'} loading={action.pending === `history:${row.id}`} onClick={() => reviewHistory(row)}>回评</Button>
									<Button disabled={workspace.offline || locked} onClick={() => openRegrade(row.id)}>从此处重阅</Button>
								</Space>,
						},
					]}/>
			</div>
			<Modal title='从此处重阅' open={historyOpen && !!regradeTaskId} width={440} okText='开始重阅'
				confirmLoading={startingRegrade} maskClosable={false} closable={!startingRegrade} keyboard={!startingRegrade}
				okButtonProps={{disabled: published || workspace.offline || locked}}
				cancelButtonProps={{disabled: startingRegrade}} onCancel={() => {
					if (!startingRegrade) {
						setRegradeTaskId('');
					}
				}} onOk={regradeFrom}>
				<Space direction='vertical' size={12} style={{width: '100%'}}>
					<Typography.Text>从这份起按原评分顺序重阅。提交新评分前，原分继续有效。</Typography.Text>
					<ErrorNotice error={regradeError}/>
					<Input.TextArea aria-label='重阅原因' placeholder='重阅说明（选填）' rows={3}
						disabled={startingRegrade} value={regradeReason} onChange={event => setRegradeReason(event.target.value)}/>
				</Space>
			</Modal>
		</Drawer>
		<Drawer title='评阅进度' width={400} open={progressOpen} onClose={() => setProgressOpen(false)}>
			<ErrorNotice error={progress.error}/>
			{isFreeMode
				? <><p>分配模式：<strong>自由模式（共享任务池）</strong></p><p>我已批阅 <strong>{myCompleted}</strong> 份 · 池内剩余待批 {poolPending} 份（全题 {poolCompleted} / {poolTotal} 份次）</p></>
				: <p>我的任务 {myCompleted} / {myTotal} 份</p>}
			<p>当前在线阅卷 <strong>{onlineReviewers ?? 0}</strong> 人 · 阅卷中 <strong>{barActive}</strong> 份 · 待重阅 {progress.data.my_regrade_pending || 0} · 本题作答 {totalSubmissions}</p>
			<p>平均分（我 / 全体）：<strong>{myAvg}</strong>（{progress.data.my_scored_count ?? 0} 份） / <strong>{overallAvg}</strong>（{progress.data.overall_scored_count ?? 0} 份）</p>
			<p>{isFreeMode ? '共享池进度' : '我的进度'}</p><Progress percent={myProgress}/><p>本题全员进度</p><Progress percent={questionProgressPct}/><p>本卷全员进度</p><Progress percent={liveProgress?.paper_progress ?? progress.data.paper_progress ?? 0}/>
			<Button loading={progress.loading} disabled={workspace.offline} onClick={progress.reload}>刷新</Button>
		</Drawer>
		<Drawer title='阅卷设置' width={360} open={settingsOpen} onClose={() => setSettingsOpen(false)}>
			<Space direction='vertical' size={16} style={{width: '100%'}}>
				<label style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center'}}>
					<span>极速模式</span>
					<Switch checked={turboMode} onChange={checked => setTurboMode(checked)}/>
				</label>
				<label style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center'}}>
					<span>阅卷聊天室</span>
					<Switch
						checked={localChatEnabled && globalChatAvailable}
						disabled={!globalChatAvailable}
						onChange={checked => setLocalChatEnabled(checked)}
					/>
				</label>
				<label style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center'}}>
					<span>评分步长</span>
					<InputNumber aria-label='评分步进' min={0.01} max={50} step={0.5} value={step} onChange={n => setStep(n || 0.5)}/>
				</label>
				<div style={{
					display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8,
				}}>
					<span>分卡显示范围</span>
					<Space size={4}>
						<InputNumber aria-label='最低显示分' placeholder='0' min={0} max={effectivePoints || 100} value={rangeMin} onChange={n => setRangeMin(typeof n === 'number' ? n : null)} style={{width: 76}}/>
						<span>~</span>
						<InputNumber aria-label='最高显示分' placeholder={String(effectivePoints || 100)} min={0} max={effectivePoints || 100} value={rangeMax} onChange={n => setRangeMax(typeof n === 'number' ? n : null)} style={{width: 76}}/>
					</Space>
				</div>
				<Typography.Text type='secondary'>当前图像缩放：{Math.round(zoom * 100)}%</Typography.Text>
				{admin && group && subject && project && <Button href={examPath({
					projectId: project.id, subjectId: subject.id, gradeId: group.grade_id, groupId: group.id, section: 'marking',
				})}>阅卷分配</Button>}</Space>
		</Drawer>
		<MarkingExceptionReport taskId={reportTaskId} defaultCategory={reportQuickTrigger ? reviewExceptionOptions[0]?.value : undefined} quickSubmit={reportQuickTrigger} onClose={() => {
			setReportTaskId('');
			setReportQuickTrigger(false);
		}} onReported={showReported}
		beforeReport={() => settleReviewWrites(workspace.user.id)} afterClose={refocusScore}/>
		<FullSheetViewer taskId={task?.id || ''} open={fullSheetOpen} onClose={() => setFullSheetOpen(false)} afterClose={refocusScore}/>
		{chatFeatureActive && (
			<ReviewChatPanel
				open={chatOpen}
				onClose={() => setChatOpen(false)}
				templateId={templateId}
				questionId={questionId}
				questionLabel={effectiveLabel}
				currentUserId={workspace.user.id}
				settings={resolvedChatSetting}
				liveState={{
					taskId: task?.id || null,
					questionLabel: effectiveLabel,
					status: task ? (activeCardMeta ? 'reviewing' : 'marking') : 'idle',
					completedCount: Math.max(myCompleted, count),
					zoom,
					pan,
					inkEnhance,
					scoreText,
					scoreValue: value,
					subScores: splitValidation?.numeric ?? undefined,
					subScoresText: isSplit ? subScoresText : undefined,
				}}
				cursorRef={sharedCursorRef}
				onBadgeChange={handleChatBadgeChange}
				onSharingChange={setChatSharing}
			/>
		)}
		{flyingScores.map(item => (
			<div
				key={item.key}
				className='score-fly-chip'
				aria-hidden='true'
				style={{
					left: item.startX,
					top: item.startY,
					'--fx': `${item.dx}px`,
					'--fy': `${item.dy}px`,
					'--mx': `${item.midX}px`,
					'--my': `${item.midY}px`,
				} as CSSProperties}
			>
				{item.text}
			</div>
		))}
	</div>;
}
