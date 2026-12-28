import {useEffect, useState} from 'react';
import {request, requestBlobWithHeaders, watchChanges} from './api';
import type {OsdGeometry, RecognitionOsd} from './OsdOverlay';

export type SheetSourceKind = 'original_scan' | 'normalized_sheet' | 'normalized_jpeg';

export type StudentSheetStatus =
	| 'available'
	| 'purged'
	| 'unscanned'
	| 'absent'
	| 'missing'
	| 'duplicate_submissions';

export type StudentSheetPage = {
	id: string;
	side: 'front' | 'back' | string;
	sequence?: number | null;
	source_kind?: SheetSourceKind | null;
	source_label?: string | null;
	image_url: string;
	recognition_osd?: RecognitionOsd | null;
	selections?: Record<string, string[]>;
	absent_mark?: boolean | null;
};

export type StudentSheetMetadata = {
	status: StudentSheetStatus;
	message: string;
	scans_purged: boolean;
	group_id: string;
	group_name: string;
	project_id: string;
	project_name: string;
	subject_id: string;
	subject_name: string;
	student_id: string;
	student_name: string;
	candidate_number: string;
	class_id?: string | null;
	class_name: string;
	grade: string;
	sides: number;
	absent_mark?: boolean | null;
	pages: StudentSheetPage[];
	osd_geometry?: OsdGeometry | null;
};

export const SHEET_SOURCE_LABELS: Record<SheetSourceKind, string> = {
	original_scan: '原始扫描图',
	normalized_sheet: '校正整面',
	normalized_jpeg: '全幅整面 JPEG',
};

export function isSheetSourceKind(value: string | null | undefined): value is SheetSourceKind {
	return value === 'original_scan' || value === 'normalized_sheet' || value === 'normalized_jpeg';
}

export function studentSheetApiPath(groupId: string, studentId: string) {
	return `/analysis/groups/${encodeURIComponent(groupId)}/students/${encodeURIComponent(studentId)}/answer-sheet`;
}

export function toRelativeApiPath(imageUrl: string) {
	const target = new URL(imageUrl, location.origin);
	if (target.origin !== location.origin || !target.pathname.startsWith('/api/v1/')) {
		throw new Error('答题卡图像地址无效');
	}

	return target.pathname.slice('/api/v1'.length) + target.search;
}

export function useStudentSheetMetadata(groupId?: string, studentId?: string, open = false) {
	const requestKey = open && groupId && studentId ? `${groupId}:${studentId}` : '';
	const [state, setState] = useState<{key: string; data: StudentSheetMetadata | null; loading: boolean; error: string}>({
		key: '',
		data: null,
		loading: false,
		error: '',
	});
	const [version, setVersion] = useState(0);

	useEffect(() => {
		if (!requestKey) {
			return;
		}

		return watchChanges((roots, source) => {
			if (source === 'realtime') {
				return;
			}

			if (!roots || roots.some(r => ['groups', 'classes', 'projects', 'results', 'submissions', 'pages'].includes(r))) {
				setVersion(n => n + 1);
			}
		});
	}, [requestKey]);

	useEffect(() => {
		if (!requestKey || !groupId || !studentId) {
			setState({
				key: '', data: null, loading: false, error: '',
			});
			return;
		}

		const controller = new AbortController();
		let active = true;
		setState({
			key: requestKey, data: null, loading: true, error: '',
		});
		void request<StudentSheetMetadata>(studentSheetApiPath(groupId, studentId), {
			signal: controller.signal,
			cache: 'no-store',
		})
			.then(result => {
				if (!active) {
					return;
				}

				setState({
					key: requestKey, data: result, loading: false, error: '',
				});
			})
			.catch(err => {
				if (!active || controller.signal.aborted) {
					return;
				}

				setState({
					key: requestKey,
					data: null,
					loading: false,
					error: err instanceof Error ? err.message : '答题卡信息加载失败',
				});
			});
		return () => {
			active = false;
			controller.abort();
		};
	}, [requestKey, groupId, studentId, version]);

	const matched = !!requestKey && state.key === requestKey;
	return {
		data: matched ? state.data : null,
		loading: requestKey ? (!matched || state.loading) : false,
		error: matched ? state.error : '',
		reload: () => setVersion(n => n + 1),
	};
}

export function useProtectedSheetImage(imageUrl?: string, active = false) {
	const requestKey = active && imageUrl ? imageUrl : '';
	const [state, setState] = useState<{
		key: string;
		blobUrl: string;
		sourceKind: SheetSourceKind | null;
		loading: boolean;
		error: string;
	}>({
		key: '',
		blobUrl: '',
		sourceKind: null,
		loading: false,
		error: '',
	});
	const [version, setVersion] = useState(0);

	useEffect(() => {
		if (!requestKey) {
			return;
		}

		return watchChanges((roots, source) => {
			if (source === 'realtime') {
				return;
			}

			if (!roots || roots.some(r => ['groups', 'classes', 'projects', 'results', 'submissions', 'pages'].includes(r))) {
				setVersion(n => n + 1);
			}
		});
	}, [requestKey]);

	useEffect(() => {
		if (!requestKey || !imageUrl) {
			setState({
				key: '', blobUrl: '', sourceKind: null, loading: false, error: '',
			});
			return;
		}

		const controller = new AbortController();
		let alive = true;
		let createdUrl = '';
		setState({
			key: requestKey, blobUrl: '', sourceKind: null, loading: true, error: '',
		});

		let apiPath = '';
		try {
			apiPath = toRelativeApiPath(imageUrl);
		} catch (err) {
			setState({
				key: requestKey,
				blobUrl: '',
				sourceKind: null,
				loading: false,
				error: err instanceof Error ? err.message : '答题卡图像地址无效',
			});
			return;
		}

		void requestBlobWithHeaders(apiPath, {signal: controller.signal})
			.then(({blob, headers}) => {
				if (!alive || controller.signal.aborted) {
					return;
				}

				createdUrl = URL.createObjectURL(blob);
				const rawSource = headers.get('X-OMP-Sheet-Source');
				setState({
					key: requestKey,
					blobUrl: createdUrl,
					sourceKind: isSheetSourceKind(rawSource) ? rawSource : null,
					loading: false,
					error: '',
				});
			})
			.catch(err => {
				if (!alive || controller.signal.aborted) {
					return;
				}

				setState({
					key: requestKey,
					blobUrl: '',
					sourceKind: null,
					loading: false,
					error: err instanceof Error ? err.message : '答题卡原图加载失败',
				});
			});

		return () => {
			alive = false;
			controller.abort();
			if (createdUrl) {
				URL.revokeObjectURL(createdUrl);
			}
		};
	}, [requestKey, imageUrl, version]);

	const matched = !!requestKey && state.key === requestKey;
	return {
		blobUrl: matched ? state.blobUrl : '',
		sourceKind: matched ? state.sourceKind : null,
		loading: requestKey ? (!matched || state.loading) : false,
		error: matched ? state.error : '',
		reload: () => setVersion(n => n + 1),
	};
}
