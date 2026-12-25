/** Display instants in Beijing time; legacy timezone-less database strings are UTC. */
export const BJT_TIME_ZONE = 'Asia/Shanghai';
export type Timestamp = Date | number | string | null | undefined;
export type TimestampUnit = 'auto' | 'seconds' | 'milliseconds';

export function asInstant(value: Timestamp, unit: TimestampUnit = 'auto'): Date | null {
	if (value === null || value === undefined || value === '') {
		return null;
	}

	if (value instanceof Date) {
		return Number.isFinite(value.getTime()) ? value : null;
	}

	if (typeof value === 'number' || /^-?\d+(?:\.\d+)?$/.test(String(value).trim())) {
		const number = Number(value);
		const milliseconds = unit === 'milliseconds' || (unit === 'auto' && Math.abs(number) >= 1e11) ? number : number * 1000;
		const date = new Date(milliseconds);
		return Number.isFinite(date.getTime()) ? date : null;
	}

	let raw = String(value).trim();
	if (!raw) {
		return null;
	}

	// UTC is the historical SQL/audit contract, independent of the browser's zone.
	if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(raw)) {
		raw = raw.replace(' ', 'T') + 'Z';
	}

	const date = new Date(raw);
	return Number.isFinite(date.getTime()) ? date : null;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
export function bjtFormatter(options: Intl.DateTimeFormatOptions = {}) {
	const settings = {hourCycle: 'h23' as const, ...options, timeZone: BJT_TIME_ZONE};
	const key = JSON.stringify(settings);
	let formatter = formatters.get(key);
	if (!formatter) {
		formatter = new Intl.DateTimeFormat('zh-CN', settings);
		if (formatters.size >= 64) {
			const first = formatters.keys().next().value;
			if (first) {
				formatters.delete(first);
			}
		}

		formatters.set(key, formatter);
	}

	return formatter;
}

export function bjtDateTime(value: Timestamp, options: Intl.DateTimeFormatOptions = {}, unit: TimestampUnit = 'auto') {
	const instant = asInstant(value, unit);
	return instant
		? bjtFormatter(options.dateStyle || options.timeStyle
			? options
			: {
				year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', ...options,
			}).format(instant)
		: '—';
}

export function bjtDate(value: Timestamp, options: Intl.DateTimeFormatOptions = {}, unit: TimestampUnit = 'auto') {
	const instant = asInstant(value, unit);
	return instant
		? bjtFormatter(options.dateStyle
			? options
			: {
				year: 'numeric', month: '2-digit', day: '2-digit', ...options,
			}).format(instant)
		: '—';
}

export function bjtTime(value: Timestamp, options: Intl.DateTimeFormatOptions = {}, unit: TimestampUnit = 'auto') {
	const instant = asInstant(value, unit);
	return instant ? bjtFormatter(Object.keys(options).length ? options : {hour: '2-digit', minute: '2-digit', second: '2-digit'}).format(instant) : '—';
}

export function bjtIso(value: Timestamp, unit: TimestampUnit = 'auto') {
	const instant = asInstant(value, unit);
	return instant ? new Date(instant.getTime() + (8 * 3600000)).toISOString().replace('Z', '+08:00') : '';
}
