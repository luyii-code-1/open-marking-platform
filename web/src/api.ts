import {resilientFetch} from './networkPolicy';
import {
	useCallback,
	useEffect,
	useRef,
	useState,
} from 'react';
import {beginMutation, hasPendingMutations, watchMutations} from './updatePolicy';
import {ResourceReads} from './resourceReads';
import {refreshResourceOnChange} from './resourceRefreshPolicy';
import {
	SharedSession,
	sessionEndedMessage,
	sessionKey,
	sessionNoticeKey,
	type SessionLease,
} from './sharedSession';
import {apiService} from './apiService';
import {refreshMaintenanceMode} from './maintenanceMode';

import type {QuestionNumber} from './questionNumbers';

export type {QuestionNumber};
export type Row = Record<string, any> & {id: string};
export type User = {id: string; username: string; name: string; role: string};
export type Region = {
	page: number;
	x: number;
	y: number;
	width: number;
	height: number;
	lines?: number;
	part_number?: QuestionNumber;
	print_part?: number;
	min_height?: number;
	anchor_page?: number;
	anchor_x?: number;
	anchor_y?: number;
	auto_split?: boolean;
	split_content?: boolean;
	total_height?: number;
	auto?: boolean;
	style?: 'line' | 'rich' | 'grid' | 'none' | string;
	line_fill?: boolean;
	line_spacing?: number;
	cell_size?: number;
	show_number?: boolean;
	note?: string;
	content_html?: string;
	image_asset_id?: string;
	image_height?: number;
	image_box?: ImageBox;
};
export type ScoringPoint = {id: string; label: string; max_points: number; step?: number};
export type ImageBox = {x: number; y: number; width: number; height: number};
export type FiducialMode = 'v4' | 'simple_5pt' | 'anchors';
export type PositioningMarker = {id: 'TL' | 'TR' | 'BR' | 'BL' | 'OR'; x_mm: number; y_mm: number; role: 'corner' | 'orientation'; size_mm?: number};
export type ExternalMode = 'blank' | 'completed';
export type ExternalAnchor = ImageBox & {pattern: string};
export type ExternalPage = {anchors: ExternalAnchor[]; candidate?: ImageBox[][]; absent?: ImageBox; redact_regions?: ImageBox[]; positioning_markers?: PositioningMarker[]};
export type ExternalSheet = {version: 1; mode: ExternalMode; pages: Record<string, ExternalPage>; fiducial_mode?: FiducialMode; positioning_mode?: FiducialMode; positioning_markers?: PositioningMarker[]};
export type PrintNote = Region & {id: string; html: string; overlay?: boolean};
export type ObjectiveGroup = {id: string; page: number; panel?: number; x: number; y: number; width: number; height: number; order?: 'column' | 'row'; columns?: number; note?: string; locked_regions?: boolean};
export type SubjectiveGroupItem = {number: QuestionNumber; points: number; label?: string};
export type QuestionPart = Pick<Question, 'number' | 'points' | 'print_label' | 'note' | 'show_number' | 'style' | 'lines' | 'cell_size' | 'content_html' | 'image_asset_id' | 'image_height' | 'image_box' | 'review_layout' | 'review_frames' | 'review_mode' | 'step' | 'threshold' | 'threshold_inclusive'>;
export type QuestionPrintPart = Pick<Question, 'print_label' | 'note' | 'show_number' | 'style' | 'lines' | 'cell_size' | 'content_html' | 'image_asset_id' | 'image_height' | 'image_box'>;
export type Question = {id: string; number: QuestionNumber; title?: string; note?: string; show_number?: boolean; group_mode?: 'single_box'; group_items?: SubjectiveGroupItem[]; scoring_points?: ScoringPoint[]; parts?: QuestionPart[]; print_label?: string; print_parts?: QuestionPrintPart[]; type: 'single' | 'multiple' | 'subjective'; options: number; answer: string[]; points: number; step?: number; regions: Region[]; rule: Record<string, unknown>; review_mode: 'single' | 'double'; review_layout?: 'stack' | 'paper'; review_frames?: Region[]; threshold: number; threshold_inclusive?: boolean; choice_group?: string; choice_style?: 'bracket' | 'compact'; shared_choice_frame?: boolean; style?: string; lines?: number; line_spacing?: number; line_fill?: boolean; cell_size?: number; content_html?: string; image_asset_id?: string; image_height?: number; image_box?: ImageBox; external_options?: ImageBox[]};
export type SubjectSectionKey = 'it' | 'gt';
export type SubjectSection = {key: SubjectSectionKey; label: string; question_numbers: QuestionNumber[]};
export type PaperFontFamily = 'Times New Roman' | 'OMP Serif' | 'OMP Sans';
export type TemplateTypography = {
	title_font?: PaperFontFamily;
	title_size?: number;
	subtitle_font?: PaperFontFamily;
	subtitle_size?: number;
	note_font?: PaperFontFamily;
	note_size?: number;
	objective_number_font?: PaperFontFamily;
	objective_number_size?: number;
	subjective_number_font?: PaperFontFamily;
	subjective_number_size?: number;
	subjective_font?: PaperFontFamily;
	subjective_size?: number;
	subjective_padding_x?: number;
};
export type Template = {id: string; group_id: string; name: string; subtitle?: string; font_size?: number; leading?: number; typography?: TemplateTypography; background_assets?: Record<string, string>; background_boxes?: Record<string, ImageBox>; paper: 'A3' | 'A4'; sheet_columns?: number; layout_version?: number; fiducial_mode?: FiducialMode; positioning_markers?: PositioningMarker[]; notice_template?: 'standard-v1' | 'none'; notice_layout?: number; print_style?: 'standard-v2'; column_frame?: boolean; uniform_subjective?: boolean; auto_subjective_layout?: boolean; auto_split_across_pages?: boolean; auto_forbidden_regions?: boolean; objective_groups?: ObjectiveGroup[]; print_notes?: PrintNote[]; forbidden_regions?: Region[]; sides: number; candidate_length: number; revision: number; draft_version?: number; scoring_revision?: number; status?: string; questions: Question[]; subject_sections?: SubjectSection[]; external_sheet?: ExternalSheet; external_trials?: Record<string, string>; statistics_sheet?: boolean; statistics_mode?: boolean; statistics_layout?: 1; candidate_enabled?: boolean; answers_deferred?: boolean; subjective_number_migrated?: number};
const session = new SharedSession(localStorage, sessionStorage);
const noticeListeners = new Set<(message: string) => void>();
let sessionNotice = (() => {
	try {
		return localStorage.getItem(sessionNoticeKey) || '';
	} catch {
		return '';
	}
})();
function emitSessionNotice() {
	for (const listener of noticeListeners) {
		listener(sessionNotice);
	}
}

export function setSessionNotice(value: string) {
	const next = value.trim();
	if (!next) {
		return;
	}

	sessionNotice = next;
	try {
		localStorage.setItem(sessionNoticeKey, next);
	} catch {}

	emitSessionNotice();
}

export function clearSessionNotice() {
	if (!sessionNotice) {
		try {
			localStorage.removeItem(sessionNoticeKey);
		} catch {}

		return;
	}

	sessionNotice = '';
	try {
		localStorage.removeItem(sessionNoticeKey);
	} catch {}

	emitSessionNotice();
}

export const currentSessionNotice = () => sessionNotice;
export function watchSessionNotice(listener: (message: string) => void) {
	noticeListeners.add(listener);
	return () => {
		noticeListeners.delete(listener);
	};
}

window.addEventListener('storage', event => {
	if (event.key === sessionKey || event.key === null) {
		session.refresh();
	}

	if (event.key === sessionNoticeKey || event.key === null) {
		let next = '';
		try {
			next = localStorage.getItem(sessionNoticeKey) || '';
		} catch {}

		if (next !== sessionNotice) {
			sessionNotice = next;
			emitSessionNotice();
		}
	}
});
export function setToken(value: string, lease?: SessionLease) {
	resourceReads.invalidate();
	if (value) {
		clearSessionNotice();
		session.login(value, lease);
	} else {
		session.clear();
	}
}

export const currentToken = () => session.token();
export const currentSession = () => session.snapshot();
export const watchSession = (listener: Parameters<SharedSession['subscribe']>[0]) => session.subscribe(listener);
export const updateSession = (token: string, lease: SessionLease) => session.update(token, lease);
export const clearSession = (expected?: string) => {
	const cleared = session.clear(expected);
	if (cleared) {
		resourceReads.invalidate();
	}

	return cleared;
};

export type AuthSession = SessionLease & {user: User; token?: string};

function expired(response: Response, path: string, authorization: string | null) {
	const publicAuth = path === '/auth/login' || path === '/auth/bootstrap' || path === '/auth/recovery-reset' || path.startsWith('/auth/passkeys/login/');
	if (response.status === 401 && !publicAuth && authorization?.startsWith('Bearer ')) {
		const sent = authorization.slice(7);
		const reason = response.headers?.get?.('X-OMP-Session-Ended');
		if (reason && session.token() === sent) {
			setSessionNotice(sessionEndedMessage(reason));
		}

		session.clear(sent);
	}
}

const resourceEvents = new EventTarget();
const resourceReads = new ResourceReads();
watchMutations(() => resourceReads.invalidate());

export type ClientLatencySnapshot = {lastMs: number | null; avgMs: number | null; updatedAt: number};
let clientLatency: ClientLatencySnapshot = {lastMs: null, avgMs: null, updatedAt: 0};
const latencyListeners = new Set<(snap: ClientLatencySnapshot) => void>();
export function getClientLatencySnapshot(): ClientLatencySnapshot {
	return clientLatency;
}

export function subscribeClientLatency(listener: (snap: ClientLatencySnapshot) => void) {
	latencyListeners.add(listener);
	return () => {
		latencyListeners.delete(listener);
	};
}

export function recordClientLatency(ms: number) {
	if (!Number.isFinite(ms) || ms < 0) {
		return;
	}

	const rounded = Math.max(1, Math.round(ms));
	const avg = clientLatency.avgMs === null ? rounded : Math.round((clientLatency.avgMs * 0.65) + (rounded * 0.35));
	clientLatency = {lastMs: rounded, avgMs: avg, updatedAt: Date.now()};
	for (const listener of latencyListeners) {
		listener(clientLatency);
	}
}

export function resetClientLatency() {
	if (clientLatency.lastMs === null && clientLatency.avgMs === null) {
		return;
	}

	clientLatency = {lastMs: null, avgMs: null, updatedAt: 0};
	for (const listener of latencyListeners) {
		listener(clientLatency);
	}
}

export type ChangeSource = 'local' | 'realtime';
export type ChangeEventDetail = {roots?: string[]; source: ChangeSource};
export function announceChanges(roots?: string[], options?: {source?: ChangeSource}) {
	const source: ChangeSource = options?.source ?? 'local';
	if (roots?.includes('review-progress')) {
		roots = [...new Set([...roots, 'review-task-progress', 'review-allocation-progress'])];
	}

	resourceReads.invalidate(roots);
	resourceEvents.dispatchEvent(new CustomEvent<ChangeEventDetail>('change', {detail: {roots, source}}));
}

export function watchChanges(callback: (roots?: string[], source?: ChangeSource) => void) {
	const handler = (event: Event) => {
		const detail = (event as CustomEvent<ChangeEventDetail | string[] | undefined>).detail;
		if (Array.isArray(detail) || detail === undefined) {
			callback(detail, 'local');
		} else {
			callback(detail.roots, detail.source);
		}
	};

	resourceEvents.addEventListener('change', handler);
	return () => resourceEvents.removeEventListener('change', handler);
}

export class ApiError extends Error {
	constructor(message: string, public status: number, public code: string | null = null) {
		super(message);
	}
}
async function apiFailure(response: Response, path: string, authorization: string | null) {
	const data = await response.json().catch(() => ({}));
	expired(response, path, authorization);
	return data?.detail;
}

export type ApiInit = RequestInit & {timeoutMs?: number};
export function apiResponse(path: string, init: ApiInit = {}) {
	const {timeoutMs, ...options} = init;
	const owner = currentToken();
	const headers = new Headers(options.headers);
	if (owner && !headers.has('Authorization')) {
		headers.set('Authorization', 'Bearer ' + owner);
	}

	if (options.body && !(options.body instanceof FormData)) {
		headers.set('Content-Type', 'application/json');
	}

	const authorization = headers.get('Authorization');
	const send = () => {
		const timeout = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
		const signal = timeout && options.signal ? AbortSignal.any([options.signal, timeout]) : options.signal || timeout;
		return resilientFetch(apiService(path, options.method?.toUpperCase()) + path, {...options, headers, signal});
	};

	return {response: send(), authorization};
}

function isBackgroundTelemetryPath(path: string): boolean {
	const clean = path.split('?')[0];
	return clean === '/auth/activity' || clean.startsWith('/telemetry/');
}

function readCacheTtlMs(path: string): number {
	const clean = path.split('?')[0];
	if (clean === '/public/site-title' || clean === '/review/offline-capabilities') {
		return 15000;
	}

	if (clean === '/grades' || clean === '/tags') {
		return 8000;
	}

	if (
		clean === '/groups' || clean === '/subjects' || clean === '/projects'
		|| clean === '/templates' || clean === '/classes' || clean === '/students'
		|| clean === '/assignments' || clean === '/site-messages/inbox'
		|| clean === '/teacher-templates/notifications' || clean === '/room-tags'
	) {
		return 4000;
	}

	return 0;
}

async function rawRequest<T = any>(path: string, init: ApiInit = {}): Promise<T> {
	const finish = isBackgroundTelemetryPath(path) ? () => {} : beginMutation(init.method);

	try {
		const call = apiResponse(path, init);
		const response = await call.response;
		if (!response.ok) {
			const errorCode = response.headers.get('X-OMP-Error-Code');
			if (errorCode === 'maintenance_mode') {
				void refreshMaintenanceMode();
			}

			const failure = await apiFailure(response, path, call.authorization);
			const detail = typeof failure === 'string' ? failure : JSON.stringify(failure);
			throw new ApiError(detail || `请求失败（${response.status}）`, response.status, errorCode);
		}

		if (response.status === 204) {
			return undefined as T;
		}

		return await response.json();
	} finally {
		finish();
	}
}

export async function request<T = any>(path: string, init: ApiInit = {}): Promise<T> {
	const method = (init.method || 'GET').toUpperCase();
	const coalescable = method === 'GET'
		&& !init.body
		&& !init.signal
		&& !init.headers
		&& init.cache !== 'no-store'
		&& !hasPendingMutations();
	if (coalescable) {
		return resourceReads.read(currentToken(), path, () => rawRequest<T>(path, init), false, readCacheTtlMs(path));
	}

	return rawRequest<T>(path, init);
}

export const send = <T = any>(path: string, value?: unknown, method = 'POST') => request<T>(path, {method, body: value === undefined ? undefined : JSON.stringify(value)});
export async function requestBlobWithHeaders(path: string, init: ApiInit = {}): Promise<{blob: Blob; headers: Headers}> {
	const finish = beginMutation(init.method);
	try {
		if ((!init.method || init.method === 'GET') && /^\/(?:pages\/[^/?]+\/image|analysis\/groups\/[^/?]+\/students\/[^/?]+\/answer-sheet\/pages\/[^/?]+)$/.test(path)) {
			try {
				const grant = await rawRequest<{direct_url?: string; sha256?: string; source_kind?: string}>(path + '?ticket=true', {...init, cache: 'no-store'});
				if (grant.direct_url && grant.sha256) {
					const direct = await fetch(grant.direct_url, {credentials: 'omit', referrerPolicy: 'no-referrer', signal: init.signal});
					if (direct.ok) {
						const blob = await direct.blob();
						const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
						if (Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('') === grant.sha256) {
							const headers = new Headers(direct.headers);
							if (grant.source_kind) {
								headers.set('X-OMP-Sheet-Source', grant.source_kind);
							}

							return {blob, headers};
						}
					}
				}
			} catch (error) {
				if (init.signal?.aborted) {
					throw error;
				}
			}
		}

		const call = apiResponse(path, {...init, cache: 'no-store'});
		const response = await call.response;
		if (!response.ok) {
			const detail = await apiFailure(response, path, call.authorization);
			throw new ApiError(typeof detail === 'string' ? detail : `请求失败（${response.status}）`, response.status, response.headers.get('X-OMP-Error-Code'));
		}

		return {blob: await response.blob(), headers: response.headers};
	} finally {
		finish();
	}
}

export async function requestBlob(path: string, init: ApiInit = {}): Promise<Blob> {
	return (await requestBlobWithHeaders(path, init)).blob;
}

export async function download(path: string, filename: string) {
	const url = URL.createObjectURL(await requestBlob(path));
	const anchor = document.createElement('a');
	anchor.href = url;
	anchor.download = filename;
	anchor.click();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function downloadArchive(identifier: string, filename: string) {
	const result = await send<{url: string}>(`/archives/${identifier}/download-link`);
	const link = document.createElement('a');
	link.href = result.url;
	link.download = filename;
	link.rel = 'noreferrer';
	link.click();
}

export const OVERVIEW_REFRESH_INTERVAL_MS = 5000;

export function isOverviewPath(path: string): boolean {
	const clean = path.split('?')[0];
	if (
		clean === '/dashboard'
		|| clean === '/workspace/activity'
		|| clean === '/teaching/my-workspace'
		|| clean === '/review-projects'
		|| clean === '/scanner/overview-24h'
		|| clean === '/system/load'
		|| clean === '/exam-catalog'
		|| clean === '/review-allocation-progress'
	) {
		return true;
	}

	if (clean.startsWith('/analysis/') || clean.startsWith('/statistics/')) {
		return true;
	}

	if (/^\/groups\/[^/]+\/(workflow|roster)$/.test(clean)) {
		return true;
	}

	if (/^\/projects\/[^/]+\/(status-overview|statistics)/.test(clean)) {
		return true;
	}

	return false;
}

export function useResource<T>(path: string | null, initial: T, options: {live?: boolean; timeoutMs?: number; minIntervalMs?: number} = {}) {
	const [data, setData] = useState<T>(initial),
		[loading, setLoading] = useState(false),
		[loaded, setLoaded] = useState(false),
		[error, setError] = useState('');
	const version = useRef(0),
		currentPath = useRef(path),
		initialData = useRef(initial);
	currentPath.current = path;
	const inFlight = useRef(false),
		lastStartedAt = useRef(0),
		trailingTimer = useRef<ReturnType<typeof setTimeout> | null>(null),
		pendingRefresh = useRef(false);
	const overviewInterval = options.minIntervalMs ?? (path && isOverviewPath(path) ? OVERVIEW_REFRESH_INTERVAL_MS : 0);
	const clearTrailing = useCallback(() => {
		if (trailingTimer.current) {
			clearTimeout(trailingTimer.current);
			trailingTimer.current = null;
		}
	}, []);
	const load = useCallback(async (refresh: boolean) => {
		if (!path) {
			return;
		}

		clearTrailing();
		pendingRefresh.current = false;
		lastStartedAt.current = Date.now();
		inFlight.current = true;
		const sequence = ++version.current;
		const owner = currentToken();
		const active = () => sequence === version.current && path === currentPath.current && currentToken() === owner;
		setLoading(true);
		setError('');
		try {
			const fetchData = () => rawRequest<T>(path, {timeoutMs: options.timeoutMs});
			const next = await (hasPendingMutations() ? fetchData() : resourceReads.read(owner, path, fetchData, refresh, readCacheTtlMs(path)));
			if (active()) {
				setData(next);
			}
		} catch (e) {
			if (active()) {
				setError(e instanceof Error ? e.message : '请求失败');
				if (e instanceof ApiError && [401, 403, 404].includes(e.status)) {
					setData(initialData.current);
				}
			}
		} finally {
			if (sequence === version.current) {
				inFlight.current = false;
			}

			if (active()) {
				setLoading(false);
				setLoaded(true);
			}
		}
	}, [path, options.timeoutMs, clearTrailing]);
	const scheduleThrottled = useCallback((refresh: boolean, minMs: number) => {
		if (!path) {
			return;
		}

		if (minMs <= 0) {
			void load(refresh);
			return;
		}

		const elapsed = Date.now() - lastStartedAt.current;
		if (!inFlight.current && elapsed >= minMs) {
			void load(refresh);
			return;
		}

		pendingRefresh.current = pendingRefresh.current || refresh;
		if (trailingTimer.current) {
			return;
		}

		const wait = Math.max(200, minMs - elapsed);
		trailingTimer.current = setTimeout(() => {
			trailingTimer.current = null;
			if (path !== currentPath.current) {
				return;
			}

			if (inFlight.current) {
				trailingTimer.current = setTimeout(() => {
					trailingTimer.current = null;
					if (path === currentPath.current) {
						void load(pendingRefresh.current);
					}
				}, Math.max(500, minMs));
				return;
			}

			void load(pendingRefresh.current);
		}, wait);
	}, [path, load]);
	const reload = useCallback(() => {
		if (overviewInterval > 0) {
			const elapsed = Date.now() - lastStartedAt.current;
			if (inFlight.current || elapsed < overviewInterval) {
				scheduleThrottled(true, overviewInterval);
				return Promise.resolve();
			}
		}

		return load(true);
	}, [load, overviewInterval, scheduleThrottled]);
	useEffect(() => {
		clearTrailing();
		lastStartedAt.current = 0;
		inFlight.current = false;
		setLoaded(false);
		if (!path) {
			setData(initialData.current);
			setLoading(false);
			setError('');
		} else {
			void load(false);
		}

		return () => {
			version.current++;
			clearTrailing();
		};
	}, [path, load, clearTrailing]);
	useEffect(() => watchChanges((roots, source) => {
		if (!path || !refreshResourceOnChange(path, source, options.live)) {
			return;
		}

		if (roots && !roots.includes(path.split('/')[1].split('?')[0])) {
			return;
		}

		const effectiveInterval = overviewInterval > 0
			? overviewInterval
			: (source === 'realtime' ? OVERVIEW_REFRESH_INTERVAL_MS : 0);
		if (effectiveInterval > 0) {
			scheduleThrottled(false, effectiveInterval);
		} else {
			void load(false);
		}
	}), [path, load, options.live, overviewInterval, scheduleThrottled]);
	return {
		data, loading, loaded, error, reload, setData,
	};
}

export function newQuestion(number: QuestionNumber): Question {
	return {
		id: crypto.randomUUID(), number, show_number: false, type: 'subjective', options: 4, answer: [], points: 10, style: 'line', line_fill: true, line_spacing: 8.5, lines: 5, regions: [], rule: {mode: 'exact'}, review_mode: 'single', threshold: 2, threshold_inclusive: false,
	};
}

export const describeStatus = (status?: string) => ({
	draft: '草稿', published: '已发布', active: '进行中', pending: '待处理', processed: '已处理', completed: '已完成', confirmed: '已确认', uploading: '上传中', front: '扫描采集中', back: '背面采集中', recognized: '已识读', quarantined: '待核查', needs_review: '待人工核对', excluded: '已排除', admitted: '已入库', paired: '已配对入库', frozen: '待核查', error: '异常', open: '待处理', resolved: '已解决', scored: '已评分', claimed: '评阅中', ready: '待评阅', archived: '已归档',
}[status || ''] || status || '—');
