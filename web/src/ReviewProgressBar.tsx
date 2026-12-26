import type {ReactNode} from 'react';
import './review-progress-bar.css';

export function ReviewProgressBar({
	total,
	done,
	active = 0,
	extra,
}: {
	total: number;
	done: number;
	active?: number;
	extra?: ReactNode;
}) {
	const complete = Math.min(total, Math.max(0, done));
	const claiming = Math.min(Math.max(0, total - complete), Math.max(0, active));
	const width = (count: number) => total > 0 ? `${(count / total) * 100}%` : '0%';
	return <div className='review-progress-bar'>
		<div className='review-progress-track' role='progressbar' aria-label='阅卷进度'
			aria-valuemin={0} aria-valuemax={Math.max(1, total)} aria-valuenow={complete}
			aria-valuetext={`已阅卷 ${complete}，阅卷中 ${claiming}，总计 ${total}`}>
			<span className='review-progress-done' style={{width: width(complete)}} />
			<span className='review-progress-active' style={{width: width(claiming)}} />
		</div>
		<div className='review-progress-labels'>
			<div className='review-progress-legend'>
				<span className='review-progress-legend-done'>已阅卷 {complete}</span>
				<span className='review-progress-legend-active'>阅卷中 {claiming}</span>
			</div>
			{extra && <div className='review-progress-extra'>{extra}</div>}
		</div>
	</div>;
}
