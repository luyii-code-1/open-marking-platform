export const scannerProtocol = 'omp-scanner-4';

type NativeMessage = {data: any};
type NativeView = {
	postMessage: (value: unknown) => void;
	addEventListener: (event: string, listener: (message: NativeMessage) => void) => void;
};
const native = (window as unknown as {chrome?: {webview?: NativeView}}).chrome?.webview;
const pending = new Map<string, {resolve: (result: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>}>();
const events = new EventTarget();

export const hasScannerHost = !!native;

export type ExitCheckPayload = {
	kind: 'busy' | 'pending' | 'error';
	title: string;
	message: string;
};

native?.addEventListener('message', ({data}) => {
	if (data?.event === 'pendingTasks' && data.protocol === scannerProtocol) {
		events.dispatchEvent(new Event('pendingTasks'));
		return;
	}

	if (data?.event === 'exitCheck' && data.protocol === scannerProtocol) {
		events.dispatchEvent(new CustomEvent<ExitCheckPayload>('exitCheck', {
			detail: {
				kind: data.kind === 'busy' || data.kind === 'pending' ? data.kind : 'error',
				title: String(data.title || '扫描台退出检查'),
				message: String(data.message || ''),
			},
		}));
		return;
	}

	if (data?.event === 'changed' && data.protocol === scannerProtocol) {
		events.dispatchEvent(new Event('change'));
		return;
	}

	const request = pending.get(data?.id);
	if (!request) {
		return;
	}

	pending.delete(data.id);
	clearTimeout(request.timer);
	if (data.ok) {
		request.resolve(data.result);
	} else {
		request.reject(new Error(data.error || '客户端操作未完成'));
	}
});

export async function scannerCall<T = any>(method: string, args: Record<string, unknown> = {}): Promise<T> {
	if (!native) {
		throw new Error('请在 OMP 扫描台中打开此页面');
	}

	const timeout = method === 'reviewRecognition' || (method === 'connect' && (args.pairing_code || args.username)) ? 380_000 : 120_000;
	return new Promise((resolve, reject) => {
		const id = crypto.randomUUID();
		const timer = setTimeout(() => {
			pending.delete(id);
			reject(new Error('操作仍未返回，请核查客户端状态后再试'));
		}, timeout);
		pending.set(id, {resolve, reject, timer});
		try {
			native.postMessage({
				id, protocol: scannerProtocol, method, args,
			});
		} catch (error) {
			pending.delete(id);
			clearTimeout(timer);
			reject(error);
		}
	});
}

export function watchScanner(callback: () => void) {
	events.addEventListener('change', callback);
	return () => events.removeEventListener('change', callback);
}

export function watchPendingTasks(callback: () => void) {
	events.addEventListener('pendingTasks', callback);
	return () => events.removeEventListener('pendingTasks', callback);
}

export function watchExitCheck(callback: (payload: ExitCheckPayload) => void) {
	const listener = (event: Event) => {
		const detail = (event as CustomEvent<ExitCheckPayload>).detail;
		if (detail) {
			callback(detail);
		}
	};

	events.addEventListener('exitCheck', listener);
	return () => events.removeEventListener('exitCheck', listener);
}
