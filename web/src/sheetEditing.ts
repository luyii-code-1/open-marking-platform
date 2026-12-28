import type {
	Question,
	Region,
	SubjectiveGroupItem,
	Template,
} from './api';
import {same} from './draftSaver';
import {mergeQuestions, mergeToSubjectiveGroup} from './mergeQuestions';
import {
	columnBounds,
	resolveRegionConfig,
	subjectiveHeaderHeightMm,
	syncSubjectiveQuestionHeights,
	uniformSubjectiveWidths,
} from './sheetRegions';

export type TextTarget = {kind: 'question' | 'note'; id: string; index: number};
export type QuestionMetaPatch = {
	lines?: number;
	points?: number;
	note?: string;
	group_items?: SubjectiveGroupItem[];
	show_number?: boolean;
};

export function updateRegionConfig(q: Question, regionIndex: number, patch: Partial<Region>): Question {
	const nextRegions = q.regions.map((r, idx) => (idx === regionIndex ? {...r, ...patch} : r));
	const hasSplitContent = nextRegions.some(r => r.split_content);
	if (regionIndex !== 0) {
		if (hasSplitContent && 'content_html' in patch) {
			const mergedHtml = nextRegions.map(r => r.content_html || '').filter(Boolean).join('');
			return {...q, content_html: mergedHtml, regions: nextRegions};
		}

		return {...q, regions: nextRegions};
	}

	const syncTop: Partial<Question> = {};
	if ('style' in patch) {
		syncTop.style = patch.style;
	}

	if ('line_fill' in patch) {
		syncTop.line_fill = patch.line_fill;
	}

	if ('line_spacing' in patch) {
		syncTop.line_spacing = patch.line_spacing;
	}

	if ('lines' in patch) {
		syncTop.lines = patch.lines;
	}

	if ('cell_size' in patch) {
		syncTop.cell_size = patch.cell_size;
	}

	if ('show_number' in patch) {
		syncTop.show_number = patch.show_number;
	}

	if ('note' in patch) {
		syncTop.note = patch.note;
	}

	if ('content_html' in patch) {
		syncTop.content_html = hasSplitContent
			? nextRegions.map(r => r.content_html || '').filter(Boolean).join('')
			: patch.content_html;
	}

	if ('image_asset_id' in patch) {
		syncTop.image_asset_id = patch.image_asset_id;
	}

	if ('image_height' in patch) {
		syncTop.image_height = patch.image_height;
	}

	if ('image_box' in patch) {
		syncTop.image_box = patch.image_box;
	}

	return {...q, ...syncTop, regions: nextRegions};
}

// Printed subitems use one-based positions. Merged scoring items use the printed question number.
export function promptForRegion(question: Question, index: number) {
	const region = question.regions[index];
	if (!region) {
		return;
	}

	if (question.print_parts) {
		const part = region.print_part;
		if (part && Number.isInteger(part) && part > 0) {
			return question.print_parts[part - 1];
		}

		return;
	}

	if (question.parts) {
		return question.parts.find(part => part.number === region.part_number);
	}

	if (region.print_part !== undefined || region.part_number !== undefined) {
		return;
	}

	if (question.type === 'subjective') {
		const cfg = resolveRegionConfig(question, region, index);
		return {
			...question,
			style: cfg.style,
			line_fill: cfg.line_fill,
			line_spacing: cfg.line_spacing,
			lines: cfg.lines,
			cell_size: cfg.cell_size,
			show_number: cfg.show_number,
			note: cfg.note,
			content_html: cfg.content_html,
			image_asset_id: cfg.image_asset_id,
			image_height: cfg.image_height,
			image_box: cfg.image_box,
		};
	}

	return question;
}

export function editSheetText(sheet: Template, target: TextTarget, html: string): Partial<Template> | undefined {
	if (target.kind === 'note') {
		if (!sheet.print_notes?.some(note => note.id === target.id)) {
			return;
		}

		const nextNotes = sheet.print_notes.map(note => note.id === target.id ? {...note, html} : note);
		const normalized = uniformSubjectiveWidths({...sheet, print_notes: nextNotes});
		return {print_notes: normalized.print_notes};
	}

	const q = sheet.questions.find(item => item.id === target.id);
	if (!q) {
		return;
	}

	const prompt = promptForRegion(q, target.index);
	if (!prompt) {
		return;
	}

	let updatedQ: Question;
	if (q.print_parts) {
		updatedQ = {...q, print_parts: q.print_parts.map((part, idx) => idx === (q.regions[target.index]?.print_part ?? 0) - 1 ? {...part, content_html: html} : part)};
	} else if (q.parts) {
		updatedQ = {...q, parts: q.parts.map(part => part.number === q.regions[target.index]?.part_number ? {...part, content_html: html} : part)};
	} else {
		updatedQ = updateRegionConfig(q, target.index, {content_html: html});
	}

	const updatedQuestions = sheet.questions.map(item => item === q ? updatedQ : item);
	const synced = syncSubjectiveQuestionHeights({...sheet, questions: updatedQuestions}, new Set([q.id]));
	return {questions: synced.questions};
}

export function applyQuestionMeta(sheet: Template, target: TextTarget, meta: QuestionMetaPatch): Partial<Template> | undefined {
	if (target.kind !== 'question') {
		return;
	}

	const q = sheet.questions.find(item => item.id === target.id);
	if (!q || q.type !== 'subjective') {
		return;
	}

	const qPatch: Partial<Question> = {};
	const rPatch: Partial<Region> = {};
	let fitLineHeight = false;
	if (typeof meta.lines === 'number' && Number.isInteger(meta.lines) && meta.lines >= 1 && meta.lines <= 100 && !q.parts && !q.print_parts) {
		rPatch.style = 'line';
		rPatch.lines = meta.lines;
		fitLineHeight = true;
	}

	if (typeof meta.points === 'number' && Number.isFinite(meta.points) && meta.points > 0 && !q.parts) {
		qPatch.points = Math.round(meta.points * 100) / 100;
	}

	if (typeof meta.note === 'string') {
		rPatch.note = meta.note;
	}

	if (typeof meta.show_number === 'boolean') {
		rPatch.show_number = meta.show_number;
	}

	if (!Object.keys(qPatch).length && !Object.keys(rPatch).length) {
		return;
	}

	let nextQ = {...q, ...qPatch};
	if (Object.keys(rPatch).length && nextQ.regions[target.index]) {
		const prevReg = nextQ.regions[target.index];
		const prevCfg = resolveRegionConfig(q, prevReg, target.index);
		nextQ = updateRegionConfig(nextQ, target.index, rPatch);
		if (!fitLineHeight && ('show_number' in rPatch || 'note' in rPatch)) {
			const nextReg = nextQ.regions[target.index];
			const nextCfg = resolveRegionConfig(nextQ, nextReg, target.index);
			const label = String(nextQ.print_label || nextQ.number || '');
			const oldHeader = subjectiveHeaderHeightMm(prevCfg.show_number, label, prevCfg.note, prevReg.width);
			const newHeader = subjectiveHeaderHeightMm(nextCfg.show_number, label, nextCfg.note, nextReg.width);
			const deltaHeader = (newHeader.headerTopMm + newHeader.extraHeightMm) - (oldHeader.headerTopMm + oldHeader.extraHeightMm);
			if (Math.abs(deltaHeader) > 0.001) {
				const bounds = columnBounds(sheet, nextReg.page, nextReg.x + (nextReg.width / 2));
				const maxH = Math.max(12, bounds.bottom - nextReg.y);
				const nextH = Math.round(Math.max(12, Math.min(maxH, nextReg.height + deltaHeader)) * 1000) / 1000;
				nextQ = {
					...nextQ,
					regions: nextQ.regions.map((r, i) => i === target.index ? {...r, height: nextH, min_height: nextH} : r),
				};
			}
		}
	} else if (Object.keys(rPatch).length) {
		nextQ = {...nextQ, ...rPatch};
	}

	const updatedQuestions = sheet.questions.map(item => item === q ? nextQ : item);
	const synced = syncSubjectiveQuestionHeights(
		{...sheet, questions: updatedQuestions},
		new Set([q.id]),
		fitLineHeight ? {fitLineHeight: true, fitRegionIndex: target.index} : undefined,
	);
	return {questions: synced.questions};
}

function planMerge(
	sheet: Template,
	ids: string[],
	merge: (rows: Question[], ids: string[]) => Question,
	syncHeight = false,
) {
	const selected = new Set(ids);
	const targets = (value: Template) => value.questions.filter(item => selected.has(item.id));
	const original = targets(sheet);
	const rawMerged = merge(original, ids);
	const question = syncHeight
		? syncSubjectiveQuestionHeights({...sheet, questions: [rawMerged]}, new Set([rawMerged.id])).questions[0]
		: rawMerged;
	return {
		question,
		apply(current: Template) {
			if (current.id !== sheet.id || !same(original, targets(current))) {
				return;
			}

			return current.questions.flatMap(item => item.id === question.id ? [question] : selected.has(item.id) ? [] : [item]);
		},
	};
}

export function planQuestionMerge(sheet: Template, ids: string[]) {
	return planMerge(sheet, ids, mergeQuestions, false);
}

export function planSubjectiveGroupMerge(sheet: Template, ids: string[]) {
	return planMerge(sheet, ids, mergeToSubjectiveGroup, true);
}
