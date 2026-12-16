import { useCallback, useEffect, useState } from 'react'
import {
  Alert,
  Card,
  Checkbox,
  Col,
  Collapse,
  Form,
  InputNumber,
  Modal,
  Row as AntRow,
  Segmented,
  Select,
  Slider,
  Space,
  Statistic,
  Switch,
  Tag,
  Typography,
  App,
} from 'antd'
import {
  AppstoreOutlined,
  ClearOutlined,
  CloudUploadOutlined,
  DatabaseOutlined,
  DeleteOutlined,
  ExclamationCircleOutlined,
  PictureOutlined,
  PlusOutlined,
  RadarChartOutlined,
  ReloadOutlined,
  RollbackOutlined,
  ScanOutlined,
  SettingOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'
import { ScannerPluginMarket, type MarketCatalog } from './ScannerPluginMarket'
import { Button } from './Button'
import { ScannerJpegSettings } from './ScannerJpegSettings'
import { isJpegQuality, type EstimateContext, type JpegQuality } from './scannerJpegEstimate'
import { scannerCall } from './scanner-bridge'

type Row = Record<string, any>
type ThreadMode = 'auto' | 'max' | 'manual'
type ScanProfile = 'exam' | 'statistics'

type StorageSummary = {
  total_bytes: number
  reclaimable_bytes: number
  completed_batches: number
  completed_pages: number
  orphan_folders: number
  stale_workspaces: number
  protected_pending_pages: number
  protected_unconfirmed_pages: number
}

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
  onResetDone?: () => void
  action: (method: string, args?: Record<string, unknown>) => Promise<unknown>
}

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB'
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function ScannerSettings({
  state,
  locked,
  discovering,
  firstSide,
  manualSide,
  onFirstSide,
  onManualSide,
  onResetDone,
  active,
  estimateContext,
  action,
}: Props) {
  const { message } = App.useApp()
  const prefs = state.device_preferences
  const driver = prefs?.driver || 'Twain'
  const market: MarketCatalog | undefined = prefs?.market
  const activePlugin = market?.plugins.find(p => p.hash === prefs?.plugin_id)
  const activePluginInMarket =
    driver === 'market'
      ? !!activePlugin
      : driver === 'Hi5100S' && market?.plugins.some(plugin => plugin.builtin && plugin.id === 'hi5100s')
  const pluginWithoutMarketAction = (driver === 'market' || driver === 'Hi5100S') && !activePluginInMarket

  const scan = state.scan_settings || {}
  const activeProfile: ScanProfile = scan.active_profile === 'statistics' ? 'statistics' : 'exam'
  const [editingProfile, setEditingProfile] = useState<ScanProfile>(activeProfile)
  useEffect(() => {
    setEditingProfile(activeProfile)
  }, [activeProfile])

  const supportsProfiles = state.capabilities?.profile_presets === true || !!scan.exam_preset
  const examPreset = scan.exam_preset || { dpi: 300, color: 'gray', jpeg_quality: 90 }
  const statsPreset = scan.statistics_preset || { dpi: 300, color: 'gray', jpeg_quality: 60 }
  const shownPreset = supportsProfiles
    ? editingProfile === 'statistics'
      ? statsPreset
      : examPreset
    : { dpi: scan.dpi === 600 ? 600 : 300, color: scan.color || 'gray', jpeg_quality: scan.jpeg_quality }

  const dpi = shownPreset.dpi === 600 ? 600 : 300
  const color = shownPreset.color || 'gray'
  const quality = shownPreset.jpeg_quality

  const threadMode: ThreadMode = scan.thread_mode === 'max' || scan.thread_mode === 'manual' ? scan.thread_mode : 'auto'
  const uploadThreads = Math.min(12, Math.max(1, Number(scan.upload_threads || 4)))
  const recognitionThreads = Math.min(24, Math.max(1, Number(scan.recognition_threads || 4)))
  const effectiveUpload = Number(scan.effective_upload_threads || uploadThreads)
  const effectiveRecognition = Number(scan.effective_recognition_threads || recognitionThreads)
  const cpuCount = scan.cpu_count
  const memoryPct = scan.memory_load_pct
  const directRosUpload = scan.direct_ros_upload !== false

  const supportsCleanup = state.capabilities?.storage_cleanup === true
  const supportsReset = state.capabilities?.factory_reset === true
  const [storage, setStorage] = useState<StorageSummary | null>(null)
  const [storageLoading, setStorageLoading] = useState(false)
  const [cleaning, setCleaning] = useState(false)
  const [resetOpen, setResetOpen] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [keepAuth, setKeepAuth] = useState(true)

  const loadStorage = useCallback(async () => {
    if (!supportsCleanup) return
    setStorageLoading(true)
    try {
      const info = await scannerCall<StorageSummary>('storageSummary')
      setStorage(info)
    } catch {
      /* Host may be older or busy */
    } finally {
      setStorageLoading(false)
    }
  }, [supportsCleanup])

  useEffect(() => {
    if (active && supportsCleanup) void loadStorage()
  }, [active, supportsCleanup, loadStorage])

  function saveSettings(changes: {
    profile?: ScanProfile
    dpi?: number
    color?: string
    jpeg_quality?: JpegQuality
    reset_presets?: boolean
    thread_mode?: ThreadMode
    upload_threads?: number
    recognition_threads?: number
    direct_ros_upload?: boolean
  }) {
    const payload: Record<string, unknown> = {
      thread_mode: threadMode,
      upload_threads: uploadThreads,
      recognition_threads: recognitionThreads,
      direct_ros_upload: directRosUpload,
      ...changes,
    }
    if (!changes.reset_presets && (changes.dpi !== undefined || changes.color !== undefined || changes.jpeg_quality !== undefined)) {
      payload.profile = changes.profile || editingProfile
      payload.dpi = changes.dpi ?? dpi
      payload.color = changes.color ?? color
      if (isJpegQuality(changes.jpeg_quality ?? quality)) {
        payload.jpeg_quality = changes.jpeg_quality ?? quality
      }
    }
    return action('scanSettings', payload)
  }

  async function handleCleanup() {
    setCleaning(true)
    try {
      const res = await action('cleanupStaleData') as Record<string, any> | undefined
      if (res) {
        message.success(
          `清理完成：释放约 ${formatBytes(Number(res.freed_bytes || 0))}，已清理 ${res.removed_batches || 0} 个历史批次、${res.removed_workspaces || 0} 个过期项目缓存`,
        )
      }
      await loadStorage()
    } finally {
      setCleaning(false)
    }
  }

  async function handleFactoryReset() {
    setResetting(true)
    try {
      const res = await scannerCall<{ reset?: boolean; all_files_removed?: boolean; warning?: string }>('factoryReset', {
        confirm: true,
        keep_device_auth: keepAuth,
      })
      if (!res?.reset) {
        message.error('重置未完成，本机数据与偏好保持不变。')
        return
      }
      try {
        localStorage.removeItem('omp-auto-upload-normal')
        localStorage.removeItem('duplex-order-v2')
        sessionStorage.removeItem('scanner-update-location')
      } catch {
        /* ignore storage errors */
      }
      setResetOpen(false)
      if (res.all_files_removed === false) {
        message.warning(res.warning || '核心队列与配置已重置，但部分本地文件因系统占用未能立即删除，请重启后核查。')
      } else {
        message.success(keepAuth ? '已完成客户端重置（已保留本机设备授权）。' : '已完成客户端完全重置。')
      }
      onResetDone?.()
    } catch (e) {
      message.error((e as Error).message || '完全重置失败，本机数据与偏好未被清除。')
    } finally {
      setResetting(false)
    }
  }

  const protectedPages = (storage?.protected_pending_pages || 0) + (storage?.protected_unconfirmed_pages || 0)

  return (
    <Form layout="vertical" className="scanner-settings">
      <Card
        size="small"
        className="scanner-settings-card"
        title={<Space><ScanOutlined />扫描设备</Space>}
        extra={<Tag color="processing">{activePlugin?.name || driver}</Tag>}
      >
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
        className="scanner-settings-card"
        title={<Space><PictureOutlined />场景偏好与清晰度质量</Space>}
        extra={
          supportsProfiles && (
            <Button
              size="small"
              icon={<RollbackOutlined />}
              disabled={locked}
              onClick={() => void saveSettings({ reset_presets: true })}
            >
              恢复推荐预设
            </Button>
          )
        }
      >
        {supportsProfiles && (
          <div className="scanner-profile-banner">
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              <div className="scanner-profile-row">
                <Segmented<ScanProfile>
                  value={editingProfile}
                  disabled={locked}
                  onChange={setEditingProfile}
                  options={[
                    { value: 'exam', label: `考试项目（默认 300 DPI 灰度 · Q90）${activeProfile === 'exam' ? ' · 当前' : ''}` },
                    { value: 'statistics', label: `统计项目（默认 300 DPI 灰度 · Q60）${activeProfile === 'statistics' ? ' · 当前' : ''}` },
                  ]}
                />
              </div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                进入不同类型项目时会自动切换对应偏好：考试默认 300 DPI 灰度 + 90% JPEG，统计默认 300 DPI 灰度 + 60% JPEG。
              </Typography.Text>
            </Space>
          </div>
        )}
        <Form.Item label="扫描清晰度">
          <Segmented
            block
            value={dpi}
            disabled={locked}
            options={[{ label: '标清 300 DPI（推荐）', value: 300 }, { label: '高清 600 DPI（较慢）', value: 600 }]}
            onChange={value => saveSettings({ dpi: value })}
          />
        </Form.Item>
        <Form.Item label="扫描颜色">
          <Segmented
            block
            aria-label="扫描颜色"
            value={color}
            disabled={locked}
            options={[{ value: 'gray', label: '灰度（推荐）' }, { value: 'bw', label: '黑白' }, { value: 'color', label: '彩色' }]}
            onChange={value => saveSettings({ color: value })}
          />
        </Form.Item>
        {isJpegQuality(quality)
          ? (
            <ScannerJpegSettings
              active={active}
              quality={quality}
              context={estimateContext}
              locked={locked}
              onChange={jpeg_quality => saveSettings({ jpeg_quality })}
            />
          )
          : <Typography.Text type="secondary">升级扫描端后可选择 JPEG 质量并估算上传大小。</Typography.Text>}
      </Card>

      <Card
        size="small"
        className="scanner-settings-card"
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
                开启后优先直传对象存储；若直传异常会自动安全回退服务端中转，不中断批次。
              </Typography.Text>
            </Space>
          </Form.Item>
        </Space>
      </Card>

      {(supportsCleanup || supportsReset) && (
        <Card
          size="small"
          className="scanner-settings-card"
          title={<Space><DatabaseOutlined />本地缓存、垃圾清理与完全重置</Space>}
          extra={
            supportsCleanup && (
              <Button size="small" icon={<ReloadOutlined />} loading={storageLoading} disabled={locked} onClick={() => void loadStorage()}>
                刷新占用
              </Button>
            )
          }
        >
          <Space direction="vertical" size={14} style={{ width: '100%' }}>
            {storage && (
              <AntRow gutter={[12, 12]}>
                <Col xs={12} sm={6}>
                  <div className="scanner-storage-tile">
                    <Statistic title="本机数据总占用" value={formatBytes(storage.total_bytes)} />
                  </div>
                </Col>
                <Col xs={12} sm={6}>
                  <div className="scanner-storage-tile is-reclaim">
                    <Statistic title="可安全清理" value={formatBytes(storage.reclaimable_bytes)} />
                  </div>
                </Col>
                <Col xs={12} sm={6}>
                  <div className="scanner-storage-tile">
                    <Statistic title="历史批次 / 过期缓存" value={`${storage.completed_batches} / ${storage.stale_workspaces + storage.orphan_folders}`} />
                  </div>
                </Col>
                <Col xs={12} sm={6}>
                  <div className="scanner-storage-tile is-protected">
                    <Statistic title="受保护待传页" value={protectedPages} suffix="面" />
                  </div>
                </Col>
              </AntRow>
            )}
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              本机数据目录：<Typography.Text code>{state.storage_path}</Typography.Text>
            </Typography.Text>
            <Space wrap size={10}>
              {supportsCleanup && (
                <Button
                  type="primary"
                  ghost
                  icon={<ClearOutlined />}
                  loading={cleaning}
                  disabled={locked || resetting}
                  onClick={() => void handleCleanup()}
                >
                  一键清理旧垃圾数据与界面缓存
                </Button>
              )}
              {supportsReset && (
                <Button
                  danger
                  icon={<DeleteOutlined />}
                  disabled={locked || cleaning || resetting}
                  onClick={() => setResetOpen(true)}
                >
                  完全重置客户端
                </Button>
              )}
            </Space>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              「一键清理」仅删除已确认入库的历史批次原图、孤儿目录、过期项目配置和旧网页缓存，绝不影响待上传队列与设备授权。
            </Typography.Text>
          </Space>
        </Card>
      )}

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

      <Modal
        open={resetOpen}
        title={<Space><ExclamationCircleOutlined style={{ color: '#ff4d4f' }} />确认完全重置扫描客户端</Space>}
        okText="确认彻底重置"
        okButtonProps={{ danger: true, loading: resetting }}
        cancelText="取消"
        onCancel={() => !resetting && setResetOpen(false)}
        onOk={() => void handleFactoryReset()}
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          {protectedPages > 0 && (
            <Alert
              type="error"
              showIcon
              message={`警告：本机仍有 ${protectedPages} 面尚未确认入库的扫描记录！完全重置会永久删除这些本地原图且无法恢复。`}
            />
          )}
          <Typography.Paragraph style={{ marginBottom: 0 }}>
            此操作将清空所有本地扫描队列、已保存原图、项目缓存、偏好设置以及 WebView2 网页缓存，让客户端回到全新初始状态。
          </Typography.Paragraph>
          <Checkbox checked={keepAuth} onChange={e => setKeepAuth(e.target.checked)}>
            保留本机已授权的设备身份密钥（重连同一服务器时无需重新配对）
          </Checkbox>
        </Space>
      </Modal>
    </Form>
  )
}
