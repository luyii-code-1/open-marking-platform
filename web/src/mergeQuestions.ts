import type {
	Question,
	QuestionNumber,
	QuestionPart,
	Region,
	SubjectiveGroupItem,
} from './api';
import {
	compareQuestionNumbers,
	formatQuestionRanges,
	isMajorQuestionNumber,
	questionNumberStr,
} from './questionNumbers';

export function questionNumbers(q: Pick<Question, 'parts' | 'group_items' | 'number'>): QuestionNumber[] {
	if (q.group_items?.length) {
		return q.group_items.map(i => i.number);
	}

	return q.parts?.map(p => p.number) ?? [q.number];
}

export function questionLabel(q: Pick<Question, 'parts' | 'group_items' | 'number'>) {
	const numbers = questionNumbers(q);
	return formatQuestionRanges(numbers, '～') || String(q.number ?? '');
}

export function mergeQuestions(rows: Question[], ids: string[]): Question {
	const selected = rows.filter(q => ids.includes(q.id)).sort((a, b) => compareQuestionNumbers(a.number, b.number));
	if (selected.length < 2 || selected.some(q => q.type !== 'subjective' || q.parts || q.print_parts || q.group_items?.length)) {
		throw Error('请选择至少两道独立主观题');
	}

	if (selected.some(q => !q.regions.length)) {
		throw Error('请先为每道题框选作答区域');
	}

	const first = selected[0];
	const parts = selected.map(q => {
		const {number, points, print_label, note, show_number, style, lines, cell_size, content_html, image_asset_id, image_height, image_box, review_layout, review_frames, review_mode, step, threshold, threshold_inclusive} = q;
		return {
			number, points, print_label, note, show_number, style, lines, cell_size, content_html, image_asset_id, image_height, image_box, review_layout, review_frames, review_mode, step, threshold, threshold_inclusive,
		} satisfies QuestionPart;
	});
	const {style, lines, cell_size, content_html, image_asset_id, image_height, image_box, review_frames, print_label, ...scoring} = first;
	return {
		...scoring, review_layout: selected.every(q => q.review_layout === 'paper') ? 'paper' : 'stack', parts, points: selected.reduce((sum, q) => sum + Math.round(q.points * 100), 0) / 100,
		regions: selected.flatMap(q => q.regions.map(r => ({...r, part_number: q.number}))),
	};
}

export function mergeToSubjectiveGroup(rows: Question[], ids: string[]): Question {
	const selected = rows.filter(q => ids.includes(q.id)).sort((a, b) => compareQuestionNumbers(a.number, b.number));
	if (selected.length < 2 || selected.some(q => q.type !== 'subjective' || q.parts || q.print_parts || q.group_items?.length)) {
		throw Error('请选择至少两道独立主观题');
	}

	if (selected.some(q => !isMajorQuestionNumber(q.number))) {
		throw Error('主观题组仅用于大题间合组给分（请使用正整数题号）；大题内小问请在题目设置中配置「得分点」');
	}

	const first = selected[0];
	const group_items: SubjectiveGroupItem[] = selected.map(q => ({
		number: q.number,
		points: q.points,
		...(q.print_label ? {label: q.print_label} : {}),
	}));
	const points = selected.reduce((sum, q) => sum + Math.round(q.points * 100), 0) / 100;
	const htmlChunks = selected.map(q => (q.content_html || '').trim()).filter(Boolean);
	const firstRegs = selected.flatMap(q => q.regions || []);
	let regions: Region[] = [];
	if (firstRegs.length) {
		const anchor = firstRegs[0];
		const sameBand = firstRegs.filter(r => r.page === anchor.page && Math.abs(r.x - anchor.x) < 1 && Math.abs(r.width - anchor.width) < 1);
		if (sameBand.length) {
			const minY = Math.min(...sameBand.map(r => r.y));
			const maxBot = Math.max(...sameBand.map(r => r.y + r.height));
			const totalH = Math.round((maxBot - minY) * 1000) / 1000;
			regions = [{
				...anchor, y: minY, height: totalH, min_height: Math.min(totalH, 24), anchor_page: anchor.page, anchor_x: anchor.x, anchor_y: minY,
			}];
		} else {
			regions = [{...anchor}];
		}
	}

	const hasRich = selected.some(q => q.style === 'rich' || !!(q.content_html || '').trim());
	return {
		...first,
		group_mode: 'single_box',
		group_items,
		show_number: false,
		points,
		style: hasRich ? 'rich' : first.style || 'rich',
		content_html: htmlChunks.join(''),
		regions,
	};
}

export function splitQuestions(q: Question): Question[] {
	if (q.group_items?.length) {
		const {group_mode: _gm, group_items, ...base} = q;
		const primary = q.regions[0];
		const count = group_items.length;
		const gap = 1.5;
		const perH = primary ? Math.max(12, Math.round(((primary.height - (gap * Math.max(0, count - 1))) / count) * 10) / 10) : 22;
		return group_items.map((item, i) => {
			const reg = primary
				? [{
					...primary,
					y: Math.round((primary.y + (i * (perH + gap))) * 1000) / 1000,
					height: perH,
					min_height: perH,
					anchor_y: Math.round((primary.y + (i * (perH + gap))) * 1000) / 1000,
				}]
				: [];
			return {
				...base,
				id: i === 0 ? q.id : crypto.randomUUID(),
				number: item.number,
				points: item.points,
				...(item.label ? {print_label: item.label} : {}),
				...(i > 0 ? {content_html: undefined, image_asset_id: undefined, image_box: undefined} : {}),
				regions: reg,
			};
		});
	}

	return (q.parts || []).map((part, i) => {
		const {parts, review_layout, review_frames, print_label, ...base} = q;
		return {
			...base, ...part, id: i === 0 ? q.id : crypto.randomUUID(),
			regions: q.regions.filter(r => questionNumberStr(r.part_number) === questionNumberStr(part.number)).map(({part_number, ...r}) => r),
		};
	});
}
