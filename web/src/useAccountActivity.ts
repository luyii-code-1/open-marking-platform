import {useEffect, useRef} from 'react';
import {activityPage} from './activityPage';
import {currentToken} from './api';
import type {Location} from './examNavigation';
import {resolvePostLoginHash, type Platform} from './mobilePlatform';

const interactionEvents = ['pointerdown', 'pointerup', 'keydown', 'input', 'change', 'click', 'wheel', 'touchend'];
const idleAfter = 90_000;
type State = 'visible' | 'hidden' | 'closed';

// A duplicate tab can inherit sessionStorage. Keep both identifiers in document memory.
let tab = '';
let sequence = 0;
function uuid() {
	if (typeof crypto.randomUUID === 'function') {
		return crypto.randomUUID();
	}

	const bytes = crypto.getRandomValues(new Uint8Array(16));
	bytes[6] = (bytes[6] & 15) | 64;
	bytes[8] = (bytes[8] & 63) | 128;
	const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
	return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export function useAccountActivity(token: string, role: string, location: Location, platform: Platform) {
	const input = useRef<{token: string; at: number | null} | null>(null);
	const hash = window.location.hash;
	const settled = !!token && resolvePostLoginHash(hash, role, platform) === hash;

	useEffect(() => {
		if (!token) {
			input.current = null;
			return;
		}

		if (!settled || currentToken() !== token) {
			return;
		}

		if (input.current?.token !== token) {
			input.current = {token, at: null};
		}

		const lastInput = input.current;
		const {view, refs} = activityPage(location, role, platform);
		tab ||= uuid();
		const visit = uuid();
		let sent: State | undefined;
		let suspended = false;

		const visible = () => document.visibilityState === 'visible';
		const connected = () => navigator.onLine && currentToken() === token;
		function report(state: State, force = false) {
			if (!connected() || (!force && state === sent)) {
				return;
			}

			sent = state;
			const elapsed = lastInput.at === null ? null : Date.now() - lastInput.at;
			const idle_ms = elapsed !== null && elapsed >= 0 && elapsed < 12 * 3600_000 ? elapsed : null;
			const pwa = !!window.matchMedia?.('(display-mode: standalone)').matches
				|| (navigator as Navigator & {standalone?: boolean}).standalone === true;
			// Presence must never renew the login lease, replay writes or end an active session.
			void fetch('/api/v1/telemetry/activity', {
				method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', referrerPolicy: 'origin',
				keepalive: true, cache: 'no-store', signal: AbortSignal.timeout(5000),
				headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'},
				body: JSON.stringify({
					tab, visit, seq: ++sequence, view, refs, platform, pwa, state, idle_ms,
				}),
			}).catch(() => {});
		}

		function interact(event: Event) {
			if (!event.isTrusted || suspended || !visible() || !connected()) {
				return;
			}

			const now = Date.now();
			const resume = lastInput.at === null || now - lastInput.at >= idleAfter;
			lastInput.at = now;
			if (resume) {
				report('visible', true);
			}
		}

		function visibility() {
			if (!suspended) {
				report(visible() ? 'visible' : 'hidden');
			}
		}

		function heartbeat() {
			if (!suspended) {
				report(visible() ? 'visible' : 'hidden', true);
			}
		}

		function hide() {
			suspended = true;
			report('closed');
		}

		function show() {
			suspended = false;
			visibility();
		}

		// Defer the first event so redirects and StrictMode's discarded mount leave no visit.
		const start = window.setTimeout(visibility, 0);
		const timer = window.setInterval(heartbeat, 30_000);
		for (const name of interactionEvents) {
			document.addEventListener(name, interact, {capture: true, passive: true});
		}

		document.addEventListener('visibilitychange', visibility);
		window.addEventListener('online', heartbeat);
		window.addEventListener('pagehide', hide);
		window.addEventListener('pageshow', show);
		return () => {
			window.clearTimeout(start);
			window.clearInterval(timer);
			for (const name of interactionEvents) {
				document.removeEventListener(name, interact, true);
			}

			document.removeEventListener('visibilitychange', visibility);
			window.removeEventListener('online', heartbeat);
			window.removeEventListener('pagehide', hide);
			window.removeEventListener('pageshow', show);
		};
	}, [token, role, location, platform, settled]);
}
