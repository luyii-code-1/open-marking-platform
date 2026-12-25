import {
	blockReview,
	confirmReview,
	listReviews,
	pruneConfirmedReviews,
	recordUploadFailure,
} from './reviewStore';
import type {ApiInit, Row, User} from './api';

export type SyncResponse = {status: number; body: any};
export type ReviewTransport = (path: string, body?: unknown) => Promise<SyncResponse>;
export type SyncReport = {state: 'ready' | 'offline' | 'login' | 'upgrade'; sent: number; message?: string; profile?: User};

export async function syncReviewRecords(owner: string, transport: ReviewTransport, now = Date.now): Promise<SyncReport> {
	let sent = 0,
		lastReceipt = '';
	const due = (await listReviews(owner)).filter(r => r.status === 'queued' && r.operation && (r.retryAt ?? 0) <= now())
		.sort((a, b) => a.updatedAt - b.updatedAt);
	const request = async (path: string, body?: unknown): Promise<SyncResponse> => {
		try {
			return await transport(path, body);
		} catch {
			return {status: 0, body: {}};
		}
	};

	const transient = (status: number) => status === 0 || status >= 500 || [408, 425, 429].includes(status);
	async function unavailable(reason: string): Promise<SyncReport> {
		for (const row of due) {
			await recordUploadFailure(row, reason, now());
		}

		return {state: 'offline', sent};
	}

	const me = await request('/auth/me');
	if (transient(me.status)) {
		return unavailable('暂时无法验证账号，请稍后同步');
	}

	if (me.status === 401 || me.status === 403) {
		return {state: 'login', sent};
	}

	if (me.status !== 200 || typeof me.body?.id !== 'string' || !me.body.id.trim()) {
		return unavailable('无法连接服务器验证账号');
	}

	if (me.body.id !== owner) {
		return {state: 'login', sent, message: '请使用保存这些评分的账号登录'};
	}

	const capabilities = await request('/review/offline-capabilities');
	if (transient(capabilities.status)) {
		return unavailable('无法连接评分服务');
	}

	if (capabilities.status === 401 || capabilities.status === 403) {
		return {state: 'login', sent};
	}

	if (capabilities.status === 200 && !Array.isArray(capabilities.body?.protocols)) {
		return unavailable('暂时无法确认评分协议');
	}

	if (capabilities.status !== 200 || !capabilities.body.protocols.includes(1)) {
		return {
			state: 'upgrade', sent, profile: me.body, message: '服务器尚不支持当前离线评分协议，记录已保留',
		};
	}

	for (const record of due) {
		const operation = record.operation!;
		const result = await request(`/tasks/${record.task.id}/score`, {
			score: operation.score, ...(operation.sub_scores ? {sub_scores: operation.sub_scores} : {}), idempotency_key: operation.id, base_score_revision: operation.revision, offline_protocol: operation.protocol,
		});
		if (transient(result.status)) {
			await recordUploadFailure(record, result.status ? `服务器暂不可用（${result.status}）` : '无法连接服务器', now());
			continue;
		}

		if (result.status === 401) {
			return {state: 'login', sent};
		}

		if (result.status === 200) {
			const receipt = result.body?.accepted_operation;
			if (typeof receipt?.id !== 'string' || !receipt.id || !Number.isFinite(receipt.score)) {
				await recordUploadFailure(record, '评分回执不完整，请重试上传', now());
				continue;
			}

			if (receipt.id !== operation.id || receipt.score !== operation.score || (result.body.id && result.body.id !== record.task.id)) {
				await blockReview(owner, record.task.id, operation.id, '评分回执与本地记录不一致，请核对');
				continue;
			}

			if (!result.body.id || !result.body.status || !Number.isSafeInteger(result.body.score_revision) || !Number.isFinite(result.body.score)) {
				await recordUploadFailure(record, '评分记录不完整，请重试上传', now());
				continue;
			}

			await confirmReview(owner, record.task.id, operation.id, result.body as Row);
			lastReceipt = operation.id;
			sent++;
		} else {
			await blockReview(owner, record.task.id, operation.id, typeof result.body?.detail === 'string' ? result.body.detail : `服务器拒绝评分（${result.status}），请核对任务`);
		}
	}

	if (sent) {
		await pruneConfirmedReviews(owner, lastReceipt);
	}

	return {state: 'ready', sent, profile: me.body};
}

export function reviewTransport(token: string, alive: () => boolean, send: (path: string, init: ApiInit) => Promise<Response>, onSessionEnded?: (reason: string, detail?: string) => void): ReviewTransport {
	return async (path, body) => {
		if (!alive()) {
			return {status: 401, body: {}};
		}

		const response = await send(path, {
			method: body === undefined ? 'GET' : 'POST', headers: {Authorization: `Bearer ${token}`}, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store', timeoutMs: 8000,
		});
		if (/html/i.test(response.headers.get('Content-Type') || '')) {
			return {status: 502, body: {}};
		}

		const data = await response.json().catch(() => undefined);
		// A broken body can arrive after HTTP 200 and after the server committed.
		// Leave the same operation queued so the idempotent endpoint can confirm it.
		if (response.ok && data == null) {
			return {status: 502, body: {}};
		}

		if (response.status === 401 && alive()) {
			const reason = response.headers.get('X-OMP-Session-Ended');
			if (reason) {
				onSessionEnded?.(reason, typeof data?.detail === 'string' ? data.detail : undefined);
			}
		}

		return alive() ? {status: response.status, body: data} : {status: 401, body: {}};
	};
}
