import { useId } from 'react'
import { App, Form, Radio, Select, Space } from 'antd'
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
  return <div style={value !== 'native' ? { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 } : undefined}>
    <Select id={id} style={{ width: '100%' }} value={value === 'native' ? 'native' : 'compatible'} options={[
      { value: 'native', label: '系统制卡' },
      { value: 'compatible', label: '已有题卡兼容制版' },
    ]} onChange={method => onChange?.(method === 'native' ? 'native' : 'blank')} />
    {value !== 'native' && <Select style={{ width: '100%' }} aria-label="样张来源" value={value}
      options={compatibleSourceOptions} onChange={mode => onChange?.(mode)} />}
  </div>
}

export function StatisticsCandidateSetting({ enabled, onChange, disabled, saved = false }: {
  enabled: boolean
  onChange: (enabled: boolean) => void
  disabled?: boolean
  saved?: boolean
}) {
  const descriptionId = useId()
  const { modal } = App.useApp()
  const description = enabled ? '扫描时按考号匹配名单' : '每张入库题卡计一份，双面合为一份'
  function change(next: boolean) {
    if (next === enabled || (next && saved)) return
    if (saved) {
      modal.confirm({
        title: '关闭准考证号？',
        content: '保存后，此版式将持续按份统计。需要使用准考证号时可另建版式。',
        okText: '关闭准考证号',
        onOk: () => onChange(false),
      })
    } else onChange(next)
  }
  return <Form.Item label="准考证号" extra={<span id={descriptionId}>{description}</span>}>
    <div role="radiogroup" aria-label="准考证号" aria-describedby={descriptionId}>
      <Radio.Group disabled={disabled} value={enabled}
        options={[{ value: true, label: '使用', disabled: saved && !enabled }, { value: false, label: '不使用' }]}
        onChange={event => change(event.target.value === true)} />
    </div>
  </Form.Item>
}
