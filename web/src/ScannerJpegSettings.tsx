import { useEffect, useState } from 'react'
import { Alert, Descriptions, Form, InputNumber, Segmented, Typography } from 'antd'
import { ReloadOutlined } from '@ant-design/icons'
import { Button } from './Button'
import { scannerCall } from './scanner-bridge'
import { jpegSize, loadJpegEstimate, totalJpegBytes, type EstimateContext, type JpegQuality, type SampleResult } from './scannerJpegEstimate'

type Props = {
  quality: JpegQuality
  context: EstimateContext
  active: boolean
  locked: boolean
  onChange: (quality: JpegQuality) => void
}

function SampleSizes({ quality, context, count }: Pick<Props, 'quality' | 'context'> & { count: number | null }) {
  const { paper, batch_id, group_id, template_id } = context
  const [result, setResult] = useState<SampleResult>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => loadJpegEstimate(
    { quality, paper, batch_id, group_id, template_id },
    args => scannerCall('jpegEstimate', args), setResult,
  ), [quality, paper, batch_id, group_id, template_id, attempt])

  if (!result) return <Typography.Text type="secondary" role="status">正在计算样张大小…</Typography.Text>
  if ('error' in result) return <Alert showIcon type="warning" message={result.error}
    action={<Button size="small" icon={<ReloadOutlined />} onClick={() => { setResult(undefined); setAttempt(attempt + 1) }}>重新估算</Button>} />
  const { sample } = result
  const total = totalJpegBytes(sample.size, count)
  return <div aria-live="polite">
    <Descriptions size="small" layout="vertical" column={2} items={[
      { key: 'single', label: '单图大小', children: jpegSize(sample.size, true) },
      { key: 'total', label: '预计 JPEG 总量', children: total === null ? '请输入张数' : jpegSize(total) },
    ]} />
    <Typography.Text type="secondary">{sample.source === 'scan' ? `样张取自本机最近校正页（${sample.paper}）` : `样张取自内置 ${sample.paper} 参考页`}。估算仅含 JPEG 文件，实际大小随卷面内容变化。</Typography.Text>
  </div>
}

export function ScannerJpegSettings({ quality, context, active, locked, onChange }: Props) {
  const [count, setCount] = useState<number | null>(100)
  const sampleKey = JSON.stringify([quality, context.paper, context.batch_id, context.group_id, context.template_id])
  return <>
    <Form.Item label="上传图像质量（JPEG）">
      <Segmented block aria-label="上传图像质量（JPEG）" value={quality} disabled={locked} onChange={onChange}
        options={[{ value: 60, label: '省空间 Q60' }, { value: 80, label: '标准 Q80' }, { value: 90, label: '精细 Q90' }]} />
    </Form.Item>
    <Form.Item label="预计上传图片张数" htmlFor="jpeg-image-count">
      <InputNumber id="jpeg-image-count" min={1} max={Number.MAX_SAFE_INTEGER} precision={0} value={count} onChange={setCount} suffix="张" />
      <Typography.Text type="secondary" className="scanner-jpeg-count-hint">双面纸每张按两张图片计。</Typography.Text>
      {active && <div className="scanner-jpeg-estimate"><SampleSizes key={sampleKey} quality={quality} context={context} count={count} /></div>}
    </Form.Item>
  </>
}
