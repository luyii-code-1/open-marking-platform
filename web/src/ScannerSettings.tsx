import { Card, Collapse, Form, Segmented, Select, Space, Tag, Typography } from 'antd'
import { AppstoreOutlined, DeleteOutlined, PictureOutlined, PlusOutlined, RadarChartOutlined, ScanOutlined, SettingOutlined } from '@ant-design/icons'
import { ScannerPluginMarket, type MarketCatalog } from './ScannerPluginMarket'
import { Button } from './Button'
import { ScannerJpegSettings } from './ScannerJpegSettings'
import { isJpegQuality, type EstimateContext, type JpegQuality } from './scannerJpegEstimate'

type Row = Record<string, any>
type Props = {
  state: Row; locked: boolean; discovering: boolean; firstSide: string; manualSide?: string
  active: boolean; estimateContext: EstimateContext
  onFirstSide: (value: string) => void; onManualSide: (value: string) => void
  action: (method: string, args?: Record<string, unknown>) => Promise<unknown>
}

export function ScannerSettings({ state, locked, discovering, firstSide, manualSide, onFirstSide, onManualSide, active, estimateContext, action }: Props) {
  const prefs = state.device_preferences, driver = prefs?.driver || 'Twain'
  const market: MarketCatalog | undefined = prefs?.market
  const activePlugin = market?.plugins.find(p => p.hash === prefs?.plugin_id)
  const activePluginInMarket = driver === 'market' ? !!activePlugin
    : driver === 'Hi5100S' && market?.plugins.some(plugin => plugin.builtin && plugin.id === 'hi5100s')
  const pluginWithoutMarketAction = (driver === 'market' || driver === 'Hi5100S') && !activePluginInMarket
  const dpi = state.scan_settings?.dpi === 600 ? 600 : 300, color = state.scan_settings?.color || 'gray'
  const quality = state.scan_settings?.jpeg_quality
  function saveSettings(changes: { dpi?: number; color?: string; jpeg_quality?: JpegQuality }) {
    return action('scanSettings', { dpi, color, ...(isJpegQuality(quality) && { jpeg_quality: quality }), ...changes })
  }
  return <Form layout="vertical" className="scanner-settings">
    <Card size="small" title={<Space><ScanOutlined />扫描设备</Space>} extra={<Tag>{activePlugin?.name || driver}</Tag>}>
      <Form.Item label="当前扫描仪">
        <Select aria-label="选择扫描仪" placeholder="选择扫描仪" disabled={locked} value={prefs?.device?.id || undefined}
          options={prefs?.devices?.map((d: Row) => ({ value: d.id, label: d.name }))} onChange={id => action('selectDevice', { id })} />
      </Form.Item>
      <Space wrap>
        <Button icon={<RadarChartOutlined />} loading={discovering} disabled={locked} onClick={() => action('devices', { driver })}>查找扫描仪</Button>
        {pluginWithoutMarketAction && <Button disabled={locked} onClick={() => action('selectDriver', { driver: 'Twain' })}>取消使用插件</Button>}
      </Space>
      {manualSide && <Form.Item label="本次扫描面"><Segmented value={manualSide} disabled={locked} onChange={onManualSide}
        options={[{ value: 'front', label: '正面' }, { value: 'back', label: '背面' }]} /></Form.Item>}
    </Card>
    <Card size="small" title={<Space><PictureOutlined />清晰度与上传质量</Space>}>
      <Form.Item label="扫描清晰度"><Segmented block value={dpi} disabled={locked}
        options={[{ label: '标清 300 DPI', value: 300 }, { label: '高清 600 DPI', value: 600 }]}
        onChange={value => saveSettings({ dpi: value })} /></Form.Item>
      <Form.Item label="扫描颜色"><Segmented block aria-label="扫描颜色" value={color} disabled={locked}
        options={[{ value: 'gray', label: '灰度' }, { value: 'bw', label: '黑白' }, { value: 'color', label: '彩色' }]}
        onChange={value => saveSettings({ color: value })} /></Form.Item>
      {isJpegQuality(quality)
        ? <ScannerJpegSettings active={active} quality={quality} context={estimateContext} locked={locked} onChange={jpeg_quality => saveSettings({ jpeg_quality })} />
        : <Typography.Text type="secondary">升级扫描客户端后可选择 JPEG 质量并估算上传大小。</Typography.Text>}
    </Card>
    {market && <ScannerPluginMarket catalog={market} activeHash={driver === 'market' ? prefs?.plugin_id : undefined}
      legacyHi={driver === 'Hi5100S'} locked={locked} action={action} />}
    <Collapse size="small" items={[{ key: 'advanced', label: <Space><SettingOutlined />高级设置</Space>, children: <>
      <Form.Item label="扫描仪驱动"><Select aria-label="扫描仪驱动" value={driver} disabled={locked} onChange={driver => action('selectDriver', { driver })}
        options={[...(driver === 'market' ? [{ value: 'market', label: activePlugin?.name || '已选市场插件' }] : []),
          ...(!market || driver === 'Hi5100S' ? [{ value: 'Hi5100S', label: 'Hi-5100S（内置）' }] : []), { value: 'Twain', label: 'TWAIN' }, { value: 'Wia', label: 'WIA' }, { value: 'Escl', label: 'eSCL' }, { value: 'external', label: '外部插件' }]} /></Form.Item>
      {driver === 'external' && <Form.Item label={<Space><AppstoreOutlined />外部扫描插件</Space>}>
        <Select aria-label="扫描插件" placeholder="选择插件" value={prefs?.plugin_id || undefined} disabled={locked}
          options={prefs?.plugins?.map((p: Row) => ({ value: p.id, label: p.name + (p.available ? '' : '（文件缺失）') }))}
          onChange={plugin_id => action('selectDriver', { driver, plugin_id })} />
        <Space className="scanner-plugin-actions">
          <Button icon={<PlusOutlined />} disabled={locked} onClick={() => action('choosePlugin')}>添加插件</Button>
          {prefs?.plugin_id && <>
            <Button disabled={locked} onClick={() => action('selectDriver', { driver: 'Twain' })}>取消使用</Button>
            <Button icon={<DeleteOutlined />} disabled={locked} onClick={() => action('forgetPlugin')}>移除插件</Button>
          </>}
        </Space>
      </Form.Item>}
      <Form.Item label="自动双面出图顺序"><Select value={firstSide} disabled={locked} onChange={onFirstSide}
        options={[{ value: 'front', label: '先正面，后背面' }, { value: 'back', label: '先背面，后正面' }]} /></Form.Item>
    </> }]} />
  </Form>
}
