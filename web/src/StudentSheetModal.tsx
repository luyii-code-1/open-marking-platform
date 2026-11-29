import { useEffect, useMemo, useState } from 'react'
import { Alert, Empty, Modal, Segmented, Space, Spin, Tag, Typography } from 'antd'
import { Button } from './Button'
import type { Row } from './api'
import {
  SHEET_SOURCE_LABELS,
  useProtectedSheetImage,
  useStudentSheetMetadata,
  type StudentSheetPage,
} from './studentSheet'

const ZOOM_MIN = 50
const ZOOM_MAX = 300
const ZOOM_STEP = 25

export function StudentSheetModal({
  open,
  groupId,
  student,
  cardName,
  subjectName,
  onClose,
}: {
  open: boolean
  groupId?: string
  student?: Row | null
  cardName?: string
  subjectName?: string
  onClose: () => void
}) {
  const studentId = student?.student_id ? String(student.student_id) : undefined
  const meta = useStudentSheetMetadata(groupId, studentId, open)
  const [side, setSide] = useState<'front' | 'back'>('front')
  const [pageIndex, setPageIndex] = useState(0)
  const [zoom, setZoom] = useState(100)

  useEffect(() => {
    setSide('front')
    setPageIndex(0)
    setZoom(100)
  }, [open, groupId, studentId])

  const pages: StudentSheetPage[] = meta.data?.pages || []
  const sides = meta.data?.sides ?? 1
  const sidePages = useMemo(
    () => pages.filter(p => (p.side || 'front') === side),
    [pages, side],
  )
  const activePage = sidePages[pageIndex] || sidePages[0]
  const image = useProtectedSheetImage(
    activePage?.image_url,
    open && meta.data?.status === 'available' && !!activePage,
  )

  const resolvedSource = image.sourceKind || activePage?.source_kind || null
  const sourceLabel = resolvedSource ? SHEET_SOURCE_LABELS[resolvedSource] : activePage?.source_label || null

  const titleParts = [
    student?.name || meta.data?.student_name,
    student?.candidate_number || meta.data?.candidate_number,
    subjectName || meta.data?.subject_name,
    cardName && cardName !== subjectName ? cardName : undefined,
  ].filter(Boolean)

  return (
    <Modal
      title={titleParts.length ? `答题卡原卡 · ${titleParts.join(' · ')}` : '查看答题卡'}
      width={920}
      open={open}
      onCancel={onClose}
      footer={null}
      destroyOnHidden
    >
      {meta.loading ? (
        <div style={{ display: 'grid', placeItems: 'center', padding: 48 }}>
          <Spin tip="正在核验权限并加载答题卡信息…" />
        </div>
      ) : meta.error ? (
        <Alert
          type="error"
          showIcon
          message="无法查看答题卡"
          description={meta.error}
          action={<Button size="small" onClick={meta.reload}>重试</Button>}
        />
      ) : !meta.data ? null : meta.data.status === 'purged' ? (
        <Alert type="info" showIcon message={meta.data.message || '该考试的扫描文件已清理，无法查看原卡。成绩和统计仍可查询与导出。'} />
      ) : meta.data.status === 'duplicate_submissions' ? (
        <Alert type="warning" showIcon message={meta.data.message || '该学生在本题卡存在多份异常答卷，不自动展示原卡。'} />
      ) : meta.data.status !== 'available' ? (
        <Empty description={meta.data.message || '暂无可查看的答题卡原图'} />
      ) : (
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <Space wrap size={8}>
              {sides >= 2 && (
                <Segmented
                  value={side}
                  onChange={v => {
                    setSide(v as 'front' | 'back')
                    setPageIndex(0)
                    setZoom(100)
                  }}
                  options={[
                    { label: `正面${pages.some(p => (p.side || 'front') === 'front') ? '' : '（缺面）'}`, value: 'front' },
                    { label: `背面${pages.some(p => p.side === 'back') ? '' : '（缺面）'}`, value: 'back' },
                  ]}
                />
              )}
              {sidePages.length > 1 && (
                <Segmented
                  value={pageIndex}
                  onChange={v => {
                    setPageIndex(Number(v))
                    setZoom(100)
                  }}
                  options={sidePages.map((p, idx) => ({ label: `第 ${idx + 1} 页`, value: idx }))}
                />
              )}
              {activePage && sourceLabel && (
                <Tag color={resolvedSource === 'original_scan' ? 'blue' : 'default'}>
                  {sourceLabel}
                </Tag>
              )}
            </Space>
            {activePage && (
              <Space size={6}>
                <Button size="small" disabled={zoom <= ZOOM_MIN} onClick={() => setZoom(z => Math.max(ZOOM_MIN, z - ZOOM_STEP))}>缩小</Button>
                <Button size="small" type={zoom === 100 ? 'primary' : 'default'} onClick={() => setZoom(100)}>{zoom}%（适宽）</Button>
                <Button size="small" disabled={zoom >= ZOOM_MAX} onClick={() => setZoom(z => Math.min(ZOOM_MAX, z + ZOOM_STEP))}>放大</Button>
              </Space>
            )}
          </div>

          {!activePage ? (
            <Empty description={`${side === 'front' ? '正面' : '背面'}缺面，暂无扫描图像`} />
          ) : image.loading ? (
            <div style={{ display: 'grid', placeItems: 'center', padding: 48 }}>
              <Spin tip="正在加载原卡图像…" />
            </div>
          ) : image.error ? (
            <Alert
              type="error"
              showIcon
              message="原卡图像加载失败"
              description={image.error}
              action={<Button size="small" onClick={image.reload}>重试</Button>}
            />
          ) : image.blobUrl ? (
            <div
              style={{
                maxHeight: 'min(68dvh, 640px)',
                overflow: 'auto',
                border: '1px solid #e5e9f0',
                borderRadius: 8,
                background: '#f5f7fa',
                padding: 10,
              }}
            >
              <img
                src={image.blobUrl}
                alt={`${meta.data.student_name || '学生'}的${side === 'front' ? '正面' : '背面'}答题卡`}
                draggable={false}
                style={{
                  display: 'block',
                  width: `${zoom}%`,
                  maxWidth: 'none',
                  height: 'auto',
                  margin: '0 auto',
                  background: '#ffffff',
                  borderRadius: 4,
                }}
              />
            </div>
          ) : null}

          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            仅限任教范围内已发布成绩的只读原卡查看，关闭窗口后自动清理本地图像缓存。
          </Typography.Text>
        </Space>
      )}
    </Modal>
  )
}
