import { useCallback, useEffect, useState } from 'react'
import {
  Alert,
  Card,
  Checkbox,
  Col,
  Form,
  InputNumber,
  Modal,
  Progress,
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
  ApiOutlined,
  ClearOutlined,
  CloudUploadOutlined,
  DatabaseOutlined,
  DeleteOutlined,
  ExclamationCircleOutlined,
  PictureOutlined,
  RadarChartOutlined,
  ReloadOutlined,
  RollbackOutlined,
  ScanOutlined,
  SettingOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'
import { Button } from './Button'
import { ScannerJpegSettings } from './ScannerJpegSettings'
import { isJpegQuality, type EstimateContext, type JpegQuality } from './scannerJpegEstimate'
import { scannerCall } from './scanner-bridge'

type Row = Record<string, any>
type ThreadMode = 'auto' | 'max' | 'manual'
type ScanProfile = 'exam' | 'statistics'
type TransferMode = 'memory' | 'native'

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
  const driver = prefs?.driver === 'Wia' || prefs?.driver === 'Escl' ? prefs.driver : 'Twain'

  const scan = state.scan_settings || {}
  const activeProfile: ScanProfile = scan.active_profile === 'statistics' ? 'statistics' : 'exam'
  const [editingProfile, setEditingProfile] = useState<ScanProfile>(activeProfile)
  const [section, setSection] = useState<'device' | 'quality' | 'performance' | 'storage'>('device')
  useEffect(() => {
    if (active) setEditingProfile(activeProfile)
  }, [active]) // Only initialize when opening settings so periodic state polls never cause flicker.

  const supportsProfiles = state.capabilities?.profile_presets === true || !!scan.exam_preset
  const examPreset = scan.exam_preset || { dpi: 300, color: 'color', jpeg_quality: 90 }
  const statsPreset = scan.statistics_preset || { dpi: 300, color: 'gray', jpeg_quality: 60 }
  const shownPreset = supportsProfiles
    ? editingProfile === 'statistics'
      ? statsPreset
      : examPreset
    : { dpi: scan.dpi === 600 ? 600 : 300, color: scan.color || 'color', jpeg_quality: scan.jpeg_quality }

  const dpi = shownPreset.dpi === 600 ? 600 : 300
  const color = shownPreset.color || (editingProfile === 'statistics' ? 'gray' : 'color')
  const quality = shownPreset.jpeg_quality
  const transferMode: TransferMode = scan.transfer_mode === 'native' ? 'native' : 'memory'

  const threadMode: ThreadMode = scan.thread_mode === 'max' || scan.thread_mode === 'manual' ? scan.thread_mode : 'auto'
  const uploadThreads = Math.min(12, Math.max(1, Number(scan.upload_threads || 4)))
  const recognitionThreads = Math.min(24, Math.max(1, Number(scan.recognition_threads || 4)))
  const effectiveUpload = Number(scan.effective_upload_threads || uploadThreads)
  const effectiveRecognition = Number(scan.effective_recognition_threads || recognitionThreads)
  const cpuCount = scan.cpu_count
  const memoryPct = Number(scan.memory_load_pct ?? 0)
  const directRosUpload = scan.direct_ros_upload !== false
  const stopOnFatalError = scan.stop_on_fatal_error === true

  const supportsCleanup = state.capabilities?.storage_cleanup === true
  const supportsReset = state.capabilities?.factory_reset === true
  const [storage, setStorage] = useState<StorageSummary | null>(null)
  const [storageLoading, setStorageLoading] = useState(false)
  const [cleaning, setCleaning] = useState(false)
  const [resettingHost, setResettingHost] = useState(false)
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
      /* Host may be busy */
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
    transfer_mode?: TransferMode
    stop_on_fatal_error?: boolean
  }) {
    const payload: Record<string, unknown> = {
      thread_mode: threadMode,
      upload_threads: uploadThreads,
      recognition_threads: recognitionThreads,
      direct_ros_upload: directRosUpload,
      transfer_mode: transferMode,
      stop_on_fatal_error: stopOnFatalError,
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

  async function handleResetHost() {
    setResettingHost(true)
    try {
      await action('resetDeviceHost')
      message.success('已重置扫描驱动连接，可重新查找设备或开始扫描。')
    } finally {
      setResettingHost(false)
    }
  }

  async function handleCleanup() {
    setCleaning(true)
    try {
      const res = await action('cleanupStaleData') as Record<string, any> | undefined
      if (res) {
        message.success(
          `清理完成：释放约 ${formatBytes(Number(res.freed_bytes || 0))}，已清理 ${res.removed_batches || 0} 条历史缓存、${res.removed_workspaces || 0} 个过期项目缓存`,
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
        localStorage.removeItem('omp-pool-auto-upload')
        localStorage.removeItem('omp-auto-upload-normal')
        localStorage.removeItem('duplex-order-v2')
        sessionStorage.removeItem('scanner-update-location')
      } catch {}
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

  const deviceTab = (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      <Card
        size="small"
        className="scanner-settings-card"
        title={<Space><ScanOutlined />扫描仪与连接</Space>}
        extra={
          <Space size={6}>
            <Tag color="blue">{driver}</Tag>
            <Tag color={transferMode === 'memory' ? 'green' : 'orange'}>
              {transferMode === 'memory' ? 'Memory 分块传输' : 'Native 整图传输'}
            </Tag>
          </Space>
        }
      >
        <AntRow gutter={16}>
          <Col xs={24} md={10}>
            <Form.Item label="驱动接口">
              <Segmented
                block
                disabled={locked}
                value={driver}
                options={[
                  { value: 'Twain', label: 'TWAIN（推荐）' },
                  { value: 'Wia', label: 'WIA' },
                  { value: 'Escl', label: 'eSCL' },
                ]}
                onChange={v => void action('selectDriver', { driver: String(v) })}
              />
            </Form.Item>
          </Col>
          <Col xs={24} md={14}>
            <Form.Item label="当前扫描仪">
              <Select
                aria-label="选择扫描仪"
                placeholder="请点击下方「查找扫描仪」发现设备"
                disabled={locked}
                value={prefs?.device?.id || undefined}
                options={prefs?.devices?.map((d: Row) => ({ value: d.id, label: d.name }))}
                onChange={id => void action('selectDevice', { id })}
              />
            </Form.Item>
          </Col>
        </AntRow>
        <Space wrap>
          <Button type="primary" icon={<RadarChartOutlined />} loading={discovering} disabled={locked} onClick={() => void action('devices', { driver })}>
            查找扫描仪
          </Button>
          <Button icon={<ApiOutlined />} loading={resettingHost} disabled={locked} onClick={() => void handleResetHost()}>
            重置驱动连接
          </Button>
        </Space>
      </Card>

      <Card size="small" className="scanner-settings-card" title={<Space><SettingOutlined />进纸顺序与传输模式</Space>}>
        <AntRow gutter={16}>
          <Col xs={24} md={12}>
            <Form.Item label="自动双面出图顺序" extra="首次试扫双面纸后按实际返回顺序选择。">
              <Segmented
                block
                value={firstSide}
                disabled={locked}
                onChange={v => onFirstSide(String(v))}
                options={[
                  { value: 'front', label: '先正面，后背面' },
                  { value: 'back', label: '先背面，后正面' },
                ]}
              />
            </Form.Item>
          </Col>
          <Col xs={24} md={12}>
            <Form.Item
              label="TWAIN 图像传输模式"
              extra="分块内存传输可避免高速连扫 100+ 页时 32 位驱动内存耗尽或丢反面。"
            >
              <Segmented<TransferMode>
                block
                disabled={locked || driver !== 'Twain'}
                value={transferMode}
                options={[
                  { value: 'memory', label: 'Memory 分块（推荐）' },
                  { value: 'native', label: 'Native 整图兼容' },
                ]}
                onChange={v => void saveSettings({ transfer_mode: v })}
              />
            </Form.Item>
          </Col>
        </AntRow>
        {manualSide && (
          <Form.Item label="单面/分面当前扫描面" style={{ marginBottom: 12 }}>
            <Segmented
              value={manualSide}
              disabled={locked}
              onChange={v => onManualSide(String(v))}
              options={[{ value: 'front', label: '正面' }, { value: 'back', label: '背面' }]}
            />
          </Form.Item>
        )}
        <Form.Item label="纸张致命错误自动停止进纸" style={{ marginBottom: 0 }}>
          <Space align="center" wrap>
            <Switch
              checked={stopOnFatalError}
              onChange={checked => void saveSettings({ stop_on_fatal_error: checked })}
            />
            <Typography.Text type="secondary">
              开启后，连扫中遇到缺定位块、二维码不符/重张、模糊或识读定位异常时自动停止输稿器进纸（学生考号未填清或重号不中断进纸）。
            </Typography.Text>
          </Space>
        </Form.Item>
      </Card>
    </Space>
  )

  const qualityTab = (
    <Card
      size="small"
      className="scanner-settings-card"
      title={<Space><PictureOutlined />场景画质预设</Space>}
      extra={
        supportsProfiles && (
          <Button size="small" icon={<RollbackOutlined />} disabled={locked} onClick={() => void saveSettings({ reset_presets: true })}>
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
                  { value: 'exam', label: `考试项目（默认 300 DPI 彩色 · Q90）${activeProfile === 'exam' ? ' · 当前' : ''}` },
                  { value: 'statistics', label: `统计项目（默认 300 DPI 灰度 · Q60）${activeProfile === 'statistics' ? ' · 当前' : ''}` },
                ]}
              />
            </div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              打开考试项目或统计项目时自动切换对应画质配置，互不干扰。
            </Typography.Text>
          </Space>
        </div>
      )}
      <AntRow gutter={16}>
        <Col xs={24} md={12}>
          <Form.Item label="扫描清晰度">
            <Segmented
              block
              value={dpi}
              disabled={locked}
              options={[{ label: '标清 300 DPI（推荐）', value: 300 }, { label: '高清 600 DPI（较慢）', value: 600 }]}
              onChange={value => void saveSettings({ dpi: Number(value) })}
            />
          </Form.Item>
        </Col>
        <Col xs={24} md={12}>
          <Form.Item label="扫描颜色">
            <Segmented
              block
              aria-label="扫描颜色"
              value={color}
              disabled={locked}
              options={[
                { value: 'color', label: editingProfile === 'exam' ? '彩色（推荐）' : '彩色' },
                { value: 'gray', label: editingProfile === 'statistics' ? '灰度（推荐）' : '灰度' },
                { value: 'bw', label: '黑白' },
              ]}
              onChange={value => void saveSettings({ color: String(value) })}
            />
          </Form.Item>
        </Col>
      </AntRow>
      {isJpegQuality(quality)
        ? (
          <ScannerJpegSettings
            active={active}
            quality={quality}
            context={estimateContext}
            locked={locked}
            onChange={jpeg_quality => void saveSettings({ jpeg_quality })}
          />
        )
        : <Typography.Text type="secondary">当前宿主暂不支持 JPEG 质量估算。</Typography.Text>}
    </Card>
  )

  const performanceTab = (
    <Card
      size="small"
      className="scanner-settings-card"
      title={<Space><ThunderboltOutlined />并发调度与主机防卡顿保护</Space>}
      extra={
        <Space size={4} wrap>
          <Tag color="blue">上传 {effectiveUpload} 线程</Tag>
          <Tag color="geekblue">识读 {effectiveRecognition} 进程</Tag>
        </Space>
      }
    >
      <Space direction="vertical" size={14} style={{ width: '100%' }}>
        <AntRow gutter={12}>
          <Col xs={24} sm={12}>
            <div className="scanner-storage-tile">
              <Statistic title="本机 CPU 逻辑核心" value={cpuCount || '—'} suffix={cpuCount ? '核' : ''} />
            </div>
          </Col>
          <Col xs={24} sm={12}>
            <div className="scanner-storage-tile">
              <div style={{ fontSize: 12, color: '#64748b', marginBottom: 4 }}>本机内存负载</div>
              <Progress percent={Math.round(memoryPct)} size="small" status={memoryPct >= 85 ? 'exception' : 'normal'} />
            </div>
          </Col>
        </AntRow>

        <Form.Item label="并发调度模式" style={{ marginBottom: 0 }}>
          <Segmented<ThreadMode>
            block
            disabled={locked}
            value={threadMode}
            options={[
              { value: 'auto', label: '自动均衡（推荐）' },
              { value: 'max', label: '高性能（12 传 + 自适应识读）' },
              { value: 'manual', label: '手动指定' },
            ]}
            onChange={val => void saveSettings({ thread_mode: val })}
          />
        </Form.Item>

        <Alert
          type="info"
          showIcon
          message="连续进纸期间，后台识读进程自动以低优先级限流运行，确保扫描仪全速出图且主机不卡死；停纸后自动恢复满速补齐识读。"
        />

        {threadMode === 'manual' && (
          <AntRow gutter={16}>
            <Col xs={24} md={12}>
              <Form.Item label="上传并发线程（1–12）" style={{ marginBottom: 8 }}>
                <AntRow gutter={8} align="middle">
                  <Col flex="auto">
                    <Slider min={1} max={12} disabled={locked} value={uploadThreads}
                      onChange={val => void saveSettings({ thread_mode: 'manual', upload_threads: val })} />
                  </Col>
                  <Col>
                    <InputNumber min={1} max={12} disabled={locked} value={uploadThreads}
                      onChange={val => val !== null && void saveSettings({ thread_mode: 'manual', upload_threads: Number(val) })} />
                  </Col>
                </AntRow>
              </Form.Item>
            </Col>
            <Col xs={24} md={12}>
              <Form.Item label="识读并发进程（1–24）" style={{ marginBottom: 8 }}>
                <AntRow gutter={8} align="middle">
                  <Col flex="auto">
                    <Slider min={1} max={24} disabled={locked} value={recognitionThreads}
                      onChange={val => void saveSettings({ thread_mode: 'manual', recognition_threads: val })} />
                  </Col>
                  <Col>
                    <InputNumber min={1} max={24} disabled={locked} value={recognitionThreads}
                      onChange={val => val !== null && void saveSettings({ thread_mode: 'manual', recognition_threads: Number(val) })} />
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
            <Switch disabled={locked} checked={directRosUpload}
              onChange={checked => void saveSettings({ direct_ros_upload: checked })} />
            <Typography.Text type="secondary">
              开启后优先直传对象存储；直传异常自动回退服务端中转，不中断队列。
            </Typography.Text>
          </Space>
        </Form.Item>
      </Space>
    </Card>
  )

  const storageTab = (
    <Card
      size="small"
      className="scanner-settings-card"
      title={<Space><DatabaseOutlined />本机存储与缓存维护</Space>}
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
                <Statistic title="本机总占用" value={formatBytes(storage.total_bytes)} />
              </div>
            </Col>
            <Col xs={12} sm={6}>
              <div className="scanner-storage-tile is-reclaim">
                <Statistic title="可安全清理" value={formatBytes(storage.reclaimable_bytes)} />
              </div>
            </Col>
            <Col xs={12} sm={6}>
              <div className="scanner-storage-tile">
                <Statistic title="已完成 / 过期缓存" value={`${storage.completed_batches} / ${storage.stale_workspaces + storage.orphan_folders}`} />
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
            <Button type="primary" ghost icon={<ClearOutlined />} loading={cleaning} disabled={locked || resetting} onClick={() => void handleCleanup()}>
              一键清理历史原图与缓存
            </Button>
          )}
          {supportsReset && (
            <Button danger icon={<DeleteOutlined />} disabled={locked || cleaning || resetting} onClick={() => setResetOpen(true)}>
              完全重置客户端
            </Button>
          )}
        </Space>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          「一键清理」仅删除已确认入库的历史原图、孤儿目录与旧网页缓存，不影响待上传答卷与本机设备授权。
        </Typography.Text>
      </Space>
    </Card>
  )

  const navItems: { key: 'device' | 'quality' | 'performance' | 'storage'; label: string; desc: string; icon: React.ReactNode }[] = [
    { key: 'device', label: '设备与驱动', desc: '扫描仪、双面顺序与传输', icon: <ScanOutlined /> },
    { key: 'quality', label: '画质与预设', desc: '考试彩色 / 统计灰度档位', icon: <PictureOutlined /> },
    { key: 'performance', label: '并发与性能', desc: '识读与上传并发策略', icon: <ThunderboltOutlined /> },
    ...(supportsCleanup || supportsReset
      ? [{ key: 'storage' as const, label: '存储与维护', desc: '空间占用、清理与重置', icon: <DatabaseOutlined /> }]
      : []),
  ]

  const activeSection = section === 'storage' && !(supportsCleanup || supportsReset) ? 'device' : section

  return (
    <Form layout="vertical" className="scanner-settings-layout">
      <aside className="scanner-settings-nav" aria-label="设置分类">
        {navItems.map(item => (
          <button
            key={item.key}
            type="button"
            className={`scanner-settings-nav-item${activeSection === item.key ? ' is-active' : ''}`}
            onClick={() => setSection(item.key)}
          >
            <span className="scanner-settings-nav-icon">{item.icon}</span>
            <span className="scanner-settings-nav-text">
              <strong>{item.label}</strong>
              <small>{item.desc}</small>
            </span>
          </button>
        ))}
      </aside>
      <div className="scanner-settings-pane">
        <div className="scanner-settings-pane-inner">
          {activeSection === 'device' && deviceTab}
          {activeSection === 'quality' && qualityTab}
          {activeSection === 'performance' && performanceTab}
          {activeSection === 'storage' && storageTab}
        </div>
      </div>

      <Modal
        open={resetOpen}
        title={<Space><ExclamationCircleOutlined style={{ color: '#dc2626' }} />确认完全重置扫描客户端</Space>}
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
            此操作将清空所有本地扫描队列、已保存原图、项目缓存、偏好设置以及网页缓存，让客户端回到全新初始状态。
          </Typography.Paragraph>
          <Checkbox checked={keepAuth} onChange={e => setKeepAuth(e.target.checked)}>
            保留本机已授权的设备身份密钥（重连同一服务器时无需重新配对）
          </Checkbox>
        </Space>
      </Modal>
    </Form>
  )
}
