import type {Row} from './api';

// The old, browser-wide list has no owner and cannot be attributed to a login.
export function dismissalStorageKey(userId: string) {
	return `omp-dismissed-notifications:${userId}`;
}

export function readDismissals(storageKey: string): Set<string> {
	try {
		const saved = JSON.parse(localStorage.getItem(storageKey) || '[]');
		if (Array.isArray(saved)) {
			return new Set(saved.filter(key => typeof key === 'string'));
		}
	} catch {}

	return new Set();
}

export function noticeKey(item: Row): string {
	// Older API responses can arrive while the services are being upgraded.
	return item.notice_key || `${item.kind}:${item.id}:${item.status}:${item.attempts ?? 0}`;
}

export function visibleNotices(jobs: Row[], templates: Row[], incident: string, dismissed: Set<string>) {
	const visible = (item: Row) => !dismissed.has(noticeKey(item));
	const visibleJobs = jobs.filter(visible).sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
	const templateNotices = templates.filter(visible);
	const slowKey = incident && !dismissed.has(incident) ? incident : '';
	const keys = [...visibleJobs.map(noticeKey), ...templateNotices.map(noticeKey)];
	if (slowKey) {
		keys.push(slowKey);
	}

	return {
		visibleJobs, templateNotices, slowKey, keys,
	};
}

export function saveDismissals(storageKey: string, previous: Set<string>, additions: string[], active: string[]) {
	const merged = new Set([...previous, ...readDismissals(storageKey), ...additions]);
	// A slow alert can be dismissed before the review queue arrives. Only trim
	// history for sources we can see, and keep their entire active queue.
	const live = new Set(active);
	const source = (key: string) => key.split(':', 1)[0];
	const loaded = new Set(active.filter(Boolean).map(source));
	const keys = new Set<string>();
	const history: string[] = [];
	for (const key of merged) {
		if (live.has(key) || !loaded.has(source(key))) {
			keys.add(key);
		} else {
			history.push(key);
		}
	}

	for (const key of history.slice(-200)) {
		keys.add(key);
	}

	try {
		localStorage.setItem(storageKey, JSON.stringify([...keys]));
		return {keys, saved: true};
	} catch {
		return {keys, saved: false};
	}
}
