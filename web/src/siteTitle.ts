export type SiteTitle = {title: string};
export const defaultSiteTitle = document.title;
const storageKey = 'omp-site-title';
const listeners = new Set<() => void>();
let title = '';
let revision = 0;

export const getSiteTitle = () => title;

export function subscribeSiteTitle(listener: () => void) {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function applySiteTitle(value: string) {
	revision++;
	title = value;
	document.title = title || defaultSiteTitle;
	const startup = document.querySelector('.omp-start strong');
	if (startup) {
		startup.textContent = title || '开放阅卷平台';
	}

	try {
		if (title) {
			localStorage.setItem(storageKey, title);
		} else {
			localStorage.removeItem(storageKey);
		}
	} catch {}

	for (const notify of listeners) {
		notify();
	}
}

export async function refreshSiteTitle() {
	const sequence = ++revision;
	try {
		const response = await fetch('/api/v1/public/site-title', {
			cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(8000),
		});
		if (!response.ok) {
			return;
		}

		const result: SiteTitle = await response.json();
		// A slow startup read must not undo an administrator's more recent save.
		if (sequence === revision && typeof result.title === 'string') {
			applySiteTitle(result.title);
		}
	} catch {
		// Keep the last known name available for offline marking.
	}
}

export function initSiteTitle() {
	try {
		const cached = localStorage.getItem(storageKey);
		if (cached) {
			applySiteTitle(cached);
		}
	} catch {}

	void refreshSiteTitle();
	window.addEventListener('online', refreshSiteTitle);
}
