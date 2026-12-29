export function computePaperLeadShiftPt(fontPt: number, leadingPt: number): number {
	const f = Number.isFinite(fontPt) && fontPt > 0 ? fontPt : 8;
	const l = Number.isFinite(leadingPt) && leadingPt > 0 ? leadingPt : f;
	return Math.max(0, Math.round((((l - f) * 0.5) - (f * 0.15)) * 100) / 100);
}

export function syncPaperLineAlignment(root: HTMLElement, fallbackFontPt = 8, fallbackLeadingPt = 18) {
	const allBlocks = Array.from(root.querySelectorAll<HTMLElement>('p, div, li, h1, h2, h3, h4, h5, h6'));
	let hasLeafBlock = false;
	for (const el of allBlocks) {
		if (el === root || el.closest('table')) {
			continue;
		}

		if (el.querySelector('p, div, li, table, ul, ol, h1, h2, h3, h4, h5, h6')) {
			el.style.removeProperty('--omp-lead-shift');
			continue;
		}

		hasLeafBlock = true;
		const cs = getComputedStyle(el);
		const fontPx = Number.parseFloat(cs.fontSize);
		const fontPt = Number.isFinite(fontPx) && fontPx > 0 ? (fontPx * 72) / 96 : fallbackFontPt;
		const attrLeading = Number.parseFloat(el.getAttribute('data-line-leading') || '');
		const cssLinePx = Number.parseFloat(cs.lineHeight);
		const leadingPt = Number.isFinite(attrLeading) && attrLeading >= 6
			? attrLeading
			: (Number.isFinite(cssLinePx) && cssLinePx > 0 ? (cssLinePx * 72) / 96 : fallbackLeadingPt);
		const shiftPt = computePaperLeadShiftPt(fontPt, leadingPt);
		if (shiftPt > 0.05) {
			el.style.setProperty('--omp-lead-shift', `${shiftPt}pt`);
		} else {
			el.style.removeProperty('--omp-lead-shift');
		}
	}

	if (hasLeafBlock) {
		root.style.removeProperty('--omp-root-lead-shift');
	} else {
		const cs = getComputedStyle(root);
		const fontPx = Number.parseFloat(cs.fontSize);
		const fontPt = Number.isFinite(fontPx) && fontPx > 0 ? (fontPx * 72) / 96 : fallbackFontPt;
		const cssLinePx = Number.parseFloat(cs.lineHeight);
		const leadingPt = Number.isFinite(cssLinePx) && cssLinePx > 0 ? (cssLinePx * 72) / 96 : fallbackLeadingPt;
		const shiftPt = computePaperLeadShiftPt(fontPt, leadingPt);
		if (shiftPt > 0.05) {
			root.style.setProperty('--omp-root-lead-shift', `${shiftPt}pt`);
		} else {
			root.style.removeProperty('--omp-root-lead-shift');
		}
	}
}

export function fitLines(root: HTMLElement) {
	for (const line of root.querySelectorAll<HTMLElement>('[data-answer-line="end"]')) {
		const block = line.parentElement?.closest<HTMLElement>('p,div,li,td,th') ?? root;
		line.style.width = '0.015625px';
		const rect = block.getBoundingClientRect();
		const css = getComputedStyle(block);
		const rightInset = parseFloat(css.paddingRight) + parseFloat(css.borderRightWidth);
		const leftInset = parseFloat(css.paddingLeft) + parseFloat(css.borderLeftWidth);
		const boxWidth = parseFloat(css.width) + (css.boxSizing === 'border-box' ? 0 : leftInset + rightInset);
		const scale = rect.width / boxWidth;
		if (!Number.isFinite(scale) || scale <= 0) {
			continue;
		}

		const right = (rect.right - line.getBoundingClientRect().left) / scale;
		line.style.width = Math.max(0, Math.floor((right - rightInset) * 64) / 64) + 'px';
	}
}
