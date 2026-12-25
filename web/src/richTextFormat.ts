export const paperFonts = [
	{value: 'Times New Roman', label: 'Times New Roman（宋体混排）'},
	{value: 'OMP Serif', label: '宋体'},
	{value: 'OMP Sans', label: '黑体'},
];
export const fontSizePresets = [9, 10, 10.5, 11, 12, 13, 14, 16, 18, 20, 24];
export const textColorPresets = ['#000000', '#1F2937', '#CF2020', '#0866FF', '#008000', '#D46B08', '#722ED1'];
export const highlightColorPresets = ['#FFFF00', '#FFE58F', '#BAE0FF', '#D9F7BE', '#FFD6E7', '#F0F0F0'];

export function paperFont(value: string) {
	const name = value.replace(/["']/g, '').split(',')[0].trim().toLowerCase();
	if (/^(?:times|times new roman)$/.test(name)) {
		return 'Times New Roman';
	}

	if (/serif|simsun|nsimsun|songti|stsong|fangsong|kaiti|source han serif|noto serif|宋|仿宋|楷/.test(name) && !/sans/.test(name)) {
		return 'OMP Serif';
	}

	if (/sans|arial|helvetica|calibri|courier|mono|yahei|simhei|heiti|dengxian|pingfang|hiragino|source han sans|noto sans|黑|雅黑|等线|苹方/.test(name)) {
		return 'OMP Sans';
	}

	return '';
}

export function cssFontStack(family?: string) {
	const normalized = paperFont(String(family || ''));
	if (normalized === 'Times New Roman') {
		return '"Times New Roman", "OMP Serif", serif';
	}

	if (normalized === 'OMP Serif') {
		return '"OMP Serif", serif';
	}

	return '"OMP Sans", "Microsoft YaHei", sans-serif';
}

export function hexColor(value: string) {
	const input = value.trim().toLowerCase();
	if (/^#[0-9a-f]{6}$/.test(input)) {
		return input.toUpperCase();
	}

	if (/^#[0-9a-f]{3}$/.test(input)) {
		return '#' + [...input.slice(1)].map(char => char + char).join('').toUpperCase();
	}

	const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*(1(?:\.0*)?))?\s*\)$/.exec(input);
	if (rgb && rgb.slice(1, 4).every(part => Number(part) <= 255)) {
		return '#' + rgb.slice(1, 4).map(part => Number(part).toString(16).padStart(2, '0')).join('').toUpperCase();
	}

	const names: Record<string, string> = {
		black: '#000000', white: '#FFFFFF', red: '#FF0000', blue: '#0000FF', green: '#008000', yellow: '#FFFF00',
	};
	return names[input] || '';
}

export function pointLength(value: string, min: number, max: number) {
	const match = /^(-?\d+(?:\.\d+)?)\s*(pt|px|mm|cm|in)?$/i.exec(value.trim());
	if (!match) {
		return '';
	}

	const factors: Record<string, number> = {
		pt: 1, px: 0.75, mm: 72 / 25.4, cm: 720 / 25.4, in: 72,
	};
	const points = Number(match[1]) * (factors[match[2]?.toLowerCase() || 'pt']);
	return Number.isFinite(points) && points >= min && points <= max ? String(Math.round(points * 100) / 100) + 'pt' : '';
}

export function lineHeightPoints(value: string, baseFontSize = 13, min = 6, max = 72) {
	const trimmed = value.trim();
	if (!trimmed) {
		return '';
	}

	const percent = /^(\d+(?:\.\d+)?)%$/.exec(trimmed);
	if (percent) {
		const points = baseFontSize * (Number(percent[1]) / 100);
		return Number.isFinite(points) && points >= min && points <= max ? String(Math.round(points * 100) / 100) + 'pt' : '';
	}

	const unitless = /^(\d+(?:\.\d+)?)$/.exec(trimmed);
	if (unitless) {
		const num = Number(unitless[1]);
		// Numbers <= 5 from Word/CSS are line-height multipliers (e.g. 1.5), larger values are pt.
		const points = num <= 5 ? baseFontSize * num : num;
		return Number.isFinite(points) && points >= min && points <= max ? String(Math.round(points * 100) / 100) + 'pt' : '';
	}

	return pointLength(trimmed, min, max);
}

export function stripZeroWidth(value: string) {
	return value.replace(/[\u200b\ufeff]/g, '');
}

export function enclosedText(value: string) {
	return value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

export function enclosedTextError(value: string) {
	const count = [...enclosedText(value)].length;
	return count < 1 ? '请输入带圈文字' : count > 8 ? '带圈文字最多 8 个字' : '';
}

export function paragraphIndent(left: number, first: number) {
	return Math.max(0, Math.min(144, Math.max(left, -first)));
}

export class EditorHistory<T> {
	private entries: T[] = [];
	private cursor = -1;
	private group = '';
	private time = 0;
	reset(value: T) {
		this.entries = [value];
		this.cursor = 0;
		this.group = '';
		this.time = 0;
	}

	record(value: T, group = 'command', time = Date.now()) {
		const merge = group === 'typing' && this.group === group && time - this.time < 650 && this.cursor > 0 && this.cursor === this.entries.length - 1;
		this.entries = this.entries.slice(0, this.cursor + 1);
		if (merge) {
			this.entries[this.cursor] = value;
		} else {
			this.entries.push(value);
			this.cursor++;
			if (this.entries.length > 100) {
				this.entries.shift();
				this.cursor--;
			}
		}

		this.group = group;
		this.time = time;
	}

	undo() {
		this.group = '';
		if (this.cursor <= 0) {
			return null;
		}

		return this.entries[--this.cursor];
	}

	redo() {
		this.group = '';
		if (this.cursor >= this.entries.length - 1) {
			return null;
		}

		return this.entries[++this.cursor];
	}

	breakGroup() {
		this.group = '';
	}
}
