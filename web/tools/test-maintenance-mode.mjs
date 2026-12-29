import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import esbuild from 'esbuild';

const storage = new Map();
const mockWindow = {
	sessionStorage: {
		getItem: key => (storage.has(key) ? storage.get(key) : null),
		setItem: (key, value) => storage.set(key, String(value)),
		removeItem: key => storage.delete(key),
	},
	location: {
		origin: 'https://omp.suda288.com',
		hostname: 'omp.suda288.com',
		protocol: 'https:',
	},
	addEventListener() {},
};

globalThis.window = mockWindow;

const bundled = await esbuild.build({
	entryPoints: [fileURLToPath(new URL('../src/maintenanceMode.ts', import.meta.url))],
	bundle: true,
	write: false,
	format: 'esm',
	platform: 'neutral',
});

const mod = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);

const {
	applyMaintenanceState,
	canQueryMaintenanceOrigin,
	dismissMaintenanceModal,
	getMaintenanceState,
	isMaintenanceModalDismissed,
	maintenanceModalKey,
} = mod;

// Initially disabled -> modal is dismissed (never shown).
assert.equal(maintenanceModalKey(getMaintenanceState()), '');
assert.equal(isMaintenanceModalDismissed(getMaintenanceState()), true);

// Enabling maintenance triggers the modal.
applyMaintenanceState({
	enabled: true,
	message: '系统升级维护中',
	env_locked: false,
	updated_at: 100,
});
assert.equal(isMaintenanceModalDismissed(getMaintenanceState()), false);

// Dismissing stores the key in sessionStorage so refreshes keep it dismissed.
dismissMaintenanceModal(getMaintenanceState());
assert.equal(isMaintenanceModalDismissed(getMaintenanceState()), true);
assert.equal(storage.has('omp-maintenance-modal-dismissed'), true);

// Re-applying identical state keeps it dismissed.
applyMaintenanceState({
	enabled: true,
	message: '系统升级维护中',
	env_locked: false,
	updated_at: 100,
});
assert.equal(isMaintenanceModalDismissed(getMaintenanceState()), true);

// Changing message re-opens the modal.
applyMaintenanceState({
	enabled: true,
	message: '预计今日 18:00 恢复',
	env_locked: false,
	updated_at: 100,
});
assert.equal(isMaintenanceModalDismissed(getMaintenanceState()), false);
dismissMaintenanceModal(getMaintenanceState());
assert.equal(isMaintenanceModalDismissed(getMaintenanceState()), true);

// Turning maintenance off clears session dismissal even if re-enabled with the exact same metadata.
applyMaintenanceState({
	enabled: false,
	message: '预计今日 18:00 恢复',
	env_locked: false,
	updated_at: 100,
});
assert.equal(storage.has('omp-maintenance-modal-dismissed'), false);

applyMaintenanceState({
	enabled: true,
	message: '预计今日 18:00 恢复',
	env_locked: false,
	updated_at: 100,
});
assert.equal(isMaintenanceModalDismissed(getMaintenanceState()), false);
dismissMaintenanceModal(getMaintenanceState());

// Re-enabling with a newer updated_at (e.g. off->on while tab was closed) also re-opens the modal.
applyMaintenanceState({
	enabled: true,
	message: '预计今日 18:00 恢复',
	env_locked: false,
	updated_at: 200,
});
assert.equal(isMaintenanceModalDismissed(getMaintenanceState()), false);

// Origin guard for standalone scanner page (online same-origin vs offline local virtual host).
assert.equal(canQueryMaintenanceOrigin('https://omp.suda288.com', {
	origin: 'https://omp.suda288.com',
	hostname: 'omp.suda288.com',
	protocol: 'https:',
}), true);
assert.equal(canQueryMaintenanceOrigin('https://omp.suda288.com', {
	origin: 'https://omp-scanner.local',
	hostname: 'omp-scanner.local',
	protocol: 'https:',
}), false);
assert.equal(canQueryMaintenanceOrigin(undefined, {
	origin: 'https://omp-scanner.local',
	hostname: 'omp-scanner.local',
	protocol: 'https:',
}), false);
assert.equal(canQueryMaintenanceOrigin(undefined, {
	origin: 'https://omp.suda288.com',
	hostname: 'omp.suda288.com',
	protocol: 'https:',
}), true);
assert.equal(canQueryMaintenanceOrigin('not-a-url', {
	origin: 'https://omp.suda288.com',
	hostname: 'omp.suda288.com',
	protocol: 'https:',
}), false);

console.log('maintenance mode checks passed');
