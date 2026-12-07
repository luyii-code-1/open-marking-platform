import { Alert, Card, Col, Collapse, Form, InputNumber, Row as AntRow, Segmented, Select, Slider, Space, Switch, Tag, Typography } from 'antd'
import {
  AppstoreOutlined,
  CloudUploadOutlined,
  DeleteOutlined,
  PictureOutlined,
  PlusOutlined,
  RadarChartOutlined,
  ScanOutlined,
  SettingOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'
import { ScannerPluginMarket, type MarketCatalog } from './ScannerPluginMarket'
import { Button } from './Button'
import { ScannerJpegSettings } from './ScannerJpegSettings'
import { isJpegQuality, type EstimateContext, type JpegQuality } from './scannerJpegEstimate'

type Row = Record<string, any>
type ThreadMode = 'auto' | 'max' | 'manual'
type Props = {
  state: Row
  locked: boolean
  discovering: boolean
  firstSide: string
  manualSide?: string
  active: boolean
  estimateContext: EstimateContext
  onFirstSide: (value: string) => void
  onManualSide: (value: string) => void
  action: (method: string, args?: Record<string, unknown>) => Promise<unknown>
}

export function ScannerSettings({ state, locked, discovering, firstSide, manualSide, onFirstSide, onManualSide, active, estimateContext, action }: Props) {
  const prefs = state.device_preferences, driver = prefs?.driver || 'Twain'
  const market: MarketCatalog | undefined = prefs?.market
  const activePlugin = market?.plugins.find(p => p.hash === prefs?.plugin_id)
  const activePluginInMarket = driver === 'market' ? !!activePlugin
    : driver === 'Hi5100S' && market?.plugins.some(plugin => plugin.builtin && plugin.id === 'hi5100s')
  const pluginWithoutMarketAction = (driver === 'market' || driver === 'Hi5100S') && !activePluginInMarket
  const scan = state.scan_settings || {}
  const dpi = scan.dpi === 600 ? 600 : 300
  const color = scan.color || 'gray'
  const quality = scan.jpeg_quality
  const threadMode: ThreadMode = scan.thread_mode === 'max' || scan.thread_mode === 'manual' ? scan.thread_mode : 'auto'
  const uploadThreads = Math.min(12, Math.max(1, Number(scan.upload_threads || 4)))
  const recognitionThreads = Math.min(24, Math.max(1, Number(scan.recognition_threads || 4)))
  const effectiveUpload = Number(scan.effective_upload_threads || uploadThreads)
  const effectiveRecognition = Number(scan.effective_recognition_threads || recognitionThreads)
  const cpuCount = scan.cpu_count
  const memoryPct = scan.memory_load_pct
  const directRosUpload = scan.direct_ros_upload !== false

  function saveSettings(changes: {
    dpi?: number
    color?: string
    jpeg_quality?: JpegQuality
    thread_mode?: ThreadMode
    upload_threads?: number
    recognition_threads?: number
    direct_ros_upload?: boolean
  }) {
    return action('scanSettings', {
      dpi,
      color,
      ...(isJpegQuality(quality) && { jpeg_quality: quality }),
      thread_mode: threadMode,
      upload_threads: uploadThreads,
      recognition_threads: recognitionThreads,
      direct_ros_upload: directRosUpload,
      ...changes,
    })
  }

  return (
    <Form layout="vertical" className="scanner-settings">
      <Card size="small" title={<Space><ScanOutlined />扫描设备</Space>} extra={<Tag>{activePlugin?.name || driver}</Tag>}>
        <Form.Item label="当前扫描仪">
          <Select
            aria-label="选择扫描仪"
            placeholder="选择扫描仪"
            disabled={locked}
            value={prefs?.device?.id || undefined}
            options={prefs?.devices?.map((d: Row) => ({ value: d.id, label: d.name }))}
            onChange={id => action('selectDevice', { id })}
          />
        </Form.Item>
        <Space wrap>
          <Button icon={<RadarChartOutlined />} loading={discovering} disabled={locked} onClick={() => action('devices', { driver })}>
            查找扫描仪
          </Button>
          {pluginWithoutMarketAction && (
            <Button disabled={locked} onClick={() => action('selectDriver', { driver: 'Twain' })}>
              取消使用插件
            </Button>
          )}
        </Space>
        {manualSide && (
          <Form.Item label="本次扫描面" style={{ marginTop: 12, marginBottom: 0 }}>
            <Segmented
              value={manualSide}
              disabled={locked}
              onChange={onManualSide}
              options={[{ value: 'front', label: '正面' }, { value: 'back', label: '背面' }]}
            />
          </Form.Item>
        )}
      </Card>

      <Card
        size="small"
        title={<Space><ThunderboltOutlined />多线程与上传直传性能</Space>}
        extra={
          <Space size={4} wrap>
            <Tag color="blue">生效上传 {effectiveUpload} 线程</Tag>
            <Tag color="geekblue">生效识别 {effectiveRecognition} 线程</Tag>
          </Space>
        }
      >
        <Space direction="vertical" size={14} style={{ width: '100%' }}>
          <Form.Item label="并发调度模式（同时应用于实时边扫边传与扫后上传）" style={{ marginBottom: 0 }}>
            <Segmented<ThreadMode>
              block
              disabled={locked}
              value={threadMode}
              options={[
                { value: 'auto', label: '自动（均衡推荐）' },
                { value: 'max', label: '最大化（12 传 + 自适应识别）' },
                { value: 'manual', label: '手动指定线程数' },
              ]}
              onChange={val => void saveSettings({ thread_mode: val })}
            />
          </Form.Item>

          {threadMode === 'auto' && (
            <Alert
              type="info"
              showIcon
              message={`自动模式：依据本机硬件${cpuCount ? `（${cpuCount} 逻辑核` : ''}${memoryPct !== undefined ? `，当前内存占用 ${memoryPct}%` : ''}${cpuCount ? '）' : ''}平衡高并发上传与本地图像识别。`}
            />
          )}
          {threadMode === 'max' && (
            <Alert
              type="success"
              showIcon
              message={`最大化模式：上传固定启用 12 并发通道，识读线程池（1–24）按本机 CPU 与内存占用${memoryPct !== undefined ? `（当前 ${memoryPct}%）` : ''}实时动态调节。`}
            />
          )}
          {threadMode === 'manual' && (
            <AntRow gutter={16}>
              <Col xs={24} md={12}>
                <Form.Item label="上传并发线程（1–12）" style={{ marginBottom: 8 }}>
                  <AntRow gutter={8} align="middle">
                    <Col flex="auto">
                      <Slider
                        min={1}
                        max={12}
                        disabled={locked}
                        value={uploadThreads}
                        onChange={val => void saveSettings({ thread_mode: 'manual', upload_threads: val })}
                      />
                    </Col>
                    <Col>
                      <InputNumber
                        min={1}
                        max={12}
                        disabled={locked}
                        value={uploadThreads}
                        onChange={val => val !== null && void saveSettings({ thread_mode: 'manual', upload_threads: Number(val) })}
                      />
                    </Col>
                  </AntRow>
                </Form.Item>
              </Col>
              <Col xs={24} md={12}>
                <Form.Item label="识别并发线程（1–24）" style={{ marginBottom: 8 }}>
                  <AntRow gutter={8} align="middle">
                    <Col flex="auto">
                      <Slider
                        min={1}
                        max={24}
                        disabled={locked}
                        value={recognitionThreads}
                        onChange={val => void saveSettings({ thread_mode: 'manual', recognition_threads: val })}
                      />
                    </Col>
                    <Col>
                      <InputNumber
                        min={1}
                        max={24}
                        disabled={locked}
                        value={recognitionThreads}
                        onChange={val => val !== null && void saveSettings({ thread_mode: 'manual', recognition_threads: Number(val) })}
                      />
                    </Col>
                  </AntRow>
                </Form.Item>
              </Col>
            </AntRow>
          )}

          <Form.Item style={{ marginBottom: 0 }}>
            <Space align="center" wrap>
              <CloudUploadOutlined />
              <span>对象存储（ROS）预签名直传</span>
              <Switch
                disabled={locked}
                checked={directRosUpload}
                onChange={checked => void saveSettings({ direct_ros_upload: checked })}
              />
              <Typography.Text type="secondary">
                开启后，扫描端先向服务器注册题卡 UUID，再凭短期直传地址直接写入对象存储，省去服务器中转。
              </Typography.Text>
            </Space>
          </Form.Item>
        </Space>
      </Card>

      <Card size="small" title={<Space><PictureOutlined />清晰度与上传质量</Space>}>
        <Form.Item label="扫描清晰度">
          <Segmented
            block
            value={dpi}
            disabled={locked}
            options={[{ label: '标清 300 DPI', value: 300 }, { label: '高清 600 DPI', value: 600 }]}
            onChange={value => saveSettings({ dpi: value })}
          />
        </Form.Item>
        <Form.Item label="扫描颜色">
          <Segmented
            block
            aria-label="扫描颜色"
            value={color}
            disabled={locked}
            options={[{ value: 'gray', label: '灰度' }, { value: 'bw', label: '黑白' }, { value: 'color', label: '彩色' }]}
            onChange={value => saveSettings({ color: value })}
          />
        </Form.Item>
        {isJpegQuality(quality)
          ? <ScannerJpegSettings active={active} quality={quality} context={estimateContext} locked={locked} onChange={jpeg_quality => saveSettings({ jpeg_quality })} />
          : <Typography.Text type="secondary">升级扫描端后可选择 JPEG 质量并估算上传大小。</Typography.Text>}
      </Card>

      {market && (
        <ScannerPluginMarket
          catalog={market}
          activeHash={driver === 'market' ? prefs?.plugin_id : undefined}
          legacyHi={driver === 'Hi5100S'}
          locked={locked}
          action={action}
        />
      )}

      <Collapse
        size="small"
        items={[{
          key: 'advanced',
          label: <Space><SettingOutlined />高级驱动设置</Space>,
          children: (
            <>
              <Form.Item label="扫描仪驱动">
                <Select
                  aria-label="扫描仪驱动"
                  value={driver}
                  disabled={locked}
                  onChange={driver => action('selectDriver', { driver })}
                  options={[
                    ...(driver === 'market' ? [{ value: 'market', label: activePlugin?.name || '已选市场插件' }] : []),
                    ...(!market || driver === 'Hi5100S' ? [{ value: 'Hi5100S', label: 'Hi-5100S（内置）' }] : []),
                    { value: 'Twain', label: 'TWAIN' },
                    { value: 'Wia', label: 'WIA' },
                    { value: 'Escl', label: 'eSCL' },
                    { value: 'external', label: '外部插件' },
                  ]}
                />
              </Form.Item>
              {driver === 'external' && (
                <Form.Item label={<Space><AppstoreOutlined />外部扫描插件</Space>}>
                  <Select
                    aria-label="扫描插件"
                    placeholder="选择插件"
                    value={prefs?.plugin_id || undefined}
                    disabled={locked}
                    options={prefs?.plugins?.map((p: Row) => ({ value: p.id, label: p.name + (p.available ? '' : '（文件缺失）') }))}
                    onChange={plugin_id => action('selectDriver', { driver, plugin_id })}
                  />
                  <Space className="scanner-plugin-actions">
                    <Button icon={<PlusOutlined />} disabled={locked} onClick={() => action('choosePlugin')}>添加插件</Button>
                    {prefs?.plugin_id && (
                      <>
                        <Button disabled={locked} onClick={() => action('selectDriver', { driver: 'Twain' })}>取消使用</Button>
                        <Button icon={<DeleteOutlined />} disabled={locked} onClick={() => action('forgetPlugin')}>移除插件</Button>
                      </>
                    )}
                  </Space>
                </Form.Item>
              )}
              <Form.Item label="自动双面出图顺序">
                <Select
                  value={firstSide}
                  disabled={locked}
                  onChange={onFirstSide}
                  options={[{ value: 'front', label: '先正面，后背面' }, { value: 'back', label: '先背面，后正面' }]}
                />
              </Form.Item>
            </>
          ),
        }]}
      />
    </Form>
  )
}
