import {useEffect, useRef, useState} from 'react';
import {Alert, Space, Tag} from 'antd';
import {Button} from './Button';
import {requestBlob, type Region} from './api';

export function RegionPicker({src, width, page, regions, onChange}: {src: string; width: number; page: number; regions: Region[]; onChange: (regions: Region[]) => void}) {
	const [url, setUrl] = useState(''),
		[error, setError] = useState(''),
		[draft, setDraft] = useState<Region | null>(null),
		start = useRef<{x: number; y: number} | null>(null);
	useEffect(() => {
		setUrl('');
		setError('');
		if (!src) {
			return;
		}

		const controller = new AbortController();
		let objectUrl = '';
		requestBlob(src.replace(/^\/api\/v1(?=\/)/, ''), {signal: controller.signal}).then(blob => {
			if (!controller.signal.aborted) {
				objectUrl = URL.createObjectURL(blob);
				setUrl(objectUrl);
			}
		}).catch(e => {
			if (!controller.signal.aborted) {
				setError(e.message);
			}
		});
		return () => {
			controller.abort();
			if (objectUrl) {
				URL.revokeObjectURL(objectUrl);
			}
		};
	}, [src]);
	function point(e: React.PointerEvent<SVGSVGElement>) {
		const bounds = e.currentTarget.getBoundingClientRect();
		return {x: Math.max(0, Math.min(width, (e.clientX - bounds.left) / bounds.width * width)), y: Math.max(0, Math.min(297, (e.clientY - bounds.top) / bounds.height * 297))};
	}

	return <Space direction='vertical' style={{width: '100%'}}><Alert type='info' message='在整页作答图上拖动框选；可连续添加多块区域，按列表顺序拼接。'/>{error && <Alert type='error' message={error}/>}<div style={{
		maxHeight: 500, overflow: 'auto', background: '#e8ede9', padding: 12,
	}}>{url && <svg viewBox={`0 0 ${width} 297`} style={{
			display: 'block', width: '100%', minWidth: 350, touchAction: 'none', cursor: 'crosshair',
		}} onPointerDown={e => {
			start.current = point(e);
			e.currentTarget.setPointerCapture(e.pointerId);
		}} onPointerMove={e => {
			if (!start.current) {
				return;
			}

			const p = point(e),
				s = start.current;
			setDraft({
				page, x: Math.min(s.x, p.x), y: Math.min(s.y, p.y), width: Math.abs(s.x - p.x), height: Math.abs(s.y - p.y),
			});
		}} onPointerUp={() => {
			if (draft && draft.width > 2 && draft.height > 2) {
				onChange([...regions, Object.fromEntries(Object.entries(draft).map(([key, value]) => [key, typeof value === 'number' ? Math.round(value * 10) / 10 : value])) as Region]);
			}

			start.current = null;
			setDraft(null);
		}} onPointerCancel={() => {
			start.current = null;
			setDraft(null);
		}}><image href={url} width={width} height={297}/>{regions.filter(r => r.page === page).map((r, index) => <g key={index}><rect x={r.x} y={r.y} width={r.width} height={r.height} fill='#0866ff22' stroke='#0866ff' strokeWidth={0.8}/><text x={r.x + 2} y={r.y + 5} fontSize={4} fill='#0866ff'>{index + 1}</text></g>)}{draft && <rect x={draft.x} y={draft.y} width={draft.width} height={draft.height} fill='#0866ff22' stroke='#0866ff' strokeDasharray='2 1'/>}</svg>}</div>{regions.map((r, index) => <Space key={index}><Tag>区域{index + 1} · 第{r.page}面 · {r.width.toFixed(1)} × {r.height.toFixed(1)} mm</Tag><Button size='small' onClick={() => onChange(regions.filter((_, i) => i !== index))}>删除</Button></Space>)}</Space>;
}
