import {useSyncExternalStore} from 'react';

export type MaintenanceState = {
	enabled: boolean;
	message: string;
	env_locked: boolean;
	db_enabled?: boolean;
	updated_at?: number | null;
	updated_by_name?: string;
};

const DEFAULT_STATE: MaintenanceState = {
	enabled: false,
	message: '',
	env_locked: false,
};

const modalDismissStorageKey = 'omp-maintenance-modal-dismissed';
const listeners = new Set<() => void>();
let state: MaintenanceState = DEFAULT_STATE;
let revision = 0;
let memoryDismissedKey = '';

function notifyListeners() {
	for (const notify of listeners) {
		notify();
	}
}

function readDismissedKey(): string {
	try {
		return window.sessionStorage.getItem(modalDismissStorageKey) || memoryDismissedKey;
	} catch {
		return memoryDismissedKey;
	}
}

function writeDismissedKey(value: string) {
	memoryDismissedKey = value;
	try {
		if (value) {
			window.sessionStorage.setItem(modalDismissStorageKey, value);
		} else {
			window.sessionStorage.removeItem(modalDismissStorageKey);
		}
	} catch {
		// Fallback to in-memory dismissal when sessionStorage is unavailable.
	}
}

export function maintenanceModalKey(current: MaintenanceState): string {
	if (!current.enabled) {
		return '';
	}

	return JSON.stringify([current.updated_at ?? null, current.env_locked ? 1 : 0, current.message]);
}

export function isMaintenanceModalDismissed(current: MaintenanceState): boolean {
	const key = maintenanceModalKey(current);
	return !key || readDismissedKey() === key;
}

export function dismissMaintenanceModal(current: MaintenanceState) {
	const key = maintenanceModalKey(current);
	if (!key || readDismissedKey() === key) {
		return;
	}

	writeDismissedKey(key);
	notifyListeners();
}

export function getMaintenanceModalDismissedKey(): string {
	return readDismissedKey();
}

export function canQueryMaintenanceOrigin(serverUrl?: string, currentLocation: Pick<Location, 'origin' | 'hostname' | 'protocol'> = window.location): boolean {
	if (serverUrl) {
		try {
			return new URL(serverUrl).origin === currentLocation.origin;
		} catch {
			return false;
		}
	}

	return currentLocation.hostname !== 'omp-scanner.local' && /^https?:$/i.test(currentLocation.protocol);
}

export const getMaintenanceState = () => state;

export function subscribeMaintenance(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function useMaintenanceMode(): MaintenanceState {
	return useSyncExternalStore(subscribeMaintenance, getMaintenanceState, () => DEFAULT_STATE);
}

export function useMaintenanceModalDismissed(): string {
	return useSyncExternalStore(subscribeMaintenance, getMaintenanceModalDismissedKey, () => '');
}

export function applyMaintenanceState(next: Partial<MaintenanceState>) {
	revision++;
	const merged: MaintenanceState = {
		enabled: Boolean(next.enabled),
		message: typeof next.message === 'string' ? next.message.trim() : '',
		env_locked: Boolean(next.env_locked),
		db_enabled: typeof next.db_enabled === 'boolean' ? next.db_enabled : undefined,
		updated_at: typeof next.updated_at === 'number' ? next.updated_at : null,
		updated_by_name: typeof next.updated_by_name === 'string' ? next.updated_by_name : '',
	};
	const hadDismissed = !merged.enabled && Boolean(readDismissedKey());
	if (!merged.enabled) {
		writeDismissedKey('');
	}

	if (
		!hadDismissed
		&& merged.enabled === state.enabled
		&& merged.message === state.message
		&& merged.env_locked === state.env_locked
		&& merged.updated_at === state.updated_at
		&& merged.updated_by_name === state.updated_by_name
	) {
		return;
	}

	state = merged;
	notifyListeners();
}

export async function refreshMaintenanceMode() {
	const sequence = ++revision;
	try {
		const response = await fetch('/api/v1/public/maintenance', {
			cache: 'no-store',
			credentials: 'same-origin',
			signal: AbortSignal.timeout(8000),
		});
		if (!response.ok) {
			return;
		}

		const result = (await response.json()) as Partial<MaintenanceState>;
		if (sequence === revision && typeof result.enabled === 'boolean') {
			applyMaintenanceState(result);
		}
	} catch {
		// Keep the current state when offline or unreachable.
	}
}

export function initMaintenanceMode() {
	void refreshMaintenanceMode();
	window.addEventListener('online', () => {
		void refreshMaintenanceMode();
	});
}
