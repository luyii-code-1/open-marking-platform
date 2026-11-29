import { Select, Space } from 'antd'
import type { ExternalMode } from './api'

export const compatibleSourceOptions = [
  { value: 'blank', label: '空白原稿' },
  { value: 'completed', label: '已填样张' },
] satisfies { value: ExternalMode; label: string }[]

type Creation = 'native' | ExternalMode

export function TemplateCreationField({ id, value = 'native', onChange }: {
  id?: string
  value?: Creation
  onChange?: (value: Creation) => void
}) {
  return <Space direction="vertical" style={{ width: '100%' }}>
    <Select id={id} style={{ width: '100%' }} value={value === 'native' ? 'native' : 'compatible'} options={[
      { value: 'native', label: '系统制卡' },
      { value: 'compatible', label: '已有题卡兼容制版' },
    ]} onChange={method => onChange?.(method === 'native' ? 'native' : 'blank')} />
    {value !== 'native' && <Select style={{ width: '100%' }} aria-label="样张来源" value={value}
      options={compatibleSourceOptions} onChange={mode => onChange?.(mode)} />}
  </Space>
}
