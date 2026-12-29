import type {
	ImageBox,
	PrintNote,
	Question,
	Region,
	Template,
} from './api';
import {sanitizeRichHtml} from './sanitizeRichHtml';

export const SHEET_BODY_BOTTOM = 282;
export const HEADER_LINE_STEP = 3.4;
export const DEFAULT_SUBJECTIVE_INSET_X = 3.5;
export const LINE_BOTTOM_PAD = 1.2;

export function subjectiveInsetXMm(template: Pick<Template, 'typography'>): number {
	const raw = template.typography?.subjective_padding_x;
	if (typeof raw === 'number' && Number.isFinite(raw)) {
		return Math.max(1.5, Math.min(12, raw));
	}

	return DEFAULT_SUBJECTIVE_INSET_X;
}

export function templateFontStack(template: Pick<Template, 'typography'>, kind: 'note' | 'subjective' = 'subjective'): string {
	const raw = kind === 'note' ? template.typography?.note_font : template.typography?.subjective_font;
	const name = String(raw || 'Times New Roman').toLowerCase();
	if (name.includes('times')) {
		return '"Times New Roman", "OMP Serif", serif';
	}

	if (name.includes('serif') || name.includes('宋') || name.includes('仿宋')) {
		return '"OMP Serif", serif';
	}

	return '"OMP Sans", "Microsoft YaHei", sans-serif';
}

export function templateFontSizePt(template: Pick<Template, 'font_size' | 'typography'>, kind: 'note' | 'subjective' = 'subjective'): number {
	const raw = kind === 'note' ? template.typography?.note_size : template.typography?.subjective_size;
	if (typeof raw === 'number' && Number.isFinite(raw)) {
		return Math.max(6, Math.min(36, raw));
	}

	const subjRaw = template.typography?.subjective_size;
	const baseSize = typeof subjRaw === 'number' && Number.isFinite(subjRaw)
		? subjRaw
		: (typeof template.font_size === 'number' && Number.isFinite(template.font_size) ? template.font_size : 8);
	const fallback = kind === 'note' && template.font_size === undefined && subjRaw === undefined ? 13 : baseSize;
	return Math.max(6, Math.min(36, fallback));
}

export function subjectiveRichTopPadMm(contentHtml: string | undefined, fontSizePt = 9, leadingPt = 13): number {
	const html = String(contentHtml || '').trim();
	if (!html) {
		return 0;
	}

	let firstLeading = leadingPt;
	const mAttr = /data-line-leading=["'](\d+(?:\.\d+)?)["']/i.exec(html);
	if (mAttr) {
		firstLeading = Math.max(fontSizePt, Number(mAttr[1]));
	} else {
		const mCss = /line-height\s*:\s*(\d+(?:\.\d+)?)\s*(pt|px)?/i.exec(html);
		if (mCss) {
			const val = Number(mCss[1]) * ((mCss[2] || '').toLowerCase() === 'px' ? 0.75 : 1);
			firstLeading = Math.max(fontSizePt, val);
		}
	}

	const hasBlank = html.includes('data-answer-line') || /_{2,}/.test(html);
	const padPt = Math.max(0, (firstLeading - fontSizePt) * 0.25);
	const padMm = padPt * 25.4 / 72;
	if (hasBlank) {
		return Math.round(Math.max(1.0, Math.min(2.5, padMm)) * 1000) / 1000;
	}

	return Math.round(Math.max(0, Math.min(1.5, padMm)) * 1000) / 1000;
}

export function sheetBodyTop(template: Template, page: number, panel: number) {
	const lv = template.layout_version || 2;
	if (lv >= 4 && (page !== 1 || panel !== 0)) {
		return 18;
	}

	if (lv >= 3 && (page !== 1 || panel !== 0)) {
		return 35;
	}

	return template.statistics_layout === 1 && template.candidate_enabled === false ? 44 : 100;
}

export function columnBounds(template: Template, page: number, x: number, forcedPanel?: number) {
	const width = template.paper === 'A3' ? 420 : 210;
	const columns = template.paper === 'A3' ? (template.sheet_columns || 2) : 1;
	const size = (width - 24 - ((columns - 1) * 8)) / columns;
	const index = forcedPanel !== undefined
		? Math.max(0, Math.min(columns - 1, forcedPanel))
		: Math.max(0, Math.min(columns - 1, Math.floor((x - 12 + 4) / (size + 8))));
	const edge = 12 + (index * (size + 8));
	const left = Math.ceil((edge - 1e-8) * 1000) / 1000;
	const colWidth = Math.floor((size + 1e-8) * 10) / 10;
	return {
		panel: index,
		left,
		right: Math.round((left + colWidth) * 1000) / 1000,
		width: Math.round(colWidth * 1000) / 1000,
		top: sheetBodyTop(template, page, index),
		bottom: SHEET_BODY_BOTTOM,
	};
}

export function allColumnBounds(template: Template, page: number) {
	const columns = template.paper === 'A3' ? (template.sheet_columns || 2) : 1;
	return Array.from({length: columns}, (_, col) => columnBounds(template, page, 12, col));
}

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
const round3 = (n: number) => Math.round(n * 1000) / 1000;
type Point = {x: number; y: number};

let measureCanvasCtx: CanvasRenderingContext2D | null | undefined;
function measureTextWidthMm(text: string, fontSizePt: number): number {
	if (!text) {
		return 0;
	}

	if (typeof document !== 'undefined') {
		if (measureCanvasCtx === undefined) {
			try {
				measureCanvasCtx = document.createElement('canvas').getContext('2d');
			} catch {
				measureCanvasCtx = null;
			}
		}

		if (measureCanvasCtx) {
			measureCanvasCtx.font = `${fontSizePt}pt "OMP Sans", "Microsoft YaHei", sans-serif`;
			return measureCanvasCtx.measureText(text).width * 25.4 / 96;
		}
	}

	let ptWidth = 0;
	for (const ch of text) {
		ptWidth += ch.charCodeAt(0) <= 0xff ? fontSizePt * 0.54 : fontSizePt * 1.0;
	}

	return ptWidth * 25.4 / 72;
}

function greedyWrapLines(text: string, maxWidthMm: number, fontSizePt: number): string[] {
	const clean = text.trim();
	if (!clean) {
		return [];
	}

	const lines: string[] = [];
	let line = '';
	for (const ch of clean) {
		const next = line + ch;
		if (line && measureTextWidthMm(next, fontSizePt) > maxWidthMm + 0.05) {
			lines.push(line.trimEnd());
			line = ch === ' ' ? '' : ch;
		} else {
			line = next;
		}
	}

	if (line.trim()) {
		lines.push(line.trim());
	}

	return lines;
}

export function measureNoteHeaderMetrics(numberLabel: string, noteText: string | undefined, availableWidthMm: number) {
	const cleanNote = String(noteText || '').replace(/\s+/g, ' ').trim();
	if (!cleanNote) {
		return {
			firstLine: '', extraLines: [] as string[], groupHeaderHeightMm: 0, subjectiveExtraHeightMm: 0,
		};
	}

	const usable = Math.max(16, availableWidthMm - 2.5);
	const numWidthMm = numberLabel ? measureTextWidthMm(numberLabel, 9) : 0;
	const gapMm = numberLabel ? 2.0 : 0;
	const firstAvailMm = usable - numWidthMm - gapMm;
	let firstLine = '';
	let rest = cleanNote;
	if (firstAvailMm >= 14) {
		const wrappedFirst = greedyWrapLines(cleanNote, firstAvailMm, 8.5);
		firstLine = wrappedFirst[0] || '';
		rest = cleanNote.slice(firstLine.length).trimStart();
	}

	const extraLines = rest ? greedyWrapLines(rest, Math.max(12, usable), 8.5) : [];
	const groupHeaderHeightMm = round3(0.8 + 3.6 + (extraLines.length * HEADER_LINE_STEP) + 0.6);
	const subjectiveExtraHeightMm = round3(extraLines.length * HEADER_LINE_STEP);
	return {
		firstLine, extraLines, groupHeaderHeightMm, subjectiveExtraHeightMm,
	};
}

const EMPTY_INLINE_UNIT = '(?:[ \\t\\r\\n\\f\\v\\u00a0\\u200b\\ufeff]|&nbsp;|&#160;|&#xa0;|<br\\s*\\/?>|<(?:span|b|strong|i|em|u|sub|sup|font)\\b(?![^>]*data-(?:answer-line|enclosed-text|inline-gap))[^>]*>(?:[ \\t\\r\\n\\f\\v\\u00a0\\u200b\\ufeff]|&nbsp;|&#160;|&#xa0;|<br\\s*\\/?>)*<\\/(?:span|b|strong|i|em|u|sub|sup|font)>)';
const LEADING_EMPTY_BLOCK_RE = new RegExp(`^[ \\t\\r\\n\\f\\v\\u00a0\\u200b\\ufeff]*(?:<(?:p|div)\\b[^>]*>${EMPTY_INLINE_UNIT}*<\\/(?:p|div)>|<br\\s*\\/?>)`, 'i');
const TRAILING_EMPTY_BLOCK_RE = new RegExp(`(?:<(?:p|div)\\b[^>]*>${EMPTY_INLINE_UNIT}*<\\/(?:p|div)>|<br\\s*\\/?>)[ \\t\\r\\n\\f\\v\\u00a0\\u200b\\ufeff]*$`, 'i');
const TRAILING_BR_BEFORE_CLOSE_RE = /(?:<br\s*\/?>[ \t\r\n\f\v\u00a0\u200b\ufeff]*)+(<\/(?:p|div)>)\s*$/i;

export function isOverlayNote(note?: Pick<PrintNote, 'overlay'> | null): boolean {
	return note?.overlay !== false;
}

export function trimNoteHtml(html: string): string {
	let clean = String(html || '').trim();
	if (!clean) {
		return '';
	}

	while (true) {
		const m = LEADING_EMPTY_BLOCK_RE.exec(clean);
		if (!m || m[0].length === 0) {
			break;
		}

		clean = clean.slice(m[0].length);
	}

	while (true) {
		const m = TRAILING_EMPTY_BLOCK_RE.exec(clean);
		if (!m || m[0].length === 0) {
			break;
		}

		clean = clean.slice(0, m.index);
	}

	clean = clean.replace(TRAILING_BR_BEFORE_CLOSE_RE, '$1');
	return clean.trim();
}

let measureHost: HTMLDivElement | null = null;
export function measureHtmlHeightMm(html: string, widthMm: number, fontSizePt = 9, leadingPt = 13, trimEmpty = false, fontFamilyCss = '"Times New Roman", "OMP Serif", serif'): number {
	const sanitized = sanitizeRichHtml(html);
	const clean = trimEmpty ? trimNoteHtml(sanitized) : sanitized.trim();
	if (!clean) {
		return 0;
	}

	const safeW = Math.max(12, widthMm);
	if (typeof document !== 'undefined' && document.body) {
		if (!measureHost || !document.body.contains(measureHost)) {
			measureHost = document.createElement('div');
			measureHost.setAttribute('aria-hidden', 'true');
			Object.assign(measureHost.style, {
				position: 'fixed',
				left: '-99999px',
				top: '-99999px',
				visibility: 'hidden',
				pointerEvents: 'none',
				boxSizing: 'border-box',
				minHeight: '0',
				height: 'auto',
				border: '0',
				padding: '0',
				margin: '0',
				overflow: 'visible',
				overflowWrap: 'break-word',
				wordBreak: 'normal',
				whiteSpace: 'pre-wrap',
				fontKerning: 'none',
				fontVariantLigatures: 'none',
				fontFeatureSettings: '"kern" 0, "liga" 0, "clig" 0, "calt" 0, "palt" 0, "halt" 0, "chws" 0, "vhal" 0',
			});
			document.body.appendChild(measureHost);
		}

		const widthPx = safeW * 96 / 25.4;
		measureHost.className = 'rich-editor paper-rich-content paper-html-measure';
		measureHost.style.width = `${widthPx}px`;
		measureHost.style.fontFamily = fontFamilyCss;
		measureHost.style.fontSize = `${fontSizePt}pt`;
		measureHost.style.lineHeight = `${leadingPt}pt`;
		measureHost.innerHTML = clean;
		const rectHeight = measureHost.getBoundingClientRect().height;
		const heightPx = Math.max(rectHeight, measureHost.scrollHeight);
		if (heightPx > 0) {
			return round3((heightPx * 25.4 / 96) + 0.4);
		}
	}

	const blockCount = Math.max(1, (clean.match(/<\/(?:p|div|li|tr|h[1-6])>|<br\s*\/?>/gi) || []).length);
	const plainText = clean.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
	if (!plainText) {
		return 0;
	}

	const textWidthMm = measureTextWidthMm(plainText, fontSizePt);
	const wrappedLines = Math.max(blockCount, Math.ceil(textWidthMm / safeW));
	const lineMm = Math.max(leadingPt, fontSizePt * 1.2) * 25.4 / 72;
	return round3((wrappedLines * lineMm) + 0.4);
}

export function splitRichHtmlBlocks(html: string): string[] {
	const clean = trimNoteHtml(html);
	if (!clean) {
		return [];
	}

	const blockTagRe = /^<(p|div|h[1-6]|ul|ol|table|blockquote|pre|hr)\b/i;
	const voidTags = new Set(['br', 'hr', 'img', 'meta', 'input', 'link']);
	const blockNames = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'table', 'blockquote', 'pre', 'hr']);
	type Token = {type: 'open' | 'close' | 'void' | 'text'; tag?: string; raw: string};
	const tokens: Token[] = [];
	let i = 0;
	while (i < clean.length) {
		if (clean[i] === '<') {
			const end = clean.indexOf('>', i);
			if (end >= 0) {
				const raw = clean.slice(i, end + 1);
				const mClose = /^<\/([a-z0-9]+)/i.exec(raw);
				if (mClose) {
					tokens.push({type: 'close', tag: mClose[1].toLowerCase(), raw});
				} else {
					const mOpen = /^<([a-z0-9]+)/i.exec(raw);
					if (mOpen) {
						const tag = mOpen[1].toLowerCase();
						const selfClose = /\/>$/.test(raw) || voidTags.has(tag);
						tokens.push({type: selfClose ? 'void' : 'open', tag, raw});
					} else {
						tokens.push({type: 'text', raw});
					}
				}

				i = end + 1;
				continue;
			}
		}

		const nextLt = clean.indexOf('<', i);
		const raw = nextLt >= 0 ? clean.slice(i, nextLt) : clean.slice(i);
		tokens.push({type: 'text', raw});
		i = nextLt >= 0 ? nextLt : clean.length;
	}

	const hasVisible = (chunk: string) => {
		if (/<(img|table|hr)\b/i.test(chunk)) {
			return true;
		}

		let text = '';
		let inTag = false;
		for (let idx = 0; idx < chunk.length; idx++) {
			const ch = chunk[idx];
			if (ch === '<') {
				inTag = true;
			} else if (ch === '>' && inTag) {
				inTag = false;
			} else if (!inTag) {
				text += ch;
			}
		}

		const stripped = text.replace(/&nbsp;|\u00a0|\s+/gi, '');
		return stripped.length > 0;
	};

	const splitTopWrapperOnBr = (blockHtml: string): string[] => {
		const m = /^<(p|div)\b([^>]*)>([\s\S]*)<\/\1>$/i.exec(blockHtml.trim());
		if (!m) {
			return [blockHtml];
		}

		const [, tag, attrs, inner] = m;
		if (!/<br\s*\/?>/i.test(inner)) {
			return [blockHtml];
		}

		// Split on <br> at inner depth 0
		const parts: string[] = [];
		let depth = 0;
		let pos = 0;
		let segStart = 0;
		const reTag = /<\/?([a-z0-9]+)\b[^>]*>/gi;
		let match: RegExpExecArray | null;
		while ((match = reTag.exec(inner)) !== null) {
			const rawTag = match[0];
			const tName = match[1].toLowerCase();
			if (tName === 'br' && depth === 0) {
				parts.push(inner.slice(segStart, match.index));
				segStart = reTag.lastIndex;
			} else if (rawTag.startsWith('</')) {
				depth = Math.max(0, depth - 1);
			} else if (!/\/>$/.test(rawTag) && !voidTags.has(tName)) {
				depth++;
			}

			pos = reTag.lastIndex;
		}

		if (pos >= 0) {
			parts.push(inner.slice(segStart));
		}

		const out = parts
			.filter(p => hasVisible(p))
			.map(p => `<${tag}${attrs}>${p}</${tag}>`);
		return out.length ? out : [blockHtml];
	};

	const out: string[] = [];
	let depth = 0;
	let curBlockStart = -1;
	let curRootTag = '';
	let inlineAcc = '';
	const flushInline = () => {
		if (!inlineAcc) {
			return;
		}

		if (hasVisible(inlineAcc)) {
			out.push(`<p>${inlineAcc}</p>`);
		}

		inlineAcc = '';
	};

	for (const tok of tokens) {
		if (depth === 0) {
			if (tok.type === 'open' && tok.tag && blockNames.has(tok.tag)) {
				flushInline();
				curRootTag = tok.tag;
				depth = 1;
				curBlockStart = out.length;
				out.push(tok.raw);
			} else if (tok.type === 'void' && tok.tag === 'hr') {
				flushInline();
				out.push(tok.raw);
			} else if (tok.type === 'void' && tok.tag === 'br') {
				flushInline();
			} else {
				inlineAcc += tok.raw;
			}
		} else {
			out[curBlockStart] += tok.raw;
			if (tok.type === 'open') {
				depth++;
			} else if (tok.type === 'close') {
				depth--;
				if (depth === 0 && tok.tag === curRootTag) {
					const completed = out.pop()!;
					if (hasVisible(completed)) {
						for (const sub of splitTopWrapperOnBr(completed)) {
							out.push(sub);
						}
					}

					curBlockStart = -1;
					curRootTag = '';
				}
			}
		}
	}

	if (depth > 0 && curBlockStart >= 0) {
		const partial = out.pop()!;
		if (hasVisible(partial)) {
			out.push(partial);
		}
	}

	flushInline();
	return out.filter(b => b.trim().length > 0 && (blockTagRe.test(b) || hasVisible(b)));
}

export function subjectiveHeaderHeightMm(
	showNumber: boolean,
	numberLabel: string,
	noteText: string | undefined,
	availableWidthMm: number,
) {
	const cleanNote = String(noteText || '').replace(/\s+/g, ' ').trim();
	if (!showNumber && !cleanNote) {
		return {headerTopMm: 2.0, extraHeightMm: 0};
	}

	const effectiveLabel = showNumber ? numberLabel : '';
	const {subjectiveExtraHeightMm} = measureNoteHeaderMetrics(effectiveLabel, cleanNote, availableWidthMm);
	return {headerTopMm: 6.0, extraHeightMm: subjectiveExtraHeightMm};
}

export function resolveSubjectiveRegionConfig(
	question: Question,
	region: Region,
	regionIndex: number,
	hasBackground = false,
): Question {
	const regions = question.regions || [];
	const isAutoCont = question.type === 'subjective' && regionIndex > 0 && !!region.auto_split;
	if (isAutoCont) {
		const first = regions[0] || ({} as Region);
		const firstHasStyle = first.style !== undefined && first.style !== null;
		const style = firstHasStyle ? first.style : question.style || (hasBackground ? 'none' : 'line');
		const line_fill = first.line_fill !== undefined && first.line_fill !== null
			? !!first.line_fill
			: firstHasStyle
				? style === 'line'
				: question.line_fill === true;
		const line_spacing = first.line_spacing !== undefined && first.line_spacing !== null
			? first.line_spacing
			: firstHasStyle
				? 8.5
				: question.line_spacing;
		const lines =
			region.lines !== undefined && region.lines !== null
				? region.lines
				: first.lines !== undefined && first.lines !== null
					? first.lines
					: firstHasStyle
						? 5
						: question.lines;
		const cell_size = first.cell_size !== undefined && first.cell_size !== null ? first.cell_size : firstHasStyle ? 8 : question.cell_size;
		const content_html = region.content_html !== undefined && region.content_html !== null ? String(region.content_html) : '';
		return {
			...question,
			style,
			line_fill,
			line_spacing,
			lines,
			cell_size,
			show_number: false,
			note: '',
			content_html,
			image_asset_id: undefined,
			image_height: 0,
			image_box: undefined,
		};
	}

	const hasOwnStyle = region.style !== undefined && region.style !== null;
	const style = hasOwnStyle ? region.style : question.style || (hasBackground ? 'none' : 'line');
	const line_fill = region.line_fill !== undefined && region.line_fill !== null
		? !!region.line_fill
		: hasOwnStyle
			? style === 'line'
			: question.line_fill === true;
	const line_spacing = region.line_spacing !== undefined && region.line_spacing !== null
		? region.line_spacing
		: hasOwnStyle
			? 8.5
			: question.line_spacing;
	const lines = region.lines !== undefined && region.lines !== null ? region.lines : hasOwnStyle ? 5 : question.lines;
	const cell_size = region.cell_size !== undefined && region.cell_size !== null ? region.cell_size : hasOwnStyle ? 8 : question.cell_size;
	const hasOwnRegionConfig = (
		hasOwnStyle
		|| (region.line_fill !== undefined && region.line_fill !== null)
		|| (region.line_spacing !== undefined && region.line_spacing !== null)
		|| (region.cell_size !== undefined && region.cell_size !== null)
		|| (region.note !== undefined && region.note !== null)
		|| (region.content_html !== undefined && region.content_html !== null)
		|| (region.image_asset_id !== undefined && region.image_asset_id !== null)
	);
	const show_number = region.show_number !== undefined && region.show_number !== null
		? !!region.show_number
		: (regionIndex > 0 && hasOwnRegionConfig)
			? false
			: question.show_number;
	const note = region.note !== undefined && region.note !== null ? region.note : regionIndex > 0 ? '' : question.note;
	const content_html = region.content_html !== undefined && region.content_html !== null ? region.content_html : regionIndex > 0 ? '' : question.content_html;
	const image_asset_id = 'image_asset_id' in region ? region.image_asset_id || undefined : regionIndex > 0 ? undefined : question.image_asset_id;
	const image_height = region.image_height !== undefined && region.image_height !== null ? region.image_height : regionIndex > 0 ? 25 : question.image_height;
	const image_box = 'image_box' in region ? region.image_box : regionIndex > 0 ? undefined : question.image_box;
	return {
		...question,
		style,
		line_fill,
		line_spacing,
		lines,
		cell_size,
		show_number,
		note,
		content_html,
		image_asset_id,
		image_height,
		image_box,
	};
}

export function subjectiveRequiredHeightMm(
	template: Template,
	question: Pick<Question, 'number' | 'print_label' | 'note' | 'show_number' | 'content_html' | 'image_asset_id' | 'image_height' | 'image_box' | 'style' | 'lines' | 'line_spacing' | 'line_fill' | 'cell_size'>,
	widthMm: number,
	overrideLines?: number,
	forValidation = false,
): number {
	const fontSize = templateFontSizePt(template, 'subjective');
	const leading = template.leading ?? Math.max(fontSize, 18);
	const insetX = subjectiveInsetXMm(template);
	const fontCss = templateFontStack(template, 'subjective');
	const showNumber = question.show_number !== false;
	const label = String(question.print_label || question.number || '');
	const {headerTopMm, extraHeightMm} = subjectiveHeaderHeightMm(showNumber, label, question.note, widthMm);
	const trimmedHtml = trimNoteHtml(question.content_html || '');
	const textHeight = trimmedHtml ? measureHtmlHeightMm(trimmedHtml, Math.max(6, widthMm - (2 * insetX)), fontSize, leading, true, fontCss) : 0;
	const topPad = forValidation || !trimmedHtml ? 0 : subjectiveRichTopPadMm(trimmedHtml, fontSize, leading);
	const hasImage = !!question.image_asset_id;
	const customBox = hasImage && question.image_box && typeof question.image_box.y === 'number' && typeof question.image_box.height === 'number' ? question.image_box : null;
	const imageHeight = hasImage && !customBox ? Math.max(0, question.image_height ?? 25) : 0;
	let baseHeight = headerTopMm + 2.5 + extraHeightMm + topPad + textHeight + imageHeight;
	if (customBox) {
		baseHeight = Math.max(baseHeight, customBox.y + customBox.height + 1.5);
	}

	const style = question.style || 'line';
	if (style === 'line') {
		const spacing = typeof question.line_spacing === 'number' && Number.isFinite(question.line_spacing) ? clamp(question.line_spacing, 5, 20) : 8.5;
		let lineBaseHeight = headerTopMm + extraHeightMm + topPad + textHeight + imageHeight;
		if (customBox) {
			lineBaseHeight = Math.max(lineBaseHeight, customBox.y + customBox.height + LINE_BOTTOM_PAD);
		}

		if (question.line_fill) {
			if (forValidation) {
				return Math.ceil((lineBaseHeight + spacing + LINE_BOTTOM_PAD) * 1000) / 1000;
			}

			const lines = Math.max(1, Math.min(100, Math.round(overrideLines ?? question.lines ?? 5)));
			return Math.ceil((lineBaseHeight + (lines * spacing) + LINE_BOTTOM_PAD) * 1000) / 1000;
		}

		const lines = Math.max(0, Math.min(100, Math.round(overrideLines ?? question.lines ?? 5)));
		const answerHeight = lines === 0 ? 0 : forValidation ? Math.max(0, lines - 1) * Math.min(7.2, spacing) : lines * spacing;
		return Math.ceil((lineBaseHeight + answerHeight + LINE_BOTTOM_PAD) * 1000) / 1000;
	}

	const answerHeight = style === 'grid' ? Math.max(4, Math.min(20, question.cell_size ?? 8)) : 0;
	return Math.ceil((baseHeight + answerHeight) * 1000) / 1000;
}

export function fitLineModeHeightMm(
	template: Template,
	question: Pick<Question, 'number' | 'print_label' | 'note' | 'show_number' | 'content_html' | 'image_asset_id' | 'image_height' | 'image_box' | 'style' | 'lines' | 'line_spacing' | 'line_fill' | 'cell_size'>,
	widthMm: number,
	candidateHeightMm?: number,
	maxHeightMm?: number,
	isAutoCont = false,
): number {
	const fontSize = templateFontSizePt(template, 'subjective');
	const leading = template.leading ?? Math.max(fontSize, 18);
	const insetX = subjectiveInsetXMm(template);
	const fontCss = templateFontStack(template, 'subjective');
	const showNumber = !isAutoCont && question.show_number !== false;
	const label = String(question.print_label || question.number || '');
	const {headerTopMm, extraHeightMm} = isAutoCont
		? {headerTopMm: 2.0, extraHeightMm: 0}
		: subjectiveHeaderHeightMm(showNumber, label, question.note, widthMm);
	const trimmedHtml = trimNoteHtml(question.content_html || '');
	const textHeight = trimmedHtml ? measureHtmlHeightMm(trimmedHtml, Math.max(6, widthMm - (2 * insetX)), fontSize, leading, true, fontCss) : 0;
	const topPad = trimmedHtml ? subjectiveRichTopPadMm(trimmedHtml, fontSize, leading) : 0;
	const hasImage = !isAutoCont && !!question.image_asset_id;
	const customBox = hasImage && question.image_box && typeof question.image_box.y === 'number' && typeof question.image_box.height === 'number' ? question.image_box : null;
	const imageHeight = hasImage && !customBox ? Math.max(0, question.image_height ?? 25) : 0;
	const spacing = typeof question.line_spacing === 'number' && Number.isFinite(question.line_spacing) ? clamp(question.line_spacing, 5, 20) : 8.5;
	let lineBase = headerTopMm + extraHeightMm + topPad + textHeight + (question.line_fill ? 0 : imageHeight);
	if (customBox) {
		lineBase = Math.max(lineBase, customBox.y + customBox.height + LINE_BOTTOM_PAD);
	}

	const rawLines = question.line_fill
		? (candidateHeightMm !== undefined
			? Math.max(1, Math.round((candidateHeightMm - lineBase - LINE_BOTTOM_PAD) / spacing))
			: Math.max(1, Math.min(100, Math.round(question.lines ?? 5))))
		: Math.max(0, Math.min(100, Math.round(question.lines ?? 5)));
	let fitted = lineBase + (rawLines * spacing) + LINE_BOTTOM_PAD;
	if (maxHeightMm !== undefined && Number.isFinite(maxHeightMm)) {
		if (question.line_fill) {
			const maxLines = Math.max(1, Math.floor(((maxHeightMm - lineBase - LINE_BOTTOM_PAD) + 0.05) / spacing));
			const clampedLines = Math.min(rawLines, maxLines);
			fitted = Math.min(maxHeightMm, lineBase + (clampedLines * spacing) + LINE_BOTTOM_PAD);
		} else {
			fitted = Math.min(maxHeightMm, fitted);
		}
	}

	return round3(Math.max(12, Math.ceil(fitted * 1000) / 1000));
}

export function snapLineFillResize(
	template: Template,
	question: Question,
	regionIndex: number,
	rect: Region,
	resizeEdge: 'top' | 'bottom',
): Region {
	const baseRegion = question.regions[regionIndex] || rect;
	const rcfg = resolveRegionConfig(question, baseRegion, regionIndex);
	if (rcfg.style !== 'line' || !rcfg.line_fill) {
		return rect;
	}

	const bounds = columnBounds(template, rect.page, rect.x + (rect.width / 2));
	const maxH = resizeEdge === 'top'
		? Math.max(12, (rect.y + rect.height) - bounds.top)
		: Math.max(12, bounds.bottom - rect.y);
	const nextH = fitLineModeHeightMm(
		template,
		{
			number: question.number,
			print_label: question.print_label,
			note: rcfg.note,
			show_number: rcfg.show_number,
			content_html: rcfg.content_html,
			image_asset_id: rcfg.image_asset_id,
			image_height: rcfg.image_height,
			image_box: rcfg.image_box,
			style: rcfg.style,
			lines: rcfg.lines,
			line_spacing: rcfg.line_spacing,
			line_fill: rcfg.line_fill,
			cell_size: rcfg.cell_size,
		},
		rect.width,
		rect.height,
		maxH,
		rcfg.is_auto_cont,
	);
	if (resizeEdge === 'top') {
		const fixedBottom = rect.y + rect.height;
		const nextY = round3(Math.max(bounds.top, fixedBottom - nextH));
		const adjustedH = round3(fixedBottom - nextY);
		const oldBox = baseRegion.image_box;
		const nextImageBox = oldBox
			? adjustImageBoxForTopResize(oldBox, baseRegion.y, nextY, adjustedH)
			: undefined;
		return {
			...rect,
			y: nextY,
			height: adjustedH,
			min_height: adjustedH,
			anchor_y: nextY,
			...(nextImageBox ? {image_box: nextImageBox} : {}),
		};
	}

	return {
		...rect,
		height: nextH,
		min_height: nextH,
	};
}

export function uniformSubjectiveWidths(template: Template): Template {
	const noteSize = templateFontSizePt(template, 'note');
	const noteFontCss = templateFontStack(template, 'note');
	const questions = (template.questions || []).map(q => q.type !== 'subjective'
		? q
		: {
			...q,
			regions: (q.regions || []).map(r => {
				const {left, width} = columnBounds(template, r.page, r.x);
				return {...r, x: left, width};
			}),
		});
	const print_notes = template.print_notes?.map(n => {
		const {left, width, top} = columnBounds(template, n.page, n.x);
		const measured = Math.max(5.5, measureHtmlHeightMm(n.html, width, noteSize, template.leading ?? 13, true, noteFontCss));
		const overlay = isOverlayNote(n);
		const y = overlay
			? clamp(n.y, 0, Math.max(0, 297 - measured))
			: Math.max(top, n.y);
		return {
			...n,
			overlay,
			x: left,
			width,
			y: round3(y),
			height: round3(measured),
		};
	});
	const forbidden_regions = template.forbidden_regions?.map(r => {
		const {left, width, top, bottom} = columnBounds(template, r.page, r.x);
		return {
			...r,
			x: left,
			width,
			y: round3(Math.max(top, Math.min(Math.max(top, bottom - r.height), r.y))),
		};
	});
	return {
		...template,
		questions,
		...(print_notes ? {print_notes} : {}),
		...(forbidden_regions ? {forbidden_regions} : {}),
	};
}

export type ResolvedRegionConfig = {
	is_auto_cont: boolean;
	style: string;
	line_fill: boolean;
	line_spacing: number;
	lines: number;
	cell_size: number;
	show_number: boolean;
	note: string;
	content_html: string;
	image_asset_id?: string;
	image_height: number;
	image_box?: ImageBox;
};

export function createFreshSubjectiveRegion(base: Region): Region {
	return {
		page: base.page,
		x: base.x,
		y: base.y,
		width: base.width,
		height: base.height,
		...(base.min_height !== undefined ? {min_height: base.min_height} : {}),
		...(base.anchor_page !== undefined ? {anchor_page: base.anchor_page} : {}),
		...(base.anchor_x !== undefined ? {anchor_x: base.anchor_x} : {}),
		...(base.anchor_y !== undefined ? {anchor_y: base.anchor_y} : {}),
		style: 'line',
		line_fill: true,
		line_spacing: 8.5,
		lines: 5,
		show_number: false,
		note: '',
		content_html: '',
		image_asset_id: undefined,
		image_height: undefined,
		image_box: undefined,
	};
}

export function resolveRegionConfig(question: Question, region: Region | undefined, regionIndex: number): ResolvedRegionConfig {
	const regions = question.regions || [];
	const r = region || ({} as Partial<Region>);
	const isAutoCont = question.type === 'subjective' && regionIndex > 0 && Boolean(r.auto_split);
	if (isAutoCont) {
		const first = regions[0] || ({} as Partial<Region>);
		const firstHasStyle = first.style !== undefined && first.style !== null;
		const style = firstHasStyle ? String(first.style) : (question.style || 'line');
		const line_fill =
			first.line_fill !== undefined && first.line_fill !== null
				? Boolean(first.line_fill)
				: firstHasStyle
					? style === 'line'
					: Boolean(question.line_fill);
		return {
			is_auto_cont: true,
			style,
			line_fill,
			line_spacing: first.line_spacing ?? (firstHasStyle ? 8.5 : (question.line_spacing ?? 8.5)),
			lines:
				r.split_content && r.lines !== undefined && r.lines !== null
					? r.lines
					: (first.lines ?? (firstHasStyle ? 5 : (question.lines ?? 5))),
			cell_size: first.cell_size ?? (firstHasStyle ? 8 : (question.cell_size ?? 8)),
			show_number: false,
			note: '',
			content_html: r.content_html !== undefined && r.content_html !== null ? String(r.content_html) : '',
			image_asset_id: undefined,
			image_height: 0,
			image_box: undefined,
		};
	}

	const hasOwnStyle = r.style !== undefined && r.style !== null;
	const style = hasOwnStyle ? String(r.style) : (question.style || 'line');
	const line_fill =
		r.line_fill !== undefined && r.line_fill !== null
			? Boolean(r.line_fill)
			: hasOwnStyle
				? style === 'line'
				: Boolean(question.line_fill);
	return {
		is_auto_cont: false,
		style,
		line_fill,
		line_spacing: r.line_spacing ?? (hasOwnStyle ? 8.5 : (question.line_spacing ?? 8.5)),
		lines: r.lines ?? (hasOwnStyle ? 5 : (question.lines ?? 5)),
		cell_size: r.cell_size ?? (hasOwnStyle ? 8 : (question.cell_size ?? 8)),
		show_number:
			r.show_number !== undefined && r.show_number !== null
				? Boolean(r.show_number)
				: regionIndex > 0
					? false
					: question.show_number !== false,
		note:
			r.note !== undefined && r.note !== null
				? String(r.note)
				: regionIndex > 0
					? ''
					: (question.note || ''),
		content_html:
			r.content_html !== undefined && r.content_html !== null
				? String(r.content_html)
				: regionIndex > 0
					? ''
					: (question.content_html || ''),
		image_asset_id:
			'image_asset_id' in r
				? r.image_asset_id || undefined
				: regionIndex > 0
					? undefined
					: question.image_asset_id || undefined,
		image_height:
			r.image_height !== undefined && r.image_height !== null
				? r.image_height
				: regionIndex > 0
					? 25
					: (question.image_height ?? 25),
		image_box:
			'image_box' in r
				? r.image_box
				: regionIndex > 0
					? undefined
					: question.image_box,
	};
}

function adjustImageBoxForTopResize(box: ImageBox, oldY: number, newY: number, newHeight: number): ImageBox {
	const clampedH = Math.max(4, Math.min(newHeight, box.height));
	const shiftedY = box.y + (oldY - newY);
	const clampedY = clamp(shiftedY, 0, Math.max(0, newHeight - clampedH));
	return {
		...box,
		y: round3(clampedY),
		height: round3(clampedH),
	};
}

export function syncSubjectiveQuestionHeights(
	template: Template,
	targetIds?: Set<string>,
	options?: {fitLineHeight?: boolean; fitRegionIndex?: number; snapLineFillFromCurrent?: boolean},
): Template {
	const questions = template.questions.map(q => {
		if (q.type !== 'subjective' || (targetIds && !targetIds.has(q.id))) {
			return q;
		}

		if (q.parts || q.print_parts) {
			return q;
		}

		if (!q.regions.length) {
			return q;
		}

		const nextRegions = q.regions.map((r, idx) => {
			const {left, width, bottom} = columnBounds(template, r.page, r.x + (r.width / 2));
			const rcfg = resolveRegionConfig(q, r, idx);
			const qMetrics = {
				number: q.number,
				print_label: q.print_label,
				note: rcfg.note,
				show_number: rcfg.show_number,
				content_html: rcfg.content_html,
				image_asset_id: rcfg.image_asset_id,
				image_height: rcfg.image_height,
				image_box: rcfg.image_box,
				style: rcfg.style,
				lines: rcfg.lines,
				line_spacing: rcfg.line_spacing,
				line_fill: rcfg.line_fill,
				cell_size: rcfg.cell_size,
			};
			const req = subjectiveRequiredHeightMm(template, qMetrics, width, rcfg.lines);
			const shouldFitLine =
				options?.fitLineHeight === true
				&& (options.fitRegionIndex === undefined || options.fitRegionIndex === idx)
				&& rcfg.style === 'line';
			if (shouldFitLine) {
				const maxH = Math.max(12, bottom - r.y);
				const fitted = fitLineModeHeightMm(
					template,
					qMetrics,
					width,
					rcfg.line_fill && options.snapLineFillFromCurrent ? r.height : undefined,
					rcfg.line_fill ? maxH : undefined,
					rcfg.is_auto_cont,
				);
				const nextHeight = round3(Math.max(12, fitted));
				return {
					...r,
					x: left,
					width,
					height: nextHeight,
					min_height: nextHeight,
				};
			}

			// Preserve user-customized heights; only expand when below minimum required height.
			const currentH = typeof r.height === 'number' && Number.isFinite(r.height) ? r.height : 12;
			const nextHeight = round3(Math.max(currentH, 12, req));
			const prevMin = typeof r.min_height === 'number' && Number.isFinite(r.min_height) ? r.min_height : currentH;
			const nextMin = round3(Math.max(12, Math.min(nextHeight, Math.max(prevMin, req))));
			return {
				...r,
				x: left,
				width,
				height: nextHeight,
				min_height: nextMin,
			};
		});
		return {...q, regions: nextRegions};
	});
	return {...template, questions};
}

export function subjectiveRegion(
	template: Template,
	page: number,
	start: Point,
	end: Point,
	existing?: Region,
	resize: boolean | 'top' | 'bottom' = false,
): Region {
	const dx = end.x - start.x;
	const dy = end.y - start.y;
	const isResize = Boolean(resize);
	const anchorX = existing
		? (isResize ? existing.x + (existing.width / 2) : existing.x + dx + (existing.width / 2))
		: start.x;
	const {left, width, top, bottom} = columnBounds(template, page, anchorX);
	const a = clamp(start.y, top, bottom),
		b = clamp(end.y, top, bottom);
	let y: number;
	let height: number;
	let nextImageBox: ImageBox | undefined;
	if (!existing) {
		y = Math.min(a, b);
		height = Math.max(12, Math.abs(b - a));
	} else if (resize === 'top') {
		const fixedBottom = existing.y + existing.height;
		y = clamp(end.y, top, Math.max(top, fixedBottom - 8));
		height = Math.max(8, fixedBottom - y);
		if (existing.image_box) {
			nextImageBox = adjustImageBoxForTopResize(existing.image_box, existing.y, round3(y), round3(height));
		}
	} else if (isResize) {
		y = existing.y;
		height = clamp(end.y - existing.y, 8, bottom - existing.y);
		if (existing.image_box && existing.image_box.y + existing.image_box.height > height) {
			const clampedH = Math.max(4, Math.min(height, existing.image_box.height));
			nextImageBox = {
				...existing.image_box,
				y: round3(Math.max(0, height - clampedH)),
				height: round3(clampedH),
			};
		}
	} else {
		y = clamp(existing.y + dy, top, Math.max(top, bottom - existing.height));
		height = existing.height;
	}

	const next: Region = {
		...existing,
		page,
		x: left,
		y: round3(y),
		width,
		height: round3(height),
		min_height: round3(height),
		anchor_page: page,
		anchor_x: left,
		anchor_y: round3(y),
		...(nextImageBox ? {image_box: nextImageBox} : {}),
	};
	return existing ? next : createFreshSubjectiveRegion(next);
}

export function noteRegion(template: Template, page: number, start: Point, end: Point, existing?: PrintNote | Region, _resize = false): Region {
	const anchorX = existing ? existing.x + (end.x - start.x) + (existing.width / 2) : start.x;
	const {left, width, top, bottom} = columnBounds(template, page, anchorX);
	const height = existing ? Math.max(5.5, existing.height) : 5.5;
	const rawY = existing ? existing.y + end.y - start.y : Math.min(start.y, end.y);
	const overlay = existing ? (!('overlay' in existing) || isOverlayNote(existing)) : false;
	const minY = overlay ? 0 : top;
	const maxY = Math.max(minY, (overlay ? 297 : bottom) - height);
	const y = clamp(Math.round(rawY * 2) / 2, minY, maxY);
	return {
		page,
		x: left,
		y: round3(y),
		width,
		height: round3(height),
	};
}

export function intersects(a: Region, b: Region) {
	return (
		a.page === b.page
		&& a.x < b.x + b.width - 0.002
		&& b.x < a.x + a.width - 0.002
		&& a.y < b.y + b.height - 0.002
		&& b.y < a.y + a.height - 0.002
	);
}

export function intersectionRect(a: Region, b: Region): Region | null {
	if (!intersects(a, b)) {
		return null;
	}

	const x = Math.max(a.x, b.x);
	const y = Math.max(a.y, b.y);
	const right = Math.min(a.x + a.width, b.x + b.width);
	const bottom = Math.min(a.y + a.height, b.y + b.height);
	if (right - x <= 0.002 || bottom - y <= 0.002) {
		return null;
	}

	return {
		page: a.page, x: round3(x), y: round3(y), width: round3(right - x), height: round3(bottom - y),
	};
}

export function forbiddenRegion(template: Template, page: number, start: {x: number; y: number}, end: {x: number; y: number}, existing?: Region, resize = false): Region {
	const anchor = existing ? (resize ? existing.x : existing.x + end.x - start.x) : start.x;
	const {left, width, top, bottom} = columnBounds(template, page, anchor);
	let region: Region;
	if (existing && !resize) {
		region = {
			...existing, page, x: left, width, y: clamp(existing.y + end.y - start.y, top, Math.max(top, bottom - existing.height)),
		};
	} else if (existing) {
		region = {
			...existing, page, x: left, width, height: clamp(end.y - existing.y, 8, bottom - existing.y),
		};
	} else {
		const y1 = clamp(start.y, top, bottom),
			y2 = clamp(end.y, top, bottom);
		region = {
			page, x: left, y: Math.min(y1, y2), width, height: Math.max(8, Math.abs(y1 - y2)),
		};
	}

	return {
		...region,
		x: left,
		width,
		y: Math.round(region.y * 10) / 10,
		height: Math.round(region.height * 10) / 10,
	};
}

export function forbiddenConflict(template: Template, region: Region, index?: number) {
	if (region.width < 10 || region.height < 8) {
		return '禁答区至少宽10毫米、高8毫米';
	}

	const occupied = [
		...template.questions.flatMap(q => q.regions),
		...(template.objective_groups || []),
		...(template.print_notes || []).filter(n => !isOverlayNote(n)),
		...(template.forbidden_regions || []).filter((_, i) => i !== index),
	];
	return occupied.some(r => intersects(r, region)) ? '禁答区与已有区域重叠，请调整位置或大小' : '';
}

function occupiedOnPage(template: Template, page: number): Region[] {
	return [
		...template.questions.flatMap(q => q.regions),
		...(template.objective_groups || []),
		...(template.print_notes || []).filter(n => !isOverlayNote(n)),
		...(template.forbidden_regions || []),
	].filter(r => r.page === page);
}

export function findOpenBandInColumns(template: Template, currentPage: number, defaultHeight: number): {page: number; x: number; y: number; width: number; top: number; bottom: number; fits: boolean} {
	const targetPage = Math.max(1, Math.min(template.sides || 1, currentPage || 1));
	const columns = allColumnBounds(template, targetPage);
	const occupied = occupiedOnPage(template, targetPage);
	let fallback: {page: number; x: number; y: number; width: number; top: number; bottom: number; fits: boolean} | null = null;
	for (const col of columns) {
		const colOccupied = occupied.filter(r => r.x < col.right && r.x + r.width > col.left).sort((a, b) => a.y - b.y);
		let y = col.top;
		for (const obs of colOccupied) {
			if (obs.y < y + defaultHeight && obs.y + obs.height > y) {
				y = obs.y + obs.height + 1.0;
			}
		}

		const candidate = {
			page: targetPage, x: col.left, y: round3(y), width: col.width, top: col.top, bottom: col.bottom, fits: y + defaultHeight <= col.bottom + 0.001,
		};
		if (!fallback) {
			fallback = {...candidate, y: round3(Math.min(Math.max(col.top, y), Math.max(col.top, col.bottom - defaultHeight)))};
		}

		if (candidate.fits) {
			return candidate;
		}
	}

	return fallback || {
		page: targetPage, x: 12, y: sheetBodyTop(template, targetPage, 0), width: template.paper === 'A3' ? 194 : 186, top: sheetBodyTop(template, targetPage, 0), bottom: SHEET_BODY_BOTTOM, fits: false,
	};
}

export function initialSubjectiveRegion(template: Template, currentPage: number): Region | null {
	const slot = findOpenBandInColumns(template, currentPage, 22);
	if (!slot.fits && !template.auto_subjective_layout) {
		return {
			page: slot.page, x: slot.x, y: slot.y, width: slot.width, height: 22, min_height: 22,
			anchor_page: slot.page, anchor_x: slot.x, anchor_y: slot.y,
		};
	}

	return {
		page: slot.page, x: slot.x, y: slot.y, width: slot.width, height: 22, min_height: 22,
		anchor_page: slot.page, anchor_x: slot.x, anchor_y: slot.y,
	};
}

export function initialNoteRegion(template: Template, currentPage: number, id = crypto.randomUUID()): PrintNote {
	const slot = findOpenBandInColumns(template, currentPage, 5.5);
	return {
		id,
		page: slot.page,
		x: slot.x,
		y: slot.y,
		width: slot.width,
		height: 5.5,
		html: '',
		overlay: false,
	};
}

export const AUTO_FORBIDDEN_MIN_GAP_MM = 34.0; // > 4 lines at 8.5mm/line

export function computeAutoForbiddenRegions(template: Template): Region[] {
	const sides = Math.max(1, template.sides || 1);
	const fixed: Region[] = [
		...(template.questions || []).flatMap(q => q.regions || []),
		...(template.objective_groups || []).map(g => ({
			page: g.page, x: g.x, y: g.y, width: g.width, height: g.height,
		})),
		...(template.print_notes || []).filter(n => !isOverlayNote(n)).map(n => ({
			page: n.page, x: n.x, y: n.y, width: n.width, height: n.height,
		})),
		...(template.forbidden_regions || []).filter(r => !r.auto),
	];
	const autoRegions: Region[] = [];
	for (let page = 1; page <= sides; page++) {
		const cols = allColumnBounds(template, page);
		for (const col of cols) {
			const spans: [number, number][] = [];
			for (const item of fixed) {
				if (item.page !== page) {
					continue;
				}

				if (item.width <= 0 || item.height <= 0 || item.x >= col.right - 0.05 || item.x + item.width <= col.left + 0.05) {
					continue;
				}

				const y0 = Math.max(col.top, item.y);
				const y1 = Math.min(col.bottom, item.y + item.height);
				if (y1 > y0) {
					spans.push([y0, y1]);
				}
			}

			spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
			const merged: [number, number][] = [];
			for (const [y0, y1] of spans) {
				const last = merged[merged.length - 1];
				if (last && y0 <= last[1] + 0.5) {
					last[1] = Math.max(last[1], y1);
				} else {
					merged.push([y0, y1]);
				}
			}

			let cursor = col.top;
			const gaps: [number, number][] = [];
			for (const [y0, y1] of merged) {
				if (y0 > cursor) {
					gaps.push([cursor, y0]);
				}

				cursor = Math.max(cursor, y1);
			}

			if (col.bottom > cursor) {
				gaps.push([cursor, col.bottom]);
			}

			for (const [g0, g1] of gaps) {
				if (g1 - g0 > AUTO_FORBIDDEN_MIN_GAP_MM) {
					const padTop = g0 <= col.top + 0.05 ? 1.0 : 1.5;
					const padBot = g1 >= col.bottom - 0.05 ? 1.0 : 1.5;
					const fy = round3(g0 + padTop);
					const fh = round3(g1 - padBot - fy);
					if (fh >= 8 && col.width >= 10) {
						autoRegions.push({
							page, x: col.left, y: fy, width: col.width, height: fh, auto: true,
						});
					}
				}
			}
		}
	}

	return autoRegions;
}

export function syncAutoForbiddenRegions(template: Template): Region[] {
	const manual = (template.forbidden_regions || []).filter(r => !r.auto);
	if (!template.auto_forbidden_regions) {
		return manual;
	}

	return [...manual, ...computeAutoForbiddenRegions({...template, forbidden_regions: manual})];
}

type ColumnSlot = ReturnType<typeof columnBounds> & {page: number};

function allSlots(template: Template): ColumnSlot[] {
	const sides = Math.max(1, template.sides || 1);
	const out: ColumnSlot[] = [];
	for (let p = 1; p <= sides; p++) {
		for (const col of allColumnBounds(template, p)) {
			out.push({...col, page: p});
		}
	}

	return out;
}

function slotIndexFor(slots: ColumnSlot[], page: number, x: number): number {
	let best = 0;
	let bestDist = Infinity;
	for (let i = 0; i < slots.length; i++) {
		if (slots[i].page !== page) {
			continue;
		}

		const dist = Math.abs(slots[i].left - x);
		if (dist < bestDist) {
			bestDist = dist;
			best = i;
		}
	}

	return best;
}

function slotObstacles(template: Template, qid: string, slot: ColumnSlot): {y0: number; y1: number}[] {
	const items: Region[] = [
		...(template.questions || []).filter(q => q.id !== qid).flatMap(q => q.regions || []),
		...(template.objective_groups || []).map(g => ({
			page: g.page, x: g.x, y: g.y, width: g.width, height: g.height,
		})),
		...(template.print_notes || []).filter(n => !isOverlayNote(n)).map(n => ({
			page: n.page, x: n.x, y: n.y, width: n.width, height: n.height,
		})),
		...(template.forbidden_regions || []).filter(r => !r.auto),
	];
	return items
		.filter(r => r.page === slot.page && r.x < slot.right - 0.05 && r.x + r.width > slot.left + 0.05)
		.map(r => ({y0: r.y, y1: r.y + r.height}))
		.sort((a, b) => a.y0 - b.y0);
}

const REGION_CONFIG_FIELDS = [
	'style',
	'line_fill',
	'line_spacing',
	'lines',
	'cell_size',
	'show_number',
	'note',
	'content_html',
	'image_asset_id',
	'image_height',
	'image_box',
	'part_number',
	'print_part',
] as const;

function copyRegionConfig(source?: Region): Partial<Region> {
	if (!source) {
		return {};
	}

	const out: Partial<Region> = {};
	for (const key of REGION_CONFIG_FIELDS) {
		if (key in source && source[key] !== undefined) {
			(out as Record<string, unknown>)[key] = source[key];
		}
	}

	return out;
}

const SPLIT_DERIVED_KEYS = new Set([
	'auto_split',
	'total_height',
	'split_content',
	'split_content_source',
	'split_content_only',
	'split_total_lines',
	'split_lines_source',
]);

function restoreMergedRegionConfig(existing: Region[]): Partial<Region> {
	const first = existing[0] || ({} as Region);
	const base = copyRegionConfig(first);
	const hasSplitContent = existing.some(r => r.split_content);
	if (hasSplitContent) {
		const joinedHtml = existing.map(r => r.content_html || '').join('');
		if (joinedHtml || 'content_html' in first) {
			base.content_html = joinedHtml;
		}
	}

	const rec = first as Record<string, unknown>;
	if (typeof rec.split_total_lines === 'number' && rec.split_total_lines > 0) {
		base.lines = rec.split_total_lines;
	} else if (hasSplitContent && existing.every(r => typeof r.lines === 'number')) {
		const summed = existing.reduce((s, r) => s + (r.lines || 0), 0);
		if (summed > 0) {
			base.lines = summed;
		}
	}

	return base;
}

function stripSplitMeta(region: Region): Region {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(region)) {
		if (!SPLIT_DERIVED_KEYS.has(k)) {
			out[k] = v;
		}
	}

	return out as Region;
}

function splitAcrossSlotsFromAnchor(
	template: Template,
	qid: string,
	startSlotIdx: number,
	startY: number,
	totalHeight: number,
	minFirstH: number,
	baseConfig?: Region,
	existingSegments?: Region[],
): Region[] {
	const slots = allSlots(template);
	if (!slots.length) {
		return [];
	}

	const targetTotal = Math.max(12, round3(totalHeight));
	let remaining = targetTotal;
	const result: Region[] = [];
	for (let idx = Math.max(0, startSlotIdx); idx < slots.length && remaining > 0.005; idx++) {
		const slot = slots[idx];
		const obs = slotObstacles(template, qid, slot);
		let y = clamp(idx === startSlotIdx ? startY : slot.top, slot.top, Math.max(slot.top, slot.bottom - 12));
		const needMin = result.length === 0 ? Math.min(targetTotal, minFirstH) : Math.min(12, remaining);
		for (const o of obs) {
			if (o.y0 < y + needMin && o.y1 > y) {
				y = o.y1 + 1.0;
			}
		}

		let nextTop = slot.bottom;
		for (const o of obs) {
			if (o.y0 >= y) {
				nextTop = Math.min(nextTop, o.y0 - 1.0);
				break;
			}
		}

		const avail = Math.max(0, nextTop - y);
		if (avail + 0.005 < needMin && idx < slots.length - 1) {
			continue;
		}

		let segH = round3(Math.min(remaining, idx === slots.length - 1 ? Math.max(avail, remaining) : avail));
		if (remaining - segH > 0.005 && remaining - segH < 12 && segH - (12 - (remaining - segH)) >= needMin) {
			segH = round3(remaining - 12);
		}

		segH = Math.max(8, segH);
		result.push({
			page: slot.page,
			x: slot.left,
			y: round3(y),
			width: slot.width,
			height: segH,
			min_height: segH,
			anchor_page: slot.page,
			anchor_x: slot.left,
			anchor_y: round3(y),
		});
		remaining = round3(remaining - segH);
	}

	const mergedCfg = existingSegments?.length ? restoreMergedRegionConfig(existingSegments) : copyRegionConfig(baseConfig);
	if (result.length > 1) {
		const finalTotal = round3(result.reduce((s, r) => s + r.height, 0));
		const preservePerSegSplit = !!existingSegments && existingSegments.length === result.length && existingSegments.some(r => r.split_content);
		const firstRec = (existingSegments?.[0] || {}) as Record<string, unknown>;
		return result.map((r, idx) => {
			if (preservePerSegSplit) {
				const oldR = existingSegments[idx];
				return {
					...stripSplitMeta(oldR),
					...r,
					auto_split: true,
					total_height: finalTotal,
					split_content: true,
					...(idx === 0 && firstRec.split_content_source !== undefined ? {split_content_source: firstRec.split_content_source} : {}),
					...(idx === 0 && firstRec.split_total_lines !== undefined ? {split_total_lines: firstRec.split_total_lines} : {}),
					...(idx === 0 && firstRec.split_lines_source !== undefined ? {split_lines_source: firstRec.split_lines_source} : {}),
				} as Region;
			}

			return idx === 0
				? {
					...mergedCfg,
					...r,
					auto_split: true,
					total_height: finalTotal,
				}
				: {
					...r,
					auto_split: true,
					total_height: finalTotal,
				};
		});
	}

	if (result.length === 1) {
		return [{
			...mergedCfg,
			...result[0],
		}];
	}

	return result;
}

export function moveLinkedSplitRegions(
	template: Template,
	question: Question,
	regionIndex: number,
	targetRect: Region,
	resize: boolean | 'top' | 'bottom',
): Region[] {
	const existing = question.regions || [];
	const oldSeg = existing[regionIndex];
	if (!oldSeg) {
		return existing;
	}

	const slots = allSlots(template);
	if (!slots.length) {
		return existing;
	}

	const isAutoSplit = existing.length > 1 && existing.some(r => r.auto_split);
	const isResize = Boolean(resize);
	const targetSlot = columnBounds(template, targetRect.page, targetRect.x + (targetRect.width / 2));

	// Keep single non-split regions cleanly in their target slot with all attributes intact.
	if (!isAutoSplit && existing.length === 1) {
		if (isResize || targetRect.height <= targetSlot.bottom - targetSlot.top + 0.001) {
			const nextY = round3(clamp(targetRect.y, targetSlot.top, Math.max(targetSlot.top, targetSlot.bottom - targetRect.height)));
			const nextH = round3(targetRect.height);
			const updated: Region = {
				...oldSeg,
				page: targetRect.page,
				x: targetSlot.left,
				y: nextY,
				width: targetSlot.width,
				height: nextH,
				min_height: nextH,
				anchor_page: targetRect.page,
				anchor_x: targetSlot.left,
				anchor_y: nextY,
				...(targetRect.image_box !== undefined ? {image_box: targetRect.image_box} : {}),
			};
			return [updated];
		}
	}

	const minFirstH = Math.max(18, Math.min(24, subjectiveRequiredHeightMm(template, {...question, lines: 1, line_fill: true}, slots[0].width)));
	const currentTotal =
		existing.length > 1 && typeof existing[0].total_height === 'number' && existing[0].total_height > 0
			? existing[0].total_height
			: existing.reduce((s, r) => s + r.height, 0);

	if (isResize) {
		const deltaH = targetRect.height - oldSeg.height;
		const nextTotal = Math.max(minFirstH, round3(currentTotal + deltaH));
		const anchor = existing[0];
		const anchorIdx = resize === 'top' && regionIndex === 0
			? slotIndexFor(slots, targetRect.page, targetRect.x)
			: slotIndexFor(slots, anchor.page, anchor.x);
		const anchorY = resize === 'top' && regionIndex === 0 ? targetRect.y : anchor.y;
		const split = splitAcrossSlotsFromAnchor(template, question.id, anchorIdx, anchorY, nextTotal, minFirstH, anchor, existing);
		return split.length ? split : existing;
	}

	if (regionIndex === 0) {
		const targetIdx = slotIndexFor(slots, targetRect.page, targetRect.x);
		const split = splitAcrossSlotsFromAnchor(template, question.id, targetIdx, targetRect.y, currentTotal, minFirstH, existing[0], existing);
		return split.length ? split : existing;
	}

	// Dragging a continuation segment shifts the anchor proportionally so both ends move in sync while total height stays constant.
	const oldIdx = slotIndexFor(slots, oldSeg.page, oldSeg.x);
	const newIdx = slotIndexFor(slots, targetRect.page, targetRect.x);
	const dy = targetRect.y - oldSeg.y;
	const anchor = existing[0];
	const anchorIdx = slotIndexFor(slots, anchor.page, anchor.x);
	const shiftedAnchorIdx = clamp(anchorIdx + (newIdx - oldIdx), 0, slots.length - 1);
	const shiftedSlot = slots[shiftedAnchorIdx];
	const nextAnchorY = clamp(anchor.y + dy, shiftedSlot.top, Math.max(shiftedSlot.top, shiftedSlot.bottom - minFirstH));
	const split = splitAcrossSlotsFromAnchor(template, question.id, shiftedAnchorIdx, nextAnchorY, currentTotal, minFirstH, anchor, existing);
	return split.length ? split : existing;
}
