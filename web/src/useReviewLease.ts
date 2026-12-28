import {useEffect, useRef} from 'react';
import {request, type Row} from './api';
import {
	forgetReview,
	hasUnsentReview,
	listReviews,
	settleReviewWrites,
	type ReviewRecord,
} from './reviewStore';

/** A window releases only its own blank claims; local scores keep their leases. */
export function useReviewLease(
	owner: string,
	templateId: string,
	questionId: string,
	records: ReviewRecord[],
	getKeepTaskIds?: () => string[],
) {
	const session = useRef(crypto.randomUUID());
	const generation = useRef(0);
	const latest = useRef(records);
	latest.current = records;
	const keepFnRef = useRef(getKeepTaskIds);
	keepFnRef.current = getKeepTaskIds;
	const immediateReleased = useRef(false);

	async function releaseScope(tid: string, qid: string, immediate = false) {
		if (!tid || !qid || !navigator.onLine) {
			return;
		}

		let local = latest.current;
		if (!immediate) {
			await settleReviewWrites(owner);
			local = await listReviews(owner);
		}

		const keepSet = new Set(
			local.filter(row => row.template.id === tid && row.question.id === qid && hasUnsentReview(row)).map(row => row.task.id),
		);
		for (const id of keepFnRef.current?.() ?? []) {
			if (id) {
				keepSet.add(id);
			}
		}

		const keep = [...keepSet];
		const result = await request<{released_task_ids: string[]}>('/tasks/release', {
			method: 'POST', keepalive: true, timeoutMs: 10000,
			body: JSON.stringify({
				claim_session: session.current, template_id: tid, question_id: qid, keep_task_ids: keep,
			}),
		});
		for (const row of local) {
			if (result.released_task_ids.includes(row.task.id) && !hasUnsentReview(row) && !keepSet.has(row.task.id)) {
				await forgetReview(row);
			}
		}
	}

	async function releaseTasks(taskIds: string[], tid = templateId, qid = questionId) {
		const ids = [...new Set(taskIds.filter(Boolean))];
		if (!ids.length || !tid || !qid || !navigator.onLine) {
			return [] as string[];
		}

		const local = latest.current;
		const keepSet = new Set(
			local.filter(row => row.template.id === tid && row.question.id === qid && hasUnsentReview(row)).map(row => row.task.id),
		);
		for (const id of keepFnRef.current?.() ?? []) {
			if (id) {
				keepSet.add(id);
			}
		}

		const targets = ids.filter(id => !keepSet.has(id));
		if (!targets.length) {
			return [] as string[];
		}

		const result = await request<{released_task_ids: string[]}>('/tasks/release', {
			method: 'POST', keepalive: true, timeoutMs: 10000,
			body: JSON.stringify({
				claim_session: session.current, template_id: tid, question_id: qid, keep_task_ids: [...keepSet], task_ids: targets,
			}),
		});
		for (const row of local) {
			if (result.released_task_ids.includes(row.task.id) && !hasUnsentReview(row) && !keepSet.has(row.task.id)) {
				await forgetReview(row);
			}
		}

		return result.released_task_ids;
	}

	useEffect(() => {
		const active = ++generation.current;
		immediateReleased.current = false;
		const handleUnload = () => {
			if (immediateReleased.current) {
				return;
			}

			immediateReleased.current = true;
			void releaseScope(templateId, questionId, true).catch(() => {});
		};

		window.addEventListener('pagehide', handleUnload);
		window.addEventListener('beforeunload', handleUnload);
		return () => {
			if (generation.current === active) {
				generation.current++;
			}

			window.removeEventListener('pagehide', handleUnload);
			window.removeEventListener('beforeunload', handleUnload);
			void releaseScope(templateId, questionId).catch(() => {});
		};
	}, [owner, templateId, questionId]);

	async function prefetch(body: Record<string, unknown>) {
		const active = generation.current;
		const row = await request<Row | null>('/tasks/prefetch', {
			method: 'POST', timeoutMs: 12000,
			body: JSON.stringify({...body, claim_session: session.current}),
		});
		if (active !== generation.current) {
			return null;
		}

		return row;
	}

	async function claim(
		body: Record<string, unknown>,
		options?: {preferredSubmissionId?: string; prefetchToken?: string},
	) {
		const active = generation.current;
		const payload: Record<string, unknown> = {...body, claim_session: session.current};
		if (options?.preferredSubmissionId) {
			payload.preferred_submission_id = options.preferredSubmissionId;
		}

		if (options?.prefetchToken) {
			payload.prefetch_token = options.prefetchToken;
		}

		const row = await request<Row | null>('/tasks/claim', {
			method: 'POST', timeoutMs: 12000,
			body: JSON.stringify(payload),
		});
		if (active !== generation.current) {
			await releaseScope(String(body.template_id || ''), String(body.question_id || '')).catch(() => {});
			return null;
		}

		return row;
	}

	return {
		sessionId: session.current,
		prefetch,
		claim,
		release: () => releaseScope(templateId, questionId),
		releaseTasks,
	};
}

export function useReviewPoolArrival(scope: string, progress: Row, idle: boolean, receive: () => Promise<unknown>) {
	const last = useRef<{scope: string; total: number} | null>(null);
	const next = useRef(receive);
	next.current = receive;
	const total = Number(progress.total_submissions ?? progress.pool_total ?? progress.my_total ?? 0);
	useEffect(() => {
		const before = last.current;
		last.current = {scope, total};
		if (before?.scope === scope && total > before.total && idle && !document.hidden) {
			void next.current();
		}
	}, [scope, total, idle]);
}
