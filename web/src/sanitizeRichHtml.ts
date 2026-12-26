/**
 * Strict whitelist sanitizer for answer-sheet rich text HTML (question prompts and print notes).
 * Strips scripts, active/embed elements, event handlers, and unsafe URLs/styles while preserving
 * legitimate typography, tables, underline blanks, and line-leading metadata.
 */

const ALLOWED_TAGS = new Set([
	'p',
	'div',
	'span',
	'br',
	'hr',
	'h1',
	'h2',
	'h3',
	'h4',
	'h5',
	'h6',
	'b',
	'strong',
	'i',
	'em',
	'u',
	's',
	'strike',
	'del',
	'sub',
	'sup',
	'ul',
	'ol',
	'li',
	'table',
	'thead',
	'tbody',
	'tfoot',
	'tr',
	'td',
	'th',
	'font',
]);

const DROP_SUBTREE_TAGS = new Set([
	'script',
	'style',
	'iframe',
	'object',
	'embed',
	'svg',
	'math',
	'noscript',
	'template',
	'textarea',
	'title',
	'head',
	'meta',
	'link',
	'base',
]);

const ALLOWED_ATTRS = new Set([
	'style',
	'data-answer-line',
	'data-line-leading',
	'data-inline-gap',
	'data-enclosed-text',
	'colspan',
	'rowspan',
	'align',
	'type',
	'start',
]);

const ALLOWED_CSS_PROPS = new Set([
	'font-family',
	'font-size',
	'font-weight',
	'font-style',
	'color',
	'background-color',
	'text-decoration',
	'text-decoration-line',
	'text-align',
	'text-indent',
	'vertical-align',
	'line-height',
	'list-style-type',
	'width',
	'min-width',
	'max-width',
	'height',
	'border',
	'border-bottom',
	'border-top',
	'border-left',
	'border-right',
	'border-color',
	'display',
	'padding',
	'padding-left',
	'padding-right',
	'padding-top',
	'padding-bottom',
	'margin',
	'margin-left',
	'margin-right',
	'margin-top',
	'margin-bottom',
]);

const UNSAFE_CSS_VALUE = /url\s*\(|expression\s*\(|@import|javascript\s*:|vbscript\s*:|behavior\s*:|-moz-binding/i;

function sanitizeStyle(raw: string): string {
	const safeParts: string[] = [];
	for (const decl of raw.split(';')) {
		const colon = decl.indexOf(':');
		if (colon <= 0) {
			continue;
		}

		const prop = decl.slice(0, colon).trim().toLowerCase();
		const val = decl.slice(colon + 1).trim();
		if (!ALLOWED_CSS_PROPS.has(prop) || !val) {
			continue;
		}

		if (UNSAFE_CSS_VALUE.test(val)) {
			continue;
		}

		safeParts.push(`${prop}: ${val}`);
	}

	return safeParts.join('; ');
}

function escapeText(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
}

function escapeAttr(value: string): string {
	return escapeText(value).replace(/"/g, '&quot;');
}

const VOID_TAGS = new Set(['br', 'hr']);

function serializeNode(node: Node): string {
	if (node.nodeType === 3) {
		return escapeText(node.nodeValue || '');
	}

	if (node.nodeType !== 1) {
		return '';
	}

	const el = node as Element;
	const tag = el.tagName.toLowerCase();
	if (DROP_SUBTREE_TAGS.has(tag)) {
		return '';
	}

	let inner = '';
	for (const child of Array.from(el.childNodes)) {
		inner += serializeNode(child);
	}

	if (!ALLOWED_TAGS.has(tag)) {
		return inner;
	}

	const attrs: string[] = [];
	for (const attr of Array.from(el.attributes)) {
		const name = attr.name.toLowerCase();
		if (name.startsWith('on') || !ALLOWED_ATTRS.has(name)) {
			continue;
		}

		if (name === 'style') {
			const cleaned = sanitizeStyle(attr.value);
			if (cleaned) {
				attrs.push(`style="${escapeAttr(cleaned)}"`);
			}

			continue;
		}

		if ((name === 'colspan' || name === 'rowspan') && !/^\d{1,3}$/.test(attr.value.trim())) {
			continue;
		}

		if (name === 'align' && !/^(left|center|right|justify)$/i.test(attr.value.trim())) {
			continue;
		}

		if (name === 'type' && !/^(1|a|A|i|I|disc|circle|square)$/.test(attr.value.trim())) {
			continue;
		}

		if (name === 'start' && !/^-?\d{1,4}$/.test(attr.value.trim())) {
			continue;
		}

		attrs.push(`${name}="${escapeAttr(attr.value)}"`);
	}

	const attrStr = attrs.length ? ' ' + attrs.join(' ') : '';
	if (VOID_TAGS.has(tag)) {
		return `<${tag}${attrStr}>`;
	}

	return `<${tag}${attrStr}>${inner}</${tag}>`;
}

function stripTagsLinear(raw: string): string {
	let out = '';
	let inTag = false;
	for (const ch of raw) {
		if (ch === '<') {
			inTag = true;
		} else if (ch === '>') {
			inTag = false;
		} else if (!inTag) {
			out += ch;
		}
	}

	return out;
}

export function sanitizeRichHtml(raw: string | undefined | null): string {
	const input = String(raw || '');
	if (!input.trim()) {
		return '';
	}

	if (typeof DOMParser === 'undefined') {
		// Fallback for non-DOM environments: strip all tags defensively in linear time
		return escapeText(stripTagsLinear(input));
	}

	const doc = new DOMParser().parseFromString(`<body>${input}</body>`, 'text/html');
	let out = '';
	for (const child of Array.from(doc.body.childNodes)) {
		out += serializeNode(child);
	}

	return out;
}
