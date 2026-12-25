import type {Question} from './api';

export type QuestionNumber = number | string;

const DOTTED_RE = /^\s*(\d+(?:\.\d+){0,3})\s*$/;
const FLEX_PAREN_RE = /^\s*(?:第\s*)?(\d{1,4})\s*题?\s*((?:\s*[（(]\s*\d{1,3}\s*[)）])+)\s*$/;
const PAREN_SEG_RE = /[（(]\s*(\d{1,3})\s*[)）]/g;
const EMBED_PAREN_RE = /^(?:第\s*)?(\d{1,4})\s*题?\s*((?:\s*[（(]\s*\d{1,3}\s*[)）])+)(?:[\s.．、:：]*([\s\S]*))?$/;
const EMBED_DOTTED_RE = /^(?:第\s*)?(\d{1,4}(?:\.\d{1,3}){1,3})\s*(?:题)?(?:[\s、:：]+([\s\S]*)|[.．]\s+([\s\S]*)|$)$/;
const EMBED_INT_RE = /^(?:第\s*)?(\d{1,4})\s*(?:题)?(?:\s+([\s\S]*)|$)$/;
const UNIT_FOLLOW_RE = /^\s*(?:分|页|行|字|个|次|倍|%|毫米|mm|pt)\b/i;

function toNfkc(text: string): string {
	return text.normalize('NFKC');
}

export function normalizeQuestionNumber(raw: unknown): QuestionNumber | null {
	if (typeof raw === 'number') {
		if (!Number.isFinite(raw) || raw < 1) {
			return null;
		}

		if (Number.isInteger(raw)) {
			return raw <= 999999 ? raw : null;
		}

		// Avoid float artifacts for simple inputs when possible
		return normalizeQuestionNumber(String(raw));
	}

	if (typeof raw === 'string') {
		const text = toNfkc(raw).trim();
		const m = DOTTED_RE.exec(text);
		if (!m) {
			return null;
		}

		const nums = m[1].split('.').map(part => Number(part));
		if (nums.some(n => !Number.isInteger(n) || n < 1 || n > 999999)) {
			return null;
		}

		if (nums.length === 1) {
			return nums[0];
		}

		return nums.join('.');
	}

	return null;
}

export function parseFlexibleQuestionNumber(raw: unknown): QuestionNumber | null {
	const direct = normalizeQuestionNumber(raw);
	if (direct !== null) {
		return direct;
	}

	if (typeof raw !== 'string') {
		return null;
	}

	const text = toNfkc(raw).trim();
	const match = FLEX_PAREN_RE.exec(text);
	if (!match) {
		return null;
	}

	const major = Number(match[1]);
	if (!Number.isInteger(major) || major < 1) {
		return null;
	}

	const subs: number[] = [];
	let seg: RegExpExecArray | null;
	PAREN_SEG_RE.lastIndex = 0;
	while ((seg = PAREN_SEG_RE.exec(match[2])) !== null) {
		const sub = Number(seg[1]);
		if (!Number.isInteger(sub) || sub < 1) {
			return null;
		}

		subs.push(sub);
	}

	if (!subs.length || 1 + subs.length > 4) {
		return null;
	}

	return [major, ...subs].join('.');
}

export function isValidQuestionNumber(raw: unknown): boolean {
	if (typeof raw === 'number') {
		return Number.isInteger(raw) && raw >= 1 && raw <= 999999;
	}

	if (typeof raw === 'string' && raw.includes('.')) {
		return normalizeQuestionNumber(raw) === raw;
	}

	return false;
}

export function isMajorQuestionNumber(raw: unknown): boolean {
	if (typeof raw === 'boolean' || raw == null) {
		return false;
	}

	const norm = normalizeQuestionNumber(raw);
	return typeof norm === 'number' && Number.isInteger(norm) && norm >= 1 && norm <= 999999;
}

export function questionNumberStr(value: QuestionNumber | undefined | null): string {
	return value == null ? '' : String(value);
}

export function questionSortKey(value: QuestionNumber | string | undefined | null): number[] {
	if (value == null) {
		return [0];
	}

	if (typeof value === 'number') {
		if (!Number.isFinite(value)) {
			return [0];
		}

		if (Number.isInteger(value)) {
			return [value];
		}

		return String(value).split('.').map(v => Number(v) || 0);
	}

	const text = toNfkc(String(value)).trim();
	const head = text.split(/[～~—–\-、,，\s]+/)[0] || text;
	const matches = head.match(/\d+/g);
	if (matches?.length) {
		return matches.map(Number);
	}

	const fallback = text.match(/\d+/g);
	return fallback?.length ? fallback.map(Number) : [0];
}

export function compareQuestionNumbers(a: QuestionNumber | undefined | null, b: QuestionNumber | undefined | null): number {
	const ka = questionSortKey(a);
	const kb = questionSortKey(b);
	const len = Math.max(ka.length, kb.length);
	for (let i = 0; i < len; i++) {
		const va = ka[i] ?? 0;
		const vb = kb[i] ?? 0;
		if (va !== vb) {
			return va - vb;
		}
	}

	return questionNumberStr(a).localeCompare(questionNumberStr(b));
}

export function compareQuestionLabels(a: string | undefined | null, b: string | undefined | null): number {
	return compareQuestionNumbers(a || '', b || '');
}

export function nextQuestionNumber(existing: QuestionNumber[]): number {
	let maxMajor = 0;
	for (const raw of existing) {
		const key = questionSortKey(raw);
		if (key[0] > maxMajor) {
			maxMajor = key[0];
		}
	}

	return maxMajor + 1;
}

function sameDecimalStep(prev: QuestionNumber, curr: QuestionNumber): boolean {
	if (typeof prev === 'number' && typeof curr === 'number') {
		return curr === prev + 1;
	}

	if (typeof prev === 'string' && typeof curr === 'string') {
		const pp = prev.split('.');
		const cp = curr.split('.');
		if (pp.length === cp.length && pp.slice(0, -1).every((seg, i) => seg === cp[i])) {
			return Number(cp[cp.length - 1]) === Number(pp[pp.length - 1]) + 1;
		}
	}

	return false;
}

export function formatQuestionRanges(numbers: QuestionNumber[], rangeSep = '–'): string {
	const dedup = new Map<string, QuestionNumber>();
	for (const raw of numbers) {
		const norm = normalizeQuestionNumber(raw);
		if (norm !== null) {
			dedup.set(String(norm), norm);
		}
	}

	const ordered = [...dedup.values()].sort(compareQuestionNumbers);
	if (!ordered.length) {
		return '';
	}

	const parts: string[] = [];
	let start = ordered[0];
	let end = ordered[0];
	for (let i = 1; i < ordered.length; i++) {
		const item = ordered[i];
		if (sameDecimalStep(end, item)) {
			end = item;
		} else {
			parts.push(String(start) === String(end) ? String(start) : `${start}${rangeSep}${end}`);
			start = end = item;
		}
	}

	parts.push(String(start) === String(end) ? String(start) : `${start}${rangeSep}${end}`);
	return parts.join('、');
}

export function parseQuestionNumbers(input: string): QuestionNumber[] {
	const normalized = toNfkc(input || '')
		.replace(/\s*([（(])/g, '$1')
		.replace(/[，、；;]+/g, ',')
		.replace(/[–—~～]+/g, '-');
	const tokens = normalized.split(/[\s,]+/).map(t => t.trim()).filter(Boolean);
	if (!tokens.length) {
		throw new Error('请输入有效题号');
	}

	const seen = new Map<string, QuestionNumber>();
	const addNum = (item: QuestionNumber) => {
		const key = String(item);
		if (seen.has(key)) {
			throw new Error(`题号重复：${key}`);
		}

		seen.set(key, item);
	};

	for (const tok of tokens) {
		if (tok.includes('-')) {
			const bounds = tok.split('-');
			if (bounds.length !== 2) {
				throw new Error(`无法识别的题号区间：${tok}`);
			}

			const start = parseFlexibleQuestionNumber(bounds[0]);
			const end = parseFlexibleQuestionNumber(bounds[1]);
			if (start === null || end === null) {
				throw new Error(`无法识别的题号区间：${tok}`);
			}

			if (typeof start === 'number' && typeof end === 'number') {
				if (start > end || end - start + 1 > 500) {
					throw new Error(`题号区间无效或单次超过 500 题：${tok}`);
				}

				for (let n = start; n <= end; n++) {
					addNum(n);
				}
			} else if (typeof start === 'string' && typeof end === 'string') {
				const sp = start.split('.');
				const ep = end.split('.');
				if (sp.length !== ep.length || sp.slice(0, -1).some((seg, i) => seg !== ep[i])) {
					throw new Error(`小数题号区间需保持相同父题号前缀：${tok}`);
				}

				const sLast = Number(sp[sp.length - 1]);
				const eLast = Number(ep[ep.length - 1]);
				if (sLast > eLast || eLast - sLast + 1 > 500) {
					throw new Error(`题号区间无效或单次超过 500 题：${tok}`);
				}

				const prefix = sp.slice(0, -1).join('.');
				for (let idx = sLast; idx <= eLast; idx++) {
					addNum(`${prefix}.${idx}`);
				}
			} else {
				throw new Error(`题号区间类型不一致：${tok}`);
			}
		} else {
			const item = parseFlexibleQuestionNumber(tok);
			if (item === null) {
				throw new Error(`无法识别的题号：${tok}`);
			}

			addNum(item);
		}

		if (seen.size > 500) {
			throw new Error('单次最多添加 500 道题');
		}
	}

	return [...seen.values()].sort(compareQuestionNumbers);
}

export function extractEmbeddedNumber(text?: string): {number: QuestionNumber | null; rest: string} {
	const raw = (text || '').trim();
	if (!raw) {
		return {number: null, rest: ''};
	}

	const nfkc = toNfkc(raw);
	let m = EMBED_PAREN_RE.exec(nfkc);
	if (m) {
		const major = Number(m[1]);
		const subs: number[] = [];
		let seg: RegExpExecArray | null;
		PAREN_SEG_RE.lastIndex = 0;
		while ((seg = PAREN_SEG_RE.exec(m[2])) !== null) {
			subs.push(Number(seg[1]));
		}

		if (major >= 1 && major <= 9999 && subs.length && subs.every(s => s >= 1 && s <= 999) && 1 + subs.length <= 4) {
			return {number: [major, ...subs].join('.'), rest: (m[3] || '').trim()};
		}
	}

	m = EMBED_DOTTED_RE.exec(nfkc);
	if (m) {
		const num = normalizeQuestionNumber(m[1]);
		if (num !== null) {
			return {number: num, rest: (m[2] ?? m[3] ?? '').trim()};
		}
	}

	m = EMBED_INT_RE.exec(nfkc);
	if (m) {
		const num = Number(m[1]);
		const rest = (m[2] || '').trim();
		if (num >= 1 && num <= 9999 && !UNIT_FOLLOW_RE.test(rest)) {
			return {number: num, rest};
		}
	}

	return {number: null, rest: raw};
}

export function questionAllNumbers(q: Pick<Question, 'number' | 'parts' | 'group_items'>): QuestionNumber[] {
	if (q.group_items?.length) {
		return q.group_items.map(it => it.number);
	}

	if (q.parts?.length) {
		return q.parts.map(p => p.number);
	}

	return [q.number];
}

export function majorQuestionGroup(
	q: Pick<Question, 'number' | 'print_label' | 'note' | 'parts' | 'group_items'>,
): {major: number | null; label: string; isSub: boolean} {
	const all = questionAllNumbers(q);
	const first = normalizeQuestionNumber(all[0] ?? q.number);
	if (typeof first === 'string' && first.includes('.')) {
		const major = Number(first.split('.')[0]);
		return {major, label: `第 ${major} 题`, isSub: true};
	}

	for (const text of [q.print_label, q.note]) {
		const {number} = extractEmbeddedNumber(text);
		if (typeof number === 'string' && number.includes('.')) {
			const major = Number(number.split('.')[0]);
			return {major, label: `第 ${major} 题`, isSub: true};
		}
	}

	if (typeof first === 'number') {
		return {major: first, label: `第 ${first} 题`, isSub: all.length > 1};
	}

	return {major: null, label: `第 ${q.number} 题`, isSub: false};
}
