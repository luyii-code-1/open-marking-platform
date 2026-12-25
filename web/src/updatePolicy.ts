export function isWorkPage(hash: string) {
	const [page, project, ...parts] = hash.split('?')[0].split('/').filter(part => part && part !== '#');
	if (page === 'exams') {
		return !!project && parts.at(-1) !== 'results' && parts[0] !== 'progress';
	}

	return ['marking', 'teacher-templates', 'paper-workbench', 'objective-review', 'exceptions', 'scanner', 'conversions', 'lesson'].includes(page);
}

type Activity = {now: number; lastActivity: number; editing: boolean; mutating: boolean; dirty: boolean};

export function canAutomaticallyUpdate(value: Activity) {
	return !value.editing && !value.mutating && !value.dirty && value.now - value.lastActivity >= 2000;
}

let mutations = 0;
const mutationEvents = new EventTarget();
export function watchMutations(callback: () => void) {
	mutationEvents.addEventListener('start', callback);
	return () => mutationEvents.removeEventListener('start', callback);
}

export const hasPendingMutations = () => mutations > 0;
export function beginMutation(method = 'GET') {
	if (['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) {
		return () => {};
	}

	mutations++;
	mutationEvents.dispatchEvent(new Event('start'));
	let finished = false;
	return () => {
		if (!finished) {
			finished = true;
			mutations--;
		}
	};
}

// Register and check again after network failures; activation uses the multi-window handshake.
export function automaticPwaUpdates(options: {
	register: () => Promise<ServiceWorkerRegistration>; ready: () => boolean; onReady: () => void;
	visible: () => boolean; online: () => boolean; now?: () => number;
	verify?: (worker: ServiceWorker) => Promise<boolean>;
}) {
	const now = options.now ?? Date.now;
	let stopped = false,
		registration: ServiceWorkerRegistration | undefined,
		registering = false,
		checking = false,
		verifying = false,
		lastAttempt = -Infinity,
		lastCheck = -Infinity;
	const observed = new Map<ServiceWorker, () => void>();
	function watch(worker: ServiceWorker | null) {
		if (!worker || observed.has(worker)) {
			return;
		}

		const changed = () => {
			if (worker.state === 'installed') {
				tick();
			}
		};

		observed.set(worker, changed);
		worker.addEventListener('statechange', changed);
	}

	function found() {
		watch(registration?.installing ?? null);
	}

	async function connect() {
		if (stopped || registering || registration || !options.online()) {
			return;
		}

		registering = true;
		try {
			const value = await options.register();
			if (stopped) {
				return;
			}

			registration = value;
			value.addEventListener('updatefound', found);
			watch(value.installing);
			if (value.installing && !value.active) {
				lastCheck = now();
			}

			options.onReady();
			tick();
		} catch {/* Network recovery is retried in the background. */} finally {
			registering = false;
		}
	}

	function tick() {
		if (stopped) {
			return;
		}

		if (!registration) {
			void connect();
			return;
		}

		if (!checking && options.online() && now() - lastCheck >= 30000) {
			checking = true;
			lastCheck = now();
			void registration.update().catch(() => {
				lastCheck = now() - 20000;
			}).finally(() => {
				checking = false;
			});
		}

		if (registration.waiting && !verifying && options.online() && options.visible() && options.ready() && now() - lastAttempt >= 5000) {
			lastAttempt = now();
			const worker = registration.waiting;
			if (!options.verify) {
				worker.postMessage({type: 'PREPARE_UPDATE'});
			} else {
				verifying = true;
				void options.verify(worker).then(verified => {
					if (verified && !stopped && registration?.waiting === worker && options.online() && options.visible() && options.ready()) {
						worker.postMessage({type: 'PREPARE_UPDATE'});
					}
				}).catch(() => {}).finally(() => {
					verifying = false;
				});
			}
		}
	}

	const timer = setInterval(tick, 3000);
	void connect();
	return {
		tick,
		stop() {
			stopped = true;
			clearInterval(timer);
			registration?.removeEventListener('updatefound', found);
			for (const [worker, changed] of observed) {
				worker.removeEventListener('statechange', changed);
			}
		},
	};
}
