import type {PrintNote, Region, Template} from './api';
import {choiceCenters} from './objectiveLayout';
import type {TextTarget} from './sheetEditing';
import {
	SHEET_BODY_BOTTOM,
	allColumnBounds,
	measureHtmlHeightMm,
	resolveRegionConfig,
	sheetBodyTop,
	subjectiveHeaderHeightMm,
	subjectiveInsetXMm,
	subjectiveRichTopPadMm,
	templateFontSizePt,
	templateFontStack,
	trimNoteHtml,
} from './sheetRegions';
import {questionNumberStr} from './questionNumbers';
import {sanitizeRichHtml} from './sanitizeRichHtml';

const COLUMN_FRAME_RED = 'rgb(186, 92, 82)';
const INK = '#000000';
const FOOTER_TEXT = '请在各题目的答题区域内作答，超出黑色矩形边框限定区域的答案无效';
const ABSENCE_TEXT = '缺考考生，由监考员用2B铅笔填涂下面的缺考标记。';
const NOTICE_ITEMS = [
	'1. 答题前，考生须将自己的姓名、准考证号填写清楚，并认真核对条形码上的姓名、准考证号。',
	'2. 选择题部分必须使用2B铅笔填涂；非选择题部分必须使用0.5毫米的黑色签字笔书写，字体工整、笔迹清楚。',
	'3. 请按照题号顺序在各题目的答题区域内作答，超出答题区域书写的答案无效；在草稿纸、试题卷上答题无效。',
	'4. 未在规定区域内答题，每错一个区域扣卷面总分1分。',
	'5. 保持答题纸清洁，不要折叠、不要弄破。',
];

export type CanvasRenderOptions = {
	showOsd?: boolean;
	answerMode?: boolean;
	editing?: TextTarget | null;
	skipRichText?: boolean;
	assetImages?: Map<string, HTMLImageElement>;
	pixelScale?: number;
};

function isV4(template: Template): boolean {
	return (template.layout_version || 2) >= 4;
}

function manualBinding(template: Template): boolean {
	return (template.layout_version || 2) >= 3;
}

function printStyleEnabled(template: Template): boolean {
	return template.print_style === 'standard-v2' && (template.layout_version || 2) >= 3;
}

function noticeEnabled(template: Template): boolean {
	return template.notice_template === 'standard-v1' && (template.layout_version || 2) >= 3;
}

function headerGeometry(template: Template) {
	const count = Math.max(1, Math.min(11, template.candidate_length || 9));
	const right = Math.max(69, 21 + ((count - 1) * 6));
	return {
		left: 15, right, top: 35, bottom: 94, noticeLeft: right + 1,
	};
}

function noticeGeometry(template: Template) {
	const width = template.paper === 'A3' ? 420 : 210;
	const count = manualBinding(template) ? (template.paper === 'A3' ? (template.sheet_columns || 2) : 1) : 1;
	const panelWidth = (width - 24 - ((count - 1) * 8)) / count;
	const left = printStyleEnabled(template)
		? headerGeometry(template).noticeLeft
		: Math.max(70, 22 + (((template.candidate_length || 8) - 1) * 6));
	return {left, width: 12 + panelWidth - left};
}

function absentPosition(template: Template): [number, number] {
	const {left, width} = noticeGeometry(template);
	if (noticeEnabled(template) && (template.notice_layout ?? 2) === 2) {
		return [left + (width * 0.275), 88.5];
	}

	if (noticeEnabled(template)) {
		return [left + width - 10, 44.5];
	}

	const count = manualBinding(template) ? (template.paper === 'A3' ? (template.sheet_columns || 2) : 1) : 1;
	const pageW = template.paper === 'A3' ? 420 : 210;
	const panelW = (pageW - 24 - ((count - 1) * 8)) / count;
	return [12 + panelW - 10, 46];
}

function crc4(bits: number[]): number[] {
	let reg = 0;
	for (const b of bits) {
		reg = ((reg << 1) | (b & 1)) & 0x1f;
		if (reg & 0x10) {
			reg ^= 0x13;
		}
	}

	for (let i = 0; i < 4; i++) {
		reg = (reg << 1) & 0x1f;
		if (reg & 0x10) {
			reg ^= 0x13;
		}
	}

	return [3, 2, 1, 0].map(shift => (reg >> shift) & 1);
}

function sha256FirstByte(input: string): number {
	const bytes = new TextEncoder().encode(input);
	const bitLen = bytes.length * 8;
	const paddedLen = (((bytes.length + 9) + 63) >> 6) << 6;
	const buf = new Uint8Array(paddedLen);
	buf.set(bytes);
	buf[bytes.length] = 0x80;
	const view = new DataView(buf.buffer);
	view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
	view.setUint32(paddedLen - 4, bitLen >>> 0, false);

	const K = [
		0x428a2f98,
		0x71374491,
		0xb5c0fbcf,
		0xe9b5dba5,
		0x3956c25b,
		0x59f111f1,
		0x923f82a4,
		0xab1c5ed5,
		0xd807aa98,
		0x12835b01,
		0x243185be,
		0x550c7dc3,
		0x72be5d74,
		0x80deb1fe,
		0x9bdc06a7,
		0xc19bf174,
		0xe49b69c1,
		0xefbe4786,
		0x0fc19dc6,
		0x240ca1cc,
		0x2de92c6f,
		0x4a7484aa,
		0x5cb0a9dc,
		0x76f988da,
		0x983e5152,
		0xa831c66d,
		0xb00327c8,
		0xbf597fc7,
		0xc6e00bf3,
		0xd5a79147,
		0x06ca6351,
		0x14292967,
		0x27b70a85,
		0x2e1b2138,
		0x4d2c6dfc,
		0x53380d13,
		0x650a7354,
		0x766a0abb,
		0x81c2c92e,
		0x92722c85,
		0xa2bfe8a1,
		0xa81a664b,
		0xc24b8b70,
		0xc76c51a3,
		0xd192e819,
		0xd6990624,
		0xf40e3585,
		0x106aa070,
		0x19a4c116,
		0x1e376c08,
		0x2748774c,
		0x34b0bcb5,
		0x391c0cb3,
		0x4ed8aa4a,
		0x5b9cca4f,
		0x682e6ff3,
		0x748f82ee,
		0x78a5636f,
		0x84c87814,
		0x8cc70208,
		0x90befffa,
		0xa4506ceb,
		0xbef9a3f7,
		0xc67178f2,
	];
	let h0 = 0x6a09e667,
		h1 = 0xbb67ae85,
		h2 = 0x3c6ef372,
		h3 = 0xa54ff53a;
	let h4 = 0x510e527f,
		h5 = 0x9b05688c,
		h6 = 0x1f83d9ab,
		h7 = 0x5be0cd19;
	const w = new Uint32Array(64);

	for (let offset = 0; offset < paddedLen; offset += 64) {
		for (let i = 0; i < 16; i++) {
			w[i] = view.getUint32(offset + (i * 4), false);
		}

		for (let i = 16; i < 64; i++) {
			const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
			const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
			w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
		}

		let a = h0,
			b = h1,
			c = h2,
			d = h3,
			e = h4,
			f = h5,
			g = h6,
			h = h7;
		for (let i = 0; i < 64; i++) {
			const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
			const ch = (e & f) ^ (~e & g);
			const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
			const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const temp2 = (S0 + maj) >>> 0;
			h = g;
			g = f;
			f = e;
			e = (d + temp1) >>> 0;
			d = c;
			c = b;
			b = a;
			a = (temp1 + temp2) >>> 0;
		}

		h0 = (h0 + a) >>> 0;
		h1 = (h1 + b) >>> 0;
		h2 = (h2 + c) >>> 0;
		h3 = (h3 + d) >>> 0;
		h4 = (h4 + e) >>> 0;
		h5 = (h5 + f) >>> 0;
		h6 = (h6 + g) >>> 0;
		h7 = (h7 + h) >>> 0;
	}

	return (h0 >>> 24) & 0xff;
}

export function templateFingerprint(template: Pick<Template, 'id' | 'revision'>): number {
	const tid = String(template.id || '').trim();
	const rev = String(template.revision ?? 0);
	return sha256FirstByte(`${tid}:${rev}`);
}

export function encodePageBits(template: Template, page: number): number[] {
	const pBit = template.paper === 'A3' ? 1 : 0;
	const dBit = (template.sides || 1) >= 2 ? 1 : 0;
	const pg = Math.max(0, Math.min(3, (page || 1) - 1));
	const cols = template.paper === 'A3' ? Math.max(2, Math.min(3, template.sheet_columns || 2)) : 1;
	const fp = templateFingerprint(template);
	const payload = [
		0,
		1,
		pBit,
		dBit,
		(pg >> 1) & 1,
		pg & 1,
		(cols >> 1) & 1,
		cols & 1,
		...Array.from({length: 8}, (_, i) => (fp >> (7 - i)) & 1),
	];
	return [...payload, ...crc4(payload)];
}

export function v4FiducialsMm(width: number, height: number): Array<{id: string; x: number; y: number}> {
	const yTop = 7.0;
	const yBot = height - 5.5;
	if (width >= 350) {
		return [
			{id: 'M1', x: 7.0, y: yTop},
			{id: 'M2', x: width / 2, y: yTop},
			{id: 'M3', x: width - 7.0, y: yTop},
			{id: 'M4', x: 7.0, y: 102.0},
			{id: 'M5', x: width - 7.0, y: 102.0},
			{id: 'M6', x: 7.0, y: 196.0},
			{id: 'M7', x: width - 7.0, y: 196.0},
			{id: 'M8', x: 7.0, y: yBot},
			{id: 'M9', x: 145.0, y: yBot},
			{id: 'M10', x: width / 2, y: yBot},
			{id: 'M11', x: 275.0, y: yBot},
			{id: 'M12', x: width - 7.0, y: yBot},
		];
	}

	return [
		{id: 'M1', x: 7.0, y: yTop},
		{id: 'M2', x: width - 7.0, y: yTop},
		{id: 'M3', x: 7.0, y: 102.0},
		{id: 'M4', x: width - 7.0, y: 102.0},
		{id: 'M5', x: 7.0, y: 196.0},
		{id: 'M6', x: width - 7.0, y: 196.0},
		{id: 'M7', x: 7.0, y: yBot},
		{id: 'M8', x: width / 2, y: yBot},
		{id: 'M9', x: width - 7.0, y: yBot},
	];
}

function v4TopTrackMm(width: number): Array<{x: number; y: number; role: string}> {
	const y = 7.0;
	const pitch = 6.2;
	const slots: number[] = [];
	for (let x = 17.5; x <= width - 17.5 + 1e-6; x += pitch) {
		if (width >= 350 && Math.abs(x - (width / 2)) < 7.0) {
			continue;
		}

		slots.push(x);
	}

	return slots.map((sx, i) => {
		if (i >= 1 && i <= 20) {
			return {x: sx, y, role: `code_${i - 1}`};
		}

		if (i === slots.length - 2) {
			return {x: sx, y, role: 'orient_gap'};
		}

		return {x: sx, y, role: 'sync'};
	});
}

function v4BottomCodeMm(height: number): Array<{x: number; y: number; bitIndex: number | null}> {
	const y = height - 5.5;
	const x0 = 16.5;
	const pitch = 3.55;
	const out: Array<{x: number; y: number; bitIndex: number | null}> = [{x: x0, y, bitIndex: null}];
	for (let i = 0; i < 20; i++) {
		out.push({x: x0 + ((i + 1) * pitch), y, bitIndex: i});
	}

	out.push({x: x0 + (21 * pitch), y, bitIndex: null});
	return out;
}

function roundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
	const radius = Math.max(0, Math.min(r, w / 2, h / 2));
	ctx.beginPath();
	ctx.moveTo(x + radius, y);
	ctx.lineTo(x + w - radius, y);
	ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
	ctx.lineTo(x + w, y + h - radius);
	ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
	ctx.lineTo(x + radius, y + h);
	ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
	ctx.lineTo(x, y + radius);
	ctx.quadraticCurveTo(x, y, x + radius, y);
	ctx.closePath();
}

const PT_TO_MM = 25.4 / 72;

function drawCrispText(
	ctx: CanvasRenderingContext2D,
	text: string,
	xMm: number,
	yMm: number,
	fontMm: number,
	fontWeight: number | string,
	fontFamily: string,
	align: CanvasTextAlign = 'left',
	baseline: CanvasTextBaseline = 'alphabetic',
	maxWidthMm?: number,
) {
	if (!text) {
		return;
	}

	const scale = 10;
	ctx.save();
	ctx.translate(xMm, yMm);
	ctx.scale(1 / scale, 1 / scale);
	let sizePx = fontMm * scale;
	ctx.font = `${fontWeight} ${sizePx}px ${fontFamily}`;
	if (maxWidthMm && maxWidthMm > 0) {
		const measured = ctx.measureText(text).width;
		const limitPx = maxWidthMm * scale;
		if (measured > limitPx && measured > 0) {
			sizePx = Math.max(8, sizePx * (limitPx / measured));
			ctx.font = `${fontWeight} ${sizePx}px ${fontFamily}`;
		}
	}

	ctx.textAlign = align;
	ctx.textBaseline = baseline;
	ctx.fillText(text, 0, 0);
	ctx.restore();
}

function measureCrispTextMm(
	ctx: CanvasRenderingContext2D,
	text: string,
	fontMm: number,
	fontWeight: number | string,
	fontFamily: string,
): number {
	const scale = 10;
	ctx.save();
	ctx.font = `${fontWeight} ${fontMm * scale}px ${fontFamily}`;
	const w = ctx.measureText(text).width / scale;
	ctx.restore();
	return w;
}

function wrapCrispText(
	ctx: CanvasRenderingContext2D,
	text: string,
	maxWidthMm: number,
	fontMm: number,
	fontWeight: number | string,
	fontFamily: string,
): string[] {
	if (!text) {
		return [''];
	}

	const scale = 10;
	const limitPx = maxWidthMm * scale;
	ctx.save();
	ctx.font = `${fontWeight} ${fontMm * scale}px ${fontFamily}`;
	const lines: string[] = [];
	let current = '';
	for (const ch of text) {
		const next = current + ch;
		if (ctx.measureText(next).width > limitPx && current.length > 0) {
			lines.push(current);
			current = ch;
		} else {
			current = next;
		}
	}

	if (current) {
		lines.push(current);
	}

	ctx.restore();
	return lines;
}

const HTML_ENTITY_MAP: Record<string, string> = {
	nbsp: ' ',
	lt: '<',
	gt: '>',
	amp: '&',
	quot: '"',
	'#39': '\'',
};

function decodeBasicEntitiesOnce(text: string): string {
	return text.replace(/&(nbsp|lt|gt|amp|quot|#39);/gi, (match, name: string) => HTML_ENTITY_MAP[name.toLowerCase()] ?? match);
}

function stripHtmlLines(html?: string): string[] {
	if (!html) {
		return [];
	}

	let plain = '';
	if (typeof DOMParser !== 'undefined') {
		const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
		const blockTags = new Set(['p', 'div', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
		const walk = (node: Node) => {
			if (node.nodeType === 3) {
				plain += node.nodeValue || '';
				return;
			}

			if (node.nodeType !== 1) {
				return;
			}

			const el = node as Element;
			const tag = el.tagName.toLowerCase();
			if (tag === 'br') {
				plain += '\n';
				return;
			}

			if (el.hasAttribute('data-answer-line')) {
				plain += '____________';
				return;
			}

			for (const child of Array.from(el.childNodes)) {
				walk(child);
			}

			if (blockTags.has(tag)) {
				plain += '\n';
			}
		};

		walk(doc.body);
	} else {
		let inTag = false;
		let tagBuf = '';
		for (const ch of html) {
			if (ch === '<') {
				inTag = true;
				tagBuf = '';
			} else if (ch === '>') {
				inTag = false;
				const lower = tagBuf.trim().toLowerCase();
				if (lower === 'br' || lower === 'br/' || lower.startsWith('br ') || /^\/(?:p|div|li|tr|h[1-6])\b/.test(lower)) {
					plain += '\n';
				} else if (lower.includes('data-answer-line')) {
					plain += '____________';
				}
			} else if (inTag) {
				tagBuf += ch;
			} else {
				plain += ch;
			}
		}

		plain = decodeBasicEntitiesOnce(plain);
	}

	return plain
		.split('\n')
		.map(l => l.replace(/\s+$/g, ''))
		.filter((l, idx, arr) => l.length > 0 || (idx > 0 && idx < arr.length - 1));
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
	if (!text) {
		return [''];
	}

	const lines: string[] = [];
	let current = '';
	for (const ch of text) {
		const next = current + ch;
		if (ctx.measureText(next).width > maxWidth && current.length > 0) {
			lines.push(current);
			current = ch;
		} else {
			current = next;
		}
	}

	if (current) {
		lines.push(current);
	}

	return lines;
}

function drawV4Marks(ctx: CanvasRenderingContext2D, template: Template, page: number, width: number, height: number, showOsd: boolean) {
	const bits = encodePageBits(template, page);
	const fids = v4FiducialsMm(width, height);

	// Primary fiducials (5.0 x 5.0 mm solid black squares)
	ctx.fillStyle = INK;
	for (const f of fids) {
		ctx.fillRect(f.x - 2.5, f.y - 2.5, 5.0, 5.0);
	}

	// Top timing track + 20-bit optical code
	const track = v4TopTrackMm(width);
	for (const slot of track) {
		if (slot.role === 'orient_gap') {
			if (showOsd) {
				ctx.save();
				ctx.strokeStyle = '#fa8c16';
				ctx.lineWidth = 0.25;
				ctx.setLineDash([0.7, 0.5]);
				ctx.strokeRect(slot.x - 1.75, slot.y - 1.15, 3.5, 2.3);
				ctx.restore();
			}

			continue;
		}

		if (slot.role === 'sync') {
			ctx.fillStyle = INK;
			ctx.fillRect(slot.x - 1.75, slot.y - 1.15, 3.5, 2.3);
		} else if (slot.role.startsWith('code_')) {
			const idx = Number(slot.role.slice(5));
			const bit = bits[idx] ?? 0;
			if (bit === 1) {
				ctx.fillStyle = INK;
				ctx.fillRect(slot.x - 1.75, slot.y - 1.15, 3.5, 2.3);
			} else if (showOsd) {
				ctx.save();
				ctx.strokeStyle = '#1677ff';
				ctx.lineWidth = 0.2;
				ctx.strokeRect(slot.x - 1.75, slot.y - 1.15, 3.5, 2.3);
				ctx.restore();
			}
		}
	}

	// Bottom redundant 20-bit optical code bar
	const bottom = v4BottomCodeMm(height);
	for (const slot of bottom) {
		const bit = slot.bitIndex === null ? 1 : (bits[slot.bitIndex] ?? 0);
		if (bit === 1) {
			ctx.fillStyle = INK;
			ctx.fillRect(slot.x - 1.05, slot.y - 0.9, 2.1, 1.8);
		} else if (showOsd) {
			ctx.save();
			ctx.strokeStyle = '#1677ff';
			ctx.lineWidth = 0.18;
			ctx.strokeRect(slot.x - 1.05, slot.y - 0.9, 2.1, 1.8);
			ctx.restore();
		}
	}

	if (showOsd) {
		ctx.save();
		ctx.strokeStyle = '#52c41a';
		ctx.fillStyle = '#389e0d';
		ctx.lineWidth = 0.35;
		ctx.font = 'bold 2.3px sans-serif';
		ctx.textAlign = 'center';
		ctx.textBaseline = 'bottom';
		for (const f of fids) {
			ctx.strokeRect(f.x - 3.3, f.y - 3.3, 6.6, 6.6);
			ctx.fillText(f.id, f.x, f.y < 20 ? f.y + 6.0 : f.y - 3.6);
		}

		ctx.restore();
	}
}

function drawLegacyMarks(ctx: CanvasRenderingContext2D, width: number, height: number) {
	ctx.fillStyle = INK;
	for (const [x, y] of [[7, 7], [width - 7, 7], [7, height - 7], [width - 7, height - 7]]) {
		ctx.fillRect(x - 2, y - 2, 4, 4);
	}
}

function drawNotices(ctx: CanvasRenderingContext2D, template: Template) {
	const {left, width} = noticeGeometry(template);
	if (width < 54) {
		return;
	}

	const right = left + width;
	const stacked = (template.notice_layout ?? 2) === 2;
	const sans = '"OMP Sans", "Microsoft YaHei", sans-serif';

	ctx.save();
	ctx.fillStyle = INK;
	ctx.strokeStyle = INK;
	ctx.lineWidth = 0.18;

	if (stacked) {
		const split = left + (width * 0.55);
		ctx.strokeRect(left, 35, width, 59);
		ctx.beginPath();
		ctx.moveTo(left, 72);
		ctx.lineTo(right, 72);
		ctx.moveTo(split, 72);
		ctx.lineTo(split, 94);
		ctx.stroke();

		drawCrispText(ctx, '注意事项', left + 2, 39, 7.5 * PT_TO_MM, 400, sans);

		let fontSizePt = 6.5;
		let lines: string[] = [];
		for (const candidatePt of [7.5, 7.0, 6.5, 6.0, 5.5]) {
			const candidateMm = candidatePt * PT_TO_MM;
			const wrapped = NOTICE_ITEMS.flatMap(item => wrapCrispText(ctx, item, width - 4, candidateMm, 400, sans));
			const leadingMm = (candidatePt + 1) * PT_TO_MM;
			if (wrapped.length * leadingMm <= 26.5) {
				fontSizePt = candidatePt;
				lines = wrapped;
				break;
			}

			fontSizePt = candidatePt;
			lines = wrapped;
		}

		const noticeMm = fontSizePt * PT_TO_MM;
		const leadingMm = (fontSizePt + 1) * PT_TO_MM;
		lines.forEach((line, idx) => {
			const y = 43 + (idx * leadingMm);
			if (y <= 71) {
				drawCrispText(ctx, line, left + 2, y, noticeMm, 400, sans);
			}
		});

		drawCrispText(ctx, '考生禁填', left + 2, 76, 7 * PT_TO_MM, 400, sans);
		const absLines = wrapCrispText(ctx, ABSENCE_TEXT, split - left - 4, 6 * PT_TO_MM, 400, sans);
		absLines.forEach((line, idx) => {
			drawCrispText(ctx, line, left + 2, 79.2 + (idx * 2.5), 6 * PT_TO_MM, 400, sans);
		});
		const [ax, ay] = absentPosition(template);
		ctx.strokeRect(ax - 2, ay - 1.5, 4, 3);
		drawCrispText(ctx, '缺考标记', ax, 92.5, 6 * PT_TO_MM, 400, sans, 'center');

		drawCrispText(ctx, '填涂样例', split + 2, 76, 7 * PT_TO_MM, 400, sans);
		drawCrispText(ctx, '正确填涂', split + 2, 80.5, 6 * PT_TO_MM, 400, sans);
		const correctW = measureCrispTextMm(ctx, '正确填涂', 6 * PT_TO_MM, 400, sans);
		ctx.fillRect(split + 2 + correctW + 1.5, 78.5, 4, 2.3);

		drawCrispText(ctx, '错误填涂', split + 2, 84.8, 6 * PT_TO_MM, 400, sans);
		for (let i = 0; i < 4; i++) {
			const x = split + 2 + (i * 5.4);
			const y = 88;
			ctx.strokeRect(x, y, 4, 2.3);
			if (i === 0) {
				ctx.beginPath();
				ctx.moveTo(x, y);
				ctx.lineTo(x + 4, y + 2.3);
				ctx.moveTo(x, y + 2.3);
				ctx.lineTo(x + 4, y);
				ctx.stroke();
			} else if (i === 1) {
				ctx.beginPath();
				ctx.moveTo(x + 0.2, y + 1.1);
				ctx.lineTo(x + 1.5, y + 2.0);
				ctx.lineTo(x + 3.7, y + 0.2);
				ctx.stroke();
			} else if (i === 2) {
				ctx.beginPath();
				ctx.ellipse(x + 2.0, y + 1.15, 1.5, 0.95, 0, 0, Math.PI * 2);
				ctx.stroke();
			} else {
				ctx.fillStyle = '#999999';
				ctx.fillRect(x, y, 1.7, 2.3);
				ctx.fillStyle = INK;
			}
		}
	} else {
		ctx.strokeRect(left, 35, width, 19);
		ctx.strokeRect(left, 54, width, 40);
		drawCrispText(ctx, '考生禁填', left + 2, 38.5, 7.5 * PT_TO_MM, 400, sans);
		drawCrispText(ctx, '注意事项', left + 2, 57.5, 7.5 * PT_TO_MM, 400, sans);
	}

	ctx.restore();
}

function drawHeaderPanel(ctx: CanvasRenderingContext2D, template: Template, page: number) {
	const width = template.paper === 'A3' ? 420 : 210;
	const count = manualBinding(template) ? (template.paper === 'A3' ? (template.sheet_columns || 2) : 1) : 1;
	const titleWidth = manualBinding(template) ? (width - 24 - ((count - 1) * 8)) / count : width - 65;
	const sans = '"OMP Sans", "Microsoft YaHei", sans-serif';

	ctx.save();
	ctx.fillStyle = INK;
	ctx.strokeStyle = INK;

	if (page === 1 || !manualBinding(template)) {
		const titlePt = template.typography?.title_size ?? 13;
		const titleMm = titlePt * PT_TO_MM;
		drawCrispText(
			ctx,
			template.name || '答题卡',
			manualBinding(template) ? 12 + (titleWidth / 2) : 15,
			20,
			titleMm,
			700,
			sans,
			manualBinding(template) ? 'center' : 'left',
			'alphabetic',
			titleWidth - 6,
		);
		if (template.subtitle) {
			const subPt = template.typography?.subtitle_size ?? 9.5;
			drawCrispText(
				ctx,
				template.subtitle,
				manualBinding(template) ? 12 + (titleWidth / 2) : 15,
				25,
				subPt * PT_TO_MM,
				400,
				sans,
				manualBinding(template) ? 'center' : 'left',
				'alphabetic',
				titleWidth - 6,
			);
		}
	}

	if (page !== 1) {
		ctx.restore();
		return;
	}

	const stdNotices = noticeEnabled(template);
	const baseline = template.statistics_layout === 1 ? 32 : (stdNotices ? 33 : 39);
	const infoMm = (stdNotices ? 8 : 9) * PT_TO_MM;
	ctx.lineWidth = 0.25;

	if (template.statistics_layout === 1) {
		const pitch = Math.min(54, (titleWidth - 6) / 2);
		['姓名', '班级'].forEach((label, idx) => {
			const x = 15 + (idx * pitch);
			drawCrispText(ctx, label, x, baseline, infoMm, 400, sans);
			ctx.beginPath();
			ctx.moveTo(x + 9, baseline + 0.4);
			ctx.lineTo(x + pitch - 3, baseline + 0.4);
			ctx.stroke();
		});
	} else if (template.column_frame && isV4(template)) {
		const infoFields: Array<[string, number]> = [
			['学校', 0.28], ['班级', 0.16], ['姓名', 0.18], ['考号', 0.22], ['考场', 0.16],
		];
		const totalW = titleWidth - 6;
		let cursor = 15.0;
		for (const [label, ratio] of infoFields) {
			const seg = totalW * ratio;
			drawCrispText(ctx, label, cursor, baseline, infoMm, 400, sans);
			ctx.beginPath();
			ctx.moveTo(cursor + 6.5, baseline + 0.4);
			ctx.lineTo(cursor + seg - 2.0, baseline + 0.4);
			ctx.stroke();
			cursor += seg;
		}
	} else if (template.column_frame) {
		const fieldW = Math.min(40, (titleWidth - 6) / 3);
		['姓名', '班级', '考场'].forEach((label, idx) => {
			const x = 15 + (idx * fieldW);
			drawCrispText(ctx, label, x, baseline, infoMm, 400, sans);
			ctx.beginPath();
			ctx.moveTo(x + 7, baseline + 0.4);
			ctx.lineTo(x + fieldW - 2, baseline + 0.4);
			ctx.stroke();
		});
	} else {
		drawCrispText(ctx, '姓名：____________  班级：____________  考场：____________', 15, baseline, infoMm, 400, sans);
	}

	const usesCandidate = !(template.statistics_layout === 1 && template.candidate_enabled === false);
	if (usesCandidate) {
		const count = Math.max(1, Math.min(11, template.candidate_length || 9));
		const styled = printStyleEnabled(template);
		const tableLeft = 15;
		const tableRight = 15 + (count * 6);
		const tableW = tableRight - tableLeft;
		const hdr = styled ? headerGeometry(template) : null;
		const top = hdr ? hdr.top : (stdNotices || template.statistics_layout === 1 ? 35 : 41);
		const bottom = hdr ? hdr.bottom : 94;
		const titleBottom = top === 35 ? 43 : 47;
		const writeBottom = top === 35 ? 52 : 53;

		ctx.lineWidth = 0.2;
		ctx.strokeRect(tableLeft, top, tableW, bottom - top);
		ctx.beginPath();
		ctx.moveTo(tableLeft, titleBottom);
		ctx.lineTo(tableRight, titleBottom);
		ctx.moveTo(tableLeft, writeBottom);
		ctx.lineTo(tableRight, writeBottom);
		for (let col = 1; col < count; col++) {
			const vx = tableLeft + (col * 6);
			ctx.moveTo(vx, titleBottom);
			ctx.lineTo(vx, bottom);
		}

		ctx.stroke();

		const titlePt = (titleBottom - top) >= 7.5 ? 8.5 : 7.5;
		drawCrispText(ctx, '考号', (tableLeft + tableRight) / 2, (top + titleBottom) / 2, titlePt * PT_TO_MM, 400, sans, 'center', 'middle', Math.max(4, tableW - 1.5));

		if (!stdNotices && template.statistics_layout !== 1) {
			const [ax, ay] = absentPosition(template);
			drawCrispText(ctx, '缺考标记：', ax - 23, 46, 9 * PT_TO_MM, 400, sans);
			ctx.lineWidth = 0.2;
			ctx.strokeRect(ax - 2, ay - 1.5, 4, 3);
			drawCrispText(ctx, '由监考教师填涂', ax - 24, 51, 7 * PT_TO_MM, 400, sans);
		}

		ctx.lineWidth = 0.18;
		const halfW = 1.65;
		const hook = 0.45;
		const halfH = 1.15;
		for (let col = 0; col < count; col++) {
			const x = 18 + (col * 6);
			for (let digit = 0; digit < 10; digit++) {
				const y = 57 + (digit * 3.5);
				ctx.beginPath();
				for (const dir of [-1, 1]) {
					const edge = x + (dir * halfW);
					const inner = edge - (dir * hook);
					ctx.moveTo(inner, y - halfH);
					ctx.lineTo(edge, y - halfH);
					ctx.lineTo(edge, y + halfH);
					ctx.lineTo(inner, y + halfH);
				}

				ctx.stroke();
				drawCrispText(ctx, String(digit), x, y + 0.05, 5.8 * PT_TO_MM, 400, 'Helvetica, Arial, sans-serif', 'center', 'middle');
			}
		}
	}

	if (stdNotices) {
		drawNotices(ctx, template);
	}

	ctx.restore();
}

function drawColumnFramesAndFooter(ctx: CanvasRenderingContext2D, template: Template, page: number) {
	const width = template.paper === 'A3' ? 420 : 210;
	const height = 297;
	const count = manualBinding(template) ? (template.paper === 'A3' ? (template.sheet_columns || 2) : 1) : 1;
	const pw = (width - 24 - ((count - 1) * 8)) / count;

	ctx.save();
	if (printStyleEnabled(template)) {
		if (template.column_frame) {
			ctx.strokeStyle = COLUMN_FRAME_RED;
			ctx.lineWidth = 0.25;
			const frameBottomFromBottom = isV4(template) ? 10.0 : 8.0;
			const frameBottomY = height - frameBottomFromBottom;
			for (let panel = 0; panel < count; panel++) {
				const left = 12 + (panel * (pw + 8));
				const top = sheetBodyTop(template, page, panel) - (page === 1 && panel === 0 ? 2 : 2.5);
				roundedRect(ctx, left - 0.8, top, pw + 1.6, frameBottomY - top, 2.0);
				ctx.stroke();
			}
		}

		const footerFromBottom = isV4(template) ? 11.4 : 9.5;
		const footerY = height - footerFromBottom;
		ctx.fillStyle = '#404040';
		for (let panel = 0; panel < count; panel++) {
			drawCrispText(
				ctx,
				FOOTER_TEXT,
				12 + (panel * (pw + 8)) + (pw / 2),
				footerY,
				8 * PT_TO_MM,
				400,
				'"OMP Sans", "Microsoft YaHei", sans-serif',
				'center',
				'alphabetic',
				pw - 4,
			);
		}
	}

	if (manualBinding(template)) {
		const grayFromBottom = isV4(template) ? 4.6 : height - 7.5;
		const grayTopY = height - grayFromBottom - 1.5;
		const grays = [255, 192, 128, 64, 0];
		grays.forEach((g, idx) => {
			ctx.fillStyle = `rgb(${g},${g},${g})`;
			ctx.fillRect(width - 44 + (idx * 5), grayTopY, 4, 1.5);
		});
	}

	ctx.restore();
}

function drawObjectiveGroups(
	ctx: CanvasRenderingContext2D,
	template: Template,
	page: number,
	options: CanvasRenderOptions,
) {
	const groups = (template.objective_groups || []).filter(g => g.page === page);
	const managedIds = new Set(groups.map(g => g.id));
	const sans = '"OMP Sans", "Microsoft YaHei", sans-serif';

	ctx.save();
	for (const grp of groups) {
		ctx.fillStyle = '#ffffff';
		ctx.fillRect(grp.x, grp.y, grp.width, grp.height);
		ctx.strokeStyle = INK;
		ctx.lineWidth = 0.2;
		ctx.strokeRect(grp.x, grp.y, grp.width, grp.height);
		if (grp.note) {
			ctx.fillStyle = INK;
			drawCrispText(ctx, grp.note, grp.x + 1.2, grp.y + 3.9, 8.5 * PT_TO_MM, 600, sans, 'left', 'alphabetic', Math.max(12, grp.width - 2.4));
		}
	}

	for (const q of template.questions) {
		if (q.type === 'subjective') {
			continue;
		}

		const tight = q.choice_style === 'compact';
		const bracket = q.choice_style === 'bracket' || tight;
		for (const r of q.regions) {
			if (r.page !== page) {
				continue;
			}

			const inGroup = !!q.choice_group && managedIds.has(q.choice_group);
			ctx.fillStyle = '#ffffff';
			ctx.fillRect(r.x, r.y, r.width, r.height);
			if (!bracket && !inGroup) {
				ctx.strokeStyle = INK;
				ctx.lineWidth = 0.2;
				ctx.strokeRect(r.x, r.y, r.width, r.height);
			}

			if (q.show_number !== false) {
				ctx.fillStyle = INK;
				drawCrispText(ctx, questionNumberStr(q.number), r.x + 1, r.y + (tight ? 3.2 : bracket ? 3.8 : 5), 8 * PT_TO_MM, 400, sans);
			}

			const centers = choiceCenters(q, r);
			for (const item of centers) {
				const isAns = !!options.answerMode && q.answer.includes(item.letter);
				if (bracket) {
					const halfW = tight ? 2.0 : 4.0;
					if (isAns) {
						ctx.fillStyle = '#1677ff35';
						ctx.fillRect(item.x - halfW, item.y - 1.15, halfW * 2, 2.3);
					}

					ctx.strokeStyle = isAns ? '#1677ff' : INK;
					ctx.lineWidth = 0.17;
					for (const dir of [-1, 1]) {
						const edge = item.x + (dir * halfW);
						const inner = edge - (dir * 0.5);
						ctx.beginPath();
						ctx.moveTo(inner, item.y - 1.15);
						ctx.lineTo(edge, item.y - 1.15);
						ctx.lineTo(edge, item.y + 1.15);
						ctx.lineTo(inner, item.y + 1.15);
						ctx.stroke();
					}

					ctx.fillStyle = isAns ? '#0958d9' : INK;
					drawCrispText(ctx, item.letter, item.x, item.y + 0.05, 1.95, 400, 'Helvetica, Arial, sans-serif', 'center', 'middle');
				} else {
					if (isAns) {
						ctx.fillStyle = '#1677ff35';
						ctx.fillRect(item.x - 2, item.y - 1.5, 4, 3);
					}

					ctx.strokeStyle = isAns ? '#1677ff' : INK;
					ctx.lineWidth = 0.2;
					ctx.strokeRect(item.x - 2, item.y - 1.5, 4, 3);
					ctx.fillStyle = isAns ? '#0958d9' : INK;
					drawCrispText(ctx, item.letter, item.x, item.y + 0.05, 6 * PT_TO_MM, 400, 'Helvetica, Arial, sans-serif', 'center', 'middle');
				}
			}
		}
	}

	ctx.restore();
}

function drawContainImage(
	ctx: CanvasRenderingContext2D,
	img: HTMLImageElement,
	x: number,
	y: number,
	boxW: number,
	boxH: number,
) {
	const natW = img.naturalWidth || 1;
	const natH = img.naturalHeight || 1;
	const scale = Math.min(boxW / natW, boxH / natH);
	const drawW = natW * scale;
	const drawH = natH * scale;
	const dx = x + ((boxW - drawW) / 2);
	const dy = y + ((boxH - drawH) / 2);
	ctx.drawImage(img, dx, dy, drawW, drawH);
}

function drawSubjectiveQuestions(
	ctx: CanvasRenderingContext2D,
	template: Template,
	page: number,
	options: CanvasRenderOptions,
) {
	const insetX = subjectiveInsetXMm(template);
	const fontSizePt = templateFontSizePt(template, 'subjective');
	const fontMm = fontSizePt * PT_TO_MM;
	const fontStack = templateFontStack(template, 'subjective');
	const numFontPt = template.typography?.subjective_number_size ?? 8;
	const bgId = template.background_assets?.[String(page)];

	ctx.save();
	for (const q of template.questions) {
		if (q.type !== 'subjective') {
			continue;
		}

		q.regions.forEach((rawRegion, idx) => {
			if (rawRegion.page !== page) {
				return;
			}

			const r = rawRegion;
			const cfg = resolveRegionConfig(q, rawRegion, idx);

			ctx.strokeStyle = INK;
			ctx.lineWidth = 0.35;
			ctx.strokeRect(r.x, r.y, r.width, r.height);

			const showNumber = !cfg.is_auto_cont && cfg.show_number !== false;
			const numText = q.print_label || (cfg.is_auto_cont ? '' : (idx > 0 ? `续${questionNumberStr(q.number)}` : questionNumberStr(q.number)));
			const headerMetrics = !cfg.is_auto_cont && (showNumber || cfg.note)
				? subjectiveHeaderHeightMm(showNumber, numText, cfg.note, r.width)
				: {headerTopMm: 2.0, extraHeightMm: 0};
			if (!cfg.is_auto_cont && (showNumber || cfg.note)) {
				ctx.fillStyle = INK;
				const headerLine = [showNumber ? numText : '', cfg.note || ''].filter(Boolean).join(' ');
				drawCrispText(ctx, headerLine, r.x + (cfg.note ? 1.5 : 1.0), r.y + 4.1, numFontPt * PT_TO_MM, 600, fontStack, 'left', 'alphabetic', Math.max(10, r.width - 3.0));
			}

			const activeLeading = template.leading ?? Math.max(fontSizePt, 18);
			const trimmedHtml = trimNoteHtml(sanitizeRichHtml(cfg.content_html || ''));
			const availRichW = Math.max(1, r.width - (insetX * 2));
			const availRichH = Math.max(0, r.height - headerMetrics.headerTopMm - 2.5 - headerMetrics.extraHeightMm);
			const textHeight = trimmedHtml
				? Math.min(availRichH, measureHtmlHeightMm(trimmedHtml, availRichW, fontSizePt, activeLeading, true, fontStack))
				: 0;
			const desiredTopPad = trimmedHtml ? subjectiveRichTopPadMm(trimmedHtml, fontSizePt, activeLeading) : 0;
			const richTopPad = trimmedHtml ? Math.min(desiredTopPad, Math.max(0, availRichH - textHeight)) : 0;
			const contentTop = r.y + headerMetrics.headerTopMm + headerMetrics.extraHeightMm + richTopPad;

			const shouldDrawText =
				!options.skipRichText
				&& !(options.editing?.kind === 'question' && options.editing.id === q.id && options.editing.index === idx);
			if (shouldDrawText && trimmedHtml) {
				const rawTextLines = stripHtmlLines(trimmedHtml);
				const lineStep = Math.max(fontMm * 1.35, activeLeading * PT_TO_MM);
				const contentBottom = r.y + r.height - 1.5;
				let cursorY = contentTop;
				ctx.fillStyle = INK;
				for (const para of rawTextLines) {
					const wrapped = wrapCrispText(ctx, para, availRichW, fontMm, 400, fontStack);
					for (const line of wrapped) {
						if (cursorY + fontMm > contentBottom) {
							break;
						}

						drawCrispText(ctx, line, r.x + insetX, cursorY, fontMm, 400, fontStack, 'left', 'top');
						cursorY += lineStep;
					}
				}
			}

			const style = cfg.style || (bgId ? 'none' : 'line');
			const useLineFill = (style === 'line' || style === 'lines') && cfg.line_fill === true;
			const hasFirstImage = !cfg.is_auto_cont && !!cfg.image_asset_id;
			const customImgBox = hasFirstImage && cfg.image_box ? cfg.image_box : null;
			const imageHeight =
				!hasFirstImage || customImgBox
					? 0
					: Math.min(Math.max(0, r.height - headerMetrics.headerTopMm - 2.5 - headerMetrics.extraHeightMm), cfg.image_height ?? 25);
			const areaTop = contentTop + textHeight;
			const bodyBottom = r.y + r.height - 1.5 - (useLineFill ? 0 : imageHeight);

			if (useLineFill) {
				const rawSpacing = Number(cfg.line_spacing);
				const spacing = Number.isFinite(rawSpacing) && rawSpacing > 0 ? Math.max(5.0, Math.min(20.0, rawSpacing)) : 8.5;
				const fillTop = r.y + headerMetrics.headerTopMm + headerMetrics.extraHeightMm;
				const fillBottom = r.y + r.height - 1.2;
				ctx.strokeStyle = '#b3b3b3';
				ctx.lineWidth = 0.18;
				for (let ly = fillTop + spacing; ly <= fillBottom + 0.05; ly += spacing) {
					ctx.beginPath();
					ctx.moveTo(r.x + insetX, ly);
					ctx.lineTo(r.x + r.width - insetX, ly);
					ctx.stroke();
				}

				if (trimmedHtml && textHeight > 0) {
					const maskY0 = Math.max(r.y + 0.4, r.y + headerMetrics.headerTopMm + headerMetrics.extraHeightMm - 0.3);
					const maskH = Math.min(Math.max(0, r.height - (maskY0 - r.y) - 0.4), richTopPad + textHeight + 1.2);
					if (maskH > 0.2) {
						const mx = Math.max(0.4, insetX - 0.8);
						ctx.fillStyle = '#ffffff';
						ctx.fillRect(r.x + mx, maskY0, Math.max(1.0, r.width - (2 * mx)), maskH);
					}
				}
			} else if ((style === 'line' || style === 'lines') && areaTop < bodyBottom) {
				const rawLines = cfg.lines;
				const lines =
					rawLines !== undefined && rawLines !== null
						? Math.max(0, Math.min(100, Math.floor(Number(rawLines) || 0)))
						: Math.max(1, Math.floor((bodyBottom - areaTop) / 8.5));
				if (lines > 0) {
					const step = (bodyBottom - areaTop) / lines;
					ctx.strokeStyle = '#b3b3b3';
					ctx.lineWidth = 0.18;
					for (let i = 1; i <= lines; i++) {
						const ly = areaTop + (step * i);
						ctx.beginPath();
						ctx.moveTo(r.x + insetX, ly);
						ctx.lineTo(r.x + r.width - insetX, ly);
						ctx.stroke();
					}
				}
			} else if (style === 'grid') {
				const rawCell = Number(cfg.cell_size);
				const cell = Number.isFinite(rawCell) && rawCell > 0 ? Math.max(4.0, Math.min(20.0, rawCell)) : 8.0;
				const gridTop = r.y + headerMetrics.headerTopMm + 0.5 + headerMetrics.extraHeightMm + richTopPad + textHeight;
				const cols = Math.max(0, Math.floor((r.width - (insetX * 2)) / cell));
				const rows = Math.max(
					0,
					Math.floor(
						template.column_frame || textHeight > 0 || headerMetrics.extraHeightMm > 0 || hasFirstImage
							? (bodyBottom - gridTop + 0.8) / cell
							: (r.height - headerMetrics.headerTopMm - 2.0) / cell,
					),
				);
				ctx.strokeStyle = '#b3b3b3';
				ctx.lineWidth = 0.18;
				for (let row = 0; row < rows; row++) {
					for (let col = 0; col < cols; col++) {
						ctx.strokeRect(r.x + insetX + (col * cell), gridTop + (row * cell), cell, cell);
					}
				}
			}

			if (hasFirstImage) {
				const img = options.assetImages?.get(cfg.image_asset_id!);
				const ih = Math.max(1.0, Math.min(Math.max(1.0, r.height - headerMetrics.headerTopMm - 2.5 - headerMetrics.extraHeightMm), cfg.image_height ?? 25));
				const box = customImgBox
					? {
						x: Math.max(0, Math.min(r.width - 4, customImgBox.x)),
						y: Math.max(0, Math.min(r.height - 4, customImgBox.y)),
						width: Math.max(4, Math.min(r.width - Math.max(0, Math.min(r.width - 4, customImgBox.x)), customImgBox.width)),
						height: Math.max(4, Math.min(r.height - Math.max(0, Math.min(r.height - 4, customImgBox.y)), customImgBox.height)),
					}
					: {
						x: 1.5,
						y: r.height - 1.5 - ih,
						width: Math.max(1.0, r.width - 3.0),
						height: ih,
					};
				if (useLineFill) {
					const mx = customImgBox ? Math.max(0.4, box.x - 1.0) : Math.max(0.4, 1.0);
					const my = customImgBox ? Math.max(0.4, box.y - 1.0) : Math.max(0.4, box.y - 1.0);
					const mw = customImgBox ? Math.max(1.0, Math.min(r.width - 0.4, box.x + box.width + 1.0) - mx) : Math.max(1.0, r.width - (2 * mx));
					const mh = customImgBox ? Math.max(1.0, Math.min(r.height - 0.4, box.y + box.height + 1.0) - my) : Math.min(r.height - 0.4 - my, box.height + 1.6);
					ctx.fillStyle = '#ffffff';
					ctx.fillRect(r.x + mx, r.y + my, mw, mh);
				}

				if (img && img.complete && img.naturalWidth > 0) {
					drawContainImage(ctx, img, r.x + box.x, r.y + box.y, box.width, box.height);
				} else {
					ctx.save();
					ctx.strokeStyle = '#722ed1';
					ctx.fillStyle = '#f9f0ff';
					ctx.lineWidth = 0.25;
					ctx.setLineDash([1.2, 0.8]);
					ctx.fillRect(r.x + box.x, r.y + box.y, box.width, box.height);
					ctx.strokeRect(r.x + box.x, r.y + box.y, box.width, box.height);
					ctx.fillStyle = '#722ed1';
					drawCrispText(ctx, '题图区域', r.x + box.x + (box.width / 2), r.y + box.y + (box.height / 2), 2.4, 400, 'sans-serif', 'center', 'middle');
					ctx.restore();
				}
			}

			if (useLineFill) {
				ctx.strokeStyle = INK;
				ctx.lineWidth = 0.35;
				ctx.strokeRect(r.x, r.y, r.width, r.height);
			}
		});
	}

	ctx.restore();
}

function drawPrintNotes(ctx: CanvasRenderingContext2D, template: Template, page: number, options: CanvasRenderOptions) {
	if (options.skipRichText) {
		return;
	}

	const fontSizePt = templateFontSizePt(template, 'note');
	const fontMm = fontSizePt * PT_TO_MM;
	const fontStack = templateFontStack(template, 'note');
	ctx.save();
	for (const rawNote of template.print_notes || []) {
		if (rawNote.page !== page) {
			continue;
		}

		if (options.editing?.kind === 'note' && options.editing.id === rawNote.id) {
			continue;
		}

		const n: PrintNote = rawNote;
		const lines = stripHtmlLines(n.html);
		ctx.fillStyle = INK;
		let y = n.y + 0.5;
		for (const para of lines) {
			const wrapped = wrapCrispText(ctx, para, Math.max(8, n.width - 1), fontMm, 400, fontStack);
			for (const line of wrapped) {
				if (y > n.y + n.height) {
					break;
				}

				drawCrispText(ctx, line, n.x + 0.5, y, fontMm, 400, fontStack, 'left', 'top');
				y += fontMm * 1.35;
			}
		}
	}

	ctx.restore();
}

function drawForbiddenRegions(ctx: CanvasRenderingContext2D, template: Template, page: number) {
	const regions = (template.forbidden_regions || []).filter(r => r.page === page);
	if (!regions.length) {
		return;
	}

	const sans = '"OMP Sans", "Microsoft YaHei", sans-serif';
	ctx.save();
	for (const raw of regions) {
		const r: Region = raw;
		ctx.save();
		ctx.strokeStyle = '#b3b3b3';
		ctx.lineWidth = 0.15;
		ctx.setLineDash([2, 2]);
		ctx.strokeRect(r.x, r.y, r.width, r.height);
		ctx.setLineDash([]);
		ctx.strokeStyle = '#e0e0e0';
		ctx.beginPath();
		ctx.moveTo(r.x, r.y);
		ctx.lineTo(r.x + r.width, r.y + r.height);
		ctx.moveTo(r.x + r.width, r.y);
		ctx.lineTo(r.x, r.y + r.height);
		ctx.stroke();

		const label = '该区域禁止答题';
		const fontMm = Math.min(3.8, Math.max(2.2, (r.width - 4) / 8));
		const lw = measureCrispTextMm(ctx, label, fontMm, 400, sans);
		ctx.fillStyle = '#ffffff';
		ctx.fillRect(r.x + (r.width / 2) - (lw / 2) - 1.2, r.y + (r.height / 2) - (fontMm * 0.7), lw + 2.4, fontMm * 1.4);
		ctx.fillStyle = '#595959';
		drawCrispText(ctx, label, r.x + (r.width / 2), r.y + (r.height / 2), fontMm, 400, sans, 'center', 'middle');
		ctx.restore();
	}

	ctx.restore();
}

function drawOsdTag(
	ctx: CanvasRenderingContext2D,
	text: string,
	x: number,
	y: number,
	bg: string,
	fontMm = 2.1,
	maxW?: number,
) {
	let estUnits = 0;
	for (const ch of text) {
		estUnits += (ch.codePointAt(0) ?? 0) > 0x7f ? 1.02 : 0.56;
	}

	const rawW = (estUnits * fontMm) + 1.8;
	const boxW = maxW ? Math.min(rawW, maxW) : rawW;
	const boxH = fontMm * 1.52;
	ctx.fillStyle = bg;
	ctx.fillRect(x, y, boxW, boxH);
	ctx.fillStyle = '#ffffff';
	drawCrispText(ctx, text, x + 0.9, y + (boxH / 2), fontMm, 700, 'sans-serif', 'left', 'middle', Math.max(2, boxW - 1.4));
}

function drawOsdGuides(ctx: CanvasRenderingContext2D, template: Template, page: number) {
	const widthMm = template.paper === 'A3' ? 420 : 210;
	const heightMm = 297;
	const extended = template as Template & {
		fiducial_mode?: string;
		positioning_markers?: Array<{id: string; x_mm: number; y_mm: number; role?: string}>;
	};
	const extPage = template.external_sheet?.pages?.[String(page)];
	const isExternal = Boolean(extPage?.anchors?.length || extended.fiducial_mode === 'anchors');
	const mode = extended.fiducial_mode || (isExternal ? 'anchors' : isV4(template) ? 'v4' : 'legacy');
	const bits = !isExternal && mode === 'v4' ? encodePageBits(template, page) : null;

	ctx.save();

	// 1. Column bounds (native cards)
	if (!isExternal) {
		const bounds = allColumnBounds(template, page);
		ctx.strokeStyle = 'rgba(22, 119, 255, 0.45)';
		ctx.lineWidth = 0.25;
		ctx.setLineDash([1.5, 1.0]);
		for (const col of bounds) {
			ctx.strokeRect(col.left, col.top, col.width, SHEET_BODY_BOTTOM - col.top);
		}

		ctx.setLineDash([]);
	}

	// 2. Positioning markers (external anchors / simple_5pt / V4 / legacy corners)
	if (extPage?.anchors?.length) {
		extPage.anchors.forEach((anchor, idx) => {
			ctx.fillStyle = 'rgba(14, 165, 233, 0.08)';
			ctx.fillRect(anchor.x, anchor.y, anchor.width, anchor.height);
			ctx.strokeStyle = '#0284c7';
			ctx.lineWidth = 0.45;
			ctx.setLineDash([1.3, 0.8]);
			ctx.strokeRect(anchor.x, anchor.y, anchor.width, anchor.height);
			ctx.setLineDash([]);
			const tagY = anchor.y >= 6 ? anchor.y - 3.5 : anchor.y + anchor.height + 0.5;
			drawOsdTag(ctx, `A${idx + 1}`, anchor.x, tagY, 'rgba(2, 132, 199, 0.86)', 2.0);
		});
	} else if (extended.positioning_markers?.length) {
		for (const m of extended.positioning_markers) {
			const isOrient = m.role === 'orientation' || m.id === 'OR';
			ctx.strokeStyle = isOrient ? '#d97706' : '#059669';
			ctx.lineWidth = 0.4;
			ctx.setLineDash([1.1, 0.7]);
			ctx.strokeRect(m.x_mm - 3.2, m.y_mm - 3.2, 6.4, 6.4);
			ctx.setLineDash([]);
			const tagY = m.y_mm < 20 ? m.y_mm + 3.8 : m.y_mm - 7.0;
			drawOsdTag(ctx, m.id, Math.max(1, m.x_mm - 3.2), tagY, isOrient ? 'rgba(217,119,6,0.88)' : 'rgba(5,150,105,0.84)', 2.0);
		}
	} else if (mode === 'simple_5pt') {
		const pts = [
			{
				id: 'TL', x: 7, y: 7, orient: false,
			},
			{
				id: 'TR', x: widthMm - 7, y: 7, orient: false,
			},
			{
				id: 'BL', x: 7, y: heightMm - 7, orient: false,
			},
			{
				id: 'BR', x: widthMm - 7, y: heightMm - 7, orient: false,
			},
			{
				id: 'OR', x: widthMm / 2, y: 7, orient: true,
			},
		];
		for (const p of pts) {
			ctx.strokeStyle = p.orient ? '#d97706' : '#059669';
			ctx.lineWidth = 0.45;
			ctx.setLineDash([1.1, 0.7]);
			ctx.strokeRect(p.x - 3.2, p.y - 3.2, 6.4, 6.4);
			ctx.setLineDash([]);
			const tagY = p.y < 20 ? p.y + 3.8 : p.y - 7.0;
			drawOsdTag(ctx, p.id, Math.max(1, p.x - 3.2), tagY, p.orient ? 'rgba(217,119,6,0.88)' : 'rgba(5,150,105,0.84)', 2.0);
		}
	} else if (!isV4(template)) {
		const corners = [
			{id: 'TL', x: 7, y: 7},
			{id: 'TR', x: widthMm - 7, y: 7},
			{id: 'BL', x: 7, y: heightMm - 7},
			{id: 'BR', x: widthMm - 7, y: heightMm - 7},
		];
		for (const c of corners) {
			ctx.strokeStyle = '#059669';
			ctx.lineWidth = 0.4;
			ctx.setLineDash([1.1, 0.7]);
			ctx.strokeRect(c.x - 3.2, c.y - 3.2, 6.4, 6.4);
			ctx.setLineDash([]);
		}
	}

	// 3. Gray calibration strip boxes (V3/V4 native)
	if (!isExternal && manualBinding(template)) {
		const grayTopY = isV4(template) ? heightMm - 4.6 - 1.5 : 6.0;
		ctx.strokeStyle = '#0284c7';
		ctx.lineWidth = 0.28;
		for (let i = 0; i < 5; i++) {
			ctx.strokeRect(widthMm - 44 + (i * 5) - 0.2, grayTopY - 0.2, 4.4, 1.9);
		}

		ctx.fillStyle = '#0369a1';
		drawCrispText(ctx, '灰度校准', widthMm - 44, grayTopY - 1.0, 1.85, 700, 'sans-serif', 'left', 'alphabetic');
	}

	// 4. Candidate number grid (front page, non-statistics)
	if (page === 1 && !template.statistics_sheet && !(template.statistics_mode && template.candidate_enabled === false)) {
		if (extPage?.candidate?.length) {
			const allCells = extPage.candidate.flat();
			if (allCells.length > 0) {
				const minX = Math.min(...allCells.map(c => c.x));
				const minY = Math.min(...allCells.map(c => c.y));
				const maxX = Math.max(...allCells.map(c => c.x + c.width));
				const maxY = Math.max(...allCells.map(c => c.y + c.height));
				ctx.strokeStyle = '#0284c7';
				ctx.lineWidth = 0.4;
				ctx.strokeRect(minX - 0.8, minY - 0.8, (maxX - minX) + 1.6, (maxY - minY) + 1.6);
				drawOsdTag(ctx, '考号采样区', minX - 0.8, Math.max(0.6, minY - 4.5), 'rgba(2,132,199,0.88)', 2.0);
				ctx.setLineDash([0.7, 0.5]);
				ctx.lineWidth = 0.22;
				for (const col of extPage.candidate) {
					for (const cell of col) {
						ctx.strokeRect(cell.x, cell.y, cell.width, cell.height);
					}
				}

				ctx.setLineDash([]);
			}
		} else {
			const count = Math.max(1, Math.min(11, template.candidate_length || 9));
			const styled = printStyleEnabled(template);
			const stdNotices = noticeEnabled(template);
			const top = styled || stdNotices || template.statistics_layout === 1 ? 35 : 41;
			const bottom = 94;
			const titleBottom = top === 35 ? 43 : 47;
			const writeBottom = top === 35 ? 52 : 53;
			const tableLeft = 15;
			const tableRight = 15 + (count * 6);
			ctx.fillStyle = 'rgba(14, 165, 233, 0.04)';
			ctx.fillRect(tableLeft, top, tableRight - tableLeft, bottom - top);
			ctx.strokeStyle = '#0284c7';
			ctx.lineWidth = 0.4;
			ctx.strokeRect(tableLeft, top, tableRight - tableLeft, bottom - top);
			ctx.strokeRect(tableLeft, titleBottom, tableRight - tableLeft, writeBottom - titleBottom);
			drawOsdTag(ctx, '考号采样区', tableLeft, top - 3.6, 'rgba(2,132,199,0.88)', 2.0);
			ctx.strokeStyle = 'rgba(2, 132, 199, 0.45)';
			ctx.lineWidth = 0.2;
			ctx.setLineDash([0.7, 0.5]);
			for (let col = 0; col < count; col++) {
				const cx = 18 + (col * 6);
				for (let digit = 0; digit < 10; digit++) {
					const cy = 57 + (digit * 3.5);
					ctx.strokeRect(cx - 1.85, cy - 1.25, 3.7, 2.5);
				}
			}

			ctx.setLineDash([]);
		}
	}

	// 5. Absent mark box (front page, non-statistics)
	if (page === 1 && !template.statistics_sheet && !template.statistics_mode) {
		const ab = extPage?.absent
			? {
				x: extPage.absent.x, y: extPage.absent.y, w: extPage.absent.width, h: extPage.absent.height,
			}
			: (() => {
				const [ax, ay] = absentPosition(template);
				return {
					x: ax - 2, y: ay - 1.5, w: 4, h: 3,
				};
			})();
		ctx.fillStyle = 'rgba(100, 116, 139, 0.08)';
		ctx.fillRect(ab.x - 0.3, ab.y - 0.3, ab.w + 0.6, ab.h + 0.6);
		ctx.strokeStyle = '#64748b';
		ctx.lineWidth = 0.35;
		ctx.setLineDash([0.8, 0.5]);
		ctx.strokeRect(ab.x - 0.3, ab.y - 0.3, ab.w + 0.6, ab.h + 0.6);
		ctx.setLineDash([]);
		drawOsdTag(ctx, '缺考格', ab.x + ab.w + 0.8, ab.y + ((ab.h - 3.0) / 2), 'rgba(71,85,105,0.8)', 1.9);
	}

	// 6. Objective & Subjective detailed regions
	for (const q of template.questions) {
		const totalParts = q.regions.length;
		q.regions.forEach((r, idx) => {
			if (r.page !== page) {
				return;
			}

			if (q.type === 'subjective') {
				ctx.fillStyle = 'rgba(37, 99, 235, 0.04)';
				ctx.fillRect(r.x, r.y, r.width, r.height);
				ctx.strokeStyle = '#2563eb';
				ctx.lineWidth = 0.5;
				ctx.setLineDash([2.0, 1.2]);
				ctx.strokeRect(r.x, r.y, r.width, r.height);
				ctx.setLineDash([]);
				const partPart = totalParts > 1 ? ` (${idx + 1}/${totalParts})` : '';
				const ptsPart = q.points > 0 ? ` · ${q.points}分` : '';
				const spPart = q.scoring_points?.length ? ` · ${q.scoring_points.length}采分点` : '';
				drawOsdTag(ctx, `切题 Q${q.number}${partPart}${ptsPart}${spPart}`, r.x + 0.7, r.y + 0.7, 'rgba(37,99,235,0.88)', 2.2, Math.max(10, r.width - 1.4));
				return;
			}

			ctx.fillStyle = 'rgba(2, 132, 199, 0.03)';
			ctx.fillRect(r.x, r.y, r.width, r.height);
			ctx.strokeStyle = '#0284c7';
			ctx.lineWidth = 0.25;
			ctx.strokeRect(r.x, r.y, r.width, r.height);

			if (q.external_options?.length) {
				ctx.strokeStyle = 'rgba(5, 150, 105, 0.72)';
				ctx.lineWidth = 0.28;
				for (const opt of q.external_options) {
					ctx.strokeRect(opt.x, opt.y, opt.width, opt.height);
				}
			} else if ((q.choice_style as string | undefined) === 'statistics' || template.statistics_sheet) {
				ctx.strokeStyle = 'rgba(2, 132, 199, 0.65)';
				ctx.lineWidth = 0.26;
				const count = Math.max(2, q.options || 4);
				for (let i = 0; i < count; i++) {
					const bx = r.x + 9 + ((i % 13) * 13.5);
					const by = r.y + 10 + (Math.floor(i / 13) * 7);
					ctx.beginPath();
					ctx.arc(bx, by, 1.8, 0, Math.PI * 2);
					ctx.stroke();
				}
			} else {
				const centers = choiceCenters(q, r);
				const hw = q.choice_style === 'bracket' ? 3.8 : 2.0;
				const hh = q.choice_style === 'compact' ? 1.15 : 1.45;
				ctx.strokeStyle = 'rgba(2, 132, 199, 0.65)';
				ctx.lineWidth = 0.24;
				for (const item of centers) {
					ctx.strokeRect(item.x - hw, item.y - hh, hw * 2, hh * 2);
				}
			}
		});
	}

	// 7. Compact non-overlapping HUD badge
	const modeLabel = mode === 'simple_5pt' ? '五点定位' : mode === 'anchors' ? '锚点兼容' : mode === 'v4' ? '多点定位' : '四角定位';
	const hudW = 76;
	const hudH = 11.2;
	const hudX = widthMm - hudW - 5.5;
	const hudY = heightMm - hudH - 12.2;
	ctx.fillStyle = 'rgba(15, 23, 42, 0.84)';
	ctx.fillRect(hudX, hudY, hudW, hudH);
	ctx.strokeStyle = 'rgba(56, 189, 248, 0.72)';
	ctx.lineWidth = 0.4;
	ctx.strokeRect(hudX, hudY, hudW, hudH);
	ctx.fillStyle = '#7dd3fc';
	drawCrispText(ctx, `OSD · ${modeLabel} · ${template.paper} 第${page}/${template.sides || 1}面`, hudX + 2.4, hudY + 3.6, 2.2, 700, 'sans-serif', 'left', 'middle');
	ctx.fillStyle = '#cbd5e1';
	const line2 = bits
		? `20-bit: ${bits.join('')}`
		: isExternal
			? `兼容锚点: ${extPage?.anchors?.length || 0} 处`
			: `参考模式: ${modeLabel}`;
	drawCrispText(ctx, line2, hudX + 2.4, hudY + 7.8, 2.0, 400, 'monospace', 'left', 'middle');

	ctx.restore();
}

export function renderSheetToCanvas(
	canvas: HTMLCanvasElement,
	template: Template,
	page: number,
	options: CanvasRenderOptions = {},
): void {
	const widthMm = template.paper === 'A3' ? 420 : 210;
	const heightMm = 297;
	const dpr = typeof window !== 'undefined' ? Math.min(2.5, Math.max(1.5, window.devicePixelRatio || 1.5)) : 2;
	const pxPerMm = (options.pixelScale ?? 3.6) * (dpr / 1.5);
	const targetW = Math.round(widthMm * pxPerMm);
	const targetH = Math.round(heightMm * pxPerMm);
	if (canvas.width !== targetW || canvas.height !== targetH) {
		canvas.width = targetW;
		canvas.height = targetH;
	}

	const ctx = canvas.getContext('2d');
	if (!ctx) {
		return;
	}

	ctx.save();
	ctx.setTransform(pxPerMm, 0, 0, pxPerMm, 0, 0);
	ctx.fillStyle = '#ffffff';
	ctx.fillRect(0, 0, widthMm, heightMm);

	const bgAssetId = template.background_assets?.[String(page)];
	if (bgAssetId) {
		const bgImg = options.assetImages?.get(bgAssetId);
		const box = template.background_boxes?.[String(page)] || {
			x: 0, y: 0, width: widthMm, height: heightMm,
		};
		if (bgImg && bgImg.complete && bgImg.naturalWidth > 0) {
			ctx.drawImage(bgImg, box.x, box.y, box.width, box.height);
		}
	}

	if (isV4(template)) {
		drawV4Marks(ctx, template, page, widthMm, heightMm, !!options.showOsd);
	} else {
		drawLegacyMarks(ctx, widthMm, heightMm);
	}

	drawHeaderPanel(ctx, template, page);
	drawObjectiveGroups(ctx, template, page, options);
	drawSubjectiveQuestions(ctx, template, page, options);
	drawColumnFramesAndFooter(ctx, template, page);
	drawForbiddenRegions(ctx, template, page);
	drawPrintNotes(ctx, template, page, options);

	if (options.showOsd) {
		drawOsdGuides(ctx, template, page);
	}

	ctx.restore();
}

export function collectTemplateAssetIds(template: Template, page: number): string[] {
	const ids = new Set<string>();
	const bg = template.background_assets?.[String(page)];
	if (bg) {
		ids.add(bg);
	}

	for (const q of template.questions) {
		for (const r of q.regions) {
			if (r.page !== page) {
				continue;
			}

			const assetId = r.image_asset_id || q.image_asset_id;
			if (assetId) {
				ids.add(assetId);
			}
		}
	}

	return [...ids];
}
