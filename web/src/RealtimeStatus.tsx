import {useEffect, useRef} from 'react';
import {
	ApiError,
	announceChanges,
	currentToken,
	request,
	setSessionNotice,
	updateSession,
	watchChanges,
	type AuthSession,
	type User,
} from './api';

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
			attempt = 0,
			all = false;
		const pending = new Set<string>();
		let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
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

				let value: {type: string; roots?: string[]; reason?: string; detail?: string};
				try {
					value = JSON.parse(event.data);
				} catch {
					return;
				}

				if (value.type === 'ready') {
					finishHandshake();
					attempt = 0;
					changed();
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
			}
		}

		window.addEventListener('online', online);
		document.addEventListener('visibilitychange', visibility);
		retryTimer = setTimeout(connect, Math.random() * 750);
		return () => {
			stopped = true;
			finishHandshake();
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
		};
	}, [user.id]);
	return null;
}
