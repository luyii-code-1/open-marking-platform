import {useEffect, useRef} from 'react';
import {
	ApiError,
	announceChanges,
	currentToken,
	recordClientLatency,
	request,
	resetClientLatency,
	setSessionNotice,
	updateSession,
	watchChanges,
	type AuthSession,
	type User,
} from './api';

export type LiveReviewProgress = {
	template_id: string;
	question_id: string;
	allocation_mode?: string;
	total_submissions: number;
	question_completed: number;
	question_in_progress?: number;
	question_progress: number;
	paper_progress?: number;
	pool_total?: number;
	pool_completed?: number;
	pool_pending?: number;
	pool_in_progress?: number;
	my_progress?: number;
	online_reviewers: number;
	online_in_progress: number;
	ts?: number;
};

type ReviewSubscription = {
	id: number;
	templateId: string;
	questionId: string;
	claimSession?: string;
	onUpdate: (data: LiveReviewProgress) => void;
	onStatus?: (connected: boolean) => void;
};

export type ChatSocketEvent = {
	type: string;
	[key: string]: any;
};

type ChatSocketSubscription = {
	id: number;
	onEvent: (event: ChatSocketEvent) => void;
	onReady?: (connected: boolean) => void;
};

let activeSocket: WebSocket | null = null;
let socketReady = false;
let nextSubId = 1;
const reviewSubscriptions = new Map<number, ReviewSubscription>();
const chatSubscriptions = new Map<number, ChatSocketSubscription>();
let lastSentScopeKey = '';
const WS_PING_INTERVAL_MS = 5000;
let pingSeq = 0;
let pendingPing: {id: number; sentAt: number} | null = null;

export function probeRealtimeLatency(): boolean {
	if (!activeSocket || !socketReady || activeSocket.readyState !== WebSocket.OPEN) {
		return false;
	}

	const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
	if (pendingPing && now - pendingPing.sentAt < 4000) {
		return false;
	}

	const id = ++pingSeq;
	pendingPing = {id, sentAt: now};
	try {
		activeSocket.send(JSON.stringify({type: 'ping', ts: id}));
		return true;
	} catch {
		pendingPing = null;
		return false;
	}
}

const CHAT_EVENT_TYPES = new Set([
	'chat_joined',
	'chat_denied',
	'chat_kicked',
	'chat_roster',
	'chat_message',
	'chat_rtc_signal',
	'chat_watch_request',
	'chat_watch_response',
	'chat_watch_revoked',
	'chat_screen_state',
	'chat_voice_chunk',
	'chat_settings_updated',
	'chat_watch_invite',
	'chat_watch_invite_response',
	'chat_screen_state_failed',
	'chat_voice_denied',
]);

export function sendChatSignal(payload: Record<string, unknown>): boolean {
	if (!activeSocket || !socketReady || activeSocket.readyState !== WebSocket.OPEN) {
		return false;
	}

	try {
		activeSocket.send(JSON.stringify(payload));
		return true;
	} catch {
		return false;
	}
}

export function subscribeChatSocket(
	onEvent: (event: ChatSocketEvent) => void,
	onReady?: (connected: boolean) => void,
) {
	const id = nextSubId++;
	chatSubscriptions.set(id, {id, onEvent, onReady});
	onReady?.(Boolean(activeSocket && socketReady && activeSocket.readyState === WebSocket.OPEN));
	return () => {
		chatSubscriptions.delete(id);
	};
}

function currentDesiredSubscription(): ReviewSubscription | null {
	let latest: ReviewSubscription | null = null;
	for (const sub of reviewSubscriptions.values()) {
		latest = sub;
	}

	return latest;
}

function sendReviewSubscriptionState(force = false) {
	if (!activeSocket || !socketReady || activeSocket.readyState !== WebSocket.OPEN) {
		return;
	}

	const desired = currentDesiredSubscription();
	const nextKey = desired ? `${desired.templateId}:${desired.questionId}:${desired.claimSession || ''}` : '';
	if (!force && nextKey === lastSentScopeKey) {
		return;
	}

	lastSentScopeKey = nextKey;
	try {
		if (desired) {
			activeSocket.send(JSON.stringify({
				type: 'subscribe_review',
				template_id: desired.templateId,
				question_id: desired.questionId,
				...(desired.claimSession ? {claim_session: desired.claimSession} : {}),
			}));
		} else {
			activeSocket.send('{"type":"unsubscribe_review"}');
		}
	} catch {}
}

function notifySubscriptionConnection(connected: boolean) {
	for (const sub of reviewSubscriptions.values()) {
		sub.onStatus?.(connected);
	}

	for (const sub of chatSubscriptions.values()) {
		sub.onReady?.(connected);
	}
}

export function subscribeReviewProgress(
	templateId: string,
	questionId: string,
	claimSession: string | undefined,
	onUpdate: (data: LiveReviewProgress) => void,
	onStatus?: (connected: boolean) => void,
) {
	const id = nextSubId++;
	reviewSubscriptions.set(id, {
		id, templateId, questionId, claimSession, onUpdate, onStatus,
	});
	onStatus?.(Boolean(activeSocket && socketReady && activeSocket.readyState === WebSocket.OPEN));
	sendReviewSubscriptionState();
	return () => {
		reviewSubscriptions.delete(id);
		sendReviewSubscriptionState();
	};
}

export function RealtimeStatus({user, onExpired, onProfile}: {user: User; onExpired: () => void; onProfile: (user: User) => void}) {
	const callbacks = useRef({onExpired, onProfile});
	callbacks.current = {onExpired, onProfile};
	useEffect(() => {
		let active = true;
		const token = currentToken();
		const unwatch = watchChanges(roots => {
			if (!roots || roots.includes('auth')) {
				void request<User>('/auth/me').then(value => {
					if (active && currentToken() === token) {
						callbacks.current.onProfile(value);
					}
				}).catch(() => {});
			}
		});
		return () => {
			active = false;
			unwatch();
		};
	}, []);
	useEffect(() => {
		let stopped = false,
			socket: WebSocket | null = null,
			retryTimer: ReturnType<typeof setTimeout> | undefined, flushTimer: ReturnType<typeof setTimeout> | undefined,
			pingTimer: ReturnType<typeof setInterval> | undefined,
			attempt = 0,
			all = false;
		const pending = new Set<string>();
		let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
		function stopPingLoop() {
			if (pingTimer && typeof clearInterval === 'function') {
				clearInterval(pingTimer);
				pingTimer = undefined;
			}

			pendingPing = null;
		}

		function startPingLoop() {
			stopPingLoop();
			if (!document.hidden) {
				probeRealtimeLatency();
			}

			if (typeof setInterval === 'function') {
				pingTimer = setInterval(() => {
					if (!stopped && !document.hidden && navigator.onLine) {
						probeRealtimeLatency();
					}
				}, WS_PING_INTERVAL_MS);
			}
		}

		function finishHandshake() {
			if (handshakeTimer) {
				clearTimeout(handshakeTimer);
			}

			handshakeTimer = undefined;
		}

		function flush() {
			flushTimer = undefined;
			if (stopped) {
				return;
			}

			announceChanges(all ? undefined : [...pending], {source: 'realtime'});
			pending.clear();
			all = false;
		}

		function changed(roots?: string[]) {
			if (!roots) {
				all = true;
			} else {
				roots.forEach(root => pending.add(root));
			}

			if (!flushTimer) {
				flushTimer = setTimeout(flush, 2500);
			}
		}

		function connect() {
			if (stopped || !currentToken() || socket) {
				return;
			}

			if (!navigator.onLine) {
				return;
			}

			const target = new URL('/api/v1/events', location.href);
			target.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
			const signedToken = currentToken(),
				active = new WebSocket(target.href);
			socket = active;
			handshakeTimer = setTimeout(() => {
				if (socket === active) {
					active.close();
				}
			}, 15000);
			active.onopen = () => {
				if (stopped || currentToken() !== signedToken) {
					active.close();
				} else {
					active.send(JSON.stringify({type: 'auth', token: signedToken}));
				}
			};

			active.onmessage = event => {
				if (stopped || socket !== active) {
					return;
				}

				let value: {type: string; roots?: string[]; reason?: string; detail?: string; data?: LiveReviewProgress; ts?: number};
				try {
					value = JSON.parse(event.data);
				} catch {
					return;
				}

				if (value.type === 'ready') {
					finishHandshake();
					attempt = 0;
					activeSocket = active;
					socketReady = true;
					lastSentScopeKey = '';
					notifySubscriptionConnection(true);
					sendReviewSubscriptionState(true);
					startPingLoop();
					changed();
				} else if (value.type === 'pong') {
					if (pendingPing && (value.ts === undefined || value.ts === pendingPing.id)) {
						const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
						recordClientLatency?.(now - pendingPing.sentAt);
						pendingPing = null;
					}
				} else if (value.type === 'review_progress' && value.data) {
					const payload = value.data;
					for (const sub of reviewSubscriptions.values()) {
						if (sub.templateId === payload.template_id && sub.questionId === payload.question_id) {
							sub.onUpdate(payload);
						}
					}
				} else if (CHAT_EVENT_TYPES.has(value.type)) {
					for (const sub of chatSubscriptions.values()) {
						sub.onEvent(value as ChatSocketEvent);
					}
				} else if (value.type === 'invalidate') {
					changed(value.roots);
				} else if (value.type === 'sync') {
					changed();
				} else if (value.type === 'ping') {
					active.send('{"type":"pong"}');
				} else if (value.type === 'session_ended') {
					if (currentToken() !== signedToken) {
						return;
					}

					stopped = true;
					setSessionNotice?.(value.detail || (value.reason === 'force_logout' ? '您的账号已被管理员强制下线，请重新登录' : '您的账号已在其他设备登录，当前登录已下线，请重新登录'));
					callbacks.current.onExpired();
				}
			};

			active.onclose = event => {
				if (stopped || socket !== active) {
					return;
				}

				finishHandshake();
				stopPingLoop();
				if (activeSocket === active) {
					activeSocket = null;
					socketReady = false;
					lastSentScopeKey = '';
					resetClientLatency?.();
					notifySubscriptionConnection(false);
				}

				socket = null;
				if (event.code === 4401) {
					if (currentToken() !== signedToken) {
						return;
					}

					void request<AuthSession>('/auth/session').then(value => {
						if (!stopped && currentToken() === signedToken) {
							updateSession(signedToken, value);
							callbacks.current.onProfile(value.user);
							retryTimer = setTimeout(connect, 1000);
						}
					}).catch(error => {
						if (stopped || (currentToken() && currentToken() !== signedToken)) {
							return;
						}

						if (error instanceof ApiError && error.status === 401) {
							stopped = true;
							callbacks.current.onExpired();
						} else {
							retryTimer = setTimeout(connect, 5000);
						}
					});
					return;
				}

				const delay = Math.min(60000, 1000 * (2 ** Math.min(attempt++, 5))) + (Math.random() * 500);
				retryTimer = setTimeout(connect, delay);
			};
		}

		function online() {
			if (retryTimer) {
				clearTimeout(retryTimer);
			}

			if (!socket || socket.readyState === WebSocket.CLOSED) {
				connect();
			}
		}

		function visibility() {
			if (document.visibilityState === 'visible') {
				changed();
				online();
				probeRealtimeLatency();
			}
		}

		window.addEventListener('online', online);
		document.addEventListener('visibilitychange', visibility);
		retryTimer = setTimeout(connect, Math.random() * 750);
		return () => {
			stopped = true;
			finishHandshake();
			stopPingLoop();
			if (retryTimer) {
				clearTimeout(retryTimer);
			}

			if (flushTimer) {
				clearTimeout(flushTimer);
			}

			window.removeEventListener('online', online);
			document.removeEventListener('visibilitychange', visibility);
			if (socket && socket.readyState < WebSocket.CLOSING) {
				socket.close();
			}

			if (activeSocket === socket) {
				activeSocket = null;
				socketReady = false;
				lastSentScopeKey = '';
				resetClientLatency?.();
				notifySubscriptionConnection(false);
			}
		};
	}, [user.id]);
	return null;
}
