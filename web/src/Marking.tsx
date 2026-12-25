import {ReviewProgressBar} from './ReviewProgressBar';
import {bjtDateTime} from './beijingTime';
import {examPath} from './examNavigation';
import {questionLabel} from './mergeQuestions';
import {ReviewImage} from './ReviewImage';
import {loadReviewSheet} from './reviewImages';
import {
	ArrowLeftOutlined,
	ArrowRightOutlined,
	HistoryOutlined,
	MoreOutlined,
	SettingOutlined,
	BarChartOutlined,
	ReloadOutlined,
	ZoomInOutlined,
	ZoomOutOutlined,
} from '@ant-design/icons';
import {Button} from './Button';
import {useAction} from './useAction';
import {
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from 'react';
import {
	Alert,
	App,
	Checkbox,
	Drawer,
	Dropdown,
	Empty,
	Input,
	InputNumber,
	Modal,
	Progress,
	Select,
	Space,
	Spin,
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

const MARKING_ZOOM_KEY = 'omp-marking-zoom';
const MARKING_STEP_KEY = 'omp-marking-step';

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
	const [scoreText, setScoreText] = useState(''),
		[scoreError, setScoreError] = useState('');
	const [subScoresText, setSubScoresText] = useState<Record<string, string>>({});
	const [quickMarking, setQuickMarking] = useState(() => {
		try {
			return localStorage.getItem('omp-quick-marking') === 'true';
		} catch {
			return false;
		}
	});
	const quickTimerRef = useRef<number | null>(null);
	function clearQuickTimer() {
		if (quickTimerRef.current !== null) {
			window.clearTimeout(quickTimerRef.current);
			quickTimerRef.current = null;
		}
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
		[osd, setOsd] = useState<{text: string} | null>(null);
	const [zoom, setZoomState] = useState<number>(readSavedMarkingZoom),
		[contrast, setContrast] = useState(1);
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
			try {
				localStorage.setItem(MARKING_ZOOM_KEY, String(clamped));
			} catch {}

			return clamped;
		});
	}

	const started = useRef(Date.now()),
		[count, setCount] = useState(0),
		[seconds, setSeconds] = useState(0),
		{message, modal} = App.useApp();
	const historyVersion = useRef(0),
		historyContext = useRef('');
	historyContext.current = `${templateId}:${questionId}`;
	const progress = useResource<Row>(templateId && questionId ? `/review-progress?template_id=${templateId}&question_id=${questionId}` : null, {} as Row);
	useEffect(() => {
		if (groupId && !templateId) {
			const published = templates.data.find(t => t.id === groups.data.find(g => g.id === groupId)?.template_id);
			if (published) {
				setTemplateId(published.id);
			}
		}
	}, [groupId, templateId, templateResource.data, groups.data]);
	const [reportedRecord, setReportedRecord] = useState<ReviewRecord | null>(null);
	const reported = task?.status === 'reported';
	const record = workspace.records.find(r => r.task.id === task?.id) || (reported ? reportedRecord : null);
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
	const lease = useReviewLease(workspace.user.id, templateId, questionId, workspace.records);
	async function leave() {
		try {
			await lease.release();
			onExit?.(subject?.project_id || record?.template.project_id || initialProjectId);
		} catch (failure) {
			setError((failure as Error).message);
		}
	}

	const [saveState, setSaveState] = useState(''),
		saveVersion = useRef(0),
		restored = useRef(false),
		submitted = useRef<string | null>(null);
	const displayedDraft = useRef<ReviewRecord | null>(null);
	const ahead = useRef<{from: string; work: Promise<ReviewRecord | null>} | null>(null);
	const locked = busy || workspace.updateLocked || !!workspace.storageError;
	const editable = record?.status === 'draft' && !locked && !published && !reported;
	const reportable = !!record && !locked && !published && !reported && ['draft', 'confirmed'].includes(record.status);
	const pageRef = useRef<HTMLDivElement>(null),
		scoreRef = useRef<HTMLDivElement>(null);
	const [historyOpen, setHistoryOpen] = useState(false),
		[settingsOpen, setSettingsOpen] = useState(false),
		[progressOpen, setProgressOpen] = useState(false),
		[fullSheetOpen, setFullSheetOpen] = useState(false);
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
		if (!editable || overlayOpen) {
			return;
		}

		const frame = requestAnimationFrame(() => focusScoreInput(scoreRef.current));
		return () => cancelAnimationFrame(frame);
	}, [task?.id, editable, overlayOpen]);
	useUnsavedChanges(!reported && (saveState === '正在保存本地草稿' || saveState === '本地保存失败' || (record?.status === 'draft' && scoreText !== String(record.task.score ?? ''))));
	function showRecord(row: ReviewRecord) {
		displayedDraft.current = row.status === 'draft' ? row : null;
		++saveVersion.current;
		submitted.current = null;
		started.current = Date.now();
		setTemplateId(row.template.id);
		setQuestionId(row.question.id);
		setTask(row.task);
		setReportedRecord(null);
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

		void progress.reload();
		if (automatic && !workspace.offline && !published) {
			setOsd({text: '已挂起异常卷'});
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
	useEffect(() => {
		historyVersion.current++;
		setHistory([]);
		setError('');
	}, [templateId, questionId]);
	useEffect(() => {
		if (!osd) {
			return;
		}

		const timer = setTimeout(() => setOsd(null), 1000);
		return () => clearTimeout(timer);
	}, [osd]);
	async function cacheTask(row: Row) {
		if (!template) {
			throw new Error('题卡配置不可用');
		}

		const selected = template.questions.find(q => q.id === row.question_id);
		if (!selected) {
			throw new Error('题目配置不可用');
		}

		const sheet = await loadReviewSheet(row.id);
		return cacheReview(workspace.user.id, row, {
			id: template.id, name: template.name, group_id: template.group_id, revision: template.revision,
			project_id: subject?.project_id || initialProjectId, project_name: project?.name, subject_name: subject?.name, exam_status: project?.exam_status,
		}, selected, new Blob([]), sheet);
	}

	async function openTask(row: Row) {
		showRecord(await cacheTask(row));
	}

	async function availableTask(from?: string, startRegrade = false): Promise<ReviewRecord | null> {
		const local = (await listReviews(workspace.user.id)).filter(r => r.template.id === templateId && r.question.id === questionId);
		const drafts = local.filter(r => r.status === 'draft' && r.task.id !== from && (hasUnsentReview(r) || workspace.offline || r.task.status !== 'claimed' || r.task.expires_at * 1000 > Date.now()));
		const cached = drafts.find(hasUnsentReview) || drafts.at(-1);
		if (!startRegrade && cached && hasUnsentReview(cached)) {
			return cached;
		}

		if (workspace.offline || !navigator.onLine) {
			return startRegrade ? null : cached || null;
		}

		const held = local.filter(r => r.operation).map(r => r.task.id);
		if (from && !held.includes(from)) {
			held.push(from);
		}

		let row: Row | null;
		try {
			row = await lease.claim({template_id: templateId, question_id: questionId, pending_task_ids: held});
		} catch (error) {
			if (!startRegrade && cached && (!(error instanceof ApiError) || error.status === 403)) {
				return cached;
			}

			throw error;
		}

		if (!row || held.includes(row.id)) {
			return null;
		}

		const saved = await cacheTask(row);
		if (saved.status !== 'draft') {
			return null;
		}

		return row.regrading ? {...saved, task: {...saved.task, regrading: true}} : saved;
	}

	useEffect(() => {
		if (progress.data.allocation_mode === 'free' || task?.allocation_mode === 'free' || published || !task || !record || record.status !== 'draft' || !automatic || workspace.offline || workspace.updateLocked
			|| (task.status !== 'claimed' && !task.regrading)) {
			return;
		}

		const from = task.id;
		// A cancelled or failed preload is retried through the ordinary claim action.
		const timer = setTimeout(() => {
			const work = availableTask(from);
			ahead.current = {from, work};
			void work.catch(() => {
				if (ahead.current?.work === work) {
					ahead.current = null;
				}
			});
		}, 0);
		return () => clearTimeout(timer);
	}, [task?.id, record?.status, automatic, workspace.offline, workspace.updateLocked, published, progress.data.allocation_mode, task?.allocation_mode]);
	async function advance(from?: string, afterSkip = false) {
		const prepared = from && ahead.current?.from === from ? ahead.current.work : null;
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
	}, [task?.id, quickMarking]);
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
				setSaveState('本地草稿已保存');
			}
		}).catch(e => {
			if (version === saveVersion.current) {
				setSaveState(e instanceof ReviewStateError ? '' : '本地保存失败');
				setError((e as Error).message);
			}
		});
		if (quickMarking && raw && !isExceptionScoreInput(text) && !errText && score !== null) {
			if (opts?.immediate) {
				void submit({scoreText: text});
			} else {
				quickTimerRef.current = window.setTimeout(() => {
					quickTimerRef.current = null;
					void submit({scoreText: text});
				}, 1000);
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
				setSaveState('本地草稿已保存');
			}
		}).catch(e => {
			if (version === saveVersion.current) {
				setSaveState(e instanceof ReviewStateError ? '' : '本地保存失败');
				setError((e as Error).message);
			}
		});
		if (quickMarking && check.valid && !check.exceptionTriggered && check.total !== null) {
			if (opts?.immediate) {
				void submit({subScoresText: nextSub});
			} else {
				quickTimerRef.current = window.setTimeout(() => {
					quickTimerRef.current = null;
					void submit({subScoresText: nextSub});
				}, 1000);
			}
		} else if (quickMarking && opts?.immediate) {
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

		await action.run('score', async () => {
			setError('');
			try {
				await enqueueReview(workspace.user.id, task.id, finalValue!, task.score_revision ?? 0, numericSub);
				submitted.current = task.id;
				setSaveState('');
				setOsd({text: `评分：${finalValue}分`});
				setCount(n => n + 1);
				const elapsed = (Date.now() - started.current) / 1000;
				setSeconds(n => n + elapsed);
				void workspace.sync();
				if (automatic) {
					await advance(task.id);
				}
			} catch (e) {
				setError((e as Error).message);
			}
		});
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

			ahead.current = null;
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
	useReviewPoolArrival(`${templateId}:${questionId}`, progress.data, !task && !busy && automatic && workspace.ready && !workspace.offline && !published, next);
	useEffect(() => watchChanges(roots => {
		if (templateId && questionId && historyOpen && (!roots || roots.includes('tasks'))) {
			void loadHistory();
		}
	}), [templateId, questionId, historyOpen]);
	useEffect(() => watchChanges(roots => {
		if (!roots || roots.includes('assignments')) {
			ahead.current = null;
		}

		if (roots && roots.includes('review-results') && !roots.includes('review-progress') && templateId && questionId && !workspace.offline && !progressLoadingRef.current) {
			void progress.reload();
		}
	}), [templateId, questionId, workspace.offline, progress.reload]);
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
		ahead.current = null;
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

	const origin = [project?.name, subject?.name, group?.grade_name, group?.name, template?.name].filter(Boolean).join(' / ');
	const myCompleted = progress.data.my_completed ?? 0,
		myTotal = progress.data.my_total ?? 0;
	const isFreeMode = progress.data.allocation_mode === 'free';
	const poolCompleted = progress.data.pool_completed ?? 0,
		poolTotal = progress.data.pool_total ?? 0,
		poolPending = progress.data.pool_pending ?? 0;
	const myProgress = progress.data.my_progress ?? 0;
	const fmtAvg = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v.toFixed(2) : '—';
	const myAvg = fmtAvg(progress.data.my_average),
		overallAvg = fmtAvg(progress.data.overall_average);
	function openHistory() {
		setHistoryOpen(true);
		void loadHistory();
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
					await openTask(await request<Row>(`/tasks/${row.id}`));
				} else {
					message.info('已到最早一份评分');
				}
			} catch (e) {
				setError((e as Error).message);
			}
		});
	}

	return <div ref={pageRef} className='marking-page'>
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
			<Space size={4} wrap>
				<WorkspaceNotificationButton compact onlyWhenActive/>
				{onExit && <Button onClick={leave}>退出阅卷</Button>}<Button icon={<HistoryOutlined/>} disabled={!question || workspace.offline || locked} onClick={openHistory}>{published ? '评分记录' : '历史'}</Button>
				<Button icon={<BarChartOutlined/>} disabled={!question} onClick={() => setProgressOpen(true)}>进度</Button>
				{task && question && <Dropdown disabled={!task || workspace.offline} menu={{
					items: [
						{key: 'full-sheet', label: '查看全卷', onClick: () => setFullSheetOpen(true)},
						{
							key: 'report-exception', label: '报告异常卷', disabled: !reportable, onClick: () => {
								setReportQuickTrigger(false);
								setReportTaskId(task.id);
							},
						},
					],
				}}><Button icon={<MoreOutlined/>} disabled={!task || workspace.offline}>更多</Button></Dropdown>}
				<Button icon={<SettingOutlined/>} onClick={() => setSettingsOpen(true)}>设置</Button>
			</Space>
		</header>
		<div className='marking-notices'>
			<ErrorNotice error={error || workspace.storageError || (workspace.offline ? '' : templates.error || assignments.error)} />
			{published && <Alert type='warning' showIcon message='成绩已锁定：题卡成绩已发布，教师端不可改回评；如需更正评分，请联系管理员在成绩页发起成绩复核。'/>}
			{reopened && <Alert type='info' showIcon message='复核中 · 可回评：管理员已发起成绩复核，当前可继续评分、回评历史作答或从此处重阅。'/>}
			{workspace.offline && <Alert type='info' showIcon message='离线评阅：评分保存在本机，恢复连接后上传。'/>}
		</div>
		<div className='marking-context'><span title={origin}>{origin || '请选择阅卷任务'}{question && ` / 第 ${effectiveLabel} 题`}{task?.grade_name && ` · ${task.grade_name}`}{task?.room_tags?.length ? ` · ${task.room_tags.map((t: Row) => t.label || t.name).join('、')}` : ''}</span>{activeSection && <Tag color={activeSection.key === 'it' ? 'blue' : 'cyan'}>{activeSection.label}</Tag>}{published && <Tag color='red'>成绩已锁定</Tag>}{reopened && <Tag color='blue'>复核中 · 可回评</Tag>}{task?.review_role === 'arbitration' && <Tag color='orange'>仲裁</Tag>}{isSplit && <Tag color='cyan'>分项给分</Tag>}{record?.status === 'draft' && saveState && <Tag>{saveState}</Tag>}</div>

		{task && question
			? <main className='marking-layout'>
				<section className='marking-image-panel' aria-label='作答图像区'>
					<div className='marking-image-toolbar'><strong>第 {effectiveLabel} 题</strong><Space size={4}>
						<Button type='text' aria-label='缩小作答' icon={<ZoomOutOutlined/>} onClick={() => {
							updateZoom(z => z - 0.25);
							refocusScore();
						}}/>
						<Button type='text' title='复位为 100%（全局保存当前缩放）' onClick={() => {
							updateZoom(1);
							setPan({x: 0, y: 0});
							refocusScore();
						}}>{Math.round(zoom * 100)}%</Button>
						<Button type='text' aria-label='放大作答' icon={<ZoomInOutlined/>} onClick={() => {
							updateZoom(z => z + 0.25);
							refocusScore();
						}}/>
						<Checkbox checked={contrast > 1} onChange={e => {
							setContrast(e.target.checked ? 1.5 : 1);
							refocusScore();
						}}>优化显示</Checkbox>
					</Space></div>
					<div className='answer-viewport' onPointerDown={e => {
						drag.current = {
							x: e.clientX, y: e.clientY, px: pan.x, py: pan.y,
						};
						e.currentTarget.setPointerCapture(e.pointerId);
					}} onPointerMove={e => {
						const d = drag.current;
						if (d) {
							setPan({x: d.px + e.clientX - d.x, y: d.py + e.clientY - d.y});
						}
					}} onPointerUp={() => {
						drag.current = null;
						refocusScore();
					}} onPointerCancel={() => drag.current = null}>
						{record ? <ReviewImage sheet={record.sheet} image={record.image} style={{transform: `translate(${pan.x}px,${pan.y}px) scale(${zoom})`, filter: `contrast(${contrast})`}}/> : <Empty description='正在准备题图'/>}
					</div>
				</section>
				<aside className='marking-score-panel' aria-label='评分板'>
					<div className='marking-score-heading'><strong>评分板</strong><span>{effectiveReviewMode === 'double' ? '双评盲评' : '单评'} · 满分 {effectivePoints}</span>{reported && <Tag color='orange'>已报告异常</Tag>}{published && <Tag color='red'>成绩已锁定</Tag>}{reopened && <Tag color='blue'>复核中 · 可回评</Tag>}{task.regrading && <Tag color='orange'>重阅</Tag>}</div>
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
												</div>
											);
										})}
									</Space>
									<div id='marking-score-hint' className={published || scoreError || skipWarn ? 'marking-score-hint error' : 'marking-score-hint'} role={scoreError || skipWarn ? 'alert' : undefined}>
										{reported ? '等待核查' : published ? '成绩已锁定，不可修改评分或回评' : scoreError || (skipWarn ? '再次点下一份可跳过当前作答' : '选择或输入各分项分数，末项按 Enter 提交')}
									</div>
								</div>
							)
							: (
								<div className='marking-score-entry' ref={scoreRef}>
									<label htmlFor='marking-score'>给分 {!reported && <span>Enter 提交</span>}</label>
									<Input id='marking-score' aria-label='给分' aria-describedby='marking-score-hint' aria-invalid={!!scoreError || skipWarn}
										readOnly={!editable} status={scoreError || skipWarn ? 'error' : undefined} size='large' inputMode='decimal' autoComplete='off'
										value={scoreText} onChange={e => editScore(e.target.value)} onPressEnter={e => {
											e.preventDefault();
											if (!e.nativeEvent.isComposing && !e.repeat) {
												void submit();
											}
										}}/>
									<div id='marking-score-hint' className={published || scoreError || skipWarn ? 'marking-score-hint error' : 'marking-score-hint'} role={scoreError || skipWarn ? 'alert' : undefined}>{reported ? '等待核查' : published ? '成绩已锁定，不可修改评分或回评' : scoreError || (skipWarn ? '再次点下一份可跳过当前作答' : '输入分数或选择预设，然后按 Enter')}</div>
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
							return (
								<>
									<div style={{
										display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 4, fontSize: 12, padding: '4px 6px', background: '#f8fafc', borderRadius: 6, border: '1px solid #e2e8f0',
									}}>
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
												style={{width: 62}}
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
												style={{width: 56}}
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
												style={{width: 56}}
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
									<div className='score-presets' aria-label={`预设分值（共 ${allPointsInRange.length} 项）`}>
										{allPointsInRange.map(n => (
											<Button
												key={n}
												type={activeVal === n ? 'primary' : 'default'}
												disabled={!editable}
												onClick={() => {
													if (activeItem) {
														editSplitScore(activeItem.id, String(n), {immediate: true});
														if (!quickMarking) {
															const el = document.getElementById(`marking-split-${activeItem.id}`) as HTMLInputElement | null;
															el?.focus();
														}
													} else {
														editScore(String(n), {immediate: true});
														if (!quickMarking) {
															refocusScore();
														}
													}
												}}
											>
												{n}
											</Button>
										))}
									</div>
									<Space direction='vertical' size={4}>
										<Checkbox checked={automatic} onChange={e => {
											setAutomatic(e.target.checked);
											refocusScore();
										}}>评分后自动下一份</Checkbox>
										<Checkbox checked={quickMarking} onChange={e => {
											const nextVal = e.target.checked;
											setQuickMarking(nextVal);
											try {
												localStorage.setItem('omp-quick-marking', String(nextVal));
											} catch {}

											refocusScore();
										}}>快速阅卷（点分卡即提交 / 输完 1 秒提交）</Checkbox>
									</Space>
									<Button className='marking-submit' block type='primary' size='large' disabled={!editable} loading={action.pending === 'score'} onClick={() => void submit()}>评分 / Enter</Button>
								</>
							);
						})()}
						<div className='marking-page-actions'>
							<Button icon={<ArrowLeftOutlined/>} disabled={published || locked || workspace.offline || record?.status === 'queued' || record?.status === 'conflict'} loading={action.pending === 'previous'} onClick={previous}>上一份</Button>
							<Button type={reported ? 'primary' : 'default'} icon={<ArrowRightOutlined/>} disabled={published || locked || (workspace.offline && editable)} loading={action.pending === 'skip' || action.pending === 'claim'} onClick={() => !reported && record?.status === 'draft' ? skip() : next()}>下一份</Button>
						</div>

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
		{osd && <div className='score-osd' role='status'>{osd.text}</div>}
		<footer className='marking-progress-footer'>
			<div className='marking-progress-summary'>
				{isFreeMode
					? <strong>自由模式 · 总池进度 <b>{poolCompleted}</b> / {poolTotal} 份（我已批 {myCompleted} 份，余 {poolPending}）</strong>
					: <strong>任务模式 · 本题全员进度 <b>{progress.data.question_completed || 0}</b> / {progress.data.total_submissions || 0} 份（我已批 {myCompleted} / {myTotal}）</strong>}
				<span>{isFreeMode ? myProgress : progress.data.question_progress || 0}%</span>
			</div>
			<ReviewProgressBar total={isFreeMode ? poolTotal : progress.data.total_submissions || 0}
				done={isFreeMode ? poolCompleted : progress.data.question_completed || 0}
				active={isFreeMode ? progress.data.pool_in_progress : progress.data.question_in_progress}/>
			<div className='marking-session'><span>本次完成 {count} 份 · 平均 {count ? (seconds / count).toFixed(1) : '—'} 秒/份 · 平均分(我/全体) {myAvg} / {overallAvg}</span><Button size='small' type='text' icon={<ReloadOutlined/>} loading={progress.loading} disabled={!question || workspace.offline} onClick={progress.reload}>刷新进度</Button></div>
			<div ref={workspace.setQueueTarget} className='marking-queue-slot'/>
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
				{published && <Alert type='warning' showIcon style={{marginBottom: 12}} message='成绩已锁定' description='题卡成绩已发布，教师端不可改回评。如需更正评分，请联系系统管理员，在该题卡的「成绩」中发起复核。'/>}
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
			<p>正在评阅 {progress.data.my_in_progress || 0} · 待重阅 {progress.data.my_regrade_pending || 0} · 本题作答 {progress.data.total_submissions || 0}</p>
			<p>平均分（我 / 全体）：<strong>{myAvg}</strong>（{progress.data.my_scored_count ?? 0} 份） / <strong>{overallAvg}</strong>（{progress.data.overall_scored_count ?? 0} 份）</p>
			<p>{isFreeMode ? '共享池进度' : '我的进度'}</p><Progress percent={myProgress}/><p>本题全员进度</p><Progress percent={progress.data.question_progress || 0}/><p>本卷全员进度</p><Progress percent={progress.data.paper_progress || 0}/>
			<Button loading={progress.loading} disabled={workspace.offline} onClick={progress.reload}>刷新</Button>
		</Drawer>
		<Drawer title='阅卷设置' width={360} open={settingsOpen} onClose={() => setSettingsOpen(false)}>
			<Space direction='vertical' size={16} style={{width: '100%'}}>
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
				<Typography.Text type='secondary'>范围内所有合法分数点将全部展示，不自动截断；图像缩放倍率（当前 {Math.round(zoom * 100)}%）已全局自动记忆，切换下一份或下一题均保持不变。</Typography.Text>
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
	</div>;
}
