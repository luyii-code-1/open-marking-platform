import './review-progress-bar.css'

export function ReviewProgressBar({ total, done, active = 0 }: { total: number; done: number; active?: number }) {
  const complete = Math.min(total, Math.max(0, done))
  const claiming = Math.min(Math.max(0, total - complete), Math.max(0, active))
  const width = (count: number) => total > 0 ? `${count / total * 100}%` : '0%'
  return <div className="review-progress-bar">
    <div className="review-progress-track" role="progressbar" aria-label="阅卷进度"
      aria-valuemin={0} aria-valuemax={Math.max(1, total)} aria-valuenow={complete}
      aria-valuetext={`已阅卷 ${complete}，正在阅卷 ${claiming}，总计 ${total}`}>
      <span style={{ width: width(complete) }} />
      <span style={{ width: width(claiming) }} />
    </div>
    <div className="review-progress-labels"><span>已阅卷 {complete}</span><span>正在阅卷 {claiming}</span></div>
  </div>
}
