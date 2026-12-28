import {request, requestBlob} from './api';

export type ReviewSheet = {pages: {blob: Blob; width: number; height: number; key: string}[]; regions: {page: number; rect: number[] | null; masks?: number[][]}[]};
type Source = {key: string; sha256?: string; direct_url?: string; proxy_url: string; width?: number; height?: number};
export type ImageManifest = {pages: Source[]; regions: ReviewSheet['regions']};

type CachedPrefetchSheet = {
	sheet: ReviewSheet;
	expiresAt: number;
};

const PREFETCH_SHEET_CACHE = new Map<string, CachedPrefetchSheet>();
const MAX_PREFETCH_CACHE = 12;

function sheetCacheKey(templateId: string, questionId: string, submissionId: string): string {
	return `${templateId}:${questionId}:${submissionId}`;
}

export function getCachedPrefetchSheet(templateId: string, questionId: string, submissionId: string): ReviewSheet | null {
	const key = sheetCacheKey(templateId, questionId, submissionId);
	const entry = PREFETCH_SHEET_CACHE.get(key);
	if (!entry) {
		return null;
	}

	if (entry.expiresAt <= Date.now()) {
		PREFETCH_SHEET_CACHE.delete(key);
		return null;
	}

	return entry.sheet;
}

export function clearCachedPrefetchSheet(templateId?: string, questionId?: string, submissionId?: string) {
	if (!templateId) {
		PREFETCH_SHEET_CACHE.clear();
		return;
	}

	if (questionId && submissionId) {
		PREFETCH_SHEET_CACHE.delete(sheetCacheKey(templateId, questionId, submissionId));
		return;
	}

	const prefix = questionId ? `${templateId}:${questionId}:` : `${templateId}:`;
	for (const key of PREFETCH_SHEET_CACHE.keys()) {
		if (key.startsWith(prefix)) {
			PREFETCH_SHEET_CACHE.delete(key);
		}
	}
}

export async function loadPrefetchSheet(
	templateId: string,
	questionId: string,
	submissionId: string,
	manifestPath: string,
	expiresAtMs?: number,
): Promise<ReviewSheet> {
	const normalized = manifestPath.replace(/^\/api\/v1/, '');
	const manifest = await request<ImageManifest>(normalized, {timeoutMs: 15000});
	const sheet = await downloadReviewSheet(manifest);
	if (PREFETCH_SHEET_CACHE.size >= MAX_PREFETCH_CACHE) {
		const oldestKey = PREFETCH_SHEET_CACHE.keys().next().value;
		if (oldestKey) {
			PREFETCH_SHEET_CACHE.delete(oldestKey);
		}
	}

	PREFETCH_SHEET_CACHE.set(sheetCacheKey(templateId, questionId, submissionId), {
		sheet,
		expiresAt: expiresAtMs ?? (Date.now() + 300_000),
	});
	return sheet;
}

export async function validatePage(blob: Blob, source: Source) {
	if (source.sha256) {
		const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
		const actual = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
		if (actual !== source.sha256) {
			throw new Error('题卡图片版本不一致');
		}
	}

	const bitmap = await createImageBitmap(blob);
	try {
		if (source.width && source.height && (bitmap.width !== source.width || bitmap.height !== source.height)) {
			throw new Error('题卡图片尺寸不一致');
		}

		return {
			blob, width: bitmap.width, height: bitmap.height, key: source.key,
		};
	} finally {
		bitmap.close();
	}
}

export async function loadReviewSheet(taskId: string): Promise<ReviewSheet> {
	return loadImageSheet(`/tasks/${taskId}/image`);
}

export async function loadImageSheet(imagePath: string): Promise<ReviewSheet> {
	const manifest = await request<ImageManifest>(imagePath.replace(/\/image$/, '/image-manifest'), {timeoutMs: 15000});
	return downloadReviewSheet(manifest);
}

export async function downloadReviewSheet(manifest: ImageManifest): Promise<ReviewSheet> {
	const pages = [];
	for (const source of manifest.pages) {
		let page: ReviewSheet['pages'][number] | undefined;
		if (source.direct_url) {
			try {
				const response = await fetch(source.direct_url, {credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(12000)});
				if (!response.ok) {
					throw new Error('直连图片不可用');
				}

				page = await validatePage(await response.blob(), source);
			} catch {/* A fresh authenticated proxy request handles CORS, expiry and provider failures. */}
		}

		if (!page) {
			page = await validatePage(await requestBlob(source.proxy_url, {timeoutMs: 30000}), source);
		}

		pages.push(page);
	}

	for (const region of manifest.regions) {
		const page = pages[region.page];
		if (!page) {
			throw new Error('题目图片缺页');
		}

		if (region.rect && (region.rect.length !== 4 || region.rect.some(v => !Number.isFinite(v)) || region.rect[0] < 0 || region.rect[1] < 0 || region.rect[2] <= 0 || region.rect[3] <= 0 || region.rect[0] + region.rect[2] > page.width || region.rect[1] + region.rect[3] > page.height)) {
			throw new Error('题目区域超出题卡');
		}
	}

	return {pages, regions: manifest.regions};
}
