/** Background pushes refresh operational queues; data views keep their loaded snapshot. */
export function refreshResourceOnChange(path: string, source: 'local' | 'realtime' = 'local', live?: boolean): boolean {
	if (live !== undefined) {
		return live;
	}

	if (source === 'local') {
		return true;
	}

	const clean = path.split('?')[0];
	if (clean === '/scanner/overview-24h' || clean === '/scanner/distribution'
		|| clean === '/scanner/devices' || clean === '/scanner/my-devices') {
		return false;
	}

	return /^\/(?:scanner|scan-batches|pages|tasks|review-progress|review-task-progress|review-allocation-progress)(?:\/|$)/.test(clean);
}
